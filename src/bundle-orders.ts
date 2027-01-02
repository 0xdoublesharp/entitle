import { randomUUID } from "node:crypto";
import type { Knex } from "knex";
import type Stripe from "stripe";
import { z } from "zod";
import { Affiliates } from "./affiliates.ts";
import { getPublishedBundleOffer, validateBundleSelection } from "./bundle-offers.ts";
import type { BillingSnapshot } from "./billing.ts";
import { recordBusinessEvent } from "./business-events.ts";
import { hash, random } from "./crypto.ts";
import { lock, type Customer, type License, type Tenant, type Tx } from "./db.ts";
import { AppError, check } from "./errors.ts";
import { LIFETIME_PAID_THROUGH, type Licenses } from "./licensing.ts";
import { privacyReferenceDigest } from "./privacy-attribution.ts";
import { requireTenantCapacity, type PublicationPolicy } from "./publication-policy.ts";
import { DeferredJob } from "./queue.ts";
import type { GuestCheckout, StripeBilling } from "./stripe.ts";
import { workerTurn } from "./worker-continuation.ts";

const checkoutLeaseMs = 3 * 60 * 1000;
const stripeReplayMs = 23 * 60 * 60 * 1000;
const recoveryClockSkewSeconds = 5 * 60;
const maxRecoveryPages = 3;
const recoveryBatchSize = 5;

export const bundleCheckoutInput = z.object({
  revision: z.string().min(1).max(128),
  requestId: z.string().uuid(),
  productIds: z.array(z.string().min(1).max(64)).min(1).max(50),
  email: z.email().max(254).transform((email) => email.toLowerCase()),
  uiMode: z.enum(["hosted", "elements"]).default("hosted"),
  affiliateCode: z.string().trim().min(2).max(64).optional(),
}).strict();
export type BundleCheckoutInput = z.output<typeof bundleCheckoutInput>;

export interface BundleOrder {
  tenant_id: string;
  id: string;
  offer_id: string;
  offer_name: string;
  customer_id: string;
  request_id: string;
  request_hash: string;
  stripe_price_id: string;
  unit_amount: number;
  currency: string;
  stripe_customer_id: string | null;
  stripe_account_id: string | null;
  stripe_live_mode: number;
  status: "pending" | "fulfilled" | "expired" | "failed" | "refunded";
  stripe_session_id: string | null;
  stripe_payment_intent_id: string | null;
  attempt_started_at: number | null;
  attempt_params: string | null;
  lease_owner: string | null;
  lease_until: number;
  created_at: number;
  updated_at: number;
}
interface BundleItem {
  tenant_id: string;
  order_id: string;
  product_id: string;
  site_allowance: number;
  license_id: string | null;
}
interface FrozenCheckout {
  session: Stripe.Checkout.SessionCreateParams;
  buyerEmailDigest: string;
  credentialDigest: string;
}

const buyerEmailDigest = (secret: string, orderId: string, email: string) =>
  privacyReferenceDigest(secret, `bundle-buyer:${orderId}:${email}`);
const frozenCheckout = (order: BundleOrder) =>
  JSON.parse(order.attempt_params!) as FrozenCheckout;

type StripeProvider = Pick<StripeBilling, "stripe" | "options" | "config">;
export function checkoutAccount(source: StripeProvider) {
  return source.options().stripeAccount ?? null;
}
const checkoutCredentialDigest = (source: StripeProvider) =>
  privacyReferenceDigest(source.config.secret, `bundle-stripe:${source.config.stripeSecret}`);

function verifiedRecoveryMerchant(source: StripeProvider, order: BundleOrder): boolean {
  // A connected account is explicit in the provider request. Direct merchant
  // requests need the original credential to prove an empty listing belongs to
  // the same merchant, even if both keys select the same Stripe mode.
  return order.stripe_account_id !== null ||
    (order.attempt_params !== null &&
      frozenCheckout(order).credentialDigest === checkoutCredentialDigest(source));
}

function providerId(value: string | { id: string } | null) {
  return typeof value === "string" ? value : value?.id ?? null;
}

export interface CheckoutEvidence {
  sessionId: string;
  orderId: string | null;
  referenceId: string | null;
  customerId: string | null;
  accountId: string | null;
  livemode: boolean;
  sessionStatus: Stripe.Checkout.Session.Status | null;
  paymentStatus: Stripe.Checkout.Session.PaymentStatus;
  intentId: string | null;
  priceId: string | null;
  unitAmount: number | null;
  currency: string | null;
  amountTotal: number | null;
  quantity: number | null;
  failed: boolean;
}

export function checkoutEvidence(
  session: Stripe.Checkout.Session,
  accountId: string | null,
): CheckoutEvidence {
  const items = session.line_items;
  const line = items && !items.has_more && items.data.length === 1 ? items.data[0] : undefined;
  return {
    sessionId: session.id,
    orderId: session.metadata?.bundle_order_id ?? null,
    referenceId: session.client_reference_id,
    customerId: providerId(session.customer),
    accountId,
    livemode: session.livemode,
    sessionStatus: session.status,
    paymentStatus: session.payment_status,
    intentId: providerId(session.payment_intent),
    priceId: line?.price?.id ?? null,
    unitAmount: line?.price?.unit_amount ?? null,
    currency: session.currency,
    amountTotal: session.amount_total,
    quantity: line?.quantity ?? null,
    failed: false,
  };
}

function assertBundleSession(order: BundleOrder, evidence: CheckoutEvidence) {
  check(
    evidence.orderId === order.id &&
      evidence.referenceId === order.id &&
      order.stripe_customer_id !== null &&
      evidence.customerId === order.stripe_customer_id &&
      evidence.accountId === order.stripe_account_id &&
      evidence.livemode === (Number(order.stripe_live_mode) === 1) &&
      evidence.priceId === order.stripe_price_id &&
      evidence.unitAmount === Number(order.unit_amount) &&
      evidence.currency === order.currency &&
      evidence.quantity === 1 &&
      (order.stripe_session_id === null || order.stripe_session_id === evidence.sessionId) &&
      (order.stripe_payment_intent_id === null || order.stripe_payment_intent_id === evidence.intentId),
    409,
    "bundle_payment_mismatch",
    "The Stripe payment does not match the saved bundle order.",
  );
}

function ensurePending(order: BundleOrder) {
  check(
    order.status !== "expired" && order.status !== "failed",
    409,
    "bundle_checkout_expired",
    "This checkout has ended. Start another checkout to purchase the bundle.",
  );
  check(
    order.status === "pending",
    409,
    "bundle_checkout_complete",
    "This bundle order has already been processed.",
  );
}

const bundleOrder = (tx: Tx, tenantId: string, orderId: string) =>
  tx<BundleOrder>("bundle_orders").where({ tenant_id: tenantId, id: orderId });

async function activeOrder(tx: Tx, order: BundleOrder, lease: string): Promise<BundleOrder> {
  const current = await bundleOrder(tx, order.tenant_id, order.id).first();
  check(current, 409, "bundle_checkout_pending", "The checkout claim changed. Retry shortly.");
  ensurePending(current);
  check(
    current.lease_owner === lease && current.lease_until > Date.now(),
    409, "bundle_checkout_pending", "The checkout claim changed. Retry shortly.",
  );
  return current;
}

async function findBundleOrder(
  tx: Tx, tenantId: string, email: string, requestId: string,
): Promise<BundleOrder | undefined> {
  const customer = await tx<Customer>("customers").where({ tenant_id: tenantId, email }).first("id");
  if (!customer) return;
  return tx<BundleOrder>("bundle_orders")
    .where({ tenant_id: tenantId, customer_id: customer.id, request_id: requestId })
    .first();
}

type RecoveryRecord = { id: string; created: number; livemode: boolean };

function recoveryTimeFloor(order: BundleOrder) {
  return Math.floor(Number(order.attempt_started_at) / 1000) - recoveryClockSkewSeconds;
}

async function findRecoveryRecord<T extends RecoveryRecord>(
  order: BundleOrder,
  read: (cursor: string | undefined) => Promise<Pick<Stripe.ApiList<T>, "data" | "has_more">>,
  matches: (record: T) => boolean,
): Promise<T | undefined> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < maxRecoveryPages; page++) {
    const response = await read(cursor);
    check(
      Array.isArray(response?.data) && typeof response.has_more === "boolean",
      502, "billing_pagination", "Stripe returned an incomplete recovery listing.",
    );
    for (const record of response.data) {
      check(
        typeof record?.id === "string" && record.id.length > 0 &&
          Number.isSafeInteger(record.created) && record.created >= recoveryTimeFloor(order) &&
          record.livemode === (Number(order.stripe_live_mode) === 1) && !seen.has(record.id),
        502, "billing_pagination", "Stripe returned a mismatched recovery record.",
      );
      seen.add(record.id);
    }
    const candidate = response.data.find(matches);
    if (candidate) return candidate;
    if (!response.has_more) return;
    cursor = response.data.at(-1)?.id;
    check(cursor, 502, "billing_pagination", "Provider pagination did not advance.");
  }
  throw new AppError(409, "bundle_checkout_pending", "The earlier checkout is still being verified.");
}

async function recoverSession(source: StripeProvider, order: BundleOrder) {
  const found = await findRecoveryRecord(
    order,
    (cursor) => source.stripe.checkout.sessions.list({
      customer: order.stripe_customer_id!,
      created: { gte: recoveryTimeFloor(order) },
      limit: 100,
      ...(cursor ? { starting_after: cursor } : {}),
    }, source.options()),
    (session) => {
      check(
        providerId(session.customer) === order.stripe_customer_id &&
          (session.client_reference_id === null || typeof session.client_reference_id === "string") &&
          (session.metadata !== undefined && typeof session.metadata === "object"),
        502, "billing_pagination", "Stripe returned a mismatched recovery session.",
      );
      return session.client_reference_id === order.id || session.metadata?.bundle_order_id === order.id;
    },
  );
  return found?.id;
}

async function provisioningCustomerExists(source: StripeProvider, order: BundleOrder, email: string) {
  return !!await findRecoveryRecord(
    order,
    () => source.stripe.customers.list({
      email,
      created: { gte: recoveryTimeFloor(order) },
      // Any result is ambiguous. One empty, complete provider page is enough
      // to prove absence in this email and time scope.
      limit: 1,
    }, source.options()),
    (customer) => {
      check(customer.email === email, 502, "billing_pagination", "Stripe returned a mismatched recovery customer.");
      return true;
    },
  );
}

export async function openBundleCheckout(
  source: StripeBilling,
  offerId: string,
  input: BundleCheckoutInput,
  authenticatedCustomerId: string | undefined,
  guest: GuestCheckout,
  presentation: (tenant: Tenant) => Promise<Partial<Stripe.Checkout.SessionCreateParams>>,
): Promise<Stripe.Checkout.Session> {
  const { db, tenant, config } = source;
  const tenantId = tenant.id;
  const accountId = checkoutAccount(source);
  const livemode = Number(config.stripeLiveMode === true);
  const requestedAffiliate = input.affiliateCode?.trim().toUpperCase() || undefined;
  const requestHash = hash(JSON.stringify([
    offerId, input.revision, input.uiMode, input.productIds.toSorted(),
    ...(requestedAffiliate ? [requestedAffiliate] : []),
  ]));
  // Validation and provider I/O happen before a new pending order is admitted.
  // A retry of an older order only uses its already-reviewed terms.
  let params: Partial<Stripe.Checkout.SessionCreateParams> | undefined;
  if (!(await findBundleOrder(db, tenantId, input.email, input.requestId))) {
    const offer = await getPublishedBundleOffer(db, tenantId, offerId);
    const chosen = validateBundleSelection(offer, input.revision, input.productIds);
    if (requestedAffiliate) {
      await new Affiliates(db, tenantId).resolveCodeForProducts(
        requestedAffiliate,
        chosen.map((product) => product.id),
      );
    }
    const price = await source.stripe.prices.retrieve(offer.stripePriceId, {}, source.options());
    check(
      price.id === offer.stripePriceId &&
        price.active === true &&
        price.type === "one_time" &&
        price.unit_amount === offer.unitAmount &&
        price.currency === offer.currency,
      409,
      "bundle_price_changed",
      "The Stripe price for this bundle changed. Ask the publisher to update the offer.",
    );
    const refreshedTenant = await db<Tenant>("tenants").where({ id: tenantId }).first();
    check(refreshedTenant, 404, "tenant_not_found", "Tenant was not found.");
    params = await presentation(refreshedTenant);
  }
  const lease = randomUUID();
  const claimed = await db.transaction(async (tx) => {
    await lock(tx, "schema", tenantId);
    await lock(tx, "billing", tenantId);
    const prior = await findBundleOrder(tx, tenantId, input.email, input.requestId);
    const buyer = await source.checkoutBuyer(tx, input.email, authenticatedCustomerId, guest, {
      mustExist: authenticatedCustomerId !== undefined,
      allowGuestRetry: prior !== undefined,
    });
    const now = Date.now();
    if (prior) {
      check(prior.request_hash === requestHash, 409, "idempotency_conflict", "This checkout request was already used with different selections.");
      ensurePending(prior);
      check(prior.lease_until <= now, 409, "bundle_checkout_pending", "Another request is opening your bundle checkout. Retry shortly.");
      check(
        prior.stripe_account_id === accountId && Number(prior.stripe_live_mode) === livemode,
        409, "bundle_payment_mismatch", "The Stripe account for this checkout changed.",
      );
      check(
        prior.stripe_session_id !== null || verifiedRecoveryMerchant(source, prior),
        409, "bundle_payment_mismatch", "The Stripe account for this checkout could not be verified.",
      );
      const leaseState = {
        lease_owner: lease, lease_until: now + checkoutLeaseMs,
        updated_at: Math.max(now, Number(prior.updated_at) + 1),
      };
      await bundleOrder(tx, tenantId, prior.id).update(leaseState);
      return { ...buyer, order: { ...prior, ...leaseState } };
    }
    check(params, 409, "bundle_checkout_pending", "The earlier checkout changed. Retry shortly.");
    const offer = await getPublishedBundleOffer(tx, tenantId, offerId);
    const chosen = validateBundleSelection(offer, input.revision, input.productIds);
    const normalizedAffiliate = requestedAffiliate
      ? (await new Affiliates(db, tenantId).resolveCodeForProducts(
          requestedAffiliate,
          chosen.map((product) => product.id),
          tx,
        )).code.code
      : undefined;
    await requireTenantCapacity(tx, tenantId, {
      deploymentMode: config.deploymentMode,
      graceDays: config.graceDays,
    });
    const id = randomUUID();
    const metadata = {
      bundle_order_id: id,
      ...(normalizedAffiliate ? { affiliate_code: normalizedAffiliate } : {}),
    };
    const fee = config.deploymentMode === "hosted"
      ? Math.round(offer.unitAmount * config.hostedApplicationFeePercent / 100) : 0;
    const session: Stripe.Checkout.SessionCreateParams = {
      ...params,
      mode: "payment",
      client_reference_id: id,
      metadata,
      payment_intent_data: { metadata, ...(fee > 0 ? { application_fee_amount: fee } : {}) },
      allow_promotion_codes: false,
      adaptive_pricing: { enabled: false },
      line_items: [{ price: offer.stripePriceId, quantity: 1 }],
      expand: ["line_items"],
    };
    const attempt: FrozenCheckout = {
      session, buyerEmailDigest: buyerEmailDigest(config.secret, id, buyer.customer.email),
      credentialDigest: checkoutCredentialDigest(source),
    };
    const order: BundleOrder = {
      tenant_id: tenantId, id,
      offer_id: offerId, offer_name: offer.name, customer_id: buyer.customer.id,
      request_id: input.requestId, request_hash: requestHash,
      stripe_price_id: offer.stripePriceId, unit_amount: offer.unitAmount, currency: offer.currency,
      stripe_customer_id: buyer.customer.stripe_id, stripe_account_id: accountId,
      stripe_live_mode: livemode, stripe_session_id: null, stripe_payment_intent_id: null,
      status: "pending", attempt_started_at: null, attempt_params: JSON.stringify(attempt),
      lease_owner: lease, lease_until: now + checkoutLeaseMs, created_at: now, updated_at: now,
    };
    await tx<BundleOrder>("bundle_orders").insert(order);
    await tx<BundleItem>("bundle_order_items").insert(chosen.map((product) => ({
      tenant_id: tenantId, order_id: id, product_id: product.id,
      site_allowance: product.siteAllowance, license_id: null,
    })));
    return { ...buyer, order };
  });
  let { order } = claimed;
  let { customer } = claimed;
  if (claimed.created) guest.issueGuestClaim?.(customer.id);
  try {
    // Customer creation can send personal data to Stripe before a Session
    // exists. Record the attempt under the same lock as privacy closure.
    if (!order.stripe_customer_id) {
      const reserved = await db.transaction(async (tx) => {
        await lock(tx, "billing", tenantId);
        const current = await activeOrder(tx, order, lease);
        const buyer = await tx<Customer>("customers")
          .where({ tenant_id: tenantId, id: customer.id, email: customer.email }).first();
        check(buyer, 409, "billing_customer_conflict", "Billing customer mapping changed. Retry after signing in.");
        check(
          current.attempt_params !== null &&
            frozenCheckout(current).buyerEmailDigest === buyerEmailDigest(config.secret, current.id, buyer.email) &&
            (buyer.stripe_id || current.attempt_started_at === null ||
              Date.now() - Number(current.attempt_started_at) < stripeReplayMs),
          409, "bundle_checkout_pending", "An earlier checkout is unresolved. Ask the publisher to verify its payment.",
        );
        const attempt = { attempt_started_at: current.attempt_started_at ?? Date.now() };
        await bundleOrder(tx, tenantId, current.id).update(attempt);
        return { order: { ...current, ...attempt }, customer: buyer };
      });
      ({ order, customer } = reserved);
    }
    const stripeId = order.stripe_customer_id ?? await source.checkoutStripeCustomer(
      customer, (tx) => activeOrder(tx, order, lease),
    );
    let sessionId = order.stripe_session_id;
    if (!sessionId && order.stripe_customer_id && order.attempt_started_at !== null)
      sessionId = await recoverSession(source, order) ?? null;
    let session: Stripe.Checkout.Session;
    if (sessionId) {
      session = await source.stripe.checkout.sessions.retrieve(
        sessionId, { expand: ["line_items"] }, source.options(),
      );
      check(session.id === sessionId, 409, "bundle_payment_mismatch", "Stripe returned a different checkout session.");
    } else {
      check(
        order.attempt_params !== null &&
          (!order.stripe_customer_id || order.attempt_started_at === null ||
            Date.now() - Number(order.attempt_started_at) < stripeReplayMs),
        409, "bundle_checkout_pending", "An earlier checkout is unresolved. Ask the publisher to verify its payment.",
      );
      // Claim the attempt immediately before Stripe can create a payment. Privacy
      // closure serializes with this claim and can stop an unattempted order.
      order = await db.transaction(async (tx) => {
        await lock(tx, "billing", tenantId);
        const current = await activeOrder(tx, order, lease);
        const checkoutCustomer = await tx<Customer>("customers")
          .where({ tenant_id: tenantId, id: customer.id, stripe_id: stripeId, email: customer.email }).first();
        check(checkoutCustomer, 409, "billing_customer_conflict", "Billing customer mapping changed. Retry after signing in.");
        check(
          current.stripe_customer_id === null || current.stripe_customer_id === stripeId,
          409, "bundle_payment_mismatch", "The Stripe customer for this checkout changed.",
        );
        const attempt = {
          stripe_customer_id: stripeId,
          attempt_started_at: current.stripe_customer_id ? current.attempt_started_at ?? Date.now() : Date.now(),
        };
        await bundleOrder(tx, tenantId, current.id).update(attempt);
        return { ...current, ...attempt };
      });
      const attempt = frozenCheckout(order);
      session = await source.stripe.checkout.sessions.create(
        { ...attempt.session, customer: stripeId },
        { ...source.options(), idempotencyKey: `double-entitle-bundle-${tenantId}-${order.id}` },
      );
    }
    const evidence = checkoutEvidence(session, accountId);
    await db.transaction(async (tx) => {
      await lock(tx, "billing", tenantId);
      const current = await activeOrder(tx, order, lease);
      check(session.mode === "payment", 409, "bundle_payment_mismatch", "The Stripe checkout is not a one-time payment.");
      check(
        !current.stripe_payment_intent_id || evidence.intentId !== null,
        409, "bundle_checkout_pending", "Stripe has advanced this payment. Retry shortly.",
      );
      assertBundleSession(current, evidence);
      await bundleOrder(tx, tenantId, current.id).update({
        stripe_session_id: session.id,
        stripe_payment_intent_id: evidence.intentId,
        updated_at: Date.now(),
        ...(session.status === "expired" ? { status: "expired", attempt_params: null } : {}),
      });
    });
    check(session.status !== "expired", 409, "bundle_checkout_expired", "This checkout expired. Start another checkout to purchase the bundle.");
    // A completed Checkout session can still be waiting for a delayed payment.
    // Keep retries bound to this order until the payment settles or fails.
    check(session.status === "open" || (session.status === "complete" && session.payment_status !== "unpaid"),
      409, "bundle_checkout_pending", "The earlier payment is still being verified.");
    check(session.status === "open", 409, "bundle_checkout_complete", "This checkout has completed. Sign in to check for your licenses.");
    return session;
  } finally {
    await bundleOrder(db, tenantId, order.id).where({ lease_owner: lease })
      .update({ lease_owner: null, lease_until: 0 });
  }
}

export async function bundleSessionIds(source: StripeBilling): Promise<string[]> {
  const tenantId = source.tenant.id;
  const now = Date.now();
  const merchant = {
    tenant_id: tenantId, stripe_account_id: checkoutAccount(source),
    stripe_live_mode: Number(source.config.stripeLiveMode === true),
  };
  const sessions = await source.db<BundleOrder>("bundle_orders")
    .where(merchant)
    .whereIn("status", ["pending", "fulfilled"])
    .whereNotNull("stripe_customer_id")
    .whereNotNull("stripe_session_id")
    .pluck<string[]>("stripe_session_id");
  const unresolved = await source.db<BundleOrder>("bundle_orders")
    .where({ ...merchant, status: "pending" })
    .whereNull("stripe_session_id")
    .whereNull("stripe_payment_intent_id")
    .whereNotNull("attempt_started_at")
    .andWhere("lease_until", "<=", now)
    .andWhere((query) => query.whereNotNull("stripe_customer_id")
      .orWhere("attempt_started_at", "<=", now - stripeReplayMs))
    .orderBy("updated_at")
    .orderBy("id")
    .limit(recoveryBatchSize);
  // Recover a bounded set of issued sessions whose response never reached
  // Entitle. Leave binding and payment validation to the ordinary Stripe job.
  for (const order of unresolved) {
    const cutoffReached = now - Number(order.attempt_started_at) >= stripeReplayMs;
    let absent = false;
    let checkedEmail: string | undefined;
    try {
      if (verifiedRecoveryMerchant(source, order)) {
        if (order.stripe_customer_id) {
          const sessionId = await recoverSession(source, order);
          if (sessionId) sessions.push(sessionId);
          else absent = cutoffReached;
        } else {
          const buyer = await source.db<Customer>("customers")
            .where({ tenant_id: tenantId, id: order.customer_id }).first();
          if (buyer?.stripe_id === null && order.attempt_params !== null &&
              frozenCheckout(order).buyerEmailDigest === buyerEmailDigest(source.config.secret, order.id, buyer.email)) {
            checkedEmail = buyer.email;
            absent = !await provisioningCustomerExists(source, order, checkedEmail);
          }
        }
      }
    } catch (error) {
      if (!(error instanceof AppError && error.code === "bundle_checkout_pending")) throw error;
    }
    await source.db.transaction(async (tx) => {
      await lock(tx, "billing", tenantId);
      let stillAbsent = absent;
      if (checkedEmail !== undefined)
        stillAbsent = absent && !!await tx<Customer>("customers")
          .where({ tenant_id: tenantId, id: order.customer_id, email: checkedEmail })
          .whereNull("stripe_id").first("id");
      // Do not retire an order after a buyer or worker has resumed or bound
      // it since the listing began, even if that buyer already released its lease.
      await bundleOrder(tx, tenantId, order.id).where({
        status: "pending", stripe_customer_id: order.stripe_customer_id,
        stripe_account_id: order.stripe_account_id, stripe_live_mode: order.stripe_live_mode,
        attempt_started_at: order.attempt_started_at, lease_owner: order.lease_owner,
        lease_until: order.lease_until, updated_at: order.updated_at,
      }).whereNull("stripe_session_id").whereNull("stripe_payment_intent_id").update({
        updated_at: Math.max(Date.now(), Number(order.updated_at) + 1),
        ...(stillAbsent ? { status: "failed", attempt_params: null, lease_owner: null, lease_until: 0 } : {}),
      });
    });
  }
  return sessions.map((session) => `one_time:${session}`);
}

export async function reconcileBundlePayment(
  tx: Knex.Transaction,
  licensing: Licenses,
  purchasePolicy: Readonly<PublicationPolicy>,
  snapshot: BillingSnapshot,
): Promise<boolean> {
  const { oneTimePaymentId: sessionId, oneTimeSession: evidence } = snapshot;
  if (!sessionId) return false;
  const tenantId = licensing.tenant.id;
  const turn = workerTurn();
  const bound = await tx<BundleOrder>("bundle_orders")
    .where({ tenant_id: tenantId, stripe_session_id: sessionId }).first();
  const order = bound ?? (evidence?.orderId != null
    ? await bundleOrder(tx, tenantId, evidence.orderId).first()
    : undefined);
  if (!order) {
    const offer = evidence?.priceId && await tx("bundle_offers")
      .where({ tenant_id: tenantId, stripe_price_id: evidence.priceId }).first("id");
    check(evidence?.orderId == null && !offer, 409, "bundle_order_missing", "No saved bundle order matches this Stripe payment.");
    return false;
  }
  check(
    evidence && evidence.sessionId === sessionId && !snapshot.renewLicenseId,
    409, "bundle_payment_mismatch", "Bundle checkout evidence is missing or invalid.",
  );
  assertBundleSession(order, evidence);
  const buyer = await tx<Customer>("customers")
    .where({ tenant_id: tenantId, id: order.customer_id, stripe_id: snapshot.customerId }).first();
  check(
    buyer && evidence.customerId === snapshot.customerId,
    409, "bundle_payment_mismatch", "The Stripe customer does not match the bundle buyer.",
  );
  let status = order.status;
  if (evidence.paymentStatus === "paid") {
    const invoice = snapshot.invoices?.[0];
    const grant = snapshot.grants[0];
    check(
      evidence.sessionStatus === "complete" && evidence.intentId &&
        evidence.amountTotal !== null && evidence.amountTotal >= Number(order.unit_amount),
      409, "bundle_payment_mismatch", "The saved bundle price and Stripe checkout do not match.",
    );
    check(grant, 502, "billing_payment_incomplete", "The Stripe payment is not fully captured.");
    check(
      grant.settled && grant.priceId === order.stripe_price_id &&
        invoice?.invoiceId === evidence.intentId && invoice.currency === order.currency &&
        invoice.paidMinor === evidence.amountTotal,
      409, "bundle_payment_mismatch", "The saved bundle price and settled Stripe payment do not match.",
    );
    check(
      status !== "expired" && status !== "failed",
      409, "bundle_payment_mismatch", "Stripe settled a bundle checkout previously recorded as closed.",
    );
    const refund = status === "refunded" || snapshot.fullyRefunded;
    if (status !== "pending")
      await updateBundleLicenses(tx, licensing, order, snapshot.suspended, refund);
    else if (!refund)
      await issueBundleLicenses(tx, licensing, purchasePolicy, order, snapshot.suspended);
    status = refund ? "refunded" : "fulfilled";
    const itemQuery = tx<BundleItem>("bundle_order_items")
      .where({ tenant_id: tenantId, order_id: order.id })
      .select<{ product_id: string }[]>("product_id");
    const itemRows = turn ? await turn.rows<{ product_id: string }>(itemQuery) : await itemQuery;
    await new Affiliates(tx, tenantId, licensing.now).reconcileBillingCommissions(tx, {
      affiliateCode: snapshot.affiliateCode,
      licenseId: null,
      customerId: order.customer_id,
      productIds: itemRows.map((item) => item.product_id),
      invoices: snapshot.invoices,
      grantPaidAt: new Map(
        invoice.paidAt != null ? [[invoice.invoiceId, invoice.paidAt]] : [],
      ),
      unsettledInvoiceIds: snapshot.unsettledInvoiceIds,
    });
  } else if (status === "pending") {
    if (evidence.sessionStatus === "expired") status = "expired";
    if (evidence.failed) status = "failed";
  }
  await bundleOrder(tx, tenantId, order.id).update({
    stripe_session_id: sessionId,
    stripe_payment_intent_id: evidence.intentId,
    status,
    ...(status === "pending" ? {} : { attempt_params: null }),
    updated_at: Date.now(),
  });
  turn?.work();
  return true;
}

async function issueBundleLicenses(
  tx: Knex.Transaction,
  licensing: Licenses,
  purchasePolicy: Readonly<PublicationPolicy>,
  order: BundleOrder,
  suspended: boolean,
): Promise<void> {
  const tenantId = order.tenant_id;
  const turn = workerTurn();
  try {
    await requireTenantCapacity(tx, tenantId, purchasePolicy);
  } catch (error) {
    if (turn && error instanceof AppError && ["tenant_suspended", "tenant_capacity"].includes(error.code))
      throw new DeferredJob(Date.now() + 60000, "tenant_authority");
    throw error;
  }
  const query = tx<BundleItem>("bundle_order_items")
    .where({ tenant_id: tenantId, order_id: order.id }).orderBy("product_id");
  const items = turn ? await turn.rows<BundleItem>(query) : await query;
  check(items.length > 0 && items.length <= 50, 409, "bundle_order_items", "The items for this bundle order are missing or invalid.");
  for (const item of items) {
    const key = `DE-${random()}`;
    const license: License = {
      tenant_id: tenantId,
      id: randomUUID(),
      customer_id: order.customer_id,
      product_id: item.product_id,
      plan_id: null,
      site_allowance: item.site_allowance,
      subscription_id: null,
      one_time_payment_id: null,
      paid_through: LIFETIME_PAID_THROUGH,
      billing_status: "lifetime",
      provenance: "paid",
      key_hash: hash(key),
      revoked: 0,
      refund_revoked: 0,
      suspended: Number(suspended),
      lock_version: 0,
    };
    await tx<License>("licenses").insert(license);
    const linked = await tx<BundleItem>("bundle_order_items")
      .where({ tenant_id: tenantId, order_id: order.id, product_id: item.product_id })
      .whereNull("license_id")
      .update({ license_id: license.id });
    check(linked === 1, 409, "bundle_order_items", "The bundle item already has a license.");
    await licensing.keyEmail(tx, license, key);
    await recordBusinessEvent(tx, tenantId, "license.created", license.id, "created");
    turn?.work(4);
  }
}

async function updateBundleLicenses(
  tx: Knex.Transaction,
  licensing: Licenses,
  order: BundleOrder,
  suspended: boolean,
  refunded: boolean,
): Promise<void> {
  const tenantId = order.tenant_id;
  const turn = workerTurn();
  const query = tx<BundleItem>("bundle_order_items")
    .where({ tenant_id: tenantId, order_id: order.id }).whereNotNull("license_id").orderBy("license_id");
  const items = turn ? await turn.rows<BundleItem>(query) : await query;
  for (const item of items) {
    const linkedLicense = () => tx<License>("licenses").where({
      tenant_id: tenantId, id: item.license_id!, customer_id: order.customer_id, product_id: item.product_id,
    });
    const license = await linkedLicense().forUpdate().first();
    check(license, 409, "bundle_order_items", "A bundle license no longer matches its order.");
    const refundRevoked = Number(refunded || !!license.refund_revoked);
    if (license.suspended !== Number(suspended) || license.refund_revoked !== refundRevoked)
      await linkedLicense().update({
        suspended: Number(suspended), refund_revoked: refundRevoked,
        lock_version: Number(license.lock_version) + 1,
      });
    if (refunded && !license.refund_revoked && !license.revoked)
      await recordBusinessEvent(tx, licensing.tenant.id, "license.revoked", license.id, "refund");
    turn?.work(3);
  }
}
