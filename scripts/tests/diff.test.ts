import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, it } from "vitest";
import { DuckDBInstance } from "@duckdb/node-api";
import {
  createMockContext,
  createMockWebview,
  loadTestEnv,
  runSessionLifecyclePermutations,
  writeStoredZip,
} from "./harness";

let env;
let repoDir;
let csvPath;
let parquetPath;
let xlsxPath;
let sqlitePath;

function runGit(args, cwd = repoDir) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function writeCustomXlsx(outPath, sheets) {
  const colLetter = (idx) => String.fromCharCode(65 + idx);
  const buildSheetXml = (headers, rows) => {
    const totalRows = rows.length + 1;
    const dimRef = `A1:${colLetter(headers.length - 1)}${totalRows}`;
    const makeCell = (ref, val) =>
      typeof val === "number"
        ? `<c r="${ref}"><v>${val}</v></c>`
        : `<c r="${ref}" t="inlineStr"><is><t>${val}</t></is></c>`;
    const headerCells = headers
      .map((h, i) => makeCell(`${colLetter(i)}1`, h))
      .join("");
    const dataRows = rows
      .map((row, rIdx) => {
        const rNum = rIdx + 2;
        const cells = row
          .map((v, cIdx) => makeCell(`${colLetter(cIdx)}${rNum}`, v))
          .join("");
        return `<row r="${rNum}">${cells}</row>`;
      })
      .join("");
    return (
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<dimension ref="${dimRef}"/>` +
      `<sheetData><row r="1">${headerCells}</row>${dataRows}</sheetData></worksheet>`
    );
  };

  const overrides = sheets
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    )
    .join("");
  const sheetTags = sheets
    .map(
      (s, i) =>
        `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
    )
    .join("");
  const relTags = sheets
    .map(
      (_, i) =>
        `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
    )
    .join("");

  const files = [
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}</Types>`,
    ],
    [
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetTags}</sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relTags}</Relationships>`,
    ],
    ...sheets.map((s, i) => [
      `xl/worksheets/sheet${i + 1}.xml`,
      buildSheetXml(s.headers, s.rows),
    ]),
  ];
  writeStoredZip(outPath, files);
}

async function waitForMessage(postedMessages, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = postedMessages.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for webview message");
}

beforeAll(async () => {
  env = await loadTestEnv();
  repoDir = join(env.workDir, "git-diff-repo");
  mkdirSync(repoDir, { recursive: true });

  runGit(["init"]);
  runGit(["config", "user.email", "test@dripview.local"]);
  runGit(["config", "user.name", "DripView Test"]);

  // 1. Seed initial committed files
  csvPath = join(repoDir, "orders.csv");
  writeFileSync(
    csvPath,
    [
      "id,region,amount,legacy_note",
      "1,US,100,old1",
      "2,EU,200,old2",
      "3,APAC,300,old3",
    ].join("\n") + "\n",
    "utf8"
  );

  parquetPath = join(repoDir, "metrics.parquet");
  const inst = await DuckDBInstance.create();
  const conn = await inst.connect();
  await conn.run(
    `COPY (SELECT 1 AS id, 'alpha' AS label, 10 AS val UNION ALL SELECT 2, 'beta', 20) TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET)`
  );

  xlsxPath = join(repoDir, "workbook.xlsx");
  writeCustomXlsx(xlsxPath, [
    {
      name: "Users",
      headers: ["id", "name"],
      rows: [
        [1, "Alice"],
        [2, "Bob"],
      ],
    },
    {
      name: "Legacy",
      headers: ["code"],
      rows: [["X1"]],
    },
  ]);

  sqlitePath = join(repoDir, "store.sqlite");
  {
    const db = new DatabaseSync(sqlitePath);
    db.exec(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT, qty INTEGER);"
    );
    db.exec(
      "INSERT INTO items VALUES (1, 'Pen', 10), (2, 'Pad', 20);"
    );
    db.close();
  }

  runGit(["add", "."]);
  runGit(["commit", "-m", "initial datasets"]);

  // 2. Stage an index change to orders.csv, then make a further working-tree edit
  writeFileSync(
    csvPath,
    [
      "id,region,amount,legacy_note",
      "1,US,100,staged",
      "2,EU,200,old2",
      "3,APAC,300,old3",
    ].join("\n") + "\n",
    "utf8"
  );
  runGit(["add", "orders.csv"]);

  // Working tree: row 0 inserted at top, row 1 unchanged (except removed col), row 2 modified, row 3 removed, type changed + column added/removed
  writeFileSync(
    csvPath,
    [
      "id,region,amount,status",
      "0,US,50.5,new_top",
      "1,US,100,ok",
      "2,EU,250,updated",
    ].join("\n") + "\n",
    "utf8"
  );

  await conn.run(
    `COPY (SELECT 0 AS id, 'zero' AS label, 5 AS val UNION ALL SELECT 1, 'alpha', 10 UNION ALL SELECT 2, 'beta_v2', 20) TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET)`
  );
  conn.disconnectSync();
  inst.closeSync();

  writeCustomXlsx(xlsxPath, [
    {
      name: "Users",
      headers: ["id", "name"],
      rows: [
        [0, "Zed"],
        [1, "Alice"],
        [2, "Bobby"],
      ],
    },
    {
      name: "Audit",
      headers: ["event"],
      rows: [["init"]],
    },
  ]);

  {
    const db = new DatabaseSync(sqlitePath);
    db.exec("UPDATE items SET qty = 99 WHERE id = 2;");
    db.exec("INSERT INTO items VALUES (3, 'Ink', 5);");
    db.close();
  }
});

afterAll(() => {
  env?.dispose();
});

describe("DripView Git diff views & DuckDB compare", () => {
  it("materializes git: HEAD, git: index, and virtual-FS URIs in DripViewSession and cleans up temp files", async () => {
    const { ai } = env.exports;
    const { DripViewSession } = ai;

    // 1. git: HEAD URI for binary Parquet
    const headUri = env.mockVscode.Uri.parse(
      `git://${parquetPath}?${encodeURIComponent(
        JSON.stringify({ path: parquetPath, ref: "HEAD" })
      )}`
    );
    const headCtx = createMockContext(env.mockVscode);
    const headWv = createMockWebview();
    const headSession = new DripViewSession(headCtx, headWv.webview, headUri);
    let headTempPath;
    try {
      await headSession.initialize();
      headTempPath = headSession.provider?.filePath;
      assert.ok(headTempPath && existsSync(headTempPath));
      await headWv.dispatch({ type: "ready" });
      const gitMsg = await waitForMessage(
        headWv.postedMessages,
        (m) => m.type === "gitContext"
      );
      assert.equal(gitMsg.displayRef, "HEAD");
      assert.equal(gitMsg.workingFilePath, parquetPath);
      const resMsg = await waitForMessage(
        headWv.postedMessages,
        (m) => m.type === "queryResult"
      );
      assert.equal(resMsg.rows.length, 2);
      assert.equal(resMsg.rows[1][1], "beta");
    } finally {
      headSession.dispose();
    }
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(existsSync(dirname(headTempPath)), false);

    // 2. git: staged index URI (ref: "")
    const indexUri = env.mockVscode.Uri.parse(
      `git://${csvPath}?${JSON.stringify({ path: csvPath, ref: "" })}`
    );
    const idxCtx = createMockContext(env.mockVscode);
    const idxWv = createMockWebview();
    const idxSession = new DripViewSession(idxCtx, idxWv.webview, indexUri);
    try {
      await idxSession.initialize();
      await idxWv.dispatch({ type: "ready" });
      const gitMsg = await waitForMessage(
        idxWv.postedMessages,
        (m) => m.type === "gitContext"
      );
      assert.equal(gitMsg.displayRef, "index");
      const resMsg = await waitForMessage(
        idxWv.postedMessages,
        (m) => m.type === "queryResult"
      );
      assert.equal(resMsg.rows[0][3], "staged");
    } finally {
      idxSession.dispose();
    }

    // 3. Generic virtual-FS URI (memfs:)
    const memUriStr = "memfs:///virtual/sample.csv";
    env.mockState.virtualFiles.set(
      memUriStr,
      Buffer.from("k,v\n10,hello\n20,world\n", "utf8")
    );
    const memUri = env.mockVscode.Uri.parse(memUriStr);
    const memCtx = createMockContext(env.mockVscode);
    const memWv = createMockWebview();
    const memSession = new DripViewSession(memCtx, memWv.webview, memUri);
    let memTempPath;
    try {
      await memSession.initialize();
      memTempPath = memSession.provider?.filePath;
      assert.ok(memTempPath && existsSync(memTempPath));
      await memWv.dispatch({ type: "ready" });
      const resMsg = await waitForMessage(
        memWv.postedMessages,
        (m) => m.type === "queryResult"
      );
      assert.deepEqual(resMsg.rows, [
        [10, "hello"],
        [20, "world"],
      ]);
    } finally {
      memSession.dispose();
    }
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(existsSync(dirname(memTempPath)), false);
  });

  it("runs Unified Git Diff via DuckDB on CSV with auto-key detection, positional fallback, schema badges, and refresh", async () => {
    const { gitSupport, ai } = env.exports;
    const { DripViewSession } = ai;
    const mat = await gitSupport.materializeGitFile(csvPath, "HEAD");
    const mockCtx = createMockContext(env.mockVscode);
    const { webview, postedMessages, dispatch } = createMockWebview();
    const diffUri = env.mockVscode.Uri.parse(
      `dripview-diff://git/${encodeURIComponent(csvPath)}?ref=HEAD`
    );

    const session = new DripViewSession(
      mockCtx,
      webview,
      diffUri,
      undefined,
      {
        workingFilePath: csvPath,
        baseTempPath: mat.filePath,
        baseRef: mat.gitContext.ref,
        baseDisplayRef: mat.gitContext.displayRef,
        cleanupBase: mat.cleanup,
        rematerializeBase: async () => {
          await gitSupport.materializeGitFile(csvPath, "HEAD", {
            destDir: mat.tmpDir,
            destFileName: "orders.csv",
          });
        },
      }
    );

    try {
      await session.initialize();
      await dispatch({ type: "ready" });

      const initialDiff = postedMessages.find((m) => m.type === "diffResult");
      assert.ok(initialDiff);
      assert.equal(initialDiff.engine, "duckdb");
      assert.deepEqual(initialDiff.autoKeyColumns, ["id"]);
      assert.deepEqual(initialDiff.keyColumns, ["id"]);
      assert.equal(initialDiff.onlyChanges, true);
      assert.deepEqual(initialDiff.schemaChanges, {
        added: ["status"],
        removed: ["legacy_note"],
        typeChanged: [{ name: "amount", oldType: "BIGINT", newType: "DOUBLE" }],
      });
      // Row 1 is unchanged across shared columns! Row 0 added, row 2 changed (amount 200->250), row 3 removed.
      assert.deepEqual(initialDiff.summary, {
        added: 1,
        removed: 1,
        changed: 1,
        unchanged: 1,
      });
      assert.equal(initialDiff.rows.length, 3);

      // Toggle Only changes -> false to see unchanged row too
      const beforeAll = postedMessages.length;
      await dispatch({ type: "updateDiffOptions", onlyChanges: false });
      const allDiff = postedMessages
        .slice(beforeAll)
        .find((m) => m.type === "diffResult");
      assert.equal(allDiff.rows.length, 4);

      // Switch to Positional matching (keyColumns: [])
      const beforePos = postedMessages.length;
      await dispatch({
        type: "updateDiffOptions",
        keyColumns: [],
        onlyChanges: false,
      });
      const posDiff = postedMessages
        .slice(beforePos)
        .find((m) => m.type === "diffResult");
      assert.deepEqual(posDiff.keyColumns, []);
      assert.equal(posDiff.summary.removed, 0);
      assert.equal(posDiff.summary.changed, 3);

      // Switch to composite key ["id", "region"]
      const beforeComp = postedMessages.length;
      await dispatch({
        type: "updateDiffOptions",
        keyColumns: ["id", "region"],
        onlyChanges: true,
      });
      const compDiff = postedMessages
        .slice(beforeComp)
        .find((m) => m.type === "diffResult");
      assert.deepEqual(compDiff.keyColumns, ["id", "region"]);
      assert.deepEqual(compDiff.summary, {
        added: 1,
        removed: 1,
        changed: 1,
        unchanged: 1,
      });

      // Refresh re-reads disk and preserves selected table/keys
      const beforeRefresh = postedMessages.length;
      await dispatch({ type: "refresh" });
      const refreshedDiff = postedMessages
        .slice(beforeRefresh)
        .find((m) => m.type === "diffResult");
      assert.ok(refreshedDiff);
      assert.deepEqual(refreshedDiff.keyColumns, ["id", "region"]);
    } finally {
      session.dispose();
    }
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(existsSync(mat.tmpDir), false);
  });

  it("runs Unified Git Diff on Parquet, multi-sheet XLSX, and SQLite, plus table-to-table compareTables", async () => {
    const { gitSupport, ai } = env.exports;
    const { DripViewSession } = ai;

    // 1. Parquet Git Diff
    const pqMat = await gitSupport.materializeGitFile(parquetPath, "HEAD");
    const pqWv = createMockWebview();
    const pqSession = new DripViewSession(
      createMockContext(env.mockVscode),
      pqWv.webview,
      env.mockVscode.Uri.parse(
        `dripview-diff://git/${encodeURIComponent(parquetPath)}?ref=HEAD`
      ),
      undefined,
      {
        workingFilePath: parquetPath,
        baseTempPath: pqMat.filePath,
        baseRef: "HEAD",
        baseDisplayRef: "HEAD",
        cleanupBase: pqMat.cleanup,
      }
    );
    try {
      await pqSession.initialize();
      await pqWv.dispatch({ type: "ready" });
      const msg = pqWv.postedMessages.find((m) => m.type === "diffResult");
      assert.deepEqual(msg.keyColumns, ["id"]);
      assert.deepEqual(msg.summary, {
        added: 1,
        removed: 0,
        changed: 1,
        unchanged: 1,
      });
    } finally {
      pqSession.dispose();
    }

    // 2. Multi-sheet XLSX Git Diff (added sheet Audit, removed sheet Legacy, modified Users)
    const xlsxMat = await gitSupport.materializeGitFile(xlsxPath, "HEAD");
    const xlsxWv = createMockWebview();
    const xlsxSession = new DripViewSession(
      createMockContext(env.mockVscode),
      xlsxWv.webview,
      env.mockVscode.Uri.parse(
        `dripview-diff://git/${encodeURIComponent(xlsxPath)}?ref=HEAD`
      ),
      undefined,
      {
        workingFilePath: xlsxPath,
        baseTempPath: xlsxMat.filePath,
        baseRef: "HEAD",
        baseDisplayRef: "HEAD",
        cleanupBase: xlsxMat.cleanup,
      }
    );
    try {
      await xlsxSession.initialize();
      await xlsxWv.dispatch({ type: "ready" });
      const msg = xlsxWv.postedMessages.find((m) => m.type === "diffResult");
      assert.equal(msg.activeTable, "Users");
      assert.deepEqual(msg.tables, [
        { name: "Users", status: "both", changeCount: 2 },
        { name: "Audit", status: "added", changeCount: 1 },
        { name: "Legacy", status: "removed", changeCount: 1 },
      ]);
      assert.deepEqual(msg.summary, {
        added: 1,
        removed: 0,
        changed: 1,
        unchanged: 1,
      });

      const beforeAudit = xlsxWv.postedMessages.length;
      await xlsxWv.dispatch({ type: "updateDiffOptions", table: "Audit" });
      const auditDiff = xlsxWv.postedMessages
        .slice(beforeAudit)
        .find((m) => m.type === "diffResult");
      assert.equal(auditDiff.activeTable, "Audit");
      assert.equal(auditDiff.summary.added, 1);

      const beforeLegacy = xlsxWv.postedMessages.length;
      await xlsxWv.dispatch({ type: "updateDiffOptions", table: "Legacy" });
      const legacyDiff = xlsxWv.postedMessages
        .slice(beforeLegacy)
        .find((m) => m.type === "diffResult");
      assert.equal(legacyDiff.activeTable, "Legacy");
      assert.equal(legacyDiff.summary.removed, 1);
    } finally {
      xlsxSession.dispose();
    }

    // 3. SQLite Git Diff
    const sqMat = await gitSupport.materializeGitFile(sqlitePath, "HEAD");
    const sqWv = createMockWebview();
    const sqSession = new DripViewSession(
      createMockContext(env.mockVscode),
      sqWv.webview,
      env.mockVscode.Uri.parse(
        `dripview-diff://git/${encodeURIComponent(sqlitePath)}?ref=HEAD`
      ),
      undefined,
      {
        workingFilePath: sqlitePath,
        baseTempPath: sqMat.filePath,
        baseRef: "HEAD",
        baseDisplayRef: "HEAD",
        cleanupBase: sqMat.cleanup,
      }
    );
    try {
      await sqSession.initialize();
      await sqWv.dispatch({ type: "ready" });
      const msg = sqWv.postedMessages.find((m) => m.type === "diffResult");
      assert.equal(msg.activeTable, "items");
      assert.deepEqual(msg.summary, {
        added: 1,
        removed: 0,
        changed: 1,
        unchanged: 1,
      });
    } finally {
      sqSession.dispose();
    }

    // 4. Table-to-table compareTables inside a standard DripViewSession
    const leftCsv = join(env.workDir, "left_cmp.csv");
    const rightCsv = join(env.workDir, "right_cmp.csv");
    writeFileSync(leftCsv, "id,name\n1,A\n2,B\n", "utf8");
    writeFileSync(rightCsv, "id,name\n1,A\n2,B2\n3,C\n", "utf8");
    const cmpWv = createMockWebview();
    const cmpSession = new DripViewSession(
      createMockContext(env.mockVscode),
      cmpWv.webview,
      env.mockVscode.Uri.file(leftCsv)
    );
    try {
      await cmpSession.initialize();
      await cmpWv.dispatch({ type: "ready" });
      await cmpSession.aiAttachSource({ kind: "dataFile", path: rightCsv });
      const beforeCmp = cmpWv.postedMessages.length;
      await cmpWv.dispatch({
        type: "compareTables",
        leftTable: "data",
        rightTable: "right_cmp",
      });
      const cmpMsg = cmpWv.postedMessages
        .slice(beforeCmp)
        .find((m) => m.type === "diffResult");
      assert.equal(cmpMsg.engine, "duckdb");
      assert.deepEqual(cmpMsg.keyColumns, ["id"]);
      assert.deepEqual(cmpMsg.summary, {
        added: 1,
        removed: 0,
        changed: 1,
        unchanged: 1,
      });
    } finally {
      cmpSession.dispose();
    }
  });

  it("opens directly in Diff view when webview ready fires concurrently with initialize(), and auto-detects keys on Snapshot Compare", async () => {
    const { gitSupport, ai } = env.exports;
    const { DripViewSession } = ai;

    // 1. Concurrent ready / initialize permutations during Unified Git Diff initialization (regression for Table-view race)
    await runSessionLifecyclePermutations({
      readyDelayMs: 1,
      createSession: async () => {
        const mat = await gitSupport.materializeGitFile(csvPath, "HEAD");
        const raceWv = createMockWebview();
        const raceSession = new DripViewSession(
          createMockContext(env.mockVscode),
          raceWv.webview,
          env.mockVscode.Uri.parse(
            `dripview-diff://git/${encodeURIComponent(csvPath)}?ref=HEAD`
          ),
          undefined,
          {
            workingFilePath: csvPath,
            baseTempPath: mat.filePath,
            baseRef: "HEAD",
            baseDisplayRef: "HEAD",
            cleanupBase: mat.cleanup,
          }
        );
        return {
          session: raceSession,
          dispatch: raceWv.dispatch,
          postedMessages: raceWv.postedMessages,
        };
      },
      verify: async ({ mode, postedMessages }) => {
        const diffMsgs = postedMessages.filter((m) => m.type === "diffResult");
        assert.equal(
          diffMsgs.length,
          1,
          `expected exactly 1 diffResult in mode ${mode}`
        );
        assert.equal(diffMsgs[0].engine, "duckdb");
        assert.deepEqual(diffMsgs[0].autoKeyColumns, ["id"]);
        assert.ok(
          postedMessages.some((m) => m.type === "schemaLoaded"),
          `expected schemaLoaded in mode ${mode}`
        );
        assert.equal(
          postedMessages.filter((m) => m.type === "capabilities").length,
          1,
          `expected 1 capabilities message in mode ${mode}`
        );
        assert.equal(
          postedMessages.filter((m) => m.type === "settingsUpdated").length,
          1,
          `expected 1 settingsUpdated message in mode ${mode}`
        );
        assert.equal(
          postedMessages.some((m) => m.type === "queryResult"),
          false,
          `must not fall back to loading Table view queryResult in mode ${mode}`
        );
      },
    });

    // 2. Manual Snapshot -> Compare auto-detects CustomerId on shifted rows and supports switching back to Positional
    const baseCsv = join(env.workDir, "snap_auto.csv");
    writeFileSync(
      baseCsv,
      "CustomerId,FirstName,City\n1,Luís,São Paulo\n2,Leonie,Stuttgart\n3,François,Montréal\n",
      "utf8"
    );
    const snapWv = createMockWebview();
    const snapSession = new DripViewSession(
      createMockContext(env.mockVscode),
      snapWv.webview,
      env.mockVscode.Uri.file(baseCsv)
    );
    try {
      await snapSession.initialize();
      await snapWv.dispatch({ type: "ready" });
      const initRes = snapWv.postedMessages.find((m) => m.type === "queryResult");
      assert.ok(initRes);

      await snapWv.dispatch({
        type: "takeSnapshot",
        resultId: initRes.resultId,
      });

      await snapWv.dispatch({
        type: "runQuery",
        sql: "SELECT 0 AS CustomerId, 'Ada' AS FirstName, 'London' AS City UNION ALL SELECT 1, 'Luís', 'São Paulo' UNION ALL SELECT 2, 'Leonie', 'Munich' UNION ALL SELECT 3, 'François', 'Montréal'",
      });
      const updatedRes = snapWv.postedMessages[snapWv.postedMessages.length - 1];
      await snapWv.dispatch({
        type: "compareSnapshot",
        resultId: updatedRes.resultId,
      });

      const autoSnapDiff = snapWv.postedMessages[snapWv.postedMessages.length - 1];
      assert.equal(autoSnapDiff.type, "diffResult");
      assert.equal(autoSnapDiff.engine, "memory");
      assert.deepEqual(autoSnapDiff.autoKeyColumns, ["CustomerId"]);
      assert.deepEqual(autoSnapDiff.keyColumns, ["CustomerId"]);
      assert.deepEqual(autoSnapDiff.summary, {
        added: 1,
        removed: 0,
        changed: 1,
        unchanged: 2,
      });

      await snapWv.dispatch({
        type: "updateDiffOptions",
        keyColumns: [],
      });
      const posSnapDiff = snapWv.postedMessages[snapWv.postedMessages.length - 1];
      assert.deepEqual(posSnapDiff.keyColumns, []);
      assert.deepEqual(posSnapDiff.autoKeyColumns, ["CustomerId"]);
      assert.equal(posSnapDiff.summary.added, 1);
      assert.equal(posSnapDiff.summary.changed, 3);
    } finally {
      snapSession.dispose();
    }
  });

  it("auto-selects first changed table when earlier alphabetical table is unchanged and populates per-table changeCounts", async () => {
    const { gitSupport, ai } = env.exports;
    const { DripViewSession } = ai;

    const multiSqlite = join(repoDir, "multi_chinook.sqlite");
    const db = new DatabaseSync(multiSqlite);
    try {
      db.exec(
        "CREATE TABLE Album (AlbumId INTEGER PRIMARY KEY, Title TEXT);" +
          "INSERT INTO Album VALUES (1, 'For Those About To Rock'), (2, 'Balls to the Wall');" +
          "CREATE TABLE Artist (ArtistId INTEGER PRIMARY KEY, Name TEXT);" +
          "INSERT INTO Artist VALUES (1, 'AC/DC'), (2, 'Accept');"
      );
    } finally {
      db.close();
    }
    runGit(["add", "multi_chinook.sqlite"]);
    runGit(["commit", "-m", "Add multi-table sqlite fixture"]);

    const dbEdit = new DatabaseSync(multiSqlite);
    try {
      dbEdit.exec(
        "UPDATE Artist SET Name = 'AC/DC (Remastered)' WHERE ArtistId = 1;" +
          "CREATE TABLE NewPromo (PromoId INTEGER PRIMARY KEY, Code TEXT);" +
          "INSERT INTO NewPromo VALUES (10, 'SPRING'), (11, 'VIP');"
      );
    } finally {
      dbEdit.close();
    }

    const mat = await gitSupport.materializeGitFile(multiSqlite, "HEAD");
    const wv = createMockWebview();
    const session = new DripViewSession(
      createMockContext(env.mockVscode),
      wv.webview,
      env.mockVscode.Uri.parse(
        `dripview-diff://git/${encodeURIComponent(multiSqlite)}?ref=HEAD`
      ),
      undefined,
      {
        workingFilePath: multiSqlite,
        baseTempPath: mat.filePath,
        baseRef: "HEAD",
        baseDisplayRef: "HEAD",
        cleanupBase: mat.cleanup,
      }
    );
    try {
      await session.initialize();
      await wv.dispatch({ type: "ready" });

      const diffMsg = wv.postedMessages.find((m) => m.type === "diffResult");
      assert.ok(diffMsg, "expected initial diffResult");
      assert.equal(
        diffMsg.activeTable,
        "Artist",
        "should skip unchanged Album and auto-open changed Artist"
      );
      assert.deepEqual(diffMsg.summary, {
        added: 0,
        removed: 0,
        changed: 1,
        unchanged: 1,
      });

      const byName = new Map((diffMsg.tables ?? []).map((t) => [t.name, t]));
      assert.equal(byName.get("Album")?.status, "both");
      assert.equal(byName.get("Album")?.changeCount, 0);
      assert.equal(byName.get("Artist")?.status, "both");
      assert.equal(byName.get("Artist")?.changeCount, 1);
      assert.equal(byName.get("NewPromo")?.status, "added");
      assert.equal(byName.get("NewPromo")?.changeCount, 2);
    } finally {
      session.dispose();
    }
  });

  it("caches DuckDB diff in a hidden TEMP TABLE across pages/toggles, recovers after drop, and cleans up on mode switch", async () => {
    const { DripViewSession } = env.exports.ai;
    const { duckdbDiff } = env.exports;
    const dbPath = join(repoDir, "diff_cache_test.duckdb");
    const cacheName = duckdbDiff.DEFAULT_DIFF_CACHE_TABLE_NAME;
    const qualifiedCache = duckdbDiff.qualifyDiffCacheTable(cacheName);

    const inst = await DuckDBInstance.create(dbPath);
    const conn = await inst.connect();
    try {
      await conn.run(
        "CREATE TABLE left_tbl AS SELECT i AS id, 'row_' || i AS label FROM range(1, 26) t(i)"
      );
      await conn.run(
        "CREATE TABLE right_tbl AS SELECT i AS id, CASE WHEN i % 5 = 0 THEN 'mod_' || i ELSE 'row_' || i END AS label FROM range(1, 26) t(i)"
      );
    } finally {
      conn.disconnectSync();
      inst.closeSync();
    }

    const wv = createMockWebview();
    const session = new DripViewSession(
      createMockContext(env.mockVscode),
      wv.webview,
      env.mockVscode.Uri.file(dbPath)
    );
    try {
      await session.initialize();
      await wv.dispatch({ type: "ready" });
      await waitForMessage(wv.postedMessages, (m) => m.type === "queryResult");

      // Spy on provider.runQuery SQL statements
      const recordedSql = [];
      const origRunQuery = session.provider.runQuery.bind(session.provider);
      session.provider.runQuery = (sql, maxRows) => {
        recordedSql.push(sql);
        return origRunQuery(sql, maxRows);
      };

      // 1. Compare left_tbl vs right_tbl -> materializes TEMP TABLE once
      wv.postedMessages.length = 0;
      await wv.dispatch({
        type: "compareTables",
        leftTable: "left_tbl",
        rightTable: "right_tbl",
      });
      const firstDiff = await waitForMessage(
        wv.postedMessages,
        (m) => m.type === "diffResult"
      );
      assert.equal(firstDiff.engine, "duckdb");
      assert.deepEqual(firstDiff.summary, {
        added: 0,
        removed: 0,
        changed: 5,
        unchanged: 20,
      });
      assert.equal(
        recordedSql.filter((s) => s.includes("FULL OUTER JOIN")).length,
        1,
        "FULL OUTER JOIN should run exactly once to materialize the cache"
      );
      assert.ok(
        recordedSql.some((s) =>
          s.includes(`CREATE OR REPLACE TEMP TABLE ${qualifiedCache}`)
        )
      );

      // 2. Internal cache table must NOT leak into Schema sidebar
      const schema = await session.provider.getSchema({ lazyCounts: true });
      assert.ok(
        !schema.tables.some((t) => t.name.includes(cacheName)),
        "diff cache TEMP TABLE must be hidden from getSchema()"
      );

      // 3. Pagination & Only changes toggle must read from TEMP TABLE without FULL OUTER JOIN
      recordedSql.length = 0;
      wv.postedMessages.length = 0;
      await wv.dispatch({ type: "getDiffPage", page: 1, pageSize: 10 });
      const page1 = await waitForMessage(
        wv.postedMessages,
        (m) => m.type === "diffResult"
      );
      assert.equal(page1.page, 1);
      assert.equal(page1.rows.length, 10);
      assert.equal(
        recordedSql.filter((s) => s.includes("FULL OUTER JOIN")).length,
        0,
        "getDiffPage should not re-run FULL OUTER JOIN"
      );
      assert.ok(
        recordedSql.some((s) => s.includes(`FROM ${qualifiedCache}`))
      );

      recordedSql.length = 0;
      wv.postedMessages.length = 0;
      await wv.dispatch({
        type: "updateDiffOptions",
        onlyChanges: true,
        page: 0,
        pageSize: 10,
      });
      const changedPage = await waitForMessage(
        wv.postedMessages,
        (m) => m.type === "diffResult"
      );
      assert.equal(changedPage.totalRows, 5);
      assert.equal(changedPage.rows.length, 5);
      assert.equal(
        recordedSql.filter((s) => s.includes("FULL OUTER JOIN")).length,
        0,
        "Only changes toggle should not re-run FULL OUTER JOIN"
      );

      // 4. Simulate idle-close reconnect dropping TEMP TABLE -> transparent re-materialization
      await origRunQuery(duckdbDiff.buildDropDiffCacheSql(cacheName), 1);
      recordedSql.length = 0;
      wv.postedMessages.length = 0;
      await wv.dispatch({
        type: "getDiffPage",
        page: 0,
        pageSize: 10,
        onlyChanges: true,
      });
      const recovered = await waitForMessage(
        wv.postedMessages,
        (m) => m.type === "diffResult"
      );
      assert.equal(recovered.rows.length, 5);
      assert.equal(
        recordedSql.filter((s) => s.includes("FULL OUTER JOIN")).length,
        1,
        "Missing TEMP TABLE should re-materialize once on cache miss"
      );

      // 5. Switching to in-memory snapshot compare drops TEMP TABLE cache
      await wv.dispatch({ type: "takeSnapshot" });
      await waitForMessage(wv.postedMessages, (m) => m.type === "snapshotSaved");
      wv.postedMessages.length = 0;
      await wv.dispatch({ type: "compareSnapshot" });
      const memDiff = await waitForMessage(
        wv.postedMessages,
        (m) => m.type === "diffResult"
      );
      assert.equal(memDiff.engine, "memory");
      const checkTables = await origRunQuery(
        `SELECT table_name FROM information_schema.tables WHERE table_catalog = 'temp' AND table_name = '${cacheName}'`,
        10
      );
      assert.equal(checkTables.rows.length, 0);
    } finally {
      session.dispose();
    }
  });

  it("rejects hyphen-prefixed Git refs and control characters", async () => {
    const { gitSupport } = env.exports;
    await assert.rejects(
      () => gitSupport.materializeGitFile(csvPath, "--output=/tmp/evil"),
      /Invalid Git revision/i
    );
    await assert.rejects(
      () => gitSupport.materializeGitFile(csvPath, "HEAD\n--stat"),
      /Invalid Git revision/i
    );
  });
});
