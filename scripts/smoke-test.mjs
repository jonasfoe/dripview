import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const testsDir = join(dirname(fileURLToPath(import.meta.url)), "tests");
const suites = [
  "unit.test.mjs",
  "formats.test.mjs",
  "ai.test.mjs",
  "session.test.mjs",
  "tls.test.mjs",
].map((file) => join(testsDir, file));

try {
  execFileSync(process.execPath, ["--test", ...suites], { stdio: "inherit" });
} catch (err) {
  const status =
    err && typeof err === "object" && "status" in err && typeof err.status === "number"
      ? err.status
      : 1;
  process.exit(status);
}
