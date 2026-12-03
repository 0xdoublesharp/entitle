import type { Knex } from "knex";

export const config = { transaction: false };

export async function up(db: Knex) {
  if (db.client.config.client === "mysql2") {
    // MySQL commits DDL independently. Include each table's constraints in the
    // CREATE statement so an interrupted migration can safely resume.
    await db.raw(`CREATE TABLE IF NOT EXISTS bundle_collections (
      id varchar(64) PRIMARY KEY, tenant_id varchar(64) NOT NULL,
      name varchar(150) NOT NULL, product_ids text NOT NULL,
      revision int NOT NULL, updated_at double NOT NULL,
      UNIQUE KEY bundle_collections_tenant_id (tenant_id, id),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    await db.raw(`CREATE TABLE IF NOT EXISTS bundle_offers (
      id varchar(64) PRIMARY KEY, tenant_id varchar(64) NOT NULL,
      slug varchar(100) NOT NULL, name varchar(150) NOT NULL, description text NOT NULL,
      status varchar(20) NOT NULL, stripe_price_id varchar(150) NOT NULL,
      unit_amount int NOT NULL, currency varchar(3) NOT NULL, rules mediumtext NOT NULL,
      revision int NOT NULL, updated_at double NOT NULL,
      UNIQUE KEY bundle_offers_tenant_id (tenant_id, id),
      UNIQUE KEY bundle_offers_slug (tenant_id, slug),
      UNIQUE KEY bundle_offers_price (tenant_id, stripe_price_id),
      INDEX bundle_offers_status (tenant_id, status),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    await db.raw(`CREATE TABLE IF NOT EXISTS bundle_orders (
      id varchar(64) PRIMARY KEY, tenant_id varchar(64) NOT NULL,
      offer_id varchar(64) NOT NULL, offer_name varchar(150) NOT NULL,
      customer_id varchar(64) NOT NULL, request_id varchar(150) NOT NULL, request_hash varchar(64) NOT NULL,
      stripe_price_id varchar(150) NOT NULL, unit_amount int NOT NULL, currency varchar(3) NOT NULL,
      stripe_customer_id varchar(150) NULL, stripe_account_id varchar(150) NULL,
      stripe_live_mode int NOT NULL, status varchar(20) NOT NULL,
      stripe_session_id varchar(150) NULL, stripe_payment_intent_id varchar(150) NULL,
      attempt_started_at double NULL, attempt_params mediumtext NULL,
      lease_owner varchar(64) NULL, lease_until double NOT NULL DEFAULT 0,
      created_at double NOT NULL, updated_at double NOT NULL,
      UNIQUE KEY bundle_orders_tenant_id (tenant_id, id),
      UNIQUE KEY bundle_orders_request (tenant_id, customer_id, request_id),
      UNIQUE KEY bundle_orders_session (tenant_id, stripe_session_id),
      UNIQUE KEY bundle_orders_intent (tenant_id, stripe_payment_intent_id),
      INDEX bundle_orders_recovery (tenant_id, status, lease_until),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (tenant_id, offer_id) REFERENCES bundle_offers(tenant_id, id),
      FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    await db.raw(`CREATE TABLE IF NOT EXISTS bundle_order_items (
      tenant_id varchar(64) NOT NULL, order_id varchar(64) NOT NULL, product_id varchar(64) NOT NULL,
      site_allowance int NOT NULL, license_id varchar(64) NULL,
      PRIMARY KEY (tenant_id, order_id, product_id),
      UNIQUE KEY bundle_order_items_license (tenant_id, license_id),
      FOREIGN KEY (tenant_id, order_id) REFERENCES bundle_orders(tenant_id, id),
      FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id),
      FOREIGN KEY (tenant_id, license_id) REFERENCES licenses(tenant_id, id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    return;
  }

  await db.transaction(async (tx) => {
    const create = async (
      name: string,
      schema: (t: Knex.CreateTableBuilder) => void,
    ) => {
      if (!(await tx.schema.hasTable(name)))
        await tx.schema.createTable(name, schema);
    };
    const own = (t: Knex.CreateTableBuilder) => {
      t.string("id", 64).primary();
      t.string("tenant_id", 64).notNullable().references("tenants.id");
      t.unique(["tenant_id", "id"]);
    };
    const ref = (
      t: Knex.CreateTableBuilder,
      column: string,
      other: string,
      nullable = false,
    ) => {
      const id = t.string(column, 64);
      if (!nullable) id.notNullable();
      t.foreign(["tenant_id", column])
        .references(["tenant_id", "id"])
        .inTable(other);
    };
    const money = (t: Knex.CreateTableBuilder) => {
      t.string("stripe_price_id", 150).notNullable();
      t.integer("unit_amount").notNullable();
      t.string("currency", 3).notNullable();
    };
    const edit = (t: Knex.CreateTableBuilder) => {
      t.integer("revision").notNullable();
      t.double("updated_at").notNullable();
    };

    await create("bundle_collections", (t) => {
      own(t);
      t.string("name", 150).notNullable();
      t.text("product_ids").notNullable();
      edit(t);
    });
    await create("bundle_offers", (t) => {
      own(t);
      t.string("slug", 100).notNullable();
      t.string("name", 150).notNullable();
      t.text("description").notNullable();
      t.string("status", 20).notNullable();
      money(t);
      t.text("rules").notNullable();
      edit(t);
      t.unique(["tenant_id", "slug"], { indexName: "bundle_offers_slug" });
      t.unique(["tenant_id", "stripe_price_id"], {
        indexName: "bundle_offers_price",
      });
      t.index(["tenant_id", "status"], "bundle_offers_status");
    });
    await create("bundle_orders", (t) => {
      own(t);
      ref(t, "offer_id", "bundle_offers");
      t.string("offer_name", 150).notNullable();
      ref(t, "customer_id", "customers");
      t.string("request_id", 150).notNullable();
      t.string("request_hash", 64).notNullable();
      money(t);
      for (const field of [
        "stripe_customer_id",
        "stripe_account_id",
        "stripe_session_id",
        "stripe_payment_intent_id",
      ])
        t.string(field, 150).nullable();
      t.integer("stripe_live_mode").notNullable();
      t.string("status", 20).notNullable();
      t.double("attempt_started_at").nullable();
      t.text("attempt_params").nullable();
      t.string("lease_owner", 64).nullable();
      t.double("lease_until").notNullable().defaultTo(0);
      t.double("created_at").notNullable();
      t.double("updated_at").notNullable();
      t.unique(["tenant_id", "customer_id", "request_id"], {
        indexName: "bundle_orders_request",
      });
      t.unique(["tenant_id", "stripe_session_id"], {
        indexName: "bundle_orders_session",
      });
      t.unique(["tenant_id", "stripe_payment_intent_id"], {
        indexName: "bundle_orders_intent",
      });
      t.index(["tenant_id", "status", "lease_until"], "bundle_orders_recovery");
    });
    await create("bundle_order_items", (t) => {
      t.string("tenant_id", 64).notNullable();
      ref(t, "order_id", "bundle_orders");
      ref(t, "product_id", "products");
      t.integer("site_allowance").notNullable();
      ref(t, "license_id", "licenses", true);
      t.primary(["tenant_id", "order_id", "product_id"]);
      t.unique(["tenant_id", "license_id"], {
        indexName: "bundle_order_items_license",
      });
    });
  });
}

export async function down(): Promise<void> {
  throw Error("Restore a backup to reverse migrations");
}
