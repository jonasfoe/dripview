import {
  DuckDBDateValue,
  DuckDBTimestampValue,
  type DuckDBConnection,
} from "@duckdb/node-api";
import type { IDataProvider, IQueryResult } from "./dataProvider";
import {
  extractColumns,
  quoteIdent,
  safeJsonStringify,
  sanitizeRows,
} from "./duckdbFormats";
import { readSafeJsRows } from "./duckdbProvider";
import { getSharedDuckDBInstance } from "./duckdbSharedInstance";
import {
  buildWhereClauseSql,
  type ColumnFilter,
  type ColumnInfo,
  type ResultStatusSummary,
  type ResultTabInfo,
  type SortDir,
  type StoredCellImage,
} from "./shared/types";

export type ResultDuckDbType =
  | "BOOLEAN"
  | "BIGINT"
  | "DOUBLE"
  | "DATE"
  | "TIMESTAMP"
  | "VARCHAR";

export const DEFAULT_MAX_RETAINED_RESULTS = 10;

const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

const BOOL_TYPE_RE = /^(?:BOOL|BOOLEAN)$/i;
const INT_TYPE_RE =
  /^(?:TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|YEAR|INT[1248]|U?(?:TINY|SMALL|MEDIUM|BIG)?INT(?:EGER)?|SHORT|LONG)(?:\s*\(.*\))?(?:\s+(?:UNSIGNED|SIGNED))?$/i;
const FLOAT_TYPE_RE =
  /^(?:FLOAT|DOUBLE(?:\s+PRECISION)?|REAL|DECIMAL|NUMERIC|DEC|FIXED|NUMBER)(?:\s*\(.*\))?(?:\s+(?:UNSIGNED|SIGNED))?$/i;
const DATE_TYPE_RE = /^DATE$/i;
const TIMESTAMP_TYPE_RE =
  /^(?:TIMESTAMP|DATETIME)(?:\s*\(\d+\))?(?:\s+(?:WITH|WITHOUT)\s+TIME\s+ZONE)?$/i;

const INTEGER_STR_RE = /^[+-]?\d+$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-]\d{2}):?(\d{2}))?$/i;

export function disambiguateColumnNames(columns: readonly ColumnInfo[]): string[] {
  const used = new Set<string>();
  const out: string[] = [];

  for (let i = 0; i < columns.length; i++) {
    const raw = (columns[i]?.name ?? "").trim();
    const base = raw || `col_${i + 1}`;
    const lowerBase = base.toLowerCase();
    if (!used.has(lowerBase)) {
      used.add(lowerBase);
      out.push(base);
      continue;
    }
    let suffix = 2;
    let candidate = `${base}_${suffix}`;
    while (used.has(candidate.toLowerCase())) {
      suffix++;
      candidate = `${base}_${suffix}`;
    }
    used.add(candidate.toLowerCase());
    out.push(candidate);
  }
  return out;
}

function countSignificantDigits(numStr: string): number {
  const cleaned = numStr
    .trim()
    .replace(/^[+-]/, "")
    .split(/[eE]/)[0]
    .replace(".", "")
    .replace(/^0+/, "")
    .replace(/0+$/, "");
  return cleaned.length;
}

function parseBigIntInRange(value: unknown): bigint | null {
  if (typeof value === "bigint") {
    return value >= INT64_MIN && value <= INT64_MAX ? value : null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
    if (!Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!INTEGER_STR_RE.test(trimmed)) return null;
    try {
      const bi = BigInt(trimmed);
      return bi >= INT64_MIN && bi <= INT64_MAX ? bi : null;
    } catch {
      return null;
    }
  }
  return null;
}

function parseSafeDouble(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    const asStr = value.toString();
    if (countSignificantDigits(asStr) > 15) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (countSignificantDigits(trimmed) > 15) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseDateDays(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return null;
    return Math.floor(ms / 86_400_000);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const m = ISO_DATE_RE.exec(trimmed);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const ms = Date.UTC(year, month - 1, day);
    if (!Number.isFinite(ms)) return null;
    const check = new Date(ms);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    return Math.floor(ms / 86_400_000);
  }
  return null;
}

function parseTimestampMicros(value: unknown): bigint | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return null;
    return BigInt(Math.round(ms)) * 1000n;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    const dateOnly = ISO_DATE_RE.exec(trimmed);
    if (dateOnly) {
      const days = parseDateDays(trimmed);
      return days === null ? null : BigInt(days) * 86_400_000_000n;
    }
    const m = ISO_TS_RE.exec(trimmed);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const min = Number(m[5]);
    const sec = Number(m[6]);
    const frac = (m[7] ?? "").padEnd(6, "0").slice(0, 6);
    const fracMicros = BigInt(frac || "0");
    let ms = Date.UTC(year, month - 1, day, hour, min, sec);
    if (!Number.isFinite(ms)) return null;
    if (m[8] && m[9]) {
      const sign = m[8].startsWith("-") ? -1 : 1;
      const offH = Number(m[8].slice(1));
      const offM = Number(m[9]);
      ms -= sign * (offH * 60 + offM) * 60_000;
    }
    return BigInt(ms) * 1000n + fracMicros;
  }
  return null;
}

function valueToVarchar(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : String(value);
  }
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value).toString("hex")}`;
  }
  try {
    return safeJsonStringify(value);
  } catch {
    return String(value);
  }
}

const FALLBACK_INT_REASON =
  "Stored locally as text (VARCHAR) because values exceed signed 64-bit integer range — exact values preserved; local sort, charts, and Parquet export treat this column as text.";
const FALLBACK_DECIMAL_REASON =
  "Stored locally as text (VARCHAR) to preserve >15 digits of precision — exact values preserved; local sort, charts, and Parquet export treat this column as text.";
const FALLBACK_PARSE_REASON =
  "Stored locally as text (VARCHAR) because values could not be parsed into DuckDB's native type — exact values preserved; local sort, charts, and Parquet export treat this column as text.";

export function inferDuckDbColumnStorage(
  rawType: string,
  rows: readonly unknown[][],
  colIdx: number
): { duckType: ResultDuckDbType; storedAsTextReason?: string } {
  const norm = (rawType || "").trim();

  if (BOOL_TYPE_RE.test(norm)) {
    for (let r = 0; r < rows.length; r++) {
      const v = rows[r]?.[colIdx];
      if (v === null || v === undefined) continue;
      if (typeof v !== "boolean") {
        return { duckType: "VARCHAR", storedAsTextReason: FALLBACK_PARSE_REASON };
      }
    }
    return { duckType: "BOOLEAN" };
  }

  if (INT_TYPE_RE.test(norm)) {
    for (let r = 0; r < rows.length; r++) {
      const v = rows[r]?.[colIdx];
      if (v === null || v === undefined) continue;
      if (parseBigIntInRange(v) === null) {
        return { duckType: "VARCHAR", storedAsTextReason: FALLBACK_INT_REASON };
      }
    }
    return { duckType: "BIGINT" };
  }

  if (FLOAT_TYPE_RE.test(norm)) {
    for (let r = 0; r < rows.length; r++) {
      const v = rows[r]?.[colIdx];
      if (v === null || v === undefined) continue;
      if (parseSafeDouble(v) === null) {
        return { duckType: "VARCHAR", storedAsTextReason: FALLBACK_DECIMAL_REASON };
      }
    }
    return { duckType: "DOUBLE" };
  }

  if (DATE_TYPE_RE.test(norm)) {
    for (let r = 0; r < rows.length; r++) {
      const v = rows[r]?.[colIdx];
      if (v === null || v === undefined) continue;
      if (parseDateDays(v) === null) {
        return { duckType: "VARCHAR", storedAsTextReason: FALLBACK_PARSE_REASON };
      }
    }
    return { duckType: "DATE" };
  }

  if (TIMESTAMP_TYPE_RE.test(norm)) {
    for (let r = 0; r < rows.length; r++) {
      const v = rows[r]?.[colIdx];
      if (v === null || v === undefined) continue;
      if (parseTimestampMicros(v) === null) {
        return { duckType: "VARCHAR", storedAsTextReason: FALLBACK_PARSE_REASON };
      }
    }
    return { duckType: "TIMESTAMP" };
  }

  return { duckType: "VARCHAR" };
}

export function inferDuckDbColumnType(
  rawType: string,
  rows: readonly unknown[][],
  colIdx: number
): ResultDuckDbType {
  return inferDuckDbColumnStorage(rawType, rows, colIdx).duckType;
}

export interface StoredResultEntry {
  id: number;
  resultId: number;
  kind: "rows" | "status";
  statusSummary?: ResultStatusSummary;
  tableName: string;
  qualifiedRef: string;
  label: string;
  sql?: string;
  pinned: boolean;
  isSnapshot: boolean;
  columns: ColumnInfo[];
  internalColNames: string[];
  duckTypes: ResultDuckDbType[];
  totalRows: number;
  truncated: boolean;
  timeMs: number;
  rows: unknown[][];
  cellImages?: Map<string, StoredCellImage>;
  filters?: ColumnFilter[];
  sortColumn?: string;
  sortDir?: SortDir;
}

export class ResultStore {
  private connection: DuckDBConnection | null = null;
  private connectPromise: Promise<DuckDBConnection> | null = null;
  private opChain: Promise<void> = Promise.resolve();
  private readonly entries = new Map<number, StoredResultEntry>();
  private readonly entryOrder: number[] = [];
  private nextEntryId = 1;
  private disposed = false;

  constructor(
    private readonly maxRetained: number = DEFAULT_MAX_RETAINED_RESULTS
  ) {}

  private withConnection<T>(
    fn: (conn: DuckDBConnection) => Promise<T>
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error("ResultStore has been disposed."));
    }
    const run = this.opChain.then(async () => {
      if (this.disposed) {
        throw new Error("ResultStore has been disposed.");
      }
      const conn = await this.ensureConnected();
      return fn(conn);
    });
    this.opChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async ensureConnected(): Promise<DuckDBConnection> {
    if (this.connection) {
      return this.connection;
    }
    if (!this.connectPromise) {
      this.connectPromise = (async () => {
        const inst = await getSharedDuckDBInstance();
        const conn = await inst.connect();
        this.connection = conn;
        return conn;
      })().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  private async dropTableQuietly(
    conn: DuckDBConnection,
    tableName: string
  ): Promise<void> {
    try {
      await conn.run(
        `DROP TABLE IF EXISTS "temp"."main".${quoteIdent(tableName)}`
      );
    } catch {
      /* ignore cleanup errors */
    }
  }

  private removeEntryFromMaps(entryId: number): StoredResultEntry | undefined {
    const entry = this.entries.get(entryId);
    if (!entry) return undefined;
    this.entries.delete(entryId);
    const idx = this.entryOrder.indexOf(entryId);
    if (idx !== -1) {
      this.entryOrder.splice(idx, 1);
    }
    return entry;
  }

  private mapFiltersToInternal(
    entry: StoredResultEntry,
    filters?: readonly ColumnFilter[]
  ): ColumnFilter[] | undefined {
    if (!filters || filters.length === 0) return undefined;
    return filters.map((f) => {
      const idx = entry.columns.findIndex((c) => c.name === f.column);
      if (idx === -1) return f;
      return { ...f, column: entry.internalColNames[idx] };
    });
  }

  private mapSortColToInternal(
    entry: StoredResultEntry,
    sortColumn?: string
  ): string | undefined {
    if (!sortColumn) return undefined;
    const idx = entry.columns.findIndex((c) => c.name === sortColumn);
    return idx === -1 ? sortColumn : entry.internalColNames[idx];
  }

  async materializeResult(opts: {
    resultId: number;
    result: IQueryResult;
    label?: string;
    sql?: string;
    replaceUnpinned?: boolean;
    pinned?: boolean;
    activeEntryId?: number | null;
  }): Promise<StoredResultEntry> {
    return this.withConnection(async (conn) => {
      const entryId = this.nextEntryId++;
      const tableName = `__dv_res_${entryId}`;
      const qualifiedRef = `"temp"."main".${quoteIdent(tableName)}`;
      const rawColumns = opts.result.columns;
      const rows = opts.result.rows;
      const internalColNames = disambiguateColumnNames(rawColumns);
      const storage = rawColumns.map((c, idx) =>
        inferDuckDbColumnStorage(c.type, rows, idx)
      );
      const duckTypes = storage.map((s) => s.duckType);
      const columns: ColumnInfo[] = rawColumns.map((c, idx) => {
        const reason = storage[idx].storedAsTextReason;
        if (reason) {
          return { name: c.name, type: c.type, storedAsTextReason: reason };
        }
        return { name: c.name, type: c.type };
      });

      if (columns.length > 0) {
        const colDefs = internalColNames
          .map((name, idx) => `${quoteIdent(name)} ${duckTypes[idx]}`)
          .join(", ");
        await conn.run(`CREATE TEMP TABLE ${quoteIdent(tableName)} (${colDefs})`);

        if (rows.length > 0) {
          const appender = await conn.createAppender(tableName, "main", "temp");
          try {
            for (let r = 0; r < rows.length; r++) {
              const row = rows[r] ?? [];
              for (let c = 0; c < columns.length; c++) {
                const val = row[c];
                if (val === null || val === undefined) {
                  appender.appendNull();
                  continue;
                }
                const dtype = duckTypes[c];
                switch (dtype) {
                  case "BOOLEAN":
                    appender.appendBoolean(Boolean(val));
                    break;
                  case "BIGINT": {
                    const bi = parseBigIntInRange(val);
                    if (bi === null) appender.appendNull();
                    else appender.appendBigInt(bi);
                    break;
                  }
                  case "DOUBLE": {
                    const n = parseSafeDouble(val);
                    if (n === null) appender.appendNull();
                    else appender.appendDouble(n);
                    break;
                  }
                  case "DATE": {
                    const days = parseDateDays(val);
                    if (days === null) appender.appendNull();
                    else appender.appendDate(new DuckDBDateValue(days));
                    break;
                  }
                  case "TIMESTAMP": {
                    const micros = parseTimestampMicros(val);
                    if (micros === null) appender.appendNull();
                    else
                      appender.appendTimestamp(
                        new DuckDBTimestampValue(micros)
                      );
                    break;
                  }
                  default:
                    appender.appendVarchar(valueToVarchar(val));
                    break;
                }
              }
              appender.endRow();
            }
            appender.flushSync();
          } finally {
            try {
              appender.closeSync();
            } catch {
              /* ignore close errors */
            }
          }
        }
      }

      const entry: StoredResultEntry = {
        id: entryId,
        resultId: opts.resultId,
        kind: "rows",
        tableName,
        qualifiedRef,
        label: opts.label || `Result ${entryId}`,
        sql: opts.sql,
        pinned: Boolean(opts.pinned),
        isSnapshot: false,
        columns,
        internalColNames,
        duckTypes,
        totalRows: rows.length,
        truncated: Boolean(opts.result.truncated),
        timeMs: opts.result.timeMs,
        rows,
        cellImages: opts.result.cellImages,
      };

      if (opts.replaceUnpinned !== false) {
        const toDrop: StoredResultEntry[] = [];
        for (const id of [...this.entryOrder]) {
          const existing = this.entries.get(id);
          if (existing && !existing.pinned && !existing.isSnapshot) {
            this.removeEntryFromMaps(id);
            toDrop.push(existing);
          }
        }
        for (const old of toDrop) {
          if (old.columns.length > 0) {
            await this.dropTableQuietly(conn, old.tableName);
          }
        }
      }

      this.entries.set(entryId, entry);
      this.entryOrder.push(entryId);

      // Evict oldest unpinned, non-snapshot, non-active entries if over cap.
      await this.evictOverCap(conn, entryId, opts.activeEntryId);

      return entry;
    });
  }

  getEntry(entryId: number): StoredResultEntry | undefined {
    return this.entries.get(entryId);
  }

  getEntryByResultId(resultId: number): StoredResultEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.resultId === resultId) return entry;
    }
    return undefined;
  }

  getAllEntries(): StoredResultEntry[] {
    const out: StoredResultEntry[] = [];
    for (const id of this.entryOrder) {
      const entry = this.entries.get(id);
      if (entry) out.push(entry);
    }
    return out;
  }

  listTabInfos(activeEntryId: number | null): ResultTabInfo[] {
    return this.getAllEntries().map((entry) => ({
      id: entry.id,
      label: entry.label,
      pinned: entry.pinned,
      rowCount: entry.totalRows,
      ...(entry.truncated ? { truncated: true } : {}),
      active: entry.id === activeEntryId,
      ...(entry.isSnapshot ? { isSnapshot: true } : {}),
      ...(entry.kind === "status"
        ? { kind: "status" as const, statusSummary: entry.statusSummary }
        : {}),
    }));
  }

  private async evictOverCap(
    conn: DuckDBConnection | null,
    keepId: number,
    activeEntryId?: number | null
  ): Promise<void> {
    while (this.entryOrder.length > this.maxRetained) {
      const evictId = this.entryOrder.find((id) => {
        if (id === keepId || id === activeEntryId) return false;
        const cand = this.entries.get(id);
        return Boolean(cand && !cand.pinned && !cand.isSnapshot);
      });
      if (evictId === undefined) break;
      const evicted = this.removeEntryFromMaps(evictId);
      if (evicted && evicted.kind === "rows" && evicted.columns.length > 0 && conn) {
        await this.dropTableQuietly(conn, evicted.tableName);
      }
    }
  }

  async materializeStatusEntry(opts: {
    resultId: number;
    status: ResultStatusSummary;
    label?: string;
    sql?: string;
    replaceUnpinned?: boolean;
    pinned?: boolean;
    activeEntryId?: number | null;
  }): Promise<StoredResultEntry> {
    const run = this.opChain.then(async () => {
      if (this.disposed) {
        throw new Error("ResultStore has been disposed.");
      }
      const entryId = this.nextEntryId++;
      const entry: StoredResultEntry = {
        id: entryId,
        resultId: opts.resultId,
        kind: "status",
        statusSummary: opts.status,
        tableName: "",
        qualifiedRef: "",
        label:
          opts.label ||
          (opts.status.command && opts.status.command !== "OK"
            ? opts.status.command
            : `Status ${entryId}`),
        sql: opts.sql,
        pinned: Boolean(opts.pinned),
        isSnapshot: false,
        columns: [],
        internalColNames: [],
        duckTypes: [],
        totalRows: opts.status.affectedRows,
        truncated: false,
        timeMs: opts.status.timeMs,
        rows: [],
      };
      const conn = this.connection;
      if (opts.replaceUnpinned !== false) {
        const toDrop: StoredResultEntry[] = [];
        for (const id of [...this.entryOrder]) {
          const existing = this.entries.get(id);
          if (existing && !existing.pinned && !existing.isSnapshot) {
            this.removeEntryFromMaps(id);
            toDrop.push(existing);
          }
        }
        if (conn) {
          for (const old of toDrop) {
            if (old.kind === "rows" && old.columns.length > 0 && old.tableName) {
              await this.dropTableQuietly(conn, old.tableName);
            }
          }
        }
      }
      this.entries.set(entryId, entry);
      this.entryOrder.push(entryId);
      await this.evictOverCap(conn, entryId, opts.activeEntryId);
      return entry;
    });
    this.opChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async clearUnpinned(): Promise<void> {
    const toDrop: StoredResultEntry[] = [];
    for (const id of [...this.entryOrder]) {
      const existing = this.entries.get(id);
      if (existing && !existing.pinned && !existing.isSnapshot) {
        this.removeEntryFromMaps(id);
        toDrop.push(existing);
      }
    }
    if (toDrop.length === 0 || !this.connection || this.disposed) {
      return;
    }
    await this.withConnection(async (conn) => {
      for (const old of toDrop) {
        if (old.kind === "rows" && old.columns.length > 0 && old.tableName) {
          await this.dropTableQuietly(conn, old.tableName);
        }
      }
    });
  }

  setPinned(entryId: number, pinned: boolean): StoredResultEntry | undefined {
    const entry = this.entries.get(entryId);
    if (!entry) return undefined;
    entry.pinned = pinned;
    return entry;
  }

  async markSnapshot(entryId: number): Promise<StoredResultEntry | undefined> {
    const target = this.entries.get(entryId);
    if (!target) return undefined;
    for (const entry of this.entries.values()) {
      if (entry.id !== entryId && entry.isSnapshot) {
        entry.isSnapshot = false;
      }
    }
    target.isSnapshot = true;
    return target;
  }

  async closeEntry(
    entryId: number
  ): Promise<{ closed: boolean; nextEntry: StoredResultEntry | null }> {
    const entry = this.removeEntryFromMaps(entryId);
    if (!entry) {
      return { closed: false, nextEntry: null };
    }
    if (entry.columns.length > 0 && this.connection && !this.disposed) {
      await this.withConnection(async (conn) => {
        await this.dropTableQuietly(conn, entry.tableName);
      });
    }
    const nextId =
      this.entryOrder.length > 0
        ? this.entryOrder[this.entryOrder.length - 1]
        : undefined;
    return {
      closed: true,
      nextEntry: nextId !== undefined ? (this.entries.get(nextId) ?? null) : null,
    };
  }

  async runQuery(sql: string, maxRows?: number): Promise<IQueryResult> {
    return this.withConnection(async (conn) => {
      const start = performance.now();
      const reader =
        maxRows !== undefined
          ? await conn.runAndReadUntil(sql, maxRows + 1)
          : await conn.runAndReadAll(sql);
      const timeMs = Math.round(performance.now() - start);
      const columns = extractColumns(reader);
      const rawRows = readSafeJsRows(reader);
      const truncated = maxRows !== undefined && rawRows.length > maxRows;
      const sliced = truncated ? rawRows.slice(0, maxRows) : rawRows;
      const rows = sanitizeRows(sliced);
      return {
        columns,
        rows,
        totalRows: sliced.length,
        truncated: truncated || undefined,
        timeMs,
      };
    });
  }

  async queryEntry(
    entryId: number,
    opts?: {
      filters?: ColumnFilter[];
      sortColumn?: string;
      sortDir?: SortDir;
      maxRows?: number;
    }
  ): Promise<IQueryResult> {
    const entry = this.entries.get(entryId);
    if (!entry) {
      throw new Error(`Result tab ${entryId} is no longer available.`);
    }
    const internalFilters = this.mapFiltersToInternal(entry, opts?.filters);
    const whereSql = buildWhereClauseSql(internalFilters, { dialect: "duckdb" });
    const internalSort = this.mapSortColToInternal(entry, opts?.sortColumn);
    const orderSql = internalSort
      ? ` ORDER BY ${quoteIdent(internalSort)} ${opts?.sortDir === "DESC" ? "DESC" : "ASC"}`
      : "";
    const selectList = entry.internalColNames.map(quoteIdent).join(", ");
    const sql = `SELECT ${selectList} FROM ${entry.qualifiedRef}${whereSql ? ` ${whereSql}` : ""}${orderSql}`;
    const res = await this.runQuery(sql, opts?.maxRows);
    return {
      ...res,
      columns: entry.columns,
      truncated: Boolean(entry.truncated || res.truncated),
    };
  }

  buildChartBaseSql(entryId: number): string | null {
    const entry = this.entries.get(entryId);
    if (!entry || entry.columns.length === 0) return null;
    const selectList = entry.internalColNames.map(quoteIdent).join(", ");
    return `SELECT ${selectList} FROM ${entry.qualifiedRef}`;
  }

  async exportEntry(
    entryId: number,
    opts: {
      format: "csv" | "parquet" | "json";
      destPath: string;
      filters?: ColumnFilter[];
      sortColumn?: string;
      sortDir?: SortDir;
    }
  ): Promise<void> {
    const entry = this.entries.get(entryId);
    if (!entry) {
      throw new Error(`Result tab ${entryId} is no longer available.`);
    }
    const internalFilters = this.mapFiltersToInternal(entry, opts.filters);
    const whereSql = buildWhereClauseSql(internalFilters, { dialect: "duckdb" });
    const internalSort = this.mapSortColToInternal(entry, opts.sortColumn);
    const orderSql = internalSort
      ? ` ORDER BY ${quoteIdent(internalSort)} ${opts.sortDir === "DESC" ? "DESC" : "ASC"}`
      : "";
    const selectList = entry.internalColNames.map(quoteIdent).join(", ");
    const innerSql = `SELECT ${selectList} FROM ${entry.qualifiedRef}${whereSql ? ` ${whereSql}` : ""}${orderSql}`;
    const escapedPath = opts.destPath.replace(/'/g, "''");
    await this.withConnection(async (conn) => {
      await conn.run(
        `COPY (\n${innerSql}\n) TO '${escapedPath}' (FORMAT '${opts.format}')`
      );
    });
  }

  asDiffProvider(): IDataProvider {
    const store = this;
    return {
      sourceLabel: "Result Store",
      sourceTooltip: "Internal DuckDB result snapshot store",
      engineKind: "duckdb",
      canAttachFiles: false,
      connect: async () => {},
      reconnect: async () => {},
      getSchema: async () => ({ tables: [] }),
      getTableData: async () => {
        throw new Error("getTableData is not supported on ResultStore.");
      },
      runQuery: (sql, maxRows) => store.runQuery(sql, maxRows),
      attachFile: async () => {
        throw new Error("attachFile is not supported on ResultStore.");
      },
      attachDatabase: async () => {
        throw new Error("attachDatabase is not supported on ResultStore.");
      },
      attachRemoteDatabase: async () => {
        throw new Error(
          "attachRemoteDatabase is not supported on ResultStore."
        );
      },
      dispose: () => {
        // Non-owning wrapper.
      },
    };
  }

  async clearAll(): Promise<void> {
    const all = this.getAllEntries();
    this.entries.clear();
    this.entryOrder.length = 0;
    if (this.connection && !this.disposed) {
      await this.withConnection(async (conn) => {
        for (const entry of all) {
          if (entry.columns.length > 0) {
            await this.dropTableQuietly(conn, entry.tableName);
          }
        }
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.entries.clear();
    this.entryOrder.length = 0;
    const conn = this.connection;
    this.connection = null;
    this.connectPromise = null;
    if (conn) {
      try {
        conn.disconnectSync();
      } catch {
        /* already closed */
      }
    }
  }
}
