import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = join(repoRoot, "package.json");
const originalRaw = readFileSync(pkgPath);

let exitCode = 1;
try {
  const pkg = JSON.parse(originalRaw.toString("utf8"));
  delete pkg.main;
  pkg.browser = "./dist/web/extension.js";
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

  const res = spawnSync(
    "npx",
    ["--yes", "@vscode/vsce", "package", "--target", "web", "--no-dependencies"],
    {
      cwd: repoRoot,
      stdio: "inherit",
      shell: process.platform === "win32",
      env: {
        ...process.env,
        DRIPVIEW_WEB_BUILD: "1",
      },
    }
  );

  if (res.error) {
    console.error(res.error);
    exitCode = 1;
  } else {
    exitCode = res.status ?? 1;
  }
} finally {
  writeFileSync(pkgPath, originalRaw);
}

process.exit(exitCode);
