import { recordBusinessEvent } from "./business-events.ts";
import { randomUUID } from "node:crypto";
import type { DB, Tx, License, Installation, Customer, Plan, TenantContext } from "./db.ts";
import { hash, random, seal, unseal } from "./crypto.ts";
import { check } from "./errors.ts";
import { enqueueEmail } from "./email.ts";
import { licenseKeyEmail } from "./transactional-email.ts";
import { lock } from "./db.ts";
import { z } from "zod";
import { activationKind, validateFramework, validateFrameworkConfig } from "./frameworks.ts";
export const LIFETIME_PAID_THROUGH = 253402300799000;

const renewableBillingStatuses = ["canceled", "incomplete_expired"];
export function subscriptionCanRenew(status: string) {
  return renewableBillingStatuses.includes(status);
}
export function licenseCanRenew(license: License, now: number, reconciling = false) {
  return !license.revoked && !license.refund_revoked && !license.suspended &&
    license.billing_status !== "lifetime" &&
    (license.provenance === "complimentary" ||
      (reconciling && (!license.subscription_id || license.billing_status === "unpaid")) ||
      subscriptionCanRenew(license.billing_status) ||
      entitlementEnd(license) <= now);
}

export function normalizeSite(input: string) {
  const url = new URL(input);
  check(
    ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password,
    400,
    "invalid_site",
    "Use an HTTP or HTTPS site URL without credentials.",
  );
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.hostname.toLowerCase()}${url.port ? `:${url.port}` : ""}${path}`;
}
export function productActivationKind(product: { framework: unknown; framework_config: string }) {
  const framework = validateFramework(product.framework);
  return activationKind(framework, validateFrameworkConfig(framework, JSON.parse(product.framework_config)));
}
export function installationExempt(site: string, kind: "site" | "device", suffixes: readonly string[]) {
  if (kind !== "site" || !suffixes.length) return false;
  try {
    const url = new URL(`https://${site}`);
    if (url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

export interface BillingGrantSummary {
  plan_id: string;
  price_id: string | null;
  invoice_id: string;
}

type GrantPlan = Pick<Plan, "id" | "name" | "site_allowance"> & {
  license_id: string;
  period_start: number;
  price_id: string | null;
  invoice_id: string;
  priority: number;
  billing_rank: number;
};

// Keep the largest overlapping paid allowance. In a gap, choose the latest
// plan that has begun, even if the stored projection includes a future plan.
// Rank future grants last, keeping a row for a prepaid license that has
// never started. Licenses without grants (for example bundles) are distinct.
const grantPriority = `
  CASE WHEN grants.period_start <= ? THEN 1 ELSE 0 END DESC,
  CASE WHEN grants.period_end > ? THEN 1 ELSE 0 END DESC,
  CASE WHEN grants.period_end > ? THEN plans.site_allowance ELSE 0 END DESC,
  grants.period_start DESC, grants.paid_at DESC, grants.id DESC`;

// Separately rank grants for recurring revenue so an overlapping superseded
// higher-seat subscription never overrides the active subscription's price.
const billingPriority = `
  CASE
    WHEN grants.subscription_id IS NOT NULL AND grants.subscription_id = licenses.subscription_id THEN 0
    WHEN grants.subscription_id IS NULL THEN 1
    ELSE 2
  END ASC,
  CASE WHEN grants.period_start <= ? AND grants.period_end > ? THEN 0 ELSE 1 END ASC,
  grants.paid_at DESC, grants.period_start DESC, grants.id DESC`;

export async function effectiveLicenses<T extends License>(
  licenses: readonly T[],
  tx: Tx,
  tenantId: string,
  now: number,
) {
  const ids = licenses
    .filter((license) => license.provenance !== "complimentary")
    .map((license) => license.id);
  const plansByLicense = new Map<string, GrantPlan>();
  const billingByLicense = new Map<string, BillingGrantSummary>();
  // Bound the parameter count for large dashboards and return only the
  // winning entitlement and billing grants per license in one query per batch.
  const batchSize = 501; // One full seller page plus its cursor lookahead.
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    const grants = tx("grants")
      .join("plans", function () {
        this.on("plans.id", "grants.plan_id").andOn(
          "plans.tenant_id",
          "grants.tenant_id",
        );
      })
      .join("licenses", function () {
        this.on("licenses.id", "grants.license_id").andOn(
          "licenses.tenant_id",
          "grants.tenant_id",
        );
      })
      .where("grants.tenant_id", tenantId)
      .whereIn("grants.license_id", batch)
      .whereRaw("?? > ??", ["grants.period_end", "grants.period_start"])
      .select(
        "grants.license_id",
        "grants.period_start",
        "grants.price_id",
        "grants.invoice_id",
        "plans.id",
        "plans.name",
        "plans.site_allowance",
        tx.raw(
          `ROW_NUMBER() OVER (PARTITION BY grants.license_id ORDER BY ${grantPriority}) AS priority`,
          [now, now, now],
        ),
        tx.raw(
          `ROW_NUMBER() OVER (PARTITION BY grants.license_id ORDER BY ${billingPriority}) AS billing_rank`,
          [now, now],
        ),
      );
    const winners = await tx
      .from(grants.as("ranked"))
      .where("priority", 1)
      .orWhere("billing_rank", 1)
      .select<GrantPlan[]>("*");
    for (const row of winners) {
      if (Number(row.priority) === 1) plansByLicense.set(row.license_id, row);
      if (Number(row.billing_rank) === 1)
        billingByLicense.set(row.license_id, {
          plan_id: row.id,
          price_id: row.price_id,
          invoice_id: row.invoice_id,
        });
    }
  }
  return licenses.map((license) => {
    const plan = plansByLicense.get(license.id);
    const billingGrant = billingByLicense.get(license.id);
    if (plan && Number(plan.period_start) > now)
      return {
        license: { ...license, paid_through: 0 },
        planName: undefined,
        priceId: undefined,
        billingGrant: undefined,
      };
    return {
      license: plan
        ? { ...license, plan_id: plan.id, site_allowance: plan.site_allowance }
        : license,
      planName: plan?.name,
      priceId: plan?.price_id ?? undefined,
      billingGrant,
    };
  });
}

export async function effectiveLicense(
  l: License,
  tx: Tx,
  tenantId: string,
  now: number,
) {
  const [result] = await effectiveLicenses([l], tx, tenantId, now);
  return result!.license;
}

export function entitlementEnd(l: Pick<License, "provenance" | "paid_through" | "expires_at">) {
  return Number(l.provenance === "complimentary" ? l.expires_at ?? 0 : l.paid_through);
}
export const complimentaryInput = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  productId: z.string().min(1).max(64),
  siteAllowance: z.number().int().min(1).max(100000),
  expiresAt: z.number().int().positive().max(8640000000000000),
  note: z.string().trim().max(2000).optional(),
  requestId: z.string().uuid(),
  confirm: z.literal(true),
}).strict();
export class Licenses {
  db: DB;
  secret: string;
  exemptSuffixes: string[];
  now: () => number;
  tenant: TenantContext;
  constructor(
    db: DB,
    secret: string,
    exemptSuffixes: string[],
    tenant: TenantContext,
    now = Date.now,
  ) {
    this.db = db;
    this.secret = secret;
    this.exemptSuffixes = exemptSuffixes;
    this.now = now;
    this.tenant = tenant;
  }
  entitled(l: License) {
    return (
      l.tenant_id === this.tenant.id &&
      entitlementEnd(l) > this.now() &&
      !l.revoked &&
      !l.refund_revoked &&
      !l.suspended
    );
  }
  async effective(l: License, tx: Tx = this.db): Promise<License> {
    return effectiveLicense(l,tx,this.tenant.id,this.now());
  }
  async issueComplimentary(
    input: z.infer<typeof complimentaryInput>,
    actor: { type: "seller" | "api_key" | "public_signup"; id: string; dailyLimit?: number; durationDays?: number },
  ) {
    const request = complimentaryInput.parse(input);
    const requestHash = hash(JSON.stringify([request.email, request.productId, request.siteAllowance, actor.durationDays === undefined ? request.expiresAt : ["days", actor.durationDays], request.note || null]));
    return this.db.transaction(async tx => {
      // Match customer recovery/closure lock order, and serialize with Stripe's
      // customer mapping. Retries never generate another key or outbox job.
      await lock(tx, "auth", this.tenant.id);
      await lock(tx, "billing", this.tenant.id);
      const existing = await tx<License>("licenses").where({ tenant_id: this.tenant.id, complimentary_request_id: request.requestId }).first();
      if (existing) {
        check(existing.complimentary_request_hash === requestHash, 409, "idempotency_conflict", "This request ID was already used with different license details.");
        return { id: existing.id, customerId: existing.customer_id, emailQueued: true };
      }
      if (actor.dailyLimit !== undefined) {
        const day = Math.floor(this.now() / 86400000) * 86400000;
        const count = await tx("licenses").where({ tenant_id: this.tenant.id, issued_by: actor.id })
          .andWhere("issued_at", ">=", day).andWhere("issued_at", "<", day + 86400000).count({ total: "id" }).first();
        check(Number(count!.total) < actor.dailyLimit, 429, "signup_limit", "Free license requests are busy. Please try again tomorrow.");
      }
      check(request.expiresAt > this.now(), 400, "invalid_expiration", "Choose a future expiration date.");
      const product = await tx("products").where({ tenant_id: this.tenant.id, id: request.productId }).first();
      check(product, 404, "not_found", "Product not found.");
      let customer = await tx<Customer>("customers").where({ tenant_id: this.tenant.id, email: request.email }).first();
      if (!customer) {
        customer = { tenant_id: this.tenant.id, id: randomUUID(), email: request.email, stripe_id: null };
        await tx("customers").insert(customer);
      }
      const key = `DE-${random()}`, now = this.now();
      const license: License = {
        tenant_id: this.tenant.id, id: randomUUID(), customer_id: customer.id, product_id: product.id,
        plan_id: null, site_allowance: request.siteAllowance, paid_through: 0, billing_status: "complimentary",
        subscription_id: null, provenance: "complimentary", expires_at: request.expiresAt,
        complimentary_request_id: request.requestId, complimentary_request_hash: requestHash,
        issued_by: actor.id, issued_at: now, internal_note: request.note || null,
        key_hash: hash(key), revoked: 0, refund_revoked: 0, suspended: 0, lock_version: 0,
      };
      await tx("licenses").insert(license);
      await this.keyEmail(tx, license, key);
      await tx("audit_events").insert({ id: randomUUID(), tenant_id: this.tenant.id, actor_type: actor.type, actor_id: actor.id,
        action: "license.complimentary_issued", details: JSON.stringify({ license_id: license.id, product_id: product.id }), created_at: now });
      await recordBusinessEvent(tx, this.tenant.id, "license.created", license.id, "created", now);
      return { id: license.id, customerId: customer.id, emailQueued: true };
    });
  }
  async keyEmail(tx: Tx, l: License, key: string) {
    const c = await tx<Customer>("customers")
      .where({ tenant_id: this.tenant.id, id: l.customer_id })
      .first();
    check(c, 404, "not_found", "Customer not found.");
    const product = await tx("products")
      .where({ tenant_id: this.tenant.id, id: l.product_id })
      .first("name");
    check(product, 404, "not_found", "Product not found.");
    await enqueueEmail(
      tx,
      this.secret,
      randomUUID(),
      c.id,
      l.id,
      "license_key",
      licenseKeyEmail(c.email, key, { publisher: this.tenant.name, product: product.name }, l.provenance === "complimentary" ? new Date(entitlementEnd(l)).toISOString() : undefined),
      this.tenant.id,
    );
  }
  async activate(
    key: string,
    installationId: string,
    siteUrl: string | undefined,
    product: string,
    installationLabel?: string,
  ) {
    return this.db.transaction(async (tx) => {
      // First statement is a write. PostgreSQL/MySQL lock this license row;
      // SQLite takes its writer lock before reading the seat count.
      await tx("licenses")
        .where({ tenant_id: this.tenant.id, key_hash: hash(key) })
        .increment("lock_version", 1);
      const stored = await tx<License>("licenses")
        .where({ tenant_id: this.tenant.id, key_hash: hash(key) })
        .first();
      check(stored, 401, "invalid_license", "Invalid license key.");
      const l = await this.effective(stored, tx);
      const p = await tx("products")
        .where({ tenant_id: this.tenant.id, id: l.product_id, slug: product })
        .first();
      check(p, 403, "wrong_product", "License does not cover this product.");
      const kind = productActivationKind(p);
      let normalized: string, exempt = false;
      if (kind === "site") {
        check(siteUrl, 400, "invalid_site", "A site URL is required for this product.");
        normalized = normalizeSite(siteUrl);
        exempt = installationExempt(normalized, kind, this.exemptSuffixes);
      } else {
        check(siteUrl === undefined, 400, "invalid_activation_input", "Device activations do not accept a site URL.");
        normalized = `device:${installationId}`;
      }
      check(
        this.entitled(l),
        403,
        "not_entitled",
        "This license cannot authorize new activations or downloads.",
      );
      const existing = await tx<Installation>("installations")
        .where({ tenant_id: this.tenant.id, license_id: l.id, installation_id: installationId })
        .first();
      let count = 0;
      // The license write above serializes policy refresh and seat admission.
      // Bound both result sets and update placeholders for development installs.
      let after: string | undefined;
      while (true) {
        const query = tx<Installation>("installations")
          .where({ tenant_id: this.tenant.id, license_id: l.id, active: 1 })
          .orderBy("id").limit(500).select("id", "site_url", "exempt");
        if (after !== undefined) query.andWhere("id", ">", after);
        const active = await query;
        const changed = [[], []] as [string[], string[]];
        for (const installation of active) {
          const current = installationExempt(installation.site_url, kind, this.exemptSuffixes) ? 1 : 0;
          if (!current) count++;
          if (Number(installation.exempt) !== current) changed[current].push(installation.id);
        }
        for (const [exempt, ids] of changed.entries()) {
          if (!ids.length) continue;
          await tx("installations")
            .where({ tenant_id: this.tenant.id, license_id: l.id, active: 1 })
            .whereIn("id", ids)
            .update({ exempt });
        }
        if (active.length < 500) break;
        after = active.at(-1)!.id;
      }
      if (existing?.active) {
        check(
          existing.site_url === normalized,
          409,
          "site_changed",
          "Deactivate this installation before moving it to another site.",
        );
        return this.activationResult(l, existing);
      }
      check(
        exempt || count < l.site_allowance,
        409,
        "site_limit",
        "The installation allowance has been reached. Deactivate another installation first.",
      );
      const token = random();
      const row: Installation = {
        tenant_id: this.tenant.id,
        id: existing?.id ?? randomUUID(),
        license_id: l.id,
        installation_id: installationId,
        site_url: normalized,
        active: 1,
        exempt: exempt ? 1 : 0,
        token_hash: hash(token),
        token_cipher: seal(token, this.secret),
        label: installationLabel ?? null,
      };
      if (existing)
        await tx("installations").where({ tenant_id: this.tenant.id, id: existing.id }).update(row);
      else await tx("installations").insert(row);
      await recordBusinessEvent(tx, this.tenant.id, "activation.changed", row.id);
      return this.activationResult(l, row);
    });
  }
  activationResult(l: License, i: Installation) {
    return {
      token: unseal<string>(i.token_cipher, this.secret),
      licenseId: l.id,
      installationId: i.installation_id,
      siteAllowance: l.site_allowance,
      paidThrough: entitlementEnd(l),
    };
  }
  async resolve(token: string, tx: Tx = this.db) {
    const i = await tx<Installation>("installations")
      .where({ tenant_id: this.tenant.id, token_hash: hash(token), active: 1 })
      .first();
    check(
      i,
      401,
      "invalid_activation",
      "Activation token is invalid or revoked.",
    );
    const l = await tx<License>("licenses").where({ tenant_id: this.tenant.id, id: i.license_id }).first();
    check(l, 401, "invalid_activation", "Activation token is invalid.");
    const product = await tx("products").where({ tenant_id: this.tenant.id, id: l.product_id }).first("framework", "framework_config");
    check(product, 401, "invalid_activation", "Activation product is invalid.");
    return {
      installation: { ...i, exempt: installationExempt(i.site_url, productActivationKind(product), this.exemptSuffixes) ? 1 : 0 },
      license: await this.effective(l, tx),
    };
  }
  async status(token: string) {
    const { license: l, installation: i } = await this.resolve(token);
    return {
      licenseId: l.id,
      installationId: i.installation_id,
      siteAllowance: l.site_allowance,
      paidThrough: entitlementEnd(l),
      entitled: this.entitled(l),
      billingStatus: l.billing_status,
    };
  }
  async deactivate(token: string) {
    await this.db.transaction(async (tx) => {
      const { license, installation } = await this.resolve(token, tx);
      await tx("licenses")
        .where({ tenant_id: this.tenant.id, id: license.id })
        .increment("lock_version", 1);
      const changed = await tx("installations")
        .where({ tenant_id: this.tenant.id, token_hash: hash(token), active: 1 })
        .update({ active: 0, token_cipher: "" });
      if (changed)
        await recordBusinessEvent(tx, this.tenant.id, "activation.changed", installation.id);
    });
  }
  async deactivateOwned(installationId: string, customerId: string) {
    await this.db.transaction(async (tx) => {
      const i = await tx<Installation>("installations")
        .where({ tenant_id: this.tenant.id, id: installationId })
        .first();
      check(i, 404, "not_found", "Installation not found.");
      await tx("licenses")
        .where({ tenant_id: this.tenant.id, id: i.license_id })
        .increment("lock_version", 1);
      check(
        await tx("licenses")
          .where({ tenant_id: this.tenant.id, id: i.license_id, customer_id: customerId })
          .first(),
        404,
        "not_found",
        "Installation not found.",
      );
      const changed = await tx("installations")
        .where({ tenant_id: this.tenant.id, id: i.id, active: 1 })
        .update({ active: 0, token_cipher: "" });
      if (changed)
        await recordBusinessEvent(tx, this.tenant.id, "activation.changed", i.id);
    });
  }
  async deactivateBySeller(licenseId: string, installationId: string) {
    await this.db.transaction(async (tx) => {
      const license = { tenant_id: this.tenant.id, id: licenseId };
      const locked = await tx("licenses").where(license).increment("lock_version", 1);
      const target = {
        tenant_id: this.tenant.id,
        license_id: licenseId,
        id: installationId,
      };
      check(
        locked && (await tx("installations").where(target).first("id")),
        404,
        "not_found",
        "Installation not found.",
      );
      const changed = await tx("installations")
        .where({ ...target, active: 1 })
        .update({ active: 0, token_cipher: "" });
      if (changed)
        await recordBusinessEvent(tx, this.tenant.id, "activation.changed", installationId);
    });
  }
  async replaceKey(id: string, customerId: string) {
    return this.db.transaction(async (tx) => {
      await tx("licenses")
        .where({ tenant_id: this.tenant.id, id, customer_id: customerId })
        .increment("lock_version", 1);
      const l = await tx<License>("licenses")
        .where({ tenant_id: this.tenant.id, id, customer_id: customerId })
        .first();
      check(l, 404, "not_found", "License not found.");
      const key = `DE-${random()}`;
      await tx("licenses")
        .where({ tenant_id: this.tenant.id, id })
        .update({ key_hash: hash(key) });
      const active = await tx<Installation>("installations")
        .where({ tenant_id: this.tenant.id, license_id: id, active: 1 });
      await tx("installations")
        .where({ tenant_id: this.tenant.id, license_id: id })
        .update({ active: 0, token_cipher: "" });
      for (const installation of active)
        await recordBusinessEvent(tx, this.tenant.id, "activation.changed", installation.id);
      await tx("emails")
        .where({ tenant_id: this.tenant.id, license_id: id, kind: "license_key" })
        .whereIn("state", ["pending", "running"])
        .update({ state: "canceled", payload: "" });
      await this.keyEmail(tx, l, key);
      return key;
    });
  }
}
