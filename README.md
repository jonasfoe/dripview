<div align="center">
  <img src="images/icon.png" alt="DripView logo" width="80" />
  <h1>DripView — DuckDB &amp; Data Viewer</h1>
  <p>
    Fast DuckDB, Parquet, Arrow, SQLite, Excel, and CSV/TSV inspection in VS Code — zero boilerplate, all drip.
  </p>
  <p>
    <strong>Lightweight by design:</strong> lazy-activated, no Python or Jupyter required, no telemetry, and leaves your default text editor intact for plain CSV/TSV/JSON.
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
    <a href="#ai-native-development"><img src="https://img.shields.io/badge/development-AI--native-8B5CF6?style=flat-square" alt="AI-Native Development" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0F172A?style=flat-square" alt="MIT License" /></a>
  </p>
</div>

Forked from [caioricciuti/vs-duckdb-viewer](https://github.com/caioricciuti/vs-duckdb-viewer) (MIT) for cross-platform native VSIX packaging and integration with **[DripGrep](https://github.com/jonasfoe/dripgrep-vscode)**.

<p align="center">
  <img src="images/screenshot-viewer.png" alt="DripView and @dripview AI in VS Code" width="860" />
  <br />
  <sub><em>DripView and <code>@dripview</code> AI inspecting DuckDB, live SQL, and files in VS Code, shown alongside optional companions <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripgrep">DripGrep</a> and <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb">DripDB</a>.</em></sub>
</p>

<details>
<summary><strong>▶ Watch the 2-minute ecosystem walkthrough (DripGrep + DripView + DripDB)</strong></summary>

<p align="center">
  <a href="https://github.com/user-attachments/assets/18856807-bc88-4644-b72c-54ca81bec99d">
    <img src="images/walkthrough-poster.png" alt="2-minute ecosystem walkthrough video (DripGrep + DripView + DripDB)" width="780" />
  </a>
  <br />
  <sub><em>2-minute walkthrough (1080p MP4) — Cross-format search in DripGrep, relational trace into DripView, <code>@dripview</code> AI Postgres join &amp; chart, and live DripDB browsing. Click the preview to watch.</em></sub>
</p>

</details>

## Features

- **Auto-open tabular data files** — `.parquet`, `.vortex`, `.duckdb`, `.ddb`, `.sqlite`, `.sqlite3`, `.xlsx`, `.arrow`, `.arrows`, `.ipc`, `.feather`, `.mzpeak` containers, and compressed data streams (`.csv.gz`/`.zst`, `.tsv.gz`/`.zst`, `.jsonl.gz`/`.zst`, `.ndjson.gz`/`.zst`, `.json.gz`/`.zst`) open directly in DripView on click/double-click
- **Right-click & optional plain-text opener** — Right-click any supported file → **Open with DripView**; plain-text data files (`.csv`, `.tsv`, `.jsonl`, `.ndjson`, `.json`) register DripView in **Open With…** / **Reopen Editor With…** without overriding your default text editor
- **Schema tree** — Collapsible, resizable sidebar (auto-collapsing on narrow panes) with live table/column filtering, grouped by schema (beyond `main`) showing tables, columns, types, and lazy/estimated row counts (`~N` to avoid scanning large MySQL/PostgreSQL or local multi-table databases, with on-demand **Exact count**); click any column to highlight and center it in the grid
- **Large-result & cell safety** — Custom SQL queries stream with a configurable row cap (`dripview.maxQueryRows`, default `10000`; table browsing and file exports are uncapped) and paginate (`100 / 500 / 1,000 / 5,000` rows/page, default `500`) from the extension host; oversized cells are truncated in the grid and loaded on demand on double-click/copy, while nested `Struct`/`List`/`Map`/`VARIANT` values render as BigInt-safe JSON
- **Export & copy** — Save query results to CSV, Parquet, or JSON on disk, copy the current page as CSV/JSON, or select any rectangular cell range (click+drag, `Shift+Arrow`, row numbers, `Ctrl/Cmd+A`) and press `Ctrl/Cmd+C` for spreadsheet-ready TSV copy-paste with live selection `Sum` / `Avg` stats
- **Universal column sorting, filter chips & quick actions** — Click any column header (both raw tables and custom SQL results) to sort, double-click resize handles to auto-fit, right-click any column header for **Filter by value…** (inline `=`, `!=`, `contains`, `>`, `>=`, `<`, `<=`, `IS NULL`, `IS NOT NULL` popover), **Exclude NULLs / Only NULLs**, **Value counts (`GROUP BY`)**, and untruncated column copying, or right-click any cell for one-click **Filter** / **Exclude**; active filters appear as editable, removable chips above the grid with **Edit in SQL** when customizing queries
- **SQL editor with reset & Undo/Redo** — Freely resizable CodeMirror 6 SQL editor with syntax highlighting, bracket matching, search, DuckDB autocomplete, run-selection support (`Ctrl/Cmd+Enter`), query cancellation (`Cancel`), a subtle top-right reset button (`↺`) to return to the default `SELECT *` table view, and `Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z` / context-menu Undo & Redo across both SQL edits and view transitions
- **Data profiling, column inspector, charts & diff** — Collapsible **Column Summary & Distribution Inspector** drawer (via column-header hover icon or right-click **Inspect column**) with completeness, distinct counts, numeric quartiles, interactive numeric/time SVG histograms, and clickable top values that apply filter chips; plus one-click `SUMMARIZE` and `DESCRIBE`, resize-aware bar/line/scatter SVG charts (up to `2,000` rows across pages with `NULL`-safe gaps and preserved axis selections), and full-table **Snapshot** / **Compare** diffing (`old → new`, `NULL` vs `""`, paginated with **Only changes** filter)
- **Open & attach databases (`DripView: Open Database` / `DripView: Attach Database`)** — Open local `.duckdb`/`.sqlite` files or saved **DripDB** (`dripgrep.dripdb`) MySQL & PostgreSQL connections straight from the Command Palette, or attach additional data files, local databases, and DripDB connections into the active viewer via the Schema pane **`+`** button or **`DripView: Attach Database`** to query and join across sources in SQL
- **Broad format & remote database engine** — DuckDB (`.duckdb`, `.ddb`, `.db`), SQLite (`.sqlite`, `.sqlite3`, magic-byte-sniffed `.db`), multi-sheet Excel (`.xlsx`), `.mzpeak` Parquet-in-ZIP containers (via `zipfs`), live MySQL & PostgreSQL connections (`dripdb://` via **`dripgrep.dripdb`** using DuckDB `ATTACH ... TYPE MYSQL / POSTGRES, READ_ONLY` with explicit TLS enforcement, or DripDB's verified/certificate-pinned native `mysql2` / `pg` driver via `dripview.remoteEngine`), Parquet, Vortex (`.vortex` via `vortex`), Arrow IPC / Feather (via `nanoarrow`), CSV, TSV, JSON, JSONL, and NDJSON (plain, `.gz`, or `.zst`)
- **Non-blocking DB handles** — Idle-closes read-only `.duckdb` and `.sqlite` handles shortly after queries settle (reopening transparently on the next action) so open viewer tabs don't lock databases against external scripts or `dripgrep`
- **Native VS Code AI Chat (`@dripview` & Language Model Tools)** — When VS Code Chat is available, click **Ask AI** in the toolbar (or invoke `@dripview` / `#dripviewContext`, `#dripviewSources`, `#dripviewAttach`, `#dripviewQuery` in Agent mode) to use your existing VS Code chat model to discover workspace files, local `.duckdb`/`.sqlite` files, and DripDB connections, attach them read-only into the active tab, and run cross-source SQL joins live in the grid (with read-only SQL validation and a one-time first-use notice)
- **Deep-link & DripGrep integration** — Exposes `dripview.openAt` (`dataViewerDeepLink` v1) to open a file at a specific table, row, set of rows, column, or SQL filter; when **DripGrep** (`dripgrep.dripgrep`) is installed, right-clicking a cell, grid column header, or Schema column offers **Search `<column>:<value>` in DripGrep** (`dripgrep.searchWhere`) and **Search column `<column>` in DripGrep** (`dripgrep.searchSchema`)

> **Note on Vortex, Arrow, SQLite & Excel extensions:** Opening Vortex (`.vortex`) files lazily runs `LOAD vortex` (prebuilt DuckDB extension binaries are available on Linux, Apple Silicon macOS, and Windows x64), Arrow/Feather files lazily run `LOAD nanoarrow` (`FROM community`), SQLite files run `LOAD sqlite`, and Excel (`.xlsx`) files run `LOAD excel`. First use requires internet access once to download the DuckDB extension, which is cached locally afterward.

## Install

Search for **DripView — DuckDB & Data Viewer** (`dripgrep.dripview`) in the VS Code Marketplace or Open VSX:

```bash
code --install-extension dripgrep.dripview
```

## Drip Ecosystem

Each tool works standalone and integrates seamlessly when installed together (`code --install-extension dripgrep.<id>`):

| Project | Role | Links |
| --- | --- | --- |
| **DripView** *(this extension)* | DuckDB, Parquet, Arrow, SQLite, Excel & CSV/TSV viewer + `@dripview` AI (`dripgrep.dripview`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripview) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripview) · [GitHub](https://github.com/jonasfoe/dripview) |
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
```

Platform-specific `.vsix` targets are built in CI via `.github/workflows/release.yml` so `@duckdb/node-bindings-<target>` is bundled for every OS/architecture.

## Keyboard shortcuts

| Action                | Shortcut                               |
| --------------------- | -------------------------------------- |
| Run query             | `Ctrl+Enter` / `Cmd+Enter`             |
| Explain query         | `Ctrl+Shift+Enter` / `Cmd+Shift+Enter` |
| Focus editor          | `Ctrl+L` / `Cmd+L`                     |
| Navigate grid         | `Arrow` keys / `Home` / `End`          |
| Extend selection      | `Shift+Arrow` / `Shift+Click`          |
| Select page in grid   | `Ctrl+A` / `Cmd+A`                     |
| Copy selection as TSV | `Ctrl+C` / `Cmd+C`                     |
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
