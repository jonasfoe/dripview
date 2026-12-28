import { execFile, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { GitRevisionContext } from "./shared/types";

export interface ParsedGitUri {
  filePath: string;
  ref: string;
  gitShowRef: string;
  displayRef: string;
}

export interface MaterializedTempFile {
  filePath: string;
  tmpDir: string;
  label: string;
  tooltip: string;
  gitContext: GitRevisionContext;
  cleanup: () => void;
}

export interface MaterializedVirtualSource {
  filePath: string;
  tmpDir: string;
  label: string;
  tooltip: string;
  gitContext?: GitRevisionContext;
  onReconnect: () => Promise<void>;
  cleanup: () => void;
}

export interface GitRevisionOption {
  ref: string;
  displayRef: string;
  label: string;
  description?: string;
  detail?: string;
}

interface VscodeGitExtensionApi {
  git?: { path?: string };
  getRepository?(uri: vscode.Uri): {
    rootUri: vscode.Uri;
    buffer?(ref: string, path: string): Promise<Buffer>;
  } | null;
}

function getVscodeGitApi(): VscodeGitExtensionApi | undefined {
  try {
    const ext = vscode.extensions?.getExtension?.("vscode.git");
    if (!ext || !ext.isActive) return undefined;
    const exportsObj = ext.exports as
      | { getAPI?: (version: number) => VscodeGitExtensionApi }
      | undefined;
    return exportsObj?.getAPI?.(1);
  } catch {
    return undefined;
  }
}

export function resolveGitBinary(): string {
  const api = getVscodeGitApi();
  const gitPath = api?.git?.path;
  if (typeof gitPath === "string" && gitPath.trim().length > 0) {
    return gitPath.trim();
  }
  return "git";
}

export function formatGitDisplayRef(ref: string): string {
  if (ref === "" || ref === "~") {
    return "index";
  }
  if (/^[0-9a-f]{40}$/i.test(ref)) {
    return ref.slice(0, 7);
  }
  return ref;
}

export function parseGitUri(uri: {
  scheme: string;
  fsPath?: string;
  path?: string;
  query?: string;
}): ParsedGitUri | null {
  if (uri.scheme.toLowerCase() !== "git") {
    return null;
  }
  let queryPath: string | undefined;
  let ref = "HEAD";
  if (uri.query) {
    try {
      const parsed = JSON.parse(uri.query) as {
        path?: unknown;
        ref?: unknown;
      };
      if (typeof parsed.path === "string" && parsed.path.length > 0) {
        queryPath = parsed.path;
      }
      if (typeof parsed.ref === "string") {
        ref = parsed.ref;
      }
    } catch {
      try {
        const decoded = decodeURIComponent(uri.query);
        const parsed = JSON.parse(decoded) as {
          path?: unknown;
          ref?: unknown;
        };
        if (typeof parsed.path === "string" && parsed.path.length > 0) {
          queryPath = parsed.path;
        }
        if (typeof parsed.ref === "string") {
          ref = parsed.ref;
        }
      } catch {
        /* ignore malformed query and fall back to uri path + HEAD */
      }
    }
  }
  const filePath = queryPath ?? uri.fsPath ?? uri.path ?? "";
  if (!filePath) {
    return null;
  }
  const gitShowRef = ref === "" || ref === "~" ? "" : ref;
  return {
    filePath,
    ref,
    gitShowRef,
    displayRef: formatGitDisplayRef(ref),
  };
}

export function sanitizeTempFileName(rawName: string): string {
  const base = path.basename(rawName.replace(/\0/g, ""));
  const cleaned = base.replace(/[\\/]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "data";
  }
  return cleaned;
}

export function formatVirtualDisplayLabel(uri: {
  scheme: string;
  fsPath?: string;
  path?: string;
  query?: string;
  toString?: () => string;
}): string {
  const parsedGit = parseGitUri(uri);
  if (parsedGit) {
    return `${path.basename(parsedGit.filePath)} (${parsedGit.displayRef})`;
  }
  const rawPath = uri.path || uri.fsPath || "";
  const base = rawPath ? path.basename(rawPath) : uri.toString?.() ?? "data";
  const scheme = uri.scheme.toLowerCase();
  if (!scheme || scheme === "file") {
    return base;
  }
  return `${base} (${scheme})`;
}

function normalizeNativeRealpath(p: string): string {
  return p.replace(/^\\\\\?\\([A-Za-z]:\\)/, "$1");
}

function tryRealpathNative(p: string): string {
  const raw =
    typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(p)
      : fs.realpathSync(p);
  return normalizeNativeRealpath(raw);
}

function realpathOrResolve(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return tryRealpathNative(resolved);
  } catch {
    const tail: string[] = [];
    let cur = resolved;
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(tryRealpathNative(cur), ...tail);
      } catch {
        /* keep walking up to nearest existing ancestor */
      }
    }
  }
}

export function computeGitRelativePath(
  repoRoot: string,
  filePath: string
): string {
  const realRoot = realpathOrResolve(repoRoot);
  const realDir = realpathOrResolve(path.dirname(filePath));
  const realFile = path.join(realDir, path.basename(filePath));
  const rel = path.relative(realRoot, realFile);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new Error(
      `File '${path.basename(filePath)}' is outside Git repository '${realRoot}'.`
    );
  }
  return rel.split(path.sep).join("/");
}

function execGit(
  args: string[],
  cwd: string,
  gitBin = resolveGitBinary()
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      gitBin,
      args,
      { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const wrapped = new Error(
            (stderr || err.message || "git command failed").trim()
          ) as Error & { code?: string };
          wrapped.code = (err as NodeJS.ErrnoException).code;
          reject(wrapped);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

export async function getGitRepoRoot(
  filePath: string,
  gitBin = resolveGitBinary()
): Promise<string> {
  const startDir = fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()
    ? filePath
    : path.dirname(filePath);
  const cwd = realpathOrResolve(startDir);
  try {
    const { stdout } = await execGit(
      ["rev-parse", "--show-toplevel"],
      cwd,
      gitBin
    );
    const root = stdout.trim();
    if (!root) {
      throw new Error("Git returned an empty repository root.");
    }
    return realpathOrResolve(root);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw err;
    }
    throw new Error(
      `Cannot resolve Git repository for '${path.basename(filePath)}': ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

function removeDirQuietly(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
}

function mapMissingRevisionError(
  stderr: string,
  fileName: string,
  displayRef: string
): Error {
  if (/exists on disk, but not in|does not exist in|path .* does not exist/i.test(stderr)) {
    return new Error(
      `${fileName} does not exist in Git revision ${displayRef} (new or untracked file).`
    );
  }
  return new Error(
    stderr.trim() || `Failed to read ${fileName} from Git revision ${displayRef}.`
  );
}

function validateGitRef(ref: string): void {
  if (ref.startsWith("-") || /[\0\r\n]/.test(ref)) {
    throw new Error(`Invalid Git revision "${ref}".`);
  }
}

function streamGitShowToFile(
  gitBin: string,
  repoRoot: string,
  gitSpec: string,
  destPath: string,
  fileName: string,
  displayRef: string
): Promise<void> {
  if (gitSpec.startsWith("-") || /[\0\r\n]/.test(gitSpec)) {
    return Promise.reject(new Error(`Invalid Git revision "${displayRef}".`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(gitBin, ["show", gitSpec], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outStream = fs.createWriteStream(destPath);
    let stderr = "";
    let settled = false;
    let procClosed = false;
    let procCode: number | null = null;
    let streamFinished = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        outStream.destroy();
      } catch {
        /* ignore */
      }
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(err);
    };

    const maybeDone = () => {
      if (settled || !procClosed || !streamFinished) return;
      settled = true;
      if (procCode === 0) {
        resolve();
      } else {
        reject(mapMissingRevisionError(stderr, fileName, displayRef));
      }
    };

    child.stderr.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 16_384) {
        stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      fail(err);
    });

    outStream.on("error", (err: Error) => {
      fail(err);
    });

    child.stdout.pipe(outStream);

    outStream.on("finish", () => {
      streamFinished = true;
      maybeDone();
    });

    child.on("close", (code) => {
      procClosed = true;
      procCode = code;
      maybeDone();
    });
  });
}

async function tryVscodeGitBuffer(
  filePath: string,
  ref: string
): Promise<Buffer | null> {
  const api = getVscodeGitApi();
  if (!api?.getRepository || !vscode?.Uri?.file) return null;
  const repo = api.getRepository(vscode.Uri.file(filePath));
  if (!repo?.buffer) return null;
  return repo.buffer(ref, filePath);
}

export async function materializeGitFile(
  filePath: string,
  ref: string,
  opts?: { destDir?: string; destFileName?: string }
): Promise<MaterializedTempFile> {
  const gitBin = resolveGitBinary();
  const displayRef = formatGitDisplayRef(ref);
  const gitShowRef = ref === "" || ref === "~" ? "" : ref;
  if (gitShowRef !== "") {
    validateGitRef(gitShowRef);
  }
  const fileName = path.basename(filePath);
  const ownsTmpDir = !opts?.destDir;
  const tmpDir =
    opts?.destDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "dripview-git-"));
  if (!ownsTmpDir) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }
  const destPath = path.join(
    tmpDir,
    sanitizeTempFileName(opts?.destFileName ?? fileName)
  );

  try {
    let wroteViaFallback = false;
    try {
      const repoRoot = await getGitRepoRoot(filePath, gitBin);
      const relPosix = computeGitRelativePath(repoRoot, filePath);
      const gitSpec = `${gitShowRef}:${relPosix}`;
      await streamGitShowToFile(
        gitBin,
        repoRoot,
        gitSpec,
        destPath,
        fileName,
        displayRef
      );
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        const buf = await tryVscodeGitBuffer(filePath, gitShowRef);
        if (buf) {
          fs.writeFileSync(destPath, buf);
          wroteViaFallback = true;
        }
      }
      if (!wroteViaFallback) {
        throw err;
      }
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      removeDirQuietly(tmpDir);
    };

    return {
      filePath: destPath,
      tmpDir,
      label: `${fileName} (${displayRef})`,
      tooltip: `${filePath} @ Git ${displayRef}`,
      gitContext: {
        workingFilePath: filePath,
        ref,
        displayRef,
      },
      cleanup,
    };
  } catch (err) {
    if (ownsTmpDir) {
      removeDirQuietly(tmpDir);
    }
    throw err;
  }
}

export async function materializeVirtualUri(
  uri: vscode.Uri
): Promise<MaterializedVirtualSource> {
  const parsedGit = parseGitUri(uri);
  if (parsedGit) {
    const initial = await materializeGitFile(parsedGit.filePath, parsedGit.ref);
    const destFileName = path.basename(initial.filePath);
    return {
      filePath: initial.filePath,
      tmpDir: initial.tmpDir,
      label: initial.label,
      tooltip: initial.tooltip,
      gitContext: initial.gitContext,
      cleanup: initial.cleanup,
      onReconnect: async () => {
        await materializeGitFile(parsedGit.filePath, parsedGit.ref, {
          destDir: initial.tmpDir,
          destFileName,
        });
      },
    };
  }

  const rawPath = uri.path || uri.fsPath || "data";
  const fileName = sanitizeTempFileName(path.basename(rawPath) || "data");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripview-vfs-"));
  const destPath = path.join(tmpDir, fileName);

  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    fs.writeFileSync(destPath, bytes);
  } catch (err) {
    removeDirQuietly(tmpDir);
    throw new Error(
      `Failed to read '${uri.scheme}://' URI (${uri.toString()}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    removeDirQuietly(tmpDir);
  };

  return {
    filePath: destPath,
    tmpDir,
    label: formatVirtualDisplayLabel(uri),
    tooltip: uri.toString(),
    cleanup,
    onReconnect: async () => {
      const bytes = await vscode.workspace.fs.readFile(uri);
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(destPath, bytes);
    },
  };
}

export async function listGitRevisions(
  filePath: string,
  limit = 30
): Promise<GitRevisionOption[]> {
  const gitBin = resolveGitBinary();
  const repoRoot = await getGitRepoRoot(filePath, gitBin);
  const relPosix = computeGitRelativePath(repoRoot, filePath);
  const options: GitRevisionOption[] = [];

  try {
    await execGit(["cat-file", "-e", `HEAD:${relPosix}`], repoRoot, gitBin);
    options.push({
      ref: "HEAD",
      displayRef: "HEAD",
      label: "$(git-commit) HEAD",
      description: "Latest committed revision",
    });
  } catch {
    /* file not in HEAD (e.g. newly staged) */
  }

  try {
    const { stdout: staged } = await execGit(
      ["diff", "--cached", "--name-only", "--", relPosix],
      repoRoot,
      gitBin
    );
    if (staged.trim().length > 0) {
      options.push({
        ref: "~",
        displayRef: "index",
        label: "$(diff-added) Index (Staged)",
        description: "Currently staged version",
      });
    }
  } catch {
    /* ignore index check failures */
  }

  try {
    const { stdout } = await execGit(
      [
        "log",
        `-n`,
        String(Math.max(1, limit)),
        "--format=%H%x1f%h%x1f%ad%x1f%an%x1f%s",
        "--date=short",
        "--",
        relPosix,
      ],
      repoRoot,
      gitBin
    );
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      const [hash, shortHash, date, author, subject] = line.split("\x1f");
      if (!hash) continue;
      options.push({
        ref: hash,
        displayRef: shortHash || hash.slice(0, 7),
        label: `$(history) ${shortHash || hash.slice(0, 7)} — ${subject || "(no message)"}`,
        description: [date, author].filter(Boolean).join(" · "),
      });
    }
  } catch {
    /* ignore log failures on unborn branches */
  }

  return options;
}

export function extractUriFromCommandArg(arg: unknown): vscode.Uri | undefined {
  if (!arg) return undefined;
  if (typeof arg === "string") {
    if (/^[a-z][a-z0-9+.-]+:\/\//i.test(arg)) {
      return vscode.Uri.parse(arg);
    }
    return vscode.Uri.file(path.resolve(arg));
  }
  if (typeof arg === "object") {
    const obj = arg as {
      scheme?: unknown;
      fsPath?: unknown;
      resourceUri?: unknown;
    };
    if (typeof obj.scheme === "string") {
      return arg as vscode.Uri;
    }
    if (obj.resourceUri && typeof obj.resourceUri === "object") {
      const inner = obj.resourceUri as { scheme?: unknown };
      if (typeof inner.scheme === "string") {
        return obj.resourceUri as vscode.Uri;
      }
    }
  }
  return undefined;
}
