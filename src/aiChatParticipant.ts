import * as vscode from "vscode";
import { ensureAiNoticeAcknowledged } from "./aiNotice";
import { sessionRegistry, type RegisteredSession } from "./sessionRegistry";

export const DRIPVIEW_PARTICIPANT_ID = "dripgrep.dripview";

const MAX_TOOL_ROUNDS = 8;
const MAX_HISTORY_TURNS = 6;
const MAX_OVERVIEW_TABLES = 10;

const SYSTEM_INSTRUCTIONS = [
  "You are the DripView SQL & Data assistant inside VS Code.",
  "You help the user explore, join, filter, and summarize tabular data open in the active DripView tab.",
  "",
  "Workflow rules:",
  "1. Call `dripview_get_active_context` first to inspect the active tab's `engineKind` (`\"duckdb\"` vs `\"native\"`), optional `dialect`, `canAttach`, tables with exact `tableRef` SQL names, column names/types, and sample rows.",
  "2. SQL dialect rules:",
  "   - When `engineKind === \"duckdb\"` (the default for all local files, DuckDB/SQLite DBs, and attached sources): write **DuckDB SQL** (`SUMMARIZE`, `QUALIFY`, `* EXCLUDE (...)`, DuckDB functions, and cross-source `JOIN`s across attached catalogs are supported).",
  "   - When `engineKind === \"native\"` (direct MySQL/PostgreSQL fallback via DripDB): write native `dialect` SQL (`mysql` or `postgres`), do NOT use DuckDB-only syntax (`SUMMARIZE`, `QUALIFY`, `* EXCLUDE`), and note that `canAttach` is `false`.",
  "3. When joining or pulling data from another file or database (CSV, TSV, Parquet, Vortex, Arrow, `.xlsx` sheets, `.duckdb`, `.sqlite`, `.db`, or DripDB MySQL/Postgres connections), call `dripview_discover_sources` and then attach it with `dripview_attach_source`. Do NOT bypass `dripview_attach_source` with inline `read_csv(...)` / `read_parquet(...)` / `read_xlsx(...)` paths — attaching mounts the source into DripView's Schema sidebar and returns exact `tableRef`s.",
  "4. Always use the exact `tableRef` string returned by `dripview_get_active_context` or `dripview_attach_source` (for example `\"data\"` or `\"chinook\".\"albums\"`). Note that `lastExecutedSql` and `activeResultPreview` may reflect a temporary deep-link filter (such as `read_csv_auto(...)` with `QUALIFY _row IN (...)` and a synthetic `_row` column); unless the user explicitly asks to refine the currently displayed subset, query the full loaded `tableRef` (e.g. `\"data\"`) instead of copying `read_csv_auto(...)` paths or `_row` filters. Double-quote mixed-case or spaced column names (or backtick in native `mysql` mode), and `CAST` join keys if CSV type inference differs from an attached DB column.",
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

function defaultPromptForCommand(command: string | undefined): string {
  switch (command) {
    case "explore":
      return "Summarize the active dataset, row counts, null rates, and notable columns.";
    case "join":
      return "Discover attachable files or databases in this workspace and join a matching table with the active table.";
    case "sql":
      return "Inspect the active table schema and run a useful read-only preview query.";
    default:
      return "";
  }
}

function isAutoRoutingError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /auto mode/i.test(message);
}

async function selectConcreteFallbackModel(
  currentModel: vscode.LanguageModelChat
): Promise<vscode.LanguageModelChat | undefined> {
  if (typeof vscode.lm?.selectChatModels !== "function") {
    return undefined;
  }

  const isAutoCandidate = (m: vscode.LanguageModelChat): boolean =>
    m.id === currentModel.id ||
    /\bauto\b/i.test(m.id) ||
    /\bauto\b/i.test(m.family);

  try {
    const sameVendor = currentModel.vendor
      ? await vscode.lm.selectChatModels({ vendor: currentModel.vendor })
      : [];
    const sameVendorConcrete = sameVendor.find((m) => !isAutoCandidate(m));
    if (sameVendorConcrete) {
      return sameVendorConcrete;
    }

    const allModels = await vscode.lm.selectChatModels();
    return allModels.find((m) => !isAutoCandidate(m));
  } catch {
    return undefined;
  }
}

async function renderActiveTabOverview(
  activeEntry: RegisteredSession,
  response: vscode.ChatResponseStream
): Promise<void> {
  let ctx: Awaited<ReturnType<NonNullable<typeof activeEntry.session.getAiContext>>> | undefined;
  try {
    ctx = await activeEntry.session.getAiContext?.({ includeSampleRows: false });
  } catch {
    ctx = undefined;
  }

  if (ctx) {
    const modeLabel =
      ctx.engineKind === "native"
        ? `native ${ctx.dialect ?? "SQL"}`
        : "DuckDB";
    const lines: string[] = [
      `**Active DripView tab:** \`${ctx.sourceLabel}\` (${modeLabel})`,
    ];
    if (ctx.tables.length > 0) {
      lines.push("", "**Loaded tables:**");
      for (const table of ctx.tables.slice(0, MAX_OVERVIEW_TABLES)) {
        lines.push(`- \`${table.tableRef}\` (${table.columns.length} columns)`);
      }
      if (ctx.tables.length > MAX_OVERVIEW_TABLES) {
        lines.push(`- *+${ctx.tables.length - MAX_OVERVIEW_TABLES} more tables*`);
      }
    }
    lines.push(
      "",
      "Ask a question or pick a command to get started:",
      "- `@dripview /explore` — summarize distributions, row counts, and nulls",
      "- `@dripview /join <file or table>` — attach another file/DB and join it",
      "- `@dripview /sql <question>` — run a read-only SQL query in the live grid"
    );
    response.markdown(lines.join("\n"));
    return;
  }

  response.markdown(
    [
      "**DripView AI** is ready for the active tab.",
      "",
      "Ask a question or pick a command:",
      "- `@dripview /explore` — summarize distributions, row counts, and nulls",
      "- `@dripview /join <file or table>` — attach another file/DB and join it",
      "- `@dripview /sql <question>` — run a read-only SQL query in the live grid",
    ].join("\n")
  );
}

function buildInitialMessages(
  history: ReadonlyArray<vscode.ChatRequestTurn | vscode.ChatResponseTurn>,
  effectiveUserPrompt: string
): vscode.LanguageModelChatMessage[] {
  const recent = history.slice(-MAX_HISTORY_TURNS);
  const turns: Array<{ role: "user" | "assistant"; text: string }> = [];

  for (const turn of recent) {
    if (turn instanceof vscode.ChatRequestTurn) {
      const text = turn.prompt.trim();
      if (!text) continue;
      if (turns.length > 0 && turns[turns.length - 1].role === "user") {
        // Prior request had no successful assistant response; replace it cleanly.
        turns[turns.length - 1] = { role: "user", text };
      } else {
        turns.push({ role: "user", text });
      }
    } else if (turn instanceof vscode.ChatResponseTurn) {
      if (turn.result?.errorDetails) continue;
      if (turns.length === 0 || turns[turns.length - 1].role !== "user") {
        continue;
      }
      const text = turn.response
        .filter(
          (part): part is vscode.ChatResponseMarkdownPart =>
            part instanceof vscode.ChatResponseMarkdownPart
        )
        .map((part) => part.value.value)
        .join("")
        .trim();
      if (text) {
        turns.push({ role: "assistant", text });
      }
    }
  }

  if (turns.length > 0 && turns[turns.length - 1].role === "user") {
    turns.pop();
  }

  if (turns.length === 0) {
    return [
      vscode.LanguageModelChatMessage.User(
        `${SYSTEM_INSTRUCTIONS}\n\n---\n\n${effectiveUserPrompt}`
      ),
    ];
  }

  const messages: vscode.LanguageModelChatMessage[] = turns.map((entry, idx) => {
    const content =
      idx === 0 ? `${SYSTEM_INSTRUCTIONS}\n\n---\n\n${entry.text}` : entry.text;
    return entry.role === "user"
      ? vscode.LanguageModelChatMessage.User(content)
      : vscode.LanguageModelChatMessage.Assistant(content);
  });
  messages.push(vscode.LanguageModelChatMessage.User(effectiveUserPrompt));
  return messages;
}

interface ModelRoundResult {
  assistantParts: Array<
    vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart
  >;
  toolCalls: vscode.LanguageModelToolCallPart[];
  streamedText: boolean;
}

async function runModelRound(
  model: vscode.LanguageModelChat,
  messages: vscode.LanguageModelChatMessage[],
  tools: vscode.LanguageModelChatTool[],
  response: vscode.ChatResponseStream,
  token: vscode.CancellationToken
): Promise<ModelRoundResult> {
  const chatResponse = await model.sendRequest(messages, { tools }, token);
  const assistantParts: Array<
    vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart
  > = [];
  const toolCalls: vscode.LanguageModelToolCallPart[] = [];
  let streamedText = false;

  for await (const part of chatResponse.stream) {
    if (token.isCancellationRequested) break;
    if (part instanceof vscode.LanguageModelTextPart) {
      if (part.value.trim().length > 0) {
        streamedText = true;
      }
      response.markdown(part.value);
      assistantParts.push(part);
    } else if (part instanceof vscode.LanguageModelToolCallPart) {
      assistantParts.push(part);
      toolCalls.push(part);
    }
  }

  return { assistantParts, toolCalls, streamedText };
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

    const activeEntry = sessionRegistry.getActive();
    if (!activeEntry) {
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

    const trimmedPrompt = request.prompt.trim();
    if (!trimmedPrompt && !request.command) {
      await renderActiveTabOverview(activeEntry, response);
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

    const basePrompt = trimmedPrompt || defaultPromptForCommand(request.command);
    const guidance = commandGuidance(request.command);
    const effectiveUserPrompt = guidance
      ? `${guidance}\n\nUser request: ${basePrompt}`
      : basePrompt;
    const messages = buildInitialMessages(
      chatContext.history,
      effectiveUserPrompt
    );

    let activeModel: vscode.LanguageModelChat = request.model;
    let lastRoundToolResults:
      | {
          toolResultParts: vscode.LanguageModelToolResultPart[];
          continuationText: string;
        }
      | undefined;
    let streamedAnyText = false;
    let totalToolCalls = 0;

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        if (token.isCancellationRequested) return;

        let roundResult: ModelRoundResult;
        try {
          roundResult = await runModelRound(
            activeModel,
            messages,
            tools,
            response,
            token
          );
        } catch (err: unknown) {
          if (round > 0 && lastRoundToolResults && isAutoRoutingError(err)) {
            // Fallback A: Copilot Auto may require a pure-text User message at the tail.
            messages.pop();
            messages.push(
              vscode.LanguageModelChatMessage.User(
                lastRoundToolResults.toolResultParts
              ),
              vscode.LanguageModelChatMessage.User(
                lastRoundToolResults.continuationText
              )
            );
            try {
              roundResult = await runModelRound(
                activeModel,
                messages,
                tools,
                response,
                token
              );
            } catch (fallbackAErr: unknown) {
              if (!isAutoRoutingError(fallbackAErr)) {
                throw fallbackAErr;
              }
              // Fallback B: restore single combined tool-result message and switch to a concrete model.
              messages.pop();
              messages.pop();
              messages.push(
                vscode.LanguageModelChatMessage.User([
                  ...lastRoundToolResults.toolResultParts,
                  new vscode.LanguageModelTextPart(
                    lastRoundToolResults.continuationText
                  ),
                ])
              );
              const fallbackModel = await selectConcreteFallbackModel(
                activeModel
              );
              if (!fallbackModel) {
                throw fallbackAErr;
              }
              activeModel = fallbackModel;
              roundResult = await runModelRound(
                activeModel,
                messages,
                tools,
                response,
                token
              );
            }
          } else {
            throw err;
          }
        }

        if (token.isCancellationRequested) return;
        if (roundResult.streamedText) {
          streamedAnyText = true;
        }

        const { assistantParts, toolCalls } = roundResult;
        if (toolCalls.length === 0) {
          if (!streamedAnyText) {
            response.markdown(
              totalToolCalls > 0
                ? "Completed the requested DripView tool steps, though the model did not return a text summary. Check the DripView tab for updated results or ask a follow-up question."
                : "The selected language model returned an empty response. Try rephrasing your question or starting a new chat session."
            );
          }
          return;
        }

        totalToolCalls += toolCalls.length;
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

        const continuationText = `Continue answering the user request using the tool results above.\nOriginal request: ${effectiveUserPrompt}`;
        lastRoundToolResults = { toolResultParts, continuationText };
        messages.push(
          vscode.LanguageModelChatMessage.User([
            ...toolResultParts,
            new vscode.LanguageModelTextPart(continuationText),
          ])
        );
      }

      response.markdown(
        "\n\n*Reached the maximum tool-calling steps for this turn. Feel free to ask a follow-up question.*"
      );
    } catch (err: unknown) {
      if (token.isCancellationRequested) return;
      const message = err instanceof Error ? err.message : String(err);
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
