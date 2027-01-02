import type {
  CancellationTokenLike,
  ExecuteUserSqlOptions,
  ExecuteUserSqlResult,
  IDataProvider,
  IQueryResult,
  RemoteWhereFilter,
  RunQueryOptions,
} from "../dataProvider";
import type { SessionTargetLike } from "../sessionRegistry";
import {
  buildFallbackDiagramData,
  type ColumnFilter,
  type DatasetStateMsg,
  type DeepLinkTarget,
  type DiagramSchemaData,
  type SchemaInfo,
  type SortDir,
} from "../shared/types";

const borrowedGetters = new Map<string, () => SessionTargetLike | undefined>();

export function registerBorrowedSession(
  sessionKey: string,
  getter: () => SessionTargetLike | undefined
): void {
  borrowedGetters.set(sessionKey, getter);
}

export function unregisterBorrowedSession(sessionKey: string): void {
  borrowedGetters.delete(sessionKey);
}

export function resolveBorrowedSession(
  sessionKey: string
): SessionTargetLike | undefined {
  return borrowedGetters.get(sessionKey)?.();
}

function isDataProvider(value: unknown): value is IDataProvider {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as IDataProvider).runQuery === "function" &&
    typeof (value as IDataProvider).getSchema === "function"
  );
}

/**
 * Non-owning `IDataProvider` proxy backed by an already-open DripView session
 * (e.g., a file-bound Custom Editor tab). Never disposes or mutates the source tab.
 */
export class BorrowedSessionProvider implements IDataProvider {
  public readonly sourceLabel: string;
  public readonly sourceTooltip: string;
  public readonly canAttachFiles = false;

  constructor(
    private readonly sessionKey: string,
    label: string
  ) {
    this.sourceLabel = label;
    this.sourceTooltip = `Querying open tab: ${label}`;
  }

  private requireProvider(): IDataProvider {
    const session = resolveBorrowedSession(this.sessionKey);
    const provider = session?.getProvider?.();
    if (!isDataProvider(provider)) {
      throw new Error(
        `Source DripView tab "${this.sourceLabel}" was closed — reopen it or select another SQL target.`
      );
    }
    return provider;
  }

  get engineKind(): "duckdb" | "native" {
    const session = resolveBorrowedSession(this.sessionKey);
    const provider = session?.getProvider?.();
    return isDataProvider(provider) ? provider.engineKind : "duckdb";
  }

  get dialect(): "mysql" | "postgres" | undefined {
    const session = resolveBorrowedSession(this.sessionKey);
    const provider = session?.getProvider?.();
    return isDataProvider(provider) ? provider.dialect : undefined;
  }

  async connect(): Promise<void> {
    this.requireProvider();
  }

  async reconnect(): Promise<void> {
    this.requireProvider();
  }

  async getSchema(opts?: { lazyCounts?: boolean }): Promise<SchemaInfo> {
    return this.requireProvider().getSchema(opts);
  }

  async getDiagramMetadata(schema: SchemaInfo): Promise<DiagramSchemaData> {
    const p = this.requireProvider();
    if (p.getDiagramMetadata) {
      return p.getDiagramMetadata(schema);
    }
    return buildFallbackDiagramData(schema);
  }

  async getTableData(
    table: string,
    page: number,
    sortCol?: string,
    sortDirection?: SortDir,
    where?: RemoteWhereFilter,
    pageSize?: number,
    isStale?: () => boolean,
    filters?: readonly ColumnFilter[]
  ): Promise<IQueryResult> {
    return this.requireProvider().getTableData(
      table,
      page,
      sortCol,
      sortDirection,
      where,
      pageSize,
      isStale,
      filters
    );
  }

  async describeTable(table: string): Promise<IQueryResult> {
    const p = this.requireProvider();
    if (!p.describeTable) {
      throw new Error("Describe table is unavailable for this source tab.");
    }
    return p.describeTable(table);
  }

  async countTableRows(table: string): Promise<number> {
    const p = this.requireProvider();
    if (!p.countTableRows) {
      throw new Error("Row counting is unavailable for this source tab.");
    }
    return p.countTableRows(table);
  }

  resolveDeepLinkTable(
    target: Pick<DeepLinkTarget, "table" | "archivePath">,
    tableNames: readonly string[]
  ): string | undefined {
    const session = resolveBorrowedSession(this.sessionKey);
    const p = session?.getProvider?.();
    if (isDataProvider(p) && p.resolveDeepLinkTable) {
      return p.resolveDeepLinkTable(target, tableNames);
    }
    return target.table;
  }

  getDatasetState(): Omit<DatasetStateMsg, "type"> | undefined {
    const session = resolveBorrowedSession(this.sessionKey);
    const p = session?.getProvider?.();
    return isDataProvider(p) ? p.getDatasetState?.() : undefined;
  }

  async runQuery(
    sql: string,
    maxRows?: number,
    opts?: RunQueryOptions
  ): Promise<IQueryResult> {
    return this.requireProvider().runQuery(sql, maxRows, opts);
  }

  async executeUserSql(
    sql: string,
    opts: ExecuteUserSqlOptions,
    token?: CancellationTokenLike
  ): Promise<ExecuteUserSqlResult> {
    const p = this.requireProvider();
    if (p.executeUserSql) {
      return p.executeUserSql(sql, opts, token);
    }
    const res = await p.runQuery(sql, opts.maxRows);
    return {
      entries: [
        {
          kind: "rows",
          columns: res.columns,
          rows: res.rows,
          totalRows: res.totalRows,
          ...(res.truncated ? { truncated: true } : {}),
          timeMs: res.timeMs,
        },
      ],
      totalTimeMs: res.timeMs,
    };
  }

  interrupt(): void {
    const session = resolveBorrowedSession(this.sessionKey);
    const p = session?.getProvider?.();
    if (isDataProvider(p)) {
      p.interrupt?.();
    }
  }

  async attachFile(): Promise<string> {
    throw new Error(
      `Attach files in the "${this.sourceLabel}" viewer tab or switch your SQL target to a Workspace Scratchpad.`
    );
  }

  async attachDatabase(): Promise<string> {
    throw new Error(
      `Attach databases in the "${this.sourceLabel}" viewer tab or switch your SQL target to a Workspace Scratchpad.`
    );
  }

  async attachRemoteDatabase(): Promise<string> {
    throw new Error(
      `Attach remote databases in the "${this.sourceLabel}" viewer tab or switch your SQL target to a Workspace Scratchpad.`
    );
  }

  dispose(): void {
    // Non-owning proxy: never dispose the borrowed source tab's provider.
  }
}
