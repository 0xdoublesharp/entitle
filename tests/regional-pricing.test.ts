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
import { Billing } from "../src/billing.ts";
import { StripeBilling } from "../src/stripe.ts";
import { Licenses } from "../src/licensing.ts";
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
    },
  );
}
