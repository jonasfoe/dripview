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
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const webRuntimeBuild = {
  entryPoints: ["src/web/runtime.ts"],
  bundle: true,
  outfile: "dist/web/runtime.js",
  platform: "browser",
  format: "iife",
  target: "es2022",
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

function copyWebWasmAssets() {
  const srcDir = path.join(__dirname, "node_modules", "@duckdb", "duckdb-wasm", "dist");
  const dstDir = path.join(__dirname, "dist", "web", "wasm");
  fs.mkdirSync(dstDir, { recursive: true });
  for (const file of ["duckdb-eh.wasm", "duckdb-browser-eh.worker.js"]) {
    const src = path.join(srcDir, file);
    const dst = path.join(dstDir, file);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing DuckDB-Wasm asset: ${src}`);
    }
    if (file.endsWith(".js")) {
      const code = fs
        .readFileSync(src, "utf8")
        .replace(/\r?\n?\/\/# sourceMappingURL=[^\r\n]+\s*$/, "");
      fs.writeFileSync(dst, code, "utf8");
    } else {
      fs.copyFileSync(src, dst);
    }
  }
}

async function main() {
  if (isWeb) {
    if (!watch) {
      fs.rmSync(path.join(__dirname, "dist", "extension.js"), { force: true });
      fs.rmSync(path.join(__dirname, "dist", "extension.js.map"), { force: true });
      copyWebWasmAssets();
    } else {
      copyWebWasmAssets();
    }
    if (watch) {
      const [extCtx, rtCtx, webCtx, editorCtx] = await Promise.all([
        esbuild.context(webExtensionBuild),
        esbuild.context(webRuntimeBuild),
        esbuild.context(webviewBuild),
        esbuild.context(editorBuild),
      ]);
      await Promise.all([
        extCtx.watch(),
        rtCtx.watch(),
        webCtx.watch(),
        editorCtx.watch(),
      ]);
      console.log("Watching web build for changes...");
    } else {
      await Promise.all([
        esbuild.build(webExtensionBuild),
        esbuild.build(webRuntimeBuild),
        esbuild.build(webviewBuild),
        esbuild.build(editorBuild),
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
    const [extCtx, webCtx, editorCtx] = await Promise.all([
      esbuild.context(extensionBuild),
      esbuild.context(webviewBuild),
      esbuild.context(editorBuild),
    ]);
    await Promise.all([extCtx.watch(), webCtx.watch(), editorCtx.watch()]);
    console.log("Watching for changes...");
  } else {
    await Promise.all([
      esbuild.build(extensionBuild),
      esbuild.build(webviewBuild),
      esbuild.build(editorBuild),
    ]);
    console.log("Build complete.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
