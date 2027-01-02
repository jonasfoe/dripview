import * as net from "net";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { RemoteConnectionParams, RemoteSslMode } from "./dataProvider";
import { escapeSqlLiteral, quoteIdent } from "./duckdbFormats";

export class DuckDBTlsPolicyError extends Error {
  readonly allowNativeFallback: boolean;

  constructor(message: string, allowNativeFallback: boolean) {
    super(message);
    this.name = "DuckDBTlsPolicyError";
    this.allowNativeFallback = allowNativeFallback;
  }
}

export type DuckDBRemoteTlsResolution =
  | {
      supported: true;
      sslMode: RemoteSslMode;
      secretClauses: string[];
    }
  | {
      supported: false;
      sslMode: string;
      reason: string;
      /**
       * True when `sslMode` is a valid DripDB policy that DripDB's native
       * driver enforces (safe to route to `RemoteDbProvider` in `auto` mode).
       * False for unknown/invalid TLS modes, which must fail closed everywhere.
       */
      allowNativeFallback: boolean;
    };

/**
 * Map DripDB's TLS policy (`ssl` / `sslCertFingerprint256`) onto DuckDB's
 * `mysql` / `postgres` `CREATE SECRET` parameters, failing closed whenever the
 * DuckDB extension cannot faithfully enforce the requested security level.
 */
export function resolveDuckDBRemoteTlsConfig(
  params: Pick<RemoteConnectionParams, "dialect"> & {
    ssl?: RemoteSslMode | string | null;
    sslCertFingerprint256?: string;
  }
): DuckDBRemoteTlsResolution {
  const isPg = params.dialect === "postgres";
  const dialectLabel = isPg ? "PostgreSQL" : "MySQL";
  const extLabel = isPg ? "postgres" : "mysql";
  const rawSsl = params.ssl ?? "require";

  if (
    rawSsl !== "require" &&
    rawSsl !== "pin-cert" &&
    rawSsl !== "skip-verify" &&
    rawSsl !== "disable"
  ) {
    return {
      supported: false,
      sslMode: String(rawSsl),
      reason: `Unsupported TLS mode '${String(rawSsl)}' for ${dialectLabel} connection. Refusing to connect without a recognized TLS policy.`,
      allowNativeFallback: false,
    };
  }

  if (rawSsl === "pin-cert") {
    return {
      supported: false,
      sslMode: "pin-cert",
      reason: `DuckDB's '${extLabel}' extension cannot enforce leaf SHA-256 certificate pinning (ssl='pin-cert'). Refusing to downgrade TLS; use DripView's native DripDB engine ('auto' or 'native') for pinned connections.`,
      allowNativeFallback: true,
    };
  }

  if (isPg) {
    if (rawSsl === "disable") {
      return {
        supported: true,
        sslMode: "disable",
        secretClauses: ["SSLMODE 'disable'"],
      };
    }
    if (rawSsl === "skip-verify") {
      return {
        supported: true,
        sslMode: "skip-verify",
        secretClauses: ["SSLMODE 'require'"],
      };
    }
    return {
      supported: true,
      sslMode: "require",
      secretClauses: ["SSLMODE 'verify-full'", "SSLROOTCERT 'system'"],
    };
  }

  // MySQL (`mysql_scanner` / MariaDB Connector/C):
  // `mysql_scanner` sets `MYSQL_OPT_SSL_VERIFY_SERVER_CERT = 1` for
  // `SSL_MODE 'required'` (as well as `verify_ca`/`verify_identity`), which
  // causes remote `caching_sha2_password` servers using self-signed certs or
  // internal CAs to fail with `self-signed certificate in certificate chain`.
  // `SSL_MODE 'preferred'` leaves `MYSQL_OPT_SSL_VERIFY_SERVER_CERT = 0` so TLS
  // is negotiated without peer cert/hostname verification; paired with
  // `verifyMysqlServerSupportsTls` in `attachRemoteWithSecret`, non-TLS servers
  // fail closed before any credentials are sent. Meanwhile `verify_ca` /
  // `verify_identity` do not verify against OS roots without `ssl_ca` and do
  // not enforce hostname matching even when `ssl_ca` is supplied, so we refuse
  // `require` in DuckDB ATTACH rather than silently downgrading strict TLS.
  if (rawSsl === "disable") {
    return {
      supported: true,
      sslMode: "disable",
      secretClauses: ["SSL_MODE 'disabled'"],
    };
  }
  if (rawSsl === "skip-verify") {
    return {
      supported: true,
      sslMode: "skip-verify",
      secretClauses: ["SSL_MODE 'preferred'"],
    };
  }
  return {
    supported: false,
    sslMode: "require",
    reason:
      "DuckDB's 'mysql' extension cannot enforce strict CA and hostname verification (ssl='require'). Refusing to downgrade TLS; use DripView's native DripDB engine ('auto' or 'native'), or change the connection's TLS mode in DripDB if you explicitly intend to attach it in DuckDB.",
    allowNativeFallback: true,
  };
}

export type DuckDBExtensionName =
  | "nanoarrow"
  | "vortex"
  | "spatial"
  | "sqlite"
  | "excel"
  | "zipfs"
  | "delta"
  | "iceberg"
  | "lance"
  | "httpfs"
  | "motherduck"
  | "mysql"
  | "postgres";

const EXTENSION_SPECS: Record<
  DuckDBExtensionName,
  { installSql: string; errorPrefix: string }
> = {
  nanoarrow: {
    installSql: "INSTALL nanoarrow FROM community",
    errorPrefix:
      "Failed to load DuckDB 'nanoarrow' extension for Arrow/Feather files (first open requires internet access to download it)",
  },
  vortex: {
    installSql: "INSTALL vortex",
    errorPrefix:
      "Failed to load DuckDB 'vortex' extension for Vortex (.vortex) files (first open requires internet access to download it; prebuilt binaries are available on Linux, Apple Silicon macOS, and Windows x64)",
  },
  spatial: {
    installSql: "INSTALL spatial",
    errorPrefix:
      "Failed to load DuckDB 'spatial' extension for geospatial CRS definitions (first open requires internet access to download it)",
  },
  sqlite: {
    installSql: "INSTALL sqlite",
    errorPrefix:
      "Failed to load DuckDB 'sqlite' extension for SQLite files (first open requires internet access to download it)",
  },
  excel: {
    installSql: "INSTALL excel",
    errorPrefix:
      "Failed to load DuckDB 'excel' extension for XLSX files (first open requires internet access to download it)",
  },
  zipfs: {
    installSql: "INSTALL zipfs FROM community",
    errorPrefix:
      "Failed to load DuckDB 'zipfs' extension for .mzpeak, .tacozip, and .zip container files (first open requires internet access to download it)",
  },
  delta: {
    installSql: "INSTALL delta",
    errorPrefix:
      "Failed to load DuckDB 'delta' extension for Delta Lake folders (first open requires internet access to download it)",
  },
  iceberg: {
    installSql: "INSTALL iceberg",
    errorPrefix:
      "Failed to load DuckDB 'iceberg' extension for Apache Iceberg folders (first open requires internet access to download it)",
  },
  lance: {
    installSql: "INSTALL lance",
    errorPrefix:
      "Failed to load DuckDB 'lance' extension for Lance datasets (first open requires internet access to download it)",
  },
  httpfs: {
    installSql: "INSTALL httpfs",
    errorPrefix:
      "Failed to load DuckDB 'httpfs' extension for remote HTTP/S3/Hugging Face datasets (first open requires internet access to download it)",
  },
  motherduck: {
    installSql: "INSTALL motherduck",
    errorPrefix:
      "Failed to load DuckDB 'motherduck' extension for MotherDuck (md:) databases (first open requires internet access to download it)",
  },
  mysql: {
    installSql: "INSTALL mysql",
    errorPrefix:
      "Failed to load DuckDB 'mysql' extension (first open requires internet access to download it)",
  },
  postgres: {
    installSql: "INSTALL postgres",
    errorPrefix:
      "Failed to load DuckDB 'postgres' extension (first open requires internet access to download it)",
  },
};

const inFlightByLoadedSet = new WeakMap<
  Set<DuckDBExtensionName>,
  Map<DuckDBExtensionName, Promise<void>>
>();

export async function ensureDuckDBExtension(
  conn: DuckDBConnection,
  loaded: Set<DuckDBExtensionName>,
  ext: DuckDBExtensionName
): Promise<void> {
  if (loaded.has(ext)) return;
  let inFlight = inFlightByLoadedSet.get(loaded);
  if (!inFlight) {
    inFlight = new Map();
    inFlightByLoadedSet.set(loaded, inFlight);
  }
  const existing = inFlight.get(ext);
  if (existing) {
    await existing;
    if (loaded.has(ext)) return;
  }

  const spec = EXTENSION_SPECS[ext];
  const loadPromise = (async () => {
    try {
      await conn.run(`LOAD ${ext}`);
      loaded.add(ext);
      return;
    } catch {
      // Not yet installed locally — try installing from DuckDB extensions.
    }
    try {
      await conn.run(spec.installSql);
      await conn.run(`LOAD ${ext}`);
      loaded.add(ext);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`${spec.errorPrefix}: ${detail}`);
    }
  })().finally(() => {
    inFlight!.delete(ext);
  });
  inFlight.set(ext, loadPromise);
  await loadPromise;
}

export function isUnknownCrsError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /unrecognized coordinate system|ignore_unknown_crs/i.test(msg);
}

/**
 * Execute a Parquet/GeoParquet read operation and gracefully handle unknown CRS
 * errors (e.g. `EPSG:4326`) by first attempting to load DuckDB's `spatial`
 * extension, and falling back to `SET ignore_unknown_crs = true` if offline or
 * still unrecognized.
 */
export async function runWithGeoCrsFallback<T>(
  conn: DuckDBConnection,
  loadedExtensions: Set<DuckDBExtensionName>,
  fn: () => Promise<T>
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isUnknownCrsError(err)) {
      throw err;
    }
    try {
      await ensureDuckDBExtension(conn, loadedExtensions, "spatial");
      return await fn();
    } catch (retryErr) {
      if (!isUnknownCrsError(retryErr) && retryErr === err) {
        throw retryErr;
      }
      await conn.run("SET ignore_unknown_crs = true");
      return await fn();
    }
  }
}

const MYSQL_CLIENT_SSL = 0x0800;

/**
 * Probe the initial MySQL v10 handshake greeting packet (before sending any
 * credentials) and verify the server advertises `CLIENT_SSL` (`0x0800`).
 * Used when `ssl='skip-verify'` maps to `SSL_MODE 'preferred'` so non-TLS
 * servers fail closed rather than falling back to plaintext authentication.
 */
export function verifyMysqlServerSupportsTls(
  host: string,
  port: number,
  timeoutMs = 5000
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const socket = net.createConnection({
      host,
      port,
      autoSelectFamily: true,
    });

    const cleanup = () => {
      socket.setTimeout(0);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("timeout", onTimeout);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onClose);
      socket.destroy();
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;

      const payloadLen =
        buffer[0] | (buffer[1] << 8) | (buffer[2] << 16);
      if (payloadLen === 0 || payloadLen > 65536) {
        finishErr(
          new Error(
            `Failed to verify MySQL server TLS support: invalid handshake packet length (${payloadLen}).`
          )
        );
        return;
      }

      if (buffer.length < 4 + payloadLen) return;
      const payload = buffer.subarray(4, 4 + payloadLen);

      if (payload[0] === 0xff) {
        const msgOffset =
          payload.length > 3 && payload[3] === 0x23 ? 9 : 3;
        const serverMsg = payload
          .subarray(Math.min(msgOffset, payload.length))
          .toString("utf8")
          .trim();
        finishErr(
          new Error(
            serverMsg ||
              "Failed to verify MySQL server TLS support: server returned an error packet."
          )
        );
        return;
      }

      if (payload[0] !== 10) {
        finishErr(
          new Error(
            `Failed to verify MySQL server TLS support: unexpected handshake protocol version ${payload[0]}.`
          )
        );
        return;
      }

      const nulIdx = payload.indexOf(0, 1);
      const capOffset = nulIdx + 14;
      if (nulIdx === -1 || payload.length < capOffset + 2) {
        finishErr(
          new Error(
            "Failed to verify MySQL server TLS support: truncated handshake greeting packet."
          )
        );
        return;
      }

      const capLow = payload.readUInt16LE(capOffset);
      if ((capLow & MYSQL_CLIENT_SSL) === 0) {
        finishErr(
          new Error(
            "TLS/SSL error: SSL is required, but the server does not support it (ssl='skip-verify')."
          )
        );
        return;
      }

      finishOk();
    };

    const onError = (err: Error) => {
      finishErr(err);
    };

    const onTimeout = () => {
      finishErr(
        new Error(
          `Timed out verifying MySQL server TLS support at ${host}:${port}.`
        )
      );
    };

    const onEnd = () => {
      finishErr(
        new Error(
          "Failed to verify MySQL server TLS support before attaching: connection closed before handshake."
        )
      );
    };

    const onClose = () => {
      finishErr(
        new Error(
          "Failed to verify MySQL server TLS support before attaching: connection closed before handshake."
        )
      );
    };

    socket.setTimeout(timeoutMs);
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("timeout", onTimeout);
    socket.on("end", onEnd);
    socket.on("close", onClose);
  });
}

export async function attachRemoteWithSecret(
  conn: DuckDBConnection,
  params: RemoteConnectionParams,
  alias: string,
  secretName: string,
  loaded: Set<DuckDBExtensionName>,
  connectTimeoutMs = 15_000,
  opts?: { readOnly?: boolean }
): Promise<void> {
  const tls = resolveDuckDBRemoteTlsConfig(params);
  if (!tls.supported) {
    throw new DuckDBTlsPolicyError(tls.reason, tls.allowNativeFallback);
  }

  const isPg = params.dialect === "postgres";
  const dialectLabel = isPg ? "PostgreSQL" : "MySQL";
  const safeTimeoutMs = Math.max(1000, Math.floor(connectTimeoutMs));

  if (!isPg && tls.sslMode === "skip-verify") {
    await verifyMysqlServerSupportsTls(
      params.host,
      Math.floor(params.port),
      Math.min(safeTimeoutMs, 10_000)
    );
  }

  const extName: DuckDBExtensionName = isPg ? "postgres" : "mysql";
  const dbType = isPg ? "POSTGRES" : "MYSQL";
  const qSecret = quoteIdent(secretName);
  const qAlias = quoteIdent(alias);
  const secretFields = [
    `TYPE ${dbType}`,
    `HOST '${escapeSqlLiteral(params.host)}'`,
    `PORT ${Math.floor(params.port)}`,
    `DATABASE '${escapeSqlLiteral(params.database)}'`,
    `USER '${escapeSqlLiteral(params.user)}'`,
    `PASSWORD '${escapeSqlLiteral(params.password)}'`,
    ...tls.secretClauses,
  ];

  const attachWork = (async () => {
    await ensureDuckDBExtension(conn, loaded, extName);
    await conn.run(`
      CREATE OR REPLACE SECRET ${qSecret} (
        ${secretFields.join(",\n        ")}
      )
    `);
    try {
      const roClause = opts?.readOnly === false ? "" : ", READ_ONLY";
      await conn.run(
        `ATTACH '' AS ${qAlias} (TYPE ${dbType}, SECRET ${qSecret}${roClause})`
      );
    } catch (err: unknown) {
      try {
        await conn.run(`DROP SECRET IF EXISTS ${qSecret}`);
      } catch {
        /* ignore cleanup */
      }
      throw err;
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          conn.interrupt();
        } catch {
          /* ignore interrupt errors */
        }
        reject(
          new Error(
            `Timed out attaching ${dialectLabel} database after ${safeTimeoutMs} ms.`
          )
        );
      }, safeTimeoutMs);
      attachWork.then(
        () => {
          if (settled) return;
          settled = true;
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        }
      );
    });
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
