import {
  completedCustomerClosure,
  completedSubscriptionClosure,
  privacyReferenceDigest,
  retainedFinancial,
} from "./account-management.ts";
import { sealPrivacyAttribution } from "./privacy-attribution.ts";
import { recordBusinessEvent } from "./business-events.ts";
import { randomUUID } from "node:crypto";
import type { DB, License, Plan, Customer, Job, Tx } from "./db.ts";
import { lock } from "./db.ts";
import { reconcileBundlePayment, type CheckoutEvidence } from "./bundle-orders.ts";
import { hash, random, seal, unseal } from "./crypto.ts";
import { licenseCanRenew, type Licenses } from "./licensing.ts";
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
async function existingGrantEnds(tx: Tx, tenantId: string, paid: PaidGrant[]) {
  const turn = workerTurn();
  const ends = new Map<string, number>();
  for (let i = 0; i < paid.length; i += billingBatchSize) {
    const ids = paid.slice(i, i + billingBatchSize).map((grant) => grant.id);
    const query = tx("grants").where({ tenant_id: tenantId }).whereIn("id", ids)
      .select("id", "period_end");
    const rows = turn ? await turn.rows<{ id: string; period_end: number }>(query) : await query;
    for (const row of rows) ends.set(row.id, Number(row.period_end));
  }
  return ends;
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
        if (!l && !first) return true;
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
        // Old grants still identify superseded payments after a renewal.
        // Never issue a second key or change the renewed entitlement on replay.
        let existing = l ? undefined : await existingGrantEnds(tx, this.licensing.tenant.id, paid);
        if (existing?.size) return true;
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
        existing ??= await existingGrantEnds(tx, this.licensing.tenant.id, paid);
        for (const g of paid) {
          turn?.work();
          const p = plans.get(g.priceId)!;
          check(
            p.product_id === l.product_id,
            409,
            "billing_product_conflict",
            "A subscription cannot move across products.",
          );
          const previousEnd = existing.get(g.id);
          if (previousEnd === undefined)
            await tx("grants").insert({
              tenant_id: this.licensing.tenant.id,
              id: g.id,
              license_id: l.id,
              invoice_id: g.invoiceId,
              plan_id: p.id,
              period_start: g.periodStart,
              period_end: g.periodEnd,
              paid_at: g.paidAt,
            });
          else if (previousEnd !== g.periodEnd)
            await tx("grants").where({
              tenant_id: this.licensing.tenant.id,
              license_id: l.id,
              id: g.id,
              invoice_id: g.invoiceId,
            }).update({ period_end: g.periodEnd });
          existing.set(g.id, g.periodEnd);
        }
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
        await tx("licenses")
          .where({ tenant_id: this.licensing.tenant.id, id: l.id })
          .update({
            paid_through: paidThrough,
            plan_id: projected.plan_id,
            site_allowance: projected.site_allowance,
            billing_status: s.billingStatus,
            suspended: s.suspended ? 1 : 0,
            refund_revoked: l.refund_revoked || s.fullyRefunded ? 1 : 0,
            ...(renewed ? { ...providerBinding, provenance: "paid", expires_at: null } : {}),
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
        await assertQueueLease(tx);
        await tx("billing_events")
          .where({ tenant_id: this.licensing.tenant.id, id: eventId })
          .update({ processed_at: Date.now() });
      });
    };
    await runQueue(
      this.db,
      "work",
      async (job) => {
        if (worker) await withWorkerTurn({
          db: this.db, secret: this.licensing.secret, job, table: "work",
          tenantId: this.licensing.tenant.id,
          budgetMs: worker.budgetMs, maxRequests: worker.maxRequests,
          maxFacts: worker.maxFacts, maxBytes: worker.maxBytes,
          maxApplyRecords: worker.maxApplyRecords, maxApplyWork: worker.maxApplyWork, applyMs: worker.applyMs,
          onBeginApply: worker.onBeginApply,
        }, () => handle(job));
        else await handle(job);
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
