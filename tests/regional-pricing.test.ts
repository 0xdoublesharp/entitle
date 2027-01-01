import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import Stripe from "stripe";
import {
  defaultRegionalPolicy,
  regionalPrice,
} from "../packages/shared/regional-pricing.ts";
import {
  countryConflict,
  quote,
  regionalPolicySchema,
} from "../src/regional-pricing.ts";
import { loadConfig } from "../src/config.ts";
import { migrate, type Plan, type Tenant } from "../src/db.ts";
import { up, down } from "../src/migrations/026_regional_pricing.ts";
import { up as upGolive } from "../src/migrations/027_golive_hardening.ts";
import { Billing } from "../src/billing.ts";
import { StripeBilling } from "../src/stripe.ts";
import { Licenses } from "../src/licensing.ts";
import { tenantAnalytics } from "../src/metrics.ts";
import { isolatedDatabase } from "./helpers/database.ts";

const policy = { ...defaultRegionalPolicy(), enabled: true };
const plan: Plan = {
  id: "plan",
  product_id: "plugin",
  tenant_id: "primary",
  stripe_price_id: "price_base",
  currency: "usd",
  unit_amount: 9900,
  billing_interval: "year",
  site_allowance: 4,
  name: "Pro",
};

test("PPP uses household bands, hard caps, floors, product exclusions and fixed-rate retail endings", () => {
  assert.equal(regionalPrice(defaultRegionalPolicy(), plan, "IN"), undefined);
  assert.equal(regionalPrice(policy, plan, "US"), undefined);
  assert.equal(regionalPrice(policy, plan, "XX"), undefined);
  assert.equal(regionalPrice(policy, plan, "IN")?.unit_amount, 3999);
  assert.equal(
    regionalPrice({ ...policy, products: { plugin: 0 } }, plan, "IN"),
    undefined,
  );
  assert.equal(
    regionalPrice({ ...policy, minimums: { usd: 9900 } }, plan, "IN"),
    undefined,
  );
  assert.equal(
    regionalPrice({ ...policy, minimums: { usd: 6500 } }, plan, "IN")
      ?.unit_amount,
    6500,
  );
  const local = {
    ...policy,
    countries: { IN: { base: "usd", currency: "inr", rate: 87 } },
  };
  assert.deepEqual(regionalPrice(local, plan, "IN"), {
    country: "IN",
    currency: "inr",
    unit_amount: 349900,
  });
  for (const currency of ["jpy", "isk", "kwd", "usd", "ugx"]) {
    for (let amount = 1; amount < 200000; amount += 73) {
      const result = regionalPrice(
        policy,
        { ...plan, currency, unit_amount: amount },
        "IN",
      );
      if (!result) continue;
      assert.ok(
        result.unit_amount * 100 >= amount * 40 && result.unit_amount < amount,
      );
      if (["isk", "ugx"].includes(currency))
        assert.equal(result.unit_amount % 100, 0);
      if (currency === "kwd") assert.equal(result.unit_amount % 10, 0);
    }
  }
  for (const rule of [
    { rate: 1 },
    { discount: 100 },
    { currency: "inr", base: "usd", rate: 0 },
  ])
    assert.equal(
      regionalPolicySchema.safeParse({ ...policy, countries: { IN: rule } })
        .success,
      false,
    );
  assert.throws(
    () =>
      loadConfig({
        APP_SECRET: "33".repeat(32),
        OPERATOR_TOKEN: "x".repeat(32),
        PPP_COUNTRY_HEADER: "x-country",
      }),
    /TRUST_PROXY/,
  );
  assert.equal(countryConflict("IN", { billing: "IN", issuer: "GB" }), false);
  assert.equal(countryConflict("IN", { billing: "GB", issuer: null }), false);
  assert.equal(countryConflict("IN", { billing: "GB", issuer: "US" }), true);
});

for (const term of ["month", "year", "lifetime"]) {
  const lifetime = term === "lifetime";
  const standalone = term === "month";
  const settings = standalone
    ? {
        ...policy,
        countries: { IN: { base: "usd", currency: "inr", rate: 87 } },
      }
    : policy;
  const amount = standalone ? 349900 : 3999;
  const currency = standalone ? "inr" : "usd";
  test(
    "Stripe SDK regional " + term + " price survives policy removal",
    async (t) => {
      const { db, close } = await isolatedDatabase("sqlite::memory:");
      t.after(close);
      await migrate(db);
      await up(db);
      await assert.rejects(down(), /backup/);
      const config = loadConfig({
        DEPLOYMENT_MODE: standalone ? "standalone" : "hosted",
        APP_SECRET: "33".repeat(32),
        OPERATOR_TOKEN: "x".repeat(32),
        STRIPE_PUBLISHABLE_KEY: "pk_test_fixture",
      });
      const item = {
        ...plan,
        billing_interval: term,
      };
      await db("tenants")
        .where({ id: "primary" })
        .update({
          stripe_account_id: standalone ? null : "acct_ppp",
          stripe_status: "connected",
          regional_pricing: JSON.stringify(settings),
          allow_promotion_codes: 1,
        });
      const tenant = (await db<Tenant>("tenants")
        .where({ id: "primary" })
        .first())!;
      await db("products").insert({
        tenant_id: tenant.id,
        id: item.product_id,
        name: "Widget",
        slug: "widget",
      });
      await db("plans").insert(item);
      await db("customers").insert({
        tenant_id: tenant.id,
        id: "buyer",
        email: "buyer@example.test",
        stripe_id: "cus_ppp",
      });
      const calls: {
        url: string;
        params: URLSearchParams;
        account: unknown;
        key: unknown;
      }[] = [];
      let savedCountry = "IN";
      let rejectCheckout = false;
      const processor = createServer(async (req, res) => {
        let data = "";
        for await (const chunk of req) data += chunk;
        calls.push({
          url: req.url!,
          params: new URLSearchParams(data),
          account: req.headers["stripe-account"],
          key: req.headers["idempotency-key"],
        });
        const isBase = req.url === "/v1/prices/price_base";
        res.setHeader("content-type", "application/json");
        if (rejectCheckout && req.url === "/v1/checkout/sessions") {
          res.statusCode = 400;
          res.end(
            JSON.stringify({
              error: {
                type: "invalid_request_error",
                message: "Unsupported currency",
              },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify(
            req.url === "/v1/checkout/sessions"
              ? {
                  url: "https://checkout.stripe.com/test",
                  client_secret: "fixture",
                }
              : req.url === "/v1/customers/cus_ppp"
                ? { id: "cus_ppp", address: { country: savedCountry } }
                : {
                    id: isBase ? "price_base" : "price_region",
                    unit_amount: isBase ? 9900 : amount,
                    currency: isBase ? "usd" : currency,
                    active: true,
                    product: "prod_1",
                    livemode: false,
                    tax_behavior: "inclusive",
                    type: lifetime ? "one_time" : "recurring",
                    recurring: lifetime
                      ? null
                      : { interval: term, interval_count: 1 },
                  },
          ),
        );
      });
      await new Promise<void>((resolve) =>
        processor.listen(0, "127.0.0.1", resolve),
      );
      t.after(() => processor.close());
      const source = new StripeBilling(db, config, tenant);
      source.stripe = new Stripe("sk_test_fixture", {
        host: "127.0.0.1",
        port: (processor.address() as { port: number }).port,
        protocol: "http",
        maxNetworkRetries: 0,
      });
      const revision = quote(settings, item, "IN")!.revision;
      const buy = (country: string, promotionCode?: string) =>
        source.checkout(
          item,
          "buyer@example.test",
          "buyer",
          lifetime ? "hosted" : "elements",
          {},
          { country, regionalQuote: revision, promotionCode },
        );
      await assert.rejects(buy("US"), { code: "regional_price_changed" });
      await assert.rejects(buy("IN", "SAVE"), { code: "promotions_disabled" });
      assert.equal(calls.length, 0);
      savedCountry = "US";
      await assert.rejects(buy("IN"), { code: "regional_address" });
      savedCountry = "IN";
      await buy("IN");
      await buy("IN");
      assert.ok(
        calls.every((c) => c.account === (standalone ? undefined : "acct_ppp")),
      );
      const created = calls.filter((c) => c.url === "/v1/prices");
      assert.equal(created.length, 1);
      assert.match(String(created[0]!.key), /^entitle-regional-/);
      assert.equal(
        created[0]!.params.get("recurring[interval]"),
        lifetime ? null : term,
      );
      assert.equal(created[0]!.params.get("unit_amount"), String(amount));
      assert.equal(created[0]!.params.get("currency"), currency);
      assert.equal(created[0]!.params.get("tax_behavior"), "inclusive");
      const checkout = calls.at(-1)!.params;
      assert.equal(checkout.get("currency"), currency);
      assert.equal(checkout.get("line_items[0][price]"), "price_region");
      assert.equal(checkout.get("allow_promotion_codes"), "false");
      assert.equal(checkout.get("billing_address_collection"), "required");
      assert.equal(checkout.get("adaptive_pricing[enabled]"), "false");
      assert.equal(
        checkout.get(
          lifetime
            ? "payment_intent_data[application_fee_amount]"
            : "subscription_data[application_fee_percent]",
        ),
        standalone ? null : lifetime ? "40" : "1",
      );
      assert.equal(
        checkout.get(
          lifetime
            ? "metadata[regional_country]"
            : "subscription_data[metadata][regional_country]",
        ),
        "IN",
      );
      rejectCheckout = true;
      await assert.rejects(buy("IN"), { code: "regional_price_unavailable" });
      assert.equal(
        calls.filter((c) => c.url === "/v1/checkout/sessions").length,
        3,
      );
      await db("tenants")
        .where({ id: tenant.id })
        .update({ regional_pricing: null });
      await assert.rejects(buy("IN"), { code: "regional_price_changed" });
      const now = Date.now();
      const subscriptionId = lifetime ? "one_time:cs_paid" : "sub_paid";
      const billing = new Billing(
        db,
        new Licenses(db, config.secret, [], tenant),
        {
          snapshot: async () => ({
            subscriptionId,
            ...(lifetime ? { oneTimePaymentId: "cs_paid" } : {}),
            customerId: "cus_ppp",
            email: "buyer@example.test",
            billingStatus: lifetime ? "lifetime" : "active",
            suspended: false,
            fullyRefunded: false,
            grants: [
              {
                id: "g",
                priceId: "price_region",
                invoiceId: "inv",
                periodStart: now,
                periodEnd: lifetime
                  ? Date.UTC(9999, 11, 31, 23, 59, 59)
                  : now + 86400000,
                paidAt: now,
                settled: true,
              },
            ],
            invoices: [
              {
                invoiceId: "inv",
                currency,
                paidMinor: amount,
                refundedMinor: 0,
                regionalCountry: "IN",
                regionalReview: true,
              },
            ],
          }),
        },
      );
      await billing.reconcile(subscriptionId);
      await billing.reconcile(subscriptionId);
      assert.deepEqual(
        await db("licenses").select("plan_id", "site_allowance"),
        [{ plan_id: "plan", site_allowance: 4 }],
      );
      assert.equal((await db("invoice_metrics").first()).regional_review, 1);
      const analytics = await tenantAnalytics(db, tenant, now);
      if (lifetime) {
        assert.deepEqual(analytics.recurringByCurrency, []);
      } else {
        const expectedMrr = term === "month" ? amount : Math.round(amount / 12);
        const expectedArr = term === "month" ? amount * 12 : amount;
        assert.deepEqual(analytics.recurringByCurrency, [
          {
            currency,
            mrrMinor: String(expectedMrr),
            arrMinor: String(expectedArr),
            activeSubscriptions: 1,
          },
        ]);
      }
    },
  );
}

test("recurring revenue follows the active replacement subscription rather than an overlapping higher-seat plan", async (t) => {
  const { db, close } = await isolatedDatabase("sqlite::memory:");
  t.after(close);
  await migrate(db);
  await db("products").insert({
    tenant_id: "primary",
    id: "plugin",
    slug: "plugin",
    name: "Plugin",
  });
  const bigPlan: Plan = {
    ...plan,
    id: "plan_big",
    name: "Agency",
    stripe_price_id: "price_big",
    billing_interval: "month",
    currency: "usd",
    unit_amount: 9900,
    site_allowance: 10,
  };
  const smallPlan: Plan = {
    ...plan,
    id: "plan_small",
    name: "Starter",
    stripe_price_id: "price_small",
    billing_interval: "month",
    currency: "usd",
    unit_amount: 4900,
    site_allowance: 2,
  };
  await db("plans").insert([bigPlan, smallPlan]);
  await db("regional_prices").insert({
    tenant_id: "primary",
    id: "price_small_inr",
    plan_id: "plan_small",
    currency: "inr",
    unit_amount: 349900,
  });
  const tenant = (await db<Tenant>("tenants").where({ id: "primary" }).first())!;
  const licensing = new Licenses(db, "42".repeat(32), [], tenant);
  const now = Date.now();

  // Initial 10-seat USD subscription, then canceled with remaining paid time.
  let currentSub = "sub_big";
  const billing = new Billing(db, licensing, {
    snapshot: async () =>
      currentSub === "sub_big"
        ? {
            subscriptionId: "sub_big",
            customerId: "cus_overlap",
            email: "overlap@example.test",
            billingStatus: "canceled",
            suspended: false,
            fullyRefunded: false,
            grants: [
              {
                id: "g_big",
                invoiceId: "in_big",
                priceId: "price_big",
                periodStart: now - 10 * 86400000,
                periodEnd: now + 20 * 86400000,
                paidAt: now - 10 * 86400000,
                settled: true,
              },
            ],
            invoices: [{ invoiceId: "in_big", currency: "usd", paidMinor: 9900, refundedMinor: 0 }],
          }
        : {
            subscriptionId: "sub_small_inr",
            customerId: "cus_overlap",
            email: "overlap@example.test",
            billingStatus: "active",
            renewLicenseId: licId,
            suspended: false,
            fullyRefunded: false,
            grants: [
              {
                id: "g_small",
                invoiceId: "in_small",
                priceId: "price_small_inr",
                periodStart: now - 1000,
                periodEnd: now + 30 * 86400000,
                paidAt: now - 1000,
                settled: true,
              },
            ],
            invoices: [
              {
                invoiceId: "in_small",
                currency: "inr",
                paidMinor: 349900,
                refundedMinor: 0,
                regionalCountry: "IN",
              },
            ],
          },
  });
  let licId = "";
  await billing.reconcile("sub_big");
  licId = (await db("licenses").first()).id;
  currentSub = "sub_small_inr";
  await billing.reconcile("sub_small_inr");

  const analytics = await tenantAnalytics(db, tenant, now);
  // Overlapping entitlement preserves 10 seats, while recurring revenue reports the active INR plan.
  assert.equal(analytics.byProduct[0]!.seatAllowance, 10);
  assert.deepEqual(analytics.recurringByCurrency, [
    {
      currency: "inr",
      mrrMinor: "349900",
      arrMinor: String(349900 * 12),
      activeSubscriptions: 1,
    },
  ]);

  // Pre-027 regional grants with null price_id backfill during migration 027 without waiting for Stripe.
  await db("grants").where({ id: "g_small" }).update({ price_id: null, subscription_id: null });
  await upGolive(db);
  assert.equal((await db("grants").where({ id: "g_small" }).first()).price_id, "price_small_inr");
  const afterBackfill = await tenantAnalytics(db, tenant, now);
  assert.deepEqual(afterBackfill.recurringByCurrency, [
    {
      currency: "inr",
      mrrMinor: "349900",
      arrMinor: String(349900 * 12),
      activeSubscriptions: 1,
    },
  ]);

  // Reversed direction: migrated higher-seat superseded regional plan replaced by lower-seat standard plan
  // with null price_id must report the standard plan's USD amount rather than falling back to the superseded regional price.
  await db("regional_prices").insert({
    tenant_id: "primary",
    id: "price_big_inr",
    plan_id: "plan_big",
    currency: "inr",
    unit_amount: 699900,
  });
  await db("grants").where({ id: "g_big" }).update({ price_id: "price_big_inr", subscription_id: null });
  await db("grants").where({ id: "g_small" }).update({ price_id: null, subscription_id: null });
  await db("invoice_metrics").where({ invoice_id: "in_small" }).update({ regional_country: null, currency: "usd", paid_minor: 4900 });
  const reversed = await tenantAnalytics(db, tenant, now);
  assert.equal(reversed.byProduct[0]!.seatAllowance, 10);
  assert.deepEqual(reversed.recurringByCurrency, [
    {
      currency: "usd",
      mrrMinor: "4900",
      arrMinor: String(4900 * 12),
      activeSubscriptions: 1,
    },
  ]);

  // Ambiguous historical regional prices with exclusive tax must not be misidentified by backfill
  // or misreported in the catalog base currency; once canonical reconciliation writes price_id,
  // exact EUR recurring revenue appears.
  await db("regional_prices").insert([
    { tenant_id: "primary", id: "price_small_eur_100", plan_id: "plan_small", currency: "eur", unit_amount: 10000 },
    { tenant_id: "primary", id: "price_small_eur_120", plan_id: "plan_small", currency: "eur", unit_amount: 12000 },
  ]);
  await db("invoice_metrics")
    .where({ invoice_id: "in_small" })
    .update({ regional_country: "DE", currency: "eur", paid_minor: 12000 });
  await upGolive(db);
  assert.equal((await db("grants").where({ id: "g_small" }).first()).price_id, null);
  const ambiguous = await tenantAnalytics(db, tenant, now);
  assert.equal(ambiguous.retention.activeSubscriptions, 1);
  assert.equal(ambiguous.byProduct[0]!.seatAllowance, 10);
  assert.deepEqual(ambiguous.recurringByCurrency, []);

  await db("grants").where({ id: "g_small" }).update({ price_id: "price_small_eur_100" });
  const resolved = await tenantAnalytics(db, tenant, now);
  assert.deepEqual(resolved.recurringByCurrency, [
    {
      currency: "eur",
      mrrMinor: "10000",
      arrMinor: String(10000 * 12),
      activeSubscriptions: 1,
    },
  ]);
});
