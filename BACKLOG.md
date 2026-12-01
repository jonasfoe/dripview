# DripView UX & Refactor Backlog

Tracked improvements and architectural follow-ups for **DripView** (`dripgrep.dripview`).

## Batch 1 — Critical Bug Fixes, Hygiene & UI Simplification (Done)

- [x] Fix loading overlay lockup when cancelling the Export Save dialog (`exportCancelled`).
- [x] Fix `COPY (...) TO ...` export failures on trailing `;` / trailing `-- comments`, sync sorted table `ORDER BY` into `exportSql`, and update `exportSql` after `SUMMARIZE` / `DESCRIBE`.
- [x] Keep the data grid visible below a dismissible error banner when a SQL query fails.
- [x] Protect dirty SQL editor drafts when clicking tables in the Schema sidebar; sync editor when sorting in unmodified table-browse mode.
- [x] Make **Refresh** reload the currently active table/page/sort or query result after reconnecting.
- [x] Route **Copy page as CSV / JSON** through the extension host (`vscode.env.clipboard`) for untruncated values, preserving button icons and showing a transient status notice.
- [x] Fix column resizing past `400px` clipping (`--col-w-<idx>` CSS variables on `<th>` and `<td>`) and prevent accidental sort click immediately after a resize drag.
- [x] Guard cell single-click against non-empty text selections.
- [x] Fix `INTERVAL` / `POINT` misclassification in numeric type checks, speed up HTML escaping, quote column identifiers on insert, use `COUNT(*)::BIGINT`, and fix `-1 rows` / `.` completion flickering in SQL autocomplete.
- [x] Remove the half-finished Visual Query Builder (superseded by `@dripview` AI Chat and upcoming header quick actions).
- [x] Add a helpful tooltip on **Snapshot** suggesting attaching additional files/tables to compare.

## Batch 2 — Universal Column Header Sorting & Quick Actions (Done)

- [x] **Custom-SQL sorting across all pages:**
  - For uncapped results (`!activeResult.truncated`), sort `activeResult.rows` in-memory on the extension host across all pages using `ColumnInfo.type` for numeric/string/`NULL` ordering without altering user SQL.
  - For 10,000-row capped results (`truncated: true`), sort the cached 10k rows and provide a one-click **"Sort full query in SQL"** status action (`SELECT * FROM (<sql>) AS _q ORDER BY "col" DIR`).
- [x] **Header quick actions** (hover `▾` trigger + right-click menu):
  - Sort ASC / Sort DESC / Clear sort.
  - **Value counts** (`SELECT "col", COUNT(*) AS count FROM ... GROUP BY "col" ORDER BY count DESC`).
  - **Filter by value… / Exclude NULLs / Only NULLs** (updates the SQL editor and runs, or positions cursor for value entry).
  - Copy column values (current page or unique values).

## Batch 3 — Spreadsheet-Style Multi-Cell Selection & TSV Copy-Paste (Done)

- [x] **Rectangular cell selection:**
  - Single-click selects a cell; drag / `Shift+click` / `Shift+Arrow` selects a rectangular range `(r1..r2, c1..c2)`.
  - Clicking a row number selects the row; corner `#` or `Ctrl/Cmd+A` inside the grid selects the current page.
- [x] **Inspect modal trigger:** Moved cell inspect modal to **double-click** (or `Enter` / `Space`), preserving normal character-level text selection inside the modal.
- [x] **TSV Copy-Paste (`Ctrl/Cmd+C`):** Serializes the selected rectangle as `\t`-separated, `\n`-delimited TSV (resolving truncated >1,000-char cells from `activeResult` on the host, clean `NULL` handling, optional headers via context menu) for direct paste into Excel, Google Sheets, Notion, and pandas.
- [x] **Live selection stats:** Shows `Selected: N cells · Sum · Avg` in the status bar when a multi-cell range is selected.

## Batch 4 — Layout, Resizing & Workflow Polish (Done)

- [x] **Freely resizable SQL query box:** Removed the `160px` `.cm-scroller` height cap and added a bottom drag handle on `.query-bar` (resizable from `36px` up to `65vh`, double-click to reset).
- [x] **Collapsible & resizable Schema sidebar:** Added collapse/expand toggle, drag resize handle (`150px`–`480px`, double-click to reset), and a quick filter input for schemas/tables/columns.
- [x] **Merged status & view bar:** Combined `.status-bar` and `.view-toggle` into a single compact `.workspace-bar` row (keeping `Table | Chart` on the left and `Snapshot / Compare` on the right).
- [x] **Grid ergonomics:** Made the `#` row-number column sticky horizontally (`position: sticky; left: 0`), persisted manual column widths across paging/sorting, and added double-click on `.col-resizer` to auto-fit column width.
- [x] **Run selected SQL:** `Ctrl+Enter` / `Cmd+Enter` (and `Explain`) executes the selected SQL text if non-empty, otherwise the full buffer.
- [x] **Query cancellation:** Added a Cancel button on the loading overlay wired to DuckDB `conn.interrupt()`.
- [x] **Pagination upgrades:** Added First / Last buttons, jump-to-page input, and configurable page size (`50 / 100 / 500`).
- [x] **Configurable custom-SQL row cap (`dripview.maxQueryRows`):** Added VS Code setting (default `10000`, range `100`–`1000000`) for in-memory custom SQL buffering (table browsing and `COPY (...)` exports remain uncapped).

## Batch 5 — Charts & Full-Table Snapshot / Compare (Done)

- [x] **Charts fixes:**
  - Plot beyond the current 100-row page (up to `2,000` rows from `activeResult` or host query via `getChartData`).
  - Preserve chosen chart type and X/Y axis columns by column name across Table ↔ Chart toggles and re-queries.
  - Skip/handle `NULL` values properly (`parseChartNumber`, line gaps instead of dropping to `0`, empty-state message when no numeric values) and re-render on container resize (`ResizeObserver`).
- [x] **Full-table Snapshot & Compare:**
  - Store snapshots and compute diffs on the extension host across the full table/result (up to `dripview.maxQueryRows` untruncated rows) with pagination and an **Only changes** filter.
  - Strictly distinguish `NULL` vs `""`, and show `old → new` in changed cells.

## Batch 6 — Next Up / Grid Polish

- [x] **Content-fitting default column widths (prevent even pane stretching on 2–3 column tables):**
  - *Problem:* Narrow tables (e.g. `Artist` with `#`, `ArtistId`, `Name`, or `Value counts` / `GROUP BY` results) stretch columns evenly across the pane width, producing oversized `#` and ID columns.
  - *Root cause:* `calcColWidth()` (`src/webview/main.ts`) already computes compact `60px`–`400px` widths into `--col-w-<i>`, **but** `.data-grid { width: max-content; min-width: 100%; }` and `.data-grid th { min-width: 80px; }` (`src/webview/style.css`) force the browser table layout to distribute leftover pane width across all columns including `#` and short IDs.
  - *Fix:* Override `.data-grid th`'s `80px` min-width for `.row-num-header` / `.row-num` (tight `#` column, e.g. `36px`–`64px`), keep data columns locked to `--col-w-<i>`, and absorb remaining horizontal pane width in an inert trailing filler column (`th.col-spacer` / `td.col-spacer`, `width: auto`) explicitly ignored by cell selection, `Ctrl/Cmd+A`, TSV copy, keyboard nav, sorting, and column resizers (preserving full-width header borders and zebra hover bands). Also refine `calcColWidth()` to sample the full current page and leave clean space for the hover `▾` trigger without bloating numeric columns.

## Longer-Term Refactoring & Future Features

- [x] **Lazy / instant schema row counts & large-remote-DB safety:**
  - Use DuckDB `duckdb_tables().estimated_size` and lazy on-open counts (`getSchema({ lazyCounts: true })`) instead of serial `COUNT(*)` across every local view/SQLite table on open, and cache table row counts once known (`!hasMore` or `COUNT(*)`).
  - For remote MySQL/PostgreSQL (`dripdb://`) connections, skip automatic `COUNT(*)` on large tables (`LIMIT + 1` `hasMore` probing + `~est` row badges, no auto-select of `tables[0]` on open) and provide an on-demand **Exact count** button (`countTableRows`).
- [ ] **Modularize `src/webview/main.ts`:** Split into focused modules (`state.ts`, `grid.ts`, `selection.ts`, `charts.ts`, `sidebar.ts`) backed by an explicit `ViewSource` discriminated union (`table | query | profile`).
- [ ] **Single source of truth on host:** Consolidate active result SQL, sort state, and export SQL in `viewerSession.ts`.
- [ ] **Key-column / DuckDB `EXCEPT` Compare:** Optional key-column matching and DuckDB-backed diff for large datasets across files/tables.
- [ ] **Parquet-in-ZIP containers (e.g., `.mzpeak`) via DuckDB `zipfs`:** Evaluate exposing uncompressed Parquet-in-ZIP archives as multi-table tabs (`archive_contents(...)` + `read_parquet('zip://...')`), validating custom extensions and Windows path handling.
- [ ] **Deep-nested cell inspection (intentional grid boundary):** Keep deep `Struct`/`List`/`Map`/`VARIANT` columns flat in the main grid (top-level column deep-linking + BigInt-safe JSON) rather than building an inline nested tree-grid; optionally pretty-print JSON and highlight the matched `fieldPath`/`searchTerm` inside the double-click cell inspect modal.
