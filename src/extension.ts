import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { ensureAiNoticeAcknowledged } from "./aiNotice";
import { registerDripViewTools } from "./aiTools";
import {
  listRemoteConnections,
  setTransientMotherDuckToken,
} from "./connectionResolver";
import { receiveConnectionParams } from "./credentialInbox";
import type {
  DataConnectionSummary,
  RemoteConnectionParams,
} from "./dataProvider";
import {
  DripViewEditorProvider,
  resolveCustomEditorViewType,
} from "./customEditorProvider";
import {
  isZipContainerFile,
  isZipContainerMemberSupported,
} from "./duckdbFormats";
import { closeSharedDuckDBInstance } from "./duckdbSharedInstance";
import {
  extractUriFromCommandArg,
  listGitRevisions,
  materializeGitFile,
  parseGitUri,
} from "./gitSupport";
import {
  PUBLIC_REMOTE_DATASETS,
  isRemoteDatasetUri,
  parseRemoteDatasetUri,
} from "./remoteDatasetUri";
import { sessionRegistry } from "./sessionRegistry";
import {
  DATABASE_FILE_EXTENSIONS,
  SUPPORTED_DATA_EXTENSIONS,
  type DeepLinkTarget,
} from "./shared/types";
import { DripViewPanel } from "./webviewPanel";

export interface DripViewApi {
  openFile(uri?: vscode.Uri | string): Promise<void>;
  openFolder(uri?: vscode.Uri | string): Promise<void>;
  openAt(uri: vscode.Uri | string, target?: DeepLinkTarget): Promise<void>;
  diffWithGitHead(uri?: vscode.Uri | string, refOverride?: string): Promise<void>;
  diffWithGitRevision(uri?: vscode.Uri | string): Promise<void>;
  receiveConnectionParams(
    requestId: string,
    params: RemoteConnectionParams
  ): boolean;
}

function normalizeUri(uri: vscode.Uri | string): vscode.Uri {
  if (typeof uri !== "string") return uri;
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(uri)) {
    return vscode.Uri.parse(uri);
  }
  return vscode.Uri.file(path.resolve(uri));
}

export function activate(context: vscode.ExtensionContext): DripViewApi {
  console.log("[DripView] Extension activating...");

  const provider = new DripViewEditorProvider(context);
  const editorProvider = vscode.window.registerCustomEditorProvider(
    DripViewEditorProvider.viewType,
    provider,
    { webviewOptions: { retainContextWhenHidden: true } }
  );
  const textEditorProvider = vscode.window.registerCustomEditorProvider(
    DripViewEditorProvider.textViewType,
    provider,
    { webviewOptions: { retainContextWhenHidden: true } }
  );

  const openWithCustomEditorOrPanel = async (
    targetUri: vscode.Uri,
    opts: { preview: boolean; target?: DeepLinkTarget }
  ): Promise<void> => {
    const existing = sessionRegistry.get(targetUri);
    if (existing) {
      existing.panel.reveal();
      if (opts.target) {
        await existing.session.applyTarget(opts.target);
      }
      return;
    }

    const viewType = resolveCustomEditorViewType(targetUri);
    if (viewType) {
      if (opts.target !== undefined) {
        provider.setPendingTarget(targetUri, opts.target);
      }
      try {
        await vscode.commands.executeCommand(
          "vscode.openWith",
          targetUri,
          viewType,
          { preview: opts.preview }
        );
        return;
      } catch {
        provider.clearPendingTarget(targetUri);
      }
    }

    await DripViewPanel.createOrShow(context, targetUri, opts.target);
  };

  const openFile = async (uri?: vscode.Uri | string): Promise<void> => {
    let targetUri: vscode.Uri | undefined = uri ? normalizeUri(uri) : undefined;
    if (!targetUri) {
      const files = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
        filters: {
          "Data Files": [...SUPPORTED_DATA_EXTENSIONS],
        },
      });
      if (!files || files.length === 0) return;
      targetUri = files[0];
    }
    await openWithCustomEditorOrPanel(targetUri, { preview: false });
  };

  const openFolder = async (uri?: vscode.Uri | string): Promise<void> => {
    let targetUri: vscode.Uri | undefined = uri ? normalizeUri(uri) : undefined;
    if (!targetUri) {
      const folders = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
        openLabel: "Open Folder as Dataset",
      });
      if (!folders || folders.length === 0) return;
      targetUri = folders[0];
    }
    await DripViewPanel.createOrShow(context, targetUri);
  };

  const openDatabase = async (): Promise<void> => {
    const { hasProvider, addCommand, connections } =
      await listRemoteConnections();

    type OpenDbItem = vscode.QuickPickItem & {
      action?: "remote" | "addRemote" | "localDb" | "installDripDb";
      conn?: DataConnectionSummary;
    };

    const items: OpenDbItem[] = [];
    for (const conn of connections) {
      items.push({
        label: `$(database) ${conn.name}`,
        description: conn.detail,
        action: "remote",
        conn,
      });
    }
    if (hasProvider && addCommand) {
      items.push({
        label: "$(add) Add New Database Connection…",
        description: "Configure a new MySQL or PostgreSQL connection in DripDB",
        action: "addRemote",
      });
    } else if (!hasProvider) {
      items.push({
        label: "$(extensions) Install DripDB for MySQL / PostgreSQL…",
        description: "dripgrep.dripdb",
        action: "installDripDb",
      });
    }
    items.push({
      label: "$(folder-opened) Open Local Database File…",
      description: ".duckdb, .ddb, .sqlite, .sqlite3, .db",
      action: "localDb",
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: "DripView: Open Database",
      placeHolder: "Select a DripDB connection or open a local database file",
    });
    if (!picked || !picked.action) return;

    switch (picked.action) {
      case "remote":
        if (picked.conn) {
          await DripViewPanel.createOrShow(
            context,
            vscode.Uri.parse(picked.conn.uri)
          );
        }
        break;
      case "addRemote": {
        if (!addCommand) break;
        const prevIds = new Set(connections.map((c) => c.id));
        const created = await vscode.commands.executeCommand<
          { id?: string } | undefined
        >(addCommand);
        const refreshed = await listRemoteConnections();
        const targetConn =
          (created?.id &&
            refreshed.connections.find((c) => c.id === created.id)) ||
          refreshed.connections.find((c) => !prevIds.has(c.id));
        if (targetConn) {
          await DripViewPanel.createOrShow(
            context,
            vscode.Uri.parse(targetConn.uri)
          );
        }
        break;
      }
      case "localDb": {
        const files = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
          defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          openLabel: "Open Database",
          filters: {
            "Database Files": [...DATABASE_FILE_EXTENSIONS],
          },
        });
        if (!files || files.length === 0) return;
        await DripViewPanel.createOrShow(context, files[0]);
        break;
      }
      case "installDripDb":
        await vscode.commands.executeCommand(
          "extension.open",
          "dripgrep.dripdb"
        );
        break;
    }
  };

  const attachDatabase = async (): Promise<void> => {
    const active = sessionRegistry.getActive();
    if (!active?.session.promptAttachDatabase) {
      const choice = await vscode.window.showInformationMessage(
        "Open a DripView tab first to attach a database, or open a database directly.",
        "Open Database…"
      );
      if (choice === "Open Database…") {
        await openDatabase();
      }
      return;
    }
    await active.session.promptAttachDatabase();
  };

  const openAt = async (
    uri: vscode.Uri | string,
    target?: DeepLinkTarget
  ): Promise<void> => {
    if (!uri) {
      await openFile();
      return;
    }
    const normalized = normalizeUri(uri);
    if (target?.archivePath && target.archivePath.length > 0) {
      const targetPath = normalized.fsPath || normalized.path;
      const canOpenZipContainer =
        isZipContainerFile(targetPath) &&
        target.archivePath.length === 1 &&
        isZipContainerMemberSupported(target.archivePath[0]);
      if (!canOpenZipContainer) {
        const archiveName = path.basename(targetPath);
        const memberLabel = target.archivePath.join("!/");
        void vscode.window.showInformationMessage(
          `DripView cannot open archive member "${archiveName}!/${memberLabel}" directly.`
        );
        return;
      }
    }
    await openWithCustomEditorOrPanel(normalized, { preview: true, target });
  };

  const resolveGitDiffTarget = async (
    arg?: unknown
  ): Promise<{ filePath: string; initialRef?: string } | undefined> => {
    const fromArg = extractUriFromCommandArg(arg);
    if (fromArg) {
      if (fromArg.scheme === "git") {
        const parsed = parseGitUri(fromArg);
        if (parsed?.filePath) {
          return { filePath: parsed.filePath, initialRef: parsed.ref };
        }
      }
      if (fromArg.scheme === "file") {
        return { filePath: fromArg.fsPath };
      }
    }

    const activeFile = sessionRegistry
      .getActive()
      ?.session.getSourceFilePath?.();
    if (activeFile) {
      return { filePath: activeFile };
    }

    const editorUri = vscode.window.activeTextEditor?.document?.uri;
    if (editorUri) {
      if (editorUri.scheme === "git") {
        const parsed = parseGitUri(editorUri);
        if (parsed?.filePath) {
          return { filePath: parsed.filePath, initialRef: parsed.ref };
        }
      }
      if (editorUri.scheme === "file") {
        return { filePath: editorUri.fsPath };
      }
    }

    const tabInput = vscode.window.tabGroups?.activeTabGroup?.activeTab
      ?.input as
      | { uri?: vscode.Uri; modified?: vscode.Uri }
      | undefined;
    const tabUri = tabInput?.modified ?? tabInput?.uri;
    if (tabUri) {
      if (tabUri.scheme === "git") {
        const parsed = parseGitUri(tabUri);
        if (parsed?.filePath) {
          return { filePath: parsed.filePath, initialRef: parsed.ref };
        }
      }
      if (tabUri.scheme === "file") {
        return { filePath: tabUri.fsPath };
      }
    }

    const files = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
      openLabel: "Diff File with Git",
      filters: {
        "Data Files": [...SUPPORTED_DATA_EXTENSIONS],
      },
    });
    if (!files || files.length === 0) return undefined;
    return { filePath: files[0].fsPath };
  };

  const openGitDiffForFile = async (
    filePath: string,
    ref: string
  ): Promise<void> => {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      void vscode.window.showErrorMessage(
        `Working tree file not found: ${resolved}`
      );
      return;
    }
    try {
      const mat = await materializeGitFile(resolved, ref);
      const destFileName = path.basename(mat.filePath);
      await DripViewPanel.openGitDiff(context, {
        workingFilePath: resolved,
        baseTempPath: mat.filePath,
        baseRef: mat.gitContext.ref,
        baseDisplayRef: mat.gitContext.displayRef,
        cleanupBase: mat.cleanup,
        rematerializeBase: async () => {
          await materializeGitFile(resolved, ref, {
            destDir: mat.tmpDir,
            destFileName,
          });
        },
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`DripView Git Diff failed: ${message}`);
    }
  };

  const diffWithGitHead = async (
    arg?: unknown,
    refOverride?: unknown
  ): Promise<void> => {
    const target = await resolveGitDiffTarget(arg);
    if (!target) return;
    const ref =
      typeof refOverride === "string"
        ? refOverride
        : target.initialRef ?? "HEAD";
    await openGitDiffForFile(target.filePath, ref);
  };

  const diffWithGitRevision = async (arg?: unknown): Promise<void> => {
    const target = await resolveGitDiffTarget(arg);
    if (!target) return;
    let revisions;
    try {
      revisions = await listGitRevisions(target.filePath);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`DripView Git Diff failed: ${message}`);
      return;
    }

    type RevisionPickItem = vscode.QuickPickItem & {
      ref?: string;
      customRef?: boolean;
    };
    const items: RevisionPickItem[] = revisions.map((r) => ({
      label: r.label,
      description: r.description,
      ref: r.ref,
    }));
    items.push({
      label: "$(git-branch) Enter custom Git ref…",
      description: "Branch, tag, commit SHA, or HEAD~N",
      customRef: true,
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: `DripView: Diff ${path.basename(target.filePath)} with Git Revision`,
      placeHolder: "Select a Git revision to compare against the working tree",
    });
    if (!picked) return;

    let chosenRef = picked.ref;
    if (picked.customRef) {
      const entered = await vscode.window.showInputBox({
        title: "DripView: Custom Git Revision",
        prompt: "Enter a Git commit SHA, branch, tag, or revision (e.g. HEAD~1)",
        placeHolder: "HEAD~1",
        validateInput: (v) =>
          v.trim().length === 0 ? "Git ref cannot be empty." : undefined,
      });
      if (!entered) return;
      chosenRef = entered.trim();
    }
    if (chosenRef === undefined) return;
    await openGitDiffForFile(target.filePath, chosenRef);
  };

  const openFileCmd = vscode.commands.registerCommand(
    "dripview.openFile",
    openFile
  );
  const openFolderCmd = vscode.commands.registerCommand(
    "dripview.openFolder",
    openFolder
  );
  const openAtCmd = vscode.commands.registerCommand("dripview.openAt", openAt);
  const diffGitHeadCmd = vscode.commands.registerCommand(
    "dripview.diffWithGitHead",
    diffWithGitHead
  );
  const diffGitRevCmd = vscode.commands.registerCommand(
    "dripview.diffWithGitRevision",
    diffWithGitRevision
  );
  const openDbCmd = vscode.commands.registerCommand(
    "dripview.openDatabase",
    openDatabase
  );
  const attachDbCmd = vscode.commands.registerCommand(
    "dripview.attachDatabase",
    attachDatabase
  );
  const askAiCmd = vscode.commands.registerCommand(
    "dripview.askAi",
    async (): Promise<void> => {
      let hasAiChat = false;
      if (typeof vscode.lm?.registerTool === "function") {
        try {
          const commands = await vscode.commands.getCommands(true);
          hasAiChat = commands.includes("workbench.action.chat.open");
        } catch {
          hasAiChat = false;
        }
      }
      if (!hasAiChat) {
        void vscode.window.showInformationMessage(
          "DripView AI Chat requires VS Code's native Chat view (unavailable in this editor environment)."
        );
        return;
      }
      if (!(await ensureAiNoticeAcknowledged(context))) {
        return;
      }
      await vscode.commands.executeCommand("workbench.action.chat.open", {
        query: "/dripview ",
        isPartialQuery: true,
      });
    }
  );

  const openRemoteUrl = async (rawArg?: string): Promise<void> => {
    let rawUri = typeof rawArg === "string" ? rawArg.trim() : "";
    if (!rawUri) {
      type RemotePick = vscode.QuickPickItem & { uri?: string; custom?: boolean };
      const items: RemotePick[] = [
        {
          label: "$(link) Enter custom URL / URI…",
          description: "hf://, s3://, gs://, https://, or md:",
          detail: "Open any remote dataset directly via DuckDB httpfs or MotherDuck",
          custom: true,
        },
        ...PUBLIC_REMOTE_DATASETS.map((preset) => ({
          label: `$(globe) ${preset.label}`,
          description: preset.format,
          detail: `${preset.uri} — ${preset.description}`,
          uri: preset.uri,
        })),
      ];
      const picked = await vscode.window.showQuickPick(items, {
        title: "DripView: Open Remote Dataset / URL",
        placeHolder: "Paste a custom URI or pick a public dataset",
        matchOnDescription: true,
        matchOnDetail: true,
      });
      if (!picked) return;
      if (picked.custom) {
        const entered = await vscode.window.showInputBox({
          title: "Open Remote Dataset / URL",
          prompt: "Enter an hf://, s3://, gs://, https://, or MotherDuck (md:) URI",
          placeHolder:
            "hf://datasets/nyu-mll/glue/sst2/validation-00000-of-00001.parquet",
          ignoreFocusOut: true,
          validateInput: (val) => {
            const trimmed = val.trim();
            if (!trimmed) return "Enter a remote URI";
            if (!isRemoteDatasetUri(trimmed)) {
              return "URI must start with hf://, s3://, gs://, r2://, https://, http://, or md:";
            }
            try {
              parseRemoteDatasetUri(trimmed);
              return null;
            } catch (err) {
              return err instanceof Error ? err.message : String(err);
            }
          },
        });
        if (!entered) return;
        rawUri = entered.trim();
      } else if (picked.uri) {
        rawUri = picked.uri;
      }
    }

    let parsed;
    try {
      parsed = parseRemoteDatasetUri(rawUri);
    } catch (err) {
      void vscode.window.showErrorMessage(
        err instanceof Error ? err.message : String(err)
      );
      return;
    }

    if (parsed.isMotherDuck && !process.env.MOTHERDUCK_TOKEN) {
      const token = await vscode.window.showInputBox({
        title: "MotherDuck Token",
        prompt: `Enter your MotherDuck access token for ${parsed.displayLabel} (kept in memory only)`,
        password: true,
        ignoreFocusOut: true,
      });
      if (token === undefined) return;
      if (token.trim()) {
        setTransientMotherDuckToken(parsed.normalizedUri, token.trim());
      }
    }

    await DripViewPanel.createOrShow(
      context,
      vscode.Uri.parse(parsed.normalizedUri)
    );
  };

  const openRemoteUrlCmd = vscode.commands.registerCommand(
    "dripview.openRemoteUrl",
    openRemoteUrl
  );

  const aiToolDisposables = registerDripViewTools(context);

  context.subscriptions.push(
    editorProvider,
    textEditorProvider,
    openFileCmd,
    openFolderCmd,
    openAtCmd,
    openRemoteUrlCmd,
    diffGitHeadCmd,
    diffGitRevCmd,
    openDbCmd,
    attachDbCmd,
    askAiCmd,
    ...aiToolDisposables
  );
  console.log(
    "[DripView] Custom editor provider registered for viewType:",
    DripViewEditorProvider.viewType
  );

  return {
    openFile,
    openFolder,
    openAt,
    diffWithGitHead,
    diffWithGitRevision,
    receiveConnectionParams,
  };
}

export function deactivate(): void {
  closeSharedDuckDBInstance();
}
