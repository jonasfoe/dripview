import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  MockChatRequestTurn,
  MockChatResponseMarkdownPart,
  MockChatResponseTurn,
  MockLanguageModelTextPart,
  MockLanguageModelToolCallPart,
  MockLanguageModelToolResultPart,
  createMockContext,
  createMockWebview,
  loadTestEnv,
  writeMinimalXlsx,
} from "./harness.mjs";

let env;

before(async () => {
  env = await loadTestEnv();
});

after(() => {
  env?.dispose();
});

describe("DripView RemoteDB & AI integration", () => {
  it("supports RemoteDbProvider, push credential handoff, and connectionResolver fallbacks", async () => {
    const {
      RemoteDbProvider,
      discoverConnectionProviders,
      listRemoteConnections,
      createProviderForUri,
      receiveConnectionParams,
      resolveRemoteConnectionParams,
    } = env.exports;

    const discovered = discoverConnectionProviders(
      env.mockVscode.extensions.all
    );
    assert.equal(discovered.length, 1);
    assert.deepEqual(discovered[0].schemes, ["dripdb"]);

    const listed = await listRemoteConnections();
    assert.equal(listed.hasProvider, true);
    assert.equal(listed.addCommand, "dripgrepDb.addConnection");
    assert.equal(listed.connections.length, 1);

    const directRemote = new RemoteDbProvider(
      "dripdb://mysql/conn-1",
      env.mockSummary,
      env.mockApi
    );
    assert.equal(directRemote.engineKind, "native");
    assert.equal(directRemote.canAttachFiles, false);
    const remoteSchema = await directRemote.getSchema();
    assert.equal(remoteSchema.tables[0].name, "users");
    const remoteData = await directRemote.getTableData("users", 2);
    assert.equal(remoteData.rows[0][1], "users@page2");

    const whereData = await directRemote.getTableData(
      "users",
      0,
      undefined,
      undefined,
      { column: "email", value: "foo\\' OR 1=1", matchCase: false }
    );
    assert.deepEqual(env.mockState.lastNativeWhereCall, {
      table: "users",
      where: { column: "email", value: "foo\\' OR 1=1", matchCase: false },
    });
    assert.equal(whereData.rows[0][1], "email=foo\\' OR 1=1");

    const descData = await directRemote.describeTable("users");
    assert.equal(descData.rows[1][1], "described:users");
    const cappedQuery = await directRemote.runQuery("SELECT id FROM users", 2);
    assert.equal(cappedQuery.rows.length, 2);
    assert.equal(cappedQuery.truncated, true);
    await assert.rejects(
      () => directRemote.attachFile("/tmp/a.csv", "a"),
      /DuckDB engine mode/
    );

    assert.equal(
      receiveConnectionParams("bogus-request-id", env.mockParams),
      false
    );

    const pushed = await resolveRemoteConnectionParams("dripdb://mysql/conn-1");
    assert.equal(pushed?.password, "secret");

    env.mockState.deliverCredentialsCallCount = 0;
    env.mockState.remoteEngine = "native";
    const nativeProvider = await createProviderForUri(
      env.mockVscode.Uri.parse("dripdb://mysql/conn-1")
    );
    assert.equal(env.mockState.deliverCredentialsCallCount, 0);
    await nativeProvider.connect();
    assert.equal(nativeProvider.engineKind, "native");
    nativeProvider.dispose();

    env.mockState.remoteEngine = "auto";
    env.mockState.allowCredentialDelivery = false;
    const proxyOnlyAuto = await createProviderForUri(
      env.mockVscode.Uri.parse("dripdb://mysql/conn-1")
    );
    await proxyOnlyAuto.connect();
    assert.equal(proxyOnlyAuto.engineKind, "native");
    proxyOnlyAuto.dispose();

    env.mockState.allowCredentialDelivery = true;
    const autoProvider = await createProviderForUri(
      env.mockVscode.Uri.parse("dripdb://mysql/conn-1")
    );
    await autoProvider.connect();
    assert.equal(autoProvider.engineKind, "native");
    const autoSchema = await autoProvider.getSchema();
    assert.equal(autoSchema.tables[0].name, "users");
    autoProvider.dispose();
  });

  it("runs AI tools workflow end-to-end and handles @dripview chat participant routing", async (t) => {
    const {
      DripViewSession,
      sessionRegistry: aiSessionRegistry,
      execGetActiveContext,
      execDiscoverSources,
      execAttachSource,
      execRunQuery,
      registerDripViewChatParticipant,
    } = env.exports.ai;

    const aiDir = join(env.workDir, "ai-demo");
    mkdirSync(aiDir, { recursive: true });
    const tracksCsv = join(aiDir, "tracks.csv");
    const chinookDb = join(aiDir, "chinook.duckdb");
    const workbookXlsx = join(aiDir, "workbook.xlsx");
    const eventsVortex = join(aiDir, "events.vortex");
    writeFileSync(
      tracksCsv,
      "track_id,name,album_id\n1,For Those About To Rock,1\n2,Balls to the Wall,2\n3,Fast As a Shark,2\n",
      "utf8"
    );
    writeFileSync(eventsVortex, "", "utf8");
    writeMinimalXlsx(workbookXlsx);
    {
      const inst = await DuckDBInstance.create(chinookDb);
      const conn = await inst.connect();
      await conn.run(
        "CREATE TABLE albums (album_id INTEGER, title VARCHAR); INSERT INTO albums VALUES (1, 'For Those About To Rock We Salute You'), (2, 'Balls to the Wall');"
      );
      conn.disconnectSync();
      inst.closeSync();
    }

    env.mockState.workspaceFolders = [{ uri: env.mockVscode.Uri.file(aiDir) }];
    env.mockState.workspaceFiles = [
      env.mockVscode.Uri.file(tracksCsv),
      env.mockVscode.Uri.file(chinookDb),
      env.mockVscode.Uri.file(workbookXlsx),
      env.mockVscode.Uri.file(eventsVortex),
    ];

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const tracksUri = env.mockVscode.Uri.file(tracksCsv);
    const session = new DripViewSession(mockContext, webview, tracksUri);
    const regEntry = {
      panel: { visible: true, active: true, reveal() {} },
      session,
    };
    aiSessionRegistry.register(tracksUri, regEntry);

    try {
      await session.initialize();
      await dispatch({ type: "ready" });
      const capMsg = postedMessages.find((m) => m.type === "capabilities");
      assert.ok(capMsg && capMsg.hasAiChat === true);

      const ctxRes = await execGetActiveContext(mockContext, {
        includeSampleRows: true,
        maxSampleRows: 2,
      });
      assert.equal(ctxRes.ok, true);
      assert.equal(ctxRes.canAttach, true);
      assert.equal(ctxRes.tables[0].tableRef, '"data"');
      assert.equal(ctxRes.activeResultPreview.sampleRows.length, 2);

      const discRes = await execDiscoverSources(mockContext, {
        query: "album",
      });
      assert.equal(discRes.ok, true);
      assert.ok(
        discRes.localDatabases.some(
          (d) =>
            d.path === chinookDb &&
            d.tables.some(
              (tbl) => tbl.name === "albums" && tbl.columns.includes("title")
            )
        )
      );

      const xlsxDisc = await execDiscoverSources(mockContext, {
        query: "orders",
      });
      assert.ok(
        xlsxDisc.dataFiles.some(
          (f) =>
            f.path === workbookXlsx &&
            Array.isArray(f.sheets) &&
            f.sheets.includes("Users") &&
            f.sheets.includes("Orders")
        )
      );

      const fullDisc = await execDiscoverSources(mockContext, {});
      assert.ok(
        fullDisc.dataFiles.some((f) => f.path === eventsVortex),
        "execDiscoverSources should include .vortex workspace files"
      );
      assert.ok(
        fullDisc.remoteConnections.some(
          (r) =>
            r.uri === "dripdb://mysql/conn-1" &&
            r.tables.some((tbl) => tbl.name === "users")
        )
      );

      const attach1 = await execAttachSource(mockContext, {
        kind: "localDb",
        path: chinookDb,
      });
      assert.equal(attach1.ok, true);
      assert.equal(attach1.alreadyAttached, false);
      assert.equal(attach1.attachedAlias, "chinook");
      assert.ok(
        attach1.newTables.some((tbl) => tbl.tableRef === '"chinook"."albums"')
      );
      assert.ok(
        postedMessages.some(
          (m) =>
            m.type === "schemaLoaded" &&
            m.schema.tables.some((tbl) => tbl.name === "chinook.albums")
        )
      );

      const attach2 = await execAttachSource(mockContext, {
        kind: "localDb",
        path: chinookDb,
      });
      assert.equal(attach2.alreadyAttached, true);

      const blockedRes = await execRunQuery(mockContext, {
        sql: "COPY (SELECT * FROM data) TO '/tmp/pwn.csv'",
      });
      assert.equal(blockedRes.ok, false);

      const badSqlRes = await execRunQuery(mockContext, {
        sql: 'SELECT t.name, a.nonexistent_col FROM "data" t JOIN "chinook"."albums" a ON t.album_id = a.album_id',
      });
      assert.equal(badSqlRes.ok, false);

      const joinSql =
        'SELECT t.track_id, t.name AS track_name, a.title AS album_title FROM "data" t JOIN "chinook"."albums" a ON t.album_id = a.album_id ORDER BY t.track_id';
      const joinRes = await execRunQuery(mockContext, { sql: joinSql });
      assert.equal(joinRes.ok, true);
      assert.equal(joinRes.totalRows, 3);
      assert.deepEqual(joinRes.previewRows[0], [
        1,
        "For Those About To Rock",
        "For Those About To Rock We Salute You",
      ]);
      const updatedResultMsg = [...postedMessages]
        .reverse()
        .find((m) => m.type === "queryResult" && m.executedSql === joinSql);
      assert.ok(updatedResultMsg);

      // Multi-sheet .xlsx attach (runs live when excel extension is available)
      try {
        const xlsxAttach = await execAttachSource(mockContext, {
          kind: "dataFile",
          path: workbookXlsx,
        });
        assert.equal(xlsxAttach.ok, true);
        assert.ok(
          xlsxAttach.newTables.some(
            (tbl) => tbl.tableRef === '"workbook"."Users"'
          ) &&
            xlsxAttach.newTables.some(
              (tbl) => tbl.tableRef === '"workbook"."Orders"'
            )
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("Failed to load DuckDB 'excel' extension")) {
          throw err;
        }
        t.diagnostic(`multi-sheet .xlsx attach skipped offline: ${msg}`);
      }

      // Chat participant routing & guards
      env.mockState.registeredChatHandler = null;
      registerDripViewChatParticipant(mockContext);
      assert.ok(typeof env.mockState.registeredChatHandler === "function");
      const registeredChatHandler = env.mockState.registeredChatHandler;

      const noopToken = {
        isCancellationRequested: false,
        onCancellationRequested() {
          return { dispose() {} };
        },
      };
      const createResponseStream = () => {
        const chunks = [];
        return {
          chunks,
          markdown(val) {
            chunks.push(val);
          },
          button() {},
          text() {
            return chunks.join("");
          },
        };
      };
      const streamParts = (parts) => ({
        async *[Symbol.asyncIterator]() {
          for (const part of parts) {
            yield part;
          }
        },
      });

      let invokeCount = 0;
      env.mockState.lmInvokeTool = async (name) => {
        invokeCount++;
        return {
          content: [
            new MockLanguageModelTextPart(
              JSON.stringify({ ok: true, tool: name, tables: ['"data"'] })
            ),
          ],
        };
      };

      // 1) Bare @dripview
      {
        let sendCalls = 0;
        const stream = createResponseStream();
        const res = await registeredChatHandler(
          {
            prompt: "   ",
            command: undefined,
            model: {
              id: "auto",
              family: "auto",
              vendor: "copilot",
              async sendRequest() {
                sendCalls++;
                throw new Error(
                  "should not call sendRequest for bare @dripview"
                );
              },
            },
            toolInvocationToken: undefined,
          },
          { history: [] },
          stream,
          noopToken
        );
        assert.equal(sendCalls, 0);
        assert.equal(res?.errorDetails, undefined);
        assert.ok(stream.text().includes('"data"'));
      }

      // 2) Copilot Auto primary path
      {
        invokeCount = 0;
        let sendCalls = 0;
        const autoModel = {
          id: "auto",
          family: "auto",
          vendor: "copilot",
          async sendRequest(messages) {
            sendCalls++;
            const lastUser = [...messages]
              .reverse()
              .find((m) => m.role === "user");
            const hasText = lastUser?.content?.some(
              (p) =>
                p instanceof MockLanguageModelTextPart &&
                p.value.trim().length > 0
            );
            if (!hasText) {
              throw new Error(
                "Auto mode needs a prompt or a command to route a request."
              );
            }
            if (sendCalls === 1) {
              return {
                stream: streamParts([
                  new MockLanguageModelToolCallPart(
                    "c1",
                    "dripview_get_active_context",
                    {}
                  ),
                ]),
              };
            }
            return {
              stream: streamParts([
                new MockLanguageModelTextPart("Joined and counted tracks."),
              ]),
            };
          },
        };
        const stream = createResponseStream();
        const res = await registeredChatHandler(
          {
            prompt: "count songs per album",
            command: undefined,
            model: autoModel,
            toolInvocationToken: undefined,
          },
          { history: [] },
          stream,
          noopToken
        );
        assert.equal(res?.errorDetails, undefined);
        assert.equal(sendCalls, 2);
        assert.equal(invokeCount, 1);
        assert.ok(stream.text().includes("Joined and counted tracks."));
      }

      // 3) Copilot Auto Fallback A
      {
        invokeCount = 0;
        let sendCalls = 0;
        const strictTailAutoModel = {
          id: "auto",
          family: "auto",
          vendor: "copilot",
          async sendRequest(messages) {
            sendCalls++;
            const lastMsg = messages[messages.length - 1];
            const hasToolResult = lastMsg?.content?.some(
              (p) => p instanceof MockLanguageModelToolResultPart
            );
            if (hasToolResult) {
              throw new Error(
                "Auto mode needs a prompt or a command to route a request."
              );
            }
            if (sendCalls === 1) {
              return {
                stream: streamParts([
                  new MockLanguageModelToolCallPart(
                    "c2",
                    "dripview_get_active_context",
                    {}
                  ),
                ]),
              };
            }
            return {
              stream: streamParts([
                new MockLanguageModelTextPart("Recovered via Fallback A."),
              ]),
            };
          },
        };
        const stream = createResponseStream();
        const res = await registeredChatHandler(
          {
            prompt: "inspect columns",
            command: undefined,
            model: strictTailAutoModel,
            toolInvocationToken: undefined,
          },
          { history: [] },
          stream,
          noopToken
        );
        assert.equal(res?.errorDetails, undefined);
        assert.equal(sendCalls, 3);
        assert.equal(invokeCount, 1);
        assert.ok(stream.text().includes("Recovered via Fallback A."));
      }

      // 4) Copilot Auto Fallback B
      {
        invokeCount = 0;
        let autoCalls = 0;
        let concreteCalls = 0;
        let seenCombinedResultOnConcrete = false;
        const refusingAutoModel = {
          id: "auto",
          family: "auto",
          vendor: "copilot",
          async sendRequest() {
            autoCalls++;
            if (autoCalls === 1) {
              return {
                stream: streamParts([
                  new MockLanguageModelToolCallPart(
                    "c3",
                    "dripview_get_active_context",
                    {}
                  ),
                ]),
              };
            }
            throw new Error(
              "Auto mode needs a prompt or a command to route a request."
            );
          },
        };
        const concreteModel = {
          id: "gpt-4o",
          family: "gpt-4o",
          vendor: "copilot",
          async sendRequest(messages) {
            concreteCalls++;
            const lastMsg = messages[messages.length - 1];
            seenCombinedResultOnConcrete = Boolean(
              lastMsg?.content?.some(
                (p) => p instanceof MockLanguageModelToolResultPart
              )
            );
            return {
              stream: streamParts([
                new MockLanguageModelTextPart("Recovered via concrete model."),
              ]),
            };
          },
        };
        env.mockState.selectChatModels = async () => [
          refusingAutoModel,
          concreteModel,
        ];
        const stream = createResponseStream();
        const res = await registeredChatHandler(
          {
            prompt: "run analysis",
            command: undefined,
            model: refusingAutoModel,
            toolInvocationToken: undefined,
          },
          { history: [] },
          stream,
          noopToken
        );
        assert.equal(res?.errorDetails, undefined);
        assert.equal(autoCalls, 3);
        assert.equal(concreteCalls, 1);
        assert.equal(seenCombinedResultOnConcrete, true);
        assert.ok(stream.text().includes("Recovered via concrete model."));
        env.mockState.selectChatModels = async () => [];
      }

      // 5) History filtering, alternating roles, empty-stream guard, and errorDetails handling
      {
        let recordedMessages = [];
        const inspectModel = {
          id: "gpt-4o",
          family: "gpt-4o",
          vendor: "copilot",
          async sendRequest(messages) {
            recordedMessages = messages;
            return { stream: streamParts([]) };
          },
        };
        const streamEmpty = createResponseStream();
        const resOk = await registeredChatHandler(
          {
            prompt: "follow up question",
            command: undefined,
            model: inspectModel,
            toolInvocationToken: undefined,
          },
          {
            history: [
              new MockChatRequestTurn("first ok question"),
              new MockChatResponseTurn([
                new MockChatResponseMarkdownPart("first ok answer"),
              ]),
              new MockChatRequestTurn("failed question"),
              new MockChatResponseTurn(
                [
                  new MockChatResponseMarkdownPart(
                    "DripView AI error: transient failure"
                  ),
                ],
                { errorDetails: { message: "transient failure" } }
              ),
            ],
          },
          streamEmpty,
          noopToken
        );
        assert.equal(resOk?.errorDetails, undefined);
        assert.deepEqual(
          recordedMessages.map((m) => m.role),
          ["user", "assistant", "user"]
        );
        const firstUserText = recordedMessages[0].content
          .map((p) => (p instanceof MockLanguageModelTextPart ? p.value : ""))
          .join("");
        assert.ok(
          firstUserText.includes("DripView SQL & Data assistant") &&
            firstUserText.includes("first ok question")
        );
        assert.ok(
          !recordedMessages.some((m) =>
            m.content.some(
              (p) =>
                p instanceof MockLanguageModelTextPart &&
                (p.value.includes("failed question") ||
                  p.value.includes("transient failure"))
            )
          )
        );
        assert.ok(streamEmpty.text().includes("empty response"));

        const failingModel = {
          id: "gpt-4o",
          family: "gpt-4o",
          vendor: "copilot",
          async sendRequest() {
            throw new Error("boom");
          },
        };
        const streamErr = createResponseStream();
        const resErr = await registeredChatHandler(
          {
            prompt: "cause error",
            command: undefined,
            model: failingModel,
            toolInvocationToken: undefined,
          },
          { history: [] },
          streamErr,
          noopToken
        );
        assert.equal(resErr?.errorDetails?.message, "boom");
        assert.equal(streamErr.text(), "");
      }
    } finally {
      aiSessionRegistry.unregister(tracksUri, regEntry);
      session.dispose();
    }
  });
});
