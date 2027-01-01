import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  createMockContext,
  createMockWebview,
  loadTestEnv,
  writeMinimalXlsx,
} from "./harness";

let env;

beforeAll(async () => {
  env = await loadTestEnv();
});

afterAll(() => {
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

  it("runs AI tools workflow end-to-end and opens /dripview skill in Chat", async (ctx) => {
    const {
      DripViewSession,
      sessionRegistry: aiSessionRegistry,
      execGetActiveContext,
      execDiscoverSources,
      execAttachSource,
      execRunQuery,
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

      // Ask AI opens Chat with the /dripview skill and SKILL.md references all tools
      env.mockState.lastExecutedCommand = null;
      await dispatch({ type: "openAiChat" });
      assert.deepEqual(env.mockState.lastExecutedCommand, {
        command: "workbench.action.chat.open",
        args: [{ query: "/dripview ", isPartialQuery: true }],
      });

      const skillPath = resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../skills/dripview/SKILL.md"
      );
      const skillText = readFileSync(skillPath, "utf8");
      assert.match(skillText, /^---\s*\n[\s\S]*name:\s*dripview\b/);
      assert.match(skillText, /\buser-invocable:\s*true\b/);
      assert.match(skillText, /\bdisable-model-invocation:\s*true\b/);
      for (const toolName of [
        "dripview_get_active_context",
        "dripview_discover_sources",
        "dripview_attach_source",
        "dripview_run_query",
      ]) {
        assert.ok(
          skillText.includes(toolName),
          `Expected SKILL.md to reference ${toolName}`
        );
      }
    } finally {
      aiSessionRegistry.unregister(tracksUri, regEntry);
      session.dispose();
    }
  });
});
