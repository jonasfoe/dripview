import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterEach, describe, expect, it } from "vitest";
import { extractDuckDbDiagramMetadata } from "../../src/diagramMetadata";
import { DuckDBProvider } from "../../src/duckdbProvider";
import {
  buildJoinSqlForRelation,
  inferSchemaRelations,
  parseDuckDbForeignKeyText,
  parseSqliteTableDdl,
  type DiagramTableNode,
} from "../../src/shared/diagram";
import {
  buildElkGraph,
  DEFAULT_MAX_VISIBLE_COLS,
  selectVisibleColumns,
} from "../../src/webview/diagramLayout";
import {
  collectDiagramJunctions,
  DIAGRAM_FOOTER_H,
  DIAGRAM_PAD_BOTTOM,
  findEdgesAtPoint,
  serializeExportDiagramSvg,
  type RoutedDiagramEdge,
} from "../../src/webview/diagramSvg";

const tempPaths: string[] = [];

function makeTempPath(ext: string): string {
  const p = path.join(
    os.tmpdir(),
    `dripview_diagram_test_${Date.now()}_${Math.random().toString(16).slice(2)}${ext}`
  );
  tempPaths.push(p, `${p}.wal`);
  return p;
}

afterEach(() => {
  while (tempPaths.length > 0) {
    const p = tempPaths.pop()!;
    try {
      fs.rmSync(p, { force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe("diagram shared helpers", () => {
  it("parses simple, quoted, schema-qualified, and composite DuckDB foreign keys", () => {
    expect(
      parseDuckDbForeignKeyText(
        "FOREIGN KEY (customer_id) REFERENCES customers(customer_id)"
      )
    ).toEqual({
      fromColumns: ["customer_id"],
      toTable: "customers",
      toColumns: ["customer_id"],
    });

    expect(
      parseDuckDbForeignKeyText(
        'CONSTRAINT "fk_order_item" FOREIGN KEY ("tenant_id", "item_id") REFERENCES "sales"."items"("tenant_id", "id")'
      )
    ).toEqual({
      constraintName: "fk_order_item",
      fromColumns: ["tenant_id", "item_id"],
      toSchema: "sales",
      toTable: "items",
      toColumns: ["tenant_id", "id"],
    });

    expect(parseDuckDbForeignKeyText("PRIMARY KEY(id)")).toBeNull();
  });

  it("parses SQLite DDL comments, keys, inline REFERENCES, and table-level FOREIGN KEYs", () => {
    const parsed = parseSqliteTableDdl(`
      -- Order line items fact table
      /* Tracks purchased quantities */
      CREATE TABLE order_items (
        id INTEGER PRIMARY KEY, -- Surrogate line key
        order_id INTEGER NOT NULL REFERENCES orders(id), /* parent order */
        "sku_code" TEXT UNIQUE NOT NULL,
        qty INTEGER DEFAULT 1, -- Units purchased
        tenant_id INTEGER NOT NULL,
        FOREIGN KEY (tenant_id, sku_code) REFERENCES catalog(tenant_id, sku)
      )
    `);

    expect(parsed.tableComment).toBe(
      "Order line items fact table Tracks purchased quantities"
    );
    expect(parsed.primaryKeys.has("id")).toBe(true);
    expect(parsed.notNullColumns.has("id")).toBe(true);
    expect(parsed.notNullColumns.has("order_id")).toBe(true);
    expect(parsed.notNullColumns.has("sku_code")).toBe(true);
    expect(parsed.uniqueColumns.has("sku_code")).toBe(true);
    expect(parsed.columnComments.get("id")).toBe("Surrogate line key");
    expect(parsed.columnComments.get("order_id")).toBe("parent order");
    expect(parsed.columnComments.get("qty")).toBe("Units purchased");
    expect(parsed.foreignKeys).toEqual([
      {
        fromColumns: ["order_id"],
        toTable: "orders",
        toColumns: ["id"],
      },
      {
        fromColumns: ["tenant_id", "sku_code"],
        toTable: "catalog",
        toColumns: ["tenant_id", "sku"],
      },
    ]);
  });

  it("infers candidate *_id relations and deduplicates against explicit FKs", () => {
    const tables: DiagramTableNode[] = [
      {
        id: "customers",
        name: "customers",
        tableName: "customers",
        rowCount: 10,
        columns: [
          { name: "customer_id", type: "BIGINT", isPrimaryKey: true },
          { name: "name", type: "VARCHAR" },
        ],
      },
      {
        id: "products",
        name: "products",
        tableName: "products",
        rowCount: 5,
        columns: [
          { name: "id", type: "BIGINT", isPrimaryKey: true },
          { name: "title", type: "VARCHAR" },
        ],
      },
      {
        id: "orders",
        name: "orders",
        tableName: "orders",
        rowCount: 25,
        columns: [
          { name: "id", type: "BIGINT", isPrimaryKey: true },
          { name: "customer_id", type: "BIGINT", isForeignKey: true },
          { name: "product_id", type: "BIGINT" },
        ],
      },
    ];

    const inferred = inferSchemaRelations(tables, [
      {
        id: "fk_1",
        fromTable: "orders",
        fromColumns: ["customer_id"],
        toTable: "customers",
        toColumns: ["customer_id"],
        source: "explicit",
        cardinality: "many-to-one",
      },
    ]);

    expect(inferred).toHaveLength(1);
    expect(inferred[0]).toMatchObject({
      fromTable: "orders",
      fromColumns: ["product_id"],
      toTable: "products",
      toColumns: ["id"],
      source: "inferred",
      cardinality: "many-to-one",
    });
  });

  it("builds JOIN SQL for DuckDB, PostgreSQL, and MySQL dialects", () => {
    const rel = {
      id: "fk_1",
      fromTable: "orders",
      fromColumns: ["tenant_id", "customer_id"],
      toTable: "customers",
      toColumns: ["tenant_id", "id"],
      source: "explicit" as const,
      cardinality: "many-to-one" as const,
    };

    expect(buildJoinSqlForRelation(rel, [], "duckdb")).toBe(
      `SELECT *\nFROM "orders" AS a\nJOIN "customers" AS b\n  ON a."tenant_id" = b."tenant_id"\n AND a."customer_id" = b."id"`
    );
    expect(buildJoinSqlForRelation(rel, [], "postgres")).toBe(
      `SELECT *\nFROM "orders" AS a\nJOIN "customers" AS b\n  ON a."tenant_id" = b."tenant_id"\n AND a."customer_id" = b."id"`
    );
    expect(buildJoinSqlForRelation(rel, [], "mysql")).toBe(
      "SELECT *\nFROM `orders` AS a\nJOIN `customers` AS b\n  ON a.`tenant_id` = b.`tenant_id`\n AND a.`customer_id` = b.`id`"
    );
  });
});

describe("DuckDBProvider.getDiagramMetadata", () => {
  it("extracts PKs, FKs, UNIQUE flags, and table/column SQL comments from DuckDB", async () => {
    const dbPath = makeTempPath(".duckdb");
    const inst = await DuckDBInstance.create(":memory:");
    const conn = await inst.connect();
    try {
      await conn.run(`
        SET storage_compatibility_version = 'v1.0.0';
        ATTACH '${dbPath.replace(/\\/g, "/").replace(/'/g, "''")}' AS d;
        CREATE TABLE d.customers (
          customer_id BIGINT PRIMARY KEY,
          email VARCHAR NOT NULL UNIQUE
        );
        CREATE TABLE d.orders (
          order_id BIGINT PRIMARY KEY,
          customer_id BIGINT NOT NULL REFERENCES d.customers(customer_id),
          amount DOUBLE
        );
        COMMENT ON TABLE d.customers IS 'Registered customers';
        COMMENT ON COLUMN d.customers.email IS 'Unique login email';
        COMMENT ON TABLE d.orders IS 'Sales orders';
        COMMENT ON COLUMN d.orders.customer_id IS 'Buyer account reference';
        CHECKPOINT d;
        DETACH d;
      `);
    } finally {
      conn.closeSync();
      inst.closeSync();
    }

    const provider = new DuckDBProvider(dbPath);
    try {
      await provider.connect();
      const schema = await provider.getSchema({ lazyCounts: true });
      const diagram = await provider.getDiagramMetadata(schema);

      expect(diagram.hasExplicitForeignKeys).toBe(true);
      expect(diagram.tables.map((t) => t.name).sort()).toEqual([
        "customers",
        "orders",
      ]);

      const customers = diagram.tables.find((t) => t.name === "customers")!;
      expect(customers.comment).toBe("Registered customers");
      expect(
        customers.columns.find((c) => c.name === "customer_id")?.isPrimaryKey
      ).toBe(true);
      const emailCol = customers.columns.find((c) => c.name === "email")!;
      expect(emailCol.isUnique).toBe(true);
      expect(emailCol.nullable).toBe(false);
      expect(emailCol.comment).toBe("Unique login email");

      const orders = diagram.tables.find((t) => t.name === "orders")!;
      expect(orders.comment).toBe("Sales orders");
      const fkCol = orders.columns.find((c) => c.name === "customer_id")!;
      expect(fkCol.isForeignKey).toBe(true);
      expect(fkCol.comment).toBe("Buyer account reference");

      expect(
        diagram.relations.filter((r) => r.source === "explicit")
      ).toMatchObject([
        {
          fromTable: "orders",
          fromColumns: ["customer_id"],
          toTable: "customers",
          toColumns: ["customer_id"],
          source: "explicit",
          cardinality: "many-to-one",
        },
      ]);
    } finally {
      provider.dispose();
    }
  });

  it("extracts SQLite FKs and DDL comments via sqlite_scan fallback", async () => {
    const dbPath = makeTempPath(".sqlite");
    execFileSync("python3", [
      "-c",
      `
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.executescript("""
-- User accounts
CREATE TABLE users (
  id INTEGER PRIMARY KEY, -- Unique user ID
  email TEXT NOT NULL UNIQUE
);
CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id), -- Author FK
  title TEXT
);
""")
c.close()
`,
      dbPath,
    ]);

    const provider = new DuckDBProvider(dbPath);
    try {
      await provider.connect();
      const schema = await provider.getSchema({ lazyCounts: true });
      const diagram = await provider.getDiagramMetadata(schema);

      expect(diagram.hasExplicitForeignKeys).toBe(true);
      const users = diagram.tables.find((t) => t.name === "users")!;
      // Note: SQLite strips leading comments before CREATE TABLE when storing
      // sqlite_master.sql, while preserving comments inside the table body.
      expect(users.columns.find((c) => c.name === "id")?.comment).toBe(
        "Unique user ID"
      );
      expect(users.columns.find((c) => c.name === "id")?.isPrimaryKey).toBe(
        true
      );
      expect(users.columns.find((c) => c.name === "email")?.isUnique).toBe(
        true
      );

      const posts = diagram.tables.find((t) => t.name === "posts")!;
      expect(posts.columns.find((c) => c.name === "user_id")?.isForeignKey).toBe(
        true
      );
      expect(posts.columns.find((c) => c.name === "user_id")?.comment).toBe(
        "Author FK"
      );

      expect(
        diagram.relations.filter((r) => r.source === "explicit")
      ).toMatchObject([
        {
          fromTable: "posts",
          fromColumns: ["user_id"],
          toTable: "users",
          toColumns: ["id"],
          source: "explicit",
          cardinality: "many-to-one",
        },
      ]);
    } finally {
      provider.dispose();
    }
  });
});

describe("diagram junction & trunk helpers", () => {
  it("deduplicates junctionPoints, matches all merged edges, and finds overlapping trunk segments", () => {
    const mkEdge = (id: string, points: { x: number; y: number }[], source: "explicit" | "inferred" = "explicit"): RoutedDiagramEdge => ({
      relation: {
        id,
        fromTable: id,
        fromColumns: ["t_id"],
        toTable: "t",
        toColumns: ["id"],
        source,
        cardinality: "many-to-one",
      },
      points,
      sourceSide: "right",
      targetSide: "left",
    });

    const edges = [
      mkEdge("a", [
        { x: 100, y: 20 },
        { x: 160, y: 20 },
        { x: 160, y: 80 },
        { x: 240, y: 80 },
      ]),
      mkEdge("b", [
        { x: 100, y: 80 },
        { x: 240, y: 80 },
      ]),
      mkEdge("c", [
        { x: 100, y: 140 },
        { x: 160, y: 140 },
        { x: 160, y: 80 },
        { x: 240, y: 80 },
      ]),
    ];

    const junctions = collectDiagramJunctions(edges, [
      { x: 160, y: 80 },
      { x: 160.5, y: 80.2 }, // duplicate within tolerance
      { x: 100, y: 20 }, // single edge only — ignored
    ]);
    expect(junctions).toHaveLength(1);
    expect(junctions[0].edgeIds).toEqual(["a", "b", "c"]);
    expect(junctions[0].inferredOnly).toBe(false);

    // Clicking/hovering shared trunk after junction hits all 3 edges
    expect(findEdgesAtPoint(edges, { x: 200, y: 80 }, 4).map((e) => e.relation.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    // Hovering individual branch before junction hits only edge "a"
    expect(findEdgesAtPoint(edges, { x: 120, y: 20 }, 4).map((e) => e.relation.id)).toEqual([
      "a",
    ]);
  });
});

describe("diagram wide-table cap, schema/neighborhood filters, and attached DB introspection", () => {
  it("infers PascalCase *Id foreign keys including multi-word table names like MediaType", () => {
    const tables: DiagramTableNode[] = [
      {
        id: "Artist",
        name: "Artist",
        tableName: "Artist",
        rowCount: 275,
        columns: [
          { name: "ArtistId", type: "INTEGER", isPrimaryKey: true },
          { name: "Name", type: "VARCHAR" },
        ],
      },
      {
        id: "MediaType",
        name: "MediaType",
        tableName: "MediaType",
        rowCount: 5,
        columns: [
          { name: "MediaTypeId", type: "INTEGER", isPrimaryKey: true },
          { name: "Name", type: "VARCHAR" },
        ],
      },
      {
        id: "Track",
        name: "Track",
        tableName: "Track",
        rowCount: 3503,
        columns: [
          { name: "TrackId", type: "INTEGER", isPrimaryKey: true },
          { name: "ArtistId", type: "INTEGER" },
          { name: "MediaTypeId", type: "INTEGER" },
        ],
      },
    ];
    const inferred = inferSchemaRelations(tables, []);
    expect(
      inferred.map((r) => `${r.fromTable}.${r.fromColumns[0]}->${r.toTable}.${r.toColumns[0]}`).sort()
    ).toEqual([
      "Track.ArtistId->Artist.ArtistId",
      "Track.MediaTypeId->MediaType.MediaTypeId",
    ]);
  });

  it("caps wide tables at DEFAULT_MAX_VISIBLE_COLS keeping keys/relations and expands cleanly", () => {
    const cols = Array.from({ length: 24 }, (_, i) => ({
      name: i === 0 ? "id" : i === 22 ? "org_id" : `col_${i}`,
      type: i === 0 || i === 22 ? "INTEGER" : "VARCHAR",
      ...(i === 0 ? { isPrimaryKey: true } : {}),
      ...(i === 22 ? { isForeignKey: true } : {}),
    }));
    const table: DiagramTableNode = {
      id: "events",
      name: "events",
      tableName: "events",
      rowCount: 100,
      columns: cols,
    };

    const capped = selectVisibleColumns(table, new Set(["org_id"]), false, false);
    expect(capped.visible).toHaveLength(DEFAULT_MAX_VISIBLE_COLS);
    expect(capped.hiddenCount).toBe(24 - DEFAULT_MAX_VISIBLE_COLS);
    expect(capped.canCollapse).toBe(false);
    expect(capped.visible.some((c) => c.name === "id")).toBe(true);
    expect(capped.visible.some((c) => c.name === "org_id")).toBe(true);

    const expanded = selectVisibleColumns(table, new Set(["org_id"]), false, true);
    expect(expanded.visible).toHaveLength(24);
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.canCollapse).toBe(true);
  });

  it("filters buildElkGraph by schemaFilter and 1-hop isolatedTable neighborhood", () => {
    const mkTbl = (name: string, schema: string): DiagramTableNode => ({
      id: name,
      name,
      schema,
      tableName: name,
      rowCount: 10,
      columns: [{ name: "id", type: "INTEGER", isPrimaryKey: true }],
    });
    const diagram = {
      tables: [
        mkTbl("a", "sales"),
        mkTbl("b", "sales"),
        mkTbl("c", "hr"),
        mkTbl("d", "hr"),
      ],
      relations: [
        {
          id: "r1",
          fromTable: "b",
          fromColumns: ["id"],
          toTable: "a",
          toColumns: ["id"],
          source: "explicit" as const,
          cardinality: "many-to-one" as const,
        },
        {
          id: "r2",
          fromTable: "c",
          fromColumns: ["id"],
          toTable: "b",
          toColumns: ["id"],
          source: "explicit" as const,
          cardinality: "many-to-one" as const,
        },
      ],
      hasExplicitForeignKeys: true,
      inferredCount: 0,
    };

    const bySchema = buildElkGraph(diagram, {
      direction: "RIGHT",
      keysOnly: false,
      showInferred: false,
      schemaFilter: "hr",
    });
    expect(Array.from(bySchema.nodeSpecs.keys()).sort()).toEqual(["c", "d"]);

    const isolated = buildElkGraph(diagram, {
      direction: "RIGHT",
      keysOnly: false,
      showInferred: false,
      isolatedTable: "b",
    });
    expect(Array.from(isolated.nodeSpecs.keys()).sort()).toEqual(["a", "b", "c"]);
  });

  it("extracts FKs, PKs, and comments for DuckDB-attached postgres and mysql sources", async () => {
    const schema = {
      tables: [
        {
          name: "pg_db.users",
          catalog: "pg_db",
          schema: "public",
          tableName: "users",
          rowCount: -1,
          columns: [{ name: "id", type: "INTEGER" }],
        },
        {
          name: "pg_db.posts",
          catalog: "pg_db",
          schema: "public",
          tableName: "posts",
          rowCount: -1,
          columns: [
            { name: "id", type: "INTEGER" },
            { name: "user_id", type: "INTEGER" },
          ],
        },
        {
          name: "my_db.orders",
          catalog: "my_db",
          schema: "shop",
          tableName: "orders",
          rowCount: -1,
          columns: [
            { name: "id", type: "INT" },
            { name: "customer_id", type: "INT" },
          ],
        },
        {
          name: "my_db.customers",
          catalog: "my_db",
          schema: "shop",
          tableName: "customers",
          rowCount: -1,
          columns: [{ name: "id", type: "INT" }],
        },
      ],
    };

    const diag = await extractDuckDbDiagramMetadata(
      schema,
      async (sql) => {
        if (sql.includes("current_database")) {
          return { columns: [{ name: "db" }], rows: [["memory"]] };
        }
        if (sql.includes("postgres_query('pg_db'") && sql.includes("FROM pg_class")) {
          return {
            columns: [{ name: "schema_name" }, { name: "table_name" }, { name: "relkind" }, { name: "comment" }],
            rows: [
              ["public", "users", "r", "PG users table"],
              ["public", "posts", "r", null],
            ],
          };
        }
        if (sql.includes("postgres_query('pg_db'") && sql.includes("FROM pg_constraint")) {
          return {
            columns: [{ name: "s" }],
            rows: [
              ["public", "users", "p", "users_pkey", ["id"], null, null, null],
              ["public", "posts", "f", "posts_user_fk", ["user_id"], "public", "users", ["id"]],
            ],
          };
        }
        if (sql.includes("mysql_query('my_db'") && sql.includes("information_schema.TABLES")) {
          return {
            columns: [{ name: "t" }],
            rows: [
              [{ bytes: Buffer.from("orders") }, { bytes: Buffer.from("BASE TABLE") }, "MySQL orders"],
              [{ bytes: Buffer.from("customers") }, { bytes: Buffer.from("BASE TABLE") }, ""],
            ],
          };
        }
        if (sql.includes("mysql_query('my_db'") && sql.includes("KEY_COLUMN_USAGE")) {
          return {
            columns: [{ name: "c" }],
            rows: [["fk_orders_cust", { bytes: Buffer.from("orders") }, "customer_id", { bytes: Buffer.from("customers") }, "id"]],
          };
        }
        return { columns: [], rows: [] };
      },
      {
        remoteAttachedSources: [
          { catalog: "pg_db", dialect: "postgres" },
          { catalog: "my_db", dialect: "mysql" },
        ],
      }
    );

    expect(diag.tables.find((t) => t.name === "pg_db.users")?.comment).toBe("PG users table");
    expect(diag.tables.find((t) => t.name === "my_db.orders")?.comment).toBe("MySQL orders");
    expect(
      diag.relations
        .filter((r) => r.source === "explicit")
        .map((r) => `${r.fromTable}->${r.toTable}`)
        .sort()
    ).toEqual(["my_db.orders->my_db.customers", "pg_db.posts->pg_db.users"]);
  });

  it("does not leak attached-catalog metadata onto same-named primary tables and decodes blob IS_NULLABLE", async () => {
    const schema = {
      tables: [
        {
          name: "users",
          tableName: "users",
          schema: "main",
          rowCount: 10,
          columns: [{ name: "id", type: "INTEGER" }],
        },
        {
          name: "my_db.orders",
          catalog: "my_db",
          schema: "shop",
          tableName: "orders",
          rowCount: 5,
          columns: [{ name: "id", type: "INT" }],
        },
      ],
    };

    const diag = await extractDuckDbDiagramMetadata(
      schema,
      async (sql) => {
        if (sql.includes("current_database")) {
          return { columns: [{ name: "db" }], rows: [["memory"]] };
        }
        if (sql.includes("mysql_query('my_db'") && sql.includes("information_schema.TABLES")) {
          return {
            columns: [{ name: "t" }],
            rows: [
              // Same name as primary `users`, absent in my_db -> must NOT leak onto primary `users`
              [{ bytes: Buffer.from("users") }, { bytes: Buffer.from("BASE TABLE") }, "MySQL leaked comment"],
              [{ bytes: Buffer.from("orders") }, { bytes: Buffer.from("BASE TABLE") }, "MySQL orders"],
            ],
          };
        }
        if (sql.includes("mysql_query('my_db'") && sql.includes("information_schema.COLUMNS")) {
          return {
            columns: [{ name: "c" }],
            rows: [
              [{ bytes: Buffer.from("orders") }, "id", { bytes: Buffer.from("NO") }, { bytes: Buffer.from("PRI") }, ""],
            ],
          };
        }
        return { columns: [], rows: [] };
      },
      { remoteAttachedSources: [{ catalog: "my_db", dialect: "mysql" }] }
    );

    expect(diag.tables.find((t) => t.name === "users")?.comment).toBeUndefined();
    const myOrderId = diag.tables
      .find((t) => t.name === "my_db.orders")
      ?.columns.find((c) => c.name === "id");
    expect(myOrderId?.isPrimaryKey).toBe(true);
    expect(myOrderId?.nullable).toBe(false);
  });

  it("trims interactive footer height from expanded cards in exported SVG", () => {
    const origGetComputedStyle = globalThis.getComputedStyle;
    globalThis.getComputedStyle = (() =>
      ({ getPropertyValue: () => "" }) as unknown as CSSStyleDeclaration) as typeof globalThis.getComputedStyle;
    try {
      const baseHeight = 200;
      const svg = serializeExportDiagramSvg(
        [
          {
            table: {
              id: "wide",
              name: "wide",
              tableName: "wide",
              rowCount: 1,
              columns: [{ name: "id", type: "INTEGER" }],
            },
            visibleColumns: [{ name: "id", type: "INTEGER" }],
            hiddenColumnCount: 0,
            canCollapse: true,
            x: 0,
            y: 0,
            width: 240,
            height: baseHeight,
          },
        ],
        [],
        [],
        {} as HTMLElement,
        false,
        []
      );
      const expected = (baseHeight - DIAGRAM_FOOTER_H + DIAGRAM_PAD_BOTTOM).toFixed(1);
      expect(svg).toContain(`width="240.0" height="${expected}"`);
    } finally {
      globalThis.getComputedStyle = origGetComputedStyle;
    }
  });
});
