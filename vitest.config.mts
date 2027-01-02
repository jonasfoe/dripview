import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const runIntegration = process.env.DRIPVIEW_RUN_INTEGRATION === "1";

export default defineConfig({
  resolve: {
    alias: {
      vscode: resolve(__dirname, "scripts/tests/vscodeMock.ts"),
      "@duckdb/duckdb-wasm/browser-blocking": resolve(
        __dirname,
        "node_modules/@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs"
      ),
    },
  },
  test: {
    pool: "forks",
    environment: "node",
    testTimeout: 60_000,
    include: runIntegration
      ? ["scripts/tests/liveDb.integration.test.ts"]
      : ["scripts/tests/*.test.ts"],
    exclude: runIntegration
      ? ["node_modules/**"]
      : ["scripts/tests/liveDb.integration.test.ts", "node_modules/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      include: [
        "src/*.ts",
        "src/shared/**/*.ts",
        "src/sqlRunner/**/*.ts",
        "src/web/**/*.ts",
        "src/playground/**/*.ts",
        "src/webview/state.ts",
      ],
      exclude: ["src/extension.ts", "src/web/extension.ts"],
    },
  },
});
