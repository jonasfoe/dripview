# DripView — DuckDB & Data Viewer

Browse and query DuckDB databases, Parquet, Arrow/Feather, CSV, TSV, and JSON files directly inside VS Code.

Forked from [caioricciuti/vs-duckdb-viewer](https://github.com/caioricciuti/vs-duckdb-viewer) (MIT) with cross-platform native VSIX packaging, `.tsv` and Apache Arrow IPC / Feather support, deduplicated webview hosting, and deep-linking (`dripview.openAt`) for integration with **DripGrep**.

## Features

- **Auto-open** — `.parquet`, `.duckdb`, `.ddb`, `.arrow`, `.arrows`, `.ipc`, and `.feather` files open directly in DripView on click/double-click
- **Multi-format support** — DuckDB databases (`.duckdb`, `.ddb`, `.db`), Parquet, Arrow IPC / Feather (via DuckDB `nanoarrow` extension), CSV, TSV, JSON, JSONL, and NDJSON
- **Right-click opener** — Right-click any supported file → **Open with DripView**
- **SQL editor** — CodeMirror 6 with syntax highlighting, bracket matching, search, and DuckDB autocomplete
- **Visual query builder** — Build `SELECT`, `WHERE`, `GROUP BY`, `ORDER BY`, and `LIMIT` queries visually
- **Schema tree** — Expandable sidebar showing tables, columns, types, and row counts
- **Attach files** — Join multiple CSV, TSV, Parquet, Arrow, or JSON files together in SQL
- **Data profiling & DESCRIBE** — One-click `SUMMARIZE` and `DESCRIBE`
- **Charts & Snapshot Diff** — Bar/line/scatter SVG charts and snapshot comparison
- **Export & copy** — Save query results to CSV, Parquet, or JSON on disk, or copy as CSV/JSON
- **Deep-link API (`dripview.openAt`)** — Programmatically open a file at a specific table, row, column, or SQL filter

> **Note on Arrow/Feather files:** Opening `.arrow`, `.arrows`, `.ipc`, or `.feather` files lazily runs `LOAD nanoarrow` (installing DuckDB's `nanoarrow` community extension on first use, which requires internet access once and is cached locally afterward).

## Install

Search for **DripView — DuckDB & Data Viewer** (`dripgrep.dripview`) in the VS Code Marketplace or Open VSX:

```bash
code --install-extension dripgrep.dripview
```

## Build locally

**Prerequisites:** Node.js 20+ (tested on Node 22 LTS), npm

```bash
npm install
npm run typecheck
npm run build
npm run smoke-test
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

| Action        | Shortcut                               |
| ------------- | -------------------------------------- |
| Run query     | `Ctrl+Enter` / `Cmd+Enter`             |
| Explain query | `Ctrl+Shift+Enter` / `Cmd+Shift+Enter` |
| Focus editor  | `Ctrl+L` / `Cmd+L`                     |
| Close modal   | `Escape`                               |

## License

MIT — see [LICENSE](LICENSE). Originally created by Caio Ricciuti; maintained and extended by DripGrep Contributors.
