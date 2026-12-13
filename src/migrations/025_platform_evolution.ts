import type { Knex } from "knex";

export const config = { transaction: false };

export async function up(db: Knex) {
  const mysql = db.client.config.client === "mysql2";

  const addColumnIfMissing = async (
    table: string,
    column: string,
    define: (t: Knex.AlterTableBuilder) => void,
  ) => {
    if (!(await db.schema.hasColumn(table, column))) {
      await db.schema.alterTable(table, define);
    }
  };

  // 1. Release channels, staged rollouts, and installation channel/version tracking
  await addColumnIfMissing("releases", "channel", (t) => {
    t.string("channel", 32).notNullable().defaultTo("mainline");
  });
  await addColumnIfMissing("releases", "rollout_percent", (t) => {
    t.integer("rollout_percent").notNullable().defaultTo(100);
  });
  await addColumnIfMissing("releases", "rollout_paused", (t) => {
    t.integer("rollout_paused").notNullable().defaultTo(0);
  });
  await addColumnIfMissing("installations", "channel", (t) => {
    t.string("channel", 32).notNullable().defaultTo("mainline");
  });
  await addColumnIfMissing("installations", "current_version", (t) => {
    t.string("current_version", 60).nullable();
  });
  await addColumnIfMissing("oidc_publishers", "allowed_channels", (t) => {
    t.text("allowed_channels").nullable();
  });

  // 2. Feature-level entitlements and per-tenant Ed25519 signing keys
  await addColumnIfMissing("plans", "features", (t) => {
    t.text("features").nullable();
  });
  await addColumnIfMissing("licenses", "feature_overrides", (t) => {
    t.text("feature_overrides").nullable();
  });
  await addColumnIfMissing("tenants", "signing_public_key", (t) => {
    t.text("signing_public_key").nullable();
  });
  await addColumnIfMissing("tenants", "signing_private_key_cipher", (t) => {
    t.text("signing_private_key_cipher").nullable();
  });

  if (mysql) {
    await db.raw(`CREATE TABLE IF NOT EXISTS release_install_reports (
      id varchar(64) PRIMARY KEY,
      tenant_id varchar(64) NOT NULL,
      release_id varchar(64) NOT NULL,
      installation_id varchar(150) NOT NULL,
      status varchar(20) NOT NULL,
      from_version varchar(60) NULL,
      error_code varchar(100) NULL,
      reported_at double NOT NULL,
      UNIQUE KEY release_install_reports_tenant_id (tenant_id, id),
      INDEX release_install_reports_release_status (tenant_id, release_id, status),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (tenant_id, release_id) REFERENCES releases(tenant_id, id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);

    await db.raw(`CREATE TABLE IF NOT EXISTS affiliates (
      id varchar(64) PRIMARY KEY,
      tenant_id varchar(64) NOT NULL,
      name varchar(150) NOT NULL,
      email varchar(254) NOT NULL,
      status varchar(20) NOT NULL,
      commission_type varchar(20) NOT NULL,
      commission_value int NOT NULL,
      recurring int NOT NULL DEFAULT 0,
      hold_days int NOT NULL DEFAULT 14,
      created_at double NOT NULL,
      updated_at double NOT NULL,
      UNIQUE KEY affiliates_tenant_id (tenant_id, id),
      UNIQUE KEY affiliates_tenant_email (tenant_id, email),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);

    await db.raw(`CREATE TABLE IF NOT EXISTS affiliate_codes (
      id varchar(64) PRIMARY KEY,
      tenant_id varchar(64) NOT NULL,
      affiliate_id varchar(64) NOT NULL,
      code varchar(64) NOT NULL,
      product_id varchar(64) NULL,
      promotion_code varchar(64) NULL,
      active int NOT NULL DEFAULT 1,
      clicks int NOT NULL DEFAULT 0,
      created_at double NOT NULL,
      UNIQUE KEY affiliate_codes_tenant_id (tenant_id, id),
      UNIQUE KEY affiliate_codes_tenant_code (tenant_id, code),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (tenant_id, affiliate_id) REFERENCES affiliates(tenant_id, id),
      FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);

    await db.raw(`CREATE TABLE IF NOT EXISTS affiliate_commissions (
      id varchar(64) PRIMARY KEY,
      tenant_id varchar(64) NOT NULL,
      affiliate_id varchar(64) NOT NULL,
      affiliate_code_id varchar(64) NOT NULL,
      license_id varchar(64) NULL,
      customer_id varchar(64) NULL,
      order_reference varchar(150) NOT NULL,
      currency varchar(3) NOT NULL,
      gross_minor int NOT NULL,
      commission_minor int NOT NULL,
      status varchar(20) NOT NULL,
      available_at double NOT NULL,
      paid_at double NULL,
      reversed_at double NULL,
      created_at double NOT NULL,
      UNIQUE KEY affiliate_commissions_tenant_id (tenant_id, id),
      UNIQUE KEY affiliate_commissions_order_ref (tenant_id, order_reference),
      INDEX affiliate_commissions_affiliate_status (tenant_id, affiliate_id, status),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (tenant_id, affiliate_id) REFERENCES affiliates(tenant_id, id),
      FOREIGN KEY (tenant_id, affiliate_code_id) REFERENCES affiliate_codes(tenant_id, id),
      FOREIGN KEY (tenant_id, license_id) REFERENCES licenses(tenant_id, id),
      FOREIGN KEY (tenant_id, customer_id) REFERENCES customers(tenant_id, id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);

    await db.raw(`CREATE TABLE IF NOT EXISTS seller_invitations (
      id varchar(64) PRIMARY KEY,
      tenant_id varchar(64) NOT NULL,
      email varchar(254) NOT NULL,
      role varchar(20) NOT NULL,
      token_hash varchar(64) NOT NULL,
      invited_by varchar(64) NOT NULL,
      expires_at double NOT NULL,
      accepted_at double NULL,
      revoked_at double NULL,
      created_at double NOT NULL,
      UNIQUE KEY seller_invitations_tenant_id (tenant_id, id),
      UNIQUE KEY seller_invitations_token_hash (token_hash),
      INDEX seller_invitations_tenant_email (tenant_id, email),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);

    await db.raw(`CREATE TABLE IF NOT EXISTS activation_pairings (
      id varchar(64) PRIMARY KEY,
      tenant_id varchar(64) NOT NULL,
      product_id varchar(64) NOT NULL,
      installation_id varchar(150) NOT NULL,
      site_url varchar(500) NOT NULL,
      installation_label varchar(120) NULL,
      kind varchar(20) NOT NULL,
      device_code_hash varchar(64) NOT NULL,
      user_code varchar(16) NOT NULL,
      code_challenge varchar(128) NULL,
      status varchar(20) NOT NULL,
      approved_license_id varchar(64) NULL,
      approved_customer_id varchar(64) NULL,
      expires_at double NOT NULL,
      created_at double NOT NULL,
      UNIQUE KEY activation_pairings_tenant_id (tenant_id, id),
      UNIQUE KEY activation_pairings_device_code (device_code_hash),
      UNIQUE KEY activation_pairings_tenant_user_code (tenant_id, user_code),
      INDEX activation_pairings_status_expiry (tenant_id, status, expires_at),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id),
      FOREIGN KEY (tenant_id, approved_license_id) REFERENCES licenses(tenant_id, id),
      FOREIGN KEY (tenant_id, approved_customer_id) REFERENCES customers(tenant_id, id)
    ) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);

    await db.raw(`CREATE TABLE IF NOT EXISTS integration_telemetry (
      tenant_id varchar(64) NOT NULL,
      product_id varchar(64) NOT NULL,
      first_release_at double NULL,
      first_activation_at double NULL,
      first_update_check_at double NULL,
      first_download_at double NULL,
      first_install_report_at double NULL,
      last_event_at double NOT NULL,
      PRIMARY KEY (tenant_id, product_id),
      FOREIGN KEY (tenant_id) REFERENCES tenants(id),
      FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id)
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
      const col = t.string(column, 64);
      if (!nullable) col.notNullable();
      t.foreign(["tenant_id", column])
        .references(["tenant_id", "id"])
        .inTable(other);
    };

    await create("release_install_reports", (t) => {
      own(t);
      ref(t, "release_id", "releases");
      t.string("installation_id", 150).notNullable();
      t.string("status", 20).notNullable();
      t.string("from_version", 60).nullable();
      t.string("error_code", 100).nullable();
      t.double("reported_at").notNullable();
      t.index(
        ["tenant_id", "release_id", "status"],
        "release_install_reports_release_status",
      );
    });

    await create("affiliates", (t) => {
      own(t);
      t.string("name", 150).notNullable();
      t.string("email", 254).notNullable();
      t.string("status", 20).notNullable();
      t.string("commission_type", 20).notNullable();
      t.integer("commission_value").notNullable();
      t.integer("recurring").notNullable().defaultTo(0);
      t.integer("hold_days").notNullable().defaultTo(14);
      t.double("created_at").notNullable();
      t.double("updated_at").notNullable();
      t.unique(["tenant_id", "email"], { indexName: "affiliates_tenant_email" });
    });

    await create("affiliate_codes", (t) => {
      own(t);
      ref(t, "affiliate_id", "affiliates");
      t.string("code", 64).notNullable();
      ref(t, "product_id", "products", true);
      t.string("promotion_code", 64).nullable();
      t.integer("active").notNullable().defaultTo(1);
      t.integer("clicks").notNullable().defaultTo(0);
      t.double("created_at").notNullable();
      t.unique(["tenant_id", "code"], {
        indexName: "affiliate_codes_tenant_code",
      });
    });

    await create("affiliate_commissions", (t) => {
      own(t);
      ref(t, "affiliate_id", "affiliates");
      ref(t, "affiliate_code_id", "affiliate_codes");
      ref(t, "license_id", "licenses", true);
      ref(t, "customer_id", "customers", true);
      t.string("order_reference", 150).notNullable();
      t.string("currency", 3).notNullable();
      t.integer("gross_minor").notNullable();
      t.integer("commission_minor").notNullable();
      t.string("status", 20).notNullable();
      t.double("available_at").notNullable();
      t.double("paid_at").nullable();
      t.double("reversed_at").nullable();
      t.double("created_at").notNullable();
      t.unique(["tenant_id", "order_reference"], {
        indexName: "affiliate_commissions_order_ref",
      });
      t.index(
        ["tenant_id", "affiliate_id", "status"],
        "affiliate_commissions_affiliate_status",
      );
    });

    await create("seller_invitations", (t) => {
      own(t);
      t.string("email", 254).notNullable();
      t.string("role", 20).notNullable();
      t.string("token_hash", 64).notNullable().unique();
      t.string("invited_by", 64).notNullable();
      t.double("expires_at").notNullable();
      t.double("accepted_at").nullable();
      t.double("revoked_at").nullable();
      t.double("created_at").notNullable();
      t.index(["tenant_id", "email"], "seller_invitations_tenant_email");
    });

    await create("activation_pairings", (t) => {
      own(t);
      ref(t, "product_id", "products");
      t.string("installation_id", 150).notNullable();
      t.string("site_url", 500).notNullable();
      t.string("installation_label", 120).nullable();
      t.string("kind", 20).notNullable();
      t.string("device_code_hash", 64).notNullable().unique();
      t.string("user_code", 16).notNullable();
      t.string("code_challenge", 128).nullable();
      t.string("status", 20).notNullable();
      ref(t, "approved_license_id", "licenses", true);
      ref(t, "approved_customer_id", "customers", true);
      t.double("expires_at").notNullable();
      t.double("created_at").notNullable();
      t.unique(["tenant_id", "user_code"], {
        indexName: "activation_pairings_tenant_user_code",
      });
      t.index(
        ["tenant_id", "status", "expires_at"],
        "activation_pairings_status_expiry",
      );
    });

    await create("integration_telemetry", (t) => {
      t.string("tenant_id", 64).notNullable().references("tenants.id");
      ref(t, "product_id", "products");
      t.double("first_release_at").nullable();
      t.double("first_activation_at").nullable();
      t.double("first_update_check_at").nullable();
      t.double("first_download_at").nullable();
      t.double("first_install_report_at").nullable();
      t.double("last_event_at").notNullable();
      t.primary(["tenant_id", "product_id"]);
    });
  });
}

export async function down(): Promise<void> {
  throw Error("Restore a backup to reverse migrations");
}
