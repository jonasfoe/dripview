import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import esbuild from "esbuild";
import { Window } from "happy-dom";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  formatScratchpadLabel,
} from "../../src/scratchpadUri";
import {
  BorrowedSessionProvider,
  registerBorrowedSession,
  unregisterBorrowedSession,
} from "../../src/sqlRunner/borrowedProvider";
import {
  SQL_WORKSPACE_SCRATCHPAD_URI,
  createFileCompanionUri,
  createRemoteCompanionUri,
  createTabCompanionUri,
  formatCompanionTabLabel,
  parseCompanionUri,
} from "../../src/sqlRunner/companionUri";
import {
  findSqlStatements,
  findStatementAtOffset,
} from "../../src/sqlRunner/sqlStatement";
import { SqlCodeLensProvider } from "../../src/sqlRunner/sqlCodeLens";
import {
  computeSqlCompletions,
  formatIdentifierForCompletion,
  isInsideStringOrComment,
} from "../../src/sqlRunner/sqlCompletion";
import {
  SqlTargetStore,
  formatStatusBarText,
  isWritableDuckDbPath,
  resolveSqlCodeLensEnabled,
  resolveSqlToolsEnabled,
} from "../../src/sqlRunner/targetStore";
import {
  REPO_ROOT,
  createMockContext,
  createMockWebview,
  loadTestEnv,
} from "./harness";

let env: Awaited<ReturnType<typeof loadTestEnv>>;
let testDir: string;
let webviewBundleCode: string;

beforeAll(async () => {
  env = await loadTestEnv();
  testDir = join(env.workDir, "sql-runner-tests");
  mkdirSync(testDir, { recursive: true });
  const built = await esbuild.build({
    entryPoints: [join(REPO_ROOT, "src/webview/main.ts")],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    target: "es2022",
  });
  webviewBundleCode = built.outputFiles[0].text;
});

afterAll(() => {
  env?.dispose();
});

describe("sqlStatement lexer and cursor resolution", () => {
  it("splits top-level statements while ignoring semicolons in strings and comments", () => {
    const sql = [
      "-- leading comment; ignore me",
      "SELECT 'a;b' AS x, \"c;d\" AS y;",
      "/* multi-line;",
      "   comment */",
      "SELECT 2 AS z",
      "FROM dual;",
    ].join("\n");
    const parsed = findSqlStatements(sql, "duckdb");
    assert.equal(parsed.ambiguousReason, undefined);
    assert.equal(parsed.statements.length, 2);
    assert.equal(parsed.statements[0].text, "SELECT 'a;b' AS x, \"c;d\" AS y");
    assert.equal(parsed.statements[0].startLine, 1);
    assert.equal(parsed.statements[1].text, "SELECT 2 AS z\nFROM dual");
    assert.equal(parsed.statements[1].startLine, 4);
  });

  it("handles PostgreSQL dollar-quoted strings and nested block comments", () => {
    const sql =
      "/* outer /* inner; */ still comment */ SELECT $tag$hello;world$tag$ AS s; SELECT 2;";
    const parsed = findSqlStatements(sql, "postgres");
    assert.equal(parsed.ambiguousReason, undefined);
    assert.equal(parsed.statements.length, 2);
    assert.equal(parsed.statements[0].text, "SELECT $tag$hello;world$tag$ AS s");
    assert.equal(parsed.statements[1].text, "SELECT 2");
  });

  it("handles MySQL # comments, backticks, --1 unary minus, and executable comments", () => {
    const sql =
      "# hash; comment\nSELECT `a;b`, --1 AS pos /*!50003 , 42 */ FROM t; SELECT 9;";
    const parsed = findSqlStatements(sql, "mysql");
    assert.equal(parsed.ambiguousReason, undefined);
    assert.equal(parsed.statements.length, 2);
    assert.ok(parsed.statements[0].text.includes("/*!50003 , 42 */"));
    assert.equal(parsed.statements[1].text, "SELECT 9");
  });

  it("flags DELIMITER, MySQL compound routines, and unclosed literals as ambiguous", () => {
    const delim = findSqlStatements("DELIMITER //\nSELECT 1//", "mysql");
    assert.ok(delim.ambiguousReason?.includes("DELIMITER"));

    const proc = findSqlStatements(
      "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END;",
      "mysql"
    );
    assert.ok(proc.ambiguousReason?.includes("BEGIN"));

    const unclosed = findSqlStatements("SELECT 'oops", "duckdb");
    assert.ok(unclosed.ambiguousReason?.includes("Unterminated"));
  });

  it("resolves statement at cursor cleanly across boundaries", () => {
    const sql = "SELECT 1;\n\nSELECT 2;\nSELECT 3;";
    const first = findStatementAtOffset(sql, 3, "duckdb");
    assert.equal(first.kind, "statement");
    assert.equal(first.span.text, "SELECT 1");

    const afterSemiSameLine = findStatementAtOffset(sql, 9, "duckdb");
    assert.equal(afterSemiSameLine.kind, "statement");
    assert.equal(afterSemiSameLine.span.text, "SELECT 1");

    const onBlankLine = findStatementAtOffset(sql, 10, "duckdb");
    assert.equal(onBlankLine.kind, "statement");
    assert.equal(onBlankLine.span.text, "SELECT 2");

    const empty = findStatementAtOffset("  -- only comment\n", 4, "duckdb");
    assert.equal(empty.kind, "empty");
  });
});

describe("companionUri and targetStore", () => {
  it("round-trips file, tab, and remote companion URIs and formats workspace scratchpad", () => {
    const expectedFilePath = resolve("/tmp/data dir/sales.parquet");
    const fileUri = createFileCompanionUri(expectedFilePath);
    const parsedFile = parseCompanionUri(fileUri);
    assert.deepEqual(parsedFile, {
      kind: "file",
      fsPath: expectedFilePath,
      label: "sales.parquet",
    });

    const tabUri = createTabCompanionUri("/tmp/a.parquet", "a.parquet");
    const parsedTab = parseCompanionUri(tabUri);
    assert.deepEqual(parsedTab, {
      kind: "tab",
      sessionKey: "/tmp/a.parquet",
      label: "a.parquet",
    });

    const remoteUri = createRemoteCompanionUri(
      "dripdb://mysql/dev-1",
      "native",
      "dev-mysql"
    );
    const parsedRemote = parseCompanionUri(remoteUri);
    assert.deepEqual(parsedRemote, {
      kind: "remote",
      dripDbUri: "dripdb://mysql/dev-1",
      engine: "native",
      label: "dev-mysql",
    });
    assert.equal(formatCompanionTabLabel(parsedRemote!), "dev-mysql (native)");

    assert.equal(
      formatScratchpadLabel(SQL_WORKSPACE_SCRATCHPAD_URI),
      "SQL Scratchpad"
    );
  });

  it("applies progressive-disclosure gating matrix for sqlTools and sqlCodeLens", () => {
    assert.equal(
      resolveSqlToolsEnabled({
        setting: "auto",
        hasConnectionProvider: false,
        hasExplicitBinding: false,
      }),
      false
    );
    assert.equal(
      resolveSqlToolsEnabled({
        setting: "auto",
        hasConnectionProvider: true,
        hasExplicitBinding: false,
      }),
      true
    );
    assert.equal(
      resolveSqlToolsEnabled({
        setting: "auto",
        hasConnectionProvider: false,
        hasExplicitBinding: true,
      }),
      true
    );
    assert.equal(
      resolveSqlToolsEnabled({
        setting: "always",
        hasConnectionProvider: false,
        hasExplicitBinding: false,
      }),
      true
    );
    assert.equal(
      resolveSqlToolsEnabled({
        setting: "off",
        hasConnectionProvider: true,
        hasExplicitBinding: true,
      }),
      false
    );

    assert.equal(
      resolveSqlCodeLensEnabled({
        toolsSetting: "auto",
        toolsEnabled: false,
        codeLensSetting: "auto",
      }),
      false
    );
    assert.equal(
      resolveSqlCodeLensEnabled({
        toolsSetting: "auto",
        toolsEnabled: true,
        codeLensSetting: "auto",
      }),
      true
    );
    assert.equal(
      resolveSqlCodeLensEnabled({
        toolsSetting: "auto",
        toolsEnabled: false,
        codeLensSetting: "always",
      }),
      true
    );
    assert.equal(
      resolveSqlCodeLensEnabled({
        toolsSetting: "off",
        toolsEnabled: false,
        codeLensSetting: "always",
      }),
      false
    );
    assert.equal(
      resolveSqlCodeLensEnabled({
        toolsSetting: "always",
        toolsEnabled: true,
        codeLensSetting: "off",
      }),
      false
    );
  });

  it("persists bindings in SqlTargetStore and formats status bar text", async () => {
    const data = new Map<string, unknown>();
    const store = new SqlTargetStore({
      get: <T,>(k: string, d?: T) => (data.has(k) ? (data.get(k) as T) : d),
      update: async (k: string, v: unknown) => {
        data.set(k, v);
      },
    });
    assert.deepEqual(store.get("/a.sql"), { kind: "followActive" });
    assert.equal(store.hasExplicitBinding("/a.sql"), false);

    await store.set("/a.sql", {
      kind: "dripdb",
      uri: "dripdb://mysql/1",
      name: "dev-mysql",
      dialect: "mysql",
      engine: "native",
    });
    assert.equal(store.hasExplicitBinding("/a.sql"), true);
    assert.equal(
      formatStatusBarText(store.get("/a.sql")),
      "$(database) dev-mysql · native · RO"
    );
  });
});

describe("DuckDBProvider file_search_path and companion session flow", () => {
  it("queries relative CSV files from a Scratchpad via file_search_path", async () => {
    const csvDir = join(testDir, "rel-data");
    mkdirSync(csvDir, { recursive: true });
    writeFileSync(join(csvDir, "orders.csv"), "id,amount\n1,42\n2,99\n", "utf8");

    const { DuckDBProvider } = env.exports;
    const prov = new DuckDBProvider(
      SQL_WORKSPACE_SCRATCHPAD_URI,
      undefined,
      undefined,
      { sourceLabel: "SQL Scratchpad" }
    );
    try {
      await prov.connect();
      await prov.setFileSearchPaths([csvDir]);
      const res = await prov.runQuery("SELECT COUNT(*)::INT AS cnt FROM 'orders.csv'");
      assert.equal(res.rows[0][0], 2);
    } finally {
      prov.dispose();
    }
  });

  it("supports BorrowedSessionProvider, runExternalSql, and companionMode/detachCompanion", async () => {
    const csvPath = join(testDir, "borrowed.csv");
    writeFileSync(csvPath, "id,label\n1,alpha\n2,beta\n", "utf8");
    const fileUri = env.mockVscode.Uri.file(csvPath);
    const mockContext = createMockContext(env.mockVscode);
    const srcWv = createMockWebview();
    const { DripViewSession } = env.exports.ai;
    const sourceSession = new DripViewSession(mockContext, srcWv.webview, fileUri);

    const key = csvPath;
    registerBorrowedSession(key, () => sourceSession);
    const compWv = createMockWebview();
    const companionUri = env.mockVscode.Uri.parse(
      createTabCompanionUri(key, "borrowed.csv")
    );
    const companionSession = new DripViewSession(
      mockContext,
      compWv.webview,
      companionUri,
      undefined,
      undefined,
      {
        companion: {
          sourceFileName: "queries.sql",
          sourceFilePath: join(testDir, "queries.sql"),
          targetLabel: "borrowed.csv",
          readOnly: true,
        },
      }
    );

    try {
      await sourceSession.initialize();
      await companionSession.initialize();
      await compWv.dispatch({ type: "ready" });

      const compMsg = compWv.postedMessages.find(
        (m: { type: string }) => m.type === "companionMode"
      );
      assert.ok(compMsg);
      assert.equal(compMsg.active, true);
      assert.equal(compMsg.sourceFileName, "queries.sql");

      await companionSession.runExternalSql("SELECT label FROM data WHERE id = 2");
      const lastResult = [...compWv.postedMessages]
        .reverse()
        .find((m: { type: string }) => m.type === "queryResult");
      assert.ok(lastResult);
      assert.equal(lastResult.rows[0][0], "beta");

      await compWv.dispatch({ type: "detachCompanion" });
      const detachMsg = [...compWv.postedMessages]
        .reverse()
        .find((m: { type: string }) => m.type === "companionMode");
      assert.equal(detachMsg.active, false);

      // Disposing companion must not dispose the borrowed source session provider.
      const borrowed = new BorrowedSessionProvider(key, "borrowed.csv");
      borrowed.dispose();
      const checkRes = await sourceSession.getProvider()!.runQuery("SELECT COUNT(*)::INT FROM data");
      assert.equal(checkRes.rows[0][0], 2);
    } finally {
      unregisterBorrowedSession(key);
      companionSession.dispose();
      sourceSession.dispose();
    }
  });
});

describe("webview companion bar chrome", () => {
  it("hides query bar on companionMode, toggles SQL, exposes sidebar expand, and detaches", async () => {
    const mockWv = {
      cspSource: "vscode-webview://smoke",
      asWebviewUri: (uri: unknown) => uri,
    };
    const html = env.exports.ai.getViewerHtml(
      mockWv,
      env.mockVscode.Uri.file(REPO_ROOT),
      "/tmp/sample.csv",
      "sample.csv"
    );

    const win = new Window({
      url: "https://dripview.local/",
      width: 1280,
      height: 800,
      settings: {
        disableJavaScriptFileLoading: true,
        disableCSSFileLoading: true,
      },
    });
    win.document.write(html);
    win.document.close();
    win.document.getElementById("query-editor")?.removeAttribute("data-editor-src");

    const posted: Array<Record<string, unknown>> = [];
    const listeners = new Set<(msg: unknown) => void>();
    (win as unknown as Record<string, unknown>).__DRIPVIEW_BRIDGE__ = {
      postMessage(msg: unknown) {
        posted.push(JSON.parse(JSON.stringify(msg)));
      },
      onMessage(cb: (msg: unknown) => void) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    const send = (msg: unknown) => {
      for (const cb of [...listeners]) cb(msg);
    };

    try {
      win.eval(webviewBundleCode);
      const doc = win.document;
      const companionBar = doc.getElementById("companion-bar")!;
      const queryBar = doc.getElementById("query-bar")!;
      const queryResizer = doc.getElementById("query-resizer")!;
      const expandBtn = doc.getElementById("companion-expand-btn")!;
      const detachBtn = doc.getElementById("companion-detach-btn")!;
      const rwBadge = doc.getElementById("companion-rw-badge")!;
      const multiBadge = doc.getElementById("companion-multi-badge")!;
      const targetLabel = doc.getElementById("companion-target-label")!;
      const engineModeBtn = doc.getElementById("engine-mode-btn")!;
      const sourceName = doc.getElementById("companion-source-name")!;
      const sidebarCollapseBtn = doc.getElementById("sidebar-collapse-btn")!;
      const companionSidebarExpandBtn = doc.getElementById(
        "companion-sidebar-expand-btn"
      )!;

      // Default: companion bar hidden, query bar visible.
      assert.equal(companionBar.style.display, "none");
      assert.notEqual(queryBar.style.display, "none");

      // Simulate remote native engine state.
      send({
        type: "engineState",
        engineKind: "native",
        sqlDialect: "mysql",
        isRemote: true,
        remoteDialect: "mysql",
        canSwitchEngine: true,
        switchTarget: "duckdb",
      });

      // Activate companion mode with RW + multi.
      send({
        type: "companionMode",
        active: true,
        sourceFileName: "analysis.sql",
        sourceFilePath: "/tmp/analysis.sql",
        targetLabel: "dev-mysql · native",
        readOnly: false,
        multiStatement: true,
      });
      assert.equal(companionBar.style.display, "flex");
      assert.equal(sourceName.textContent, "analysis.sql");
      assert.equal(targetLabel.textContent, "dev-mysql · native ▾");
      assert.equal(rwBadge.style.display, "inline-flex");
      assert.equal(multiBadge.style.display, "inline-flex");
      assert.equal(queryBar.style.display, "none");
      assert.equal(queryResizer.style.display, "none");
      assert.equal(expandBtn.textContent, "Expand SQL");

      // Clicking engine pill in companion mode syncs through companionAction.
      engineModeBtn.click();
      assert.ok(
        posted.some(
          (m) => m.type === "companionAction" && m.action === "toggleEngine"
        )
      );

      // Clicking companion target pill opens options menu and dispatches actions.
      targetLabel.click();
      const menu = doc.querySelector(".context-menu");
      assert.ok(menu);
      const menuItems = Array.from(menu!.querySelectorAll(".dropdown-item"));
      const multiItem = menuItems.find((el) =>
        el.textContent?.includes("Multi-statement")
      ) as HTMLElement | undefined;
      assert.ok(multiItem);
      multiItem!.click();
      assert.ok(
        posted.some(
          (m) => m.type === "companionAction" && m.action === "toggleMulti"
        )
      );

      targetLabel.click();
      const targetMenu = doc.querySelector(".context-menu")!;
      const changeTargetItem = Array.from(
        targetMenu.querySelectorAll(".dropdown-item")
      ).find((el) => el.textContent?.includes("Change SQL Target")) as
        | HTMLElement
        | undefined;
      assert.ok(changeTargetItem);
      changeTargetItem!.click();
      assert.ok(
        posted.some(
          (m) => m.type === "companionAction" && m.action === "selectTarget"
        )
      );

      // Turning off multiStatement hides the multi badge.
      send({
        type: "companionMode",
        active: true,
        sourceFileName: "analysis.sql",
        sourceFilePath: "/tmp/analysis.sql",
        targetLabel: "dev-mysql · native",
        readOnly: true,
        multiStatement: false,
      });
      assert.equal(rwBadge.style.display, "none");
      assert.equal(multiBadge.style.display, "none");

      // Non-remote .duckdb companion with canToggleWrite shows Access toggle in menu.
      send({
        type: "engineState",
        engineKind: "duckdb",
        sqlDialect: "duckdb",
        isRemote: false,
        canSwitchEngine: false,
      });
      send({
        type: "companionMode",
        active: true,
        sourceFileName: "local.sql",
        sourceFilePath: "/tmp/local.sql",
        targetLabel: "warehouse.duckdb",
        readOnly: true,
        multiStatement: false,
        canToggleWrite: true,
      });
      targetLabel.click();
      const duckdbMenu = doc.querySelector(".context-menu")!;
      assert.ok(
        Array.from(duckdbMenu.querySelectorAll(".dropdown-item")).some((el) =>
          el.textContent?.includes("Access: Read-Only")
        )
      );
      doc.body.click();

      // Collapse sidebar while query bar is hidden -> companion expand button appears.
      sidebarCollapseBtn.click();
      assert.equal(companionSidebarExpandBtn.style.display, "flex");
      companionSidebarExpandBtn.click();
      assert.equal(companionSidebarExpandBtn.style.display, "none");

      // Toggle SQL editor open and back closed.
      expandBtn.click();
      assert.equal(queryBar.style.display, "");
      assert.equal(expandBtn.textContent, "Hide SQL");
      expandBtn.click();
      assert.equal(queryBar.style.display, "none");
      assert.equal(expandBtn.textContent, "Expand SQL");

      // Detach restores query bar and returns engine pill to direct switchEngine.
      send({
        type: "engineState",
        engineKind: "native",
        sqlDialect: "mysql",
        isRemote: true,
        remoteDialect: "mysql",
        canSwitchEngine: true,
        switchTarget: "duckdb",
      });
      detachBtn.click();
      assert.equal(companionBar.style.display, "none");
      assert.equal(queryBar.style.display, "");
      assert.ok(posted.some((m) => m.type === "detachCompanion"));
      engineModeBtn.click();
      assert.ok(
        posted.some((m) => m.type === "switchEngine" && m.target === "duckdb")
      );

      // Status result card renders DML/DDL summaries and hides on next queryResult.
      const statusCard = doc.getElementById("status-result-card")!;
      send({
        type: "statusResult",
        tabId: 7,
        label: "UPDATE",
        status: {
          command: "UPDATE",
          affectedRows: 12,
          changedRows: 10,
          warningCount: 1,
          info: "Rows matched: 12 Changed: 10",
          timeMs: 18,
        },
      });
      assert.equal(statusCard.style.display, "flex");
      assert.ok(statusCard.textContent?.includes("UPDATE"));
      assert.ok(statusCard.textContent?.includes("12"));
      assert.ok(statusCard.textContent?.includes("Rows matched: 12"));

      send({
        type: "queryResult",
        resultId: 9,
        columns: [{ name: "n", type: "INT" }],
        rows: [[1]],
        totalRows: 1,
        timeMs: 1,
        page: 0,
        pageSize: 500,
      });
      assert.equal(statusCard.style.display, "none");
    } finally {
      await win.happyDOM.close();
    }
  });
});

describe("Phase 3 multi-statement, RW binding, and DDL refresh", () => {
  it("persists readOnly/multiStatement flags and formats RW + multi badges", async () => {
    const data = new Map<string, unknown>();
    const store = new SqlTargetStore({
      get: <T,>(k: string, d?: T) => (data.has(k) ? (data.get(k) as T) : d),
      update: async (k: string, v: unknown) => {
        data.set(k, v);
      },
    });
    await store.setBinding("/dev.sql", {
      target: {
        kind: "dripdb",
        uri: "dripdb://mysql/1",
        name: "dev-mysql",
        dialect: "mysql",
        engine: "native",
      },
      readOnly: false,
      multiStatement: true,
    });
    const b = store.getBinding("/dev.sql");
    assert.equal(b.readOnly, false);
    assert.equal(b.multiStatement, true);
    assert.equal(
      formatStatusBarText(b.target, {
        readOnly: b.readOnly,
        multiStatement: b.multiStatement,
      }),
      "$(database) dev-mysql · native · RW · multi"
    );
  });

  it("handles multi-statement executeUserSql batch, status tab selection, DDL refresh, and keeps AI read-only", async () => {
    let schemaCalls = 0;
    const prevExec = env.mockApi.executeUserSql;
    const prevGetSchema = env.mockApi.getSchema;
    const prevRemoteEngine = env.mockState.remoteEngine;
    env.mockState.remoteEngine = "native";

    env.mockApi.getSchema = async () => {
      schemaCalls++;
      return {
        tables: [
          {
            name: schemaCalls > 1 ? "created_tbl" : "users",
            rowCount: 1,
            columns: [{ name: "id", type: "INT" }],
          },
        ],
      };
    };
    env.mockApi.executeUserSql = async () => ({
      entries: [
        {
          kind: "status",
          command: "CREATE",
          affectedRows: 0,
          timeMs: 4,
        },
        {
          kind: "rows",
          columns: [{ name: "id", type: "INT" }],
          rows: [[1], [2]],
          totalRows: 2,
          timeMs: 3,
        },
        {
          kind: "rows",
          columns: [{ name: "label", type: "VARCHAR" }],
          rows: [["done"]],
          totalRows: 1,
          timeMs: 2,
        },
      ],
      totalTimeMs: 9,
    });

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const { DripViewSession } = env.exports.ai;
    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.parse("dripdb://mysql/conn-1"),
      undefined,
      undefined,
      { engineOverride: "native" }
    );

    try {
      await session.initialize();
      await dispatch({ type: "ready" });
      const initialSchemaCalls = schemaCalls;

      await session.runExternalSql(
        "CREATE TABLE created_tbl (id INT); SELECT 1 AS id; SELECT 'done' AS label;",
        { readOnly: false, multiStatement: true }
      );

      // DDL triggered background schema refresh.
      assert.ok(schemaCalls > initialSchemaCalls);

      // 3 Result Tabs created (1 status + 2 row sets), tab bar shown.
      const tabsMsg = [...postedMessages].reverse().find((m: any) => m.type === "resultTabs");
      assert.equal(tabsMsg.showBar, true);
      assert.equal(tabsMsg.tabs.length, 3);
      assert.equal(tabsMsg.tabs[0].kind, "status");

      // Selecting the status tab emits statusResult.
      await dispatch({ type: "selectResultTab", tabId: tabsMsg.tabs[0].id });
      const statusMsg = [...postedMessages].reverse().find((m: any) => m.type === "statusResult");
      assert.ok(statusMsg);
      assert.equal(statusMsg.status.command, "CREATE");

      // AI tool stays strictly read-only even after RW human execution.
      const aiWrite = await session.aiRunQuery("DELETE FROM users");
      assert.equal(aiWrite.ok, false);
    } finally {
      env.mockApi.executeUserSql = prevExec;
      env.mockApi.getSchema = prevGetSchema;
      env.mockState.remoteEngine = prevRemoteEngine;
      session.dispose();
    }
  });

  it("monotonically numbers pinned and subsequent result tabs in native executeUserSql mode", async () => {
    const prevExec = env.mockApi.executeUserSql;
    const prevGetSchema = env.mockApi.getSchema;
    const prevRemoteEngine = env.mockState.remoteEngine;
    env.mockState.remoteEngine = "native";

    env.mockApi.getSchema = async () => ({
      tables: [
        {
          name: "users",
          rowCount: 2,
          columns: [{ name: "id", type: "INT" }],
        },
      ],
    });
    env.mockApi.executeUserSql = async () => ({
      entries: [
        {
          kind: "rows",
          columns: [{ name: "id", type: "INT" }],
          rows: [[1]],
          totalRows: 1,
          timeMs: 2,
        },
      ],
      totalTimeMs: 2,
    });

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const { DripViewSession } = env.exports.ai;
    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.parse("dripdb://mysql/conn-1"),
      undefined,
      undefined,
      { engineOverride: "native" }
    );

    const lastTabs = () =>
      [...postedMessages].reverse().find((m: any) => m.type === "resultTabs");

    try {
      await session.initialize();
      await dispatch({ type: "ready" });

      await session.runExternalSql("SELECT 1 AS id", {
        readOnly: true,
        multiStatement: false,
      });
      const t1 = lastTabs();
      assert.deepEqual(
        t1.tabs.map((t: any) => t.label),
        ["Result 1"]
      );
      await dispatch({
        type: "pinResultTab",
        tabId: t1.tabs[0].id,
        pinned: true,
      });

      await session.runExternalSql("SELECT 2 AS id", {
        readOnly: true,
        multiStatement: false,
      });
      const t2 = lastTabs();
      assert.deepEqual(
        t2.tabs.map((t: any) => t.label),
        ["Result 1", "Result 2"]
      );
      await dispatch({
        type: "pinResultTab",
        tabId: t2.tabs[1].id,
        pinned: true,
      });

      await session.runExternalSql("SELECT 3 AS id", {
        readOnly: true,
        multiStatement: false,
      });
      const t3 = lastTabs();
      assert.deepEqual(
        t3.tabs.map((t: any) => t.label),
        ["Result 1", "Result 2", "Result 3"]
      );
      assert.equal(t3.showBar, true);
    } finally {
      env.mockApi.executeUserSql = prevExec;
      env.mockApi.getSchema = prevGetSchema;
      env.mockState.remoteEngine = prevRemoteEngine;
      session.dispose();
    }
  });

  it("supports ephemeral Read/Write mode on local .duckdb files and releases the write lock", async () => {
    assert.equal(isWritableDuckDbPath("/tmp/warehouse.duckdb"), true);
    assert.equal(isWritableDuckDbPath("/tmp/data.DDB"), true);
    assert.equal(isWritableDuckDbPath("/tmp/legacy.db"), true);
    assert.equal(isWritableDuckDbPath("/tmp/data.parquet"), false);
    assert.equal(isWritableDuckDbPath("/tmp/data.sqlite"), false);

    const { DuckDBInstance } = await import("@duckdb/node-api");
    const { DuckDBProvider } = env.exports;
    const dbPath = join(testDir, "rw-local-test.duckdb");
    const initInst = await DuckDBInstance.create(dbPath);
    const initConn = await initInst.connect();
    await initConn.run("CREATE TABLE items (id INT PRIMARY KEY, label VARCHAR)");
    await initConn.run("INSERT INTO items VALUES (1, 'seed')");
    initConn.closeSync();
    initInst.closeSync();

    const p1 = new DuckDBProvider(dbPath);
    const p2 = new DuckDBProvider(dbPath);
    try {
      await p1.connect();
      // Read-only rejects writes.
      await assert.rejects(() =>
        p1.executeUserSql("INSERT INTO items VALUES (2, 'blocked')", {
          readOnly: true,
          multiStatement: false,
        })
      );

      // Single-statement guard rejects multiple statements when multiStatement is false.
      await assert.rejects(
        () =>
          p1.executeUserSql("SELECT 1; SELECT 2;", {
            readOnly: true,
            multiStatement: false,
          }),
        /Multiple SQL statements/i
      );

      // Read/Write multi-statement persists changes and emits status cards + row sets.
      const res = await p1.executeUserSql(
        `CREATE TABLE notes (id INT PRIMARY KEY, body VARCHAR);
INSERT INTO notes VALUES (1, 'alpha'), (2, 'beta');
SELECT id, body FROM notes ORDER BY id;
UPDATE notes SET body = 'alpha2' WHERE id = 1;
DELETE FROM notes WHERE id = 2;
DROP TABLE notes;
INSERT INTO items VALUES (2, 'written');`,
        { readOnly: false, multiStatement: true }
      );
      assert.equal(res.entries.length, 7);
      assert.deepEqual(res.entries[0], {
        kind: "status",
        command: "CREATE",
        affectedRows: 0,
        timeMs: res.entries[0].timeMs,
      });
      assert.equal(res.entries[1].kind, "status");
      assert.equal(res.entries[1].command, "INSERT");
      assert.equal(res.entries[1].affectedRows, 2);
      assert.equal(res.entries[2].kind, "rows");
      assert.deepEqual(res.entries[2].rows, [
        [1, "alpha"],
        [2, "beta"],
      ]);
      assert.equal(res.entries[3].kind, "status");
      assert.equal(res.entries[3].command, "UPDATE");
      assert.equal(res.entries[3].affectedRows, 1);
      assert.equal(res.entries[4].kind, "status");
      assert.equal(res.entries[4].command, "DELETE");
      assert.equal(res.entries[4].affectedRows, 1);
      assert.equal(res.entries[5].kind, "status");
      assert.equal(res.entries[5].command, "DROP");
      assert.equal(res.entries[6].kind, "status");
      assert.equal(res.entries[6].command, "INSERT");
      assert.equal(res.entries[6].affectedRows, 1);

      // Write lock is released immediately so another DuckDBProvider can open and read the persisted row.
      await p2.connect();
      const check = await p2.runQuery("SELECT id, label FROM items ORDER BY id");
      assert.deepEqual(check.rows, [
        [1, "seed"],
        [2, "written"],
      ]);
    } finally {
      p1.dispose();
      p2.dispose();
    }
  });
});

describe("sqlCompletion schema-backed autocomplete", () => {
  const sampleSchema = {
    tables: [
      {
        name: "Artist",
        tableName: "Artist",
        rowCount: 275,
        columns: [
          { name: "ArtistId", type: "INT" },
          { name: "Name", type: "VARCHAR" },
        ],
      },
      {
        name: "Track",
        tableName: "Track",
        rowCount: 3503,
        columns: [
          { name: "TrackId", type: "INT" },
          { name: "Name", type: "VARCHAR" },
          { name: "UnitPrice", type: "DECIMAL" },
          { name: "order", type: "INT" },
        ],
      },
      {
        name: "analytics.events",
        schema: "analytics",
        tableName: "events",
        rowCount: 120,
        columns: [
          { name: "event_id", type: "BIGINT" },
          { name: "event_name", type: "TEXT" },
        ],
      },
      {
        name: "Order Items",
        tableName: "Order Items",
        rowCount: 42,
        columns: [{ name: "Line Item", type: "INT" }],
      },
    ],
  };

  it("suggests dialect-quoted tables after FROM and JOIN", () => {
    const pgSql = "SELECT * FROM ";
    const pgItems = computeSqlCompletions({
      text: pgSql,
      offset: pgSql.length,
      schema: sampleSchema,
      dialect: "postgres",
    });
    assert.ok(pgItems.every((i) => i.kind === "table"));
    assert.equal(
      pgItems.find((i) => i.label === "Artist")?.insertText,
      '"Artist"'
    );
    assert.equal(
      pgItems.find((i) => i.label === "analytics.events")?.insertText,
      "analytics.events"
    );
    assert.equal(
      pgItems.find((i) => i.label === "Order Items")?.insertText,
      '"Order Items"'
    );

    const mysqlSql = "SELECT * FROM Track JOIN ";
    const mysqlItems = computeSqlCompletions({
      text: mysqlSql,
      offset: mysqlSql.length,
      schema: sampleSchema,
      dialect: "mysql",
    });
    assert.equal(
      mysqlItems.find((i) => i.label === "Track")?.insertText,
      "Track"
    );
    assert.equal(
      mysqlItems.find((i) => i.label === "Order Items")?.insertText,
      "`Order Items`"
    );
    assert.equal(
      formatIdentifierForCompletion("order", "mysql"),
      "`order`"
    );
    assert.equal(
      formatIdentifierForCompletion("Artist", "postgres", true),
      "Artist"
    );
  });

  it("resolves dot-qualified aliases, direct tables, and schema prefixes", () => {
    const aliasSql = "SELECT a. FROM Artist a";
    const aliasItems = computeSqlCompletions({
      text: aliasSql,
      offset: aliasSql.indexOf("a.") + 2,
      schema: sampleSchema,
      dialect: "duckdb",
    });
    assert.deepEqual(
      aliasItems.map((i) => i.label),
      ["ArtistId", "Name"]
    );
    assert.ok(aliasItems.every((i) => i.kind === "column"));

    const tableSql = "SELECT Track. FROM Track";
    const tableItems = computeSqlCompletions({
      text: tableSql,
      offset: tableSql.indexOf("Track.") + 6,
      schema: sampleSchema,
      dialect: "mysql",
    });
    assert.deepEqual(
      tableItems.map((i) => i.label),
      ["TrackId", "Name", "UnitPrice", "order"]
    );
    assert.equal(
      tableItems.find((i) => i.label === "order")?.insertText,
      "`order`"
    );

    const schemaSql = "SELECT * FROM analytics.";
    const schemaItems = computeSqlCompletions({
      text: schemaSql,
      offset: schemaSql.length,
      schema: sampleSchema,
      dialect: "postgres",
    });
    assert.deepEqual(
      schemaItems.map((i) => i.label),
      ["events"]
    );
    assert.equal(schemaItems[0].kind, "table");
  });

  it("prioritizes referenced table columns above tables and other columns, respecting cap", () => {
    const sql = "SELECT  FROM Artist WHERE ";
    const items = computeSqlCompletions({
      text: sql,
      offset: 7,
      schema: sampleSchema,
      dialect: "duckdb",
      maxUnscopedColumns: 2,
    });
    const refCols = items.filter((i) => i.sortText.startsWith("0_"));
    const tables = items.filter((i) => i.sortText.startsWith("1_"));
    const otherCols = items.filter((i) => i.sortText.startsWith("2_"));
    assert.deepEqual(
      refCols.map((i) => i.label),
      ["ArtistId", "Name"]
    );
    assert.equal(tables.length, 4);
    assert.equal(otherCols.length, 2);
  });

  it("skips strings/comments and avoids double-quoting when already quoted", () => {
    assert.equal(
      isInsideStringOrComment("SELECT 'Track.'", 14, "duckdb"),
      true
    );
    assert.equal(
      isInsideStringOrComment("SELECT 1 -- FROM ", 17, "duckdb"),
      true
    );
    assert.equal(
      isInsideStringOrComment("SELECT 1 # FROM ", 16, "mysql"),
      true
    );
    assert.equal(
      isInsideStringOrComment('SELECT "Art', 11, "postgres"),
      false
    );
    assert.deepEqual(
      computeSqlCompletions({
        text: "SELECT 'Track.'",
        offset: 14,
        schema: sampleSchema,
        dialect: "duckdb",
      }),
      []
    );
    assert.deepEqual(
      computeSqlCompletions({
        text: "-- FROM ",
        offset: 8,
        schema: sampleSchema,
        dialect: "postgres",
      }),
      []
    );

    const quotedPrefix = 'SELECT * FROM "Art';
    const quotedItems = computeSqlCompletions({
      text: quotedPrefix,
      offset: quotedPrefix.length,
      schema: sampleSchema,
      dialect: "postgres",
    });
    assert.equal(
      quotedItems.find((i) => i.label === "Artist")?.insertText,
      "Artist"
    );
  });
});

describe("SqlCodeLensProvider and cancellation hardening", () => {
  it("gates CodeLens cleanly and omits Run lenses on ambiguous DELIMITER scripts", () => {
    let enabled = false;
    const provider = new SqlCodeLensProvider({
      isCodeLensEnabled: () => enabled,
      getTargetDialect: () => "mysql",
      getTargetLensLabel: () => "$(database) chinook · native · RO",
    });

    const makeDoc = (text: string, languageId = "sql") => {
      const lines = text.split("\n");
      return {
        languageId,
        uri: env.mockVscode.Uri.file("/tmp/test.sql"),
        lineCount: lines.length,
        getText: () => text,
      } as any;
    };

    try {
      assert.deepEqual(provider.provideCodeLenses(makeDoc("SELECT 1;")), []);
      enabled = true;
      assert.deepEqual(provider.provideCodeLenses(makeDoc("SELECT 1;", "plaintext")), []);

      const lenses = provider.provideCodeLenses(makeDoc("SELECT 1;\nSELECT 2;"));
      assert.equal(lenses.length, 3);
      assert.equal(lenses[0].command?.command, "dripview.sql.selectTarget");
      assert.equal(lenses[1].command?.title, "▶ Run");
      assert.equal(lenses[2].command?.title, "▶ Run");

      const delimLenses = provider.provideCodeLenses(
        makeDoc("DELIMITER //\nSELECT 1//")
      );
      assert.equal(delimLenses.length, 1);
      assert.equal(delimLenses[0].command?.command, "dripview.sql.selectTarget");
    } finally {
      provider.dispose();
    }
  });

  it("posts queryStarted and suppresses error banners when runExternalSql is cancelled", async () => {
    const prevExec = env.mockApi.executeUserSql;
    const prevGetSchema = env.mockApi.getSchema;
    const prevRemoteEngine = env.mockState.remoteEngine;
    env.mockState.remoteEngine = "native";
    env.mockApi.getSchema = async () => ({
      tables: [{ name: "users", rowCount: 1, columns: [{ name: "id", type: "INT" }] }],
    });

    let sawCancel = false;
    env.mockApi.executeUserSql = async (
      _uri: string,
      _sql: string,
      _opts: unknown,
      token?: { onCancellationRequested(cb: () => void): { dispose(): void } }
    ) => {
      return new Promise((_, reject) => {
        assert.ok(token, "Expected CancellationToken to be passed to executeUserSql");
        token.onCancellationRequested(() => {
          sawCancel = true;
          reject(new Error("SQL execution cancelled."));
        });
      });
    };

    const mockContext = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const { DripViewSession } = env.exports.ai;
    const session = new DripViewSession(
      mockContext,
      webview,
      env.mockVscode.Uri.parse("dripdb://mysql/conn-1"),
      undefined,
      undefined,
      { engineOverride: "native" }
    );

    try {
      await session.initialize();
      await dispatch({ type: "ready" });
      const beforeCount = postedMessages.length;

      const runPromise = session.runExternalSql("SELECT SLEEP(5)", {
        readOnly: true,
        multiStatement: false,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(
        postedMessages.slice(beforeCount).some((m: any) => m.type === "queryStarted")
      );

      await dispatch({ type: "cancelQuery" });
      await runPromise;

      const newMsgs = postedMessages.slice(beforeCount);
      assert.equal(sawCancel, true);
      assert.ok(newMsgs.some((m: any) => m.type === "queryCancelled"));
      assert.equal(
        newMsgs.some((m: any) => m.type === "error"),
        false
      );
    } finally {
      env.mockApi.executeUserSql = prevExec;
      env.mockApi.getSchema = prevGetSchema;
      env.mockState.remoteEngine = prevRemoteEngine;
      session.dispose();
    }
  });

  it("rejects DuckDBProvider.executeUserSql when pre-cancelled or remote write is disallowed", async () => {
    const { DuckDBProvider } = env.exports;
    const scratch = new DuckDBProvider("dripview-scratchpad://session/cancel-test");
    const remote = DuckDBProvider.forRemote(
      {
        id: "r-1",
        name: "RO DB",
        dialect: "mysql",
        host: "127.0.0.1",
        port: 3306,
        database: "chinook",
        user: "ro",
        password: "pw",
        ssl: "disable",
        defaultEnabled: true,
        readOnly: true,
      },
      undefined,
      async () => false
    );
    try {
      await scratch.connect();
      await assert.rejects(
        () =>
          scratch.executeUserSql(
            "SELECT 1",
            { readOnly: true, multiStatement: false },
            {
              isCancellationRequested: true,
              onCancellationRequested: () => ({ dispose() {} }),
            }
          ),
        /cancelled/i
      );

      await assert.rejects(
        () =>
          remote.executeUserSql("DELETE FROM Track", {
            readOnly: false,
            multiStatement: false,
          }),
        /Write access is disabled/i
      );
    } finally {
      scratch.dispose();
      remote.dispose();
    }
  });
});
