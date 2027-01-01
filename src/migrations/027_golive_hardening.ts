import type { Knex } from "knex";

export const config = { transaction: false };
export async function up(db: Knex) {
  if (!(await db.schema.hasColumn("grants", "price_id")))
    await db.schema.alterTable("grants", (t) =>
      t.string("price_id", 150).nullable(),
    );
  if (!(await db.schema.hasColumn("grants", "subscription_id")))
    await db.schema.alterTable("grants", (t) =>
      t.string("subscription_id", 150).nullable(),
    );
  if (
    (await db.schema.hasTable("release_install_reports")) &&
    !(await db.schema.hasColumn("release_install_reports", "installation_row_id"))
  ) {
    await db.schema.alterTable("release_install_reports", (t) =>
      t.string("installation_row_id", 150).nullable(),
    );
  }
  if (db.client.config.client === "mysql2") {
    await db.raw(`CREATE TABLE IF NOT EXISTS renewal_checkouts (
      tenant_id varchar(64) NOT NULL,
      license_id varchar(64) NOT NULL,
      request_hash varchar(64) NOT NULL,
      attempt_id varchar(64) NOT NULL,
      stripe_session_id varchar(150) NULL,
      lease_owner varchar(64) NULL,
      lease_until double NOT NULL DEFAULT 0,
      updated_at double NOT NULL,
      PRIMARY KEY (tenant_id, license_id),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (tenant_id, license_id) REFERENCES licenses(tenant_id, id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  } else if (!(await db.schema.hasTable("renewal_checkouts"))) {
    await db.schema.createTable("renewal_checkouts", (t) => {
      t.string("tenant_id", 64).notNullable().references("tenants.id");
      t.string("license_id", 64).notNullable();
      t.string("request_hash", 64).notNullable();
      t.string("attempt_id", 64).notNullable();
      t.string("stripe_session_id", 150).nullable();
      t.string("lease_owner", 64).nullable();
      t.double("lease_until").notNullable().defaultTo(0);
      t.double("updated_at").notNullable();
      t.primary(["tenant_id", "license_id"]);
      t.foreign(["tenant_id", "license_id"])
        .references(["tenant_id", "id"])
        .inTable("licenses");
    });
  }

  // Backfill pre-027 regional grants from invoice_metrics + regional_prices so
  // recurring analytics report actual regional amounts before the next webhook.
  if (
    (await db.schema.hasTable("regional_prices")) &&
    (await db.schema.hasTable("invoice_metrics")) &&
    (await db.schema.hasColumn("invoice_metrics", "regional_country"))
  ) {
    const regionalGrants = await db("grants as g")
      .join("invoice_metrics as m", function () {
        this.on("m.tenant_id", "g.tenant_id").andOn("m.invoice_id", "g.invoice_id");
      })
      .whereNull("g.price_id")
      .whereNotNull("m.regional_country")
      .select<{
        tenant_id: string;
        id: string;
        plan_id: string;
        currency: string;
        paid_minor: number;
      }[]>("g.tenant_id", "g.id", "g.plan_id", "m.currency", "m.paid_minor");
    if (regionalGrants.length > 0) {
      const prices = await db("regional_prices").select<{
        tenant_id: string;
        id: string;
        plan_id: string;
        currency: string;
        unit_amount: number;
      }[]>("tenant_id", "id", "plan_id", "currency", "unit_amount");
      for (const grant of regionalGrants) {
        const candidates = prices.filter(
          (p) =>
            p.tenant_id === grant.tenant_id &&
            p.plan_id === grant.plan_id &&
            p.currency === grant.currency,
        );
        // Only backfill strictly unambiguous mappings. Multiple historical
        // regional prices for the same plan and currency cannot be safely
        // inferred from tax-inclusive paid_minor; canonical Stripe reconciliation
        // fills those from invoice line items.
        if (candidates.length === 1) {
          await db("grants")
            .where({ tenant_id: grant.tenant_id, id: grant.id })
            .whereNull("price_id")
            .update({ price_id: candidates[0]!.id });
        }
      }
    }
  }

  // Backfill unambiguous installation_row_id on pre-027 rollout reports so
  // closure anonymization isolates installations sharing a client ID.
  if (await db.schema.hasTable("release_install_reports")) {
    const unresolved = await db("release_install_reports as r")
      .join("releases as rel", function () {
        this.on("rel.tenant_id", "r.tenant_id").andOn("rel.id", "r.release_id");
      })
      .whereNull("r.installation_row_id")
      .distinct<{
        tenant_id: string;
        release_id: string;
        product_id: string;
        installation_id: string;
      }[]>("r.tenant_id", "r.release_id", "rel.product_id", "r.installation_id");
    if (unresolved.length > 0) {
      const matchesByKey = new Map<string, string[]>();
      const byTenant = new Map<string, Set<string>>();
      for (const row of unresolved) {
        const ids = byTenant.get(row.tenant_id) ?? new Set<string>();
        ids.add(row.installation_id);
        byTenant.set(row.tenant_id, ids);
      }
      for (const [tenantId, installationIds] of byTenant) {
        const idList = [...installationIds];
        for (let i = 0; i < idList.length; i += 500) {
          const installs = await db("installations as i")
            .join("licenses as l", function () {
              this.on("l.tenant_id", "i.tenant_id").andOn("l.id", "i.license_id");
            })
            .where("i.tenant_id", tenantId)
            .whereIn("i.installation_id", idList.slice(i, i + 500))
            .select<{
              id: string;
              tenant_id: string;
              product_id: string;
              installation_id: string;
            }[]>("i.id", "i.tenant_id", "l.product_id", "i.installation_id");
          for (const inst of installs) {
            const key = `${inst.tenant_id}\0${inst.product_id}\0${inst.installation_id}`;
            const list = matchesByKey.get(key) ?? [];
            if (list.length < 2) list.push(inst.id);
            matchesByKey.set(key, list);
          }
        }
      }
      for (const row of unresolved) {
        const matches = matchesByKey.get(
          `${row.tenant_id}\0${row.product_id}\0${row.installation_id}`,
        );
        if (matches?.length === 1) {
          await db("release_install_reports")
            .where({
              tenant_id: row.tenant_id,
              release_id: row.release_id,
              installation_id: row.installation_id,
            })
            .whereNull("installation_row_id")
            .update({ installation_row_id: matches[0]! });
        }
      }
    }
  }
}
export async function down(): Promise<void> {
  throw Error("Restore a backup to reverse migrations");
}
