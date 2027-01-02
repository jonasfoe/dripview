# Changelog

All notable changes to **DripView — DuckDB & Data Viewer** (`dripgrep.dripview`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Companion `.sql` file runner (desktop):** Run `.sql` selections, cursor statements (with brief range highlight), or whole files in a split-view DripView companion panel (`Ctrl+Enter`/`Cmd+Enter`, status bar target pill, optional `▶ Run` CodeLens, and schema-backed table/column/alias autocomplete with dialect-aware quoting) targeting open tabs, DripDB connections (`Native` or `DuckDB ATTACH`), local files, or a Workspace Scratchpad (`file_search_path`). Database/Scratchpad tabs convert in-place with a collapsible `Driven by <file>.sql` bar while file-bound viewers open a separate `SQL: <file>` panel; affordances stay quiet on standalone DripView installs via `dripview.sqlTools` and `dripview.sqlCodeLens` (`"auto"` activates when DripDB is installed or a target is bound).
- **Read/Write & Multi-statement `.sql` execution:** Added `Read-Only`/`Read/Write` (for DripDB `Native` and `DuckDB ATTACH` gated by DripDB's per-connection Write Access, plus ephemeral lock-releasing RW execution for local `.duckdb` files, with amber status bar + `RW` pill) and `Single`/`Multi-statement` toggles (verbatim driver execution via DripDB's isolated `executeUserSql` endpoint or DuckDB's `extractStatements`), cooperative cancellation, non-tabular execution summary cards for DML/DDL, and automatic Schema sidebar refresh on DDL while keeping `/dripview` AI tools strictly read-only.
- **Hidden DuckDB result store, conditional Result Tabs & unified Compare:** Materialize executed SQL query results once into an isolated hidden DuckDB temp table — unlocking local Charts, Filters, Sorting, Parquet/CSV/JSON exports, and full-dataset DuckDB diffs even for native MySQL/PostgreSQL queries without re-querying the database. Duplicate column names are disambiguated internally while wide numerics safely fall back to text, **Edit in SQL** stays hidden on native snapshots to prevent internal table leakage, and the Result Tab strip stays hidden until 2+ results exist or a result is pinned (unified with the existing **Snapshot** / **Compare** controls).

### Fixed
- **Duplicate column names in sparklines & Column Inspector:** Tracked inline header sparklines and Column Inspector requests by column index so self-joins and queries returning duplicate column names resolve every sparkline and display each column's own summary (with a `col N` indicator and disabled ambiguous sort/filter actions).

## [0.12.0] - 2027-01-01

### Added
- **Interactive Schema / ER Diagram viewer (`Diagram` tab):** Added a **Diagram** tab between **Table** and **Chart** powered by a lazy-loaded `elkjs` layout engine with orthogonal column-level foreign-key routing, junction dots with stacked multi-link tooltips, table-header hover link previews, wide-table column expansion, schema filtering, 1-hop neighborhood isolation, **Keys only**, **Views**, and **Inferred** toggles, **SQL table & column comments on hover**, DuckDB-attached Postgres/MySQL FK & comment introspection, sidebar focus sync, click-edge-to-`JOIN`, and **Save SVG** export (optional in iframe embeds via `?diagram=0|1`, defaulting off in `?embed=table`).

### Fixed
- **Dataset switching & DuckDB-Wasm catalog cleanup:** Cleared stale schema state on `sessionReset` so switching datasets from Chart/Diagram/Diff never fires a stale table query, and switched DuckDB-Wasm cleanup to `DETACH DATABASE IF EXISTS` so closed `.duckdb` catalogs detach cleanly.

## [0.11.3] - 2027-01-01

### Changed
- **Clarified AI privacy notice:** Updated the one-time DripView AI prompt to note that AI runs read-only SQL queries using your local DuckDB environment and configured database account permissions.

### Fixed
- **Engine-level single-statement protection for AI queries:** Executed AI-submitted DuckDB queries through prepared statements so multi-statement SQL smuggling is rejected directly by DuckDB.
- **Hardened remote dataset URI parsing and redaction:** Redacted embedded URL credentials and query/fragment tokens from labels, tooltips, table names, and error messages; parsed MotherDuck query parameters separately; rejected pathless remote URIs; and validated cloud bucket names and `..` traversal segments before browser URL resolution.
- **Chart date granularity & pagination clamping:** Validated chart date granularity options against an explicit allowlist before SQL interpolation, and clamped negative or non-finite page and page-size values in DuckDB table pagination.
- **Literal local paths with glob characters:** Escaped DuckDB glob metacharacters (`[`, `]`, `*`, `?`) for local file paths passed to DuckDB reader and metadata functions so filenames like `report[1].csv` always read the exact file.
- **Fail-closed TLS policy on reconnect & XLSX stored ZIP limits:** Prevented unrecognized TLS modes from silently falling back to native remote drivers during reconnect, and enforced entry size limits for stored ZIP entries in `.xlsx` metadata scanning even with spoofed headers.

## [0.11.2] - 2026-12-30

### Fixed
- **Remote attach & row-estimate stall resilience:** Bounded best-effort DripDB row-estimate enrichment (3 s) and DuckDB remote `ATTACH` setup (15 s with interrupt-on-timeout) so opening or attaching a database never stalls on a slow or unreachable pool, without adding forced timeouts to analytical queries, `SUMMARIZE`, column summaries, or sparklines.
- **Immediate preemption of discarded background scans:** Switching tables, sorting/filtering, or running a new SQL query now immediately invalidates and interrupts any active background sparkline, column summary, or chart query so foreground navigation is never blocked.

## [0.11.1] - 2026-12-29

### Security
- **MySQL filter literal escaping:** Escaped backslashes and NUL bytes when generating MySQL filter SQL string literals (preventing literal breakout and preserving literal `%`/`_`/`\` in `contains` filters).
- **Git revision validation:** Rejected Git refs starting with `-` or containing control characters before invoking `git show` in Git Diff.

### Changed
- **Schema sidebar active-table auto-expand:** Automatically expands the active table in multi-table schemas (collapsing the previously auto-expanded table on switch), while preserving manually expanded or collapsed tables and Expand/Collapse All choices.

### Fixed
- **Sparklines, charts, undo, and Playground reset stability:** Stopped wide-table sparkline scrolling from aborting initial batches or clearing shimmers prematurely, rejected stale chart responses after cache hits/histogram switches, skipped unrestorable native `Describe` snapshots without wedging the loading overlay, guarded rapid undo/redo against stack races, and reset webview UI state on `sessionReset`.
- **Provider reconnect & Scratchpad idle-detach stability:** Serialized `reconnect()` through the connection operation queue, avoided duplicate `git_base_2` attachments on refresh, and detached only local DuckDB/SQLite file attachments on idle so in-memory Scratchpad/XLSX tables stay intact.
- **Attached files, URLs, and presigned remote URIs:** Kept attached non-DB files and remote URLs visible in the Schema tree without duplicates or read-only errors, returned accurate `isInMemoryDataSource` state for attached remote databases, and preserved raw percent-encoded / presigned remote dataset URLs.
- **DuckDB-Wasm catalogs, `WebSessionController` parity, and Playground switches:** Activated primary `.duckdb` catalogs with `USE` (resetting to `memory` before detach), exposed attached `.duckdb` files under their display alias, preserved `originalRows` across web filtering/sort clearing, wired `applyToSql`, multi-page table snapshots, `duplicateKeys`, and `promptCompareTable` in `WebSessionController`, emitted `sessionReset` on dataset switches, and guarded Playground loads against stale async races.
- **Git Diff, remote providers, Hive/XLSX parsing, containers, and CSP nonce:** Enabled Git Diff on `.db` DuckDB files, forwarded `interrupt()`/`attachRemoteUrl()` and provider unwrapping through `AutoRemoteProvider`, escaped Hive glob paths and avoided sweeping non-Hive sibling directories, fixed double-unescaped `&amp;` entities and quoted sheet names in `.xlsx` XML/query prep, added `.tacozip`/`.zip` to attachable extensions, cleaned up failed Tier-3 SQLite snapshot temp directories, and switched CSP nonces to a CSPRNG.
- **DuckDB-Wasm Scratchpad cleanup, query overhead, and grouped chart names:** Dropped Scratchpad-created in-memory tables on tab close, skipped redundant `DESCRIBE` queries during pagination and double-execution on failing `SELECT` statements, and avoided column-name collisions in grouped category charts involving `_x`, `_ord`, `_sort_y`, or `$`.
- **Webview diff transitions, pagination, keyboard scroll, narrow panes, and SVG export:** Closed the Column Inspector when entering Diff view and cleaned up key-column popover click listeners, restored inspector/sparkline state when leaving Diff view, disabled **Last page** when total row counts are unknown, kept rows visible beneath sticky headers on `ArrowUp`, wrapped toolbar/pagination controls on narrow panes, and included series legends with resolved font families in exported chart SVGs.

## [0.11.0] - 2026-12-28

### Added
- **Optional Ask AI button (`dripview.showAskAiButton`):** Added a setting (default `true`) to show or hide the toolbar **Ask AI** button, plus a right-click **Hide Ask AI button** context menu on the button itself.
- **Grid copy & column selection UX:** Added `Ctrl+Shift+C` (`Cmd+Shift+C`) to copy the current grid selection with column headers as TSV, `Ctrl+Space` / `Shift+Space` and `Alt+Click` (`Shift+Alt+Click`) on column headers to select full columns/rows without sorting, a dedicated row-number right-click menu (`Copy row(s) with headers`, `Copy row(s)`, `Copy row(s) as`), and `Copy as ▸` / `Copy ▸` submenus (`JSON`, `CSV`, and column values/headers) on row, multi-cell, and column-header menus.
- **Embeddable Web Playground modes & `postMessage` v1 bridge:** Added `?embed=table|browser|full` and `?theme=light|dark` modes to the DuckDB-Wasm Web Playground with pre-paint styling, no auto-loaded sample or `localStorage`/`history.replaceState` side effects, and a `postMessage` v1 bridge (`dripview:openFile`, `dripview:openUrl`, `dripview:theme`, plus `dripview:ready`, `dripview:wasmReady`, `dripview:fileOpened`, and `dripview:error`).

### Changed
- **Schema sidebar UX:** Single-table schemas (across Desktop, Web, and the Playground) now open expanded in the Schema sidebar, sidebar columns display the same semantic colored type dots as the grid headers (respecting `semanticTypeColoring`), a compact **Expand / Collapse all tables** toggle button sits in the Schema header, and unopened `.xlsx` sheets now infer column names and approximate types instantly via XML scan (upgrading to exact DuckDB types on open).
- **DuckDB-driven charts & interactive SVG polish:** Reworked Chart view to aggregate, bin, and sample full filtered datasets directly in DuckDB across Desktop, Web, and the Playground (removing the 2,000-row client-side limit for Bar/Horizontal Bar/Line/Histogram and adding reservoir sampling for large Scatter plots), with `Color` series grouping (top 6 + `Other`), date interval bucketing, nice rounded axis ticks, interactive hover tooltips and line crosshairs, **Edit in SQL**, and **Save SVG**. The **Chart** button is now disabled with a tooltip on direct native database connections.

## [0.10.0] - 2026-12-20

### Added
- **Inline image preview:** Added grid image badges and inline preview rendering inside the cell inspector for binary `BLOB` images, Hugging Face vision `{bytes, path}` structs, `data:image/*;base64,...` URIs, raw base64 images, and embedded JSON image URIs (PNG, JPEG, GIF, WebP, BMP, ICO, AVIF, and SVG data URIs) with Fit/100% zoom, dimensions, file size, download, and collapsible raw value inspection.
- **Inline column-header sparklines:** Added compact inline mini-histograms, low-cardinality proportion bars, and null-completeness bars directly underneath grid column headers (`dripview.columnSparklines`) with a **Sparklines** scope badge and dropdown menu (`Sparklines · 53.9K ▾`, `Sparklines · 50K sample ▾`, `Sparklines · paused ▾`) to switch between **Off**, **Sampled (50K rows)**, and **Full table (exact)**. Uses exact `COUNT(DISTINCT)` on sampled and full-exact scans, auto-pauses on multi-page remote URLs/databases until opted in, and opens the Column Summary & Distribution Inspector on click.
- **Zero-file SQL Scratchpad (`DripView: New SQL Scratchpad`):** Added a standalone in-memory DuckDB workbench tab (on both Desktop and VS Code for the Web) with empty-state quick attach, automatic schema refresh on `CREATE`/`DROP`/`ALTER`/`ATTACH`/`DETACH`, and automatic first-table preview when attaching into an empty scratchpad.
- **Remote datasets (`hf://`, `s3://`, `gs://`, `https://`, `md:`):** Added **DripView: Open Remote Dataset / URL** and **Attach Remote Dataset / URL…** inside the schema sidebar `+` picker across Desktop, VS Code for the Web, and the DuckDB-Wasm web playground (plus `Open URL…`, `?url=` deep-links, and curated public datasets including Hugging Face vision Parquet presets **MNIST Digits** and **Bean Leaf Photos**) to browse and join remote Parquet/CSV/TSV/JSON/DuckDB files via HTTP range requests (`httpfs`) and MotherDuck (`md:`) with in-memory token prompts.
- **Zero-install DuckDB-Wasm web playground (GitHub Pages):** Added a standalone client-side playground (`npm run build:playground:prod`, deployed via `.github/workflows/pages.yml`) with drag-and-drop local file browsing (`Shift+Drop` to attach), dark/light theme toggle, browser export downloads, and 3 bundled sample datasets (`sales_analytics.parquet`, `warehouse.duckdb`, `api_traces.csv`) — 100% in-browser with zero uploads and zero VSIX impact.
- **GeoParquet (`.geoparquet`) support & WKT rendering:** Registered `*.geoparquet` files alongside `.parquet` (including Explorer/SCM menus, folder datasets, and containers) and rendered DuckDB 2.0 `GEOMETRY` / GeoParquet spatial columns as readable WKT strings instead of raw WKB hex blobs, with automatic `spatial` extension / `ignore_unknown_crs` fallback for unrecognized CRS codes.
- **VS Code for the Web / Open VSX (`--target web`) support:** Added a dedicated DuckDB-Wasm browser build for VS Code for the Web, GitLab Web IDE, and `vscode.dev` supporting Parquet/GeoParquet, CSV, TSV, JSON/JSONL, DuckDB, and Arrow/Feather files entirely in-browser (zero impact on desktop builds).

### Changed
- **Materialized `TEMP TABLE` diff caching:** DuckDB diff sessions now materialize `FULL OUTER JOIN` results into a hidden, connection-scoped `TEMP TABLE` so page navigation and **Only changes** toggles read directly from the cache without re-running the join (automatically re-materializing after idle-close reconnects).

## [0.9.0] - 2026-12-16

### Added
- **Git diff views & key-column / DuckDB compare:** Materializes `git:` and virtual-FS URIs in VS Code's side-by-side SCM diff (with a one-click **Unified Diff ⇄** button), adds **DripView: Diff with Git (HEAD)** and **DripView: Diff with Git Revision…** commands across Explorer, SCM, and editor title menus, and upgrades Diff mode with schema-change badges, auto-detected/multi-key row matching, multi-sheet/table switching that auto-opens the first changed table with clickable per-table diff count badges in the Schema sidebar, **Compare with…** on Schema tables, and full-dataset DuckDB `FULL OUTER JOIN` diffing.
- **Open Folder as Dataset (`DripView: Open Folder as Dataset`):** Right-click any folder in Explorer (or run **DripView: Open Folder as Dataset**) to browse Delta Lake (`_delta_log/`), Apache Iceberg (`metadata/`, including an interactive snapshot switcher), Lance datasets/catalogs, Hive-partitioned Parquet, sharded Parquet (`part-*.parquet`), and QPX / multi-file folders as unified DuckDB views.
- **TACO (`.tacozip`) & opt-in Parquet-in-`.zip` container viewing:** Generalized DripView's `zipfs` container adapter to open `.tacozip` containers (default editor + `COLLECTION.json`) and opt-in `.zip` archives via **Open with DripView** or DripGrep deep-links without hijacking standard `.zip` clicks.

## [0.8.0] - 2026-12-14

### Added
- **VS Code Agents window support & `/dripview` Agent Skill:** Declared Agents window compatibility and bundled a `/dripview` Agent Skill (`skills/dripview/SKILL.md`) paired with DripView's Extension Tools for native Copilot harness support.

### Changed
- **Replaced deprecated `@dripview` chat participant:** Removed the legacy `chatParticipants` contribution (unsupported by the VS Code Copilot harness) and updated the **Ask AI** button and `dripview.askAi` command to open Chat with `/dripview `.

### Fixed
- **DuckDB MySQL `skip-verify` against remote servers with self-signed certificates:** Fixed DuckDB `ATTACH` failing with `self-signed certificate in certificate chain` on remote MySQL 8+ servers using `caching_sha2_password` and internal/self-signed CAs by pre-verifying server TLS support (`CLIENT_SSL`) before attaching with `SSL_MODE 'preferred'`, preserving fail-closed rejection of non-TLS servers.

## [0.7.0] - 2026-12-09

### Added
- **Engine mode indicator & guided DuckDB switching on remote tabs:** Remote DripDB tabs now display a workspace-bar pill (`Native MySQL ⇄` / `Native PostgreSQL ⇄` / `DuckDB · MySQL ⇄`) showing the active engine mode and allowing one-click switching when allowed by the connection's TLS policy, and incompatible actions (Attach, Profile/`SUMMARIZE`, Export) prompt to switch to DuckDB (or explain why strict TLS/pinning requires native mode).

### Fixed
- **Native MySQL SQL quoting & filter forwarding:** Fixed mirrored editor SQL, table references, value counts, and `AutoRemoteProvider` table filtering on native MySQL connections to use backtick-quoted identifiers and MySQL `LIKE`/`CAST` syntax instead of DuckDB double-quoted SQL.
- **XLSX sheet names with leading or trailing spaces:** Preserved exact whitespace in `.xlsx` worksheet names so sheets with leading/trailing spaces open cleanly in `read_xlsx(...)` instead of failing with `Binder Error: Sheet "..." not found`.

## [0.6.1] - 2026-12-08

### Fixed
- **Out-of-range and `infinity` `DATE`/`TIMESTAMP` rendering:** `DATE` and `TIMESTAMP` values containing `infinity`, `-infinity`, or dates outside JavaScript's `Date` range (including CSV columns containing only `inf`/`infinity` values that DuckDB infers as `DATE`) now render cleanly instead of failing with a JS `Date` range error.

## [0.6.0] - 2026-12-07

### Changed
- **Native VS Code preview tabs on deep-links (`dripview.openAt`):** Opening local files from DripGrep or external deep-links now opens them in a native VS Code preview Custom Editor tab (reusable on subsequent clicks, pinned on double-click or edit) while preserving direct reuse of already-open tabs.
- **Lazy SQL editor & leaner grid layout:** CodeMirror 6 now loads on demand when focusing or editing the SQL bar (cutting initial webview JS payload by ~76%), and grid column width measurement caches font state and samples fewer rows on initial render.
- **Faster tab startup & non-blocking row counts:** Initial table/deep-link data now prefetches in parallel with webview startup, extension capabilities are cached once per session, and uncached full-file row counts for large non-Parquet files compute asynchronously in the background after the first page renders.
- **Shared DuckDB instance across tabs:** Local files, containers, and databases now reuse a single shared DuckDB engine and extension cache via connection-scoped temporary workspaces instead of spawning a dedicated engine and thread pool per open tab, preserving DuckDB's native auto-tuning while reducing per-file open overhead and CPU contention.
- **Marketplace listing refresh:** Refreshed the DripView hero screenshot at 1600×900 and tightened the README features list for readability.

## [0.5.0] - 2026-12-06

### Added
- **Interactive view filter chips & inline filter popover:** Right-click any column header (**Filter by value…**, **Exclude NULLs**, **Only NULLs**) or grid cell (**Filter: `col = value`**, **Exclude: `col != value`**) to apply full-dataset filters as removable chips above the grid without nesting `_q` subqueries or overwriting custom SQL. Click any chip to edit its operator/value, click **Clear** to remove all filters, or click **Edit in SQL** when customizing queries to bake active filters into the SQL editor.
- **SQL editor reset button & view/editor Undo/Redo:** Added a subtle top-right reset button (`↺`) inside the SQL editor to return to the unfiltered default `SELECT *` table view, reliable `Ctrl/Cmd+Z` and `Ctrl/Cmd+Shift+Z` / `Ctrl/Cmd+Y` undo/redo across both SQL edits and view transitions (filtering, sorting, switching tables, resetting), and **Undo** / **Redo** actions in right-click context menus.
- **Column summary & distribution inspector drawer:** Added a collapsible, resizable right-side drawer (opened via the column-header hover icon or right-click **Inspect column**) showing completeness, distinct count, type-aware summary stats (quartiles, mean, std dev, zeros/negatives, min/avg/max string lengths), interactive numeric/time SVG histograms, and top-10 values where clicking bars, NULL/empty badges, or values applies structured filter chips directly.

### Changed
- **Cleaner live SQL mirroring:** Auto-mirrored table queries in the SQL editor now omit the artificial `LIMIT` clause so the displayed SQL reflects full-dataset sorting, filtering, and pagination cleanly.

## [0.4.1] - 2026-12-05

### Fixed
- **Remote database TLS & certificate-pinning enforcement:** DuckDB remote `ATTACH` now explicitly forwards DripDB's TLS policy (`SSLMODE 'verify-full'` + `SSLROOTCERT 'system'` for PostgreSQL `require`, `SSLMODE 'require'` / `SSL_MODE 'required'` for `skip-verify`, and `disable`/`disabled` only when opted out), routes certificate-pinned (`pin-cert`) and strict MySQL (`require`) connections cleanly to DripDB's verified/pinned native driver in `auto` mode, and fails closed in `duckdb` mode or secondary `ATTACH` without silently downgrading TLS.

## [0.4.0] - 2026-12-04

### Added
- **One-click `.mzpeak` container viewing:** `.mzpeak` Parquet-in-ZIP containers now open directly in DripView (and via DripGrep deep-links) via DuckDB `zipfs`, exposing internal Parquet/tabular entries and `mzpeak_index.json` as lazy multi-table views with instant Parquet footer-based exact row counts on first open for browsing and cross-table SQL joins.
- **Vortex (`.vortex`) columnar file support:** `.vortex` files now open directly in DripView (and can be attached for cross-source SQL joins) via DuckDB's official `vortex` extension (`read_vortex`), with prebuilt binaries available on Linux (`x64`/`arm64`), Apple Silicon macOS, and Windows `x64`.

### Changed
- **Schema column click focuses grid column:** Clicking a column in the Schema sidebar now highlights and horizontally centers that column in the data grid (switching tables if needed); **Insert in editor** remains available from the column right-click menu.
- **Responsive Schema sidebar on narrow panes:** Automatically collapses the Schema sidebar when opened or resized into narrow editor panes (such as side-by-side diffs) and re-expands when widened unless manually toggled.

### Fixed
- **Prevent column header truncation on hover:** Reserved fixed space for the header sort indicator instead of injecting it inside the column name, stopping exact-fit headers from truncating with `...` on mouseover.

## [0.3.0] - 2026-12-02

### Added
- **Instant `.xlsx` sheet row counts:** Multi-sheet Excel workbooks now populate estimated sheet row counts immediately on open via `<dimension>` headers or a fast XML `<row>` scan without background `read_xlsx` parsing.
- **Virtualized grid rows & larger page sizes (`100 / 500 / 1,000 / 5,000`, default `500`):** Fixed-height virtual scrolling keeps DOM nodes bounded on wide/large pages while preserving `Ctrl+A`, range selection stats, `Ctrl+C` copy, and keyboard navigation.
- **Zstandard (`.zst`) single-file streams & transparent archive deep-link refusal:** Registered `.csv.zst`, `.tsv.zst`, `.jsonl.zst`, `.ndjson.zst`, and `.json.zst` via native DuckDB decompression, and updated `dripview.openAt` to transparently refuse unsupported archive-member deep-links with a clear message.
- **Semantic type tinting, data bars, category pills & column hover highlight:** Grid cells and column type headers now tint subtly by theme-safe type family (numbers, booleans, dates, nested types, plus `NULL` pills), hovering highlights the active column header, and column right-click menus add per-column **Show data bars** (including diverging negative/positive bars) and **Color by value (pills)** toggles.
- **New grid settings (`dripview.*`):** Exposed live-updating settings for `dripview.semanticTypeColoring` (turn semantic cell/dot tinting and `NULL` pills on/off), `dripview.columnHoverHighlight`, `dripview.defaultPageSize` (`100` / `500` / `1000` / `5000`, default `500`), and `dripview.maxAutoColumnWidth` (`120`–`1200` px).

### Changed
- **Tighter content-fitting column widths:** Grid column sizing now measures actual font glyph widths via Canvas (with tighter fallback heuristics) and slims down row-number column widths so columns hug their headers and cell values cleanly.

### Fixed
- **Clean recovery after an initial tab open failure:** Re-opening a file via deep-link (`dripview.openAt`) now re-initializes the session instead of reusing a failed panel state, and string URIs are resolved to absolute paths defensively.
- **Rapid sheet/table switching race:** Quickly clicking between `.xlsx` sheets or tables while another load is in flight no longer lets earlier loads or background `schemaLoaded` refreshes overwrite the active sheet or highlight.
- **Scoped grid `Ctrl+A` / `Cmd+A` selection:** Selecting all on the data grid now selects only grid cells without highlighting surrounding UI text outside the grid.

## [0.2.0] - 2026-12-01

### Added
- **Deep-link cell inspect highlighting:** Double-clicking (or inspecting) a matched cell now pretty-prints nested JSON with `fieldPath` (`.name` / `[]`) and search/`--where` match highlighting, displays a match badge in the modal header, and scrolls the primary hit into view while keeping copied text clean.

### Changed
- **Content-fitting column widths & grid polish:** Switched to content-fitting default column widths (keeping `#` row numbers and ID columns compact on narrow tables), opaque sticky headers/row numbers, unobstructed deep-link horizontal scroll, right-click-only column header actions, and instant context-menu dismissal on blur, scroll, and outside clicks.

## [0.1.0] - 2026-12-01

Initial release of **DripView — DuckDB & Data Viewer** (`dripgrep.dripview`), forked from `caioricciuti/vs-duckdb-viewer` (MIT).

### Added
- **Multi-format data browsing:** `.duckdb`, `.ddb`, `.tsv`, Apache Arrow IPC / Feather (`.arrow`, `.arrows`, `.ipc`, `.feather` via `nanoarrow`), SQLite (`.sqlite`, `.sqlite3`, magic-byte-sniffed `.db` with `?mode=ro&immutable=1` lock fallback), multi-sheet Excel (`.xlsx`), and gzipped `.csv.gz`, `.tsv.gz`, `.jsonl.gz`, `.ndjson.gz`, `.json.gz` files, with multi-schema sidebar grouping.
- **Live MySQL & PostgreSQL connections (`dripdb://` via DripDB):** Browse and join live MySQL and PostgreSQL databases via DuckDB `ATTACH ... READ_ONLY` or native `mysql2` / `pg` fallbacks (`dripview.remoteEngine`), with push-only DripDB credential handoff, multi-database/file/multi-sheet `.xlsx` attach (with automatic catalog alias disambiguation), and lazy/estimated row counts + on-demand exact count for large databases.
- **Native VS Code AI Chat (`@dripview` & Language Model Tools):** `@dripview` chat participant (`/join`, `/sql`, `/explore`), toolbar **Ask AI** button, read-only SQL guard, workspace source discovery/attach tools, and a one-time first-use privacy notice.
- **Spreadsheet grid, SQL & analysis tools:** Universal column sorting (tables and custom SQL results, with full-query SQL upgrade), column header right-click actions (`GROUP BY` value counts, NULL/value filters, copy column values), rectangular cell selection with untruncated TSV copy-paste and live status-bar `Sum`/`Avg`/`Min`/`Max`, double-click cell inspection, multi-page Charts (`Bar`, `Line`, `Scatter`), full-table Snapshot & Compare diff view, resizable SQL/sidebar layout with schema filter, run-selected-SQL, query **Cancel** (`conn.interrupt()`), and dynamic pagination (`50`/`100`/`500` & `dripview.maxQueryRows`).
- **DripGrep deep-link & trace-back integration:** `dripview.openAt` (`dataViewerDeepLink` v1) with Custom Editor tab reuse and cell highlighting, plus cell **Trace value** (`dripgrep.searchWhere`) and column **Search column in DripGrep** (`dripgrep.searchSchema`) actions.
- **Reliability, remote & cross-platform packaging:** 10,000-row streaming safety cap with host-side pagination, oversized cell truncation with on-demand full-value loading, BigInt-safe nested JSON rendering (`Struct`/`List`/`Map`/`VARIANT`), idle-close read-only `.duckdb`/`.sqlite` handles, `"extensionKind": ["workspace"]` for Remote SSH/WSL/Dev Containers, and per-platform VSIX builds (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `win32-x64`) with `THIRD_PARTY_NOTICES.md`.

### Changed
- Rebranded extension ID to `dripgrep.dripview`, replaced the Visual Query Builder with `@dripview` AI Chat and column header quick actions, and kept the data grid visible below dismissible error banners.

---

*For earlier upstream history, see `caioricciuti/vs-duckdb-viewer`.*
