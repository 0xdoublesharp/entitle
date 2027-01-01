import {
  completedCustomerClosure,
  completedSubscriptionClosure,
  privacyReferenceDigest,
  retainedFinancial,
} from "./account-management.ts";
import { sealPrivacyAttribution } from "./privacy-attribution.ts";
import { recordBusinessEvent } from "./business-events.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import type { DB, License, Plan, Customer, Job, Tx } from "./db.ts";
import { lock } from "./db.ts";
import { reconcileBundlePayment, type CheckoutEvidence } from "./bundle-orders.ts";
import { hash, random, seal, unseal } from "./crypto.ts";
import { licenseCanRenew, subscriptionCanRenew, type Licenses } from "./licensing.ts";
import { Affiliates } from "./affiliates.ts";
import { AppError, check } from "./errors.ts";
import { DeferredJob, runQueue, assertQueueLease, type WorkerQueueOptions } from "./queue.ts";
import { withWorkerTurn, workerTurn } from "./worker-continuation.ts";
import {
  requireTenantCapacity,
  type PublicationPolicy,
} from "./publication-policy.ts";
export interface PaidGrant {
  id: string;
  invoiceId: string;
  priceId: string;
  periodStart: number;
  periodEnd: number;
  paidAt: number;
  settled: boolean;
}
export interface BillingSnapshot {
  subscriptionId: string;
  oneTimePaymentId?: string;
  oneTimeSession?: CheckoutEvidence;
  renewLicenseId?: string | undefined;
  renewalAttemptId?: string | undefined;
  affiliateCode?: string | undefined;
  customerId: string;
  email: string;
  billingStatus: string;
  suspended: boolean;
  fullyRefunded: boolean;
  grants: PaidGrant[];
  // Canonical invoices whose applied credit no longer proves settlement.
  unsettledInvoiceIds?: string[];
  invoices?: {
    invoiceId: string;
    currency: string;
    paidMinor: number;
    refundedMinor: number;
    paidAt?: number;
    disputed?: boolean;
    regionalCountry?: string;
    regionalReview?: boolean;
  }[];
}
export interface BillingSource {
  snapshot: (subscriptionId: string) => Promise<BillingSnapshot>;
}
export interface BillingEvent {
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
  livemode?: boolean;
}
export interface BillingPrivacyContext {
  stripeLiveMode: boolean;
  purchasePolicy?: Readonly<PublicationPolicy>;
  /** Canonical provider attribution for events without a customer field. Called outside SQL transactions. */
  resolveCustomer?: (event: BillingEvent) => Promise<string | null>;
}
export function reconciliationLockId(tenantId: string, subscriptionId: string) {
  return `reconcile:${hash(JSON.stringify([tenantId, subscriptionId]))}`;
}
// Keep multi-row statements under SQLite's compound SELECT and bind limits.
const billingBatchSize = 100;
const inBillingRun = new AsyncLocalStorage<boolean>();
async function writeInvoiceMetrics(
  tx: Tx,
  tenantId: string,
  invoices: BillingSnapshot["invoices"],
) {
  const turn = workerTurn();
  // A provider page may repeat an invoice. Preserve the last observation
  // without targeting the same row twice in a single PostgreSQL upsert.
  const byId = new Map<string, NonNullable<BillingSnapshot["invoices"]>[number]>();
  for (const invoice of invoices ?? []) {
    turn?.work();
    check(
      /^[a-z]{3}$/.test(invoice.currency) &&
        Number.isSafeInteger(invoice.paidMinor) &&
        invoice.paidMinor >= 0 &&
        Number.isSafeInteger(invoice.refundedMinor) &&
        invoice.refundedMinor >= 0,
      502,
      "billing_metrics",
      "Invalid invoice metrics.",
    );
    byId.set(invoice.invoiceId, invoice);
  }
  const unique = [...byId.values()];
  for (let i = 0; i < unique.length; i += billingBatchSize) {
    await tx("invoice_metrics")
      .insert(unique.slice(i, i + billingBatchSize).map((invoice) => ({
        tenant_id: tenantId,
        invoice_id: invoice.invoiceId,
        currency: invoice.currency,
        paid_minor: invoice.paidMinor,
        refunded_minor: invoice.refundedMinor,
        regional_country: invoice.regionalCountry ?? null,
        regional_review: Number(!!invoice.regionalReview),
      })))
      .onConflict(["tenant_id", "invoice_id"])
      .merge(["currency", "paid_minor", "refunded_minor", "regional_country", "regional_review"]);
    turn?.work();
  }
}
function grantPaidAtByInvoice(paid: readonly PaidGrant[]) {
  const paidAt = new Map<string, number>();
  for (const g of paid) {
    const prev = paidAt.get(g.invoiceId);
    if (prev === undefined || g.paidAt < prev) paidAt.set(g.invoiceId, g.paidAt);
  }
  return paidAt;
}

type RecordedGrant = {
  id: string;
  invoice_id: string;
  license_id: string;
  period_end: number;
  price_id: string | null;
  subscription_id: string | null;
};
async function recordedGrants(tx: Tx, tenantId: string, paid: PaidGrant[]) {
  const turn = workerTurn();
  const recorded = new Map<string, RecordedGrant>();
  for (let i = 0; i < paid.length; i += billingBatchSize) {
    const ids = paid.slice(i, i + billingBatchSize).map((grant) => grant.id);
    const query = tx("grants").where({ tenant_id: tenantId }).whereIn("id", ids)
      .select("id", "invoice_id", "license_id", "period_end", "price_id", "subscription_id");
    const rows = turn ? await turn.rows<RecordedGrant>(query) : await query;
    for (const row of rows) recorded.set(row.id, row);
  }
  return recorded;
}
export class Billing {
  db: DB;
  licensing: Licenses;
  source: BillingSource;
  privacy: BillingPrivacyContext;
  readonly purchasePolicy: Readonly<PublicationPolicy>;
  constructor(
    db: DB,
    licensing: Licenses,
    source: BillingSource,
    privacy: BillingPrivacyContext = { stripeLiveMode: false },
  ) {
    this.db = db;
    this.licensing = licensing;
    this.source = source;
    this.privacy = privacy;
    this.purchasePolicy = Object.freeze({
      deploymentMode: privacy.purchasePolicy?.deploymentMode ?? "hosted",
      graceDays: privacy.purchasePolicy?.graceDays,
    });
  }
  private async grantProjection(tx: Tx, l: License) {
    const turn = workerTurn();
    type GrantProjection = { plan_id: string; period_end: number; site_allowance: number };
    // Keep fully credited rows as evidence without extending paid access.
    const grantsQuery = tx("grants")
      .join("plans", function () {
        this.on("plans.tenant_id", "grants.tenant_id").andOn("plans.id", "grants.plan_id");
      })
      .where({ "grants.tenant_id": this.licensing.tenant.id, license_id: l.id })
      .whereRaw("?? > ??", ["period_end", "period_start"])
      .orderBy("period_start", "desc")
      .orderBy("paid_at", "desc")
      .orderBy("grants.id", "desc")
      .select<GrantProjection[]>("grants.plan_id", "grants.period_end", "plans.site_allowance");
    const grants = turn
      ? await turn.rows<GrantProjection>(grantsQuery)
      : await grantsQuery;
    turn?.work(grants.length);
    const current = grants[0];
    const projected = await this.licensing.effective(
      {
        ...l,
        plan_id: current?.plan_id ?? l.plan_id,
        site_allowance: current?.site_allowance ?? l.site_allowance,
      },
      tx,
    );
    const paidThrough = grants.reduce(
      (end, grant) => Math.max(end, Number(grant.period_end)), 0,
    );
    return {
      paid_through: paidThrough,
      plan_id: projected.plan_id,
      site_allowance: projected.site_allowance,
    };
  }

  private async applyGrants(
    tx: Tx, license: License, paid: PaidGrant[], plans: Map<string, Plan>,
    recorded: Map<string, RecordedGrant>, subscriptionId: string, excluded?: Set<string>,
  ) {
    const tenant_id = this.licensing.tenant.id;
    let changed = false;
    for (const g of paid) {
      workerTurn()?.work();
      const plan = plans.get(g.priceId)!;
      check(plan.product_id === license.product_id, 409, "billing_product_conflict",
        "A subscription cannot move across products.");
      const previous = recorded.get(g.id);
      const end = excluded?.has(g.invoiceId) ? g.periodStart : g.periodEnd;
      const identity = { id: g.id, license_id: license.id, invoice_id: g.invoiceId };
      if (previous) {
        check(previous.license_id === license.id && previous.invoice_id === g.invoiceId,
          409, "billing_mismatch", "The invoice line belongs to a different license or invoice.");
        if (
          Number(previous.period_end) === end &&
          previous.price_id === g.priceId &&
          previous.subscription_id === subscriptionId
        ) continue;
        await tx("grants")
          .where({ tenant_id, ...identity })
          .update({ period_end: end, price_id: g.priceId, subscription_id: subscriptionId });
      } else {
        await tx("grants").insert({
          tenant_id, ...identity, plan_id: plan.id, price_id: g.priceId,
          subscription_id: subscriptionId, period_start: g.periodStart,
          period_end: end, paid_at: g.paidAt,
        });
      }
      recorded.set(g.id, {
        ...identity, period_end: end, price_id: g.priceId, subscription_id: subscriptionId,
      });
      changed = true;
    }
    return changed;
  }

  private async reconcileSuperseded(
    tx: Knex.Transaction, snapshot: BillingSnapshot, paid: PaidGrant[], plans: Map<string, Plan>,
    recorded: Map<string, RecordedGrant>,
  ) {
    const tenant_id = this.licensing.tenant.id;
    const turn = workerTurn();
    // An old subscription no longer owns the billing status or key, but its
    // recorded lines still identify the license that paid adjustments affect.
    const owners = new Set([...recorded.values()].map(row => row.license_id));
    const unsettled = snapshot.unsettledInvoiceIds ?? [];
    for (let i = 0; i < unsettled.length; i += billingBatchSize) {
      const batch = unsettled.slice(i, i + billingBatchSize);
      turn?.work(batch.length);
      const rows = await tx("grants").where({ tenant_id }).whereIn("invoice_id", batch)
        .distinct("license_id").limit(2);
      for (const row of rows) owners.add(row.license_id);
    }
    if (!owners.size) return false;
    check(owners.size === 1, 409, "billing_mismatch", "Subscription grants must belong to one license.");
    const id = owners.values().next().value!;
    const license = await tx<License>("licenses").where({ tenant_id, id }).first();
    check(license && license.provenance !== "complimentary" && await tx("customers").where({
      tenant_id, id: license.customer_id, stripe_id: snapshot.customerId,
    }).first("id"), 409, "billing_customer_conflict", "Billing customer cannot change license ownership.");

    // Keep zero-length rows as replay evidence. A won dispute or restored
    // credit can reinstate a line from the next canonical snapshot.
    const unsettledSet = new Set(unsettled);
    const excluded = new Set(unsettledSet);
    const latestInvoices = new Map<string, NonNullable<BillingSnapshot["invoices"]>[number]>();
    for (const invoice of snapshot.invoices ?? []) {
      turn?.work();
      latestInvoices.set(invoice.invoiceId, invoice);
    }
    for (const invoice of latestInvoices.values()) {
      turn?.work();
      if (invoice.disputed || (invoice.paidMinor > 0 && invoice.refundedMinor >= invoice.paidMinor))
        excluded.add(invoice.invoiceId);
      else if (!unsettledSet.has(invoice.invoiceId)) excluded.delete(invoice.invoiceId);
    }
    let changed = await this.applyGrants(
      tx, license, paid, plans, recorded, snapshot.subscriptionId, excluded,
    );
    // A reversed credit may no longer have any lines in the paid list.
    const ids = [...excluded];
    for (let i = 0; i < ids.length; i += billingBatchSize) {
      const batch = ids.slice(i, i + billingBatchSize);
      turn?.work(batch.length);
      const count = await tx("grants").where({ tenant_id, license_id: id }).whereIn("invoice_id", batch)
        .whereRaw("?? > ??", ["period_end", "period_start"])
        .update({ period_end: tx.ref("period_start") });
      changed ||= count > 0;
    }
    if (changed) {
      const projection = await this.grantProjection(tx, license);
      await tx("licenses").where({ tenant_id, id }).increment("lock_version", 1).update(projection);
      if (projection.paid_through > Number(license.paid_through))
        await recordBusinessEvent(tx, tenant_id, "license.renewed", license.id, String(projection.paid_through));
    }
    await new Affiliates(this.db, tenant_id, this.licensing.now).reconcileBillingCommissions(tx, {
      affiliateCode: snapshot.affiliateCode,
      licenseId: license.id,
      customerId: license.customer_id,
      productId: license.product_id,
      invoices: snapshot.invoices,
      grantPaidAt: grantPaidAtByInvoice(paid),
      unsettledInvoiceIds: snapshot.unsettledInvoiceIds,
    });
    return true;
  }

  async reconcile(subscriptionId: string) {
    const turn = workerTurn();
    if (
      await completedSubscriptionClosure(
        this.db,
        this.licensing.tenant.id,
        this.licensing.secret,
        subscriptionId,
        this.privacy.stripeLiveMode,
      )
    )
      return;
    // Only another apply for this subscription invalidates an in-flight snapshot.
    // Checkout still shares the short customer-mapping mutex inside the apply.
    const revisionId = reconciliationLockId(
      this.licensing.tenant.id,
      subscriptionId,
    );
    await this.db("locks")
      .insert({ id: revisionId, version: 0 })
      .onConflict("id")
      .ignore();
    for (let attempt = 0; attempt < 8; attempt++) {
      const revision = await this.db("locks").where({ id: revisionId }).first();
      const s = await this.source.snapshot(subscriptionId);
      if (turn) {
        turn.beginApply();
        turn.array(s.grants);
        turn.array(s.invoices ?? []);
        turn.array(s.unsettledInvoiceIds ?? []);
      }
      const applied = await this.db.transaction(async (tx) => {
        await turn?.prepareTransaction(tx);
        await lock(tx, "billing", this.licensing.tenant.id);
        await assertQueueLease(tx);
        const acquired = await tx("locks")
          .where({ id: revisionId, version: revision.version })
          .increment("version", 1);
        if (!acquired) return false;
        check(
          s.subscriptionId === subscriptionId,
          502,
          "billing_mismatch",
          "Billing snapshot mismatch.",
        );
        if (
          await completedCustomerClosure(
            tx,
            this.licensing.tenant.id,
            this.licensing.secret,
            s.customerId,
            this.privacy.stripeLiveMode,
          )
        )
          return true;
        if (await reconcileBundlePayment(tx, this.licensing, this.purchasePolicy, s)) {
          await writeInvoiceMetrics(tx, this.licensing.tenant.id, s.invoices);
          return true;
        }
        const plans = new Map<string, Plan>();
        const priceIds = [...new Set(s.grants.map((grant) => grant.priceId))];
        if (!priceIds.length && s.oneTimeSession?.priceId) priceIds.push(s.oneTimeSession.priceId);
        for (let i = 0; i < priceIds.length; i += billingBatchSize) {
          const query = tx<Plan>("plans").where({ tenant_id: this.licensing.tenant.id })
            .whereIn("stripe_price_id", priceIds.slice(i, i + billingBatchSize));
          const rows = turn ? await turn.rows<Plan>(query) : await query;
          for (const plan of rows) plans.set(plan.stripe_price_id, plan);
          const missing = priceIds.slice(i, i + billingBatchSize).filter((id) => !plans.has(id));
          if (missing.length) {
            const aliases = tx("regional_prices as r").join("plans as p", function () {
              this.on("p.tenant_id", "r.tenant_id").andOn("p.id", "r.plan_id");
            }).where("r.tenant_id", this.licensing.tenant.id).whereIn("r.id", missing)
              .select("p.*", "r.id as regionalId");
            const mapped = turn ? await turn.rows<Plan & { regionalId: string }>(aliases) : await aliases;
            for (const plan of mapped) plans.set(plan.regionalId, plan);
          }
        }
        turn?.work(s.grants.length);
        const paid = s.grants.filter(
          (g) =>
            g.settled &&
            g.periodEnd >= g.periodStart &&
            plans.has(g.priceId),
        );
        const providerBinding = {
          subscription_id: s.oneTimePaymentId ? null : subscriptionId,
          one_time_payment_id: s.oneTimePaymentId ?? null,
        };
        let l = await tx<License>("licenses")
          .where({
            tenant_id: this.licensing.tenant.id,
            ...(s.oneTimePaymentId
              ? { one_time_payment_id: s.oneTimePaymentId }
              : { subscription_id: subscriptionId }),
          })
          .first();
        check(!l || l.provenance !== "complimentary", 409, "billing_provenance_conflict", "Stripe cannot reconcile complimentary entitlement.");
        if (s.oneTimePaymentId && !s.grants.length) {
          const checkout = s.oneTimeSession;
          // A paid Checkout may precede complete charge evidence. Leave that
          // event retryable and never clear an existing dispute on an empty read.
          const expected = checkout?.paymentStatus === "paid" && checkout.priceId &&
            (checkout.amountTotal ?? 0) > 0 && plans.has(checkout.priceId);
          check(!l && !expected, 502, "billing_payment_incomplete", "The Stripe payment is not fully captured.");
        }
        const first = paid.find((g) => g.periodEnd > g.periodStart);
        const recorded = l ? undefined : await recordedGrants(tx, this.licensing.tenant.id, paid);
        // Only an invoice linked to an existing grant can bypass a purchase
        // hold. An unrelated new checkout must still pass the capacity check.
        const knownInvoices = recorded?.size && new Set([...recorded.values()].map(row => row.invoice_id));
        const matchedInvoice = knownInvoices && s.invoices?.some(invoice => knownInvoices.has(invoice.invoiceId));
        if (recorded && (matchedInvoice || s.unsettledInvoiceIds?.length) &&
          await this.reconcileSuperseded(tx, s, paid, plans, recorded)) {
          await writeInvoiceMetrics(tx, this.licensing.tenant.id, s.invoices);
          return true;
        }
        const clearMatchingRenewal = async () => {
          if (!s.renewLicenseId) return;
          const now = Date.now();
          const match = tx("renewal_checkouts").where({
            tenant_id: this.licensing.tenant.id,
            license_id: s.renewLicenseId,
          });
          if (s.oneTimePaymentId) match.andWhere({ stripe_session_id: s.oneTimePaymentId });
          else if (s.renewalAttemptId) match.andWhere({ attempt_id: s.renewalAttemptId });
          else return;
          const existing = await match
            .clone()
            .first<{ lease_until: number }>("lease_until");
          if (!existing) return;
          if (Number(existing.lease_until) > now) {
            if (inBillingRun.getStore())
              throw new DeferredJob(Number(existing.lease_until) + 1000, "resource_budget");
            throw new AppError(
              409,
              "renewal_checkout_pending",
              "A renewal checkout lease is currently active for this license. Retry shortly.",
            );
          }
          await match.andWhere("lease_until", "<=", now).delete();
        };
        if (!l && !first) {
          if (s.renewLicenseId) {
            const deadSub =
              !s.oneTimePaymentId &&
              (subscriptionCanRenew(s.billingStatus) || s.fullyRefunded);
            const deadOneTime =
              !!s.oneTimePaymentId &&
              (s.oneTimeSession?.sessionStatus === "expired" ||
                s.oneTimeSession?.failed === true ||
                (s.oneTimeSession?.sessionStatus === "complete" &&
                  s.oneTimeSession.paymentStatus === "no_payment_required" &&
                  (s.oneTimeSession.amountTotal ?? 0) === 0) ||
                s.fullyRefunded);
            if (deadSub || deadOneTime) await clearMatchingRenewal();
          }
          return true;
        }
        if (!l) {
          // An open checkout reserves no authority to issue a new license.
          // Existing subscriptions still reconcile renewals, refunds and disputes.
          // A hold rolls back this apply; the sealed paid event stays unprocessed
          // for recovery. It does not cancel or refund the provider payment.
          try {
            await requireTenantCapacity(
              tx,
              this.licensing.tenant.id,
              this.purchasePolicy,
            );
          } catch (error) {
            if (
              turn && error instanceof AppError &&
              ["tenant_suspended", "tenant_capacity"].includes(error.code)
            )
              throw new DeferredJob(Date.now() + 60000, "tenant_authority");
            throw error;
          }
        }
        await writeInvoiceMetrics(tx, this.licensing.tenant.id, s.invoices);
        if (recorded?.size) return this.reconcileSuperseded(tx, s, paid, plans, recorded);
        let c = await tx<Customer>("customers")
          .where({
            tenant_id: this.licensing.tenant.id,
            stripe_id: s.customerId,
          })
          .first();
        if (!c) {
          const email = s.email.trim().toLowerCase();
          check(
            email.includes("@"),
            502,
            "billing_email",
            "Stripe customer email is required.",
          );
          c = await tx<Customer>("customers")
            .where({ tenant_id: this.licensing.tenant.id, email })
            .first();
          if (c) {
            check(
              !c.stripe_id || c.stripe_id === s.customerId,
              409,
              "billing_customer_conflict",
              "Email belongs to another billing customer.",
            );
            await tx("customers")
              .where({ tenant_id: this.licensing.tenant.id, id: c.id })
              .update({ stripe_id: s.customerId });
          } else {
            c = {
              tenant_id: this.licensing.tenant.id,
              id: randomUUID(),
              email,
              stripe_id: s.customerId,
            };
            await tx("customers").insert(c);
          }
        }
        let renewed = false;
        const firstPlan = first && plans.get(first.priceId);
        if (!l && firstPlan && s.renewLicenseId) {
          const target = await tx<License>("licenses")
            .where({ tenant_id: this.licensing.tenant.id, id: s.renewLicenseId })
            .first();
          if (
            target && target.customer_id === c.id &&
            target.product_id === firstPlan.product_id &&
            licenseCanRenew(target, Date.now(), true)
          ) {
            renewed = true;
            l = { ...target, ...providerBinding, provenance: "paid", expires_at: null };
          } else {
            if (s.fullyRefunded) {
              await clearMatchingRenewal();
              return true;
            }
            check(
              false,
              409,
              "renewal_conflict",
              "The target license is no longer eligible for renewal; review and refund any duplicate payment.",
            );
          }
        }
        const created = !l;
        if (!l) {
          const plan = firstPlan!;
          const key = `DE-${random()}`;
          l = {
            tenant_id: this.licensing.tenant.id,
            id: randomUUID(),
            customer_id: c.id,
            product_id: plan.product_id,
            plan_id: plan.id,
            site_allowance: plan.site_allowance,
            paid_through: 0,
            billing_status: s.billingStatus,
            ...providerBinding,
            key_hash: hash(key),
            revoked: 0,
            refund_revoked: 0,
            suspended: 0,
            lock_version: 0,
          };
          await tx("licenses").insert(l);
          await this.licensing.keyEmail(tx, l, key);
        }
        check(
          l.customer_id === c.id,
          409,
          "billing_customer_conflict",
          "Billing customer cannot change license ownership.",
        );
        await tx("licenses")
          .where({ tenant_id: this.licensing.tenant.id, id: l.id })
          .increment("lock_version", 1);
        const unsettled = s.unsettledInvoiceIds ?? [];
        for (let i = 0; i < unsettled.length; i += billingBatchSize) {
          const batch = unsettled.slice(i, i + billingBatchSize);
          turn?.work(batch.length);
          await tx("grants")
            .where({ tenant_id: this.licensing.tenant.id, license_id: l.id })
            .whereIn("invoice_id", batch).delete();
        }
        await this.applyGrants(tx, l, paid, plans,
          recorded ?? await recordedGrants(tx, this.licensing.tenant.id, paid),
          s.subscriptionId);
        const projection = await this.grantProjection(tx, l);
        const paidThrough = projection.paid_through;
        await tx("licenses")
          .where({ tenant_id: this.licensing.tenant.id, id: l.id })
          .update({
            ...projection,
            billing_status: s.billingStatus,
            suspended: s.suspended ? 1 : 0,
            refund_revoked: l.refund_revoked || s.fullyRefunded ? 1 : 0,
            ...(renewed ? { ...providerBinding, provenance: "paid", expires_at: null } : {}),
          });
        if (renewed)
          await tx("renewal_checkouts")
            .where({ tenant_id: this.licensing.tenant.id, license_id: l.id })
            .delete();
        await new Affiliates(this.db, this.licensing.tenant.id, this.licensing.now).reconcileBillingCommissions(tx, {
          affiliateCode: s.affiliateCode,
          licenseId: l.id,
          customerId: l.customer_id,
          productId: l.product_id,
          invoices: s.invoices,
          grantPaidAt: grantPaidAtByInvoice(paid),
          unsettledInvoiceIds: s.unsettledInvoiceIds,
        });
        if (created)
          await recordBusinessEvent(
            tx,
            this.licensing.tenant.id,
            "license.created",
            l.id,
            "created",
          );
        else if (renewed || paidThrough > Number(l.paid_through))
          await recordBusinessEvent(
            tx,
            this.licensing.tenant.id,
            "license.renewed",
            l.id,
            renewed ? `renewal:${hash(subscriptionId)}` : String(paidThrough),
          );
        if (
          !created &&
          s.billingStatus === "canceled" &&
          l.billing_status !== "canceled"
        )
          await recordBusinessEvent(
            tx,
            this.licensing.tenant.id,
            "license.canceled",
            l.id,
            `canceled:${paidThrough}`,
          );
        if (s.fullyRefunded && !l.refund_revoked && !l.revoked)
          await recordBusinessEvent(
            tx,
            this.licensing.tenant.id,
            "license.revoked",
            l.id,
            "refund",
          );
        turn?.work();
        return true;
      });
      if (applied) return;
    }
    check(
      false,
      409,
      "billing_changed",
      "Billing changed during reconciliation. Retry with a fresh snapshot.",
    );
  }
  async receive(event: BillingEvent) {
    const tenant = this.licensing.tenant.id;
    check(
      event.livemode === undefined ||
        event.livemode === this.privacy.stripeLiveMode,
      409,
      "billing_mode_mismatch",
      "Provider event mode does not match this billing context.",
    );
    if (
      await this.db("billing_events")
        .where({ tenant_id: tenant, id: event.id })
        .first()
    )
      return;
    const object = event.data.object;
    const customer = object.customer;
    let customerId =
      typeof customer === "string"
        ? customer
        : customer &&
            typeof customer === "object" &&
            "id" in customer &&
            typeof customer.id === "string"
          ? customer.id
          : /^customer\.(created|updated|deleted)$/.test(event.type) &&
              typeof object.id === "string"
            ? object.id
            : null;
    let attributed = false;
    if (
      !customerId &&
      (await this.db("account_closures")
        .where({ tenant_id: tenant, status: "completed" })
        .first())
    ) {
      check(
        this.privacy.resolveCustomer,
        503,
        "billing_privacy_attribution_required",
        "Canonical provider customer attribution is required. Retry this event.",
      );
      customerId = await this.privacy.resolveCustomer(event);
      attributed = true;
    }
    await this.db.transaction(async (tx) => {
      await lock(tx, "billing", tenant);
      await lock(tx, "work", tenant);
      if (
        await tx("billing_events")
          .where({ tenant_id: tenant, id: event.id })
          .first()
      )
        return;
      check(
        customerId ||
          attributed ||
          !(await tx("account_closures")
            .where({ tenant_id: tenant, status: "completed" })
            .first()),
        503,
        "billing_privacy_attribution_required",
        "Canonical provider customer attribution is required. Retry this event.",
      );
      const closure = customerId
        ? await completedCustomerClosure(
            tx,
            tenant,
            this.licensing.secret,
            customerId,
            this.privacy.stripeLiveMode,
          )
        : undefined;
      const receivedAt = Date.now();
      if (closure) {
        await tx("account_privacy_receipts").insert({
          tenant_id: tenant,
          customer_id: closure.customer_id,
          request_id: closure.request_id,
          id: hash(
            JSON.stringify([
              tenant,
              closure.request_id,
              "late-provider-event",
              event.id,
            ]),
          ),
          details: JSON.stringify({
            referenceDigests: [],
            stripeLiveMode: this.privacy.stripeLiveMode,
            stripeCustomerAttribution: sealPrivacyAttribution(
              {
                tenantId: tenant,
                customerId: closure.customer_id,
                requestId: closure.request_id,
                stripeLiveMode: this.privacy.stripeLiveMode,
              },
              customerId!,
              this.licensing.secret,
            ),
            events: [
              {
                id: event.id,
                type: event.type,
                payloadHash: privacyReferenceDigest(
                  this.licensing.secret,
                  JSON.stringify(event),
                ),
                financial: retainedFinancial(event),
              },
            ],
          }),
          created_at: receivedAt,
        });
        await tx("billing_events").insert({
          tenant_id: tenant,
          id: event.id,
          type: event.type,
          payload: "{}",
          received_at: receivedAt,
          processed_at: receivedAt,
        });
        return;
      }
      await tx("billing_events").insert({
        tenant_id: tenant,
        id: event.id,
        type: event.type,
        payload: seal(event, this.licensing.secret),
        received_at: receivedAt,
      });
      await tx("work").insert({
        tenant_id: tenant,
        id: event.id,
        kind: "stripe_event",
        payload: seal({ eventId: event.id }, this.licensing.secret),
        created_at: receivedAt,
      });
    });
  }
  async run(
    resolveSubscription: (event: BillingEvent) => Promise<string | null>,
    worker?: WorkerQueueOptions,
  ) {
    const handle = async (job: Job) => {
      if (job.kind === "reconcile") {
        const { subscriptionId } = unseal<{ subscriptionId: string }>(
          job.payload,
          this.licensing.secret,
        );
        await this.reconcile(subscriptionId);
        return;
      }
      const { eventId } = unseal<{ eventId: string }>(job.payload, this.licensing.secret);
      const stored = await this.db("billing_events")
        .where({ tenant_id: this.licensing.tenant.id, id: eventId }).first();
      const event = unseal<BillingEvent>(stored.payload, this.licensing.secret);
      const subscription = await resolveSubscription(event);
      if (subscription) await this.reconcile(subscription);
      await this.db.transaction(async (tx) => {
        await lock(tx, "billing", this.licensing.tenant.id);
        await assertQueueLease(tx);
        if (
          !subscription &&
          event.type === "checkout.session.expired" &&
          typeof event.data.object.id === "string"
        ) {
          const now = Date.now();
          const held = await tx("renewal_checkouts")
            .where({
              tenant_id: this.licensing.tenant.id,
              stripe_session_id: event.data.object.id,
            })
            .first<{ lease_until: number }>("lease_until");
          if (held && Number(held.lease_until) > now)
            throw new DeferredJob(Number(held.lease_until) + 1000, "resource_budget");
          await tx("renewal_checkouts")
            .where({
              tenant_id: this.licensing.tenant.id,
              stripe_session_id: event.data.object.id,
            })
            .andWhere("lease_until", "<=", now)
            .delete();
        }
        await tx("billing_events")
          .where({ tenant_id: this.licensing.tenant.id, id: eventId })
          .update({ processed_at: Date.now() });
      });
    };
    await runQueue(
      this.db,
      "work",
      async (job) => {
        await inBillingRun.run(true, async () => {
          if (worker) await withWorkerTurn({
            db: this.db, secret: this.licensing.secret, job, table: "work",
            tenantId: this.licensing.tenant.id,
            budgetMs: worker.budgetMs, maxRequests: worker.maxRequests,
            maxFacts: worker.maxFacts, maxBytes: worker.maxBytes,
            maxApplyRecords: worker.maxApplyRecords, maxApplyWork: worker.maxApplyWork, applyMs: worker.applyMs,
            onBeginApply: worker.onBeginApply,
          }, () => handle(job));
          else await handle(job);
        });
      },
      worker ? 1 : 20,
      this.licensing.tenant.id,
      worker,
    );
  }
  async enqueueReconcile(subscriptionIds: string[]) {
    const tenantId = this.licensing.tenant.id;
    const targets = [...new Set(subscriptionIds)];
    // Eleven columns per row. Keep each statement below 999 SQLite bindings
    // and release the tenant's work lock between batches for incoming events.
    const batchSize = 80;
    for (let i = 0; i < targets.length; i += batchSize) {
      const batch = targets.slice(i, i + batchSize).map((subscriptionId) => ({
        subscriptionId, id: `reconcile:${hash(subscriptionId)}`,
      }));
      await this.db.transaction(async (tx) => {
        // Serialize scheduling with worker claims on all supported engines.
        // Keep one reusable job without changing pending retries, live leases,
        // or resource-limit holds that require explicit operator recovery.
        await lock(tx, "work", tenantId);
        const existing = await tx<Job>("work")
          .where({ tenant_id: tenantId })
          .whereIn("id", batch.map(({ id }) => id))
          .select("id", "state", "last_error")
          .forUpdate();
        const keep = new Set(existing.filter((job) =>
          job.state === "pending" || job.state === "running" ||
          (job.state === "failed" && job.last_error === "resource_limit")
        ).map((job) => job.id));
        const rows = batch.filter(({ id }) => !keep.has(id)).map(({ subscriptionId, id }) => ({
          tenant_id: tenantId,
          id,
          kind: "reconcile",
          payload: seal({ subscriptionId }, this.licensing.secret),
          created_at: Date.now(),
          state: "pending",
          attempts: 0,
          available_at: 0,
          lease_until: 0,
          lease_owner: null,
          last_error: null,
        }));
        if (rows.length)
          await tx("work").insert(rows).onConflict(["tenant_id", "id"]).merge();
      });
    }
  }
}
