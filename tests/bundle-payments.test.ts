import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type Stripe from "stripe";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.ts";
import { Affiliates } from "../src/affiliates.ts";
import { Billing, type BillingEvent } from "../src/billing.ts";
import { getPublishedBundleOffer } from "../src/bundle-offers.ts";
import type { BundleOrder } from "../src/bundle-orders.ts";
import { loadConfig } from "../src/config.ts";
import { seal, unseal } from "../src/crypto.ts";
import { createDb, createTenant, migrate, type License, type Tenant } from "../src/db.ts";
import { Licenses, LIFETIME_PAID_THROUGH } from "../src/licensing.ts";
import { InMemoryArtifactStore } from "../src/storage.ts";
import { StripeBilling } from "../src/stripe.ts";
import { isolatedDatabase } from "./helpers/database.ts";

test("bundle checkout rejects an incomplete request at the buyer API", async (t) => {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/bundle-input-");
  const config = loadConfig({
    DATA_DIR: root,
    DEPLOYMENT_MODE: "standalone",
    APP_SECRET: "ab".repeat(32),
    OPERATOR_TOKEN: "root".repeat(8),
    STRIPE_SECRET_KEY: "sk_test_bundle_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_bundle_fixture",
  });
  const db = createDb("sqlite::memory:");
  await migrate(db);
  const app = await buildApp(config, db, { send: async () => {} }, {
    store: new InMemoryArtifactStore(),
  });
  t.after(async () => {
    await app.close();
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/tenants/primary/bundle-offers/offer/checkout",
    payload: {},
  });
  assert.equal(response.statusCode, 400, response.body);
  const crossOrigin = await app.inject({
    method: "POST",
    url: "/api/v1/tenants/primary/bundle-offers/offer/checkout",
    headers: { origin: "https://other.example.test" },
    payload: {},
  });
  assert.equal(crossOrigin.statusCode, 403, crossOrigin.body);
  config.stripeWebhookSecret = "";
  const disabled = await app.inject({
    method: "POST",
    url: "/api/v1/tenants/primary/bundle-offers/offer/checkout",
    payload: {},
  });
  assert.equal(disabled.statusCode, 503, disabled.body);
});

interface Session extends Pick<Stripe.Checkout.Session,
  "id" | "mode" | "payment_intent" | "payment_status" | "status" |
  "metadata" | "client_reference_id" | "livemode" | "customer" | "currency" | "url" |
  "amount_total" | "client_secret" | "created"
> {
  return_url?: string;
  line_items: {
    data: { price?: { id: string; unit_amount: number }; quantity: number }[];
    has_more: boolean;
  };
}
const stripeList = <T,>(data: T[]) => ({
  data,
  has_more: false,
  async *[Symbol.asyncIterator]() {
    yield* data;
  },
});
type FixturePage<T> = { data: T[]; has_more: boolean };
type RecoveryCustomer = Pick<Stripe.Customer, "id" | "created" | "livemode" | "email">;

async function paymentFixture(
  t: test.TestContext,
  { standalone = false, useIntegrationDatabase = false } = {},
) {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/bundle-payments-");
  t.after(() => rm(root, { recursive: true, force: true }));
  const { db, close } = await isolatedDatabase(
    "sqlite::memory:", useIntegrationDatabase ? process.env.TEST_SAAS_DATABASE_URL : "",
  );
  let app: FastifyInstance | undefined;
  t.after(async () => {
    await app?.close();
    await close();
  });
  await migrate(db);
  const tenant = standalone ? (await db<Tenant>("tenants").where({ id: "primary" }).first())! : await createTenant(db, {
    id: "merchant", slug: "merchant", name: "Merchant",
    stripe_account_id: "acct_merchant", exempt: 1,
  });
  const config = loadConfig({
    DATA_DIR: root,
    DEPLOYMENT_MODE: standalone ? "standalone" : "hosted",
    APP_SECRET: "b1".repeat(32),
    OPERATOR_TOKEN: "root".repeat(8),
    STRIPE_SECRET_KEY: "sk_test_bundle_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_bundle_fixture",
    STRIPE_PUBLISHABLE_KEY: "pk_test_bundleFixture",
    ...(standalone ? {} : { HOSTED_APPLICATION_FEE_PERCENT: "5" }),
  });
  await db("products").insert(["one", "two", "three"].map((id) => ({
    id, tenant_id: tenant.id, name: id, slug: id, framework: "generic",
  })));
  const offerId = "offer";
  await db("bundle_offers").insert({
    id: offerId, tenant_id: tenant.id, slug: "pick-two", name: "Pick two", description: "",
    status: "published", stripe_price_id: "price_bundle", unit_amount: 2500, currency: "usd",
    revision: 1, updated_at: Date.now(),
    rules: JSON.stringify({
      mode: "choose", pickCount: 2, productIds: ["one", "two", "three"],
      collectionIds: [], excludedProductIds: [], siteAllowance: 3,
      productAllowances: [{ productId: "two", siteAllowance: 8 }], groups: [],
    }),
  });
  const offer = await getPublishedBundleOffer(db, tenant.id, offerId);
  const input = {
    revision: offer.revision, requestId: randomUUID(), productIds: ["one", "two"],
    email: "bundle-buyer@example.test", uiMode: "hosted" as "hosted" | "elements",
  };
  const sessions = new Map<string, Session>();
  const creates: { params: Stripe.Checkout.SessionCreateParams; key: string | undefined }[] = [];
  const customerKeys: (string | undefined)[] = [];
  const charge = {
    id: "ch_bundle", payment_intent: "pi_bundle", currency: "usd", paid: true, disputed: false,
    amount_captured: 2500, amount_refunded: 0, created: Math.floor(Date.now() / 1000),
  };
  const control: {
    afterCreate?: (session: Session) => Promise<void>;
    afterCustomerCreate?: () => Promise<void>;
    dispute: "needs_response" | "won";
    intentStatus: Stripe.PaymentIntent.Status;
    priceAmount: number;
    sessionPage?: (params: Stripe.Checkout.SessionListParams) =>
      FixturePage<Session> | Promise<FixturePage<Session>>;
    customerPage?: (params: Stripe.CustomerListParams, options: Stripe.RequestOptions) =>
      FixturePage<RecoveryCustomer> | Promise<FixturePage<RecoveryCustomer>>;
    chargePage?: (params: Stripe.ChargeListParams) => FixturePage<typeof charge>;
    disputePage?: (params: Stripe.DisputeListParams) => FixturePage<{ id: string; status: string }>;
    billingCustomer?: { id: string; email: string | null } | { id: string; deleted: true };
    retrieves: number;
  } = { dispute: "needs_response", intentStatus: "processing", priceAmount: 2500, retrieves: 0 };
  const provider = {
    prices: {
      retrieve: async (id: string) => ({
        id, active: true, unit_amount: control.priceAmount, currency: "usd", type: "one_time",
      }),
    },
    customers: {
      create: async (_params: Stripe.CustomerCreateParams, opts: Stripe.RequestOptions) => {
        customerKeys.push(opts.idempotencyKey);
        await control.afterCustomerCreate?.();
        return { id: "cus_bundle" };
      },
      retrieve: async () => control.billingCustomer ?? { id: "cus_bundle", email: input.email },
      list: async (params: Stripe.CustomerListParams, options: Stripe.RequestOptions) =>
        control.customerPage ? await control.customerPage(params, options) : stripeList([]),
    },
    charges: {
      retrieve: async () => charge,
      list: async (params: Stripe.ChargeListParams) => control.chargePage?.(params) ?? stripeList([charge]),
    },
    disputes: {
      list: async (params: Stripe.DisputeListParams) =>
        control.disputePage?.(params) ?? stripeList([{ id: "dp_bundle", status: control.dispute }]),
    },
    paymentIntents: {
      retrieve: async (id: string) => ({
        id, customer: "cus_bundle", livemode: false, status: control.intentStatus,
        last_payment_error: control.intentStatus === "requires_payment_method" ? { code: "payment_failed" } : null,
      }),
    },
    subscriptions: { list: () => stripeList([]) },
    checkout: {
      sessions: {
        create: async (params: Stripe.Checkout.SessionCreateParams, opts: Stripe.RequestOptions) => {
          creates.push({ params, key: opts.idempotencyKey });
          assert.equal(opts.stripeAccount ?? null, tenant.stripe_account_id);
          const prior = [...sessions.values()].find((session) => session.client_reference_id === params.client_reference_id);
          if (prior) return prior;
          const id = sessions.size ? `cs_bundle_${sessions.size + 1}` : "cs_bundle";
          const session: Session = {
            id, mode: "payment", status: "open", payment_status: "unpaid", payment_intent: null,
            customer: String(params.customer), currency: "usd", livemode: false,
            metadata: {
              ...Object.fromEntries(
                Object.entries(params.metadata ?? {}).map(([k, v]) => [k, String(v)]),
              ),
              bundle_order_id: String(params.metadata?.bundle_order_id),
            },
            client_reference_id: params.client_reference_id!,
            url: "https://checkout.stripe.test/bundle", amount_total: 2500,
            client_secret: "cs_bundle_secret",
            created: Math.floor(Date.now() / 1000),
            ...(params.return_url ? { return_url: params.return_url } : {}),
            line_items: {
              data: [{ price: { id: params.line_items![0]!.price!, unit_amount: 2500 }, quantity: 1 }],
              has_more: false,
            },
          };
          sessions.set(id, session);
          await control.afterCreate?.(session);
          return session;
        },
        retrieve: async (id: string) => {
          control.retrieves++;
          return sessions.get(id)!;
        },
        list: async (params: Stripe.Checkout.SessionListParams) => {
          if (control.sessionPage) return control.sessionPage(params);
          const matches = [...sessions.values()].filter((session) =>
            params.payment_intent ? params.payment_intent === session.payment_intent : params.customer === session.customer,
          );
          return stripeList(matches);
        },
      },
    },
  } as unknown as Stripe;
  const source = new StripeBilling(db, config, tenant);
  source.stripe = provider;
  const licensing = new Licenses(db, config.secret, [], tenant);
  const billing = new Billing(db, licensing, source);
  const buyerApp = app = await buildApp(config, db, { send: async () => {} }, {
    store: new InMemoryArtifactStore(),
    stripeFactory: () => source,
  });
  const order = async () => (await db<BundleOrder>("bundle_orders").where({ tenant_id: tenant.id }).first())!;
  const checkout = async (overrides: Record<string, unknown> = {}) => buyerApp.inject({
    method: "POST", url: `/api/v1/tenants/${tenant.slug}/bundle-offers/${offerId}/checkout`, payload: { ...input, ...overrides },
  });
  const settle = (session: Session) => {
    session.status = "complete";
    session.payment_status = "paid";
    session.payment_intent = "pi_bundle";
  };
  return { db, tenant, config, source, licensing, billing, order, checkout, control, input, offerId, settle, sessions, creates, customerKeys, charge };
}

test("scheduled bundle checks stay on the original merchant and skip redacted orders", async (t) => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).statusCode, 200);
  const order = await f.order();
  const saved = () => f.db("bundle_orders").where({ tenant_id: f.tenant.id, id: order.id });
  await saved().update({ stripe_live_mode: 1 });
  assert.deepEqual(await f.source.subscriptionIds(), []);
  await saved().update({ stripe_live_mode: 0, stripe_account_id: "acct_other" });
  assert.deepEqual(await f.source.subscriptionIds(), []);
  await saved().update({ stripe_account_id: order.stripe_account_id });
  assert.deepEqual(await f.source.subscriptionIds(), ["one_time:cs_bundle"]);
  await saved().update({ status: "fulfilled", stripe_customer_id: null });
  assert.deepEqual(await f.source.subscriptionIds(), []);
});

test("one bundle checkout grants each selected product once and isolates refund and dispute effects", async (t) => {
  const f = await paymentFixture(t, { useIntegrationDatabase: true });
  const response = await f.checkout();
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().url, "https://checkout.stripe.test/bundle");
  const order = await f.order();
  assert.deepEqual(f.creates[0]?.params.line_items, [{ price: "price_bundle", quantity: 1 }]);
  assert.deepEqual(f.creates[0]?.params.metadata, { bundle_order_id: order.id });
  assert.equal(f.creates[0]?.params.payment_intent_data?.application_fee_amount, 125);
  assert.equal(f.creates[0]?.params.allow_promotion_codes, false);
  assert.equal(f.creates[0]?.key, `double-entitle-bundle-${f.tenant.id}-${order.id}`);
  assert.equal(order.status, "pending");
  assert.equal(order.stripe_session_id, "cs_bundle");
  assert.doesNotMatch(order.attempt_params!, /cs_bundle_secret|bundle-buyer/);
  assert.deepEqual(await f.source.subscriptionIds(), ["one_time:cs_bundle"]);

  const independent = await f.licensing.issueComplimentary({
    email: f.input.email, productId: "one", siteAllowance: 1,
    expiresAt: Date.now() + 60000, requestId: randomUUID(), confirm: true,
  }, { type: "seller", id: "seller" });
  const session = f.sessions.get("cs_bundle")!;
  session.status = "complete";
  session.payment_intent = "pi_bundle";
  await f.billing.reconcile("one_time:cs_bundle");
  assert.equal((await f.order()).status, "pending");
  assert.equal((await f.db<License>("licenses")).length, 1);

  // Changing the offer after payment starts cannot alter the purchased selection.
  await f.db("bundle_offers").where({ id: f.offerId }).update({ status: "archived" });
  f.settle(session);
  session.customer = { id: "cus_bundle" } as Stripe.Customer;
  const event: BillingEvent = {
    id: randomUUID(), type: "checkout.session.async_payment_succeeded",
    data: { object: { id: session.id, customer: session.customer } },
  };
  await f.billing.receive(event);
  await f.billing.receive(event);
  for (let turn = 0; turn < 12; turn++) {
    await f.billing.run((e) => f.source.resolveSubscription(e), { maxRequests: 1, budgetMs: 1000 });
    const job = await f.db("work").where({ id: event.id }).first();
    if (job.state === "sent") break;
    assert.equal(job.attempts, 0, job.last_error);
    await f.db("work").where({ id: event.id }).update({ available_at: 0 });
  }
  assert.equal((await f.db("work").where({ id: event.id }).first()).state, "sent");
  await Promise.all([f.billing.reconcile("one_time:cs_bundle"), f.billing.reconcile("one_time:cs_bundle")]);
  assert.equal((await f.order()).status, "fulfilled");
  const paid = await f.db<License>("licenses").where({ provenance: "paid" }).orderBy("product_id");
  assert.deepEqual(paid.map((license) => [license.product_id, license.site_allowance]), [["one", 3], ["two", 8]]);
  assert.ok(paid.every((license) => license.plan_id === null && license.one_time_payment_id === null && license.paid_through === LIFETIME_PAID_THROUGH));
  assert.equal((await f.db("emails").where({ kind: "license_key" })).length, 3);
  assert.equal((await f.db("business_events").where({ type: "license.created" })).length, 3);
  assert.equal((await f.db("invoice_metrics")).length, 1);

  f.charge.disputed = true;
  await f.billing.reconcile("one_time:cs_bundle");
  assert.deepEqual((await f.db("licenses").where({ provenance: "paid" })).map((license) => license.suspended), [1, 1]);
  f.control.dispute = "won";
  f.charge.amount_refunded = 10;
  await f.billing.enqueueReconcile(["one_time:cs_bundle"]);
  await f.billing.run((event) => f.source.resolveSubscription(event), { maxRequests: 8, budgetMs: 1000 });
  assert.ok((await f.db<License>("licenses").where({ provenance: "paid" })).every((license) => f.licensing.entitled(license)));
  f.charge.amount_refunded = f.charge.amount_captured;
  await f.billing.reconcile("one_time:cs_bundle");
  await f.billing.reconcile("one_time:cs_bundle");
  assert.equal((await f.order()).status, "refunded");
  assert.deepEqual((await f.db("licenses").where({ provenance: "paid" })).map((license) => license.refund_revoked), [1, 1]);
  assert.equal((await f.db("licenses").where({ id: independent.id }).first()).refund_revoked, 0);
  assert.equal(Number((await f.db("invoice_metrics").where({ invoice_id: "pi_bundle" }).first()).refunded_minor), 2500);
  assert.equal((await f.db("business_events").where({ type: "license.revoked" })).length, 2);
});

test("a lost provider response recovers the same Stripe session and preserves buyer ownership", async (t) => {
  const f = await paymentFixture(t);
  let guestCustomerId = "";
  f.control.afterCreate = async () => { throw Error("lost checkout response"); };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, {
    issueGuestClaim: (id) => { guestCustomerId = id; },
  }), /lost checkout response/);
  const pending = await f.order();
  assert.ok(pending.attempt_started_at);
  assert.equal(pending.stripe_session_id, null);
  assert.deepEqual(await f.source.subscriptionIds(), ["one_time:cs_bundle"]);
  await f.db("bundle_offers").where({ id: f.offerId }).update({ status: "archived" });
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input), { code: "login_required" });
  await assert.rejects(f.source.bundleCheckout(f.offerId, {
    ...f.input, productIds: ["one", "three"],
  }, undefined, { guestCustomerId }), { code: "idempotency_conflict" });
  assert.deepEqual(await f.source.bundleCheckout(f.offerId, {
    ...f.input, productIds: ["two", "one"],
  }, undefined, { guestCustomerId }), { url: "https://checkout.stripe.test/bundle" });
  assert.equal((await f.order()).stripe_session_id, "cs_bundle");
  assert.equal(f.creates.length, 1);
  f.sessions.get("cs_bundle")!.status = "expired";
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, { guestCustomerId }), { code: "bundle_checkout_expired" });
  assert.equal((await f.order()).status, "expired");
  delete f.control.afterCreate;
  await f.db("bundle_offers").where({ id: f.offerId }).update({ status: "published" });
  await f.source.bundleCheckout(f.offerId, { ...f.input, requestId: randomUUID() }, undefined, { guestCustomerId });
  assert.equal(f.creates.length, 2);
  assert.notEqual(f.creates[0]?.key, f.creates[1]?.key);
  assert.equal(f.sessions.size, 2);
});

test("a webhook can bind a session before the response and skips issuance after a full refund", async (t) => {
  const f = await paymentFixture(t);
  f.control.afterCreate = async (session) => {
    assert.equal((await f.order()).stripe_session_id, null);
    f.settle(session);
    f.charge.amount_refunded = 2500;
    await f.db("tenants").where({ id: f.tenant.id }).update({ suspended: 1 });
    await f.billing.reconcile("one_time:cs_bundle");
  };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input), { code: "bundle_checkout_complete" });
  assert.equal((await f.order()).status, "refunded");
  assert.equal((await f.order()).stripe_session_id, "cs_bundle");
  assert.deepEqual(await f.db("licenses"), []);
  assert.deepEqual(await f.db("emails"), []);
  assert.equal((await f.db("invoice_metrics").where({ invoice_id: "pi_bundle" }).first()).refunded_minor, 2500);
});

test("a missing or mismatched Stripe order remains recoverable and cannot grant licenses", async (t) => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).statusCode, 200);
  const session = f.sessions.get("cs_bundle")!;
  f.settle(session);
  const metadata = session.metadata;
  session.metadata = { bundle_order_id: randomUUID() };
  await assert.rejects(f.billing.reconcile("one_time:cs_bundle"), { code: "bundle_payment_mismatch" });
  session.metadata = metadata;
  session.line_items.data[0]!.quantity = 2;
  await assert.rejects(f.billing.reconcile("one_time:cs_bundle"), { code: "bundle_payment_mismatch" });
  session.line_items.data[0]!.quantity = 1;
  const line = session.line_items.data[0]!;
  session.line_items.data[0] = { quantity: 1 };
  await assert.rejects(f.billing.reconcile("one_time:cs_bundle"), { code: "bundle_payment_mismatch" });
  session.line_items.data[0] = line;
  session.line_items.has_more = true;
  await assert.rejects(f.billing.reconcile("one_time:cs_bundle"), { code: "bundle_payment_mismatch" });
  session.line_items.has_more = false;
  session.metadata = {};
  session.id = "cs_foreign";
  f.sessions.set("cs_foreign", session);
  await assert.rejects(f.billing.reconcile("one_time:cs_foreign"), { code: "bundle_order_missing" });
  assert.deepEqual(await f.db("licenses"), []);
  assert.equal((await f.order()).status, "pending");
});

test("an Elements bundle checkout waits for a delayed payment and closes a failed one", async (t) => {
  const f = await paymentFixture(t, { useIntegrationDatabase: true });
  const checkout = await f.source.bundleCheckout(f.offerId, { ...f.input, uiMode: "elements" });
  assert.ok("uiMode" in checkout);
  assert.equal(checkout.uiMode, "elements");
  const session = f.sessions.get("cs_bundle")!;
  session.status = "complete";
  session.payment_intent = "pi_bundle";
  await f.billing.reconcile("one_time:cs_bundle");
  assert.equal((await f.order()).status, "pending");
  const guest = { guestCustomerId: (await f.order()).customer_id };
  const retry = () => f.source.bundleCheckout(f.offerId, { ...f.input, uiMode: "elements" }, undefined, guest);
  await assert.rejects(retry(), { code: "bundle_checkout_pending" });
  session.payment_status = "paid";
  await assert.rejects(retry(), { code: "bundle_checkout_complete" });
  session.payment_status = "unpaid";
  // A status response captured before the worker recorded the PaymentIntent
  // must not erase the newer binding.
  session.status = "open";
  session.payment_intent = null;
  await assert.rejects(retry(), { code: "bundle_checkout_pending" });
  session.status = "complete";
  session.payment_intent = "pi_bundle";
  f.control.intentStatus = "requires_payment_method";
  await f.billing.reconcile("one_time:cs_bundle");
  assert.equal((await f.order()).status, "failed");
  await assert.rejects(retry(), { code: "bundle_checkout_expired" });
  assert.deepEqual(await f.db("licenses"), []);
});

test("provider retries keep the frozen payload and refuse to create a session after the safe replay window", async (t) => {
  const f = await paymentFixture(t);
  let guestCustomerId = "";
  f.control.afterCreate = async () => { throw Error("provider unavailable"); };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, {
    issueGuestClaim: (id) => { guestCustomerId = id; },
  }), /provider unavailable/);
  f.sessions.clear();
  f.config.hostedApplicationFeePercent = 10;
  const guest = { guestCustomerId };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, guest), /provider unavailable/);
  assert.deepEqual(f.creates[0], f.creates[1]);
  f.sessions.clear();
  await f.db("bundle_orders").where({ id: (await f.order()).id }).update({ attempt_started_at: Date.now() - 24 * 3600000 });
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, guest), { code: "bundle_checkout_pending" });
  assert.equal(f.creates.length, 2);
});

test("an issuance error rolls back the entire order and a later reconciliation can fulfill it", async (t) => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).statusCode, 200);
  f.settle(f.sessions.get("cs_bundle")!);
  let mails = 0;
  const email = f.licensing.keyEmail.bind(f.licensing);
  const stub = t.mock.method(f.licensing, "keyEmail", (...args: Parameters<Licenses["keyEmail"]>) => {
    if (++mails === 2) throw Error("temporary outbox failure");
    return email(...args);
  });
  await assert.rejects(f.billing.reconcile("one_time:cs_bundle"), /temporary outbox failure/);
  assert.equal((await f.order()).status, "pending");
  assert.equal((await f.db("bundle_order_items").whereNotNull("license_id")).length, 0);
  for (const table of ["licenses", "emails", "business_events", "invoice_metrics"])
    assert.deepEqual(await f.db(table), []);
  stub.mock.restore();
  await f.billing.reconcile("one_time:cs_bundle");
  assert.equal((await f.order()).status, "fulfilled");
  assert.equal((await f.db("bundle_order_items").whereNotNull("license_id")).length, 2);
});

test("customer creation is staged before Stripe can receive buyer data and resumes with the same key", async (t) => {
  const f = await paymentFixture(t);
  let guestCustomerId = "";
  f.control.afterCustomerCreate = async () => {
    const order = await f.order();
    assert.equal(order.status, "pending");
    assert.ok(order.attempt_started_at);
    assert.equal(order.stripe_customer_id, null);
    assert.equal(order.stripe_session_id, null);
    throw Error("lost customer response");
  };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, {
    issueGuestClaim: (id) => { guestCustomerId = id; },
  }), /lost customer response/);
  delete f.control.afterCustomerCreate;
  await f.source.bundleCheckout(f.offerId, f.input, undefined, { guestCustomerId });
  assert.equal(f.customerKeys.length, 2);
  assert.ok(f.customerKeys[0]);
  assert.equal(f.customerKeys[0], f.customerKeys[1]);
  assert.equal(f.creates.length, 1);
  assert.equal((await f.order()).stripe_customer_id, "cus_bundle");
});

test("a lost order claim cannot write a Stripe customer mapping", async (t) => {
  const f = await paymentFixture(t);
  f.control.afterCustomerCreate = async () => {
    await f.db("bundle_orders").where({ id: (await f.order()).id })
      .update({ status: "failed", lease_owner: null, lease_until: 0 });
  };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input), { code: "bundle_checkout_expired" });
  const buyer = await f.db("customers").where({ id: (await f.order()).customer_id }).first();
  assert.equal(buyer.stripe_id, null);
  assert.equal(f.creates.length, 0);
});

test("changed prices and mismatched provider responses never open a new payment", async (t) => {
  const f = await paymentFixture(t);
  f.control.priceAmount = 2000;
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input), { code: "bundle_price_changed" });
  assert.deepEqual(await f.db("bundle_orders"), []);
  assert.deepEqual(await f.db("customers"), []);
  f.control.priceAmount = 2500;
  let guestCustomerId = "";
  f.control.afterCreate = async (session) => {
    session.mode = "subscription";
  };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, {
    issueGuestClaim: (id) => { guestCustomerId = id; },
  }), { code: "bundle_payment_mismatch" });
  const session = f.sessions.get("cs_bundle")!;
  session.mode = "payment";
  session.id = "cs_unexpected";
  f.control.sessionPage = () => stripeList([{ ...session, id: "cs_bundle" }]);
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, { guestCustomerId }), { code: "bundle_payment_mismatch" });
  assert.equal((await f.order()).stripe_session_id, null);
  assert.equal(f.creates.length, 1);
});

test("session recovery bounds Stripe pagination and preserves the unresolved order", async (t) => {
  const f = await paymentFixture(t);
  let guestCustomerId = "";
  f.control.afterCreate = async () => { throw Error("lost checkout response"); };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, {
    issueGuestClaim: (id) => { guestCustomerId = id; },
  }), /lost checkout response/);
  const cursors: (string | undefined)[] = [];
  const session = f.sessions.get("cs_bundle")!;
  f.control.sessionPage = (params) => {
    cursors.push(params.starting_after);
    return { data: [{ ...session, id: `cs_other_${cursors.length}`, metadata: {}, client_reference_id: null }], has_more: true };
  };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, { guestCustomerId }), { code: "bundle_checkout_pending" });
  assert.deepEqual(cursors, [undefined, "cs_other_1", "cs_other_2"]);
  assert.deepEqual(await f.source.subscriptionIds(), []);
  f.control.sessionPage = () => ({ data: [], has_more: true });
  await assert.rejects(f.source.subscriptionIds(), { code: "billing_pagination" });
  assert.equal((await f.order()).status, "pending");
  assert.equal(f.creates.length, 1);
});

test("a paid bundle waits for workspace capacity and grants everything when the worker resumes", async (t) => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).statusCode, 200);
  const session = f.sessions.get("cs_bundle")!;
  f.settle(session);
  const capacity = (suspended: number) => f.db("tenants").where({ id: f.tenant.id }).update({ suspended });
  await capacity(1);
  await assert.rejects(f.billing.reconcile("one_time:cs_bundle"), { code: "tenant_suspended" });
  await f.billing.enqueueReconcile(["one_time:cs_bundle"]);
  await f.billing.run((event) => f.source.resolveSubscription(event), { maxRequests: 8, budgetMs: 1000 });
  assert.equal((await f.db("work").first()).state, "pending");
  assert.deepEqual(await f.db("licenses"), []);
  assert.equal((await f.order()).status, "pending");
  await capacity(0);
  await f.db("work").update({ available_at: 0 });
  await f.billing.run((event) => f.source.resolveSubscription(event), { maxRequests: 8, budgetMs: 1000 });
  assert.equal((await f.db("work").first()).state, "sent");
  assert.equal((await f.order()).status, "fulfilled");
  assert.equal((await f.db("licenses")).length, 2);
});

test("standalone checkout has no platform fee and a canonical expiration closes the pending order", async (t) => {
  const f = await paymentFixture(t, { standalone: true });
  assert.equal((await f.checkout()).statusCode, 200);
  assert.equal(f.creates[0]?.params.payment_intent_data?.application_fee_amount, undefined);
  assert.equal((await f.order()).stripe_account_id, null);
  f.sessions.get("cs_bundle")!.status = "expired";
  await f.billing.reconcile("one_time:cs_bundle");
  assert.equal((await f.order()).status, "expired");
  assert.deepEqual(await f.db("licenses"), []);
});

test("an old attempt closes only after a complete Stripe scan finds no session", async (t) => {
  const f = await paymentFixture(t);
  let guestCustomerId = "";
  f.control.afterCreate = async () => { throw Error("lost checkout response"); };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, {
    issueGuestClaim: (id) => { guestCustomerId = id; },
  }), /lost checkout response/);
  const order = await f.order();
  f.sessions.clear();
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "pending");
  const old = Date.now() - 24 * 3600000;
  await f.db("bundle_orders").where({ id: order.id }).update({ attempt_started_at: old });
  f.control.sessionPage = (params) => {
    assert.deepEqual(params.created, { gte: Math.floor(old / 1000) - 300 });
    return stripeList([]);
  };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "failed");
  assert.equal((await f.order()).attempt_params, null);
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, { guestCustomerId }),
    { code: "bundle_checkout_expired" });
  assert.equal(f.creates.length, 1);
});

test("an old attempt survives incomplete, malformed, active, and concurrent recovery scans", async (t) => {
  const f = await paymentFixture(t);
  let guestCustomerId = "";
  f.control.afterCreate = async () => { throw Error("lost checkout response"); };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, {
    issueGuestClaim: (id) => { guestCustomerId = id; },
  }), /lost checkout response/);
  const session = f.sessions.get("cs_bundle")!;
  const order = await f.order();
  const old = Date.now() - 24 * 3600000;
  await f.db("bundle_orders").where({ id: order.id }).update({
    attempt_started_at: old,
    lease_owner: "in-progress",
    lease_until: Date.now() + 60000,
  });
  f.control.sessionPage = () => { assert.fail("a live lease was scanned"); };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "pending");
  await f.db("bundle_orders").where({ id: order.id }).update({ lease_owner: null, lease_until: 0 });

  f.control.sessionPage = () => ({ data: [], has_more: undefined! });
  await assert.rejects(f.source.subscriptionIds(), { code: "billing_pagination" });
  f.control.sessionPage = () => ({
    data: [{ ...session, livemode: true, metadata: {}, client_reference_id: null }],
    has_more: false,
  });
  await assert.rejects(f.source.subscriptionIds(), { code: "billing_pagination" });
  f.control.sessionPage = () => ({
    data: [{ ...session, metadata: {}, client_reference_id: null }],
    has_more: true,
  });
  await assert.rejects(f.source.subscriptionIds(), { code: "billing_pagination" });
  assert.equal((await f.order()).status, "pending");

  f.control.sessionPage = async () => {
    f.control.sessionPage = () => stripeList([]);
    await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, { guestCustomerId }),
      { code: "bundle_checkout_pending" });
    return stripeList([]);
  };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  const raced = await f.order();
  assert.equal(raced.status, "pending");
  assert.equal(raced.lease_owner, null);
  assert.equal(raced.lease_until, 0);
  assert.equal(f.creates.length, 1);
});

test("order metadata still permits recovery when an old session lacks a client reference", async (t) => {
  const f = await paymentFixture(t);
  f.control.afterCreate = async () => { throw Error("lost checkout response"); };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input), /lost checkout response/);
  await f.db("bundle_orders").where({ id: (await f.order()).id }).update({ attempt_started_at: Date.now() - 24 * 3600000 });
  const session = f.sessions.get("cs_bundle")!;
  f.control.sessionPage = () => stripeList([{ ...session, client_reference_id: null }]);
  assert.deepEqual(await f.source.subscriptionIds(), [`one_time:${session.id}`]);
  assert.equal((await f.order()).status, "pending");
});

test("abandoned customer provisioning closes only with an empty exact-email Stripe result", async (t) => {
  const f = await paymentFixture(t);
  f.control.afterCustomerCreate = async () => { throw Error("lost customer response"); };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input), /lost customer response/);
  const order = await f.order();
  f.control.customerPage = () => { assert.fail("a young upstream attempt was scanned"); };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  const old = Date.now() - 24 * 3600000;
  await f.db("bundle_orders").where({ id: order.id }).update({ attempt_started_at: old });
  await f.db("bundle_orders").where({ id: order.id }).update({ attempt_params: null });
  f.control.customerPage = () => { assert.fail("an order without a frozen attempt was scanned"); };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "pending");
  await f.db("bundle_orders").where({ id: order.id }).update({ attempt_params: order.attempt_params });

  f.control.customerPage = (params, options) => {
    assert.equal(options.stripeAccount, f.tenant.stripe_account_id);
    assert.deepEqual(params, { email: f.input.email, created: { gte: Math.floor(old / 1000) - 300 }, limit: 1 });
    return stripeList([{
      id: "cus_ambiguous", email: f.input.email, created: Math.floor(Date.now() / 1000), livemode: false,
    }]);
  };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "pending");
  assert.equal((await f.db("customers").where({ id: order.customer_id }).first()).stripe_id, null);

  f.control.customerPage = () => ({ data: [], has_more: true });
  await assert.rejects(f.source.subscriptionIds(), { code: "billing_pagination" });
  assert.equal((await f.order()).status, "pending");
  f.control.customerPage = () => stripeList([{
    id: "cus_other_email", email: "other@example.test", created: Math.floor(Date.now() / 1000), livemode: false,
  }]);
  await assert.rejects(f.source.subscriptionIds(), { code: "billing_pagination" });
  assert.equal((await f.order()).status, "pending");

  f.control.customerPage = async () => {
    await f.db("customers").where({ id: order.customer_id }).update({ email: "changed@example.test" });
    return stripeList([]);
  };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "pending");
  const guest = { guestCustomerId: order.customer_id };
  await assert.rejects(f.source.bundleCheckout(f.offerId, { ...f.input, email: "changed@example.test" }, undefined, guest),
    { code: "bundle_checkout_pending" });
  await f.db("customers").where({ id: order.customer_id }).update({ stripe_id: "cus_existing" });
  f.control.customerPage = () => { assert.fail("a customer with a known binding was scanned"); };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "pending");
  await f.db("customers").where({ id: order.customer_id }).update({ stripe_id: null });

  f.control.customerPage = (params) => {
    assert.equal(params.email, f.input.email);
    return stripeList([]);
  };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "pending");
  await f.db("customers").where({ id: order.customer_id }).update({ email: f.input.email });
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "failed");
  assert.equal((await f.order()).stripe_customer_id, null);
  assert.equal(f.customerKeys.length, 1);
  assert.equal(f.creates.length, 0);
});

test("a changed standalone Stripe credential cannot resolve an unbound attempt", async (t) => {
  const f = await paymentFixture(t, { standalone: true });
  f.control.afterCreate = async () => { throw Error("lost checkout response"); };
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input), /lost checkout response/);
  const order = await f.order();
  await f.db("bundle_orders").where({ id: order.id }).update({
    attempt_started_at: Date.now() - 24 * 3600000,
  });
  const credential = f.config.stripeSecret;
  f.config.stripeSecret = "sk_test_alternateMerchant";
  f.control.sessionPage = () => { assert.fail("an unverified merchant was scanned"); };
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "pending");
  await assert.rejects(f.source.bundleCheckout(f.offerId, f.input, undefined, {
    guestCustomerId: order.customer_id,
  }), { code: "bundle_payment_mismatch" });
  f.config.stripeSecret = credential;
  f.control.sessionPage = () => stripeList([]);
  assert.deepEqual(await f.source.subscriptionIds(), []);
  assert.equal((await f.order()).status, "failed");
});

test("bounded workers restart checkout snapshots after old or incompatible checkpoints", async (t) => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).statusCode, 200);
  f.settle(f.sessions.get("cs_bundle")!);
  await f.billing.enqueueReconcile(["one_time:cs_bundle"]);
  const run = (maxRequests: number) => f.billing.run(
    (event) => f.source.resolveSubscription(event), { maxRequests },
  );
  await run(1);
  const slot = "merchant.one-time";
  for (const changed of [
    { version: 3 },
    { target: "one_time:cs_different" },
    { revision: -1 },
    { identity: "previous provider account" },
  ]) {
    const checkpoint = await f.db("worker_continuations").where({ slot }).first();
    const state = unseal<Record<string, unknown>>(checkpoint.payload, f.config.secret);
    assert.equal(state.version, 4);
    assert.equal(state.phase, "customer");
    await f.db("worker_continuations").where({ slot }).update({
      payload: seal({ ...state, ...changed }, f.config.secret),
    });
    await f.db("work").update({ available_at: 0 });
    const reads = f.control.retrieves;
    await run(1);
    assert.equal(f.control.retrieves, reads + 1);
    assert.equal((await f.order()).status, "pending");
  }
  await f.db("work").update({ available_at: 0 });
  await run(8);
  assert.equal((await f.order()).status, "fulfilled");
  assert.equal((await f.db("licenses")).length, 2);
});

test("missing provider customer or currency data cannot create a false settlement", async (t) => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).statusCode, 200);
  const session = f.sessions.get("cs_bundle")!;
  session.status = "complete";
  session.payment_intent = "pi_bundle";
  f.control.billingCustomer = { id: "cus_bundle", deleted: true };
  const target = "one_time:cs_bundle";
  assert.equal((await f.source.snapshot(target)).email, "");
  f.control.billingCustomer = { id: "cus_bundle", email: null };
  await f.billing.reconcile(target);
  assert.equal((await f.order()).status, "pending");
  f.settle(session);
  session.currency = null;
  await assert.rejects(f.billing.reconcile(target), { code: "bundle_payment_mismatch" });
  assert.deepEqual(await f.db("licenses"), []);
});

test("a paid bundle with incomplete capture retries without changing the order or issuing keys", async (t) => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).statusCode, 200);
  f.settle(f.sessions.get("cs_bundle")!);
  const target = "one_time:cs_bundle";
  const amount = f.charge.amount_captured;
  for (const captured of [0, amount - 1]) {
    f.charge.amount_captured = captured;
    await assert.rejects(f.billing.reconcile(target), { code: "billing_payment_incomplete", status: 502 });
    assert.equal((await f.order()).status, "pending");
    assert.deepEqual(await f.db("licenses"), []);
    assert.deepEqual(await f.db("invoice_metrics"), []);
  }
  f.charge.amount_captured = amount;
  f.charge.currency = "cad";
  await assert.rejects(f.billing.reconcile(target), { code: "billing_mismatch" });
  assert.equal((await f.order()).status, "pending");
  f.charge.currency = "usd";
  await f.billing.reconcile(target);
  assert.equal((await f.order()).status, "fulfilled");
  assert.equal((await f.db("licenses")).length, 2);
});

test("repeated charge pages cannot turn a partial capture into a paid bundle, even after a restart", async (t) => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).statusCode, 200);
  f.settle(f.sessions.get("cs_bundle")!);
  const target = "one_time:cs_bundle";
  const half = { ...f.charge, amount_captured: 1250 };
  f.control.chargePage = ({ starting_after }) => ({ data: [half], has_more: !starting_after });
  await assert.rejects(f.billing.reconcile(target), { code: "billing_pagination" });
  await f.billing.enqueueReconcile([target]);
  const run = (maxRequests: number) => f.billing.run(async () => null, { maxRequests });
  await run(3);
  assert.equal((await f.db("work").first()).attempts, 0);
  await f.db("work").update({ available_at: 0 });
  await run(1);
  assert.equal((await f.db("work").first()).last_error, "processing_failed");
  assert.equal((await f.order()).status, "pending");
  assert.deepEqual(await f.db("licenses"), []);
  delete f.control.chargePage;
  await f.db("work").update({ available_at: 0 });
  await run(8);
  assert.equal((await f.order()).status, "fulfilled");
});

test("the worker follows all charge and dispute pages before settling a bundle", async (t) => {
  const f = await paymentFixture(t);
  assert.equal((await f.checkout()).statusCode, 200);
  f.settle(f.sessions.get("cs_bundle")!);
  const target = "one_time:cs_bundle";
  const first = { ...f.charge, id: "ch_newer", amount_captured: 1200 };
  const disputed = { ...f.charge, id: "ch_older", amount_captured: 1300,
    created: first.created - 10, disputed: true };
  const chargeCursors: (string | undefined)[] = [];
  const disputeCursors: (string | undefined)[] = [];
  f.control.chargePage = ({ starting_after }) => {
    chargeCursors.push(starting_after);
    if (starting_after === first.id) return { data: [disputed], has_more: true };
    if (starting_after === disputed.id) return stripeList([]);
    return { data: [first], has_more: true };
  };
  f.control.disputePage = ({ starting_after }) => {
    disputeCursors.push(starting_after);
    return starting_after ? stripeList([]) : {
      data: [{ id: "dp_won", status: "won" }], has_more: true,
    };
  };
  const complete = await f.source.snapshot(target);
  assert.deepEqual(chargeCursors, [undefined, first.id, disputed.id]);
  assert.deepEqual(disputeCursors, [undefined, "dp_won"]);
  assert.equal(complete.suspended, false);
  assert.equal(complete.grants[0]?.paidAt, disputed.created * 1000);
  assert.equal(complete.invoices?.[0]?.paidMinor, 2500);
  await f.billing.enqueueReconcile([target]);
  const run = () => f.billing.run(
    (event) => f.source.resolveSubscription(event), { maxRequests: 8, budgetMs: 1000 },
  );
  await run();
  assert.equal((await f.order()).status, "fulfilled");

  f.control.disputePage = () => stripeList([]);
  await f.billing.enqueueReconcile([target]);
  await run();
  assert.deepEqual((await f.db("licenses")).map((license) => license.suspended), [1, 1]);
});

test("bundle checkout attributes active affiliate codes, reconciles commissions across disputes, and rejects mismatched codes before persisting orders", async (t) => {
  const f = await paymentFixture(t);
  await f.db("products").insert({
    tenant_id: f.tenant.id,
    id: "p_unrelated",
    slug: "unrelated",
    name: "Unrelated Product",
  });
  const affiliates = new Affiliates(f.db, f.tenant.id);
  const partner = await affiliates.createAffiliate({
    name: "Bundle Partner",
    email: "bundle-partner@example.test",
    commissionType: "percent",
    commissionValue: 2000,
    holdDays: 0,
  });
  await affiliates.createCode({
    affiliateId: partner.id,
    code: "BUNDLE20",
  });
  await affiliates.createCode({
    affiliateId: partner.id,
    code: "OTHERONLY",
    productId: "p_unrelated",
  });

  // Product-scoped code for a product outside the bundle fails before creating any order row.
  const mismatch = await f.checkout({ affiliateCode: "OTHERONLY" });
  assert.equal(mismatch.statusCode, 409);
  assert.equal(mismatch.json().error.code, "affiliate_code_product_mismatch");
  assert.equal((await f.db("bundle_orders")).length, 0);

  // Retrying with the same requestId and a valid workspace-wide code succeeds and attaches metadata.
  const ok = await f.checkout({ affiliateCode: "bundle20" });
  assert.equal(ok.statusCode, 200);
  const session = f.sessions.get("cs_bundle")!;
  assert.equal(session.metadata?.affiliate_code, "BUNDLE20");

  // Fulfilling the bundle accrues one commission with license_id: null and order_reference: paymentIntentId.
  f.settle(session);
  const target = "one_time:cs_bundle";
  await f.billing.reconcile(target);
  assert.equal((await f.order()).status, "fulfilled");
  let commissions = await f.db("affiliate_commissions").where({ tenant_id: f.tenant.id });
  assert.equal(commissions.length, 1);
  assert.equal(commissions[0].license_id, null);
  assert.equal(commissions[0].order_reference, "pi_bundle");
  assert.equal(Number(commissions[0].gross_minor), 2500);
  assert.equal(Number(commissions[0].commission_minor), 500);
  assert.equal(commissions[0].status, "approved");

  // Open dispute reverses the bundle commission; winning restores it; full refund reverses permanently.
  f.charge.disputed = true;
  f.control.disputePage = () => stripeList([{ id: "dp_open", status: "needs_response" }]);
  await f.billing.reconcile(target);
  assert.equal((await f.db("affiliate_commissions").first()).status, "reversed");

  f.control.disputePage = () => stripeList([{ id: "dp_open", status: "won" }]);
  await f.billing.reconcile(target);
  assert.equal((await f.db("affiliate_commissions").first()).status, "approved");

  f.charge.disputed = false;
  f.charge.amount_refunded = 2500;
  await f.billing.reconcile(target);
  commissions = await f.db("affiliate_commissions").where({ tenant_id: f.tenant.id });
  assert.equal(commissions.length, 1);
  assert.equal(commissions[0].status, "reversed");
});
