import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const PLAYGROUND_DIR = path.join(REPO_ROOT, "dist", "playground");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".parquet": "application/octet-stream",
  ".duckdb": "application/octet-stream",
  ".csv": "text/csv; charset=utf-8",
};

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/__e2e_host__.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!DOCTYPE html>
<html>
  <head><meta charset="utf-8"><title>Embed Host</title></head>
  <body>
    <iframe id="dv" src="/?embed=table&theme=light" style="width:1200px;height:800px;border:0"></iframe>
    <script>
      window.__embedEvents = [];
      window.addEventListener("message", (ev) => {
        if (ev.data && typeof ev.data.type === "string" && ev.data.type.startsWith("dripview:")) {
          window.__embedEvents.push(ev.data);
        }
      });
    </script>
  </body>
</html>`);
        return;
      }

      const rel = reqUrl.pathname === "/" ? "index.html" : reqUrl.pathname.replace(/^\/+/, "");
      const filePath = path.resolve(rootDir, rel);
      if (!filePath.startsWith(rootDir + path.sep) && filePath !== rootDir) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(filePath).pipe(res);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("DripView Playground Playwright E2E", () => {
  let server;
  let baseUrl;
  let browser;

  before(async () => {
    if (!fs.existsSync(path.join(PLAYGROUND_DIR, "index.html"))) {
      assert.fail(
        "dist/playground/index.html is missing — run npm run build:playground:prod before test:e2e:playground"
      );
    }
    ({ server, baseUrl } = await startStaticServer(PLAYGROUND_DIR));
    browser = await chromium.launch({ headless: true });
  });

  after(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });

  it("boots DuckDB-Wasm, renders sales_analytics.parquet, and has zero pageerrors", async () => {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    try {
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("td.cell-clickable", { timeout: 30_000 });
      await page.waitForFunction(
        () => {
          const text = document.body.innerText || "";
          return text.includes("1,200") || text.includes("1200");
        },
        null,
        { timeout: 30_000 }
      );
      assert.deepEqual(errors, [], `Unexpected pageerror(s): ${errors.join("; ")}`);
    } finally {
      await context.close();
    }
  });

  it("switches samples between warehouse.duckdb and api_traces.csv", async () => {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    try {
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(
        () => (document.body.innerText || "").includes("1,200") || (document.body.innerText || "").includes("1200"),
        null,
        { timeout: 30_000 }
      );

      await page.selectOption("#playground-sample-select", "sample:warehouse");
      await page.waitForFunction(
        () => {
          const text = document.body.innerText || "";
          return text.includes("customers") && text.includes("products") && text.includes("orders");
        },
        null,
        { timeout: 25_000 }
      );

      await page.selectOption("#playground-sample-select", "sample:traces");
      await page.waitForFunction(
        () => {
          const text = document.body.innerText || "";
          return text.includes("250") && text.includes("latency");
        },
        null,
        { timeout: 25_000 }
      );

      assert.deepEqual(errors, [], `Unexpected pageerror(s): ${errors.join("; ")}`);
    } finally {
      await context.close();
    }
  });

  it("renders a DuckDB-driven chart and exports valid SVG", async () => {
    const context = await browser.newContext({
      viewport: { width: 1400, height: 900 },
      acceptDownloads: true,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    try {
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(
        () => (document.body.innerText || "").includes("1,200") || (document.body.innerText || "").includes("1200"),
        null,
        { timeout: 30_000 }
      );

      await page.click("#chart-view-btn");
      await page.waitForSelector("#chart-canvas svg", { timeout: 20_000 });
      await page.waitForSelector("#chart-canvas svg rect, #chart-canvas svg path, #chart-canvas svg circle", {
        timeout: 20_000,
      });

      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 15_000 }),
        page.click("#chart-export-svg-btn"),
      ]);
      assert.ok(download.suggestedFilename().endsWith(".svg"));
      const dlPath = await download.path();
      assert.ok(dlPath, "download path should exist");
      const svgContent = fs.readFileSync(dlPath, "utf8");
      assert.ok(svgContent.includes("<svg"), "exported file must contain <svg");

      assert.deepEqual(errors, [], `Unexpected pageerror(s): ${errors.join("; ")}`);
    } finally {
      await context.close();
    }
  });

  it("renders an interactive elkjs ER diagram for warehouse.duckdb, exports SVG, and runs click-to-JOIN", async () => {
    const context = await browser.newContext({
      viewport: { width: 1400, height: 900 },
      acceptDownloads: true,
    });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    try {
      await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(
        () => (document.body.innerText || "").includes("1,200") || (document.body.innerText || "").includes("1200"),
        null,
        { timeout: 30_000 }
      );

      await page.selectOption("#playground-sample-select", "sample:warehouse");
      await page.waitForFunction(
        () => {
          const text = document.body.innerText || "";
          return text.includes("customers") && text.includes("products") && text.includes("orders");
        },
        null,
        { timeout: 25_000 }
      );

      await page.click("#diagram-view-btn");
      await page.waitForFunction(
        () =>
          typeof window.__dripviewLayoutDiagram === "function" &&
          document.querySelectorAll(".diagram-node").length >= 3 &&
          document.querySelectorAll(".diagram-edge").length >= 2,
        null,
        { timeout: 25_000 }
      );

      const snapshotDisabledInDiagram = await page.evaluate(
        () => document.getElementById("snapshot-btn")?.disabled === true
      );
      assert.equal(
        snapshotDisabledInDiagram,
        true,
        "#snapshot-btn must be disabled while in Diagram view"
      );

      const commentIconCount = await page.locator(".diagram-comment-icon").count();
      assert.ok(commentIconCount > 0, "expected SQL comment icons on diagram");

      await page.hover('.diagram-node[data-table="customers"] .diagram-node-header');
      await page.waitForFunction(
        () => {
          const tt = document.getElementById("diagram-tooltip");
          return (
            tt &&
            getComputedStyle(tt).display !== "none" &&
            (tt.textContent || "").includes("B2B customer accounts and billing segments.")
          );
        },
        null,
        { timeout: 10_000 }
      );

      const headerHoverState = await page.evaluate(() => ({
        highlightedEdges: document.querySelectorAll(".diagram-edge.is-highlighted").length,
        softCols: document.querySelectorAll(".diagram-col-row.is-highlighted-soft").length,
        productsDimmed: Boolean(
          document.querySelector('.diagram-node[data-table="products"]')?.classList.contains("is-dimmed")
        ),
      }));
      assert.ok(
        headerHoverState.highlightedEdges >= 1,
        "hovering customers header should highlight at least one connected edge"
      );
      assert.ok(
        headerHoverState.softCols >= 1,
        "hovering customers header should soft-highlight linked PK/FK columns"
      );
      assert.equal(
        headerHoverState.productsDimmed,
        false,
        "hovering customers header should not dim unrelated tables"
      );

      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 15_000 }),
        page.click("#diagram-export-svg-btn"),
      ]);
      assert.ok(download.suggestedFilename().endsWith(".svg"));
      const dlPath = await download.path();
      assert.ok(dlPath, "download path should exist");
      const svgContent = fs.readFileSync(dlPath, "utf8");
      assert.ok(svgContent.includes("<svg"), "exported diagram file must contain <svg");
      assert.ok(svgContent.includes("customers"), "exported diagram SVG must include customers");
      assert.ok(svgContent.includes("orders"), "exported diagram SVG must include orders");

      const edgePoint = await page.evaluate(() => {
        const hit = document.querySelector(".diagram-edge-hit");
        if (!hit || typeof hit.getTotalLength !== "function") return null;
        const len = hit.getTotalLength();
        const pt = hit.getPointAtLength(len * 0.75);
        const ctm = hit.getScreenCTM();
        if (!ctm) return null;
        const svgPt = hit.ownerSVGElement.createSVGPoint();
        svgPt.x = pt.x;
        svgPt.y = pt.y;
        const screenPt = svgPt.matrixTransform(ctm);
        return { x: screenPt.x, y: screenPt.y };
      });
      assert.ok(edgePoint, "expected valid viewport coordinates for .diagram-edge-hit");

      await page.mouse.move(edgePoint.x, edgePoint.y);
      await page.waitForFunction(
        () => {
          const tt = document.getElementById("diagram-tooltip");
          return (
            tt &&
            getComputedStyle(tt).display !== "none" &&
            !(tt.textContent || "").includes("B2B customer accounts and billing segments.")
          );
        },
        null,
        { timeout: 10_000 }
      );

      await page.mouse.click(edgePoint.x, edgePoint.y);
      await page.waitForSelector("#table-view-btn.active", { timeout: 15_000 });
      await page.waitForSelector("#grid-wrapper", { state: "visible", timeout: 15_000 });
      await page.waitForSelector("td.cell-clickable", { timeout: 20_000 });

      const joinState = await page.evaluate(() => {
        const snapshotBtn = document.getElementById("snapshot-btn");
        const cmEl = document.querySelector("#query-editor .cm-content");
        const cmText = cmEl
          ? Array.from(cmEl.querySelectorAll(".cm-line"))
              .map((line) => line.textContent || "")
              .join("\n")
          : "";
        const inputVal = document.getElementById("query-editor-input")?.value || "";
        const errorBanner = document.getElementById("error-banner");
        const errorHidden = !errorBanner || getComputedStyle(errorBanner).display === "none";
        return {
          snapshotDisabled: Boolean(snapshotBtn?.disabled),
          sql: cmText || inputVal,
          errorHidden,
        };
      });
      assert.equal(
        joinState.snapshotDisabled,
        false,
        "#snapshot-btn must be re-enabled after returning to Table view"
      );
      assert.ok(
        /\bJOIN\b/i.test(joinState.sql),
        `Expected JOIN query in SQL editor, got: ${joinState.sql}`
      );
      assert.equal(joinState.errorHidden, true, "#error-banner must be hidden after JOIN query");

      assert.deepEqual(errors, [], `Unexpected pageerror(s): ${errors.join("; ")}`);
    } finally {
      await context.close();
    }
  });

  it("supports ?embed=table&theme=light and postMessage v1 openFile bridge", async () => {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));

    try {
      await page.goto(`${baseUrl}/__e2e_host__.html`, { waitUntil: "domcontentloaded" });

      await page.waitForFunction(
        () => {
          const evs = window.__embedEvents || [];
          return (
            evs.some((e) => e.type === "dripview:ready" && e.version === 1) &&
            evs.some((e) => e.type === "dripview:wasmReady" && e.version === 1)
          );
        },
        null,
        { timeout: 30_000 }
      );

      await page.evaluate(() => {
        const csv = "id,city,note\n1,Berlin,embed_ok_alpha\n2,Tokyo,embed_ok_beta\n";
        const bytes = new TextEncoder().encode(csv);
        const iframe = document.getElementById("dv");
        iframe.contentWindow.postMessage(
          { type: "dripview:openFile", fileName: "e2e_embed.csv", bytes },
          "*"
        );
      });

      await page.waitForFunction(
        () =>
          (window.__embedEvents || []).some(
            (e) =>
              e.type === "dripview:fileOpened" &&
              e.version === 1 &&
              e.fileName === "e2e_embed.csv"
          ),
        null,
        { timeout: 25_000 }
      );

      const frame = page.frameLocator("#dv");
      await frame.locator("body").waitFor();
      const barHidden = await page.evaluate(() => {
        const doc = document.getElementById("dv").contentDocument;
        const bar = doc.querySelector(".playground-bar");
        return !bar || getComputedStyle(bar).display === "none";
      });
      assert.equal(barHidden, true, ".playground-bar must be hidden in embed=table mode");

      const diagramBtnHidden = await page.evaluate(() => {
        const doc = document.getElementById("dv").contentDocument;
        const btn = doc.getElementById("diagram-view-btn");
        return !btn || getComputedStyle(btn).display === "none";
      });
      assert.equal(
        diagramBtnHidden,
        true,
        "#diagram-view-btn must be hidden in embed=table mode"
      );

      const frameText = await page.evaluate(
        () => document.getElementById("dv").contentDocument.body.innerText || ""
      );
      assert.ok(frameText.includes("embed_ok_alpha"), "uploaded CSV value should render in iframe");

      const isLight = await page.evaluate(() => {
        const doc = document.getElementById("dv").contentDocument;
        return (
          doc.documentElement.dataset.theme === "light" ||
          doc.body.dataset.theme === "light" ||
          doc.body.classList.contains("vscode-light") ||
          doc.documentElement.classList.contains("theme-light")
        );
      });
      assert.equal(isLight, true, "theme=light should apply light theme in iframe");

      assert.deepEqual(errors, [], `Unexpected pageerror(s): ${errors.join("; ")}`);
    } finally {
      await context.close();
    }
  });
});
