import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { generatePlaygroundSamples } from "./generate-playground-samples.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(REPO_ROOT, "dist", "playground");
const production = process.argv.includes("--production");

async function loadMarkupAndSamples() {
  const result = await esbuild.build({
    stdin: {
      contents: `
        export { renderViewerDocumentHtml } from "./src/viewerMarkup";
        export { PLAYGROUND_SAMPLES, PLAYGROUND_ACCEPTED_EXTENSIONS } from "./src/playground/protocol";
        export { PUBLIC_REMOTE_DATASETS } from "./src/remoteDatasetUri";
      `,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    target: "node20",
  });
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", result.outputFiles[0].text);
  fn(() => ({}), mod, mod.exports);
  return mod.exports;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderPlaygroundHeader(samples, remotePresets, acceptedExts) {
  const browserPresets = remotePresets.filter((p) => p.browserCors);
  const sampleOptionsHtml = samples
    .map(
      (s) =>
        `<option value="sample:${escapeHtml(s.id)}">${escapeHtml(s.label)}</option>`
    )
    .join("");
  const remoteOptionsHtml = browserPresets
    .map(
      (p) =>
        `<option value="remote:${escapeHtml(p.id)}">${escapeHtml(p.label)} (${escapeHtml(p.format)})</option>`
    )
    .join("");
  const presetButtonsHtml = browserPresets
    .map(
      (p) => `        <button type="button" class="pg-preset-item" data-remote-uri="${escapeHtml(p.uri)}">
          <div class="pg-preset-top">
            <span>${escapeHtml(p.label)}</span>
            <span class="pg-preset-badge">${escapeHtml(p.format)}</span>
          </div>
          <span class="pg-preset-desc">${escapeHtml(p.description)}</span>
          <span class="pg-preset-uri">${escapeHtml(p.uri)}</span>
        </button>`
    )
    .join("\n");

  return `  <header class="playground-bar" role="banner">
    <div class="pg-group">
      <a class="pg-brand" href="https://github.com/jonasfoe/dripview" target="_blank" rel="noopener noreferrer">
        <img src="./icon.png" alt="DripView logo" />
        <span>DripView</span>
      </a>
      <span class="pg-privacy" title="All queries execute locally inside DuckDB-Wasm in your browser">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>
        </svg>
        Local DuckDB-Wasm · files never leave your browser
      </span>
    </div>

    <div class="pg-group">
      <select id="playground-sample-select" class="pg-select" aria-label="Choose a sample or public remote dataset">
        <optgroup label="Built-in (Offline)">
          ${sampleOptionsHtml}
        </optgroup>
        <optgroup label="Public Remote (HTTP)">
          ${remoteOptionsHtml}
        </optgroup>
      </select>
      <button type="button" id="playground-url-btn" class="pg-btn" title="Open a remote hf://, s3://, gs://, or https:// dataset">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>
        </svg>
        Open URL…
      </button>
      <button type="button" id="playground-open-btn" class="pg-btn" title="Open a local Parquet, DuckDB, Arrow, CSV, TSV, or JSON/JSONL file (Shift+Drop to attach)">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
        </svg>
        Open File…
      </button>
      <input type="file" id="playground-open-input" accept="${escapeHtml(acceptedExts)}" hidden />
      <input type="file" id="playground-attach-input" accept="${escapeHtml(acceptedExts)}" hidden />
    </div>

    <div class="pg-group">
      <button type="button" id="playground-theme-btn" class="pg-btn pg-btn-icon" title="Switch theme" aria-label="Switch theme">
        <svg class="pg-icon-sun" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>
        </svg>
        <svg class="pg-icon-moon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>
        </svg>
      </button>
      <a class="pg-link pg-link-optional" href="https://github.com/jonasfoe/dripgrep" target="_blank" rel="noopener noreferrer" title="Standalone Rust CLI & Python (uvx dripgrep)">uvx dripgrep</a>
      <a class="pg-link pg-link-optional" href="https://github.com/jonasfoe/dripview" target="_blank" rel="noopener noreferrer">GitHub</a>
      <a class="pg-btn pg-btn-cta" href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripview" target="_blank" rel="noopener noreferrer">Install in VS Code</a>
    </div>
  </header>
  <div id="playground-url-modal" class="pg-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="playground-url-modal-title" aria-hidden="true">
    <div class="pg-modal">
      <div class="pg-modal-header">
        <h2 id="playground-url-modal-title">Open Remote Dataset</h2>
        <button type="button" id="playground-url-close-btn" class="pg-btn pg-btn-icon" aria-label="Close">×</button>
      </div>
      <div id="playground-attach-local-row" class="pg-attach-local-row" hidden>
        <button type="button" id="playground-attach-local-btn" class="pg-btn">Choose Local File…</button>
        <span class="pg-attach-local-or">or attach a remote URL below</span>
      </div>
      <form id="playground-url-form" class="pg-url-form">
        <input id="playground-url-input" class="pg-url-input" type="text" placeholder="hf://datasets/..., https://..., s3://..., or gs://..." autocomplete="off" spellcheck="false" />
        <button type="submit" id="playground-url-submit-btn" class="pg-btn pg-btn-cta">Open</button>
      </form>
      <div class="pg-preset-heading">Suggested public datasets (browser CORS-ready)</div>
      <div class="pg-preset-list">
${presetButtonsHtml}
      </div>
      <p class="pg-modal-note">
        Parquet range requests run directly from your browser without downloading the full file. Need private S3/R2 buckets, wildcard globs, or MotherDuck (<code>md:</code>)? Use <strong>DripView: Open Remote Dataset / URL</strong> in VS Code Desktop.
      </p>
    </div>
  </div>
  <div id="playground-drop-overlay" class="playground-drop-overlay" aria-hidden="true">
    <div class="playground-drop-card">
      <h2>Drop a data file to inspect locally</h2>
      <p>Parquet, DuckDB, Arrow/Feather, CSV, TSV, or JSON/JSONL — processed 100% in your browser.<br />Hold <strong>Shift</strong> while dropping to attach alongside the current table.</p>
    </div>
  </div>
  <div id="playground-toast" class="playground-toast" role="status" aria-live="polite"></div>`;
}

async function build() {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT_DIR, "wasm"), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, "samples"), { recursive: true });

  const wasmSrc = path.join(
    REPO_ROOT,
    "node_modules",
    "@duckdb",
    "duckdb-wasm",
    "dist",
    "duckdb-eh.wasm"
  );
  if (!fs.existsSync(wasmSrc)) {
    throw new Error(`Missing DuckDB-Wasm binary: ${wasmSrc}`);
  }

  await Promise.all([
    esbuild.build({
      entryPoints: [path.join(REPO_ROOT, "src/playground/embedInit.ts")],
      bundle: true,
      outfile: path.join(OUT_DIR, "embed-init.js"),
      platform: "browser",
      format: "iife",
      target: "es2022",
      sourcemap: !production,
      minify: production,
    }),
    esbuild.build({
      entryPoints: [path.join(REPO_ROOT, "src/playground/main.ts")],
      bundle: true,
      outfile: path.join(OUT_DIR, "playground.js"),
      platform: "browser",
      format: "iife",
      target: "es2022",
      sourcemap: !production,
      minify: production,
    }),
    esbuild.build({
      entryPoints: [path.join(REPO_ROOT, "src/playground/worker.ts")],
      bundle: true,
      outfile: path.join(OUT_DIR, "worker.js"),
      platform: "browser",
      format: "iife",
      target: "es2022",
      alias: {
        "@duckdb/duckdb-wasm/browser-blocking": path.join(
          REPO_ROOT,
          "node_modules",
          "@duckdb",
          "duckdb-wasm",
          "dist",
          "duckdb-browser-blocking.mjs"
        ),
      },
      sourcemap: !production,
      minify: production,
    }),
    esbuild.build({
      entryPoints: [path.join(REPO_ROOT, "src/webview/main.ts")],
      bundle: true,
      outfile: path.join(OUT_DIR, "webview.js"),
      platform: "browser",
      format: "iife",
      target: "es2022",
      sourcemap: !production,
      minify: production,
    }),
    esbuild.build({
      entryPoints: [path.join(REPO_ROOT, "src/webview/editorCodemirror.ts")],
      bundle: true,
      outfile: path.join(OUT_DIR, "editor.js"),
      platform: "browser",
      format: "iife",
      target: "es2022",
      sourcemap: !production,
      minify: production,
    }),
    esbuild.build({
      entryPoints: [path.join(REPO_ROOT, "src/webview/diagramElk.ts")],
      bundle: true,
      outfile: path.join(OUT_DIR, "diagram.js"),
      platform: "browser",
      format: "iife",
      target: "es2022",
      sourcemap: !production,
      minify: production,
    }),
  ]);

  fs.copyFileSync(
    path.join(REPO_ROOT, "src/webview/style.css"),
    path.join(OUT_DIR, "style.css")
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "src/playground/playground.css"),
    path.join(OUT_DIR, "playground.css")
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "images/icon.png"),
    path.join(OUT_DIR, "icon.png")
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, "images/screenshot-viewer.png"),
    path.join(OUT_DIR, "og-preview.png")
  );
  fs.copyFileSync(wasmSrc, path.join(OUT_DIR, "wasm", "duckdb-eh.wasm"));

  await generatePlaygroundSamples(path.join(OUT_DIR, "samples"));

  const {
    renderViewerDocumentHtml,
    PLAYGROUND_SAMPLES,
    PLAYGROUND_ACCEPTED_EXTENSIONS,
    PUBLIC_REMOTE_DATASETS,
  } = await loadMarkupAndSamples();

  const csp =
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; connect-src 'self' data: blob: https:; img-src 'self' data: blob:;";

  function versionedAsset(relPath) {
    const hash = crypto
      .createHash("sha256")
      .update(fs.readFileSync(path.join(OUT_DIR, relPath)))
      .digest("hex")
      .slice(0, 8);
    return `./${relPath}?v=${hash}`;
  }

  const headExtra = [
    `  <link rel="icon" type="image/png" href="./icon.png">`,
    `  <link href="${versionedAsset("playground.css")}" rel="stylesheet">`,
    `  <script nonce="playground" src="${versionedAsset("embed-init.js")}"></script>`,
    `  <meta name="description" content="Try DripView directly in your browser with DuckDB-Wasm. Drag and drop Parquet, DuckDB, Arrow/Feather, CSV, TSV, or JSON/JSONL files — 100% local, zero uploads.">`,
    `  <meta property="og:type" content="website">`,
    `  <meta property="og:title" content="DripView Playground — Local DuckDB-Wasm Data Viewer">`,
    `  <meta property="og:description" content="Zero-install Parquet, DuckDB, Arrow, CSV, TSV, and JSONL explorer running 100% locally in your browser via DuckDB-Wasm.">`,
    `  <meta property="og:image" content="./og-preview.png">`,
  ].join("\n");

  const html = renderViewerDocumentHtml({
    filePath: PLAYGROUND_SAMPLES[0].fileName,
    displayLabel: PLAYGROUND_SAMPLES[0].fileName,
    styleHref: versionedAsset("style.css"),
    scriptHref: versionedAsset("webview.js"),
    editorHref: versionedAsset("editor.js"),
    diagramHref: versionedAsset("diagram.js"),
    nonce: "playground",
    csp,
    modKey: "Ctrl",
    preScripts: [versionedAsset("playground.js")],
    bodyDataAttrs: {
      "worker-src": versionedAsset("worker.js"),
    },
    initialLoading: true,
    initialLoadingTitle: "Compiling DuckDB-Wasm…",
    initialLoadingSubtitle:
      "One-time browser setup — runs 100% locally. Subsequent queries and visits are cached and instant.",
    title: "DripView Playground — DuckDB-Wasm Data Viewer",
    headExtra,
    bodyPrefix: renderPlaygroundHeader(
      PLAYGROUND_SAMPLES,
      PUBLIC_REMOTE_DATASETS,
      PLAYGROUND_ACCEPTED_EXTENSIONS
    ),
  });

  fs.writeFileSync(path.join(OUT_DIR, "index.html"), html, "utf8");
  fs.writeFileSync(path.join(OUT_DIR, ".nojekyll"), "", "utf8");
  console.log(`Playground build complete: ${OUT_DIR}`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
