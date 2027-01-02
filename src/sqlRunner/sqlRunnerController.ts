import * as path from "path";
import * as vscode from "vscode";
import {
  discoverConnectionProviders,
  getRemoteConnectionSchema,
  listRemoteConnections,
  raceWithTimeout,
} from "../connectionResolver";
import {
  sessionRegistry,
  uriSessionKey,
  type CompanionModeState,
  type RegisteredSession,
} from "../sessionRegistry";
import {
  SUPPORTED_DATA_EXTENSIONS,
  type SchemaInfo,
  type SqlDialect,
} from "../shared/types";
import { DripViewPanel } from "../webviewPanel";
import {
  registerBorrowedSession,
  unregisterBorrowedSession,
} from "./borrowedProvider";
import {
  SQL_WORKSPACE_SCRATCHPAD_URI,
  createFileCompanionUri,
  createRemoteCompanionUri,
  createTabCompanionUri,
} from "./companionUri";
import { SqlCodeLensProvider } from "./sqlCodeLens";
import { SqlCompletionProvider } from "./sqlCompletion";
import { findStatementAtOffset } from "./sqlStatement";
import {
  SqlTargetStore,
  formatStatusBarText,
  getTargetEngineLabel,
  getTargetShortLabel,
  isWritableDuckDbPath,
  resolveSqlCodeLensEnabled,
  resolveSqlToolsEnabled,
  type SqlTargetSpec,
  type SqlToolsSetting,
} from "./targetStore";

const FLASH_DURATION_MS = 750;
const STATUS_SNIPPET_MAX = 48;
const REMOTE_SCHEMA_CACHE_TTL_MS = 60_000;
const REMOTE_SCHEMA_TIMEOUT_MS = 2_000;

function getSqlToolsSetting(): SqlToolsSetting {
  const raw = vscode.workspace
    .getConfiguration("dripview")
    .get<string>("sqlTools", "auto");
  if (raw === "always" || raw === "off") return raw;
  return "auto";
}

function getSqlCodeLensSetting(): SqlToolsSetting {
  const raw = vscode.workspace
    .getConfiguration("dripview")
    .get<string>("sqlCodeLens", "auto");
  if (raw === "always" || raw === "off") return raw;
  return "auto";
}

function normalizeDocKey(uri: vscode.Uri): string {
  return uriSessionKey(uri);
}

function truncateSnippet(sql: string): string {
  const oneLine = sql.replace(/\s+/g, " ").trim();
  if (oneLine.length <= STATUS_SNIPPET_MAX) return oneLine;
  return `${oneLine.slice(0, STATUS_SNIPPET_MAX - 1)}…`;
}

function collectSearchPaths(docUri: vscode.Uri): string[] {
  const dirs: string[] = [];
  if (docUri.scheme === "file") {
    dirs.push(path.dirname(docUri.fsPath));
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    if (folder.uri.scheme === "file") {
      dirs.push(folder.uri.fsPath);
    }
  }
  return dirs;
}

function findRegisteredSessionByKey(
  sessionKey: string
): RegisteredSession | undefined {
  for (const entry of sessionRegistry.list()) {
    const uri = entry.uri ?? entry.session.getSourceUri?.();
    if (uri && uriSessionKey(uri) === sessionKey) {
      return entry;
    }
  }
  return undefined;
}

function isRemoteSessionEntry(entry: RegisteredSession): boolean {
  const uri = entry.uri ?? entry.session.getSourceUri?.();
  if (uri && uri.scheme.toLowerCase() === "dripdb") {
    return true;
  }
  const provider = entry.session.getProvider?.() as
    | { dialect?: "mysql" | "postgres" }
    | null
    | undefined;
  return Boolean(provider?.dialect);
}

function buildCompanionState(
  doc: vscode.TextDocument,
  targetLabel: string,
  readOnly: boolean,
  multiStatement: boolean,
  canToggleWrite: boolean
): CompanionModeState {
  const filePath =
    doc.uri.scheme === "file" ? doc.uri.fsPath : doc.uri.toString();
  return {
    sourceFileName: path.basename(filePath),
    sourceFilePath: filePath,
    sourceFileUri: doc.uri.toString(),
    targetLabel,
    readOnly,
    multiStatement,
    canToggleWrite,
  };
}

export class SqlRunnerController implements vscode.Disposable {
  private readonly store: SqlTargetStore;
  private readonly statusBar: vscode.StatusBarItem;
  private readonly codeLensProvider: SqlCodeLensProvider;
  private readonly completionProvider: SqlCompletionProvider;
  private readonly flashDecoration: vscode.TextEditorDecorationType;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly drivenSessionsByDoc = new Map<string, Set<RegisteredSession>>();
  private readonly borrowedKeys = new Set<string>();
  private readonly remoteSchemaCache = new Map<
    string,
    { schema: SchemaInfo; fetchedAt: number }
  >();
  private readonly remoteSchemaInFlight = new Map<
    string,
    Promise<SchemaInfo | null>
  >();
  private flashTimer: ReturnType<typeof setTimeout> | null = null;
  private flashEditor: vscode.TextEditor | null = null;
  private statusFlashTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.store = new SqlTargetStore(context.workspaceState);
    this.statusBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      90
    );
    this.statusBar.command = "dripview.sql.selectTarget";
    this.statusBar.tooltip = "Select SQL target for DripView execution";

    this.flashDecoration = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor(
        "editor.findMatchHighlightBackground"
      ),
      borderRadius: "2px",
    });

    this.codeLensProvider = new SqlCodeLensProvider({
      isCodeLensEnabled: (doc) => this.isCodeLensEnabled(doc),
      getTargetDialect: (doc) => this.getTargetDialect(doc),
      getTargetLensLabel: (doc) => this.formatLensLabel(doc),
    });

    this.completionProvider = new SqlCompletionProvider({
      isCompletionEnabled: (doc) => this.isToolsEnabled(doc),
      getTargetDialect: (doc) => this.getTargetDialect(doc),
      getCachedSchema: (doc, token) => this.getCachedSchemaForDoc(doc, token),
    });

    this.disposables.push(
      this.statusBar,
      this.flashDecoration,
      this.codeLensProvider,
      this.completionProvider,
      vscode.languages.registerCodeLensProvider(
        { language: "sql" },
        this.codeLensProvider
      ),
      vscode.languages.registerCompletionItemProvider(
        { language: "sql" },
        this.completionProvider,
        "."
      ),
      vscode.commands.registerCommand("dripview.sql.selectTarget", () =>
        this.selectTarget()
      ),
      vscode.commands.registerCommand(
        "dripview.sql.companionAction",
        (payload?: {
          sourceFileUri?: string;
          sourceFilePath?: string;
          action?: "toggleEngine" | "toggleAccess" | "toggleMulti" | "selectTarget";
        }) => this.handleCompanionAction(payload)
      ),
      vscode.commands.registerCommand(
        "dripview.sql.runSelectionOrStatement",
        () => this.runSelectionOrStatement()
      ),
      vscode.commands.registerCommand("dripview.sql.runFile", () =>
        this.runFile()
      ),
      vscode.commands.registerCommand(
        "dripview.sql.runStatementAtRange",
        (uri: vscode.Uri, startOffset: number, endOffset: number) =>
          this.runStatementAtRange(uri, startOffset, endOffset)
      ),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateUiState()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration("dripview.sqlTools") ||
          e.affectsConfiguration("dripview.sqlCodeLens")
        ) {
          this.updateUiState();
          this.codeLensProvider.refresh();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        void this.handleDocumentClosed(doc);
      }),
      vscode.extensions.onDidChange(() => {
        this.updateUiState();
        this.codeLensProvider.refresh();
      })
    );

    this.updateUiState();
  }

  private hasConnectionProvider(): boolean {
    return discoverConnectionProviders(vscode.extensions.all).length > 0;
  }

  private isToolsEnabled(doc?: vscode.TextDocument): boolean {
    const setting = getSqlToolsSetting();
    const hasExplicitBinding = doc
      ? this.store.hasExplicitBinding(normalizeDocKey(doc.uri))
      : this.store.hasAnyBinding();
    return resolveSqlToolsEnabled({
      setting,
      hasConnectionProvider: this.hasConnectionProvider(),
      hasExplicitBinding,
    });
  }

  private isCodeLensEnabled(doc: vscode.TextDocument): boolean {
    return resolveSqlCodeLensEnabled({
      toolsSetting: getSqlToolsSetting(),
      toolsEnabled: this.isToolsEnabled(doc),
      codeLensSetting: getSqlCodeLensSetting(),
    });
  }

  private getTargetDialect(doc: vscode.TextDocument): SqlDialect {
    const target = this.store.get(normalizeDocKey(doc.uri));
    if (target.kind === "dripdb") {
      return target.engine === "native" ? target.dialect : "duckdb";
    }
    if (target.kind === "localFile" || target.kind === "scratchpad") {
      return "duckdb";
    }
    const resolved =
      target.kind === "openTab"
        ? findRegisteredSessionByKey(target.sessionKey)
        : sessionRegistry.getActive();
    const provider = resolved?.session.getProvider?.() as
      | { engineKind?: "duckdb" | "native"; dialect?: "mysql" | "postgres" }
      | null
      | undefined;
    if (provider?.engineKind === "native" && provider.dialect) {
      return provider.dialect;
    }
    return "duckdb";
  }

  private async getCachedSchemaForDoc(
    doc: vscode.TextDocument,
    token: vscode.CancellationToken
  ): Promise<SchemaInfo | null> {
    if (token.isCancellationRequested) return null;
    const target = this.store.get(normalizeDocKey(doc.uri));

    const trySession = (entry: RegisteredSession | undefined): SchemaInfo | null =>
      entry?.session.getCachedSchema?.() ?? null;

    if (target.kind === "followActive") {
      return trySession(sessionRegistry.getActive());
    }

    if (target.kind === "openTab") {
      return trySession(findRegisteredSessionByKey(target.sessionKey));
    }

    if (target.kind === "scratchpad") {
      return trySession(
        sessionRegistry.get(vscode.Uri.parse(SQL_WORKSPACE_SCRATCHPAD_URI))
      );
    }

    if (target.kind === "localFile") {
      const companion = trySession(
        sessionRegistry.get(vscode.Uri.parse(createFileCompanionUri(target.fsPath)))
      );
      if (companion) return companion;
      return trySession(sessionRegistry.get(vscode.Uri.file(target.fsPath)));
    }

    if (target.kind === "dripdb") {
      const direct = trySession(sessionRegistry.get(vscode.Uri.parse(target.uri)));
      if (direct) return direct;
      const companion = trySession(
        sessionRegistry.get(
          vscode.Uri.parse(
            createRemoteCompanionUri(target.uri, target.engine, target.name)
          )
        )
      );
      if (companion) return companion;

      const cached = this.remoteSchemaCache.get(target.uri);
      if (
        cached &&
        Date.now() - cached.fetchedAt < REMOTE_SCHEMA_CACHE_TTL_MS
      ) {
        return cached.schema;
      }

      let pending = this.remoteSchemaInFlight.get(target.uri);
      if (!pending) {
        const uri = target.uri;
        pending = raceWithTimeout(
          getRemoteConnectionSchema(uri),
          REMOTE_SCHEMA_TIMEOUT_MS,
          "Schema lookup timed out"
        )
          .then((schema) => {
            if (schema) {
              this.remoteSchemaCache.set(uri, {
                schema,
                fetchedAt: Date.now(),
              });
            }
            return schema;
          })
          .catch(() => null)
          .finally(() => {
            if (this.remoteSchemaInFlight.get(uri) === pending) {
              this.remoteSchemaInFlight.delete(uri);
            }
          });
        this.remoteSchemaInFlight.set(uri, pending);
      }

      const result = await pending;
      return token.isCancellationRequested ? null : result;
    }

    return null;
  }

  private formatTargetDisplay(doc: vscode.TextDocument): {
    text: string;
    label: string;
    readOnly: boolean;
  } {
    const binding = this.store.getBinding(normalizeDocKey(doc.uri));
    const target = binding.target;
    let resolvedActiveLabel: string | undefined;
    let resolvedEngineKind: "duckdb" | "native" | undefined;

    if (target.kind === "followActive") {
      const active = sessionRegistry.getActive();
      if (active) {
        resolvedActiveLabel = active.session.getSourceLabel?.();
        resolvedEngineKind = active.session.getEngineKind?.();
      }
    } else if (target.kind === "openTab") {
      const entry = findRegisteredSessionByKey(target.sessionKey);
      resolvedEngineKind = entry?.session.getEngineKind?.();
    }

    const label = getTargetShortLabel(target, resolvedActiveLabel);
    const text = formatStatusBarText(target, {
      resolvedActiveLabel,
      resolvedEngineKind,
      readOnly: binding.readOnly,
      multiStatement: binding.multiStatement,
    });
    return { text, label, readOnly: binding.readOnly };
  }

  private formatLensLabel(doc: vscode.TextDocument): string {
    return this.formatTargetDisplay(doc).text;
  }

  private updateUiState(): void {
    const editor = vscode.window.activeTextEditor;
    const isSql = editor?.document.languageId === "sql";
    const enabled = isSql && this.isToolsEnabled(editor.document);

    void vscode.commands.executeCommand(
      "setContext",
      "dripview.sqlRunnerActive",
      enabled
    );

    if (enabled && editor) {
      const display = this.formatTargetDisplay(editor.document);
      this.statusBar.text = display.text;
      this.statusBar.backgroundColor = display.readOnly
        ? undefined
        : new vscode.ThemeColor("statusBarItem.warningBackground");
      this.statusBar.show();
    } else {
      this.statusBar.hide();
    }
  }

  private async detachDrivenSessions(docKey: string): Promise<void> {
    const sessions = this.drivenSessionsByDoc.get(docKey);
    if (!sessions) return;
    this.drivenSessionsByDoc.delete(docKey);
    for (const entry of sessions) {
      try {
        await entry.session.setCompanionState?.(null);
      } catch {
        /* ignore disposed session */
      }
    }
  }

  private async handleDocumentClosed(doc: vscode.TextDocument): Promise<void> {
    await this.detachDrivenSessions(normalizeDocKey(doc.uri));
  }

  private trackDrivenSession(docKey: string, entry: RegisteredSession): void {
    for (const [otherKey, otherSet] of this.drivenSessionsByDoc.entries()) {
      if (otherKey === docKey) continue;
      if (otherSet.delete(entry) && otherSet.size === 0) {
        this.drivenSessionsByDoc.delete(otherKey);
      }
    }
    let set = this.drivenSessionsByDoc.get(docKey);
    if (!set) {
      set = new Set<RegisteredSession>();
      this.drivenSessionsByDoc.set(docKey, set);
    }
    set.add(entry);
  }

  private flashExecutedRange(
    editor: vscode.TextEditor,
    range: vscode.Range
  ): void {
    if (this.flashTimer !== null) {
      clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }
    if (this.flashEditor && this.flashEditor !== editor) {
      try {
        this.flashEditor.setDecorations(this.flashDecoration, []);
      } catch {
        /* editor closed */
      }
    }
    this.flashEditor = editor;
    editor.setDecorations(this.flashDecoration, [range]);
    this.flashTimer = setTimeout(() => {
      this.flashTimer = null;
      try {
        editor.setDecorations(this.flashDecoration, []);
      } catch {
        /* editor closed */
      }
      this.flashEditor = null;
    }, FLASH_DURATION_MS);
    this.flashTimer.unref?.();
  }

  private flashStatusSnippet(doc: vscode.TextDocument, sql: string): void {
    if (this.statusFlashTimer !== null) {
      clearTimeout(this.statusFlashTimer);
      this.statusFlashTimer = null;
    }
    if (this.isToolsEnabled(doc)) {
      const base = this.formatTargetDisplay(doc).text;
      this.statusBar.text = `$(play) ${truncateSnippet(sql)}`;
      this.statusBar.show();
      this.statusFlashTimer = setTimeout(() => {
        this.statusFlashTimer = null;
        if (vscode.window.activeTextEditor?.document === doc) {
          this.statusBar.text = base;
        }
      }, 2200);
      this.statusFlashTimer.unref?.();
    }
  }

  private resolveSqlDoc(ref?: {
    sourceFileUri?: string;
    sourceFilePath?: string;
  }): vscode.TextDocument | undefined {
    if (ref?.sourceFileUri) {
      const byUri = vscode.workspace.textDocuments.find(
        (d) => d.languageId === "sql" && d.uri.toString() === ref.sourceFileUri
      );
      if (byUri) return byUri;
    }
    if (ref?.sourceFilePath) {
      const byPath = vscode.workspace.textDocuments.find(
        (d) =>
          d.languageId === "sql" &&
          (d.uri.scheme === "file" ? d.uri.fsPath : d.uri.toString()) ===
            ref.sourceFilePath
      );
      if (byPath) return byPath;
    }
    const active = vscode.window.activeTextEditor?.document;
    return active?.languageId === "sql" ? active : undefined;
  }

  private async syncDrivenCompanionSessions(
    doc: vscode.TextDocument
  ): Promise<void> {
    const docKey = normalizeDocKey(doc.uri);
    const sessions = this.drivenSessionsByDoc.get(docKey);
    if (!sessions || sessions.size === 0) return;

    const binding = this.store.getBinding(docKey);
    const target = binding.target;
    for (const entry of sessions) {
      try {
        let targetLabel: string;
        if (target.kind === "dripdb") {
          targetLabel = `${target.name} · ${target.engine}`;
        } else if (target.kind === "scratchpad") {
          targetLabel = "Workspace Scratchpad";
        } else if (target.kind === "localFile") {
          targetLabel = target.label;
        } else {
          const sourceUri = entry.uri ?? entry.session.getSourceUri?.();
          const label =
            entry.session.getSourceLabel?.() ??
            sourceUri?.toString() ??
            "DripView";
          const engine = entry.session.getEngineKind?.() ?? "duckdb";
          targetLabel = isRemoteSessionEntry(entry)
            ? `${label} · ${engine}`
            : label;
        }
        await entry.session.setCompanionState?.(
          buildCompanionState(
            doc,
            targetLabel,
            binding.readOnly,
            binding.multiStatement,
            Boolean(this.resolveWriteCapability(target))
          )
        );
      } catch {
        /* ignore disposed session */
      }
    }
  }

  private async toggleEngine(doc: vscode.TextDocument): Promise<void> {
    const docKey = normalizeDocKey(doc.uri);
    const binding = this.store.getBinding(docKey);
    const current = binding.target;
    if (current.kind !== "dripdb") return;

    const nextEngine: "duckdb" | "native" =
      current.engine === "native" ? "duckdb" : "native";
    const dbUri = vscode.Uri.parse(current.uri);
    const existing = sessionRegistry.get(dbUri);
    let effectiveEngine: "duckdb" | "native" = nextEngine;
    if (existing?.session.switchEngine) {
      const attachedCount = existing.session.getAttachedCount?.() ?? 0;
      const currentEngine = existing.session.getEngineKind?.();
      if (!(nextEngine === "native" && currentEngine === "duckdb" && attachedCount > 0)) {
        const switched = await existing.session.switchEngine(nextEngine);
        if (!switched) {
          return;
        }
        effectiveEngine = existing.session.getEngineKind?.() ?? nextEngine;
      }
    }

    await this.store.setBinding(docKey, {
      ...binding,
      target: {
        ...current,
        engine: effectiveEngine,
      },
    });
  }

  private resolveWriteCapability(
    target: SqlTargetSpec
  ):
    | { kind: "dripdb"; uri: string; name: string }
    | { kind: "duckdbFile"; label: string }
    | null {
    if (target.kind === "dripdb") {
      return { kind: "dripdb", uri: target.uri, name: target.name };
    }
    if (target.kind === "localFile" && isWritableDuckDbPath(target.fsPath)) {
      return { kind: "duckdbFile", label: target.label };
    }
    if (target.kind === "openTab" || target.kind === "followActive") {
      const entry =
        target.kind === "openTab"
          ? findRegisteredSessionByKey(target.sessionKey)
          : sessionRegistry.getActive();
      const uri = entry?.uri ?? entry?.session.getSourceUri?.();
      if (!uri) return null;
      if (uri.scheme.toLowerCase() === "dripdb") {
        return {
          kind: "dripdb",
          uri: uri.toString(),
          name: entry?.session.getSourceLabel?.() ?? uri.toString(),
        };
      }
      if (uri.scheme === "file" && isWritableDuckDbPath(uri.fsPath)) {
        return {
          kind: "duckdbFile",
          label: entry?.session.getSourceLabel?.() ?? path.basename(uri.fsPath),
        };
      }
    }
    return null;
  }

  private async toggleAccess(doc: vscode.TextDocument): Promise<void> {
    const docKey = normalizeDocKey(doc.uri);
    const binding = this.store.getBinding(docKey);
    const cap = this.resolveWriteCapability(binding.target);

    if (!binding.readOnly) {
      await this.store.setBinding(docKey, { ...binding, readOnly: true });
      return;
    }
    if (!cap) {
      void vscode.window.showInformationMessage(
        "Read/Write mode applies to DripDB connections and local .duckdb files (Workspace Scratchpad allows in-memory writes automatically)."
      );
      return;
    }
    if (cap.kind === "duckdbFile") {
      const confirm = await vscode.window.showWarningMessage(
        `Enable Read/Write mode for "${cap.label}" in ${path.basename(doc.fileName)}?\n\nExplicit .sql executions will temporarily open the DuckDB file read/write and release the lock immediately afterward.`,
        { modal: true },
        "Enable Read/Write"
      );
      if (confirm === "Enable Read/Write") {
        await this.store.setBinding(docKey, { ...binding, readOnly: false });
      }
      return;
    }
    const remoteInfo = await listRemoteConnections();
    const currentConn = remoteInfo.connections.find(
      (c) => c.uri === cap.uri
    );
    if (!currentConn?.allowWrite) {
      const choice = await vscode.window.showWarningMessage(
        `Write access is disabled for "${cap.name}". Enable Write Access for this connection in DripDB first.`,
        "Manage Connections in DripDB"
      );
      if (choice === "Manage Connections in DripDB") {
        void vscode.commands.executeCommand("dripgrepDb.manageConnections");
      }
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Enable Read/Write mode for "${cap.name}" in ${path.basename(doc.fileName)}?`,
      { modal: true },
      "Enable Read/Write"
    );
    if (confirm === "Enable Read/Write") {
      await this.store.setBinding(docKey, { ...binding, readOnly: false });
    }
  }

  private async toggleMulti(doc: vscode.TextDocument): Promise<void> {
    const docKey = normalizeDocKey(doc.uri);
    const binding = this.store.getBinding(docKey);
    await this.store.setBinding(docKey, {
      ...binding,
      multiStatement: !binding.multiStatement,
    });
  }

  private async handleCompanionAction(payload?: {
    sourceFileUri?: string;
    sourceFilePath?: string;
    action?: "toggleEngine" | "toggleAccess" | "toggleMulti" | "selectTarget";
  }): Promise<void> {
    if (!payload?.action) return;
    const doc = this.resolveSqlDoc(payload);
    if (!doc) return;

    if (payload.action === "selectTarget") {
      await this.selectTarget(doc);
      return;
    }
    if (payload.action === "toggleEngine") {
      await this.toggleEngine(doc);
    } else if (payload.action === "toggleAccess") {
      await this.toggleAccess(doc);
    } else if (payload.action === "toggleMulti") {
      await this.toggleMulti(doc);
    }

    await this.syncDrivenCompanionSessions(doc);
    this.updateUiState();
    this.codeLensProvider.refresh();
  }

  private async selectTarget(explicitDoc?: vscode.TextDocument): Promise<void> {
    const doc =
      explicitDoc ??
      (vscode.window.activeTextEditor?.document.languageId === "sql"
        ? vscode.window.activeTextEditor.document
        : undefined);
    if (!doc) {
      void vscode.window.showInformationMessage(
        "Open a .sql file first to select a DripView SQL target."
      );
      return;
    }

    const docKey = normalizeDocKey(doc.uri);
    const binding = this.store.getBinding(docKey);
    const current = binding.target;
    const remoteInfo = await listRemoteConnections();

    type PickerItem = vscode.QuickPickItem & {
      action?:
        | { kind: "set"; target: SqlTargetSpec }
        | { kind: "browseLocalFile" }
        | { kind: "toggleEngine" }
        | { kind: "toggleAccess" }
        | { kind: "toggleMulti" };
    };

    const items: PickerItem[] = [
      { label: "Target", kind: vscode.QuickPickItemKind.Separator },
      {
        label: "$(eye) Follow Active DripView Tab",
        description:
          current.kind === "followActive" ? "Active" : "Dynamic",
        detail:
          "Runs against whichever DripView tab is active (falls back to Workspace Scratchpad)",
        action: { kind: "set", target: { kind: "followActive" } },
      },
      {
        label: "$(terminal) Workspace DuckDB Scratchpad",
        description:
          current.kind === "scratchpad" ? "Active · duckdb" : "duckdb",
        detail: "Zero-config in-memory DuckDB rooted at this file & workspace",
        action: { kind: "set", target: { kind: "scratchpad" } },
      },
    ];

    const openSessions = sessionRegistry.list();
    for (const entry of openSessions) {
      const uri = entry.uri ?? entry.session.getSourceUri?.();
      if (!uri) continue;
      const sessionKey = uriSessionKey(uri);
      const label = entry.session.getSourceLabel?.() ?? uri.toString();
      const engineKind = entry.session.getEngineKind?.() ?? "duckdb";
      const isSelected =
        current.kind === "openTab" && current.sessionKey === sessionKey;
      const tag =
        entry.kind === "customEditor"
          ? "viewer tab → SQL companion"
          : "open tab";
      items.push({
        label: `$(table) ${label}`,
        description: `${isSelected ? "Active · " : ""}${engineKind} · ${tag}`,
        action: {
          kind: "set",
          target: { kind: "openTab", sessionKey, label },
        },
      });
    }

    for (const conn of remoteInfo.connections) {
      const dialect: "mysql" | "postgres" =
        conn.format === "postgres" ? "postgres" : "mysql";
      const isSelected =
        current.kind === "dripdb" && current.uri === conn.uri;
      const engine = isSelected ? current.engine : "native";
      items.push({
        label: `$(database) ${conn.name}`,
        description: `${isSelected ? "Active · " : ""}${engine} · ${conn.detail}`,
        action: {
          kind: "set",
          target: {
            kind: "dripdb",
            uri: conn.uri,
            name: conn.name,
            dialect,
            engine,
          },
        },
      });
    }

    items.push({
      label: "$(folder-opened) Local Database / Data File…",
      description: ".duckdb, .sqlite, .parquet, .csv, .xlsx…",
      action: { kind: "browseLocalFile" },
    });

    items.push({
      label: "Execution Options",
      kind: vscode.QuickPickItemKind.Separator,
    });
    if (current.kind === "dripdb") {
      const nextEngine = current.engine === "native" ? "duckdb" : "native";
      items.push({
        label: `$(gear) Engine: ${current.engine === "native" ? "Native" : "DuckDB ATTACH"}`,
        description: `Switch to ${nextEngine === "native" ? "Native" : "DuckDB ATTACH"}`,
        action: { kind: "toggleEngine" },
      });
    } else {
      items.push({
        label: `$(gear) Engine: ${getTargetEngineLabel(current)}`,
        description: "Select a DripDB connection to toggle Native vs DuckDB",
      });
    }
    const writeCap = this.resolveWriteCapability(current);
    const currentConn =
      writeCap?.kind === "dripdb"
        ? remoteInfo.connections.find((c) => c.uri === writeCap.uri)
        : undefined;
    const canToggleWrite =
      writeCap?.kind === "duckdbFile" ||
      (writeCap?.kind === "dripdb" && Boolean(currentConn?.allowWrite));
    items.push({
      label: binding.readOnly
        ? "$(lock) Access: Read-Only"
        : "$(warning) Access: Read/Write",
      description: binding.readOnly
        ? writeCap?.kind === "duckdbFile"
          ? "Switch to Read/Write (modifies .duckdb file on disk)"
          : writeCap?.kind === "dripdb"
            ? canToggleWrite
              ? "Switch to Read/Write"
              : "Enable Write Access for this connection in DripDB first"
            : "Workspace Scratchpad allows in-memory writes automatically"
        : "Switch back to Read-Only",
      action: { kind: "toggleAccess" },
    });
    items.push({
      label: binding.multiStatement
        ? "$(list-ordered) Statements: Multi-statement"
        : "$(play) Statements: Single (at cursor)",
      description: binding.multiStatement
        ? "Switch to Single-statement mode"
        : "Send verbatim multi-statement scripts to the server",
      action: { kind: "toggleMulti" },
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: `DripView: SQL Target for ${path.basename(doc.fileName)}`,
      placeHolder: "Choose a target or toggle execution options",
    });
    if (!picked?.action) return;

    let targetChanged = false;
    const isSameTarget = (a: SqlTargetSpec, b: SqlTargetSpec): boolean => {
      if (a.kind !== b.kind) return false;
      if (a.kind === "dripdb" && b.kind === "dripdb") return a.uri === b.uri;
      if (a.kind === "localFile" && b.kind === "localFile") {
        return a.fsPath === b.fsPath;
      }
      if (a.kind === "openTab" && b.kind === "openTab") {
        return a.sessionKey === b.sessionKey;
      }
      return true;
    };

    if (picked.action.kind === "set") {
      targetChanged = !isSameTarget(current, picked.action.target);
      await this.store.set(docKey, picked.action.target);
    } else if (picked.action.kind === "toggleEngine") {
      await this.toggleEngine(doc);
    } else if (picked.action.kind === "toggleAccess") {
      await this.toggleAccess(doc);
    } else if (picked.action.kind === "toggleMulti") {
      await this.toggleMulti(doc);
    } else if (picked.action.kind === "browseLocalFile") {
      const files = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        defaultUri:
          doc.uri.scheme === "file"
            ? vscode.Uri.file(path.dirname(doc.uri.fsPath))
            : vscode.workspace.workspaceFolders?.[0]?.uri,
        openLabel: "Use as SQL Target",
        filters: {
          "Data & Database Files": [...SUPPORTED_DATA_EXTENSIONS],
        },
      });
      if (!files || files.length === 0) return;
      const fsPath = files[0].fsPath;
      const nextTarget: SqlTargetSpec = {
        kind: "localFile",
        fsPath,
        label: path.basename(fsPath),
      };
      targetChanged = !isSameTarget(current, nextTarget);
      await this.store.set(docKey, nextTarget);
    }

    if (targetChanged) {
      await this.detachDrivenSessions(docKey);
    } else {
      await this.syncDrivenCompanionSessions(doc);
    }
    this.updateUiState();
    this.codeLensProvider.refresh();
  }

  private async runSelectionOrStatement(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== "sql") {
      return;
    }

    const doc = editor.document;
    const binding = this.store.getBinding(normalizeDocKey(doc.uri));
    const selection = editor.selection;
    if (!selection.isEmpty) {
      const selectedSql = doc.getText(selection);
      if (!selectedSql.trim()) return;
      await this.executeSql(editor, selectedSql);
      return;
    }

    const text = doc.getText();
    if (binding.multiStatement) {
      if (!text.trim()) return;
      await this.executeSql(editor, text);
      return;
    }
    const offset = doc.offsetAt(selection.active);
    const dialect = this.getTargetDialect(doc);
    const resolved = findStatementAtOffset(text, offset, dialect);
    if (resolved.kind === "empty") {
      return;
    }
    if (resolved.kind === "ambiguous") {
      void vscode.window.showInformationMessage(resolved.reason);
      return;
    }
    const range = new vscode.Range(
      doc.positionAt(resolved.span.startOffset),
      doc.positionAt(resolved.span.endOffset)
    );
    await this.executeSql(editor, resolved.span.text, range);
  }

  private async runFile(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== "sql") {
      return;
    }
    const sql = editor.document.getText();
    if (!sql.trim()) return;
    await this.executeSql(editor, sql);
  }

  private async runStatementAtRange(
    uri: vscode.Uri,
    startOffset: number,
    endOffset: number
  ): Promise<void> {
    const editor =
      vscode.window.visibleTextEditors.find(
        (e) => e.document.uri.toString() === uri.toString()
      ) ??
      (await vscode.window.showTextDocument(
        await vscode.workspace.openTextDocument(uri),
        { preserveFocus: false }
      ));
    const doc = editor.document;
    const sql = doc.getText().slice(startOffset, endOffset);
    if (!sql.trim()) return;
    const range = new vscode.Range(
      doc.positionAt(startOffset),
      doc.positionAt(endOffset)
    );
    await this.executeSql(editor, sql, range);
  }

  private async executeSql(
    editor: vscode.TextEditor,
    sql: string,
    rangeToFlash?: vscode.Range
  ): Promise<void> {
    const doc = editor.document;
    const docKey = normalizeDocKey(doc.uri);
    const binding = this.store.getBinding(docKey);
    const target = binding.target;
    const searchPaths = collectSearchPaths(doc.uri);

    if (rangeToFlash) {
      this.flashExecutedRange(editor, rangeToFlash);
    }
    this.flashStatusSnippet(doc, sql);

    const openAndRun = async (
      panelUri: vscode.Uri,
      opts: {
        engineOverride?: "duckdb" | "native";
        targetLabel: string;
        fileSearchPaths?: readonly string[];
      }
    ): Promise<void> => {
      const companion = buildCompanionState(
        doc,
        opts.targetLabel,
        binding.readOnly,
        binding.multiStatement,
        Boolean(this.resolveWriteCapability(target))
      );
      const existing = sessionRegistry.get(panelUri);
      if (existing) {
        existing.panel.reveal(vscode.ViewColumn.Beside, true);
        this.trackDrivenSession(docKey, existing);
        if (existing.session.runExternalSql) {
          await existing.session.runExternalSql(sql, {
            engineOverride: opts.engineOverride,
            companion,
            fileSearchPaths: opts.fileSearchPaths,
            readOnly: binding.readOnly,
            multiStatement: binding.multiStatement,
          });
        } else {
          await existing.session.setCompanionState?.(companion);
          await existing.session.applyTarget({ sql });
        }
        return;
      }

      const created = await DripViewPanel.createOrShow(
        this.context,
        panelUri,
        binding.multiStatement || !binding.readOnly ? undefined : { sql },
        {
          viewColumn: vscode.ViewColumn.Beside,
          preserveFocus: true,
          engineOverride: opts.engineOverride,
          fileSearchPaths: opts.fileSearchPaths,
          companion,
        }
      );
      this.trackDrivenSession(docKey, created);
      if (
        (binding.multiStatement || !binding.readOnly) &&
        created.session.runExternalSql
      ) {
        await created.session.runExternalSql(sql, {
          engineOverride: opts.engineOverride,
          companion,
          fileSearchPaths: opts.fileSearchPaths,
          readOnly: binding.readOnly,
          multiStatement: binding.multiStatement,
        });
      }
    };

    try {
      if (target.kind === "scratchpad") {
        await openAndRun(vscode.Uri.parse(SQL_WORKSPACE_SCRATCHPAD_URI), {
          targetLabel: "Workspace Scratchpad",
          fileSearchPaths: searchPaths,
        });
        return;
      }

      if (target.kind === "localFile") {
        await openAndRun(
          vscode.Uri.parse(createFileCompanionUri(target.fsPath)),
          {
            targetLabel: target.label,
            fileSearchPaths: searchPaths,
          }
        );
        return;
      }

      if (target.kind === "dripdb") {
        const dbUri = vscode.Uri.parse(target.uri);
        const existingDb = sessionRegistry.get(dbUri);
        const attachedCount = existingDb?.session.getAttachedCount?.() ?? 0;
        const currentEngine = existingDb?.session.getEngineKind?.();
        const needsSeparatePanel =
          Boolean(existingDb) &&
          currentEngine === "duckdb" &&
          attachedCount > 0 &&
          target.engine === "native";

        if (needsSeparatePanel) {
          await openAndRun(
            vscode.Uri.parse(
              createRemoteCompanionUri(target.uri, "native", target.name)
            ),
            {
              engineOverride: "native",
              targetLabel: `${target.name} · native`,
            }
          );
        } else {
          await openAndRun(dbUri, {
            engineOverride: target.engine,
            targetLabel: `${target.name} · ${target.engine}`,
          });
        }
        this.remoteSchemaCache.delete(target.uri);
        return;
      }

      const entry =
        target.kind === "openTab"
          ? findRegisteredSessionByKey(target.sessionKey)
          : sessionRegistry.getActive();

      if (!entry) {
        if (target.kind === "openTab") {
          void vscode.window.showWarningMessage(
            `Target DripView tab "${target.label}" is no longer open. Select another target.`
          );
          return;
        }
        await openAndRun(vscode.Uri.parse(SQL_WORKSPACE_SCRATCHPAD_URI), {
          targetLabel: "Workspace Scratchpad",
          fileSearchPaths: searchPaths,
        });
        return;
      }

      // Never co-opt file-bound Custom Editors: route to a dedicated `SQL: <file>` Companion Panel.
      if (entry.kind === "customEditor") {
        const sourceUri = entry.uri ?? entry.session.getSourceUri?.();
        if (!sourceUri) {
          void vscode.window.showWarningMessage(
            "Unable to resolve the active DripView tab URI."
          );
          return;
        }
        const sessionKey = uriSessionKey(sourceUri);
        const label = entry.session.getSourceLabel?.() ?? sourceUri.toString();
        registerBorrowedSession(sessionKey, () =>
          findRegisteredSessionByKey(sessionKey)?.session
        );
        this.borrowedKeys.add(sessionKey);
        await openAndRun(
          vscode.Uri.parse(createTabCompanionUri(sessionKey, label)),
          {
            targetLabel: label,
          }
        );
        return;
      }

      // DB / Scratchpad / existing panel: convert seamlessly in-place.
      const sourceUri = entry.uri ?? entry.session.getSourceUri?.();
      const label =
        entry.session.getSourceLabel?.() ?? sourceUri?.toString() ?? "DripView";
      const engine = entry.session.getEngineKind?.() ?? "duckdb";
      const companion = buildCompanionState(
        doc,
        isRemoteSessionEntry(entry) ? `${label} · ${engine}` : label,
        binding.readOnly,
        binding.multiStatement,
        Boolean(this.resolveWriteCapability(target))
      );
      entry.panel.reveal(vscode.ViewColumn.Beside, true);
      this.trackDrivenSession(docKey, entry);
      if (entry.session.runExternalSql) {
        await entry.session.runExternalSql(sql, {
          companion,
          fileSearchPaths: searchPaths,
          readOnly: binding.readOnly,
          multiStatement: binding.multiStatement,
        });
      } else {
        await entry.session.setCompanionState?.(companion);
        await entry.session.applyTarget({ sql });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`DripView SQL execution failed: ${msg}`);
    }
  }

  dispose(): void {
    if (this.flashTimer !== null) {
      clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }
    if (this.statusFlashTimer !== null) {
      clearTimeout(this.statusFlashTimer);
      this.statusFlashTimer = null;
    }
    for (const key of this.borrowedKeys) {
      unregisterBorrowedSession(key);
    }
    this.borrowedKeys.clear();
    this.drivenSessionsByDoc.clear();
    this.remoteSchemaCache.clear();
    this.remoteSchemaInFlight.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}
