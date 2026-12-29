import { unwrapDuckDbProvider } from "./connectionResolver";
import {
  CoreDiffController,
  type ActiveDiffState,
  type CoreDiffHost,
} from "./coreDiff";
import {
  pairGitDiffTables,
  pickInitialDiffTable,
  scanPairedDiffTableChanges,
} from "./duckdbDiff";
import { isSqliteFile } from "./duckdbFormats";
import { DuckDBProvider } from "./duckdbProvider";
import type { SchemaInfo } from "./shared/types";

export type { ActiveDiffState, CoreDiffHost };
export type SessionDiffHost = CoreDiffHost;

export interface GitDiffSessionConfig {
  workingFilePath: string;
  baseTempPath: string;
  baseRef: string;
  baseDisplayRef: string;
  cleanupBase: () => void;
  rematerializeBase?: () => Promise<void>;
}

export function isLocalDatabasePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith(".duckdb") ||
    lower.endsWith(".ddb") ||
    lower.endsWith(".db") ||
    lower.endsWith(".sqlite") ||
    lower.endsWith(".sqlite3") ||
    isSqliteFile(filePath)
  );
}

export class SessionDiffController extends CoreDiffController {
  private gitDiffBaseAlias: string | null = null;

  constructor(host: SessionDiffHost) {
    super(host);
  }

  get baseAlias(): string | null {
    return this.gitDiffBaseAlias;
  }

  override clearAll(): void {
    super.clearAll();
    this.gitDiffBaseAlias = null;
  }

  clearForSwitchOrRefresh(): void {
    this.activeDiff = null;
    this.gitDiffBaseAlias = null;
    this.activeCacheTable = null;
  }

  captureGitRefreshState(): {
    activeTable?: string;
    keyColumns: string[];
    onlyChanges: boolean;
    wasAuto: boolean;
  } | null {
    if (this.activeDiff?.mode !== "duckdb") {
      return null;
    }
    return {
      activeTable: this.activeDiff.activeTable,
      keyColumns: this.activeDiff.keyColumns,
      onlyChanges: this.activeDiff.onlyChanges,
      wasAuto:
        this.activeDiff.keyColumns.length > 0 &&
        this.activeDiff.keyColumns.join("\0") ===
          this.activeDiff.autoKeyColumns.join("\0"),
    };
  }

  async attachGitBase(
    provider: DuckDBProvider,
    cfg: GitDiffSessionConfig
  ): Promise<string> {
    const baseAlias = isLocalDatabasePath(cfg.baseTempPath)
      ? await provider.attachDatabase(cfg.baseTempPath, "git_base")
      : await provider.attachFile(cfg.baseTempPath, "git_base");
    this.gitDiffBaseAlias = baseAlias;
    return baseAlias;
  }

  async initializeGitDiff(
    provider: DuckDBProvider,
    cfg: GitDiffSessionConfig,
    isStale: () => boolean
  ): Promise<SchemaInfo | null> {
    const baseAlias = await this.attachGitBase(provider, cfg);
    if (isStale()) return null;
    const schema = await provider.getSchema({ lazyCounts: true });
    if (isStale()) return null;

    const rawPaired = pairGitDiffTables(schema.tables, baseAlias);
    const paired = await scanPairedDiffTableChanges(
      (sql, maxRows) => provider.runQuery(sql, maxRows),
      rawPaired
    );
    if (isStale()) return null;

    const firstTarget = pickInitialDiffTable(paired);
    if (firstTarget) {
      const computed = await this.computeDuckDbDiffForPair(
        {
          kind: "git",
          leftRel: firstTarget.leftRel,
          rightRel: firstTarget.rightRel,
          snapshotLabel: cfg.baseDisplayRef,
          currentLabel: "Working Tree",
          autoDetectKey: true,
          onlyChanges: true,
          tables: paired,
          activeTable: firstTarget.name,
        },
        provider
      );
      if (isStale()) {
        await this.dropActiveCacheTable(provider);
        return null;
      }
      this.syncTableCount(computed);
      this.activeDiff = computed;
    }
    return schema;
  }

  async refreshGitDiff(
    provider: DuckDBProvider,
    cfg: GitDiffSessionConfig,
    schema: SchemaInfo,
    prevGitDiff: {
      activeTable?: string;
      keyColumns: string[];
      onlyChanges: boolean;
      wasAuto: boolean;
    } | null,
    isStale: () => boolean
  ): Promise<void> {
    if (!this.gitDiffBaseAlias) return;
    const rawPaired = pairGitDiffTables(schema.tables, this.gitDiffBaseAlias);
    const paired = await scanPairedDiffTableChanges(
      (sql, maxRows) => provider.runQuery(sql, maxRows),
      rawPaired
    );
    if (isStale()) return;

    const target =
      (prevGitDiff?.activeTable &&
        paired.find((t) => t.name === prevGitDiff.activeTable)) ||
      pickInitialDiffTable(paired);
    if (!target) return;

    const computed = await this.computeDuckDbDiffForPair(
      {
        kind: "git",
        leftRel: target.leftRel,
        rightRel: target.rightRel,
        snapshotLabel: cfg.baseDisplayRef,
        currentLabel: "Working Tree",
        keyColumns:
          prevGitDiff && !prevGitDiff.wasAuto
            ? prevGitDiff.keyColumns
            : undefined,
        autoDetectKey: !prevGitDiff || prevGitDiff.wasAuto,
        onlyChanges: prevGitDiff?.onlyChanges ?? true,
        tables: paired,
        activeTable: target.name,
      },
      provider
    );
    if (isStale()) {
      await this.dropActiveCacheTable(provider);
      return;
    }
    this.syncTableCount(computed);
    this.activeDiff = computed;
    await this.postDiffPage(0);
  }
}

export function canDropDuckDbDiffCache(
  provider: Parameters<typeof unwrapDuckDbProvider>[0]
): boolean {
  const duck = unwrapDuckDbProvider(provider);
  return Boolean(duck && duck.isConnectionOpen());
}
