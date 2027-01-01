import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT_DIR = path.resolve(
  __dirname,
  "..",
  "dist",
  "playground",
  "samples"
);

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function escapeSqlPath(filePath) {
  return filePath.replace(/\\/g, "/").replace(/'/g, "''");
}

function removeIfExists(filePath) {
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
}

function csvCell(val) {
  const s = String(val);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeApiTracesCsv(outPath) {
  const rng = createRng(20261219);
  const services = ["auth-api", "billing-svc", "search-core", "ingest-worker", "web-bff"];
  const endpoints = [
    "/v1/token",
    "/v1/invoices",
    "/v2/search",
    "/v1/events/batch",
    "/v1/profile",
    "/v2/export",
  ];
  const countries = ["DE", "US", "GB", "FR", "SE", "NL", "JP"];
  const tiers = ["free", "pro", "team", "enterprise"];
  const tagPool = ["cached", "retry", "edge", "batch", "canary", "slow", "priority"];

  const startMs = Date.UTC(2026, 11, 1, 8, 0, 0);
  const lines = [
    "trace_id,timestamp,service,endpoint,status_code,latency_ms,user_id,country,tier,tags",
  ];

  for (let i = 1; i <= 250; i++) {
    const svc = services[Math.floor(rng() * services.length)];
    const endpoint = endpoints[Math.floor(rng() * endpoints.length)];
    const roll = rng();
    const status =
      roll < 0.82 ? 200 : roll < 0.89 ? 201 : roll < 0.94 ? 404 : roll < 0.975 ? 429 : 500;
    const baseLatency =
      status >= 500 ? 320 : svc === "search-core" ? 42 : svc === "ingest-worker" ? 110 : 28;
    const jitter = Math.pow(rng(), 2) * 280;
    const latencyMs = Math.round((baseLatency + jitter) * 10) / 10;
    const ts = new Date(startMs + i * 37_000 + Math.floor(rng() * 12_000)).toISOString();
    const tagCount = 1 + Math.floor(rng() * 3);
    const tags = [];
    for (let t = 0; t < tagCount; t++) {
      const candidate = tagPool[Math.floor(rng() * tagPool.length)];
      if (!tags.includes(candidate)) tags.push(candidate);
    }

    const traceId = `tr_${String(i).padStart(5, "0")}_${Math.floor(rng() * 0xffff)
      .toString(16)
      .padStart(4, "0")}`;
    const userId = 1000 + Math.floor(rng() * 85);
    const country = countries[Math.floor(rng() * countries.length)];
    const tier = tiers[Math.floor(rng() * tiers.length)];
    lines.push(
      [traceId, ts, svc, endpoint, status, latencyMs, userId, country, tier, tags.join(";")]
        .map(csvCell)
        .join(",")
    );
  }

  fs.writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
}

export async function generatePlaygroundSamples(outDir = DEFAULT_OUT_DIR) {
  fs.mkdirSync(outDir, { recursive: true });

  const salesPath = path.join(outDir, "sales_analytics.parquet");
  const warehousePath = path.join(outDir, "warehouse.duckdb");
  const tracesPath = path.join(outDir, "api_traces.csv");

  removeIfExists(salesPath);
  removeIfExists(warehousePath);
  removeIfExists(`${warehousePath}.wal`);

  const instance = await DuckDBInstance.create(":memory:");
  const conn = await instance.connect();

  try {
    // 1. sales_analytics.parquet (1,200 deterministic rows)
    await conn.run(`
      SELECT setseed(0.20261219);

      CREATE TABLE sales AS
      WITH base AS (
        SELECT
          i AS order_id,
          DATE '2025-01-01' + CAST(floor(random() * 700) AS INTEGER) AS order_date,
          (['North America', 'EMEA', 'APAC', 'LATAM'])[1 + CAST(floor(random() * 4) AS INTEGER)] AS region,
          (['Analytics', 'Storage', 'Compute', 'Support', 'Seats'])[1 + CAST(floor(random() * 5) AS INTEGER)] AS category,
          CASE
            WHEN random() < 0.35 THEN 'Starter'
            WHEN random() < 0.72 THEN 'Pro'
            ELSE 'Enterprise'
          END AS plan,
          1 + CAST(floor(pow(random(), 1.6) * 24) AS INTEGER) AS units,
          round(random() * 0.25, 2) AS discount_pct,
          random() AS nps_roll,
          random() < 0.42 AS is_renewal,
          i AS seq
        FROM range(1, 1201) t(i)
      )
      SELECT
        order_id,
        order_date,
        region,
        category,
        plan,
        units,
        round(
          units *
          CASE plan WHEN 'Starter' THEN 29.0 WHEN 'Pro' THEN 89.0 ELSE 249.0 END *
          CASE category WHEN 'Analytics' THEN 1.2 WHEN 'Compute' THEN 1.45 ELSE 1.0 END *
          (1.0 - discount_pct) *
          (0.92 + random() * 0.16),
          2
        ) AS revenue,
        discount_pct,
        CASE
          WHEN nps_roll < 0.08 THEN NULL
          ELSE LEAST(10, GREATEST(1, CAST(round(4.5 + random() * 5.5) AS INTEGER)))
        END AS nps_score,
        is_renewal,
        CASE
          WHEN is_renewal AND discount_pct > 0.15 THEN ['renewal', 'promo']
          WHEN is_renewal THEN ['renewal']
          WHEN discount_pct > 0.15 THEN ['new', 'promo']
          WHEN plan = 'Enterprise' THEN ['new', 'strategic']
          ELSE ['new']
        END AS tags,
        'buyer' || lpad(CAST((seq % 180) + 1 AS VARCHAR), 3, '0') || '@' ||
          CASE region
            WHEN 'EMEA' THEN 'eu-example.de'
            WHEN 'APAC' THEN 'apac-example.sg'
            WHEN 'LATAM' THEN 'latam-example.br'
            ELSE 'acme-example.com'
          END AS customer_email
      FROM base
      ORDER BY order_date, order_id;

      COPY sales TO '${escapeSqlPath(salesPath)}' (FORMAT PARQUET, COMPRESSION ZSTD);
    `);

    // 2. warehouse.duckdb (compatible with DuckDB-Wasm 1.32.0)
    await conn.run(`
      SET storage_compatibility_version = 'v1.0.0';
      ATTACH '${escapeSqlPath(warehousePath)}' AS wh;

      CREATE TABLE wh.customers (
        customer_id BIGINT PRIMARY KEY,
        company VARCHAR NOT NULL,
        country VARCHAR NOT NULL,
        segment VARCHAR NOT NULL,
        signup_date DATE NOT NULL,
        contact_email VARCHAR NOT NULL
      );

      INSERT INTO wh.customers
      SELECT
        i AS customer_id,
        (['Acme', 'Nordic', 'Helios', 'Kestrel', 'Solstice', 'Boreal', 'Veridian', 'Atlas'])[1 + (i % 8)]
          || ' ' ||
        (['Labs', 'Data', 'Systems', 'Bio', 'Energy', 'Cloud', 'Works', 'Group'])[1 + ((i * 3) % 8)]
          || ' #' || i AS company,
        (['DE', 'US', 'GB', 'FR', 'SE', 'NL', 'CA', 'JP'])[1 + (i % 8)] AS country,
        CASE WHEN i % 5 = 0 THEN 'Enterprise' WHEN i % 2 = 0 THEN 'Pro' ELSE 'Starter' END AS segment,
        DATE '2023-01-15' + CAST(i * 7 AS INTEGER) AS signup_date,
        'ops@org' || i || '.example.org' AS contact_email
      FROM range(1, 151) t(i);

      COMMENT ON TABLE wh.customers IS 'B2B customer accounts and billing segments.';
      COMMENT ON COLUMN wh.customers.customer_id IS 'Surrogate primary key for the customer account.';
      COMMENT ON COLUMN wh.customers.segment IS 'Commercial tier: Starter, Pro, or Enterprise.';
      COMMENT ON COLUMN wh.customers.contact_email IS 'Primary operations contact email address.';

      CREATE TABLE wh.products (
        product_id BIGINT PRIMARY KEY,
        sku VARCHAR NOT NULL UNIQUE,
        name VARCHAR NOT NULL,
        family VARCHAR NOT NULL,
        unit_price DOUBLE NOT NULL,
        active BOOLEAN NOT NULL
      );

      INSERT INTO wh.products
      SELECT
        i AS product_id,
        'SKU-' || lpad(CAST(i AS VARCHAR), 3, '0') AS sku,
        (['Core', 'Pro', 'Scale', 'Edge', 'Studio', 'Guard'])[1 + (i % 6)]
          || ' ' ||
        (['Query', 'Ingest', 'Catalog', 'Sync', 'Vault'])[1 + ((i * 2) % 5)] AS name,
        (['Platform', 'Connectivity', 'Security', 'Compute', 'Analytics'])[1 + (i % 5)] AS family,
        CAST(19 + (i * 17 % 280) AS DOUBLE) AS unit_price,
        (i % 7 <> 0) AS active
      FROM range(1, 31) t(i);

      COMMENT ON TABLE wh.products IS 'Catalog of licensable software SKUs and list prices.';
      COMMENT ON COLUMN wh.products.sku IS 'Unique external SKU code printed on invoices.';
      COMMENT ON COLUMN wh.products.unit_price IS 'Monthly list price in USD before volume discounts.';
      COMMENT ON COLUMN wh.products.active IS 'False for retired SKUs kept only for historical orders.';

      CREATE TABLE wh.orders (
        order_id BIGINT PRIMARY KEY,
        customer_id BIGINT NOT NULL REFERENCES wh.customers(customer_id),
        product_id BIGINT NOT NULL REFERENCES wh.products(product_id),
        order_date DATE NOT NULL,
        quantity BIGINT NOT NULL,
        status VARCHAR NOT NULL,
        total_usd DOUBLE NOT NULL
      );

      INSERT INTO wh.orders
      SELECT
        i AS order_id,
        1 + CAST(floor(random() * 150) AS INTEGER) AS customer_id,
        1 + CAST(floor(random() * 30) AS INTEGER) AS product_id,
        DATE '2025-06-01' + CAST(floor(random() * 520) AS INTEGER) AS order_date,
        1 + CAST(floor(random() * 12) AS INTEGER) AS quantity,
        (['paid', 'paid', 'paid', 'pending', 'refunded'])[1 + CAST(floor(random() * 5) AS INTEGER)] AS status,
        round((1 + floor(random() * 12)) * (25 + random() * 240), 2) AS total_usd
      FROM range(1, 501) t(i);

      COMMENT ON TABLE wh.orders IS 'Fact table of customer product orders and invoice totals.';
      COMMENT ON COLUMN wh.orders.customer_id IS 'Customer account that placed the order.';
      COMMENT ON COLUMN wh.orders.product_id IS 'Purchased SKU from the products catalog.';
      COMMENT ON COLUMN wh.orders.status IS 'Settlement lifecycle: paid, pending, or refunded.';
      COMMENT ON COLUMN wh.orders.total_usd IS 'Net invoice total recorded in US dollars.';

      CHECKPOINT wh;
      DETACH wh;
    `);
  } finally {
    conn.closeSync();
    instance.closeSync();
  }

  // 3. api_traces.csv (250 deterministic rows; 100% offline in DuckDB-Wasm)
  writeApiTracesCsv(tracesPath);

  const files = [salesPath, warehousePath, tracesPath];
  for (const file of files) {
    const kb = (fs.statSync(file).size / 1024).toFixed(1);
    console.log(`Generated ${path.basename(file)} (${kb} KB)`);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const targetDir = process.argv[2]
    ? path.resolve(process.argv[2])
    : DEFAULT_OUT_DIR;
  generatePlaygroundSamples(targetDir).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
