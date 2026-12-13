import { createHash, randomBytes, randomUUID } from "node:crypto";
import { recordBusinessEvent } from "./business-events.ts";
import { equal, hash, random, seal } from "./crypto.ts";
import {
  lock,
  type DB,
  type Installation,
  type License,
  type TenantContext,
  type Tx,
} from "./db.ts";
import { AppError, check } from "./errors.ts";
import {
  installationExempt,
  normalizeSite,
  productActivationKind,
  type Licenses,
} from "./licensing.ts";

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PKCE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const PAIRING_TTL_MS = 600_000;

export type PairingKind = "browser" | "device";
export type IntegrationSignal =
  | "release"
  | "activation"
  | "update_check"
  | "download"
  | "install_report";

interface PairingRow {
  id: string;
  tenant_id: string;
  product_id: string;
  installation_id: string;
  site_url: string;
  installation_label: string | null;
  kind: PairingKind;
  device_code_hash: string;
  user_code: string;
  code_challenge: string | null;
  status: "pending" | "approved" | "denied" | "consumed" | "expired";
  approved_license_id: string | null;
  approved_customer_id: string | null;
  expires_at: number;
  created_at: number;
}

export interface ProductIntegrationDiagnostic {
  productId: string;
  productSlug: string;
  productName: string;
  framework: string;
  productConfigured: boolean;
  plansConfigured: boolean;
  releasePublished: boolean;
  activationObserved: boolean;
  updateCheckObserved: boolean;
  downloadObserved: boolean;
  installReportObserved: boolean;
  counts: {
    plans: number;
    releases: number;
    licenses: number;
    installations: number;
  };
  timestamps: {
    firstReleaseAt: number | null;
    firstActivationAt: number | null;
    firstUpdateCheckAt: number | null;
    firstDownloadAt: number | null;
    firstInstallReportAt: number | null;
    lastEventAt: number | null;
  };
}

const SIGNAL_COLUMN: Record<IntegrationSignal, string> = {
  release: "first_release_at",
  activation: "first_activation_at",
  update_check: "first_update_check_at",
  download: "first_download_at",
  install_report: "first_install_report_at",
};

function generateUserCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += USER_CODE_ALPHABET[bytes[i]! & 31]!;
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function normalizeUserCode(input: string): string {
  const clean = input
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  check(
    clean.length === 8,
    400,
    "invalid_user_code",
    "Enter an 8-character pairing code.",
  );
  return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

export async function recordIntegrationSignal(
  db: Tx,
  tenantId: string,
  productId: string,
  signal: IntegrationSignal,
  now = Date.now(),
): Promise<void> {
  const column = SIGNAL_COLUMN[signal];
  await db("integration_telemetry")
    .insert({
      tenant_id: tenantId,
      product_id: productId,
      [column]: now,
      last_event_at: now,
    })
    .onConflict(["tenant_id", "product_id"])
    .merge({
      [column]: db.raw("COALESCE(??.??, ?)", [
        "integration_telemetry",
        column,
        now,
      ]),
      last_event_at: now,
    });
}

function toCountMap(
  rows: ReadonlyArray<{ product_id: string; total: string | number }>,
): Map<string, number> {
  return new Map(rows.map((row) => [row.product_id, Number(row.total)]));
}

function toTimestamp(value: number | null | undefined): number | null {
  return value == null ? null : Number(value);
}

export async function getIntegrationDiagnostics(
  db: DB,
  tenantId: string,
  productId?: string,
): Promise<ProductIntegrationDiagnostic[]> {
  const productsQuery = db("products")
    .leftJoin("integration_telemetry as telemetry", function () {
      this.on("telemetry.product_id", "products.id").andOn(
        "telemetry.tenant_id",
        "products.tenant_id",
      );
    })
    .where("products.tenant_id", tenantId)
    .orderBy("products.slug")
    .select<{
      id: string;
      slug: string;
      name: string;
      framework: string;
      first_release_at: number | null;
      first_activation_at: number | null;
      first_update_check_at: number | null;
      first_download_at: number | null;
      first_install_report_at: number | null;
      last_event_at: number | null;
    }[]>(
      "products.id",
      "products.slug",
      "products.name",
      "products.framework",
      "telemetry.first_release_at",
      "telemetry.first_activation_at",
      "telemetry.first_update_check_at",
      "telemetry.first_download_at",
      "telemetry.first_install_report_at",
      "telemetry.last_event_at",
    );
  if (productId !== undefined) {
    productsQuery.andWhere("products.id", productId);
  }
  const products = await productsQuery;
  if (!products.length) return [];

  type CountRow = { product_id: string; total: string | number };
  const [planRows, releaseRows, licenseRows, installationRows] =
    await Promise.all([
      db("plans")
        .where({ tenant_id: tenantId })
        .whereNull("archived_at")
        .groupBy("product_id")
        .count({ total: "id" })
        .select<CountRow[]>("product_id"),
      db("releases")
        .where({ tenant_id: tenantId, withdrawn: 0 })
        .groupBy("product_id")
        .count({ total: "id" })
        .select<CountRow[]>("product_id"),
      db("licenses")
        .where({ tenant_id: tenantId })
        .groupBy("product_id")
        .count({ total: "id" })
        .select<CountRow[]>("product_id"),
      db("installations")
        .join("licenses", function () {
          this.on("licenses.id", "installations.license_id").andOn(
            "licenses.tenant_id",
            "installations.tenant_id",
          );
        })
        .where({ "installations.tenant_id": tenantId, "installations.active": 1 })
        .groupBy("licenses.product_id")
        .count({ total: "installations.id" })
        .select<CountRow[]>("licenses.product_id as product_id"),
    ]);

  const plans = toCountMap(planRows);
  const releases = toCountMap(releaseRows);
  const licenses = toCountMap(licenseRows);
  const installations = toCountMap(installationRows);

  return products.map((product) => {
    const planCount = plans.get(product.id) ?? 0;
    const releaseCount = releases.get(product.id) ?? 0;
    const licenseCount = licenses.get(product.id) ?? 0;
    const installationCount = installations.get(product.id) ?? 0;
    const firstReleaseAt = toTimestamp(product.first_release_at);
    const firstActivationAt = toTimestamp(product.first_activation_at);
    const firstUpdateCheckAt = toTimestamp(product.first_update_check_at);
    const firstDownloadAt = toTimestamp(product.first_download_at);
    const firstInstallReportAt = toTimestamp(product.first_install_report_at);
    const lastEventAt = toTimestamp(product.last_event_at);

    return {
      productId: product.id,
      productSlug: product.slug,
      productName: product.name,
      framework: product.framework,
      productConfigured: true,
      plansConfigured: planCount > 0,
      releasePublished: releaseCount > 0 || firstReleaseAt !== null,
      activationObserved: installationCount > 0 || firstActivationAt !== null,
      updateCheckObserved: firstUpdateCheckAt !== null,
      downloadObserved: firstDownloadAt !== null,
      installReportObserved: firstInstallReportAt !== null,
      counts: {
        plans: planCount,
        releases: releaseCount,
        licenses: licenseCount,
        installations: installationCount,
      },
      timestamps: {
        firstReleaseAt,
        firstActivationAt,
        firstUpdateCheckAt,
        firstDownloadAt,
        firstInstallReportAt,
        lastEventAt,
      },
    };
  });
}

export class ActivationPairings {
  db: DB;
  licensing: Licenses;
  tenant: TenantContext;
  now: () => number;

  constructor(
    db: DB,
    licensing: Licenses,
    tenant: TenantContext,
    now = Date.now,
  ) {
    this.db = db;
    this.licensing = licensing;
    this.tenant = tenant;
    this.now = now;
  }

  async start(input: {
    product: string;
    installationId: string;
    siteUrl?: string | undefined;
    installationLabel?: string | undefined;
    kind: PairingKind;
    codeChallenge?: string | undefined;
  }) {
    const product = await this.db("products")
      .where({ tenant_id: this.tenant.id, slug: input.product })
      .first<{
        id: string;
        framework: string;
        framework_config: string;
      }>("id", "framework", "framework_config");
    check(product, 404, "not_found", "Product not found.");

    const activationKind = productActivationKind(product);
    let siteUrl = "";
    if (activationKind === "site") {
      check(
        input.siteUrl,
        400,
        "invalid_site",
        "A site URL is required for this product.",
      );
      siteUrl = normalizeSite(input.siteUrl);
    } else {
      check(
        input.siteUrl === undefined,
        400,
        "invalid_activation_input",
        "Device activations do not accept a site URL.",
      );
    }

    if (input.kind === "browser") {
      check(
        input.codeChallenge !== undefined && PKCE_RE.test(input.codeChallenge),
        400,
        "invalid_code_challenge",
        "Browser pairings require a valid PKCE S256 code challenge.",
      );
    } else if (input.codeChallenge !== undefined) {
      check(
        PKCE_RE.test(input.codeChallenge),
        400,
        "invalid_code_challenge",
        "Code challenge must be a base64url string of 43 to 128 characters.",
      );
    }

    const pairingId = randomUUID();
    const deviceCode = random();
    const userCode = generateUserCode();
    const createdAt = this.now();
    const expiresAt = createdAt + PAIRING_TTL_MS;

    await this.db("activation_pairings")
      .where({ tenant_id: this.tenant.id })
      .andWhere("expires_at", "<=", createdAt - 86_400_000)
      .delete();

    await this.db("activation_pairings").insert({
      id: pairingId,
      tenant_id: this.tenant.id,
      product_id: product.id,
      installation_id: input.installationId,
      site_url: siteUrl,
      installation_label: input.installationLabel ?? null,
      kind: input.kind,
      device_code_hash: hash(deviceCode),
      user_code: userCode,
      code_challenge: input.codeChallenge ?? null,
      status: "pending",
      approved_license_id: null,
      approved_customer_id: null,
      expires_at: expiresAt,
      created_at: createdAt,
    });

    return {
      pairingId,
      deviceCode,
      userCode,
      expiresAt,
      kind: input.kind,
    };
  }

  async describeForBuyer(userCode: string) {
    const normalized = normalizeUserCode(userCode);
    const row = await this.db("activation_pairings as p")
      .join("products", function () {
        this.on("products.id", "p.product_id").andOn(
          "products.tenant_id",
          "p.tenant_id",
        );
      })
      .where({ "p.tenant_id": this.tenant.id, "p.user_code": normalized })
      .first<
        PairingRow & { product_slug: string; product_name: string }
      >("p.*", "products.slug as product_slug", "products.name as product_name");

    check(row, 404, "pairing_not_found", "Activation pairing not found.");
    check(
      row.status === "pending",
      409,
      "pairing_not_pending",
      "Activation pairing is no longer pending.",
    );
    check(
      Number(row.expires_at) > this.now(),
      410,
      "pairing_expired",
      "Activation pairing has expired.",
    );

    return {
      pairingId: row.id,
      userCode: row.user_code,
      productId: row.product_id,
      productSlug: row.product_slug,
      productName: row.product_name,
      installationId: row.installation_id,
      siteUrl: row.site_url || null,
      installationLabel: row.installation_label,
      kind: row.kind,
      expiresAt: Number(row.expires_at),
    };
  }

  async approve(userCode: string, customerId: string, licenseId: string) {
    const normalized = normalizeUserCode(userCode);
    return this.db.transaction(async (tx) => {
      await lock(tx, "auth", this.tenant.id);
      const pairing = await tx<PairingRow>("activation_pairings")
        .where({ tenant_id: this.tenant.id, user_code: normalized })
        .first();
      check(pairing, 404, "pairing_not_found", "Activation pairing not found.");
      check(
        pairing.status === "pending",
        409,
        "pairing_not_pending",
        "Activation pairing is no longer pending.",
      );
      check(
        Number(pairing.expires_at) > this.now(),
        410,
        "pairing_expired",
        "Activation pairing has expired.",
      );

      const stored = await tx<License>("licenses")
        .where({
          tenant_id: this.tenant.id,
          id: licenseId,
          customer_id: customerId,
        })
        .first();
      check(stored, 404, "not_found", "License not found.");
      check(
        stored.product_id === pairing.product_id,
        403,
        "wrong_product",
        "License does not cover this product.",
      );
      const license = await this.licensing.effective(stored, tx);
      check(
        this.licensing.entitled(license),
        403,
        "not_entitled",
        "This license cannot authorize new activations.",
      );

      await tx("activation_pairings")
        .where({ tenant_id: this.tenant.id, id: pairing.id })
        .update({
          status: "approved",
          approved_license_id: license.id,
          approved_customer_id: customerId,
        });

      return { ok: true, pairingId: pairing.id, licenseId: license.id };
    });
  }

  async deny(userCode: string, customerId: string) {
    const normalized = normalizeUserCode(userCode);
    return this.db.transaction(async (tx) => {
      await lock(tx, "auth", this.tenant.id);
      const customer = await tx("customers")
        .where({ tenant_id: this.tenant.id, id: customerId })
        .first("id");
      check(customer, 404, "not_found", "Customer not found.");
      const pairing = await tx<PairingRow>("activation_pairings")
        .where({ tenant_id: this.tenant.id, user_code: normalized })
        .first();
      check(pairing, 404, "pairing_not_found", "Activation pairing not found.");
      check(
        pairing.status === "pending",
        409,
        "pairing_not_pending",
        "Activation pairing is no longer pending.",
      );
      check(
        Number(pairing.expires_at) > this.now(),
        410,
        "pairing_expired",
        "Activation pairing has expired.",
      );

      await tx("activation_pairings")
        .where({ tenant_id: this.tenant.id, id: pairing.id })
        .update({ status: "denied" });

      return { ok: true, pairingId: pairing.id };
    });
  }

  async exchange(input: {
    deviceCode: string;
    codeVerifier?: string | undefined;
  }) {
    const pairing = await this.db<PairingRow>("activation_pairings")
      .where({
        tenant_id: this.tenant.id,
        device_code_hash: hash(input.deviceCode),
      })
      .first();
    check(pairing, 404, "pairing_not_found", "Activation pairing not found.");

    if (pairing.status === "consumed") {
      throw new AppError(
        409,
        "pairing_consumed",
        "This activation pairing has already been used.",
      );
    }
    if (pairing.status === "denied") {
      throw new AppError(403, "pairing_denied", "Activation pairing was denied.");
    }
    const now = this.now();
    if (pairing.status === "expired" || Number(pairing.expires_at) <= now) {
      if (pairing.status !== "expired") {
        await this.db("activation_pairings")
          .where({ tenant_id: this.tenant.id, id: pairing.id, status: pairing.status })
          .update({ status: "expired" });
      }
      throw new AppError(
        410,
        "pairing_expired",
        "Activation pairing has expired.",
      );
    }
    if (pairing.status === "pending") {
      return {
        status: "pending" as const,
        expiresAt: Number(pairing.expires_at),
      };
    }

    if (pairing.code_challenge) {
      const digest =
        typeof input.codeVerifier === "string"
          ? createHash("sha256").update(input.codeVerifier).digest("base64url")
          : "";
      check(
        equal(digest, pairing.code_challenge),
        403,
        "invalid_code_verifier",
        "PKCE code verifier is missing or invalid.",
      );
    }

    return this.activateApprovedLicense(pairing);
  }

  private async activateApprovedLicense(pairing: PairingRow) {
    const licenseId = pairing.approved_license_id!;
    return this.db.transaction(async (tx) => {
      // Lock the license row first to serialize seat checks and activation updates.
      await tx("licenses")
        .where({ tenant_id: this.tenant.id, id: licenseId })
        .increment("lock_version", 1);

      const now = this.now();
      check(
        Number(pairing.expires_at) > now,
        410,
        "pairing_expired",
        "Activation pairing has expired.",
      );
      const claimed = await tx("activation_pairings")
        .where({
          tenant_id: this.tenant.id,
          id: pairing.id,
          status: "approved",
        })
        .andWhere("expires_at", ">", now)
        .update({ status: "consumed" });
      check(
        claimed === 1,
        409,
        "pairing_consumed",
        "This activation pairing has already been used.",
      );

      const stored = (await tx<License>("licenses")
        .where({ tenant_id: this.tenant.id, id: licenseId })
        .first())!;
      const license = await this.licensing.effective(stored, tx);
      check(
        this.licensing.entitled(license),
        403,
        "not_entitled",
        "This license cannot authorize new activations or downloads.",
      );

      const product = (await tx("products")
        .where({ tenant_id: this.tenant.id, id: pairing.product_id })
        .first<{ framework: string; framework_config: string }>(
          "framework",
          "framework_config",
        ))!;
      const activationKind = productActivationKind(product);
      const normalized =
        activationKind === "site"
          ? pairing.site_url
          : `device:${pairing.installation_id}`;
      const exempt = installationExempt(
        normalized,
        activationKind,
        this.licensing.exemptSuffixes,
      );

      const active = await tx<Installation>("installations")
        .where({
          tenant_id: this.tenant.id,
          license_id: license.id,
          active: 1,
        })
        .select("id", "site_url", "exempt");
      let count = 0;
      for (const inst of active) {
        const current = installationExempt(
          inst.site_url,
          activationKind,
          this.licensing.exemptSuffixes,
        )
          ? 1
          : 0;
        if (!current) count++;
        if (Number(inst.exempt) !== current) {
          await tx("installations")
            .where({ tenant_id: this.tenant.id, id: inst.id })
            .update({ exempt: current });
        }
      }

      const existing = await tx<Installation>("installations")
        .where({
          tenant_id: this.tenant.id,
          license_id: license.id,
          installation_id: pairing.installation_id,
        })
        .first();

      let row: Installation;
      if (existing?.active) {
        check(
          existing.site_url === normalized,
          409,
          "site_changed",
          "Deactivate this installation before moving it to another site.",
        );
        row = existing;
      } else {
        check(
          exempt || count < license.site_allowance,
          409,
          "site_limit",
          "The installation allowance has been reached. Deactivate another installation first.",
        );
        const token = random();
        row = {
          tenant_id: this.tenant.id,
          id: existing?.id ?? randomUUID(),
          license_id: license.id,
          installation_id: pairing.installation_id,
          site_url: normalized,
          active: 1,
          exempt: exempt ? 1 : 0,
          token_hash: hash(token),
          token_cipher: seal(token, this.licensing.secret),
          label: pairing.installation_label,
        };
        if (existing) {
          await tx("installations")
            .where({ tenant_id: this.tenant.id, id: existing.id })
            .update(row);
        } else {
          await tx("installations").insert(row);
        }
        await recordBusinessEvent(
          tx,
          this.tenant.id,
          "activation.changed",
          row.id,
        );
      }

      await recordIntegrationSignal(
        tx,
        this.tenant.id,
        pairing.product_id,
        "activation",
        now,
      );

      return {
        status: "approved" as const,
        ...this.licensing.activationResult(license, row),
      };
    });
  }
}
