# Contributing to DripView — DuckDB & Data Viewer

Thanks for your interest in contributing to **DripView** (`dripgrep.dripview`).

## AI-Assisted Contributions

This extension is built using an **AI-native workflow**. AI-assisted pull requests and issues are explicitly welcome.

The engineering bar is the same regardless of how a change was authored:

- **Keep changes focused:** One logical improvement or fix per PR.
- **Verify against real data:** Run the typecheck, build, and DuckDB smoke tests before opening a PR.
- **Own what you submit:** Be ready to explain what changed, why it works, and what was tested — drive-by unreviewed slop will be closed.

If you prefer software developed strictly without AI assistance, this probably isn't the project for you — no hard feelings.

## Local Development

**Prerequisites:** Node.js 20+ (tested on Node 22 LTS), npm

```bash
npm install
npm run typecheck
npm run build
npm run smoke-test
```

## Pull Request Checklist

1. Ensure `npm run typecheck`, `npm run build`, and `npm run smoke-test` all pass.
2. Preserve the MIT license and original `caioricciuti/vs-duckdb-viewer` copyright attribution.
3. Keep UI/host communication routed through `HostBridge` so host-agnostic rendering stays intact.
4. Add a brief user-facing bullet under `## [Unreleased]` in `CHANGELOG.md` for features or bug fixes (skip for CI/docs/test-only changes); PRs are typically squash-merged.
