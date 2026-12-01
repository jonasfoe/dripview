# Changelog

All notable changes to **DripView — DuckDB & Data Viewer** (`dripgrep.dripview`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Lazy local schema counts & large-remote-DB safe row counting:**
  - Replaced blocking serial `COUNT(*)` loops on local database open with DuckDB `duckdb_tables()` metadata estimates (`~est`) and lazy per-table counting on open (`getSchema({ lazyCounts: true })`), caching exact counts across page flips via `LIMIT + 1` (`hasMore`) probing.
  - Stopped auto-selecting `tables[0]` when opening remote MySQL/PostgreSQL connections (`dripdb://`) and skipped automatic `COUNT(*)` scans on large remote tables, surfacing estimated counts (`~N`) in the Schema tree, pagination, and status bar alongside an on-demand **Exact count** action (`countTableRows`).
- **Multi-page charts & full-table Snapshot / Compare (Batch 5):**
  - Charts (`Bar`, `Line`, `Scatter`) now fetch up to `2,000` rows across pages from the extension host, preserve selected chart type and X/Y columns across Table ↔ Chart toggles, skip/break cleanly on `NULL` or non-numeric values (instead of plotting them as `0`), and auto-resize via `ResizeObserver`.
  - **Snapshot** & **Compare** now store untruncated datasets on the extension host across full tables or query results (up to `dripview.maxQueryRows`), distinguish `NULL` vs `""`, render `old → new` in changed cells, paginate large diffs, and include an **Only changes** filter.
- **Layout, resizing, pagination & query control upgrades (Batch 4):**
  - Added a drag handle under the SQL editor (double-click to reset), a collapsible & resizable Schema sidebar with a live table/column quick filter, and a single merged workspace/status/view bar.
  - Added horizontal sticky `#` row numbers, persistent manual column widths across paging/sorting, and double-click column resize handle to auto-fit width.
  - `Run` (`Ctrl/Cmd+Enter`) and `Explain` now execute only the selected SQL text when a selection is active.
  - Added a **Cancel** button on the loading overlay wired to DuckDB `conn.interrupt()`.
  - Upgraded pagination with `50 / 100 / 500` page-size selector, First/Last page buttons, and jump-to-page input, plus the `dripview.maxQueryRows` setting (default `10000`) to configure custom SQL row buffering.
- **Spreadsheet cell selection, TSV copy-paste & live selection stats (Batch 3):**
  - Single-click, drag, `Shift+click`, row-number click, `#` corner select-all, and keyboard navigation (`Arrow` keys, `Shift+Arrow`, `Home`/`End`, `Ctrl/Cmd+A`) select rectangular cell ranges in the grid.
  - Moved cell value inspection to **double-click** (or `Enter` / `Space` on the active cell).
  - `Ctrl/Cmd+C` (and cell right-click **Copy selection as TSV** / **Copy selection with headers (TSV)**) copies clean tab-separated values via the extension host using untruncated cell values.
  - Selecting multiple cells displays live count, `Sum`, and `Avg` (with `Min`/`Max` tooltip) in the status bar.
- **Universal column header sorting & quick actions (Batch 2):**
  - Click any column header to sort **custom SQL results** across all pages on the extension host (with numeric, boolean, string, and `NULL`-last ordering), plus a one-click **Sort full query in SQL** upgrade link when a result hits the 10,000-row cap.
  - Added a hover `▾` menu trigger and expanded right-click menu on column headers: **Sort ascending / descending / Clear sort**, **Value counts (`GROUP BY`)**, **Filter: Exclude NULLs / Only NULLs / Filter by value…**, and **Copy column values / unique values (page)** (untruncated via extension host clipboard).
- **Live PostgreSQL connections (`dripdb://postgres/<id>`):** Open and attach PostgreSQL databases via **DripDB** (`dripgrep.dripdb`) using DuckDB `ATTACH ... TYPE POSTGRES, READ_ONLY` or native `pg` fallback (`dripview.remoteEngine`).
- **Native VS Code AI Chat integration (`@dripview` & Language Model Tools):** Added `dripview_get_active_context`, `dripview_discover_sources`, `dripview_attach_source`, and `dripview_run_query` tools plus the `@dripview` chat participant (`/join`, `/sql`, `/explore`), toolbar **Ask AI** button (`dripview.askAi`), read-only SQL validation (blocking writes, DDL, `COPY ... TO`, multi-statement batches, and DB pass-through/secret functions), offline `.xlsx` sheet discovery, and a one-time first-use privacy notice (`dripview.aiPrivacyNoticeAcknowledged`).
- **Multi-sheet Excel (`.xlsx`) attachments:** Attaching a secondary `.xlsx` workbook mounts every sheet as a separate view inside a dedicated catalog (`"<alias>"."<sheet>"`) instead of loading only the first sheet.
- **DripGrep column schema search:** Right-clicking a cell, grid column header, or Schema sidebar column offers **Search column `<column>` in DripGrep** (`dripgrep.searchSchema`) alongside cell `column:value` tracing.

### Fixed
- **Catalog alias collision on attach:** Attaching a PostgreSQL, MySQL, DuckDB, SQLite, or multi-sheet `.xlsx` database whose name matches the already-open primary DuckDB catalog (e.g. attaching a Postgres database named `chinook` while `chinook.duckdb` is open) now automatically disambiguates the alias (`chinook_2`) instead of failing with `Binder Error: database with name "..." already exists`.

### Changed
- **Content-fitting default column widths & grid interaction polish (Batch 6):** Switched the data grid to `table-layout: fixed` with a `<colgroup>` and an inert trailing spacer column so narrow tables keep compact `#` row-number and ID column widths instead of stretching columns evenly across the pane; fixed opaque sticky headers/row numbers, unobstructed deep-link horizontal scroll offset, right-click-only column header actions (removing the `▾` button and tightening cell/header padding), and instant context-menu dismissal on webview blur, scroll, and outside clicks.
- **Batch 1 UX & reliability fixes:**
  - Removed the Visual Query Builder in favor of `@dripview` AI Chat and upcoming header quick actions (tracked in `BACKLOG.md`).
  - Kept the data grid visible below a dismissible error banner when a query fails, protected dirty SQL drafts when browsing sidebar tables, and synced table sorting with the SQL editor and exports.
  - Fixed Export Save dialog cancellation leaving the loading overlay stuck, trailing `;` / `-- comment` failures in `COPY (...)`, stale `exportSql` after `SUMMARIZE` / `DESCRIBE` or sorted table browsing, `Refresh` not reloading the active grid, `Copy page as CSV/JSON` (now untruncated via extension host clipboard), column resize clipping past `400px` and accidental post-resize sorting, text-selection click modal interference, `INTERVAL`/`POINT` numeric misclassification, `COUNT(*)::BIGINT` overflow safety, and SQL autocomplete `-1 rows` / `.` flickering.
- **Push-only DripDB credential handoff & cleaner native proxy:** Switched `dataConnectionProvider` v1 resolution to push-only `deliverCredentials` → `receiveConnectionParams` (eliminating public password pulls), removed native MySQL/Postgres SQL building (`buildNativeWhereSql` and `DESCRIBE` branching) from `dripview` in favor of parameterized `getTableData(..., where)` and `describeTable(...)` in DripDB, and avoided requesting credentials altogether when `dripview.remoteEngine` is `"native"`.

## [0.1.0] - 2026-11-29

Initial release of **DripView — DuckDB & Data Viewer** (`dripgrep.dripview`), forked from `caioricciuti/vs-duckdb-viewer` (MIT).

### Added
- **Expanded format support:** `.tsv`, Apache Arrow IPC / Feather (`.arrow`, `.arrows`, `.ipc`, `.feather` via `nanoarrow`), SQLite (`.sqlite`, `.sqlite3`, magic-byte-sniffed `.db` with `?mode=ro&immutable=1` busy-lock fallback), multi-sheet Excel (`.xlsx` via ZIP sheet discovery + lazy `excel` extension), and gzipped `.csv.gz`, `.tsv.gz`, `.jsonl.gz`, `.ndjson.gz`, `.json.gz` files.
- **Live MySQL remote connections (`dripdb://` via `dataConnectionProvider` v1):** Connect to saved **DripDB** (`dripgrep.dripdb`) databases via DuckDB `ATTACH ... TYPE MYSQL, READ_ONLY` (with local file joins) or native `mysql2` fallback (`dripview.remoteEngine`).
- **Multi-database & file attach:** Attach secondary DuckDB, SQLite, MySQL, and data files together in SQL with transparent replay across idle-close.
- **Deep-link API (`dripview.openAt` / `dataViewerDeepLink` v1):** Open files at a specific table, row(s), column, or SQL query (`target.sql` prioritized), with Custom Editor tab reuse and horizontal/vertical cell highlight scrolling.
- **DripGrep Trace Value action:** Right-click a cell or use the cell inspect popout to launch `dripgrep.searchWhere` when **DripGrep** is installed.
- **Large-result, nested type, & concurrency hardening:** 10,000-row streaming safety cap with host-side pagination, oversized cell truncation with on-demand inspection, BigInt-safe JSON rendering (`Struct`/`List`/`Map`/`VARIANT`), multi-schema sidebar grouping, and non-blocking idle-close of read-only `.duckdb`/`.sqlite` handles.
- **Cross-platform CI & VSIX packaging:** Matrix builds for `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, and `win32-x64` bundling `@duckdb/node-bindings-*`, plus `HostBridge` abstraction and `THIRD_PARTY_NOTICES.md`.

### Changed
- Rebranded extension ID to `dripgrep.dripview` and configured `extensionKind: ["workspace"]`.
- Deduplicated webview host and DuckDB session management into `src/viewerSession.ts` and escaped SQL identifiers consistently.

---

*For earlier upstream history, see `caioricciuti/vs-duckdb-viewer`.*
