import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import type { App } from "vue";
import type { License } from "../web/api.ts";
import type { CheckoutLoader, CheckoutSession } from "../web/checkout.ts";
import { planInterval, planPrice } from "../web/checkout.ts";

registerHooks({
  load(url, context, next) {
    return url.endsWith(".css")
      ? { format: "module", source: "", shortCircuit: true }
      : next(url, context);
  },
});
const dom = new Window({ url: "https://entitle.example.test/" });
for (const name of [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "SVGElement",
  "Event",
  "HTMLDialogElement",
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value:
      name === "window"
        ? dom
        : (dom as unknown as Record<string, unknown>)[name],
  });
}
const { createApp, h, nextTick } = await import("vue");
const { ApiClient } = await import("../web/api.ts");
const { mountCustomerApp, mountSiteApp } = await import("../web/main.ts");
const { SellerFeaturePanel } = await import("../web/features.ts");
let app: App | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
  dom.document.head.innerHTML = "";
});
after(() => dom.happyDOM.close());

const reset = (path: string) => {
  dom.history.replaceState(null, "", path);
  dom.document.body.innerHTML = '<div id="app"></div>';
};
const flush = async () => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await nextTick();
};
const element = <T extends Element = Element>(selector: string) => {
  const node = dom.document.querySelector(selector);
  assert.ok(node, selector);
  return node as unknown as T;
};
const click = async (title: string) => {
  const button = [...dom.document.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === title,
  );
  assert.ok(button, title);
  button.click();
  await flush();
};
const input = async (selector: string, value: string, event = "input") => {
  const node = element<HTMLInputElement>(selector);
  node.value = value;
  node.dispatchEvent(new Event(event, { bubbles: true }));
  await flush();
};
const submit = async (selector: string) => {
  element(selector).dispatchEvent(
    new Event("submit", { bubbles: true, cancelable: true }),
  );
  await flush();
};
const pressKey = (selector: string, key: string) =>
  element(selector).dispatchEvent(
    new dom.KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
    }) as unknown as Event,
  );

test("lifetime plans show a one-time price and no recurring renewal", () => {
  const plan = {
    unit_amount: 29900,
    currency: "usd",
    billing_interval: "lifetime",
  };
  assert.equal(planPrice(plan), "$299 one-time");
  assert.equal(planInterval(plan).label, "Lifetime license");
  assert.equal(
    planInterval(plan).renewal,
    "One-time purchase. No recurring renewal.",
  );
});

const products = [
  {
    id: "p-other",
    name: "Other product",
    plans: [{ id: "default-plan", name: "Annual", site_allowance: 1 }],
  },
  {
    id: "p-plugin",
    name: "Publisher plugin",
    plans: [
      { id: "plugin-annual", name: "Annual", site_allowance: 1 },
      {
        id: "plugin-lifetime",
        name: "Lifetime",
        site_allowance: 4,
        unit_amount: 29900,
        currency: "usd",
        billing_interval: "lifetime",
      },
    ],
  },
];
const license = (overrides: Partial<License>): License => ({
  id: "l-renew",
  product_id: "p-plugin",
  product_name: "Publisher plugin",
  site_allowance: 1,
  plan_name: "Annual",
  paid_through: 1,
  billing_status: "canceled",
  entitled: false,
  revoked: false,
  suspended: false,
  installations: [],
  releases: [],
  ...overrides,
});
const session: CheckoutSession = {
  currency: "usd",
  status: { type: "open" },
  canConfirm: true,
  total: { total: { amount: "$299.00", minorUnitsAmount: 29900 } },
};
const checkoutLoader: CheckoutLoader = async () => ({
  initCheckoutElementsSdk: () => ({
    on() {},
    createPaymentElement: () => ({ on() {}, mount() {}, destroy() {} }),
    loadActions: async () => ({
      type: "success",
      actions: {
        getSession: () => session,
        confirm: async () => ({ type: "success", session }),
      },
    }),
  }),
});
const mountBuyer = async (
  query: string,
  licenses: License[],
  allowPromotionCodes = false,
  bundleOptions?: {
    offers: unknown[];
    standaloneProducts?: unknown[];
    guest?: boolean;
    loader?: CheckoutLoader;
    onAccount?: () => Response | Promise<Response> | undefined;
    checkout?: (body: Record<string, unknown>) => Response | undefined;
  },
) => {
  reset(`/t/store?${query}`);
  const checkouts: unknown[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    switch (String(url).split("/").pop()) {
      case "me": {
        if (bundleOptions?.guest) return Response.json({}, { status: 401 });
        const account = bundleOptions?.onAccount?.();
        if (account) return account;
        return Response.json({
          customer: { id: "buyer", email: "buyer@example.test" },
          csrfToken: "buyer-csrf",
          licenses,
        });
      }
      case "notifications":
        return Response.json({}, { status: 401 });
      case "catalog":
        return Response.json({
          products: bundleOptions?.standaloneProducts ?? products,
          billingAvailable: true,
          allowPromotionCodes,
          offers: bundleOptions?.offers,
        });
      case "checkout": {
        const body = JSON.parse(String(init?.body));
        checkouts.push(body);
        return bundleOptions?.checkout?.(body) ?? Response.json({
          uiMode: "elements",
          clientSecret: "test-secret",
          publishableKey: "test-key",
          returnUrl: dom.location.href,
        });
      }
      default:
        throw Error(`Unexpected request to ${url}`);
    }
  };
  app = mountCustomerApp("#app", fetcher, bundleOptions?.loader ?? checkoutLoader);
  await flush();
  return checkouts;
};

const bundleProducts = [
  { id: "roadrunner", name: "Roadrunner", framework: "generic", siteAllowance: 1 },
  { id: "starship", name: "Starship", framework: "generic", siteAllowance: 1 },
  { id: "publisher-plugin", name: "Publisher plugin", framework: "wordpress", siteAllowance: 3 },
];
const bundleOffer = {
  id: "starter-pack",
  slug: "starter-pack",
  name: "Starter Pack",
  description: "Choose a game and a plugin.",
  revision: "offer-v1",
  unitAmount: 1200,
  currency: "usd",
  mode: "choose",
  count: 2,
  products: bundleProducts,
  groups: [{ name: "Games", min: 1, max: 1, productIds: ["roadrunner", "starship"] }],
};
const chooseBundleProduct = async (id: string) => {
  element<HTMLInputElement>(`input[name="bundle-product"][value="${id}"]`).click();
  await flush();
};

test("checkout keeps the reviewed purchase email while refreshing a signed-in buyer", async () => {
  const checkouts = await mountBuyer("", [], false, { offers: [bundleOffer] });
  await input("#checkout-email", "gift@example.test");
  await submit(".checkout-form");
  await click("Refresh licenses");
  assert.equal(
    element<HTMLInputElement>("#checkout-email").value,
    "gift@example.test",
  );
  assert.match(element(".order-summary").textContent!, /gift@example.test/);
  await click("Cancel checkout");
  assert.equal(
    element<HTMLInputElement>("#bundle-checkout-email").value,
    "buyer@example.test",
  );
  assert.equal(
    element<HTMLInputElement>("#bundle-checkout-email").readOnly,
    true,
  );
  await chooseBundleProduct("roadrunner");
  await chooseBundleProduct("publisher-plugin");
  await submit(".bundle-checkout-form");
  assert.partialDeepStrictEqual(checkouts[1], { email: "buyer@example.test" });
});

test("a billing delay does not offer to replace a subscription that can still charge", async () => {
  await mountBuyer("renew=l-renew", [
    license({ billing_status: "past_due" }),
    license({ id: "l-active", billing_status: "active" }),
    license({ id: "l-unpaid", billing_status: "unpaid" }),
    license({ id: "l-canceling", billing_status: "canceling", entitled: true }),
    license({ id: "l-future", billing_status: "active", provenance: "paid", paid_through: 0 }),
  ]);
  assert.match(dom.document.body.textContent!, /Pending/);
  assert.match(dom.document.body.textContent!, /Cancels at period end/);
  assert.ok(!dom.document.querySelector("#renewal-notice"));
  assert.doesNotMatch(dom.document.body.textContent!, /Renew license/);
});

test("renewal uses the license holder's email even after editing an ordinary purchase", async () => {
  const checkouts = await mountBuyer("", [license({})]);
  await input("#checkout-email", "gift@example.test");
  await click("Renew license");
  assert.equal(
    element<HTMLInputElement>("#checkout-email").value,
    "buyer@example.test",
  );
  assert.equal(element<HTMLInputElement>("#checkout-email").readOnly, true);
  await submit(".checkout-form");
  assert.partialDeepStrictEqual(checkouts[0], {
    email: "buyer@example.test",
    renewLicenseId: "l-renew",
  });
  await click("Cancel checkout");
  await click("Cancel renewal");
  assert.equal(
    element<HTMLInputElement>("#checkout-email").value,
    "gift@example.test",
  );
});

test("a suspended license ends a pending renewal and reinstatement never changes a new purchase back to renewal", async () => {
  const licenses = [license({})];
  const checkouts = await mountBuyer("", licenses);
  await input("#checkout-email", "gift@example.test");
  await click("Renew license");
  assert.ok(element("#renewal-notice"));
  licenses[0]!.suspended = true;
  await click("Refresh licenses");
  assert.ok(!dom.document.querySelector("#renewal-notice"));
  assert.equal(element<HTMLInputElement>("#checkout-email").readOnly, false);
  assert.equal(element<HTMLInputElement>("#checkout-email").value, "gift@example.test");
  element<HTMLInputElement>('input[value="default-plan"]').click();
  await flush();
  licenses[0]!.suspended = false;
  await click("Refresh licenses");
  assert.ok(!dom.document.querySelector("#renewal-notice"));
  assert.equal(element<HTMLInputElement>('input[name="plan"]:checked').value, "default-plan");
  await submit(".checkout-form");
  assert.deepEqual(checkouts, [
    { planId: "default-plan", email: "gift@example.test", uiMode: "elements" },
  ]);
});

test("account expiry from privacy or refresh clears the payment form and both purchase emails", async () => {
  for (const source of ["privacy", "refresh"]) {
    let expired = false;
    await mountBuyer("", [], false, {
      offers: [bundleOffer],
      onAccount: () =>
        expired ? Response.json({}, { status: 401 }) : undefined,
    });
    await submit(".checkout-form");
    assert.ok(element(".payment-form"));
    expired = true;
    if (source === "privacy") {
      const panel = element<HTMLDetailsElement>(".account-privacy");
      panel.open = true;
      panel.dispatchEvent(new Event("toggle"));
      await flush();
    } else await click("Refresh licenses");
    assert.ok(element("#login-email"));
    assert.ok(!dom.document.querySelector(".payment-panel"));
    assert.equal(element<HTMLInputElement>("#checkout-email").value, "");
    assert.equal(element<HTMLInputElement>("#bundle-checkout-email").value, "");
    app!.unmount();
    app = undefined;
  }
});

test("a pending account refresh blocks payment and cannot restore an expired buyer", async () => {
  const refresh = Promise.withResolvers<Response>();
  let refreshing = false;
  await mountBuyer("", [], false, {
    offers: [],
    onAccount: () => (refreshing ? refresh.promise : undefined),
  });
  await submit(".checkout-form");
  const pay = element<HTMLButtonElement>('.payment-form button[type="submit"]');
  assert.equal(pay.disabled, false);
  refreshing = true;
  await click("Refresh licenses");
  assert.equal(pay.disabled, true);
  await submit(".payment-form");
  assert.ok(!dom.document.querySelector(".payment-result"));
  const panel = element<HTMLDetailsElement>(".account-privacy");
  panel.open = true;
  panel.dispatchEvent(new Event("toggle"));
  await flush();
  assert.ok(element("#login-email"));
  refresh.resolve(
    Response.json({
      customer: { id: "buyer", email: "buyer@example.test" },
      csrfToken: "buyer-csrf",
      licenses: [],
    }),
  );
  await flush();
  assert.ok(element("#login-email"));
  assert.equal(element<HTMLInputElement>("#checkout-email").value, "");
});

test("archived plans and bundles leave the storefront when checkout reports their removal", async () => {
  const options = {
    offers: [bundleOffer],
    standaloneProducts: products,
    checkout: () => {
      const code = options.offers.length ? "not_found" : "plan_archived";
      if (code === "not_found") options.offers = [];
      else options.standaloneProducts = products.slice(1);
      return Response.json(
        { error: { code, message: "This offer is no longer available." } },
        { status: code === "not_found" ? 404 : 409 },
      );
    },
  };
  await mountBuyer("", [], false, options);
  await chooseBundleProduct("roadrunner");
  await chooseBundleProduct("publisher-plugin");
  await submit(".bundle-checkout-form");
  assert.ok(!dom.document.querySelector(".bundle-checkout-form"));
  await submit(".checkout-form");
  assert.ok(!dom.document.querySelector('input[value="default-plan"]'));
  assert.equal(
    element<HTMLInputElement>('input[name="plan"]:checked').value,
    "plugin-annual",
  );
});

test("bundle checkout enforces group limits and retries the same reviewed selection", async () => {
  let attempts = 0;
  const checkouts = await mountBuyer("bundle=starter-pack&promo=BF30", [], true, {
    offers: [bundleOffer],
    checkout: () => ++attempts === 1 ? Response.json({
      error: { message: "Retry this payment." },
    }, { status: 503 }) : undefined,
  });
  assert.equal(element<HTMLInputElement>('input[name="bundle"]:checked').value, "starter-pack");
  assert.match(element("#bundle-offer-heading").textContent!, /Starter Pack/);
  assert.match(element("#bundle-selection-status").textContent!, /0 of 2 selected/);
  assert.equal(element<HTMLButtonElement>(".bundle-checkout-form button[type=submit]").disabled, true);
  await chooseBundleProduct("roadrunner");
  assert.equal(element<HTMLInputElement>('input[name="bundle-product"][value="starship"]').disabled, true);
  await chooseBundleProduct("publisher-plugin");
  assert.match(element("#bundle-selection-status").textContent!, /2 of 2 selected/);
  assert.equal(element<HTMLButtonElement>(".bundle-checkout-form button[type=submit]").disabled, false);
  await submit(".bundle-checkout-form");
  await submit(".bundle-checkout-form");
  await submit(".bundle-checkout-form");
  const first = checkouts[0] as { requestId: string };
  assert.match(first.requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(checkouts, Array(2).fill({
    requestId: first.requestId,
    revision: "offer-v1",
    productIds: ["roadrunner", "publisher-plugin"],
    email: "buyer@example.test",
    uiMode: "elements",
  }));
  assert.match(element(".bundle-checkout-review").textContent!, /Starter Pack.*Roadrunner.*Publisher plugin/s);
});

test("bundle Elements retries replace expired and paid requests but retain unsettled attempts", async () => {
  let change!: (value: CheckoutSession) => void;
  const checkouts = await mountBuyer("bundle=starter-pack", [], false, {
    offers: [bundleOffer],
    loader: async (...args) => {
      const stripe = await checkoutLoader(...args);
      return {
        initCheckoutElementsSdk: (options) => ({
          ...stripe!.initCheckoutElementsSdk(options),
          on(_, callback) { change = callback; },
        }),
      };
    },
  }) as { requestId: string }[];
  await chooseBundleProduct("roadrunner");
  await chooseBundleProduct("publisher-plugin");
  await submit(".bundle-checkout-form");
  change({ ...session, status: { type: "expired" } });
  await flush();
  await click("Retry secure checkout");
  assert.notEqual(checkouts[1]!.requestId, checkouts[0]!.requestId);
  change({ ...session, status: { type: "complete", paymentStatus: "paid" } });
  await flush();
  await click("Close checkout");
  await submit(".bundle-checkout-form");
  assert.notEqual(checkouts[2]!.requestId, checkouts[1]!.requestId);
  change({ ...session, status: { type: "complete", paymentStatus: "unpaid" } });
  await flush();
  await click("Close checkout");
  await submit(".bundle-checkout-form");
  assert.equal(checkouts[3]!.requestId, checkouts[2]!.requestId);
});

test("fixed bundles list every product and a stale revision refreshes the offer", async () => {
  const fixed = {
    ...bundleOffer,
    id: "fixed",
    slug: "fixed",
    name: "Complete Collection",
    mode: "all",
    count: 3,
    groups: [],
  };
  const options = {
    offers: [bundleOffer, fixed],
    standaloneProducts: products,
    checkout: () => {
      options.offers = [bundleOffer, { ...fixed, revision: "offer-v2" }];
      options.standaloneProducts = [];
      return Response.json({ error: { code: "bundle_offer_changed", message: "The offer has changed." } }, { status: 409 });
    },
  };
  const checkouts = await mountBuyer("bundle=fixed", [], false, options);
  assert.match(element("#bundle-offer-heading").textContent!, /Complete Collection/);
  assert.equal(dom.document.querySelector('[name="bundle-product"]'), null);
  assert.match(element(".bundle-checkout-form").textContent!, /Roadrunner.*Starship.*Publisher plugin/s);
  const retiredPlanForm = element(".checkout-form");
  await submit(".bundle-checkout-form");
  assert.equal(dom.document.querySelector(".checkout-form"), null);
  retiredPlanForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await flush();
  assert.equal(checkouts.length, 1);
  await submit(".bundle-checkout-form");
  const [first, second] = checkouts as { requestId: string; revision: string; productIds: string[] }[];
  assert.deepEqual(first?.productIds, bundleProducts.map(({ id }) => id));
  assert.equal(first?.revision, "offer-v1");
  assert.equal(second?.revision, "offer-v2");
  assert.notEqual(first?.requestId, second?.requestId);
});

test("bundle-only storefronts preserve picks through search and start a new request after expiry", async () => {
  const catalog = {
    ...bundleOffer,
    products: [
      ...bundleProducts,
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `extra-${index}`, name: `Extra ${index}`, framework: "generic", siteAllowance: 1,
      })),
    ],
  };
  let attempts = 0;
  const checkouts = await mountBuyer("bundle=starter-pack", [
    license({ product_id: "publisher-plugin", entitled: true }),
  ], false, {
    offers: [catalog],
    standaloneProducts: [],
    checkout: () => {
      const codes = ["bundle_checkout_expired", "bundle_checkout_pending", "bundle_checkout_complete"];
      return Response.json({ error: { code: codes[attempts++], message: "Check payment status." } }, { status: 409 });
    },
  });
  assert.equal(dom.document.querySelector(".checkout-form"), null);
  assert.match(element('label:has([value="publisher-plugin"])').textContent!, /Already in your account/);
  await chooseBundleProduct("publisher-plugin");
  const search = 'input[aria-label="Search eligible products"]';
  await input(search, "other");
  assert.match(element(".bundle-checkout-form").textContent!, /No matches/);
  assert.match(element("#bundle-selection-status").textContent!, /1 of 2 selected/);
  await input(search, "starship");
  await chooseBundleProduct("starship");
  assert.equal(pressKey(search, "Enter"), false, "Search must not submit a checkout");
  assert.equal(pressKey(search, "Escape"), true);
  await submit(".bundle-checkout-form");
  await submit(".bundle-checkout-form");
  await submit(".bundle-checkout-form");
  await submit(".bundle-checkout-form");
  const [expired, replacement, pending, next] = checkouts as { requestId: string; productIds: string[] }[];
  assert.deepEqual(expired?.productIds, ["starship", "publisher-plugin"]);
  assert.notEqual(expired?.requestId, replacement?.requestId);
  assert.equal(replacement?.requestId, pending?.requestId);
  assert.notEqual(next!.requestId, pending!.requestId);
});

test("switching bundle offers resets picks and applies the new minimum and purchase email", async () => {
  const games = {
    ...bundleOffer,
    id: "games",
    slug: "games",
    description: "",
    count: 1,
    groups: [{ name: "Games", min: 1, max: 2, productIds: ["roadrunner", "starship"] }],
  };
  const checkouts = await mountBuyer("", [], false, { offers: [bundleOffer, games], guest: true });
  await chooseBundleProduct("roadrunner");
  element<HTMLInputElement>('input[name="bundle"][value="games"]').click();
  await flush();
  assert.match(element("#bundle-selection-status").textContent!, /0 of 1 selected/);
  assert.match(element(".bundle-rules").textContent!, /Games.*Pick 1–2/);
  await chooseBundleProduct("publisher-plugin");
  assert.equal(element<HTMLButtonElement>(".bundle-checkout-form button[type=submit]").disabled, true);
  await submit(".bundle-checkout-form");
  assert.equal(checkouts.length, 0);
  await chooseBundleProduct("publisher-plugin");
  await chooseBundleProduct("starship");
  await input("#bundle-checkout-email", "new-buyer@example.test");
  await submit(".bundle-checkout-form");
  assert.equal(checkouts.length, 1);
  assert.partialDeepStrictEqual(checkouts[0], {
    email: "new-buyer@example.test",
    productIds: ["starship"],
  });
});

test("seller creates a reusable bundle collection and publishes a priced offer", async () => {
  reset("/seller");
  const tenant = { id: "seller-store", slug: "store", name: "Echo games", status: "active" };
  let collections: unknown[] = [];
  let offers: unknown[] = [];
  let published: { id?: string; expectedRevision?: number; rules: { mode: string } } | undefined;
  app = mountSiteApp("#app", async (url, init) => {
    const route = String(url).split("/").pop();
    switch (route) {
      case "info":
        return Response.json({ deploymentMode: "standalone", databaseEngines: [] });
      case "me":
        return Response.json({
          user: { id: "seller", email: "seller@example.test" },
          csrfToken: "seller-csrf",
          tenants: [tenant],
        });
      case "overview":
        return Response.json({
          tenant,
          products: [...products, ...Array.from({ length: 7 }, (_, index) => ({
            id: `extra-${index}`, name: `Extra ${index}`, plans: [],
          }))],
          licenses: [], releases: [],
          metrics: {
            licenses: {}, installations: {}, seats: { used: 0, allowance: 0 },
            releases: {}, storage: { usedBytes: 0, reservedBytes: 0, limitBytes: 1024 },
            downloads: {}, payments: [],
          },
        });
      case "prices":
        return Response.json({
          prices: [{ id: "price_starter_pack", interval: "lifetime", productName: "Starter Pack", nickname: null, unit_amount: 1200, currency: "usd" }],
        });
      case "keys":
        return Response.json({ keys: [] });
      case "bundle-collections": {
        const data = JSON.parse(String(init?.body));
        collections = [{ ...data, id: "col-games", revision: (data.expectedRevision ?? 0) + 1 }];
        return Response.json({ ok: true });
      }
      case "bundle-offers":
        if (init?.method === "POST") {
          assert.equal(new Headers(init.headers).get("X-CSRF-Token"), "seller-csrf");
          published = JSON.parse(String(init.body));
          offers = [{ ...published, id: "offer-starter", revision: (published?.expectedRevision ?? 0) + 1, unitAmount: 1200, currency: "usd" }];
        }
        return Response.json({ offers, collections });
      default:
        throw new Error(`Unexpected request to ${url}`);
    }
  });
  await flush();
  element<HTMLButtonElement>("#seller-nav-bundles").click();
  await flush();
  await click("New collection");
  await click("Cancel");
  await click("New collection");
  await input("#bundle-collection-name", "Core products");
  await click("New offer");
  assert.equal(element<HTMLInputElement>("#bundle-collection-name").value, "Core products");
  const collectionSearch = '.bundle-collection-form input[type="search"]';
  await input(collectionSearch, "no match");
  assert.equal(pressKey(collectionSearch, "Enter"), false, "Search must not save a collection");
  assert.match(element(".bundle-collection-form").textContent!, /No matches/);
  await input(collectionSearch, "product");
  element<HTMLInputElement>('[name="collection-products"][value="p-other"]').click();
  await flush();
  await input(collectionSearch, "publisher");
  element<HTMLInputElement>('[name="collection-products"][value="p-plugin"]').click();
  await submit(".bundle-collection-form");
  assert.deepEqual(collections, [{ name: "Core products", productIds: ["p-other", "p-plugin"], id: "col-games", revision: 1 }]);
  await click("Edit Core products");
  await input("#bundle-collection-name", "Starter products");
  await submit(".bundle-collection-form");
  assert.deepEqual(collections, [{ name: "Starter products", productIds: ["p-other", "p-plugin"], id: "col-games", expectedRevision: 1, revision: 2 }]);
  await click("New offer");
  await click("Cancel");
  await click("New offer");
  await input("#bundle-name", "Starter Pack");
  await input("#bundle-slug", "echo-starter");
  await input("#bundle-description", "Two products to get started.");
  await input("#bundle-price", "price_starter_pack");
  await click("Edit Starter products");
  assert.equal(element<HTMLInputElement>("#bundle-price").value, "price_starter_pack");
  await input("#bundle-pick-count", "2");
  await input("#bundle-allowance", "2");
  element<HTMLInputElement>('[name="offer-products"][value="p-plugin"]').click();
  await flush();
  element<HTMLInputElement>('[name="offer-products"][value="p-plugin"]').click();
  await flush();
  element<HTMLInputElement>('[name="offer-collections"][value="col-games"]').click();
  await flush();
  assert.match(element(".bundle-eligibility-preview").textContent!, /2 eligible products.*Other product.*Publisher plugin/s);
  // The browser activates the first submit button for Enter in a text field.
  element<HTMLButtonElement>('.bundle-offer-form button[type="submit"]').click();
  await flush();
  assert.match(element(".bundle-seller-list").textContent!, /Draft/);
  assert.equal(dom.document.querySelector(".bundle-share-link"), null);
  await click("Edit Starter Pack");
  await click("Archive");
  assert.equal(element<HTMLInputElement>("#bundle-name").value, "Starter Pack");
  await click("Publish offer");
  assert.deepEqual(published, {
    id: "offer-starter", expectedRevision: 1,
    name: "Starter Pack", slug: "echo-starter", description: "Two products to get started.", status: "published",
    stripePriceId: "price_starter_pack",
    rules: {
      mode: "choose", pickCount: 2, collectionIds: ["col-games"], productIds: [],
      excludedProductIds: [], siteAllowance: 2, productAllowances: [], groups: [],
    },
  });
  assert.match(element<HTMLAnchorElement>(".bundle-share-link").href, /\/t\/store\?bundle=echo-starter$/);
  await click("Edit Starter Pack");
  await input("#bundle-mode", "all", "change");
  element<HTMLInputElement>('[name="offer-exclusions"][value="p-other"]').click();
  await flush();
  await click("Add group");
  await click("Remove group");
  await click("Add group");
  await input("#bundle-group-0-name", "Plugin");
  await input("#bundle-group-0-min", "1");
  await input("#bundle-group-0-max", "1");
  element<HTMLInputElement>('[name="bundle-group-0-products"][value="p-plugin"]').click();
  await flush();
  await input("#bundle-allowance-p-plugin", "4");
  await input("#bundle-allowance-p-plugin", "");
  await input("#bundle-allowance-p-plugin", "3");
  const preview = element(".bundle-eligibility-preview").textContent!;
  assert.match(preview, /1 eligible product.*Publisher plugin.*Plugin · 1 eligible/s);
  assert.doesNotMatch(preview, /Other product/);
  await click("Save changes");
  assert.deepEqual(published, {
    id: "offer-starter", expectedRevision: 2,
    name: "Starter Pack", slug: "echo-starter", description: "Two products to get started.", status: "published",
    stripePriceId: "price_starter_pack",
    rules: {
      mode: "all", collectionIds: ["col-games"], productIds: [],
      excludedProductIds: ["p-other"], siteAllowance: 2,
      productAllowances: [{ productId: "p-plugin", siteAllowance: 3 }],
      groups: [{ name: "Plugin", min: 1, max: 1, productIds: ["p-plugin"], collectionIds: [] }],
    },
  });
  await click("Archive");
  assert.match(element(".bundle-seller-list").textContent!, /Archived/);
  assert.equal(dom.document.querySelector(".bundle-share-link"), null);
  await click("Edit Starter Pack");
  await click("Add group");
  [...dom.document.querySelectorAll("button")].filter((button) =>
    button.textContent?.trim() === "Remove group",
  ).at(-1)?.click();
  await flush();
  await input("#bundle-mode", "choose", "change");
  assert.equal(element<HTMLInputElement>("#bundle-pick-count").value, "2");
  await click("Save draft");
  assert.match(element(".bundle-seller-list").textContent!, /Draft/);
  await click("Edit Starter Pack");
  await input("#bundle-name", "Unsubmitted change");
  await click("Discard changes and reload");
  assert.ok(!dom.document.querySelector(".bundle-offer-form"));
  assert.match(element(".bundle-seller-list").textContent!, /Starter Pack/);
  await click("New offer");
  assert.equal(dom.document.querySelector('#bundle-prices [value="price_starter_pack"]'), null);
});

test("a sale link preselects the lifetime plan, fills its code, and renews the eligible license", async () => {
  const checkouts = await mountBuyer(
    "promo=+BF30+&plan=plugin-lifetime&renew=l-renew",
    [
      license({}),
      license({
        id: "l-lifetime",
        billing_status: "lifetime",
        paid_through: Date.UTC(9999, 0, 1),
        entitled: true,
      }),
    ],
  );
  assert.equal(element<HTMLInputElement>("#promotion-code").value, "BF30");
  assert.equal(
    element<HTMLInputElement>('input[name="plan"]:checked').value,
    "plugin-lifetime",
  );
  assert.match(
    element("#renewal-notice").textContent!,
    /Renewing existing license for Publisher plugin/,
  );
  assert.equal(dom.document.querySelector('input[value="default-plan"]'), null);
  assert.match(
    element('article[aria-labelledby="license-l-lifetime"] .status')
      .textContent!,
    /Lifetime/,
  );
  assert.doesNotMatch(dom.document.body.textContent!, /9999/);
  await input("#promotion-code", "  WINTER  ");
  await submit(".checkout-form");
  assert.deepEqual(checkouts, [
    {
      planId: "plugin-lifetime",
      email: "buyer@example.test",
      uiMode: "elements",
      promotionCode: "WINTER",
      renewLicenseId: "l-renew",
    },
  ]);
  assert.match(
    element(".order-summary").textContent!,
    /One-time purchase\. No recurring renewal\./,
  );
  assert.doesNotMatch(
    element(".order-summary").textContent!,
    /Manage or cancel/,
  );
});

test("invalid plan and suspended renewal links fall back, and canceling an upgrade removes the renewal payload", async () => {
  const checkouts = await mountBuyer(
    "plan=unknown&renew=l-suspended",
    [
      license({ id: "l-suspended", suspended: true }),
      license({ provenance: "complimentary", entitled: true }),
    ],
    true,
  );
  assert.equal(
    element<HTMLInputElement>('input[name="plan"]:checked').value,
    "default-plan",
  );
  assert.equal(dom.document.querySelector("#renewal-notice"), null);
  assert.equal(element<HTMLInputElement>("#promotion-code").required, false);
  await click("Upgrade to paid");
  assert.equal(
    element<HTMLInputElement>('input[name="plan"]:checked').value,
    "plugin-annual",
  );
  await click("Cancel renewal");
  await input("#promotion-code", "   ");
  await submit(".checkout-form");
  assert.deepEqual(checkouts, [
    {
      planId: "plugin-annual",
      email: "buyer@example.test",
      uiMode: "elements",
    },
  ]);
});

const mountPanel = async (page: string, fetcher: typeof fetch, onExpired?: () => void, includePlans = false) => {
  reset("/app/seller");
  const meta = dom.document.createElement("meta");
  meta.name = "entitle-app-base";
  meta.content = "/app";
  dom.document.head.append(meta);
  const api = new ApiClient(fetcher, "/seller");
  api.csrfToken = "seller-csrf";
  app = createApp({
    render: () =>
      h(SellerFeaturePanel, {
        page,
        tenantSlug: "store",
        api,
        platform: api,
        hosted: false,
        products: includePlans ? products : [],
        confirm: () => {},
        ...(onExpired ? { onExpired } : {}),
      }),
  });
  app.mount("#app");
  await flush();
};

test("commerce saves an explicit disabled promo setting and copies a mounted sale link", async () => {
  const writes: unknown[] = [];
  const clipboard: string[] = [];
  Object.defineProperty(dom.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        clipboard.push(value);
      },
    },
  });
  await mountPanel("commerce", async (url, init) => {
    if (init?.method === "PUT") {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({});
    }
    if (String(url).endsWith("/promotions")) {
      const promo = {
        active: true,
        percentOff: 30,
        amountOff: null,
        currency: null,
        duration: "once",
        timesRedeemed: 2,
        maxRedemptions: 10,
        expiresAt: null,
      };
      return Response.json({
        localMode: false,
        promotions: [
          { ...promo, id: "a", code: "BF+30" },
          { ...promo, id: "b", code: "OLD", active: false },
          { ...promo, id: "c", code: "SAVE-11", percentOff: null, amountOff: 1100, currency: "usd", maxRedemptions: null },
          { ...promo, id: "d", code: "DETAILS-UNAVAILABLE", percentOff: null },
        ],
      });
    }
    return Response.json({ settings: { allowPromotionCodes: true } });
  });
  const setting = element<HTMLInputElement>("#allowPromotionCodes");
  assert.equal(setting.checked, true);
  setting.click();
  await submit("#tax-settings");
  assert.deepEqual(writes, [{ allowPromotionCodes: false }]);
  await click("Load promotion codes");
  assert.match(
    dom.document.body.textContent!,
    /BF\+30 · 30% off.*2 of 10 redeemed/,
  );
  assert.doesNotMatch(dom.document.body.textContent!, /OLD/);
  assert.match(dom.document.body.textContent!, /SAVE-11 · USD\s*11\.00 off.*2 redeemed/);
  assert.match(dom.document.body.textContent!, /DETAILS-UNAVAILABLE · Discount/);
  await click("Copy sale link");
  assert.deepEqual(clipboard, [
    "https://entitle.example.test/app/t/store?promo=BF%2B30",
  ]);
});

test("promotion listings distinguish an outage, an empty account, and expired seller access", async () => {
  let status = 503;
  let expired = false;
  const getCommerce: typeof fetch = async (url) =>
    String(url).endsWith("/promotions")
      ? status === 200
        ? Response.json({ promotions: [], localMode: false })
        : Response.json({ error: { message: "Promotion listing failed." } }, { status })
      : Response.json({ settings: { allowPromotionCodes: true } });
  await mountPanel("commerce", getCommerce);
  await click("Load promotion codes");
  assert.match(dom.document.body.textContent!, /Promotion codes are unavailable/);
  status = 200;
  await click("Load promotion codes");
  assert.match(dom.document.body.textContent!, /No active promotion codes/);
  app?.unmount();
  status = 401;
  await mountPanel("commerce", getCommerce, () => { expired = true; });
  await click("Load promotion codes");
  assert.equal(expired, true);
  assert.doesNotMatch(dom.document.body.textContent!, /No active promotion codes/);
});

test("operations handles unavailable analytics and renders currency and product figures after a retry", async () => {
  let loads = 0;
  await mountPanel("operations", async (url) => {
    if (String(url).endsWith("/analytics")) {
      if (++loads === 1) return Response.json({}, { status: 404 });
      return Response.json({
        generatedAt: Date.now(),
        recurringByCurrency: [
          {
            currency: "jpy",
            mrrMinor: "500",
            arrMinor: "6000",
            activeSubscriptions: 1,
          },
          {
            currency: "kwd",
            mrrMinor: "1020",
            arrMinor: "12240",
            activeSubscriptions: 1,
          },
          {
            currency: "usd",
            mrrMinor: "900719925474099301",
            arrMinor: "10808639105689191612",
            activeSubscriptions: 1,
          },
        ],
        retention: {
          activeSubscriptions: 2,
          canceledPendingExpiry: 3,
          expiredLicenses: 4,
          expiringIn30Days: 5,
          lifetimeLicenses: 6,
          complimentaryActive: 7,
        },
        byProduct: [
          {
            productId: "p-plugin",
            productName: "Publisher plugin",
            activeLicenses: 3,
            expiredLicenses: 4,
            lifetimeLicenses: 2,
            activeInstallations: 5,
            seatsUsed: 4,
            seatAllowance: 8,
          },
        ],
      });
    }
    return Response.json({
      summary: {},
      settings: {},
      alerts: [],
      notifications: [],
      features: {},
    });
  });
  await click("Load revenue and retention");
  assert.match(
    dom.document.body.textContent!,
    /Revenue and retention data is unavailable/,
  );
  assert.match(dom.document.body.textContent!, /Basic health/);
  await click("Load revenue and retention");
  assert.match(dom.document.body.textContent!, /MRR · JPYJPY\s+500/);
  assert.match(dom.document.body.textContent!, /ARR · KWDKWD\s+12\.240/);
  assert.match(
    dom.document.body.textContent!,
    /USD\s+9,007,199,254,740,993\.01/,
  );
  assert.match(dom.document.body.textContent!, /Lifetime licenses6/);
  assert.match(element("table tbody").textContent!, /Publisher plugin.*4 of 8/);
});

test("seller license filters, CSV export, and inline edits use the selected workspace and license", async (t) => {
  reset("/seller");
  const downloads: string[] = [];
  t.mock.method(
    dom.HTMLAnchorElement.prototype,
    "click",
    function (this: HTMLAnchorElement) {
      downloads.push(this.download);
    },
  );
  const tenant = {
    id: "store",
    slug: "store",
    name: "Example Store",
    stripe_status: "connected",
  };
  const base = {
    ...license({}),
    customer_email: "buyer@example.test",
    provenance: "paid",
    internal_note: "Original note",
  };
  const expires = Date.now() + 2 * 86400000;
  const licenses = [
    { ...base, id: "l-canceled" },
    {
      ...base,
      id: "l-life",
      billing_status: "lifetime",
      paid_through: Date.UTC(9999, 0, 1),
    },
    {
      ...base,
      id: "l-comp",
      provenance: "complimentary",
      billing_status: "active",
      expires_at: expires,
    },
    {
      ...base,
      id: "l-pending",
      provenance: "complimentary",
      billing_status: "",
      expires_at: null,
      internal_note: null,
    },
  ];
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  app = mountSiteApp("#app", async (url, init) => {
    requests.push({ url: String(url), init });
    switch (
      new URL(String(url), dom.location.origin).pathname.split("/").pop()
    ) {
      case "info":
        return Response.json({
          deploymentMode: "standalone",
          databaseEngines: [],
        });
      case "me":
        return Response.json({
          user: { email: "seller@example.test" },
          csrfToken: "seller-csrf",
          tenants: [tenant],
        });
      case "overview":
        return Response.json({
          tenant,
          products,
          licenses,
          releases: [],
          metrics: {
            licenses: {},
            installations: {},
            seats: { used: 0, allowance: 1 },
            releases: {},
            storage: { usedBytes: 0, reservedBytes: 0, limitBytes: 1024 },
            downloads: {},
            payments: [],
          },
        });
      case "prices":
        return Response.json({
          prices: [
            {
              id: "price_lifetime",
              interval: "lifetime",
              productName: "Publisher plugin",
              nickname: "Lifetime",
              unit_amount: 29900,
              currency: "usd",
            },
          ],
        });
      case "keys":
        return Response.json({ keys: [] });
      case "export":
        return new Response("license\nl-comp\n", {
          headers: { "Content-Type": "text/csv" },
        });
      case "l-comp":
      case "l-canceled":
        return Response.json({ ok: true });
      default:
        throw Error(`Unexpected request to ${url}`);
    }
  });
  await flush();
  element<HTMLButtonElement>("#seller-nav-licenses").click();
  await flush();
  const ids = () =>
    [...dom.document.querySelectorAll("[data-license-id]")].map((row) =>
      row.getAttribute("data-license-id"),
    );
  await input("#license-access", "lifetime", "change");
  assert.deepEqual(ids(), ["l-life"]);
  assert.match(element(".license-expiry").textContent!, /Lifetime/);
  assert.doesNotMatch(element(".license-expiry").textContent!, /9999/);
  await input("#license-access", "canceled", "change");
  assert.deepEqual(ids(), ["l-canceled"]);
  await click("Edit");
  assert.equal(
    element<HTMLInputElement>("#edit-license-note").value,
    "Original note",
  );
  assert.equal(dom.document.querySelector("#edit-license-expiry"), null);
  assert.match(
    element("#license-edit").textContent!,
    /Stripe manages expiration/,
  );
  await input("#edit-license-note", "");
  await submit("#license-edit");
  const paidEdit = requests.find((call) => call.init?.method === "PATCH");
  assert.deepEqual(JSON.parse(String(paidEdit?.init?.body)), {
    internalNote: "",
  });
  assert.equal(
    new Headers(paidEdit?.init?.headers).get("X-CSRF-Token"),
    "seller-csrf",
  );
  await input("#license-access", "pending", "change");
  assert.deepEqual(ids(), ["l-pending"]);
  await click("Edit");
  assert.equal(element<HTMLInputElement>("#edit-license-note").value, "");
  assert.equal(element<HTMLInputElement>("#edit-license-expiry").value, "");
  await click("Cancel edit");
  assert.equal(dom.document.querySelector("#license-edit"), null);

  await input("#license-access", "expiring", "change");
  assert.deepEqual(ids(), ["l-comp"]);
  await input("#license-product", "p-plugin", "change");
  await input("#license-type", "complimentary", "change");
  await input("#license-search", "  buyer@example.test  ");
  await click("Export CSV");
  const csv = requests.find((call) => call.url.includes("/licenses/export"));
  assert.ok(csv);
  const exported = new URL(csv.url, dom.location.origin);
  assert.equal(
    exported.pathname,
    "/api/v1/tenants/store/seller/licenses/export",
  );
  assert.deepEqual(Object.fromEntries(exported.searchParams), {
    format: "csv",
    productId: "p-plugin",
    provenance: "complimentary",
    status: "expiring",
    q: "buyer@example.test",
  });
  assert.equal(csv.init?.credentials, "same-origin");
  assert.deepEqual(downloads, ["store-licenses.csv"]);

  await click("Edit");
  await input("#edit-license-note", "Support extension");
  await input("#edit-license-allowance", "2.5");
  await submit("#license-edit");
  assert.match(dom.document.body.textContent!, /installation allowance from 1 to 100000/);
  assert.equal(requests.filter((call) => call.init?.method === "PATCH").length, 1);
  await input("#edit-license-allowance", "7");
  const newExpiration = "2035-05-02T09:30";
  await input("#edit-license-expiry", newExpiration);
  await submit("#license-edit");
  const complimentaryEdit = requests.find((call) =>
    call.url.endsWith("/licenses/l-comp"),
  );
  assert.deepEqual(JSON.parse(String(complimentaryEdit?.init?.body)), {
    internalNote: "Support extension",
    siteAllowance: 7,
    expiresAt: new Date(newExpiration).getTime(),
  });
  assert.equal(dom.document.querySelector("#license-edit"), null);
  element<HTMLInputElement>("#include-paid-plan").click();
  await flush();
  assert.match(element('select[id="price-id"]').textContent!, /\$299 one-time/);
});

test("regional plan shows a clear standard price fallback and never stacks a prefilled promo", async () => {
  const checkouts = await mountBuyer("promo=SALE", [], true, { offers: [], standaloneProducts: [{
    id: "p", name: "Plugin", plans: [{ id: "plan", name: "Annual", site_allowance: 1,
      unit_amount: 349900, currency: "inr", billing_interval: "year",
      regional: { country: "IN", revision: "regional", standardAmount: 9900, standardCurrency: "usd" } }],
  }] });
  assert.match(element(".regional-choice").textContent!, /India/);
  assert.match(element(".plan-price").textContent!, /3,499/);
  assert.equal(dom.document.querySelector("#promotion-code"), null);
  const toggle = element<HTMLInputElement>("#regional-price");
  toggle.click();
  await flush();
  assert.match(element(".plan-price").textContent!, /\$99/);
  assert.equal(element<HTMLInputElement>("#promotion-code").value, "SALE");
  toggle.click();
  await input("#checkout-email", "buyer@example.test");
  await submit(".checkout-form");
  assert.deepEqual(checkouts, [{ planId: "plan", email: "buyer@example.test", uiMode: "elements", regionalQuote: "regional" }]);
});

test("seller can opt in, preview, and cap regional prices", async () => {
  const writes: unknown[] = [];
  const regionalPricing = { enabled: false, maxDiscount: 60, products: {}, countries: {}, minimums: {} };
  await mountPanel("commerce", async (_url, init) => {
    if (init?.method === "PUT") writes.push(JSON.parse(String(init.body)));
    return Response.json({ settings: { regionalPricing }, regionalRouting: init?.method !== "PUT",
      regions: [{ regional_country: "IN", payments: 1, paid: 349900, currency: "inr", refunded: 0, reviews: 1 }],
      reviewPayments: [{ regional_country: "IN", invoice_id: "in_review" }] });
  }, undefined, true);
  assert.match(element(".regional-preview").textContent!, /India/);
  assert.match(element("#regional-settings").textContent!, /in_review/);
  assert.match(element(".regional-preview").textContent!, /Publisher plugin/);
  element<HTMLInputElement>(".regional-settings > .feature-checkbox input:not(#regional-enabled)").click();
  await flush();
  await input(".regional-settings > .regional-settings input[type=number]", "85");
  assert.match(element(".regional-preview").textContent!, /10,199/);
  await click("Reset India");
  element<HTMLInputElement>("#regional-enabled").click();
  await input("#regional-settings input[type=number]", "40");
  await submit("#tax-settings");
  assert.match(element("#regional-settings").textContent!, /Buyers see standard prices/);
  assert.deepEqual(writes, [{ regionalPricing: { ...regionalPricing, enabled: true, maxDiscount: 40 } }]);
});

test("URL affiliate parameters prefer affiliate over ref and fall back cleanly when invalid or mismatched", async () => {
  for (const [query, code, message, status] of [
    ["ref=producthunt", "affiliate_code_not_found", "Not found", 404],
    ["ref=OTHERPROD", "affiliate_code_product_mismatch", "Wrong product", 409],
    ["ref=EXPIREDLINK", "invalid_promotion_code", "Expired promo", 400],
    ["ref=FREELINK", "zero_amount_promotion", "Zero total promo", 409],
  ] as const) {
    app?.unmount();
    const checkouts = await mountBuyer(query, [], true, {
      offers: [],
      checkout: (body) =>
        body.affiliateCode
          ? Response.json({ error: { code, message } }, { status })
          : undefined,
    });
    await input("#checkout-email", "buyer@example.test");
    await submit(".checkout-form");
    await flush();
    assert.equal(checkouts.length, 2);
    assert.equal((checkouts[0] as Record<string, unknown>).affiliateCode, query.split("=")[1]);
    assert.equal("affiliateCode" in (checkouts[1] as Record<string, unknown>), false);
    assert.ok(dom.document.querySelector("#stripe-payment"));
    assert.equal(dom.document.querySelector(".error-banner"), null);
  }

  app?.unmount();
  const preferred = await mountBuyer("ref=producthunt&affiliate=PARTNER1", [], true, { offers: [] });
  await input("#checkout-email", "buyer@example.test");
  await submit(".checkout-form");
  assert.equal(preferred.length, 1);
  assert.equal((preferred[0] as Record<string, unknown>).affiliateCode, "PARTNER1");
  assert.ok(dom.document.querySelector("#stripe-payment"));

  // When ?affiliate= is unknown, fall back to ?ref= before dropping attribution.
  app?.unmount();
  const dualFallback = await mountBuyer("affiliate=UNKNOWN&ref=PARTNER2", [], true, {
    offers: [],
    checkout: (body) =>
      body.affiliateCode === "UNKNOWN"
        ? Response.json({ error: { code: "affiliate_code_not_found", message: "Not found" } }, { status: 404 })
        : undefined,
  });
  await input("#checkout-email", "buyer@example.test");
  await submit(".checkout-form");
  await flush();
  assert.equal(dualFallback.length, 2);
  assert.equal((dualFallback[0] as Record<string, unknown>).affiliateCode, "UNKNOWN");
  assert.equal((dualFallback[1] as Record<string, unknown>).affiliateCode, "PARTNER2");
  assert.ok(dom.document.querySelector("#stripe-payment"));
  assert.equal(dom.document.querySelector(".error-banner"), null);

  // Bundle checkout forwards affiliate codes and falls back cleanly on unknown codes without colliding requestId.
  const bundleOffer = {
    id: "offer-aff",
    slug: "starter-bundle",
    name: "Starter Bundle",
    description: "Two plugins",
    revision: "rev-1",
    unitAmount: 19900,
    currency: "usd",
    mode: "all",
    count: 2,
    products: [
      { id: "p-other", name: "Other product", siteAllowance: 1 },
      { id: "p-plugin", name: "Publisher plugin", siteAllowance: 1 },
    ],
    groups: [{ name: "Included", productIds: ["p-other", "p-plugin"], min: 2, max: 2 }],
  };
  app?.unmount();
  const bundleCheckouts = await mountBuyer("affiliate=BADCODE&ref=BUNDLE20", [], true, {
    offers: [bundleOffer],
    standaloneProducts: [],
    checkout: (body) =>
      body.affiliateCode === "BADCODE"
        ? Response.json({ error: { code: "affiliate_code_not_found", message: "Not found" } }, { status: 404 })
        : undefined,
  });
  await input("#bundle-checkout-email", "buyer@example.test");
  await submit(".bundle-checkout-form");
  await flush();
  assert.equal(bundleCheckouts.length, 2);
  assert.equal((bundleCheckouts[0] as Record<string, unknown>).affiliateCode, "BADCODE");
  assert.equal((bundleCheckouts[1] as Record<string, unknown>).affiliateCode, "BUNDLE20");
  assert.notEqual(
    (bundleCheckouts[0] as Record<string, unknown>).requestId,
    (bundleCheckouts[1] as Record<string, unknown>).requestId,
  );
  assert.ok(dom.document.querySelector("#stripe-payment"));
  assert.equal(dom.document.querySelector(".error-banner"), null);

  app?.unmount();
  const invalidTypedPromo = await mountBuyer("affiliate=PARTNER1&promo=BADPROMO", [], true, {
    offers: [],
    checkout: () =>
      Response.json({ error: { code: "invalid_promotion_code", message: "Unknown promotion code." } }, { status: 400 }),
  });
  await input("#checkout-email", "buyer@example.test");
  await submit(".checkout-form");
  assert.equal(invalidTypedPromo.length, 1);
  assert.equal((invalidTypedPromo[0] as Record<string, unknown>).promotionCode, "BADPROMO");
  assert.equal(dom.document.querySelector("#stripe-payment"), null);
  assert.match(element(".error-banner").textContent!, /Unknown promotion code/);
});
