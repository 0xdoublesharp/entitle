import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createDb, createTenant, migrate, reset, tables, type DB } from "../src/db.ts";
import { randomUUID } from "node:crypto";
import { down } from "../src/migrations/001_initial.ts";
import { down as downIdentity } from "../src/migrations/002_plugin_identity.ts";
import { down as downEvolution } from "../src/migrations/025_platform_evolution.ts";
import { up as workerGrantIndex } from "../src/migrations/017_worker_grant_index.ts";
import { up as workerPrivacyReceiptIndex } from "../src/migrations/018_worker_privacy_receipt_index.ts";
import { isolatedDatabase } from "./helpers/database.ts";

test("worker privacy metadata seeks bounded tenant and exact closure receipt prefixes", async () => {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/worker-privacy-index-");
  const db = createDb(`sqlite:${root}/db`);
  try {
    await db.schema.createTable("account_privacy_receipts", (table) => {
      table.string("id").primary();
      for (const name of ["tenant_id", "customer_id", "request_id"]) table.string(name).notNullable();
      table.text("details").notNullable();
    });
    await db.batchInsert("account_privacy_receipts", Array.from({ length: 1004 }, (_, i) => ({
      id: `receipt_${i}`, tenant_id: i < 1001 ? "foreign" : "target", customer_id: "customer", request_id: "request", details: "{}",
    })), 100);
    const query = () => db("account_privacy_receipts").where({ tenant_id: "target" })
      .select("id", db.raw("octet_length(details) as bytes")).limit(4);
    const plan = async (builder: ReturnType<typeof query>) => {
      const sql = builder.toSQL();
      const rows = await db.raw(`EXPLAIN QUERY PLAN ${sql.sql}`, sql.bindings);
      return rows.map((row: { detail: string }) => row.detail).join("\n");
    };
    assert.match(await plan(query()), /SCAN account_privacy_receipts/);
    await workerPrivacyReceiptIndex(db);
    await workerPrivacyReceiptIndex(db);
    assert.match(await plan(query()), /SEARCH account_privacy_receipts USING INDEX privacy_receipts_worker_scope \(tenant_id=\?\)/);
    assert.match(await plan(query().where({ customer_id: "customer", request_id: "request" })),
      /privacy_receipts_worker_scope \(tenant_id=\? AND customer_id=\? AND request_id=\?\)/);
    assert.equal((await query()).length, 3);
    assert.equal((await db("account_privacy_receipts").count({ count: "*" }).first())?.count, 1004);
  } finally {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("worker grant reads seek to one license without scanning unrelated grants or sorting its entire history", async () => {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/worker-grant-index-");
  const db = createDb(`sqlite:${root}/db`);
  try {
    await db.schema.createTable("grants", (table) => {
      for (const name of ["tenant_id", "id", "license_id"]) table.string(name).notNullable();
      for (const name of ["period_start", "period_end", "paid_at"]) table.double(name).notNullable();
      table.primary(["tenant_id", "id"]);
    });
    await db.batchInsert("grants", Array.from({ length: 403 }, (_, i) => ({
      tenant_id: "tenant", id: String(i), license_id: i < 400 ? `unrelated_${i}` : "target",
      period_start: i, period_end: i + 1, paid_at: i,
    })), 100);
    const query = () => db("grants").where({ tenant_id: "tenant", license_id: "target" })
      .orderBy("period_start", "desc").orderBy("paid_at", "desc").orderBy("id", "desc").limit(4);
    const plan = async (builder: ReturnType<typeof query>) => {
      const sql = builder.toSQL();
      const rows = await db.raw(`EXPLAIN QUERY PLAN ${sql.sql}`, sql.bindings);
      return rows.map((row: { detail: string }) => row.detail).join("\n");
    };
    assert.match(await plan(query()), /TEMP B-TREE/, "the old index needs an unbounded sort");
    await workerGrantIndex(db);
    await workerGrantIndex(db);
    const ordered = await plan(query());
    assert.match(ordered, /SEARCH grants USING INDEX grants_worker_license_order \(tenant_id=\? AND license_id=\?\)/);
    assert.doesNotMatch(ordered, /TEMP B-TREE/);
    const preflight = await plan(query().clearOrder().clearSelect().select(db.raw("1 as worker_record")));
    assert.match(preflight, /COVERING INDEX grants_worker_license_order/);
    assert.deepEqual((await query()).map((row) => row.id), ["402", "401", "400"]);
  } finally {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("database URLs select the actual dialect, and generated SQL uses that engine quoting", async () => {
  for (const [url, client, quote] of [
    ["postgresql://fixture:fixture@127.0.0.1/fixture", "pg", '"'],
    ["mysql://fixture:fixture@127.0.0.1/fixture", "mysql2", "`"],
  ]) {
    const db = createDb(url!);
    try {
      assert.equal(db.client.config.client, client);
      assert.match(
        db("licenses").where({ id: "license" }).toSQL().sql,
        new RegExp(`${quote}licenses${quote}`),
      );
    } finally {
      await db.destroy();
    }
  }
});
test("SQLite migration preserves constraints and reruns without deleting records; destructive rollback is refused", async () => {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/migrations-");
  const db = createDb(`sqlite:${root}/database.sqlite`);
  try {
    await migrate(db);
    await db("products").insert({
      tenant_id: "primary",
      id: "prod",
      slug: "product",
      name: "Product",
    });
    assert.equal((await db("products").first()).plugin_basename, null);
    await db("products")
      .where({ id: "prod" })
      .update({ plugin_basename: "product/bootstrap.php" });
    await migrate(db);
    assert.equal((await db("products")).length, 1);
    assert.equal(
      (await db("products").first()).plugin_basename,
      "product/bootstrap.php",
    );
    assert.deepEqual(await db("knex_migrations").orderBy("id").pluck("name"), [
      "001_initial",
      "002_plugin_identity",
      "003_tenants",
      "004_stripe_status",
      "005_security",
      "006_checkout",
      "007_frameworks",
      "008_commerce",
      "009_accounts",
      "010_operations",
      "011_sandboxes",
      "012_business_events",
      "013_platform_price_history",
      "014_complimentary_licenses",
      "015_workspace_archive",
      "016_worker_continuations",
      "017_worker_grant_index",
      "018_worker_privacy_receipt_index",
      "019_oidc_publishing",
      "020_strong_reauthentication",
      "021_auth_capabilities",
      "022_plan_catalog_fields",
      "023_licensing_commerce_growth",
      "024_bundle_offers",
      "025_platform_evolution",
      "026_regional_pricing",
      "027_golive_hardening",
    ]);
    await assert.rejects(
      db("plans").insert({
        tenant_id: "primary",
        id: "orphan",
        product_id: "missing",
        name: "Plan",
        site_allowance: 1,
        stripe_price_id: "price_missing",
      }),
      /FOREIGN KEY/,
    );
    await assert.rejects(down(), /Restore a backup/);
    await assert.rejects(downIdentity(), /Restore a backup/);
    await assert.rejects(downEvolution(), /Restore a backup/);
    const { up: upGoLive, down: downGoLive, config: goLiveConfig } = await import(
      "../src/migrations/027_golive_hardening.ts"
    );
    assert.equal(goLiveConfig.transaction, false);
    await upGoLive(db);
    await assert.rejects(downGoLive(), /Restore a backup/);
    assert.equal((await db("products")).length, 1);
  } finally {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("plan catalog migration resumes after a partially applied schema change", async () => {
  const db = createDb("sqlite::memory:");
  try {
    const { up, down, config } = await import("../src/migrations/022_plan_catalog_fields.ts");
    assert.equal(config.transaction, false);
    await migrate(db);
    await db.schema.alterTable("plans", (table) => {
      table.dropColumns("unit_amount", "billing_interval", "archived_at");
    });
    await db("knex_migrations").where({ name: "022_plan_catalog_fields" }).delete();
    await db("products").insert({
      tenant_id: "primary", id: "legacy", slug: "legacy", name: "Legacy",
    });
    await db("plans").insert({
      tenant_id: "primary", id: "legacy-plan", product_id: "legacy", name: "Legacy",
      site_allowance: 1, stripe_price_id: "price_legacy",
    });
    await migrate(db);
    await up(db);
    const plan = await db("plans").where({ id: "legacy-plan" }).first();
    assert.equal(plan.unit_amount, null);
    assert.equal(plan.currency, null);
    assert.equal(plan.billing_interval, null);
    assert.equal(plan.archived_at, null);
    const snapshot = { unit_amount: 2400, currency: "usd", billing_interval: "month", archived_at: Date.now() };
    await db("plans").where({ id: plan.id }).update(snapshot);
    await up(db);
    assert.deepEqual(await db("plans").where({ id: plan.id }).first(), { ...plan, ...snapshot });
    await assert.rejects(down(), /Restore a backup/);
  } finally {
    await db.destroy();
  }
});

test("worker checkpoints survive migration resume and payment history rollback requires a backup", async () => {
  const db = createDb("sqlite::memory:");
  try {
    await migrate(db);
    const checkpoints =
      await import("../src/migrations/016_worker_continuations.ts");
    const grantIndex =
      await import("../src/migrations/017_worker_grant_index.ts");
    const privacyIndex =
      await import("../src/migrations/018_worker_privacy_receipt_index.ts");
    const commerce =
      await import("../src/migrations/023_licensing_commerce_growth.ts");
    const continuation = {
      scope: "test-checkout",
      slot: "session",
      payload: '{"phase":"settled"}',
      updated_at: 3000,
      completed: 0,
      lease_owner: "test-worker",
    };
    const fact = {
      scope: continuation.scope,
      slot: continuation.slot,
      kind: "payment",
      id: "session-id",
      payload: '{"amount":1200}',
      position: 1,
    };
    await db("worker_continuations").insert(continuation);
    await db("worker_continuation_facts").insert(fact);
    await checkpoints.up(db);
    assert.deepEqual(await db("worker_continuations").first(), continuation);
    assert.deepEqual(await db("worker_continuation_facts").first(), fact);
    await assert.rejects(
      checkpoints.down(),
      /requires restoring a matching backup/,
    );
    for (const migration of [grantIndex, privacyIndex, commerce])
      await assert.rejects(migration.down(), /Restore a backup/);
    assert.deepEqual(await db("worker_continuations").first(), continuation);
  } finally {
    await db.destroy();
  }
});

for (const [engine, url] of [
  ["SQLite", ""],
  ["PostgreSQL", process.env.TEST_POSTGRES_DATABASE_URL],
  ["MySQL", process.env.TEST_MYSQL_DATABASE_URL],
] as const)
  test(
    `${engine} bundle migration resumes with existing orders and enforces tenant and retry constraints`,
    { skip: url === undefined },
    async () => {
      const fixture = await isolatedDatabase("sqlite::memory:", url);
      const { db } = fixture;
      try {
        const { up, down } =
          await import("../src/migrations/024_bundle_offers.ts");
        await migrate(db);
        await createTenant(db, { id: "other", slug: "other", name: "Other" });
        await db("products").insert([
          {
            tenant_id: "primary",
            id: "product",
            slug: "product",
            name: "Product",
          },
          {
            tenant_id: "other",
            id: "foreign",
            slug: "foreign",
            name: "Foreign",
          },
        ]);
        await db("customers").insert({
          tenant_id: "primary",
          id: "buyer",
          email: "buyer@example.test",
        });
        const price = {
          stripe_price_id: "price_bundle",
          unit_amount: 1200,
          currency: "usd",
        };
        await db("bundle_offers").insert({
          tenant_id: "primary",
          id: "offer",
          slug: "offer",
          name: "Offer",
          description: "",
          status: "published",
          rules: "{}",
          revision: 1,
          updated_at: 1,
          ...price,
        });
        const order = {
          tenant_id: "primary",
          id: "order",
          offer_id: "offer",
          offer_name: "Offer",
          customer_id: "buyer",
          request_id: "request",
          request_hash: "hash",
          stripe_live_mode: 0,
          status: "pending",
          created_at: 1,
          updated_at: 1,
          ...price,
        };
        await db("bundle_orders").insert(order);
        await db.schema.dropTable("bundle_order_items");
        await db("knex_migrations")
          .where({ name: "024_bundle_offers" })
          .delete();
        await migrate(db);
        await up(db);
        assert.equal(
          (await db("bundle_orders").where({ id: "order" }).first())
            .lease_until,
          0,
        );
        await assert.rejects(
          db("bundle_orders").insert({ ...order, id: "duplicate" }),
          /unique constraint|duplicate entry/i,
        );
        const item = {
          tenant_id: "primary",
          order_id: "order",
          product_id: "product",
          site_allowance: 1,
        };
        await db("bundle_order_items").insert(item);
        await assert.rejects(
          db("bundle_order_items").insert({ ...item, product_id: "foreign" }),
          /foreign key constraint/i,
        );
        await assert.rejects(
          db("bundle_order_items").insert(item),
          /unique constraint|duplicate entry/i,
        );
        await assert.rejects(down(), /Restore a backup/);
        await reset(db);
        assert.deepEqual(await db("bundle_orders"), []);
      } finally {
        await fixture.close();
      }
    },
  );

test(
  "real MySQL migration preserves Unicode, case-sensitive provider IDs, constraints and rerun state",
  {
    skip: process.env.TEST_MYSQL_DATABASE_URL
      ? false
      : "Set TEST_MYSQL_DATABASE_URL to exercise the real MySQL migration.",
  },
  async () => {
    const connection = new URL(process.env.TEST_MYSQL_DATABASE_URL!);
    assert.equal(connection.protocol, "mysql:");
    const databaseName =
      "entitle_migration_" + randomUUID().replaceAll("-", "");
    const adminConnection = new URL(connection);
    adminConnection.pathname = "/mysql";
    const admin = createDb(adminConnection.href);
    let database: DB | undefined;
    let created = false;
    try {
      // A case-insensitive database default makes the migration's per-table
      // binary collation observable rather than inheriting the desired result.
      await admin.raw(
        "CREATE DATABASE ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci",
        [databaseName],
      );
      created = true;
      connection.pathname = "/" + databaseName;
      database = createDb(connection.href);
      await migrate(database);
      const collations = await database("information_schema.tables")
        .select({ name: "TABLE_NAME", collation: "TABLE_COLLATION" })
        .where({ TABLE_SCHEMA: databaseName })
        .whereIn("TABLE_NAME", ["locks", "tenants", ...tables]);
      assert.equal(collations.length, tables.length + 2);
      for (const table of collations)
        assert.equal(table.collation, "utf8mb4_bin", table.name);
      assert.deepEqual(await database("locks").orderBy("id").pluck("id"), [
        "auth",
        "billing",
        "email",
        "primary:auth",
        "primary:billing",
        "primary:email",
        "primary:schema",
        "primary:work",
        "schema",
        "work",
      ]);
      await database("products").insert({
        tenant_id: "primary",
        id: "product",
        slug: "unicode-pro",
        name: "Pro 🎹",
      });
      await database("plans").insert([
        {
          tenant_id: "primary",
          id: "upper",
          product_id: "product",
          name: "Upper provider ID",
          site_allowance: 1,
          stripe_price_id: "price_Case",
        },
        {
          tenant_id: "primary",
          id: "lower",
          product_id: "product",
          name: "Lower provider ID",
          site_allowance: 5,
          stripe_price_id: "price_case",
        },
      ]);
      assert.equal(
        (await database("plans")).length,
        2,
        "Provider IDs with distinct case must remain distinct.",
      );
      await assert.rejects(
        database("plans").insert({
          tenant_id: "primary",
          id: "duplicate",
          product_id: "product",
          name: "Duplicate",
          site_allowance: 1,
          stripe_price_id: "price_Case",
        }),
        { code: "ER_DUP_ENTRY" },
      );
      await assert.rejects(
        database("plans").insert({
          tenant_id: "primary",
          id: "orphan",
          product_id: "missing",
          name: "Orphan",
          site_allowance: 1,
          stripe_price_id: "price_orphan",
        }),
        { code: "ER_NO_REFERENCED_ROW_2" },
      );
      await migrate(database);
      assert.equal(
        (await database("products").where({ id: "product" }).first()).name,
        "Pro 🎹",
      );
      assert.equal((await database("plans")).length, 2);
      assert.deepEqual(await database("knex_migrations").orderBy("id").select("name"), [
        { name: "001_initial" },
        { name: "002_plugin_identity" },
        { name: "003_tenants" },
        { name: "004_stripe_status" },
        { name: "005_security" },
        { name: "006_checkout" },
        { name: "007_frameworks" },
        { name: "008_commerce" },
        { name: "009_accounts" },
        { name: "010_operations" },
        { name: "011_sandboxes" },
        { name: "012_business_events" },
        { name: "013_platform_price_history" },
        { name: "014_complimentary_licenses" },
        { name: "015_workspace_archive" },
        { name: "016_worker_continuations" },
        { name: "017_worker_grant_index" },
        { name: "018_worker_privacy_receipt_index" },
        { name: "019_oidc_publishing" },
        { name: "020_strong_reauthentication" },
        { name: "021_auth_capabilities" },
        { name: "022_plan_catalog_fields" },
        { name: "023_licensing_commerce_growth" },
        { name: "024_bundle_offers" },
        { name: "025_platform_evolution" },
        { name: "026_regional_pricing" },
        { name: "027_golive_hardening" },
      ]);
    } finally {
      try {
        await database?.destroy();
        if (created) await admin.raw("DROP DATABASE ??", [databaseName]);
      } finally {
        await admin.destroy();
      }
    }
  },
);

test("migration002 upgrades existing products without changing original migration data", async () => {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/migration-upgrade-");
  const db = createDb(`sqlite:${root}/db`);
  try {
    await db.migrate.latest({
      migrationSource: {
        getMigrations: async () => ["001_initial"],
        getMigrationName: (name: string) => name,
        getMigration: async () => import("../src/migrations/001_initial.ts"),
      },
    });
    await db("products").insert({
      id: "legacy",
      slug: "legacy",
      name: "Legacy",
    });
    await migrate(db);
    assert.deepEqual(await db("knex_migrations").orderBy("id").pluck("name"), [
      "001_initial",
      "002_plugin_identity",
      "003_tenants",
      "004_stripe_status",
      "005_security",
      "006_checkout",
      "007_frameworks",
      "008_commerce",
      "009_accounts",
      "010_operations",
      "011_sandboxes",
      "012_business_events",
      "013_platform_price_history",
      "014_complimentary_licenses",
      "015_workspace_archive",
      "016_worker_continuations",
      "017_worker_grant_index",
      "018_worker_privacy_receipt_index",
      "019_oidc_publishing",
      "020_strong_reauthentication",
      "021_auth_capabilities",
      "022_plan_catalog_fields",
      "023_licensing_commerce_growth",
      "024_bundle_offers",
      "025_platform_evolution",
      "026_regional_pricing",
      "027_golive_hardening",
    ]);
    assert.equal(
      (await db("products").where({ id: "legacy" }).first()).plugin_basename,
      null,
    );
    await db("products")
      .where({ id: "legacy" })
      .update({ plugin_basename: "legacy/bootstrap.php" });
    await migrate(db);
    assert.equal(
      (await db("products").where({ id: "legacy" }).first()).plugin_basename,
      "legacy/bootstrap.php",
    );
  } finally {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  }
});
