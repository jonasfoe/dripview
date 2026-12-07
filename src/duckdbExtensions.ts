import type { DuckDBConnection } from "@duckdb/node-api";
import type { RemoteConnectionParams, RemoteSslMode } from "./dataProvider";
import { escapeSqlLiteral, quoteIdent } from "./duckdbFormats";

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
  // `disabled` and `required` are enforced faithfully, whereas `verify_ca` /
  // `verify_identity` do not verify against OS roots without `ssl_ca` and do
  // not enforce hostname matching even when `ssl_ca` is supplied. Refuse
  // `require` in DuckDB ATTACH so we never silently downgrade strict TLS.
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
      secretClauses: ["SSL_MODE 'required'"],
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
  | "sqlite"
  | "excel"
  | "zipfs"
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
      "Failed to load DuckDB 'zipfs' extension for .mzpeak container files (first open requires internet access to download it)",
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

export async function attachRemoteWithSecret(
  conn: DuckDBConnection,
  params: RemoteConnectionParams,
  alias: string,
  secretName: string,
  loaded: Set<DuckDBExtensionName>
): Promise<void> {
  const tls = resolveDuckDBRemoteTlsConfig(params);
  if (!tls.supported) {
    throw new Error(tls.reason);
  }

  const isPg = params.dialect === "postgres";
  const extName: DuckDBExtensionName = isPg ? "postgres" : "mysql";
  const dbType = isPg ? "POSTGRES" : "MYSQL";
  await ensureDuckDBExtension(conn, loaded, extName);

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
  await conn.run(`
    CREATE OR REPLACE SECRET ${qSecret} (
      ${secretFields.join(",\n      ")}
    )
  `);
  try {
    await conn.run(
      `ATTACH '' AS ${qAlias} (TYPE ${dbType}, SECRET ${qSecret}, READ_ONLY)`
    );
  } catch (err: unknown) {
    try {
      await conn.run(`DROP SECRET IF EXISTS ${qSecret}`);
    } catch {
      /* ignore cleanup */
    }
    throw err;
  }
}
