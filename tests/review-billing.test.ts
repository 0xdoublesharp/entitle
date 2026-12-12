import { primaryTenant } from "./helpers/tenant.ts";
import test, { before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { migrate, reset, type Plan } from "../src/db.ts";
import { isolatedDatabase } from "./helpers/database.ts";
import {
  Billing,
  reconciliationLockId,
  type BillingSnapshot,
} from "../src/billing.ts";
import { Licenses } from "../src/licensing.ts";
import { StripeBilling } from "../src/stripe.ts";
import { loadConfig } from "../src/config.ts";
import { randomUUID } from "node:crypto";
import { hash } from "../src/crypto.ts";
import { buildApp } from "../src/app.ts";
import { InMemoryArtifactStore } from "../src/storage.ts";

const root = await mkdtemp(
  "/Volumes/Scratch/entitle/tmp/review-billing-",
);
const { db, close } = await isolatedDatabase(process.env.TEST_DATABASE_URL ?? `sqlite:${root}/db`);
const secret = "74".repeat(32);
const licenses = new Licenses(db, secret, [], primaryTenant);
const plan: Plan = {
  tenant_id: "primary",
  id: "plan",
  product_id: "product",
  name: "Plan",
  site_allowance: 1,
  stripe_price_id: "price",
};
const config = loadConfig({ DEPLOYMENT_MODE: "hosted",
  APP_SECRET: secret,
  OPERATOR_TOKEN: "review-operator-token".repeat(3),
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function snapshot(overrides: Partial<BillingSnapshot> = {}): BillingSnapshot {
  return {
    subscriptionId: "sub",
    customerId: "cus",
    email: "owner@example.test",
    billingStatus: "active",
    suspended: false,
    fullyRefunded: false,
    grants: [
      {
        id: "grant",
        invoiceId: "invoice",
        priceId: "price",
        periodStart: Date.now() - 1000,
        periodEnd: Date.now() + 86400000,
        paidAt: Date.now(),
        settled: true,
      },
    ],
    ...overrides,
  };
}
async function promptly<T>(promise: Promise<T>) {
  return Promise.race([promise.then(() => true), delay(250).then(() => false)]);
}
before(async () => {
  await migrate(db);
});
beforeEach(async () => {
  await reset(db);
  await db("products").insert({
    tenant_id: "primary",
    id: "product",
    slug: "product",
    name: "Product",
  });
  await db("plans").insert(plan);
});

test("interactive issuance returns capacity errors while a worker defers the same job", async () => {
  const billing = new Billing(db, licenses, { snapshot: async () => snapshot() });
  await db("tenants").where({ id: "primary" }).update({ exempt: 0, trial_ends_at: 0, paid_through: 0 });
  await assert.rejects(billing.reconcile("sub"), { status: 403, code: "tenant_capacity" });
  await db("tenants").where({ id: "primary" }).update({ suspended: 1 });
  await assert.rejects(billing.reconcile("sub"), { status: 403, code: "tenant_suspended" });
  await billing.enqueueReconcile(["sub"]);
  await billing.run(async () => null, { maxRequests: 2, budgetMs: 2000 });
  const job = await db("work").first();
  assert.equal(job.state, "pending");
  assert.equal(job.attempts, 0);
  assert.ok(Number(job.available_at) > Date.now() + 50000);
});

test("replaying a long payment history batches SQL and preserves the original grants and key", async (t) => {
  const history = snapshot();
  const count = 40;
  const grant = history.grants[0]!;
  history.grants = Array.from({ length: count }, (_, index) => ({
    ...grant,
    id: `grant_${index}`,
    invoiceId: `invoice_${index}`,
    periodStart: grant.periodStart + index,
    periodEnd: grant.periodEnd + index,
  }));
  history.invoices = history.grants.map(({ invoiceId }) => ({
    invoiceId, currency: "usd", paidMinor: 1000, refundedMinor: 0,
  }));
  // A repeated invoice on adjacent pages must keep the latest observation,
  // even on PostgreSQL, which rejects a double update in a single upsert.
  history.invoices.unshift({ ...history.invoices[0]!, paidMinor: 500 });
  const billing = new Billing(db, licenses, { snapshot: async () => history });
  await billing.reconcile("sub");
  const grants = await db("grants").orderBy("id");
  const metrics = await db("invoice_metrics").orderBy("invoice_id");
  assert.equal(grants.length, count);
  assert.equal(metrics.length, count);
  assert.equal(Number(metrics[0].paid_minor), 1000);
  let queries = 0;
  const countQuery = () => { queries++; };
  db.on("query", countQuery);
  try {
    await billing.reconcile("sub");
  } finally {
    db.removeListener("query", countQuery);
  }
  assert.deepEqual(await db("grants").orderBy("id"), grants);
  assert.deepEqual(await db("invoice_metrics").orderBy("invoice_id"), metrics);
  assert.equal((await db("emails")).length, 1);
  t.diagnostic(`${queries} SQL statements for ${count} replayed invoices`);
  assert.ok(queries < count, "the worker must avoid one query per historical invoice");
});

test("an unrelated publisher catalog cannot exhaust the worker's record budget for one paid plan", async () => {
  await db("plans").insert(Array.from({ length: 20 }, (_, i) => ({
    ...plan, id: `other_${i}`, stripe_price_id: `unused_${i}`,
  })));
  const billing = new Billing(db, licenses, { snapshot: async () => snapshot() });
  await billing.enqueueReconcile(["sub"]);
  await billing.run(async () => null, { maxApplyRecords: 10 });
  assert.equal((await db("work").first()).state, "sent");
  assert.equal((await db("licenses").first()).plan_id, plan.id);
});
after(async () => {
  await close();
  await rm(root, { recursive: true, force: true });
});

test("a new paid webhook reaches the next worker turn ahead of a scheduled backlog", async () => {
  const snapshots: string[] = [];
  const billing = new Billing(db, licenses, {
    snapshot: async (subscriptionId) => {
      snapshots.push(subscriptionId);
      return snapshot({ subscriptionId, ...(subscriptionId === "sub_new" ? {} : { grants: [] }) });
    },
  });
  const backlog = Array.from({ length: 80 }, (_, i) => `one_time:cs_test_old_${i}`);
  await billing.enqueueReconcile(backlog);
  await db("work").update({ created_at: Date.now() - 60000 });
  const event = {
    id: "evt_paid", type: "invoice.paid",
    data: { object: { id: "in_paid", customer: "cus" } },
  };
  await billing.receive(event);
  await billing.run(async () => "sub_new", { maxRequests: 1 });
  assert.deepEqual(snapshots, ["sub_new"]);
  assert.ok((await db("billing_events").where({ id: event.id }).first()).processed_at);
  assert.equal((await db("licenses").first()).subscription_id, "sub_new");
  assert.equal((await db("work").where({ kind: "reconcile", state: "pending" })).length, backlog.length);

  // An event waiting on backoff must not stop scheduled work from progressing.
  await billing.receive({ ...event, id: "evt_delayed" });
  await db("work").where({ id: "evt_delayed" }).update({ available_at: Date.now() + 60000 });
  await billing.run(async () => "sub_new", { maxRequests: 1 });
  assert.equal((await db("work").where({ kind: "reconcile", state: "sent" })).length, 1);
  assert.equal((await db("work").where({ id: "evt_delayed" }).first()).attempts, 0);
});

test("deferred purchases cannot starve scheduled refunds or newer provider events across worker turns", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const visits: string[] = [];
  const worker = () => new Billing(db, licenses, {
    snapshot: async (subscriptionId) => {
      visits.push(subscriptionId);
      return snapshot({ subscriptionId, fullyRefunded: subscriptionId === "sub_existing" });
    },
  });
  await new Billing(db, licenses, { snapshot: async () => snapshot({ subscriptionId: "sub_existing" }) })
    .reconcile("sub_existing");
  await db("tenants").where({ id: "primary" }).update({ suspended: 1 });
  await worker().enqueueReconcile(["sub_existing"]);
  const receive = (id: string) => worker().receive({
    id, type: "invoice.paid", data: { object: { id: `in_${id}`, customer: "cus" } },
  });
  const turn = () => worker().run(async (event) => event.id, { maxRequests: 1 });
  // Each turn is far enough apart for earlier holds to become ready again.
  // A worker restart must not lose the seller's place in the rotation.
  for (let i = 0; i < 6; i++) {
    now++;
    await receive(`evt_held_${i}`);
  }
  for (let i = 0; i < 4; i++) {
    await turn();
    now += 61000;
  }
  assert.equal((await db("licenses").first()).refund_revoked, 1);
  assert.deepEqual(visits, ["evt_held_0", "evt_held_1", "evt_held_2", "sub_existing"]);
  assert.equal((await db("work").where({ kind: "stripe_event", state: "pending", attempts: 0 })).length, 6);
  await receive("evt_later");
  for (let i = 0; i < 7; i++) {
    await turn();
    now += 61000;
  }
  assert.ok(visits.includes("evt_later"), "repeated holds should rejoin the queue when their delay expires");
});

test("scheduling a large reconciliation pass batches SQL and respects existing leases, retries, and holds", async (t) => {
  const billing = new Billing(db, licenses, { snapshot: async () => snapshot() });
  const ids = Array.from({ length: 180 }, (_, i) => `one_time:cs_test_batch_${i}`);
  const schedule = () => billing.enqueueReconcile([...ids, ...ids]);
  let queries = 0, maxBindings = 0;
  const count = (query: { bindings?: unknown[] }) => {
    queries++;
    maxBindings = Math.max(maxBindings, query.bindings?.length ?? 0);
  };
  db.on("query", count);
  try {
    await schedule();
  } finally {
    db.removeListener("query", count);
  }
  t.diagnostic(`${queries} SQL statements to schedule ${ids.length} jobs, at most ${maxBindings} bindings`);
  assert.ok(queries < 30, "scheduler must avoid per-job transactions");
  assert.ok(maxBindings <= 999, "each statement must fit the conservative SQLite bind limit");
  const jobs = await db("work").orderBy("id");
  assert.equal(jobs.length, ids.length);
  const protectedIds = jobs.slice(0, 3).map((job) => job.id);
  const future = Date.now() + 60000;
  await db("work").where({ id: protectedIds[0] }).update({ attempts: 2, available_at: future });
  await db("work").where({ id: protectedIds[1] }).update({ state: "running", lease_owner: "worker", lease_until: future });
  await db("work").where({ id: protectedIds[2] }).update({ state: "failed", last_error: "resource_limit" });
  const protectedJobs = () => db("work").whereIn("id", protectedIds).orderBy("id");
  const before = await protectedJobs();
  await db("work").whereNotIn("id", protectedIds).update({ state: "sent", attempts: 1 });
  await Promise.all([schedule(), billing.enqueueReconcile(ids.toReversed())]);
  assert.deepEqual(await protectedJobs(), before);
  assert.equal((await db("work").where({ state: "pending", attempts: 0 })).length, ids.length - 3);
});

test("concurrent scheduled passes reuse one pending job per subscription and rearm completed work", async () => {
  const billing = new Billing(db, licenses, {
    snapshot: async (subscriptionId) =>
      snapshot({ subscriptionId, grants: [] }),
  });
  const other = new Billing(db, licenses, billing.source);
  await Promise.all([
    billing.enqueueReconcile(["sub", "sub", "other"]),
    other.enqueueReconcile(["other", "sub"]),
    billing.enqueueReconcile(["sub"]),
  ]);
  const first = await db("work").orderBy("id");
  assert.equal(first.length, 2);
  assert.ok(first.every((job) => job.state === "pending"));
  await billing.run(async () => null);
  assert.ok((await db("work")).every((job) => job.state === "sent"));
  await billing.enqueueReconcile(["sub"]);
  assert.equal((await db("work")).length, 2);
  const pending = await db("work").where({ state: "pending" });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].attempts, 0);
  assert.equal(Number(pending[0].available_at), 0);
  assert.ok(first.some((job) => job.id === pending[0].id));
  await billing.run(async () => null);
  assert.ok((await db("work")).every((job) => job.state === "sent"));
  assert.equal((await db("licenses")).length, 0);
});

test("routine reconciliation scheduling preserves a failed resource-limit hold without executing provider work", async () => {
  let providerCalls = 0;
  const billing = new Billing(db, licenses, {
    snapshot: async (subscriptionId) => {
      providerCalls++;
      return snapshot({ subscriptionId, grants: [] });
    },
  });
  await billing.enqueueReconcile(["sub"]);
  await db("work").update({
    state: "failed",
    last_error: "resource_limit",
    attempts: 7,
    created_at: Date.now() - 4 * 86400000,
    available_at: Date.now() - 86400000,
  });
  const held = await db("work").first();
  for (let pass = 0; pass < 3; pass++) {
    await Promise.all([
      billing.enqueueReconcile(["sub", "sub"]),
      new Billing(db, licenses, billing.source).enqueueReconcile(["sub"]),
    ]);
  }
  assert.deepEqual(await db("work").first(), held,
    "routine scheduling must preserve the operator-held row, including payload and retry history");
  await billing.run(async () => null);
  assert.equal(providerCalls, 0);
  assert.deepEqual(await db("work").first(), held);
});

test("routine reconciliation scheduling still rearms ordinary failed jobs", async () => {
  let providerCalls = 0;
  const billing = new Billing(db, licenses, {
    snapshot: async (subscriptionId) => {
      providerCalls++;
      return snapshot({ subscriptionId, grants: [] });
    },
  });
  await billing.enqueueReconcile(["sub"]);
  await db("work").update({ state: "failed", last_error: "processing_failed", attempts: 3 });
  await billing.enqueueReconcile(["sub"]);
  const rearmed = await db("work").first();
  assert.equal(rearmed.state, "pending");
  assert.equal(rearmed.attempts, 0);
  assert.equal(rearmed.last_error, null);
  await billing.run(async () => null);
  assert.equal(providerCalls, 1);
  assert.equal((await db("work").first()).state, "sent");
});

test("an explicit authenticated retry releases a resource-limit hold and permits reconciliation", async () => {
  let providerCalls = 0;
  const billing = new Billing(db, licenses, {
    snapshot: async (subscriptionId) => {
      providerCalls++;
      return snapshot({ subscriptionId, grants: [] });
    },
  });
  await billing.enqueueReconcile(["sub"]);
  await db("work").update({
    state: "failed", last_error: "resource_limit", attempts: 7,
    created_at: Date.now() - 4 * 86400000,
  });
  const held = await db("work").first();
  const key = `DE-TK-${"R".repeat(43)}`;
  await db("tenant_api_keys").insert({
    id: randomUUID(), tenant_id: "primary", name: "Explicit job recovery",
    key_hash: hash(key), scopes: JSON.stringify(["billing:reconcile"]),
    display_prefix: key.slice(0, 14), created_at: Date.now(),
    expires_at: Date.now() + 60000, revoked_at: null, last_used_at: null,
  });
  const appConfig = {
    ...config, storage: `${root}/retry-storage`, staticDir: `${root}/retry-static`,
  };
  const app = await buildApp(appConfig, db, { send: async () => {} }, {
    store: new InMemoryArtifactStore(),
  });
  try {
    await app.ready();
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/tenants/primary/seller/jobs/work/${held.id}/retry`,
      headers: { authorization: `Bearer ${key}` },
      payload: {},
    });
    assert.equal(response.statusCode, 200, response.body);
    const released = await db("work").first();
    assert.equal(released.payload, held.payload);
    assert.equal(released.state, "pending");
    assert.equal(released.last_error, null);
    assert.equal(released.attempts, 0);
    assert.equal(Number(released.available_at), 0);
    assert.equal(Number(released.lease_until), 0);
    assert.equal(released.lease_owner, null);
    assert.ok(Number(released.created_at) > Number(held.created_at));
    assert.equal(providerCalls, 0);
    await billing.run(async () => null);
    assert.equal(providerCalls, 1);
    assert.equal((await db("work").first()).state, "sent");
  } finally {
    await app.close();
  }
});

test("scheduling during a running reconciliation preserves its live lease and does not create duplicate work", async () => {
  const entered = deferred<void>(),
    release = deferred<BillingSnapshot>();
  const billing = new Billing(db, licenses, {
    snapshot: async () => {
      entered.resolve();
      return release.promise;
    },
  });
  await billing.enqueueReconcile(["sub"]);
  const processing = billing.run(async () => null);
  await entered.promise;
  try {
    const running = await db("work").first();
    assert.equal(running.state, "running");
    await new Billing(db, licenses, billing.source).enqueueReconcile(["sub"]);
    const after = await db("work");
    assert.equal(after.length, 1);
    assert.equal(after[0].lease_owner, running.lease_owner);
    assert.equal(Number(after[0].lease_until), Number(running.lease_until));
    assert.equal(after[0].attempts, running.attempts);
  } finally {
    release.resolve(snapshot({ grants: [] }));
    await processing;
  }
  assert.equal((await db("work").first()).state, "sent");
});

test("Stripe snapshot waits never hold the only SQLite connection or block unrelated reads", async () => {
  const entered = deferred<void>(),
    release = deferred<BillingSnapshot>();
  const billing = new Billing(db, licenses, {
    snapshot: async () => {
      entered.resolve();
      return release.promise;
    },
  });
  const run = billing.reconcile("sub");
  await entered.promise;
  const query = db("licenses")
    .first()
    .then(() => undefined);
  try {
    assert.equal(
      await promptly(query),
      true,
      "an unrelated read must finish while Stripe is pending",
    );
  } finally {
    release.resolve(snapshot());
    await run;
    await query;
  }
});

test("a delayed old snapshot cannot overwrite a newer committed suspension across Billing instances", async () => {
  const entered = deferred<void>(),
    release = deferred<BillingSnapshot>();
  let calls = 0;
  const newer = snapshot({ suspended: true, billingStatus: "past_due" });
  const slow = new Billing(db, licenses, {
    snapshot: async () => {
      calls++;
      if (calls === 1) {
        entered.resolve();
        return release.promise;
      }
      return newer;
    },
  });
  const fast = new Billing(db, licenses, { snapshot: async () => newer });
  const olderRun = slow.reconcile("sub");
  await entered.promise;
  const newerRun = fast.reconcile("sub");
  try {
    assert.equal(
      await promptly(newerRun),
      true,
      "new reconciliation must finish independently of the slow provider call",
    );
  } finally {
    release.resolve(snapshot());
    await Promise.all([olderRun, newerRun]);
  }
  const license = await db("licenses").first();
  assert.equal(license.suspended, 1);
  assert.equal(license.billing_status, "past_due");
  assert.equal(
    calls,
    2,
    "stale snapshot must be fetched again after a revision conflict",
  );
  assert.equal((await db("licenses")).length, 1);
  assert.equal((await db("grants")).length, 1);
});

test("continuous billing revision changes fail retryably after a bounded number of fresh snapshots", async () => {
  let calls = 0;
  const billing = new Billing(db, licenses, {
    snapshot: async () => {
      calls++;
      await db("locks")
        .where({ id: reconciliationLockId("primary", "sub") })
        .increment("version", 1);
      return snapshot();
    },
  });
  await assert.rejects(billing.reconcile("sub"), {
    status: 409,
    code: "billing_changed",
  });
  assert.equal(calls, 8);
  assert.equal((await db("licenses")).length, 0);
});

test("Stripe customer creation never blocks unrelated reads and persists a stable identity before external work", async (t) => {
  const entered = deferred<void>(),
    release = deferred<void>();
  const source = new StripeBilling(db, config, primaryTenant);
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    active: true,
    type: "recurring",
    unit_amount: 1000,
    recurring: { interval: "year", interval_count: 1 },
  }));
  let idempotency = "";
  t.mock.method(
    source.stripe.customers,
    "create",
    async (_data: unknown, options: { idempotencyKey: string }) => {
      idempotency = options.idempotencyKey;
      entered.resolve();
      await release.promise;
      return { id: "cus_created" };
    },
  );
  t.mock.method(source.stripe.checkout.sessions, "create", async () => ({
    url: "https://checkout.stripe.test/session",
  }));
  const checkout = source.checkout(plan, "new@example.test");
  await entered.promise;
  const query = db("customers").where({ email: "new@example.test" }).first();
  let customer;
  try {
    assert.equal(
      await promptly(query),
      true,
      "customer HTTP must not hold the SQL connection",
    );
    customer = await query;
    assert.ok(customer);
    assert.equal(idempotency, `double-entitle-customer-primary-${customer.id}`);
    assert.equal(customer.stripe_id, null);
  } finally {
    release.resolve();
    await checkout;
    await query;
  }
  assert.equal(
    (await db("customers").where({ id: customer!.id }).first()).stripe_id,
    "cus_created",
  );
});

test("Stripe checkout session creation never blocks unrelated database reads", async (t) => {
  await db("customers").insert({
    tenant_id: "primary",
    id: "known",
    email: "owner@example.test",
    stripe_id: "cus_known",
  });
  const entered = deferred<void>(),
    release = deferred<void>();
  const source = new StripeBilling(db, config, primaryTenant);
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    active: true,
    type: "recurring",
    unit_amount: 1000,
    recurring: { interval: "year", interval_count: 1 },
  }));
  t.mock.method(source.stripe.checkout.sessions, "create", async () => {
    entered.resolve();
    await release.promise;
    return { url: "https://checkout.stripe.test/session" };
  });
  const checkout = source.checkout(plan, "owner@example.test", "known");
  await entered.promise;
  const query = db("licenses")
    .first()
    .then(() => undefined);
  try {
    assert.equal(
      await promptly(query),
      true,
      "checkout HTTP must not hold the SQL connection",
    );
  } finally {
    release.resolve();
    await checkout;
    await query;
  }
});

test("failed Stripe customer creation preserves the local identity and idempotency key for an authenticated retry", async (t) => {
  const source = new StripeBilling(db, config, primaryTenant);
  const keys: string[] = [];
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    active: true,
    type: "recurring",
    unit_amount: 1000,
    recurring: { interval: "year", interval_count: 1 },
  }));
  t.mock.method(
    source.stripe.customers,
    "create",
    async (_data: unknown, options: { idempotencyKey: string }) => {
      keys.push(options.idempotencyKey);
      if (keys.length === 1) throw Error("provider interrupted");
      return { id: "cus_created" };
    },
  );
  t.mock.method(source.stripe.checkout.sessions, "create", async () => ({
    url: "https://checkout.stripe.test/session",
  }));
  await assert.rejects(
    source.checkout(plan, "new@example.test"),
    /provider interrupted/,
  );
  const customer = await db("customers")
    .where({ email: "new@example.test" })
    .first();
  assert.ok(customer, "local identity must survive provider failure");
  await source.checkout(plan, "new@example.test", customer.id);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal((await db("customers")).length, 1);
  assert.equal((await db("licenses")).length, 0);
});

test("valid authenticated email conflicts are 409 while anonymous existing-customer checkout still requires login", async (t) => {
  await db("customers").insert({
    tenant_id: "primary",
    id: "owner",
    email: "owner@example.test",
    stripe_id: "cus_known",
  });
  const source = new StripeBilling(db, config, primaryTenant);
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    active: true,
    type: "recurring",
    unit_amount: 1000,
    recurring: { interval: "year", interval_count: 1 },
  }));
  await assert.rejects(source.checkout(plan, "owner@example.test", "another"), {
    status: 409,
    code: "checkout_identity_conflict",
  });
  await assert.rejects(source.checkout(plan, "owner@example.test"), {
    status: 401,
    code: "login_required",
  });
});

test("a buyer purchasing for a new address can retry only with its unpaid guest claim", async (t) => {
  const source = new StripeBilling(db, config, primaryTenant);
  await db("customers").insert({
    tenant_id: "primary", id: "owner", email: "owner@example.test", stripe_id: "cus_owner",
  });
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    active: true, type: "recurring", unit_amount: 1000,
    recurring: { interval: "year", interval_count: 1 },
  }));
  t.mock.method(source.stripe.customers, "create", async () => ({ id: "cus_new" }));
  const sessions = t.mock.method(source.stripe.checkout.sessions, "create", async () => ({
    url: "https://checkout.stripe.test/session",
  }));
  const email = "gift@example.test";
  let claim = "";
  await source.checkout(plan, email, "owner", "hosted", {
    issueGuestClaim: (id) => { claim = id; },
  });
  assert.ok(claim);
  await assert.rejects(source.checkout(plan, email, "owner"), { code: "checkout_identity_conflict" });
  const retry = () => source.checkout(plan, email, "owner", "hosted", { guestCustomerId: claim });
  await retry();
  await new Billing(db, licenses, {
    snapshot: async () => snapshot({ customerId: "cus_new", email }),
  }).reconcile("sub");
  await assert.rejects(retry(), { code: "checkout_identity_conflict" });
  assert.equal(sessions.mock.callCount(), 2);
});

test("an existing customer mapping must survive the provider price check before checkout", async (t) => {
  const source = new StripeBilling(db, config, primaryTenant);
  await db("customers").insert({
    tenant_id: "primary", id: "owner", email: "owner@example.test", stripe_id: "cus_owner",
  });
  t.mock.method(source.stripe.prices, "retrieve", async () => {
    await db("customers").where({ id: "owner" }).update({ stripe_id: null });
    return {
      active: true, type: "recurring", unit_amount: 1000,
      recurring: { interval: "year", interval_count: 1 },
    };
  });
  const sessions = t.mock.method(source.stripe.checkout.sessions, "create", async () => ({
    url: "https://checkout.stripe.test/session",
  }));
  await assert.rejects(source.checkout(plan, "owner@example.test", "owner"), {
    code: "billing_customer_conflict",
  });
  assert.equal(sessions.mock.callCount(), 0);
});

test("concurrent provider mapping changes fail closed without overwriting another Stripe identity", async (t) => {
  await db("customers").insert({
    tenant_id: "primary",
    id: "known",
    email: "owner@example.test",
    stripe_id: null,
  });
  const source = new StripeBilling(db, config, primaryTenant);
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    active: true,
    type: "recurring",
    unit_amount: 1000,
    recurring: { interval: "year", interval_count: 1 },
  }));
  t.mock.method(source.stripe.customers, "create", async () => {
    await db("customers")
      .where({ id: "known" })
      .update({ stripe_id: "cus_other" });
    return { id: "cus_created" };
  });
  const sessions = t.mock.method(
    source.stripe.checkout.sessions,
    "create",
    async () => ({ url: "https://checkout.stripe.test/session" }),
  );
  await assert.rejects(source.checkout(plan, "owner@example.test", "known"), {
    status: 409,
    code: "billing_customer_conflict",
  });
  assert.equal(
    (await db("customers").where({ id: "known" }).first()).stripe_id,
    "cus_other",
  );
  assert.equal(sessions.mock.callCount(), 0);
});

test("same-customer authenticated retries share the persisted provider identity and idempotency key", async (t) => {
  await db("customers").insert({
    tenant_id: "primary",
    id: "known",
    email: "owner@example.test",
    stripe_id: null,
  });
  const source = new StripeBilling(db, config, primaryTenant);
  const keys: string[] = [];
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    active: true,
    type: "recurring",
    unit_amount: 1000,
    recurring: { interval: "year", interval_count: 1 },
  }));
  const first = deferred<void>(),
    release = deferred<void>();
  t.mock.method(
    source.stripe.customers,
    "create",
    async (_data: unknown, options: { idempotencyKey: string }) => {
      keys.push(options.idempotencyKey);
      first.resolve();
      await release.promise;
      return { id: "cus_created" };
    },
  );
  t.mock.method(source.stripe.checkout.sessions, "create", async () => ({
    url: "https://checkout.stripe.test/session",
  }));
  const one = source.checkout(plan, "owner@example.test", "known");
  await first.promise;
  const two = source.checkout(plan, "owner@example.test", "known");
  release.resolve();
  await Promise.all([one, two]);
  assert.ok(keys.length >= 1);
  assert.ok(
    keys.every((key) => key === "double-entitle-customer-primary-known"),
  );
  assert.equal((await db("customers")).length, 1);
  assert.equal(
    (await db("customers").where({ id: "known" }).first()).stripe_id,
    "cus_created",
  );
});

test("a failed checkout session preserves the committed Stripe customer mapping for retry", async (t) => {
  const source = new StripeBilling(db, config, primaryTenant);
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    active: true,
    type: "recurring",
    unit_amount: 1000,
    recurring: { interval: "year", interval_count: 1 },
  }));
  const customers = t.mock.method(
    source.stripe.customers,
    "create",
    async () => ({ id: "cus_created" }),
  );
  let failSession = true;
  t.mock.method(source.stripe.checkout.sessions, "create", async () => {
    if (failSession) throw Error("session interrupted");
    return { url: "https://checkout.stripe.test/retry" };
  });
  await assert.rejects(
    source.checkout(plan, "new@example.test"),
    /session interrupted/,
  );
  const customer = await db("customers")
    .where({ email: "new@example.test" })
    .first();
  assert.equal(customer.stripe_id, "cus_created");
  failSession = false;
  assert.deepEqual(
    await source.checkout(plan, "new@example.test", customer.id),
    { url: "https://checkout.stripe.test/retry" },
  );
  assert.equal(customers.mock.callCount(), 1);
});

test("documented full-refund policy revokes the whole upgraded license and cannot be cleared by a later healthy snapshot", async () => {
  await db("plans").insert({
    tenant_id: "primary",
    id: "upgrade",
    product_id: "product",
    name: "Upgrade",
    site_allowance: 5,
    stripe_price_id: "price_upgrade",
  });
  const state = snapshot();
  const billing = new Billing(db, licenses, {
    snapshot: async () => structuredClone(state),
  });
  await billing.reconcile("sub");
  const baseEnd = state.grants[0]!.periodEnd;
  state.grants.push({
    ...state.grants[0]!,
    id: "upgrade_grant",
    invoiceId: "upgrade_invoice",
    priceId: "price_upgrade",
    paidAt: Date.now() + 1,
  });
  await billing.reconcile("sub");
  assert.equal((await db("licenses").first()).site_allowance, 5);
  state.fullyRefunded = true;
  await billing.reconcile("sub");
  let license = await db("licenses").first();
  assert.equal(Number(license.paid_through), baseEnd);
  assert.equal(license.refund_revoked, 1);
  assert.equal(licenses.entitled(license), false);
  state.fullyRefunded = false;
  await billing.reconcile("sub");
  license = await db("licenses").first();
  assert.equal(license.refund_revoked, 1);
  assert.equal(licenses.entitled(license), false);
});
