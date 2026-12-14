---
name: dripview
description: Inspect, attach sources to, and run read-only SQL inside the currently open DripView viewer pane (explicit /dripview invocation only).
user-invocable: true
disable-model-invocation: true
---

# DripView Data & SQL Workflow

Use DripView's Extension Tools to inspect and query data open in the active DripView tab inside VS Code.

## Workflow Rules

1. **Inspect active context first:** Call `dripview_get_active_context` to inspect the active tab's `engineKind` (`"duckdb"` vs `"native"`), optional `dialect`, `canAttach`, loaded/attached tables with their exact SQL `tableRef` names, column names/types, and sample rows.
2. **Follow SQL dialect rules:**
   - When `engineKind === "duckdb"` (default for local files, DuckDB/SQLite DBs, and attached sources): write **DuckDB SQL** (`SUMMARIZE`, `QUALIFY`, `* EXCLUDE (...)`, DuckDB functions, and cross-source `JOIN`s across attached catalogs).
   - When `engineKind === "native"` (direct MySQL/PostgreSQL fallback via DripDB): write native `dialect` SQL (`mysql` or `postgres`), avoid DuckDB-only syntax (`SUMMARIZE`, `QUALIFY`, `* EXCLUDE`), and note that `canAttach` is `false`.
3. **Discover and attach external sources properly:** When joining or pulling data from another file or database (CSV, TSV, Parquet, Vortex, Arrow, `.xlsx` sheets, `.duckdb`, `.sqlite`, `.db`, or DripDB MySQL/PostgreSQL connections), call `dripview_discover_sources` and then attach it with `dripview_attach_source`. Do not bypass `dripview_attach_source` with inline `read_csv(...)`, `read_parquet(...)`, or `read_xlsx(...)` paths — attaching mounts the source in DripView's Schema sidebar and returns exact `tableRef` identifiers.
4. **Use exact `tableRef` identifiers:** Always use the exact `tableRef` string returned by `dripview_get_active_context` or `dripview_attach_source` (for example `"data"` or `"chinook"."albums"`). Note that `lastExecutedSql` and `activeResultPreview` may reflect a temporary deep-link filter (such as `read_csv_auto(...)` with `QUALIFY _row IN (...)`); unless the user explicitly asks to refine the currently displayed subset, query the full loaded `tableRef`. Double-quote mixed-case or spaced column names (or backtick in native `mysql` mode), and `CAST` join keys when CSV type inference differs from an attached DB column.
5. **Execute read-only SQL in the live grid:** Run a single read-only query (`SELECT`, `WITH`, `FROM`, `SUMMARIZE`, `DESCRIBE`, `SHOW`, `EXPLAIN`) via `dripview_run_query` so the SQL editor and grid update live. Writes, DDL, multi-statement batches, `ATTACH`, `COPY`, `CALL`, `*_query` pass-throughs, and `duckdb_secrets` are blocked.
6. **Fix errors and summarize concisely:** If `dripview_run_query` returns an error, correct the SQL and retry. In the final answer, include the executed SQL in a ```sql block and summarize the row count and key findings.

## Common Tasks

- **Explore / profile:** Run `SUMMARIZE` (in DuckDB mode) or aggregate `SELECT` queries via `dripview_run_query` to report row counts, null rates, distributions, and notable columns.
- **Join sources:** Call `dripview_discover_sources`, attach the target via `dripview_attach_source`, and execute a clean `JOIN` via `dripview_run_query`.
- **SQL query:** Translate the user's question into a single read-only query and execute it via `dripview_run_query`.
