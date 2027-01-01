const fs = require("fs");
const path = require("path");
const esbuild = require("esbuild");

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");
const isWeb =
  process.argv.includes("--web") || process.env.DRIPVIEW_WEB_BUILD === "1";

/** @type {import('esbuild').BuildOptions} */
const extensionBuild = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode", "@duckdb/node-bindings"],
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const webExtensionBuild = {
  entryPoints: ["src/web/extension.ts"],
  bundle: true,
  outfile: "dist/web/extension.js",
  platform: "browser",
  format: "cjs",
  target: "es2022",
  external: ["vscode"],
  alias: {
    "@duckdb/duckdb-wasm/browser-blocking": path.join(
      __dirname,
      "node_modules",
      "@duckdb",
      "duckdb-wasm",
      "dist",
      "duckdb-browser-blocking.mjs"
    ),
  },
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const webviewBuild = {
  entryPoints: ["src/webview/main.ts"],
  bundle: true,
  outfile: "dist/webview.js",
  platform: "browser",
  format: "iife",
  target: "es2022",
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const editorBuild = {
  entryPoints: ["src/webview/editorCodemirror.ts"],
  bundle: true,
  outfile: "dist/editor.js",
  platform: "browser",
  format: "iife",
  target: "es2022",
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const diagramBuild = {
  entryPoints: ["src/webview/diagramElk.ts"],
  bundle: true,
  outfile: "dist/diagram.js",
  platform: "browser",
  format: "iife",
  target: "es2022",
  sourcemap: !production,
  minify: production,
};

function copyWebWasmAssets() {
  const srcDir = path.join(__dirname, "node_modules", "@duckdb", "duckdb-wasm", "dist");
  const dstDir = path.join(__dirname, "dist", "web", "wasm");
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(dstDir, { recursive: true });
  const src = path.join(srcDir, "duckdb-eh.wasm");
  const dst = path.join(dstDir, "duckdb-eh.wasm");
  if (!fs.existsSync(src)) {
    throw new Error(`Missing DuckDB-Wasm asset: ${src}`);
  }
  fs.copyFileSync(src, dst);
}

async function main() {
  if (isWeb) {
    if (!watch) {
      fs.rmSync(path.join(__dirname, "dist", "extension.js"), { force: true });
      fs.rmSync(path.join(__dirname, "dist", "extension.js.map"), { force: true });
      fs.rmSync(path.join(__dirname, "dist", "web", "runtime.js"), { force: true });
      fs.rmSync(path.join(__dirname, "dist", "web", "runtime.js.map"), { force: true });
    }
    copyWebWasmAssets();
    if (watch) {
      const [extCtx, webCtx, editorCtx, diagramCtx] = await Promise.all([
        esbuild.context(webExtensionBuild),
        esbuild.context(webviewBuild),
        esbuild.context(editorBuild),
        esbuild.context(diagramBuild),
      ]);
      await Promise.all([
        extCtx.watch(),
        webCtx.watch(),
        editorCtx.watch(),
        diagramCtx.watch(),
      ]);
      console.log("Watching web build for changes...");
    } else {
      await Promise.all([
        esbuild.build(webExtensionBuild),
        esbuild.build(webviewBuild),
        esbuild.build(editorBuild),
        esbuild.build(diagramBuild),
      ]);
      console.log("Web build complete.");
    }
    return;
  }

  if (!watch) {
    fs.rmSync(path.join(__dirname, "dist", "web"), {
      recursive: true,
      force: true,
    });
  }
  if (watch) {
    const [extCtx, webCtx, editorCtx, diagramCtx] = await Promise.all([
      esbuild.context(extensionBuild),
      esbuild.context(webviewBuild),
      esbuild.context(editorBuild),
      esbuild.context(diagramBuild),
    ]);
    await Promise.all([
      extCtx.watch(),
      webCtx.watch(),
      editorCtx.watch(),
      diagramCtx.watch(),
    ]);
    console.log("Watching for changes...");
  } else {
    await Promise.all([
      esbuild.build(extensionBuild),
      esbuild.build(webviewBuild),
      esbuild.build(editorBuild),
      esbuild.build(diagramBuild),
    ]);
    console.log("Build complete.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
