import * as vscode from "vscode";
import { ensureAiNoticeAcknowledged } from "./aiNotice";
import { sessionRegistry } from "./sessionRegistry";

export const DRIPVIEW_PARTICIPANT_ID = "dripgrep.dripview";

const MAX_TOOL_ROUNDS = 8;
const MAX_HISTORY_TURNS = 6;

const SYSTEM_INSTRUCTIONS = [
  "You are the DripView SQL & Data assistant inside VS Code.",
  "You help the user explore, join, filter, and summarize tabular data open in the active DripView tab.",
  "",
  "Workflow rules:",
  "1. Call `dripview_get_active_context` first to inspect the active tab's `engineKind` (`\"duckdb\"` vs `\"native\"`), optional `dialect`, `canAttach`, tables with exact `tableRef` SQL names, column names/types, and sample rows.",
  "2. SQL dialect rules:",
  "   - When `engineKind === \"duckdb\"` (the default for all local files, DuckDB/SQLite DBs, and attached sources): write **DuckDB SQL** (`SUMMARIZE`, `QUALIFY`, `* EXCLUDE (...)`, DuckDB functions, and cross-source `JOIN`s across attached catalogs are supported).",
  "   - When `engineKind === \"native\"` (direct MySQL/PostgreSQL fallback via DripDB): write native `dialect` SQL (`mysql` or `postgres`), do NOT use DuckDB-only syntax (`SUMMARIZE`, `QUALIFY`, `* EXCLUDE`), and note that `canAttach` is `false`.",
  "3. When joining or pulling data from another file or database (CSV, TSV, Parquet, Arrow, `.xlsx` sheets, `.duckdb`, `.sqlite`, `.db`, or DripDB MySQL/Postgres connections), call `dripview_discover_sources` and then attach it with `dripview_attach_source`. Do NOT bypass `dripview_attach_source` with inline `read_csv(...)` / `read_parquet(...)` / `read_xlsx(...)` paths — attaching mounts the source into DripView's Schema sidebar and returns exact `tableRef`s.",
  "4. Always use the exact `tableRef` string returned by `dripview_get_active_context` or `dripview_attach_source` (for example `\"data\"` or `\"chinook\".\"albums\"`). Double-quote mixed-case or spaced column names (or backtick in native `mysql` mode), and `CAST` join keys if CSV type inference differs from an attached DB column.",
  "5. Execute the final single read-only query (`SELECT`, `WITH`, `FROM`, `SUMMARIZE`, `DESCRIBE`, `SHOW`, `EXPLAIN`) via `dripview_run_query` so the SQL editor and data grid in the DripView tab update live. Statements/functions such as `ATTACH`, `COPY`, `CALL`, `postgres_query`, `mysql_query`, `sqlite_query`, and `duckdb_secrets` are blocked.",
  "6. If `dripview_run_query` returns an error, fix the SQL and retry.",
  "7. Keep your final explanation concise: show the executed SQL in a ```sql block and summarize the result count and key columns.",
].join("\n");

function commandGuidance(command: string | undefined): string {
  switch (command) {
    case "join":
      return "Focus on discovering the target file or database, attaching it with `dripview_attach_source`, and executing a clean SQL `JOIN` with `dripview_run_query`.";
    case "sql":
      return "Translate the request into a clean read-only DuckDB query and execute it via `dripview_run_query`.";
    case "explore":
      return "Inspect schemas, run `SUMMARIZE` or aggregate `SELECT` queries via `dripview_run_query`, and highlight interesting distributions or anomalies.";
    default:
      return "";
  }
}

function appendHistoryMessages(
  messages: vscode.LanguageModelChatMessage[],
  history: ReadonlyArray<vscode.ChatRequestTurn | vscode.ChatResponseTurn>
): void {
  const recent = history.slice(-MAX_HISTORY_TURNS);
  for (const turn of recent) {
    if (turn instanceof vscode.ChatRequestTurn) {
      if (turn.prompt.trim()) {
        messages.push(vscode.LanguageModelChatMessage.User(turn.prompt));
      }
    } else if (turn instanceof vscode.ChatResponseTurn) {
      const text = turn.response
        .filter(
          (part): part is vscode.ChatResponseMarkdownPart =>
            part instanceof vscode.ChatResponseMarkdownPart
        )
        .map((part) => part.value.value)
        .join("");
      if (text.trim()) {
        messages.push(vscode.LanguageModelChatMessage.Assistant(text));
      }
    }
  }
}

export function registerDripViewChatParticipant(
  context: vscode.ExtensionContext
): vscode.Disposable | undefined {
  if (typeof vscode.chat?.createChatParticipant !== "function") {
    return undefined;
  }

  const handler: vscode.ChatRequestHandler = async (
    request,
    chatContext,
    response,
    token
  ): Promise<vscode.ChatResult | void> => {
    const acknowledged = await ensureAiNoticeAcknowledged(context);
    if (!acknowledged) {
      response.markdown(
        "DripView AI was cancelled because sharing tab schemas and query results with your selected chat model was declined."
      );
      return;
    }

    if (!sessionRegistry.getActive()) {
      response.markdown(
        "No DripView tab is currently open. Open a CSV, Parquet, DuckDB, SQLite, or DripDB tab first, then try again."
      );
      response.button({
        command: "dripview.openFile",
        title: "Open File in DripView…",
      });
      response.button({
        command: "dripview.openDatabase",
        title: "Open Database in DripView…",
      });
      return;
    }

    if (!request.model) {
      response.markdown(
        "No language model is currently selected in VS Code Chat. Select a model in the chat input and try again."
      );
      return;
    }

    const tools: vscode.LanguageModelChatTool[] = (vscode.lm?.tools ?? [])
      .filter((t) => t.name.startsWith("dripview_"))
      .map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));

    if (tools.length === 0) {
      response.markdown(
        "DripView language model tools are not available in this editor environment."
      );
      return;
    }

    const messages: vscode.LanguageModelChatMessage[] = [
      vscode.LanguageModelChatMessage.User(SYSTEM_INSTRUCTIONS),
    ];
    appendHistoryMessages(messages, chatContext.history);

    const guidance = commandGuidance(request.command);
    const userPrompt = guidance
      ? `${guidance}\n\nUser request: ${request.prompt}`
      : request.prompt;
    messages.push(vscode.LanguageModelChatMessage.User(userPrompt));

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        if (token.isCancellationRequested) return;

        const chatResponse = await request.model.sendRequest(
          messages,
          { tools },
          token
        );

        const assistantParts: Array<
          vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart
        > = [];
        const toolCalls: vscode.LanguageModelToolCallPart[] = [];

        for await (const part of chatResponse.stream) {
          if (token.isCancellationRequested) return;
          if (part instanceof vscode.LanguageModelTextPart) {
            response.markdown(part.value);
            assistantParts.push(part);
          } else if (part instanceof vscode.LanguageModelToolCallPart) {
            assistantParts.push(part);
            toolCalls.push(part);
          }
        }

        if (toolCalls.length === 0) {
          return;
        }

        messages.push(vscode.LanguageModelChatMessage.Assistant(assistantParts));

        const toolResultParts: vscode.LanguageModelToolResultPart[] = [];
        for (const call of toolCalls) {
          if (token.isCancellationRequested) return;
          try {
            const result = await vscode.lm.invokeTool(
              call.name,
              {
                input: call.input,
                toolInvocationToken: request.toolInvocationToken,
              },
              token
            );
            toolResultParts.push(
              new vscode.LanguageModelToolResultPart(call.callId, result.content)
            );
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            toolResultParts.push(
              new vscode.LanguageModelToolResultPart(call.callId, [
                new vscode.LanguageModelTextPart(
                  JSON.stringify({ ok: false, error: message })
                ),
              ])
            );
          }
        }

        messages.push(vscode.LanguageModelChatMessage.User(toolResultParts));
      }

      response.markdown(
        "\n\n*Reached the maximum tool-calling steps for this turn. Feel free to ask a follow-up question.*"
      );
    } catch (err: unknown) {
      if (token.isCancellationRequested) return;
      const message = err instanceof Error ? err.message : String(err);
      response.markdown(`\n\nDripView AI error: ${message}`);
      return {
        errorDetails: { message },
      };
    }
  };

  const participant = vscode.chat.createChatParticipant(
    DRIPVIEW_PARTICIPANT_ID,
    handler
  );
  participant.iconPath = vscode.Uri.joinPath(
    context.extensionUri,
    "images",
    "icon.png"
  );
  participant.followupProvider = {
    provideFollowups() {
      return [
        {
          prompt: "Join this table with a matching table from another file or database",
          label: "Join with another table or database",
          command: "join",
        },
        {
          prompt: "Summarize this dataset and show row counts and null rates",
          label: "Summarize this dataset",
          command: "explore",
        },
        {
          prompt: "Group and count the top values in the main categorical column",
          label: "Group and count top values",
          command: "sql",
        },
      ];
    },
  };

  return participant;
}
