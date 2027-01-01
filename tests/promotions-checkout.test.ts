import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type Stripe from "stripe";
import { buildApp } from "../src/app.ts";
import { csrf, hash } from "../src/crypto.ts";
import { createDb, migrate, type Plan, type Tenant } from "../src/db.ts";
import { loadConfig } from "../src/config.ts";
import { InMemoryArtifactStore } from "../src/storage.ts";
import { StripeBilling } from "../src/stripe.ts";

const plan: Plan = {
  tenant_id: "primary",
  id: "plan",
  product_id: "product",
  name: "Annual",
  site_allowance: 1,
  stripe_price_id: "price_annual",
};

test("checkout reads current promotion settings and attaches only one discount mechanism", async (t) => {
  const db = createDb("sqlite::memory:");
  t.after(() => db.destroy());
  await migrate(db);
  const tenant = (await db<Tenant>("tenants")
    .where({ id: "primary" })
    .first())!;
  const source = new StripeBilling(
    db,
    loadConfig({
      DEPLOYMENT_MODE: "standalone",
      APP_SECRET: "22".repeat(32),
      OPERATOR_TOKEN: "x".repeat(32),
    }),
    tenant,
  );
  const customer = {
    tenant_id: tenant.id,
    id: "buyer",
    email: "buyer@example.test",
    stripe_id: "cus_buyer",
  };
  await db("customers").insert(customer);
  await db("products").insert({ tenant_id: tenant.id, id: plan.product_id, name: "Product", slug: "product" });
  await db("plans").insert(plan);
  const sessions: Stripe.Checkout.SessionCreateParams[] = [];
  const price = {
    active: true,
    type: "recurring",
    currency: "usd",
    unit_amount: 1000,
    recurring: { interval: "year", interval_count: 1 },
  };
  let coupon: object | string | null = {
    valid: true,
    percent_off: 30,
    amount_off: null,
  };
  let promotionReads = 0;
  source.stripe = {
    prices: { retrieve: async () => price },
    promotionCodes: {
      list: async (input: Stripe.PromotionCodeListParams) => {
        promotionReads++;
        assert.equal(input.active, true);
        assert.equal(input.limit, 1);
        assert.deepEqual(input.expand, [
          "data.promotion.coupon", "data.promotion.coupon.currency_options", "data.promotion.coupon.applies_to",
        ]);
        return {
          data: [
            {
              id: "promo_sale",
              code: "SALE30",
              active: true,
              promotion: { coupon },
            },
          ],
        };
      },
    },
    checkout: {
      sessions: {
        create: async (input: Stripe.Checkout.SessionCreateParams) => {
          sessions.push(input);
          return { url: "https://checkout.stripe.com/local" };
        },
      },
    },
  } as unknown as Stripe;
  const checkout = (promotionCode?: string) =>
    source.checkout(
      plan,
      customer.email,
      customer.id,
      "hosted",
      {},
      { promotionCode },
    );
  await checkout();
  assert.equal(sessions.at(-1)?.allow_promotion_codes, false);
  await assert.rejects(checkout("SALE30"), {
    status: 409,
    code: "promotions_disabled",
  });
  assert.equal(promotionReads, 0);
  await db("tenants")
    .where({ id: tenant.id })
    .update({ allow_promotion_codes: 1 });
  await checkout();
  assert.equal(sessions.at(-1)?.allow_promotion_codes, true);
  await checkout("sale30");
  assert.deepEqual(sessions.at(-1)?.discounts, [
    { promotion_code: "promo_sale" },
  ]);
  assert.equal(Object.hasOwn(sessions.at(-1)!, "allow_promotion_codes"), false);
  await assert.rejects(checkout("OTHER"), {
    status: 400,
    code: "invalid_promotion_code",
  });
  coupon = "coupon_unexpanded";
  await assert.rejects(checkout("SALE30"), {
    status: 400,
    code: "invalid_promotion_code",
  });
  coupon = { valid: false, percent_off: 30 };
  await assert.rejects(checkout("SALE30"), {
    status: 400,
    code: "invalid_promotion_code",
  });
  coupon = { valid: true, percent_off: 100 };
  await assert.rejects(checkout("SALE30"), {
    status: 409,
    code: "zero_amount_promotion",
  });
  coupon = { valid: true, amount_off: 1000, currency: "usd" };
  await assert.rejects(checkout("SALE30"), {
    status: 409,
    code: "zero_amount_promotion",
  });
  assert.equal(sessions.length, 3);
});

test("hosted lifetime fees use the discounted price in the plan currency", async (t) => {
  const db = createDb("sqlite::memory:");
  t.after(() => db.destroy());
  await migrate(db);
  await db("tenants").where({ id: "primary" }).update({
    stripe_account_id: "acct_merchant", stripe_status: "connected", allow_promotion_codes: 1,
  });
  const tenant = (await db<Tenant>("tenants").where({ id: "primary" }).first())!;
  const source = new StripeBilling(db, loadConfig({
    DEPLOYMENT_MODE: "hosted", APP_SECRET: "22".repeat(32), OPERATOR_TOKEN: "x".repeat(32),
    HOSTED_APPLICATION_FEE_PERCENT: "5",
  }), tenant);
  const item = { ...plan, billing_interval: "lifetime", unit_amount: 29900, currency: "usd" };
  await db("products").insert({ tenant_id: tenant.id, id: plan.product_id, name: "Product", slug: "product" });
  await db("plans").insert(item);
  await db("customers").insert({ tenant_id: tenant.id, id: "buyer", email: "buyer@example.test", stripe_id: "cus_buyer" });
  let coupon: object = { percent_off: 50 };
  const sessions: Stripe.Checkout.SessionCreateParams[] = [];
  source.stripe = {
    prices: { retrieve: async () => ({ ...item, active: true, type: "one_time" }) },
    promotionCodes: { list: async () => ({
      data: [{ id: "promo_sale", code: "SAVE", active: true, promotion: { coupon: { valid: true, ...coupon } } }],
    }) },
    checkout: { sessions: { create: async (input: Stripe.Checkout.SessionCreateParams) => {
      sessions.push(input);
      return { url: "https://checkout.stripe.com/local" };
    } } },
  } as unknown as Stripe;
  const feeAfterCode = async (promotionCode?: string) => {
    await source.checkout(item, "buyer@example.test", "buyer", "hosted", {}, { promotionCode });
    return sessions.at(-1)?.payment_intent_data?.application_fee_amount;
  };
  assert.equal(await feeAfterCode("SAVE"), 748);
  coupon = { amount_off: 29000, currency: "usd" };
  assert.equal(await feeAfterCode("SAVE"), 45);
  coupon = { amount_off: 31000, currency: "cad", currency_options: { usd: { amount_off: 2000 } } };
  assert.equal(await feeAfterCode("SAVE"), 1395);
  coupon = { amount_off: 100, currency: "eur" };
  await assert.rejects(feeAfterCode("SAVE"), { code: "invalid_promotion_code" });
  coupon = { percent_off: 50, applies_to: { products: ["prod_other"] } };
  await assert.rejects(feeAfterCode("SAVE"), { code: "invalid_promotion_code" });
  assert.equal(await feeAfterCode(), 1495);
  assert.equal(sessions.at(-1)?.allow_promotion_codes, false);
});

test("seller settings, lifetime prices, and promotion summaries reach the buyer catalog", async (t) => {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/commerce-growth-");
  const db = createDb("sqlite::memory:");
  t.after(async () => {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  });
  await migrate(db);
  const config = loadConfig({
    DEPLOYMENT_MODE: "standalone",
    APP_SECRET: "22".repeat(32),
    OPERATOR_TOKEN: "x".repeat(32),
    TRUST_PROXY: "loopback",
    PPP_COUNTRY_HEADER: "x-entitle-country",
    STANDALONE_OWNER_EMAIL: "owner@example.test",
    DATA_DIR: root,
    STRIPE_SECRET_KEY: "sk_test_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_fixture",
  });
  const key = `DE-TK-${"P".repeat(43)}`;
  const now = Date.now();
  await db("tenant_api_keys").insert({
    id: "test-key",
    tenant_id: "primary",
    name: "Read and catalog",
    key_hash: hash(key),
    scopes: JSON.stringify(["read", "catalog:write"]),
    display_prefix: "test",
    created_at: now,
    expires_at: now + 60000,
  });
  await db("seller_users").insert({
    id: "owner",
    email: "owner@example.test",
    verified_at: now,
    created_at: now,
  });
  await db("seller_memberships").insert({
    tenant_id: "primary",
    user_id: "owner",
    role: "owner",
    created_at: now,
  });
  await db("seller_sessions").insert({
    id: hash("session"),
    user_id: "owner",
    expires_at: now + 60000,
  });
  const price = {
    id: "price_life",
    active: true,
    type: "one_time",
    unit_amount: 29900,
    currency: "usd",
    nickname: "Lifetime",
    product: { id: "prod_life", name: "Plugin" },
  };
  const app = await buildApp(
    config,
    db,
    { send: async () => {} },
    {
      store: new InMemoryArtifactStore(),
      stripeFactory: (tenant) => {
        const source = new StripeBilling(db, config, tenant);
        source.stripe = {
          prices: {
            list: async function* (params: Stripe.PriceListParams) {
              assert.equal(params.type, undefined);
              yield price;
              yield { ...price, id: "price_free", unit_amount: 0 };
            },
            retrieve: async () => price,
          },
          promotionCodes: {
            list: async (params: Stripe.PromotionCodeListParams) => {
              assert.deepEqual(params, {
                active: true,
                limit: 50,
                expand: ["data.promotion.coupon"],
              });
              return {
                data: [
                  {
                    id: "promo_sale",
                    active: true,
                    code: "SALE",
                    times_redeemed: 1,
                    max_redemptions: 30,
                    expires_at: 2000000000,
                    promotion: {
                      coupon: {
                        percent_off: 25,
                        duration: "repeating",
                        duration_in_months: 3,
                        metadata: { internal: "hidden" },
                      },
                    },
                  },
                ],
              };
            },
          },
        } as unknown as Stripe;
        return source;
      },
    },
  );
  t.after(() => app.close());
  await app.ready();
  const api = "/api/v1/tenants/primary";
  const seller = `${api}/seller`;
  const headers = { authorization: `Bearer ${key}` };
  const settingsHeaders = {
    cookie: "de-seller-session=session",
    origin: config.origin,
    "x-csrf-token": csrf("session", config.secret),
  };
  const settings = `${seller}/commerce/settings`;
  const tax = {
    automaticTax: false,
    collectTaxId: false,
    collectBillingAddress: false,
  };
  let response = await app.inject({ url: `${api}/catalog` });
  assert.equal(response.json().allowPromotionCodes, false);
  response = await app.inject({
    method: "PUT",
    url: settings,
    headers: settingsHeaders,
    payload: { ...tax, allowPromotionCodes: true },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().settings.allowPromotionCodes, true);
  response = await app.inject({
    method: "PUT",
    url: settings,
    headers: settingsHeaders,
    payload: tax,
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().settings.allowPromotionCodes, true);
  assert.equal(
    (await app.inject({ url: `${api}/catalog` })).json().allowPromotionCodes,
    true,
  );
  assert.equal(
    (await app.inject({ url: `${seller}/promotions` })).statusCode,
    401,
  );
  response = await app.inject({ url: `${seller}/promotions`, headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    localMode: false,
    promotions: [
      {
        id: "promo_sale",
        active: true,
        code: "SALE",
        percentOff: 25,
        amountOff: null,
        currency: null,
        duration: "repeating",
        durationInMonths: 3,
        timesRedeemed: 1,
        maxRedemptions: 30,
        expiresAt: 2000000000,
      },
    ],
  });
  response = await app.inject({ url: `${seller}/prices`, headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(
    response
      .json()
      .prices.map((p: { id: string; interval: string }) => [p.id, p.interval]),
    [["price_life", "lifetime"]],
  );
  response = await app.inject({
    method: "POST",
    url: `${seller}/products`,
    headers,
    payload: {
      name: "Plugin",
      slug: "plugin",
      plans: [{ name: "Lifetime", siteAllowance: 5, priceId: price.id }],
    },
  });
  assert.equal(response.statusCode, 200, response.body);
  const catalog = (await app.inject({ url: `${api}/catalog` })).json();
  assert.equal(catalog.products[0].plans[0].billing_interval, "lifetime");
  assert.equal(catalog.products[0].plans[0].unit_amount, 29900);
  const regionalPricing = {
    enabled: true, maxDiscount: 60, minimums: { usd: 100 },
    countries: { IN: { base: "usd", currency: "inr", rate: 85 } },
    products: {},
  };
  response = await app.inject({ method: "PUT", url: settings, headers: settingsHeaders,
    payload: { ...tax, regionalPricing } });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().settings.regionalPricing, regionalPricing);
  const geo = { "x-forwarded-for": "203.0.113.1", "x-entitle-country": "IN" };
  const localized = await app.inject({ url: api + "/catalog", headers: geo });
  const india = localized.json().products[0].plans[0];
  assert.equal(india.currency, "inr");
  assert.equal(india.unit_amount, 1019900);
  assert.equal(india.regional.country, "IN");
  assert.equal(india.id, catalog.products[0].plans[0].id);
  assert.match(localized.headers["cache-control"] as string, /no-store/);
  for (const remoteAddress of ["198.51.100.1", "203.0.113.3"]) {
    const direct = await app.inject({ url: api + "/catalog", headers: geo, remoteAddress });
    assert.equal(direct.json().products[0].plans[0].unit_amount, 29900);
  }
  response = await app.inject({ method: "POST", url: api + "/checkout", headers: geo,
    payload: { planId: india.id, email: "user@example.org", regionalQuote: "stale" } });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(response.json().error.code, "regional_price_changed");
  config.localBilling = true;
  response = await app.inject({ url: `${seller}/prices`, headers });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(
    response
      .json()
      .prices.filter((p: { interval: string }) => p.interval === "lifetime")
      .map((p: { id: string; unit_amount: number }) => [p.id, p.unit_amount]),
    [1, 5, 25].map((sites) => [`price_local_lifetime_${sites}`, 29900]),
  );
  response = await app.inject({ url: `${seller}/promotions`, headers });
  assert.deepEqual(response.json(), {
    localMode: true,
    promotions: [
      {
        id: "promo_local_bf30",
        active: true,
        code: "BF30",
        percentOff: 30,
        amountOff: null,
        currency: null,
        duration: "once",
        durationInMonths: null,
        timesRedeemed: 0,
        maxRedemptions: null,
        expiresAt: null,
      },
    ],
  });
});

test("hosted promotion summaries require a connected merchant and preserve fixed amount coupons", async (t) => {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/hosted-promotions-");
  const db = createDb("sqlite::memory:");
  t.after(async () => {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  });
  await migrate(db);
  const config = loadConfig({
    DEPLOYMENT_MODE: "hosted",
    APP_SECRET: "22".repeat(32),
    OPERATOR_TOKEN: "x".repeat(32),
    DATA_DIR: root,
    STRIPE_SECRET_KEY: "sk_test_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_fixture",
  });
  const key = `DE-TK-${"P".repeat(43)}`;
  const now = Date.now();
  await db("tenant_api_keys").insert({
    id: "test-key",
    tenant_id: "primary",
    name: "Promotion reader",
    key_hash: hash(key),
    scopes: JSON.stringify(["read"]),
    display_prefix: "test",
    created_at: now,
    expires_at: now + 60000,
  });
  let reads = 0;
  const app = await buildApp(
    config,
    db,
    { send: async () => {} },
    {
      store: new InMemoryArtifactStore(),
      stripeFactory: (tenant) => {
        const source = new StripeBilling(db, config, tenant);
        source.stripe = {
          promotionCodes: {
            list: async (
              _params: Stripe.PromotionCodeListParams,
              options: Stripe.RequestOptions,
            ) => {
              assert.equal(options.stripeAccount, "acct_promotions");
              reads++;
              const coupon = {
                id: "promo_saved",
                active: true,
                code: "SAVE3",
                times_redeemed: 0,
                max_redemptions: null,
                expires_at: null,
                promotion: {
                  coupon: {
                    amount_off: 300,
                    currency: "usd",
                    percent_off: null,
                    duration: "once",
                    duration_in_months: null,
                  },
                },
              };
              return {
                data: [
                  coupon,
                  {
                    ...coupon,
                    id: "promo_missing",
                    code: "MISSING",
                    promotion: { coupon: "coupon_id" },
                  },
                ],
              };
            },
          },
        } as unknown as Stripe;
        return source;
      },
    },
  );
  t.after(() => app.close());
  await app.ready();
  const get = () =>
    app.inject({
      url: "/api/v1/tenants/primary/seller/promotions",
      headers: { authorization: `Bearer ${key}` },
    });
  const disconnected = await get();
  assert.equal(disconnected.statusCode, 409, disconnected.body);
  assert.equal(disconnected.json().error.code, "stripe_not_connected");
  assert.equal(reads, 0);
  await db("tenants")
    .where({ id: "primary" })
    .update({
      stripe_account_id: "acct_promotions",
      stripe_status: "connected",
    });
  const connected = await get();
  assert.equal(connected.statusCode, 200, connected.body);
  assert.deepEqual(
    connected
      .json()
      .promotions.map(
        (row: {
          code: string;
          amountOff: number | null;
          percentOff: number | null;
          currency: string | null;
          duration: string | null;
          durationInMonths: number | null;
        }) => [
          row.code,
          row.amountOff,
          row.percentOff,
          row.currency,
          row.duration,
          row.durationInMonths,
        ],
      ),
    [
      ["SAVE3", 300, null, "usd", "once", null],
      ["MISSING", null, null, null, null, null],
    ],
  );
  assert.equal(reads, 1);
});
