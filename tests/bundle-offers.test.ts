import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import type Stripe from "stripe";
import { runAgentOperation } from "../src/agent-operations.ts";
import {
  getPublishedBundleOffer,
  publicBundleOffers,
  resolveBundleRules,
  validateBundleSelection,
  type BundleRules,
} from "../src/bundle-offers.ts";
import { loadConfig } from "../src/config.ts";
import { hash } from "../src/crypto.ts";
import { createDb, createTenant, migrate } from "../src/db.ts";
import { InMemoryArtifactStore } from "../src/storage.ts";
import { StripeBilling } from "../src/stripe.ts";

test("seller bundle routes resolve eligible products and keep editing permissions scoped", async (t) => {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/bundle-catalog-");
  const db = createDb("sqlite::memory:");
  t.after(async () => {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  });
  await migrate(db);
  await createTenant(db, { id: "other", slug: "other", name: "Other" });
  await db("products").insert(
    ["classic", "premium", "plain", "excluded", "foreign"].map((id) => ({
      tenant_id: id === "foreign" ? "other" : "primary",
      id,
      slug: id,
      name: id,
      framework: "generic",
    })),
  );
  const config = loadConfig({
    DEPLOYMENT_MODE: "hosted",
    APP_SECRET: "22".repeat(32),
    OPERATOR_TOKEN: "x".repeat(32),
    LOCAL_BILLING: "true",
    DATA_DIR: root,
  });
  const keys = {
    write: `DE-TK-${"W".repeat(43)}`,
    read: `DE-TK-${"R".repeat(43)}`,
  };
  await db("tenant_api_keys").insert(
    Object.entries(keys).map(([id, key]) => ({
      id,
      tenant_id: "primary",
      name: id,
      key_hash: hash(key),
      scopes: JSON.stringify(
        id === "write" ? ["read", "catalog:write"] : ["read"],
      ),
      display_prefix: id,
      created_at: Date.now(),
      expires_at: Date.now() + 60000,
    })),
  );
  const { buildApp } = await import("../src/app.ts");
  const app = await buildApp(
    config,
    db,
    { send: async () => {} },
    {
      store: new InMemoryArtifactStore(),
    },
  );
  t.after(() => app.close());
  await app.ready();
  const api = "/api/v1/tenants/primary";
  const get = (path: string) =>
    app.inject({
      url: `${api}${path}`,
      headers: { authorization: `Bearer ${keys.read}` },
    });
  const post = (path: string, payload: object, key = keys.write) =>
    app.inject({
      method: "POST",
      url: `${api}/seller/${path}`,
      payload,
      headers: { authorization: `Bearer ${key}` },
    });

  const collection = { name: "Classics", productIds: ["classic", "excluded"] };
  assert.equal(
    (await post("bundle-collections", collection, keys.read)).statusCode,
    403,
  );
  assert.equal(
    (
      await post("bundle-collections", {
        ...collection,
        productIds: ["foreign"],
      })
    ).statusCode,
    400,
  );
  const savedCollection = await post("bundle-collections", collection);
  assert.equal(savedCollection.statusCode, 200, savedCollection.body);
  const { id: collectionId } = savedCollection.json().collection;
  const offer = {
    slug: "pick-two",
    name: "Pick two",
    description: "Two downloads",
    status: "published",
    stripePriceId: "price_local_lifetime_1",
    rules: {
      mode: "choose",
      pickCount: 2,
      productIds: ["premium", "plain"],
      collectionIds: [collectionId],
      excludedProductIds: ["excluded"],
      siteAllowance: 1,
      productAllowances: [{ productId: "premium", siteAllowance: 5 }],
      groups: [
        {
          name: "Standard",
          min: 1,
          max: 1,
          productIds: ["plain"],
          collectionIds: [],
        },
      ],
    },
  };
  const savedOffer = await post("bundle-offers", offer);
  assert.equal(savedOffer.statusCode, 200, savedOffer.body);
  const { id: offerId, revision } = savedOffer.json().offer;
  assert.equal(revision, 1);
  const overview = await get("/seller/overview");
  assert.equal(overview.statusCode, 200, overview.body);
  assert.deepEqual(overview.json().bundlePriceIds, [offer.stripePriceId]);
  const create = { name: "New product", framework: "generic", plans: [], createOnly: true };
  const duplicate = await post("products", { ...create, slug: "classic" });
  assert.equal(duplicate.statusCode, 409, duplicate.body);
  assert.equal(duplicate.json().error.code, "product_exists");
  assert.equal((await db("products").where({ id: "classic" }).first()).name, "classic");
  const created = await post("products", { ...create, slug: "added" });
  assert.equal(created.statusCode, 200, created.body);
  const impossible = await post("bundle-offers", {
    ...offer,
    slug: "impossible",
    stripePriceId: "price_local_lifetime_25",
    rules: {
      ...offer.rules,
      groups: [
        {
          name: "Anything",
          min: 0,
          max: 1,
          productIds: ["plain", "premium", "classic"],
          collectionIds: [],
        },
      ],
    },
  });
  assert.equal(impossible.statusCode, 400, impossible.body);
  assert.equal(impossible.json().error.code, "invalid_bundle_rules");
  const noCount = await post("bundle-offers", {
    ...offer,
    slug: "incomplete",
    stripePriceId: "price_local_lifetime_25",
    rules: { ...offer.rules, pickCount: undefined },
  });
  assert.equal(noCount.statusCode, 400, noCount.body);
  assert.equal(noCount.json().error.code, "invalid_bundle_rules");
  const overlap = await post("bundle-offers", {
    ...offer,
    slug: "overlap",
    stripePriceId: "price_local_lifetime_25",
    rules: {
      ...offer.rules,
      groups: [
        ...offer.rules.groups,
        {
          name: "Other",
          min: 0,
          max: 1,
          productIds: ["plain"],
          collectionIds: [],
        },
      ],
    },
  });
  assert.equal(overlap.statusCode, 400, overlap.body);
  assert.equal(
    (
      await post("products", {
        slug: "direct-product",
        name: "Direct product",
        framework: "generic",
        plans: [
          { name: "Lifetime", siteAllowance: 1, priceId: offer.stripePriceId },
        ],
      })
    ).statusCode,
    409,
  );
  const direct = await post("products", {
    slug: "direct-product",
    name: "Direct product",
    framework: "generic",
    plans: [
      { name: "Lifetime", siteAllowance: 1, priceId: "price_local_lifetime_5" },
    ],
  });
  assert.equal(direct.statusCode, 200, direct.body);
  assert.equal(
    (
      await post("bundle-offers", {
        ...offer,
        slug: "taken",
        stripePriceId: "price_local_lifetime_5",
      })
    ).statusCode,
    409,
  );
  const first = await get("/catalog");
  assert.equal(first.statusCode, 200, first.body);
  const [publicOffer] = first.json().offers;
  const localCheckout = await app.inject({
    method: "POST",
    url: `${api}/bundle-offers/${offerId}/checkout`,
    payload: {
      revision: publicOffer.revision,
      requestId: randomUUID(),
      productIds: ["classic", "plain"],
      email: "buyer@example.test",
    },
  });
  assert.equal(localCheckout.statusCode, 503, localCheckout.body);
  assert.equal(first.json().billingAvailable, false);
  assert.equal(publicOffer.id, offerId);
  assert.equal(publicOffer.count, 2);
  assert.equal(Object.hasOwn(publicOffer, "stripePriceId"), false);
  assert.deepEqual(
    publicOffer.products.map((product: { id: string }) => product.id).sort(),
    ["classic", "plain", "premium"],
  );
  assert.equal(
    publicOffer.products.find(
      (product: { id: string }) => product.id === "premium",
    ).siteAllowance,
    5,
  );

  const dependent = {
    ...offer,
    slug: "requires-classic",
    stripePriceId: "price_local_lifetime_25",
    rules: {
      ...offer.rules,
      groups: [
        {
          name: "Classics",
          min: 1,
          max: 1,
          productIds: [],
          collectionIds: [collectionId],
        },
      ],
    },
  };
  const dependentResponse = await post("bundle-offers", dependent);
  assert.equal(dependentResponse.statusCode, 200, dependentResponse.body);
  const denied = await post("bundle-collections", {
    ...collection,
    id: collectionId,
    expectedRevision: 1,
    productIds: ["excluded"],
  });
  assert.equal(denied.statusCode, 409, denied.body);
  assert.equal(denied.json().error.code, "bundle_collection_in_use");
  const unused = await post("bundle-collections", {
    name: "Spare",
    productIds: ["classic"],
  });
  assert.equal(unused.statusCode, 200, unused.body);
  const editedUnused = await post("bundle-collections", {
    name: "Spare",
    id: unused.json().collection.id,
    expectedRevision: 1,
    productIds: ["premium"],
  });
  assert.equal(editedUnused.statusCode, 200, editedUnused.body);
  assert.equal(
    (
      await post("bundle-offers", {
        ...dependent,
        id: dependentResponse.json().offer.id,
        expectedRevision: 1,
        status: "archived",
      })
    ).statusCode,
    200,
  );

  assert.equal(
    (
      await post("bundle-collections", {
        ...collection,
        id: collectionId,
        expectedRevision: 1,
        productIds: ["classic", "premium"],
      })
    ).statusCode,
    200,
  );
  const second = await get("/catalog");
  assert.equal(second.json().offers[0].revision, publicOffer.revision);
  assert.equal(
    (
      await post("bundle-collections", {
        ...collection,
        id: collectionId,
        expectedRevision: 2,
        productIds: ["excluded"],
      })
    ).statusCode,
    200,
  );
  const third = await get("/catalog");
  assert.notEqual(third.json().offers[0].revision, publicOffer.revision);
  assert.equal(
    (
      await post("bundle-offers", {
        ...offer,
        id: offerId,
        expectedRevision: 2,
      })
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await post("bundle-offers", {
        ...offer,
        id: offerId,
        expectedRevision: 1,
        status: "archived",
      })
    ).statusCode,
    200,
  );
  assert.deepEqual((await get("/catalog")).json().offers, []);
  assert.equal(
    (await get("/seller/bundle-offers")).json().offers[0].status,
    "archived",
  );
  assert.ok(
    await db("audit_events")
      .where({ tenant_id: "primary", action: "bundle_offer.configured" })
      .first(),
  );
});

test("Stripe price validation uses the merchant account and admits only positive one-time prices", async (t) => {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/bundle-price-");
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
    STRIPE_SECRET_KEY: "sk_test_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_fixture",
    DATA_DIR: root,
  });
  const key = `DE-TK-${"W".repeat(43)}`;
  await db("tenant_api_keys").insert({
    id: "write",
    tenant_id: "primary",
    name: "Writer",
    key_hash: hash(key),
    scopes: JSON.stringify(["catalog:write"]),
    display_prefix: "test",
    created_at: Date.now(),
    expires_at: Date.now() + 60000,
  });
  await db("products").insert({
    tenant_id: "primary",
    id: "rom",
    slug: "rom",
    name: "Game",
    framework: "generic",
  });
  const supportedPrice = {
    id: "price_pack",
    type: "one_time",
    active: true,
    livemode: false,
    unit_amount: 1200,
    currency: "usd",
  } satisfies Partial<Stripe.Price>;
  let price: Partial<Stripe.Price> = supportedPrice;
  let requests = 0;
  const { buildApp } = await import("../src/app.ts");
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
            retrieve: async (
              priceId: string,
              params: object,
              options: Stripe.RequestOptions,
            ) => {
              assert.equal(priceId, "price_pack");
              assert.deepEqual(params, {});
              assert.equal(options.stripeAccount, "acct_pack");
              requests++;
              return price;
            },
          },
        } as unknown as Stripe;
        return source;
      },
    },
  );
  t.after(() => app.close());
  await app.ready();
  const offer = {
    slug: "pack",
    name: "Game pack",
    description: "",
    status: "published",
    stripePriceId: "price_pack",
    rules: {
      mode: "all",
      productIds: ["rom"],
      collectionIds: [],
      excludedProductIds: [],
      siteAllowance: 1,
      productAllowances: [],
      groups: [],
    },
  };
  const save = (payload: object = offer) =>
    app.inject({
      method: "POST",
      url: "/api/v1/tenants/primary/seller/bundle-offers",
      headers: { authorization: `Bearer ${key}` },
      payload,
    });
  const disconnected = await save();
  assert.equal(disconnected.statusCode, 409, disconnected.body);
  assert.equal(disconnected.json().error.code, "stripe_not_connected");
  assert.equal(requests, 0);
  await db("tenants")
    .where({ id: "primary" })
    .update({ stripe_account_id: "acct_pack", stripe_status: "connected" });
  const unsupported: Partial<Stripe.Price>[] = [
    { active: false },
    { type: "recurring" },
    { livemode: true },
    { unit_amount: null },
    { unit_amount: 0 },
    { unit_amount: 100000000 },
    { currency: "USD" },
  ];
  for (const change of unsupported) {
    price = { ...supportedPrice, ...change };
    const result = await save();
    assert.equal(result.statusCode, 409, result.body);
    assert.equal(result.json().error.code, "invalid_price");
  }
  assert.deepEqual(await db("bundle_offers"), []);
  price = supportedPrice;
  const published = await save();
  assert.equal(published.statusCode, 200, published.body);
  assert.equal(published.json().offer.unitAmount, 1200);
  assert.equal(published.json().offer.currency, "usd");
  price = { ...supportedPrice, active: false };
  const archived = await save({
    ...offer,
    id: published.json().offer.id,
    expectedRevision: 1,
    status: "archived",
  });
  assert.equal(archived.statusCode, 200, archived.body);
  assert.equal(requests, unsupported.length + 1);
});

test("effective bundle choices apply exclusions, fixed counts, group quotas, and revisions", async (t) => {
  const db = createDb("sqlite::memory:");
  t.after(() => db.destroy());
  await migrate(db);
  await db("products").insert(
    ["classic", "budget", "premium", "retired"].map((id) => ({
      tenant_id: "primary",
      id,
      slug: id,
      name: id,
      framework: "generic",
    })),
  );
  await db("bundle_collections").insert({
    tenant_id: "primary",
    id: "classics",
    name: "Classics",
    product_ids: '["classic","retired"]',
    revision: 1,
    updated_at: Date.now(),
  });
  const rules = {
    mode: "choose",
    pickCount: 2,
    productIds: ["budget", "premium"],
    collectionIds: ["classics"],
    excludedProductIds: ["retired"],
    siteAllowance: 1,
    productAllowances: [{ productId: "premium", siteAllowance: 5 }],
    groups: [
      {
        name: "Classics",
        min: 1,
        max: 1,
        productIds: [],
        collectionIds: ["classics"],
      },
    ],
  };
  const row = {
    tenant_id: "primary",
    id: "offer",
    slug: "offer",
    name: "Offer",
    description: "",
    status: "published",
    stripe_price_id: "price_offer",
    unit_amount: 1200,
    currency: "usd",
    rules: JSON.stringify(rules),
    revision: 1,
    updated_at: Date.now(),
  };
  await db("bundle_offers").insert(row);
  const published = await getPublishedBundleOffer(db, "primary", "offer");
  assert.deepEqual(published.groups[0]?.productIds, ["classic"]);
  assert.equal(published.stripePriceId, "price_offer");
  assert.deepEqual(
    validateBundleSelection(published, published.revision, [
      "premium",
      "classic",
    ]),
    [
      {
        id: "classic",
        name: "classic",
        framework: "generic",
        siteAllowance: 1,
      },
      {
        id: "premium",
        name: "premium",
        framework: "generic",
        siteAllowance: 5,
      },
    ],
  );
  assert.throws(
    () =>
      validateBundleSelection(published, published.revision, [
        "budget",
        "premium",
      ]),
    { code: "invalid_bundle_selection" },
  );
  assert.throws(
    () =>
      validateBundleSelection(published, published.revision, [
        "classic",
        "classic",
      ]),
    { code: "invalid_bundle_selection" },
  );
  assert.throws(
    () =>
      validateBundleSelection(published, published.revision, [
        "classic",
        "retired",
      ]),
    { code: "invalid_bundle_selection" },
  );
  assert.throws(
    () =>
      validateBundleSelection(published, "outdated", ["classic", "premium"]),
    { code: "bundle_offer_changed" },
  );
  assert.equal(
    Object.hasOwn(
      (await publicBundleOffers(db, "primary"))[0]!,
      "stripePriceId",
    ),
    false,
  );
  await assert.rejects(getPublishedBundleOffer(db, "foreign", "offer"), {
    status: 404,
  });
  // Catalog reads may see a collection after the offer that depended on it was archived.
  await db("bundle_collections")
    .where({ id: "classics" })
    .update({ product_ids: '["retired"]' });
  assert.deepEqual(await publicBundleOffers(db, "primary"), []);
  await assert.rejects(getPublishedBundleOffer(db, "primary", "offer"), {
    code: "invalid_bundle_rules",
  });
  await db("bundle_collections")
    .where({ id: "classics" })
    .update({ product_ids: '["classic","retired"]' });
  await db("bundle_offers")
    .where({ id: "offer" })
    .update({ rules: JSON.stringify({ ...rules, mode: "all" }), revision: 2 });
  const fixed = await getPublishedBundleOffer(db, "primary", "offer");
  assert.equal(fixed.count, 3);
  assert.notEqual(fixed.revision, published.revision);
  assert.equal(
    validateBundleSelection(fixed, fixed.revision, [
      "budget",
      "classic",
      "premium",
    ]).length,
    3,
  );
});

test("rule qualification bounds the resolved pool and rejects impossible fixed and group combinations", () => {
  const productIds = Array.from(
    { length: 251 },
    (_, index) => `product-${index}`,
  );
  const products = new Map(
    productIds.map((id) => [
      id,
      { id, name: id, framework: "generic" as const },
    ]),
  );
  const collections = new Map([
    ["extra", ["product-250"]],
    ["outdated", ["missing"]],
  ]);
  const entries = { products, collections };
  const base: BundleRules = {
    mode: "choose",
    pickCount: 1,
    productIds: ["product-0", "product-1"],
    collectionIds: [],
    excludedProductIds: [],
    siteAllowance: 1,
    productAllowances: [],
    groups: [],
  };
  const checkRule = (rule: Partial<BundleRules>, message: RegExp) => {
    assert.match(
      String(resolveBundleRules({ ...base, ...rule }, entries, true)),
      message,
    );
  };
  checkRule({ productIds: ["missing"] }, /products must belong/);
  checkRule({ collectionIds: ["unknown"] }, /collections must belong/);
  checkRule(
    { collectionIds: ["outdated"] },
    /eligible product no longer belongs/,
  );
  checkRule(
    { productIds: productIds.slice(0, 250), collectionIds: ["extra"] },
    /at most 250 eligible/,
  );
  checkRule(
    { mode: "all", productIds: productIds.slice(0, 51) },
    /between 1 and 50/,
  );
  checkRule({ pickCount: 3 }, /between 1 and 50/);
  const classics = {
    name: "Classics",
    min: 1,
    max: 1,
    productIds: ["product-0"],
    collectionIds: [],
  };
  checkRule({ groups: [{ ...classics, max: 0 }] }, /cannot meet/);
  checkRule(
    {
      groups: [
        classics,
        { ...classics, name: "Budget", productIds: ["product-1"] },
      ],
    },
    /do not allow/,
  );
});

test("structured bundle operations preserve workspace routing, credentials, and checkout input", async (t) => {
  const env = {
    PUBLIC_ORIGIN: "https://example.test",
    TENANT_SLUG: "shop",
    TENANT_API_KEY: `DE-TK-${"W".repeat(43)}`,
  };
  const calls: {
    path: string;
    method: string;
    auth: string | null;
    body: unknown;
  }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({
      path: new URL(url).pathname,
      method: init.method!,
      auth: new Headers(init.headers).get("authorization"),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Response.json({ ok: true });
  });
  const results: unknown[] = [];
  const io = { log: (line: string) => results.push(JSON.parse(line)) };
  const offer = {
    slug: "echo",
    name: "Echo",
    description: "",
    status: "published",
    stripePriceId: "price_echo",
    rules: {
      mode: "all",
      productIds: ["rom"],
      collectionIds: [],
      excludedProductIds: [],
      siteAllowance: 1,
      productAllowances: [],
      groups: [],
    },
  };
  const collection = { name: "Echo", productIds: ["rom"] };
  const checkout = {
    revision: "catalog-revision",
    requestId: "ad38a1dd-c66e-429d-9d67-0718868eb82f",
    productIds: ["rom"],
    email: "buyer@example.test",
    uiMode: "hosted",
  };
  await runAgentOperation("bundle-offers", {}, env, io);
  await runAgentOperation("bundle-offer-save", offer, env, io);
  await runAgentOperation("bundle-collection-save", collection, env, io);
  await runAgentOperation(
    "bundle-checkout-create",
    { ...checkout, offerId: "echo-id" },
    env,
    io,
  );
  const seller = "/api/v1/tenants/shop/seller";
  const bearer = `Bearer ${env.TENANT_API_KEY}`;
  assert.deepEqual(calls, [
    {
      path: `${seller}/bundle-offers`,
      method: "GET",
      auth: bearer,
      body: undefined,
    },
    {
      path: `${seller}/bundle-offers`,
      method: "POST",
      auth: bearer,
      body: offer,
    },
    {
      path: `${seller}/bundle-collections`,
      method: "POST",
      auth: bearer,
      body: collection,
    },
    {
      path: "/api/v1/tenants/shop/bundle-offers/echo-id/checkout",
      method: "POST",
      auth: null,
      body: checkout,
    },
  ]);
  assert.deepEqual(
    results,
    Array.from({ length: 4 }, () => ({ ok: true })),
  );
  await assert.rejects(
    runAgentOperation(
      "bundle-offer-save",
      { ...offer, id: "echo-id" },
      env,
      io,
    ),
    /requires both its ID and expected revision/,
  );
  assert.equal(calls.length, 4);
});
