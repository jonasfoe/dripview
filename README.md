<div align="center">
  <img src="images/icon.png" alt="DripView logo" width="80" />
  <h1>DripView — DuckDB &amp; Data Viewer</h1>
  <p>
    Fast DuckDB, Parquet, Arrow, SQLite, Excel, and CSV/TSV inspection in VS Code — zero boilerplate, all drip.
  </p>
  <p>
    <strong>Lightweight by design:</strong> lazy-activated, no Python or Jupyter required, no telemetry, and leaves your default text editor intact for plain CSV/TSV/JSON.
    <br />
    <strong>Try it with zero install:</strong> <a href="https://jonasfoe.github.io/dripview/">Open the DuckDB-Wasm Web Playground</a> (100% local in-browser, files never leave your machine).
  </p>
  <p>
    <a href="#features"><img src="https://img.shields.io/badge/DuckDB-FFF000?style=flat-square" alt="DuckDB" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/Parquet-50ABF1?style=flat-square" alt="Apache Parquet" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/Arrow_%2F_Feather-1E293B?style=flat-square" alt="Apache Arrow / Feather" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/SQLite-003B57?style=flat-square" alt="SQLite" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/Excel_(.xlsx)-217346?style=flat-square" alt="Excel (.xlsx)" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/CSV_%2F_TSV-475569?style=flat-square" alt="CSV / TSV" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/JSONL_%2F_JSON-334155?style=flat-square" alt="JSONL / JSON" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/.gz_Streams-64748B?style=flat-square" alt="Gzip Streams" /></a>
    <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb"><img src="https://img.shields.io/badge/MySQL_(DripDB)-4479A1?style=flat-square" alt="MySQL via DripDB" /></a>
    <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb"><img src="https://img.shields.io/badge/PostgreSQL_(DripDB)-4169E1?style=flat-square" alt="PostgreSQL via DripDB" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/%2B_more…-8B5CF6?style=flat-square" alt="and many more" /></a>
  </p>
  <p>
    <a href="https://github.com/jonasfoe/dripview/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/jonasfoe/dripview/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
    <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripview"><img src="https://img.shields.io/github/v/release/jonasfoe/dripview?style=flat-square&label=VS%20Code%20Marketplace&color=007ACC" alt="VS Code Marketplace" /></a>
    <a href="https://open-vsx.org/extension/dripgrep/dripview"><img src="https://img.shields.io/open-vsx/v/dripgrep/dripview?style=flat-square&label=Open%20VSX" alt="Open VSX" /></a>
    <a href="#ai-native-development"><img src="https://img.shields.io/badge/development-AI--native-8B5CF6?style=flat-square" alt="AI-Native Development" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0F172A?style=flat-square" alt="MIT License" /></a>
  </p>
</div>

Forked from [caioricciuti/vs-duckdb-viewer](https://github.com/caioricciuti/vs-duckdb-viewer) (MIT) for cross-platform native VSIX packaging and integration with **[DripGrep](https://github.com/jonasfoe/dripgrep-vscode)**.

<p align="center">
  <img src="images/screenshot-viewer.png" alt="DripView and /dripview AI in VS Code" width="860" />
  <br />
  <sub><em>DripView and <code>/dripview</code> AI inspecting DuckDB, live SQL, and files in VS Code, shown alongside optional companions <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripgrep">DripGrep</a> and <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb">DripDB</a>.</em></sub>
</p>

<details>
<summary><strong>▶ Watch the 2-minute ecosystem walkthrough (DripGrep + DripView + DripDB)</strong></summary>

<p align="center">
  <a href="https://github.com/user-attachments/assets/18856807-bc88-4644-b72c-54ca81bec99d">
    <img src="images/walkthrough-poster.png" alt="2-minute ecosystem walkthrough video (DripGrep + DripView + DripDB)" width="780" />
  </a>
  <br />
  <sub><em>2-minute walkthrough (1080p MP4) — Cross-format search in DripGrep, relational trace into DripView, <code>/dripview</code> AI Postgres join &amp; chart, and live DripDB browsing. Click the preview to watch.</em></sub>
</p>

</details>

## Features

- **Broad format support** — Open Parquet, Vortex, Arrow/Feather, DuckDB, SQLite, Excel, `.mzpeak`/`.tacozip`, and compressed or plain CSV, TSV, and JSON.
- **Folder & remote datasets** — Inspect Delta Lake, Iceberg, Lance, and Hive-partitioned folders, or query `hf://`, `s3://`, `gs://`, `https://`, and MotherDuck URLs.
- **Plain-text friendly & non-blocking** — Plain CSV, TSV, and JSON stay in your text editor until opened via **Open With…**, and idle DB handles close automatically.
- **Schema sidebar & ER diagram** — Browse tables, columns, and lazy row counts, or explore multi-table foreign keys and SQL comments on an interactive ER canvas.
- **Sorting, filter chips & SQL editor** — Sort columns, apply full-dataset filter chips, or write DuckDB SQL with autocomplete, selection run, and query cancellation.
- **Companion `.sql` runner** — Run `.sql` files in a split DripView tab with schema autocomplete, multi-statement result tabs, and native MySQL/PostgreSQL support via DripDB.
- **Sparklines, inspector & charts** — View inline column sparklines, inspect distributions in a side drawer, plot DuckDB-powered charts, or run `SUMMARIZE`.
- **Inline image preview** — Preview `BLOB`, image-struct, and base64/`data:image` cells inline with Fit/100% zoom and one-click download.
- **Git diff & result compare** — Compare `git:` revisions, pinned query snapshots, or any two tables and result tabs with schema badges and key-column matching.
- **Safe browsing, copy & export** — Paginate large datasets with automatic cell truncation, spreadsheet-ready TSV copy, and CSV, Parquet, or JSON export.
- **SQL scratchpad & cross-source joins** — Open an in-memory DuckDB scratchpad or attach local files and live MySQL/PostgreSQL databases (via DripDB) for cross-source joins.
- **DripGrep & `/dripview` AI** — Jump straight to matching rows from DripGrep and analyze open tables with `/dripview` in VS Code Chat.
- **VS Code for the Web** — Dedicated DuckDB-Wasm build for `vscode.dev` and GitLab Web IDE supporting local files, remote URLs, and SQL scratchpads.

> **Note on DuckDB extensions:** Vortex (`.vortex`), Arrow/Feather (`nanoarrow`), SQLite, Excel (`.xlsx`), `.mzpeak`/`.tacozip`/`.zip` (`zipfs`), and Delta/Iceberg/Lance folder datasets load their DuckDB extension lazily on first open (requires internet access once to download and cache locally).

## Install

Search for **DripView — DuckDB & Data Viewer** (`dripgrep.dripview`) in the VS Code Marketplace or Open VSX:

```bash
code --install-extension dripgrep.dripview
```

## Drip Ecosystem

Each tool works standalone and integrates seamlessly when installed together (`code --install-extension dripgrep.<id>`):

| Project | Role | Links |
| --- | --- | --- |
| **DripView** *(this extension)* | DuckDB, Parquet, Arrow, SQLite, Excel & CSV/TSV viewer + `/dripview` AI (`dripgrep.dripview`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripview) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripview) · [GitHub](https://github.com/jonasfoe/dripview) |
| **DripGrep** | `Ctrl+Shift+F`-style Data Search sidebar with jump-to-row deep links (`dripgrep.dripgrep`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripgrep) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripgrep) · [GitHub](https://github.com/jonasfoe/dripgrep-vscode) |
| **DripDB** | Optional MySQL & PostgreSQL connection provider (`dripgrep.dripdb`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripdb) · [GitHub](https://github.com/jonasfoe/dripgrep-vscode-db) |
| **`dripgrep` CLI** | Standalone Rust CLI & Python (`uvx dripgrep`) search engine | [GitHub](https://github.com/jonasfoe/dripgrep) |

## Build locally

**Prerequisites:** Node.js 20+ (tested on Node 22 LTS), npm

```bash
npm install
npm run typecheck
npm run build
npm run smoke-test
```

To run the live MySQL 8.4, MariaDB 11, and PostgreSQL 16 DuckDB `ATTACH` integration tests locally with Docker:

```bash
docker compose -f test/compose.yml up -d --wait
npm run test:integration
docker compose -f test/compose.yml down
```

## Package

```bash
npm run package:linux-x64
npm run package:linux-arm64
npm run package:darwin-arm64
npm run package:darwin-x64
npm run package:win32-x64
npm run package:web
```

To build the standalone GitHub Pages DuckDB-Wasm playground locally (output in `dist/playground/`):

```bash
npm run build:playground:prod
```

### Embedding the Web Playground

Embed `https://jonasfoe.github.io/dripview/` (or a self-hosted `dist/playground/` copy) inside an `<iframe>` using `?embed=<mode>` and optional `&theme=light|dark`:

- `?embed=table` — Single-table pane (hides Playground bar, schema sidebar, SQL editor, Snapshot/Compare, Edit in SQL, and drag-and-drop).
- `?embed=browser` — Multi-table browser (keeps the schema sidebar, hides Playground bar, SQL editor, attach button, Snapshot/Compare, and drag-and-drop).
- `?embed=full` — Full viewer without the Playground top bar (keeps schema sidebar, SQL editor, and drag-and-drop).

In embed mode, no default sample is auto-loaded (unless `?sample=` or `?url=` is passed), `localStorage` and `history.replaceState` are skipped, and the iframe speaks a v1 `postMessage` bridge (`event.source === window.parent`):

- **Iframe → Parent:** `dripview:ready`, `dripview:wasmReady`, `dripview:fileOpened` (`{ version: 1, fileName, tables }`), `dripview:error` (`{ version: 1, message, fileName? }`).
- **Parent → Iframe:** `dripview:openFile` (`{ fileName, bytes: Uint8Array | ArrayBuffer, table? }`), `dripview:openUrl` (`{ url, table? }`), `dripview:theme` (`{ theme: "light" | "dark" }`).

Platform-specific `.vsix` targets are built in CI via `.github/workflows/release.yml` so `@duckdb/node-bindings-<target>` is bundled for every desktop OS/architecture, while `--target web` ships a separate DuckDB-Wasm browser VSIX with zero impact on desktop builds.

## Keyboard shortcuts

| Action                | Shortcut                               |
| --------------------- | -------------------------------------- |
| Run query             | `Ctrl+Enter` / `Cmd+Enter`             |
| Explain query         | `Ctrl+Shift+Enter` / `Cmd+Shift+Enter` |
| Focus editor          | `Ctrl+L` / `Cmd+L`                     |
| Navigate grid         | `Arrow` keys / `Home` / `End`          |
| Extend selection            | `Shift+Arrow` / `Shift+Click`          |
| Select column / row (page)  | `Ctrl+Space` / `Shift+Space` / `Alt+Click` header |
| Select page in grid         | `Ctrl+A` / `Cmd+A`                     |
| Copy selection as TSV       | `Ctrl+C` / `Cmd+C`                     |
| Copy selection with headers | `Ctrl+Shift+C` / `Cmd+Shift+C`         |
| Inspect active cell   | Double-click / `Enter` / `Space`       |
| Close modal / clear   | `Escape`                               |

## AI-Native Development

This project is built using an **AI-native workflow**: AI coding agents write a large share of the implementation, while architecture, design decisions, review, and automated verification are human-directed. Every change is still expected to meet normal engineering standards — clean architecture, strict typing, tests, and real verification against actual data files.

**Contributions:** AI-assisted PRs and issues are explicitly welcome (see [CONTRIBUTING.md](CONTRIBUTING.md)). The bar is the same regardless of how the code was written: keep changes focused, make sure tests and checks pass, and be able to explain and stand behind what you submit.

If you prefer software developed strictly without AI assistance, this probably isn't the project for you — no hard feelings.

## Acknowledgments & License

- **[vs-duckdb-viewer](https://github.com/caioricciuti/vs-duckdb-viewer)** (Caio Ricciuti) — Upstream MIT project from which DripView was forked.
- **[DuckDB](https://duckdb.org/)** (`@duckdb/node-api` + `vortex`, `nanoarrow`, `zipfs`, `sqlite`, `excel`, `mysql`, `postgres` extensions) — In-process analytical query engine (`MIT`).
- **[CodeMirror 6](https://codemirror.net/)** (Marijn Haverbeke & contributors) — Webview SQL editor (`MIT`).
- **[DripGrep](https://github.com/jonasfoe/dripgrep-vscode)** & **[DripDB](https://github.com/jonasfoe/dripgrep-vscode-db)** — Companion data search and MySQL / PostgreSQL connection provider extensions.

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Originally created by Caio Ricciuti; maintained and extended by DripGrep Contributors.
