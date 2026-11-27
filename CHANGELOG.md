# Changelog

## 0.1.0 — 2026-11-27

Initial release of **DripView — DuckDB & Data Viewer** (`dripgrep.dripview`), forked from `caioricciuti/vs-duckdb-viewer` v2.0.0 (MIT).

### Added

- **TSV support** — `.tsv` files now appear in the Explorer context menu, file picker, and attach dialog via `read_csv_auto`.
- **Apache Arrow IPC / Feather support** — `.arrow`, `.arrows`, `.ipc`, and `.feather` files supported via DuckDB's `nanoarrow` community extension (loaded lazily on demand).
- **Cross-platform CI & VSIX release workflows** — `.github/workflows/ci.yml` and `.github/workflows/release.yml` build and verify platform-specific `.vsix` packages (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `win32-x64`) with `@duckdb/node-bindings-*` binaries bundled.
- **Deep-link API (`dripview.openAt`)** — Command and extension API accepting `{ table, row, column, filterSql, searchTerm }` with row/column highlighting in the grid for future DripGrep integration.
- **Host-agnostic `HostBridge`** — Abstracted webview messaging in `src/webview/bridge.ts` to enable future browser/GitLab Web IDE DuckDB-WASM hosts.
- **Smoke test script** — `npm run smoke-test` exercises Parquet, CSV, TSV, DuckDB, and Arrow loading against `DuckDBProvider`.

### Changed

- Rebranded extension ID to `dripgrep.dripview` and display name to **DripView — DuckDB & Data Viewer**.
- Deduplicated shared webview host & DuckDB session logic from `customEditorProvider.ts` and `webviewPanel.ts` into `src/viewerSession.ts`.
- Escaped SQL identifiers consistently with `quoteIdent()`.

---

*For earlier upstream history (`0.1.0`–`1.1.1`), see `caioricciuti/vs-duckdb-viewer`.*
