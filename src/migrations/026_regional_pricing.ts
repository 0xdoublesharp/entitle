import type { Knex } from "knex";

export const config = { transaction: false };
export async function up(db: Knex) {
  if (!(await db.schema.hasColumn("tenants", "regional_pricing")))
    await db.schema.alterTable("tenants", (t) =>
      t.text("regional_pricing").nullable(),
    );
  if (!(await db.schema.hasColumn("invoice_metrics", "regional_country")))
    await db.schema.alterTable("invoice_metrics", (t) =>
      t.string("regional_country", 2).nullable(),
    );
  if (!(await db.schema.hasColumn("invoice_metrics", "regional_review")))
    await db.schema.alterTable("invoice_metrics", (t) =>
      t.integer("regional_review").notNullable().defaultTo(0),
    );
  if (db.client.config.client === "mysql2") {
    await db.raw(`CREATE TABLE IF NOT EXISTS regional_prices (
      tenant_id varchar(64) NOT NULL, id varchar(150) NOT NULL,
      plan_id varchar(64) NOT NULL, currency varchar(3) NOT NULL, unit_amount int NOT NULL,
      PRIMARY KEY (tenant_id, id),
      UNIQUE KEY regional_prices_amount (tenant_id, plan_id, currency, unit_amount),
      FOREIGN KEY (tenant_id, plan_id) REFERENCES plans(tenant_id, id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  } else if (!(await db.schema.hasTable("regional_prices")))
    await db.schema.createTable("regional_prices", (t) => {
      t.string("tenant_id", 64).notNullable();
      t.string("id", 150).notNullable();
      t.string("plan_id", 64).notNullable();
      t.string("currency", 3).notNullable();
      t.integer("unit_amount").notNullable();
      t.primary(["tenant_id", "id"]);
      t.foreign(["tenant_id", "plan_id"])
        .references(["tenant_id", "id"])
        .inTable("plans");
      t.unique(["tenant_id", "plan_id", "currency", "unit_amount"]);
    });
}
export async function down(): Promise<void> {
  throw Error("Restore a backup to reverse migrations");
}
