import assert from "node:assert/strict";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { DuckDBInstance } from "@duckdb/node-api";
import { REPO_ROOT, loadTestEnv } from "./harness";

const selectedDialect = (process.env.DRIPVIEW_TEST_DIALECT || "all").toLowerCase();
if (!["all", "mysql", "mariadb", "postgres"].includes(selectedDialect)) {
  throw new Error(
    `Invalid DRIPVIEW_TEST_DIALECT="${selectedDialect}". Expected all | mysql | mariadb | postgres.`
  );
}

const shouldRun = (dialect: string) => selectedDialect === "all" || selectedDialect === dialect;

function escapeSqlLiteral(val) {
  return String(val).replace(/'/g, "''");
}

function resolveDbConfig(kind) {
  if (kind === "postgres") {
    return {
      dialect: "postgres",
      host: process.env.DRIPVIEW_TEST_PG_HOST || "127.0.0.1",
      port: Number(process.env.DRIPVIEW_TEST_PG_PORT || "15432"),
      database: process.env.DRIPVIEW_TEST_PG_DB || "driptest",
      user: process.env.DRIPVIEW_TEST_PG_USER || "test",
      password: process.env.DRIPVIEW_TEST_PG_PASSWORD || "test",
      ssl: "disable",
    };
  }
  if (kind === "mariadb") {
    return {
      dialect: "mysql",
      host:
        process.env.DRIPVIEW_TEST_MARIADB_HOST ||
        process.env.DRIPVIEW_TEST_MYSQL_HOST ||
        "127.0.0.1",
      port: Number(
        process.env.DRIPVIEW_TEST_MARIADB_PORT ||
          process.env.DRIPVIEW_TEST_MYSQL_PORT ||
          "13307"
      ),
      database:
        process.env.DRIPVIEW_TEST_MARIADB_DB ||
        process.env.DRIPVIEW_TEST_MYSQL_DB ||
        "driptest",
      user:
        process.env.DRIPVIEW_TEST_MARIADB_USER ||
        process.env.DRIPVIEW_TEST_MYSQL_USER ||
        "test",
      password:
        process.env.DRIPVIEW_TEST_MARIADB_PASSWORD ||
        process.env.DRIPVIEW_TEST_MYSQL_PASSWORD ||
        "test",
      ssl: "disable",
    };
  }
  return {
    dialect: "mysql",
    host: process.env.DRIPVIEW_TEST_MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.DRIPVIEW_TEST_MYSQL_PORT || "13306"),
    database: process.env.DRIPVIEW_TEST_MYSQL_DB || "driptest",
    user: process.env.DRIPVIEW_TEST_MYSQL_USER || "test",
    password: process.env.DRIPVIEW_TEST_MYSQL_PASSWORD || "test",
    // MySQL 8.4 uses caching_sha2_password; encrypted skip-verify allows auth without RSA key retrieval
    ssl: "skip-verify",
  };
}

async function openSeedConnection(env, cfg, label, retries = 15, delayMs = 1000) {
  const isPg = cfg.dialect === "postgres";
  const extName = isPg ? "postgres" : "mysql";
  const dbType = isPg ? "POSTGRES" : "MYSQL";
  const sslClause = isPg
    ? "SSLMODE 'disable'"
    : cfg.ssl === "skip-verify"
      ? "SSL_MODE 'preferred'"
      : "SSL_MODE 'disabled'";

  const instance = await DuckDBInstance.create();
  const conn = await instance.connect();
  await env.exports.extensions.ensureDuckDBExtension(conn, new Set(), extName);

  await conn.run(`
    CREATE OR REPLACE SECRET __dripview_seed (
      TYPE ${dbType},
      HOST '${escapeSqlLiteral(cfg.host)}',
      PORT ${Math.floor(cfg.port)},
      DATABASE '${escapeSqlLiteral(cfg.database)}',
      USER '${escapeSqlLiteral(cfg.user)}',
      PASSWORD '${escapeSqlLiteral(cfg.password)}',
      ${sslClause}
    )
  `);

  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await conn.run(`ATTACH '' AS seed_db (TYPE ${dbType}, SECRET __dripview_seed)`);
      return {
        conn,
        execFn: isPg ? "postgres_execute" : "mysql_execute",
        close() {
          try {
            conn.closeSync();
          } catch {
            /* ignore */
          }
          try {
            instance.closeSync();
          } catch {
            /* ignore */
          }
        },
      };
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  try {
    conn.closeSync();
  } catch {
    /* ignore */
  }
  try {
    instance.closeSync();
  } catch {
    /* ignore */
  }

  const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(
    `Failed to connect DuckDB ${extName} extension to ${label} at ${cfg.host}:${cfg.port}/${cfg.database} (${detail}). ` +
      `Start the local test containers with: docker compose -f test/compose.yml up -d --wait`
  );
}

async function execRemote(seed, sql) {
  await seed.conn.run(`CALL ${seed.execFn}('seed_db', '${escapeSqlLiteral(sql)}')`);
}

async function cleanupFixtures(seed, dialect) {
  if (dialect === "postgres") {
    await execRemote(seed, `DROP SCHEMA IF EXISTS analytics CASCADE`);
    await execRemote(seed, `DROP TABLE IF EXISTS "Orders" CASCADE`);
    await execRemote(seed, `DROP TABLE IF EXISTS "Customers" CASCADE`);
  } else {
    await execRemote(seed, "DROP TABLE IF EXISTS Orders");
    await execRemote(seed, "DROP TABLE IF EXISTS Customers");
  }
}

async function seedFixtures(seed, dialect) {
  await cleanupFixtures(seed, dialect);

  if (dialect === "postgres") {
    await execRemote(
      seed,
      `CREATE TABLE "Customers" (
        "CustomerId" INT PRIMARY KEY,
        "Name" VARCHAR(80) NOT NULL,
        "Country" VARCHAR(40) NOT NULL,
        "CreditLimit" DECIMAL(10, 2) NOT NULL
      )`
    );
    await execRemote(
      seed,
      `CREATE TABLE "Orders" (
        "OrderId" INT PRIMARY KEY,
        "CustomerId" INT NOT NULL REFERENCES "Customers"("CustomerId"),
        "Total" DECIMAL(10, 2) NOT NULL
      )`
    );
    await execRemote(
      seed,
      `COMMENT ON TABLE "Customers" IS 'Live customer accounts'`
    );
    await execRemote(
      seed,
      `COMMENT ON COLUMN "Customers"."Name" IS 'Customer full name'`
    );
    await execRemote(
      seed,
      `INSERT INTO "Customers" ("CustomerId", "Name", "Country", "CreditLimit") VALUES
        (1, 'Alice Meyer', 'Austria', 900.00),
        (36, 'Hannah Schneider', 'Germany', 1250.50),
        (38, 'Niklas Schroeder', 'Germany', 1500.00)`
    );
    await execRemote(
      seed,
      `INSERT INTO "Orders" ("OrderId", "CustomerId", "Total") VALUES
        (101, 36, 19.80),
        (102, 36, 30.20),
        (103, 1, 12.00)`
    );
    await execRemote(seed, `CREATE SCHEMA analytics`);
    await execRemote(
      seed,
      `CREATE TABLE "analytics"."events" (
        "EventId" INT PRIMARY KEY,
        "Label" VARCHAR(60) NOT NULL
      )`
    );
    await execRemote(
      seed,
      `INSERT INTO "analytics"."events" ("EventId", "Label") VALUES (1, 'signup'), (2, 'upgrade')`
    );
    return;
  }

  await execRemote(
    seed,
    `CREATE TABLE Customers (
      CustomerId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(80) NOT NULL COMMENT 'Customer full name',
      Country VARCHAR(40) NOT NULL,
      CreditLimit DECIMAL(10, 2) NOT NULL
    ) COMMENT='Live customer accounts'`
  );
  await execRemote(
    seed,
    `CREATE TABLE Orders (
      OrderId INT NOT NULL PRIMARY KEY,
      CustomerId INT NOT NULL,
      Total DECIMAL(10, 2) NOT NULL,
      CONSTRAINT fk_orders_customer FOREIGN KEY (CustomerId) REFERENCES Customers(CustomerId)
    )`
  );
  await execRemote(
    seed,
    `INSERT INTO Customers (CustomerId, Name, Country, CreditLimit) VALUES
      (1, 'Alice Meyer', 'Austria', 900.00),
      (36, 'Hannah Schneider', 'Germany', 1250.50),
      (38, 'Niklas Schroeder', 'Germany', 1500.00)`
  );
  await execRemote(
    seed,
    `INSERT INTO Orders (OrderId, CustomerId, Total) VALUES
      (101, 36, 19.80),
      (102, 36, 30.20),
      (103, 1, 12.00)`
  );
}

let env;

beforeAll(async () => {
  env = await loadTestEnv();
});

afterAll(() => {
  env?.dispose();
});

for (const [kind, label] of [
  ["mysql", "MySQL 8.4"],
  ["mariadb", "MariaDB 11"],
  ["postgres", "PostgreSQL 16"],
]) {
  if (!shouldRun(kind)) continue;

  describe(`DripView live ${label} DuckDB ATTACH integration`, () => {
    const cfg = resolveDbConfig(kind);
    let seed;

    beforeAll(async () => {
      seed = await openSeedConnection(env, cfg, label);
      await seedFixtures(seed, cfg.dialect);
    });

    afterAll(async () => {
      if (seed) {
        try {
          await cleanupFixtures(seed, cfg.dialect);
        } finally {
          seed.close();
        }
      }
    });

    it("attaches read-only, inspects schema, queries/joins data, cross-attaches to Parquet, and fails closed on unsupported TLS", async () => {
      const { DuckDBProvider } = env.exports;
      const params = {
        id: `dripview-${kind}`,
        name: `Live ${label}`,
        dialect: cfg.dialect,
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        password: cfg.password,
        ssl: cfg.ssl,
      };

      const provider = DuckDBProvider.forRemote(params);
      try {
        await provider.connect();
        const schema = await provider.getSchema({ lazyCounts: true });
        assert.ok(schema.tables.some((t) => t.name === "Customers"));
        assert.ok(schema.tables.some((t) => t.name === "Orders"));
        if (cfg.dialect === "postgres") {
          assert.ok(schema.tables.some((t) => t.name === "analytics.events"));
        }

        const custTable = schema.tables.find((t) => t.name === "Customers");
        assert.ok(custTable.columns.some((c) => c.name === "Name"));

        const diagram = await provider.getDiagramMetadata(schema);
        assert.equal(diagram.hasExplicitForeignKeys, true);
        const diagCustomers = diagram.tables.find((t) => t.name === "Customers");
        assert.ok(diagCustomers, "expected Customers in diagram metadata");
        assert.equal(diagCustomers.comment, "Live customer accounts");
        assert.equal(
          diagCustomers.columns.find((c) => c.name === "CustomerId")?.isPrimaryKey,
          true
        );
        assert.equal(
          diagCustomers.columns.find((c) => c.name === "Name")?.comment,
          "Customer full name"
        );
        const diagOrders = diagram.tables.find((t) => t.name === "Orders");
        assert.ok(diagOrders, "expected Orders in diagram metadata");
        assert.equal(
          diagOrders.columns.find((c) => c.name === "CustomerId")?.isForeignKey,
          true
        );
        assert.ok(
          diagram.relations.some(
            (r) =>
              r.source === "explicit" &&
              r.fromTable === "Orders" &&
              r.fromColumns.join(",") === "CustomerId" &&
              r.toTable === "Customers" &&
              r.toColumns.join(",") === "CustomerId"
          ),
          "expected explicit Orders.CustomerId -> Customers.CustomerId relation"
        );

        const page = await provider.getTableData("Customers", 0, "CustomerId", "ASC", undefined, 10);
        assert.equal(page.rows.length, 3);
        assert.equal(page.totalRows, 3);
        assert.equal(page.rows[1][1], "Hannah Schneider");

        const joined = await provider.runQuery(
          'SELECT c."Name", SUM(o."Total")::DOUBLE AS total_spent ' +
            'FROM "Customers" c JOIN "Orders" o ON c."CustomerId" = o."CustomerId" ' +
            'WHERE c."CustomerId" = 36 GROUP BY c."Name"'
        );
        assert.equal(joined.rows.length, 1);
        assert.equal(joined.rows[0][0], "Hannah Schneider");
        assert.equal(joined.rows[0][1], 50);

        await assert.rejects(() =>
          provider.runQuery('DELETE FROM "Customers" WHERE "CustomerId" = 1')
        );
      } finally {
        provider.dispose();
      }

      // Cross-source attachRemoteDatabase onto a local Parquet viewer session
      const sampleParquet = join(REPO_ROOT, "test", "sample.parquet");
      const parquetProvider = new DuckDBProvider(sampleParquet);
      try {
        await parquetProvider.connect();
        const alias = await parquetProvider.attachRemoteDatabase(params, "live_db");
        assert.equal(alias, "live_db");
        const combinedSchema = await parquetProvider.getSchema({ lazyCounts: true });
        assert.ok(combinedSchema.tables.some((t) => t.name === "data"));
        assert.ok(combinedSchema.tables.some((t) => t.name === "live_db.Customers"));

        const remotePage = await parquetProvider.getTableData(
          "live_db.Customers",
          0,
          "CustomerId",
          "ASC",
          undefined,
          10
        );
        assert.equal(remotePage.rows.length, 3);
        assert.equal(remotePage.rows[1][1], "Hannah Schneider");

        const combinedDiagram = await parquetProvider.getDiagramMetadata(combinedSchema);
        assert.equal(combinedDiagram.hasExplicitForeignKeys, true);
        assert.equal(
          combinedDiagram.tables.find((t) => t.name === "live_db.Customers")?.comment,
          "Live customer accounts"
        );
        assert.ok(
          combinedDiagram.relations.some(
            (r) =>
              r.source === "explicit" &&
              r.fromTable === "live_db.Orders" &&
              r.fromColumns.join(",") === "CustomerId" &&
              r.toTable === "live_db.Customers" &&
              r.toColumns.join(",") === "CustomerId"
          ),
          "expected explicit live_db.Orders -> live_db.Customers relation"
        );
      } finally {
        parquetProvider.dispose();
      }

      // Fail-closed TLS checks
      if (cfg.dialect === "mysql") {
        const reqProvider = DuckDBProvider.forRemote({ ...params, ssl: "require" });
        try {
          await assert.rejects(
            () => reqProvider.connect(),
            /cannot enforce strict CA and hostname verification/i
          );
        } finally {
          reqProvider.dispose();
        }
      }

      const pinProvider = DuckDBProvider.forRemote({
        ...params,
        ssl: "pin-cert",
        sslCertFingerprint256: "AA:".repeat(31) + "AA",
      });
      try {
        await assert.rejects(
          () => pinProvider.connect(),
          /cannot enforce leaf SHA-256 certificate pinning/i
        );
      } finally {
        pinProvider.dispose();
      }
    });
  });
}
