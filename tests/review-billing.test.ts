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
import Stripe from "stripe";
import { Affiliates } from "../src/affiliates.ts";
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

test("a late payment on a replaced subscription extends the original license exactly once", async () => {
  const now = Date.now();
  const original = snapshot({ billingStatus: "canceled", invoices: [
    { invoiceId: "invoice", paidMinor: 2000, refundedMinor: 0, currency: "usd" },
  ] });
  let current = original;
  const billing = new Billing(db, licenses, { snapshot: async () => current });
  await billing.reconcile("sub");
  const license = await db("licenses").first();
  current = snapshot({
    subscriptionId: "new", renewLicenseId: license.id, billingStatus: "active",
    grants: [{ ...original.grants[0]!, id: "new", invoiceId: "new", periodEnd: now + 2 * 86400000 }],
  });
  await billing.reconcile("new");
  current = original;
  const end = now + 5 * 86400000;
  current.grants.push({ ...original.grants[0]!, id: "late", invoiceId: "late", periodEnd: end });
  current.invoices!.push({ invoiceId: "late", paidMinor: 2000, refundedMinor: 0, currency: "usd" });
  await billing.reconcile("sub");
  await billing.reconcile("sub");
  assert.equal((await db("licenses")).length, 1);
  const updated = await db("licenses").first();
  assert.equal(updated.subscription_id, "new");
  assert.equal(updated.billing_status, "active");
  assert.equal(updated.key_hash, license.key_hash);
  assert.equal(Number(updated.paid_through), end);
  assert.equal((await db("grants").where({ license_id: license.id, id: "late" })).length, 1);
  assert.equal((await db("emails")).length, 1);
  assert.equal((await db("business_events").where({ type: "license.renewed" })).length, 2);
});

test("standard checkout rechecks plan availability after provider lookups", async (t) => {
  await db("customers").insert({
    tenant_id: "primary", id: "known", email: "owner@example.test", stripe_id: "cus_known",
  });
  const source = new StripeBilling(db, config, primaryTenant);
  t.mock.method(source.stripe.prices, "retrieve", async () => {
    await db("plans").where({ tenant_id: plan.tenant_id, id: plan.id }).update({ archived_at: Date.now() });
    return { active: true, type: "recurring", unit_amount: 1000, recurring: { interval: "year", interval_count: 1 } };
  });
  const create = t.mock.method(source.stripe.checkout.sessions, "create", async () => ({
    url: "https://checkout.stripe.test/session",
  }));
  await assert.rejects(source.checkout(plan, "owner@example.test", "known"), {
    status: 409, code: "plan_archived",
  });
  assert.equal(create.mock.callCount(), 0);
});

test("renewal checks the original subscription and rechecks eligibility after external calls", async (t) => {
  const billing = new Billing(db, licenses, { snapshot: async () => snapshot() });
  await billing.reconcile("sub");
  const original = await db("licenses").first();
  const source = new StripeBilling(db, config, primaryTenant);
  let status = "active";
  const subscription = t.mock.method(source.stripe.subscriptions, "retrieve", async (id: string) => {
    assert.equal(id, "sub");
    return { id, customer: "cus", status };
  });
  let revoke = false;
  t.mock.method(source.stripe.prices, "retrieve", async () => {
    if (revoke) await db("licenses").where({ id: original.id }).update({ revoked: 1 });
    return { active: true, type: "recurring", unit_amount: 1000, recurring: { interval: "year", interval_count: 1 } };
  });
  const create = t.mock.method(source.stripe.checkout.sessions, "create", async () => ({
    url: "https://checkout.stripe.test/session",
  }));
  const renew = () => source.checkout(plan, "owner@example.test", original.customer_id,
    "hosted", {}, { renewLicenseId: original.id });
  for (status of ["active", "unpaid", "past_due"]) {
    await db("licenses").where({ id: original.id }).update({ paid_through: 1, billing_status: status });
    await assert.rejects(renew(), { status: 409, code: "renewal_not_allowed" });
  }
  await db("licenses").where({ id: original.id }).update({ billing_status: "unpaid" });
  await assert.rejects(renew(), { code: "renewal_not_allowed" });
  assert.ok(subscription.mock.callCount() > 0);
  status = "canceled";
  revoke = true;
  await assert.rejects(renew(), { code: "renewal_not_allowed" });
  assert.equal(create.mock.callCount(), 0);
  await db("licenses").where({ id: original.id }).update({ revoked: 0, billing_status: status });
  revoke = false;
  await renew();
  assert.equal(create.mock.callCount(), 1);
});

test("concurrent and repeated renewals reserve one payable session and reject stale duplicate payments", async (t) => {
  const { id: compId, customerId } = await licenses.issueComplimentary(
    {
      email: "dup-renew@example.test",
      productId: "product",
      siteAllowance: 1,
      expiresAt: Date.now() + 86400000,
      requestId: randomUUID(),
      confirm: true,
    },
    { type: "seller", id: "owner" },
  );
  await db("customers")
    .where({ tenant_id: "primary", id: customerId })
    .update({ stripe_id: "cus_dup" });
  const before = await db("licenses").where({ id: compId }).first();
  const source = new StripeBilling(db, config, primaryTenant);
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    active: true,
    type: "recurring",
    unit_amount: 1000,
    recurring: { interval: "month", interval_count: 1 },
  }));
  const entered = deferred<void>(),
    release = deferred<void>();
  let sessionCount = 0;
  let sessionStatus: "open" | "complete" | "expired" = "open";
  let sessionMode: "subscription" | "payment" = "subscription";
  let sessionPaymentStatus: "paid" | "unpaid" | "no_payment_required" = "paid";
  let sessionAmountTotal = 1000;
  let subStatus = "active";
  let intentStatus = "processing";
  let intentError: { message: string } | null = null;
  let expireBehavior: "expire" | "fail_paid" = "expire";
  const createdAttempts: string[] = [];
  await db("tenants").where({ id: "primary" }).update({ allow_promotion_codes: 1 });
  const create = t.mock.method(
    source.stripe.checkout.sessions,
    "create",
    async (
      params: {
        allow_promotion_codes?: boolean;
        subscription_data?: { metadata?: Record<string, string> };
      },
      opts?: { idempotencyKey?: string },
    ) => {
      sessionCount++;
      assert.equal(params.allow_promotion_codes, false);
      assert.match(opts?.idempotencyKey ?? "", /^double-entitle-renewal-primary-/);
      const attemptId = params.subscription_data?.metadata?.renewal_attempt_id;
      assert.ok(attemptId);
      createdAttempts.push(attemptId);
      if (sessionCount === 1) {
        entered.resolve();
        await release.promise;
      }
      return {
        id: `cs_renew_${sessionCount}`,
        status: "open",
        url: `https://checkout.stripe.test/cs_renew_${sessionCount}`,
      };
    },
  );
  const retrieve = t.mock.method(
    source.stripe.checkout.sessions,
    "retrieve",
    async (id: string) => ({
      id,
      status: sessionStatus,
      mode: sessionMode,
      payment_status: sessionPaymentStatus,
      amount_total: sessionAmountTotal,
      subscription: sessionMode === "subscription" ? "sub_pending" : null,
      payment_intent: sessionMode === "payment" ? "pi_pending" : null,
      url: `https://checkout.stripe.test/${id}`,
    }),
  );
  const expire = t.mock.method(
    source.stripe.checkout.sessions,
    "expire",
    async (id: string) => {
      if (expireBehavior === "fail_paid") {
        sessionStatus = "complete";
        sessionPaymentStatus = "paid";
        throw new Error("Session already complete");
      }
      return { id, status: "expired" };
    },
  );
  t.mock.method(source.stripe.subscriptions, "retrieve", async (id: string) => ({
    id,
    customer: "cus_dup",
    status: subStatus,
  }));
  t.mock.method(source.stripe.paymentIntents, "retrieve", async (id: string) => ({
    id,
    livemode: false,
    customer: "cus_dup",
    status: intentStatus,
    last_payment_error: intentError,
  }));
  const altPlan: Plan = {
    ...plan,
    id: "plan_alt",
    name: "Alt Plan",
    site_allowance: 3,
    stripe_price_id: "price_alt",
  };
  await db("plans").insert(altPlan);
  const renew = (targetPlan: Plan = plan) =>
    source.checkout(targetPlan, "dup-renew@example.test", customerId, "hosted", {}, {
      renewLicenseId: compId,
    });

  // Two concurrent requests: only one creates a Stripe Checkout session.
  const first = renew();
  await entered.promise;
  await assert.rejects(renew(), { status: 409, code: "renewal_checkout_pending" });
  release.resolve();
  assert.deepEqual(await first, { url: "https://checkout.stripe.test/cs_renew_1" });
  assert.equal(create.mock.callCount(), 1);

  // Same-parameter retry while open reuses the existing session without expiring it.
  assert.deepEqual(await renew(), { url: "https://checkout.stripe.test/cs_renew_1" });
  assert.equal(create.mock.callCount(), 1);
  assert.equal(retrieve.mock.callCount(), 1);
  assert.equal(expire.mock.callCount(), 0);

  // Changing plan while open expires the old session and opens one replacement session.
  assert.deepEqual(await renew(altPlan), { url: "https://checkout.stripe.test/cs_renew_2" });
  assert.equal(expire.mock.callCount(), 1);
  assert.equal(create.mock.callCount(), 2);
  assert.notEqual(createdAttempts[1], createdAttempts[0]);

  // If expire fails because the buyer just paid concurrently, reject without opening a second session.
  expireBehavior = "fail_paid";
  await assert.rejects(renew(plan), { status: 409, code: "renewal_checkout_pending" });
  assert.equal(create.mock.callCount(), 2);
  expireBehavior = "expire";

  // Completed & paid session stays blocked pending reconciliation even if subscription status changes.
  sessionStatus = "complete";
  sessionPaymentStatus = "paid";
  subStatus = "canceled";
  await assert.rejects(renew(altPlan), { status: 409, code: "renewal_checkout_pending" });

  // Completed $0 no_payment_required one-time session unblocks renewal retry instead of stranding the buyer.
  sessionMode = "payment";
  sessionPaymentStatus = "no_payment_required";
  sessionAmountTotal = 0;
  assert.deepEqual(await renew(altPlan), { url: "https://checkout.stripe.test/cs_renew_3" });
  assert.equal(create.mock.callCount(), 3);
  sessionAmountTotal = 1000;

  // Completed & unpaid subscription stays blocked while incomplete, then unblocks once incomplete_expired.
  sessionMode = "subscription";
  sessionPaymentStatus = "unpaid";
  subStatus = "incomplete";
  await assert.rejects(renew(altPlan), { status: 409, code: "renewal_checkout_pending" });
  subStatus = "incomplete_expired";
  assert.deepEqual(await renew(altPlan), { url: "https://checkout.stripe.test/cs_renew_4" });
  assert.equal(create.mock.callCount(), 4);
  assert.notEqual(createdAttempts[3], createdAttempts[2]);

  // Completed & unpaid one-time session stays blocked while processing or without error, then unblocks on failure/cancel.
  sessionMode = "payment";
  intentStatus = "processing";
  await assert.rejects(renew(altPlan), { status: 409, code: "renewal_checkout_pending" });
  intentStatus = "requires_payment_method";
  intentError = null;
  await assert.rejects(renew(altPlan), { status: 409, code: "renewal_checkout_pending" });
  intentError = { message: "bank declined" };
  assert.deepEqual(await renew(altPlan), { url: "https://checkout.stripe.test/cs_renew_5" });
  assert.equal(create.mock.callCount(), 5);
  intentStatus = "canceled";
  intentError = null;
  assert.deepEqual(await renew(altPlan), { url: "https://checkout.stripe.test/cs_renew_6" });
  assert.equal(create.mock.callCount(), 6);

  // Once expired, a fresh session is created with a new idempotency key.
  sessionMode = "subscription";
  sessionStatus = "expired";
  assert.deepEqual(await renew(altPlan), { url: "https://checkout.stripe.test/cs_renew_7" });
  assert.equal(create.mock.callCount(), 7);

  // Stale lease race: if another caller steals the lease while Request A stalls before or during
  // sessions.create, Request A rejects and expires any orphaned Stripe session it created.
  retrieve.mock.mockImplementationOnce(async (id: string) => {
    await db("renewal_checkouts")
      .where({ tenant_id: "primary", license_id: compId })
      .update({ lease_owner: "other-lease", lease_until: Date.now() + 60000 });
    return {
      id,
      status: "expired" as const,
      mode: "subscription" as const,
      payment_status: "unpaid" as const,
      amount_total: 1000,
      subscription: null,
      payment_intent: null,
      url: `https://checkout.stripe.test/${id}`,
    };
  });
  await assert.rejects(renew(altPlan), { status: 409, code: "renewal_checkout_pending" });
  assert.equal(create.mock.callCount(), 7);

  // Stale caller changing plan during retrieve must NOT expire an open session owned by another lease.
  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ lease_owner: null, lease_until: 0 });
  const expiresBeforeStaleOpen = expire.mock.callCount();
  retrieve.mock.mockImplementationOnce(async (id: string) => {
    await db("renewal_checkouts")
      .where({ tenant_id: "primary", license_id: compId })
      .update({ lease_owner: "other-open-lease", lease_until: Date.now() + 60000 });
    return {
      id,
      status: "open" as const,
      mode: "subscription" as const,
      payment_status: "unpaid" as const,
      amount_total: 1000,
      subscription: null,
      payment_intent: null,
      url: `https://checkout.stripe.test/${id}`,
    };
  });
  await assert.rejects(renew(plan), { status: 409, code: "renewal_checkout_pending" });
  assert.equal(expire.mock.callCount(), expiresBeforeStaleOpen);

  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ lease_owner: null, lease_until: 0 });
  const expiresBeforeOrphan = expire.mock.callCount();
  create.mock.mockImplementationOnce(async () => {
    await db("renewal_checkouts")
      .where({ tenant_id: "primary", license_id: compId })
      .update({
        attempt_id: randomUUID(),
        lease_owner: "stolen-during-http",
        lease_until: Date.now() + 60000,
      });
    return { id: "cs_orphaned", status: "open", url: "https://checkout.stripe.test/cs_orphaned" };
  });
  await assert.rejects(renew(altPlan), { status: 409, code: "renewal_checkout_pending" });
  assert.equal(expire.mock.callCount(), expiresBeforeOrphan + 1);

  // Case 1: another caller adopted the same idempotent attempt/session while Request A stalled.
  // Request A rejects without expiring the winning caller's live session.
  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ lease_owner: null, lease_until: 0 });
  const expiresBeforeAdopted = expire.mock.callCount();
  create.mock.mockImplementationOnce(async () => {
    await db("renewal_checkouts")
      .where({ tenant_id: "primary", license_id: compId })
      .update({
        stripe_session_id: "cs_adopted",
        lease_owner: "winner-same-attempt",
        lease_until: Date.now() + 60000,
      });
    return { id: "cs_adopted", status: "open", url: "https://checkout.stripe.test/cs_adopted" };
  });
  await assert.rejects(renew(altPlan), { status: 409, code: "renewal_checkout_pending" });
  assert.equal(expire.mock.callCount(), expiresBeforeAdopted);
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId }).first())
      .stripe_session_id,
    "cs_adopted",
  );

  // Case 2: plain lease timeout with stripe_session_id still null persists the session ID before 409.
  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ stripe_session_id: null, lease_owner: null, lease_until: 0 });
  const expiresBeforeTimeout = expire.mock.callCount();
  create.mock.mockImplementationOnce(async () => {
    await db("renewal_checkouts")
      .where({ tenant_id: "primary", license_id: compId })
      .update({ lease_until: Date.now() - 1000 });
    return { id: "cs_timed_out", status: "open", url: "https://checkout.stripe.test/cs_timed_out" };
  });
  await assert.rejects(renew(altPlan), { status: 409, code: "renewal_checkout_pending" });
  assert.equal(expire.mock.callCount(), expiresBeforeTimeout);
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId }).first())
      .stripe_session_id,
    "cs_timed_out",
  );
  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ lease_owner: null, lease_until: 0 });

  // Unreturned session (null stripe_session_id) rejects changed-plan retries within 24h,
  // allows replacement once past Stripe's 24h idempotency window, preserves row on transient 5xx,
  // and deletes row on deterministic 4xx errors.
  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ stripe_session_id: null, updated_at: Date.now() });
  await assert.rejects(renew(plan), { status: 409, code: "renewal_checkout_pending" });
  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ updated_at: Date.now() - 25 * 3600000 });
  assert.deepEqual(await renew(plan), { url: "https://checkout.stripe.test/cs_renew_8" });
  assert.equal(create.mock.callCount(), 11);

  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ stripe_session_id: null });
  const transientErr = new Stripe.errors.StripeAPIError({
    message: "Stripe unavailable",
    type: "api_error",
    statusCode: 500,
  });
  create.mock.mockImplementationOnce(async () => {
    throw transientErr;
  });
  await assert.rejects(renew(plan), (err: unknown) => err === transientErr);
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    1,
  );
  const invalidErr = new Stripe.errors.StripeInvalidRequestError({
    message: "Invalid request",
    type: "invalid_request_error",
    statusCode: 400,
  });
  create.mock.mockImplementationOnce(async () => {
    throw invalidErr;
  });
  await assert.rejects(renew(plan), (err: unknown) => err === invalidErr);
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    0,
  );

  // Dead subscription/one-time snapshots and expired subscription webhooks clear only their own reservation.
  assert.deepEqual(await renew(), { url: "https://checkout.stripe.test/cs_renew_9" });
  const activeAttempt = createdAttempts.at(-1)!;
  let current = snapshot({
    subscriptionId: "sub_dead_old",
    customerId: "cus_dup",
    email: "dup-renew@example.test",
    billingStatus: "incomplete_expired",
    renewLicenseId: compId,
    renewalAttemptId: "wrong-attempt",
    grants: [],
  });
  const billing = new Billing(db, licenses, { snapshot: async () => current });
  await billing.reconcile("sub_dead_old");
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    1,
  );
  current.renewalAttemptId = undefined;
  await billing.reconcile("sub_dead_old");
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    1,
  );
  current.renewalAttemptId = activeAttempt;
  await billing.reconcile("sub_dead_old");
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    0,
  );

  // One-time async payment failure and $0 no_payment_required completions clear their reservation in reconcile.
  await db("renewal_checkouts").insert({
    tenant_id: "primary",
    license_id: compId,
    request_hash: hash("one-time-fail"),
    attempt_id: randomUUID(),
    stripe_session_id: "cs_async_fail",
    lease_owner: null,
    lease_until: 0,
    updated_at: Date.now(),
  });
  const snapshotSource = new StripeBilling(
    db,
    loadConfig({
      DEPLOYMENT_MODE: "hosted",
      APP_SECRET: secret,
      OPERATOR_TOKEN: "review-operator-token".repeat(3),
      STRIPE_SECRET_KEY: "sk_test_review",
      STRIPE_WEBHOOK_SECRET: "whsec_review",
      LOCAL_BILLING: "false",
    }),
    primaryTenant,
  );
  t.mock.method(snapshotSource.stripe.checkout.sessions, "retrieve", async (id: string) => ({
    id,
    mode: "payment",
    status: id === "cs_sub_expired_reconcile" ? "expired" : "complete",
    payment_status: id === "cs_zero_total" ? "no_payment_required" : "unpaid",
    payment_intent: id === "cs_async_fail" ? "pi_async_fail" : null,
    customer: "cus_dup",
    livemode: false,
    amount_total: id === "cs_zero_total" ? 0 : 1000,
    currency: "usd",
    metadata: { renew_license_id: compId },
  }));
  t.mock.method(snapshotSource.stripe.customers, "retrieve", async () => ({
    id: "cus_dup",
    email: "dup-renew@example.test",
    deleted: false,
  }));
  t.mock.method(snapshotSource.stripe.paymentIntents, "retrieve", async () => ({
    id: "pi_async_fail",
    livemode: false,
    customer: "cus_dup",
    status: "requires_payment_method",
    last_payment_error: { message: "bank failed" },
  }));
  const failedOneTime = await snapshotSource.snapshot("one_time:cs_async_fail");
  assert.equal(failedOneTime.oneTimeSession?.failed, true);
  current = failedOneTime;
  await billing.reconcile("one_time:cs_async_fail");
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    0,
  );

  await db("renewal_checkouts").insert({
    tenant_id: "primary",
    license_id: compId,
    request_hash: hash("zero-total"),
    attempt_id: randomUUID(),
    stripe_session_id: "cs_zero_total",
    lease_owner: null,
    lease_until: 0,
    updated_at: Date.now(),
  });
  current = await snapshotSource.snapshot("one_time:cs_zero_total");
  await billing.reconcile("one_time:cs_zero_total");
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    0,
  );

  // subscriptionIds() sweeps abandoned >25h null-session rows and expired sessions.
  t.mock.method(snapshotSource.stripe.subscriptions, "list", async function* () {});
  await db("renewal_checkouts").insert({
    tenant_id: "primary",
    license_id: compId,
    request_hash: hash("stale-null"),
    attempt_id: randomUUID(),
    stripe_session_id: null,
    lease_owner: null,
    lease_until: 0,
    updated_at: Date.now() - 26 * 3600000,
  });
  await snapshotSource.subscriptionIds();
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    0,
  );
  await db("renewal_checkouts").insert({
    tenant_id: "primary",
    license_id: compId,
    request_hash: hash("expired-sweep"),
    attempt_id: randomUUID(),
    stripe_session_id: "cs_sub_expired_reconcile",
    lease_owner: null,
    lease_until: 0,
    updated_at: Date.now(),
  });
  await snapshotSource.subscriptionIds();
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    0,
  );

  // Abandoned subscription Checkout session expired webhook defers while leased, then clears once unleased.
  await db("renewal_checkouts").insert({
    tenant_id: "primary",
    license_id: compId,
    request_hash: hash("sub-expired"),
    attempt_id: randomUUID(),
    stripe_session_id: "cs_sub_abandoned",
    lease_owner: "in-flight",
    lease_until: Date.now() + 60000,
    updated_at: Date.now(),
  });
  await billing.receive({
    id: "evt_sub_checkout_expired",
    type: "checkout.session.expired",
    data: { object: { id: "cs_sub_abandoned", customer: "cus_dup" } },
  });
  await billing.run(async () => null);
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    1,
  );
  assert.equal(
    (await db("billing_events").where({ id: "evt_sub_checkout_expired" }).first()).processed_at,
    null,
  );
  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ lease_owner: null, lease_until: 0 });
  await db("work").where({ tenant_id: "primary" }).update({ available_at: 0 });
  await billing.run(async () => null);
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    0,
  );

  // Payment-mode checkout.session.expired webhook also defers while leased and cleans up on retry.
  await db("renewal_checkouts").insert({
    tenant_id: "primary",
    license_id: compId,
    request_hash: hash("pay-expired"),
    attempt_id: randomUUID(),
    stripe_session_id: "cs_pay_abandoned",
    lease_owner: "in-flight-pay",
    lease_until: Date.now() + 60000,
    updated_at: Date.now(),
  });
  current = snapshot({
    subscriptionId: "one_time:cs_pay_abandoned",
    oneTimePaymentId: "cs_pay_abandoned",
    oneTimeSession: {
      sessionId: "cs_pay_abandoned",
      sessionStatus: "expired",
      paymentStatus: "unpaid",
      amountTotal: 1000,
      currency: "usd",
      customerId: "cus_dup",
      accountId: "acct_primary",
      livemode: false,
      intentId: null,
      orderId: null,
      priceId: null,
      referenceId: null,
      unitAmount: null,
      quantity: null,
      failed: false,
    },
    customerId: "cus_dup",
    email: "dup-renew@example.test",
    billingStatus: "lifetime",
    renewLicenseId: compId,
    grants: [],
  });
  // Direct reconcile outside the worker queue surfaces a retryable 409 while leased.
  await assert.rejects(billing.reconcile("one_time:cs_pay_abandoned"), {
    status: 409,
    code: "renewal_checkout_pending",
  });
  await billing.receive({
    id: "evt_pay_checkout_expired",
    type: "checkout.session.expired",
    data: { object: { id: "cs_pay_abandoned", customer: "cus_dup" } },
  });
  await billing.run(async () => "one_time:cs_pay_abandoned");
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    1,
  );
  assert.equal(
    (await db("billing_events").where({ id: "evt_pay_checkout_expired" }).first()).processed_at,
    null,
  );
  await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: compId })
    .update({ lease_owner: null, lease_until: 0 });
  await db("work").where({ tenant_id: "primary" }).update({ available_at: 0 });
  await billing.run(async () => "one_time:cs_pay_abandoned");
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    0,
  );
  assert.notEqual(
    (await db("billing_events").where({ id: "evt_pay_checkout_expired" }).first()).processed_at,
    null,
  );

  // Reconciliation: first paid renewal converts the license in place and clears the reservation.
  // A stale second paid renewal targeting the same license must fail closed without minting a second key.
  const now = Date.now();
  current = snapshot({
    subscriptionId: "sub_renew_1",
    customerId: "cus_dup",
    email: "dup-renew@example.test",
    renewLicenseId: compId,
    grants: [{ ...snapshot().grants[0]!, id: "g_r1", invoiceId: "in_r1", periodStart: now, periodEnd: now + 86400000 }],
  });
  await billing.reconcile("sub_renew_1");
  const updated = await db("licenses").where({ id: compId }).first();
  assert.equal(updated.subscription_id, "sub_renew_1");
  assert.equal(updated.key_hash, before.key_hash);
  assert.equal((await db("licenses")).length, 1);

  const dupAttempt = randomUUID();
  await db("renewal_checkouts").insert({
    tenant_id: "primary",
    license_id: compId,
    request_hash: hash("dup-refunded"),
    attempt_id: dupAttempt,
    stripe_session_id: "cs_dup_refunded",
    lease_owner: null,
    lease_until: 0,
    updated_at: now,
  });
  current = snapshot({
    subscriptionId: "sub_renew_2",
    customerId: "cus_dup",
    email: "dup-renew@example.test",
    renewLicenseId: compId,
    renewalAttemptId: dupAttempt,
    grants: [{ ...snapshot().grants[0]!, id: "g_r2", invoiceId: "in_r2", periodStart: now, periodEnd: now + 86400000 }],
  });
  await assert.rejects(billing.reconcile("sub_renew_2"), {
    status: 409,
    code: "renewal_conflict",
  });
  assert.equal((await db("licenses")).length, 1);
  assert.equal((await db("emails").where({ kind: "license_key" })).length, 1);

  // Once the duplicate subscription is fully refunded, reconciliation resolves cleanly and clears its reservation.
  current.fullyRefunded = true;
  await billing.reconcile("sub_renew_2");
  assert.equal((await db("licenses")).length, 1);
  assert.equal(
    (await db("renewal_checkouts").where({ tenant_id: "primary", license_id: compId })).length,
    0,
  );
});

test("affiliate reconciliation enforces recurring rules, paused affiliates, and superseded refund clawbacks", async (t) => {
  const affiliates = new Affiliates(db, "primary");
  const once = await affiliates.createAffiliate({
    name: "Once", email: "once@example.test", commissionType: "percent", commissionValue: 2000, recurring: false,
  });
  const onceCode = await affiliates.createCode({ affiliateId: once.id, code: "ONCE20", productId: "product" });
  const rec = await affiliates.createAffiliate({
    name: "Rec", email: "rec@example.test", commissionType: "percent", commissionValue: 1000, recurring: true,
  });
  await affiliates.createCode({ affiliateId: rec.id, code: "REC10", productId: "product" });

  // Non-recurring affiliate: even when Stripe returns invoices newest-first, only the first paid invoice accrues.
  const now = Date.now();
  const baseGrant = snapshot().grants[0]!;
  let current: BillingSnapshot = snapshot({
    subscriptionId: "sub_once",
    customerId: "cus_once",
    email: "once-buyer@example.test",
    affiliateCode: "ONCE20",
    grants: [
      { ...baseGrant, id: "g_2", invoiceId: "in_2", periodStart: now, periodEnd: now + 60000, paidAt: now },
      { ...baseGrant, id: "g_1", invoiceId: "in_1", periodStart: now - 60000, periodEnd: now, paidAt: now - 60000 },
    ],
    invoices: [
      { invoiceId: "in_2", currency: "usd", paidMinor: 5000, refundedMinor: 0 },
      { invoiceId: "in_1", currency: "usd", paidMinor: 10000, refundedMinor: 0 },
    ],
  });
  const billing = new Billing(db, licenses, { snapshot: async () => current });
  await billing.reconcile("sub_once");
  let onceCommissions = await affiliates.listCommissions({ affiliateId: once.id });
  assert.equal(onceCommissions.length, 1);
  assert.equal(onceCommissions[0]!.order_reference, "in_1");
  assert.equal(onceCommissions[0]!.commission_minor, 2000);

  // Superseded subscription: partial refund reduces commission, full refund reverses it even under tenant hold and paused affiliate.
  const onceLicense = await db("licenses").where({ subscription_id: "sub_once" }).first();
  await db("licenses").where({ id: onceLicense.id }).update({ billing_status: "canceled" });
  current = snapshot({
    subscriptionId: "sub_replacement",
    customerId: "cus_once",
    email: "once-buyer@example.test",
    renewLicenseId: onceLicense.id,
    grants: [{ ...baseGrant, id: "g_rep", invoiceId: "in_rep", periodStart: now, periodEnd: now + 120000, paidAt: now + 1 }],
    invoices: [{ invoiceId: "in_rep", currency: "usd", paidMinor: 5000, refundedMinor: 0 }],
  });
  await billing.reconcile("sub_replacement");
  await affiliates.updateAffiliate(once.id, { status: "paused" });
  await db("tenants").where({ id: "primary" }).update({ suspended: 1 });
  current = snapshot({
    subscriptionId: "sub_once",
    customerId: "cus_once",
    email: "once-buyer@example.test",
    billingStatus: "canceled",
    affiliateCode: "ONCE20",
    grants: [{ ...baseGrant, id: "g_1", invoiceId: "in_1", periodStart: now - 60000, periodEnd: now + 200000, paidAt: now - 60000 }],
    invoices: [{ invoiceId: "in_1", currency: "usd", paidMinor: 10000, refundedMinor: 2500 }],
  });
  await billing.reconcile("sub_once");
  onceCommissions = await affiliates.listCommissions({ affiliateId: once.id });
  assert.equal(onceCommissions[0]!.commission_minor, 1500);
  assert.equal(onceCommissions[0]!.status, "pending");
  current.invoices![0]!.refundedMinor = 10000;
  current.fullyRefunded = true;
  await billing.reconcile("sub_once");
  onceCommissions = await affiliates.listCommissions({ affiliateId: once.id });
  assert.equal(onceCommissions[0]!.status, "reversed");

  // Recurring affiliate accrues renewals while active, and pausing never blocks buyer license renewals.
  await db("tenants").where({ id: "primary" }).update({ suspended: 0 });
  current = snapshot({
    subscriptionId: "sub_rec",
    customerId: "cus_rec",
    email: "rec-buyer@example.test",
    affiliateCode: "REC10",
    grants: [{ ...baseGrant, id: "gr_1", invoiceId: "inr_1", periodStart: now - 1000, periodEnd: now + 50000, paidAt: now - 1000 }],
    invoices: [{ invoiceId: "inr_1", currency: "usd", paidMinor: 4000, refundedMinor: 0 }],
  });
  await billing.reconcile("sub_rec");
  current.grants.push({ ...baseGrant, id: "gr_2", invoiceId: "inr_2", periodStart: now + 50000, periodEnd: now + 100000, paidAt: now });
  current.invoices!.push({ invoiceId: "inr_2", currency: "usd", paidMinor: 4000, refundedMinor: 0 });
  await billing.reconcile("sub_rec");
  assert.equal((await affiliates.listCommissions({ affiliateId: rec.id })).length, 2);
  await affiliates.updateAffiliate(rec.id, { status: "paused" });
  current.grants.push({ ...baseGrant, id: "gr_3", invoiceId: "inr_3", periodStart: now + 100000, periodEnd: now + 150000, paidAt: now + 1 });
  current.invoices!.push({ invoiceId: "inr_3", currency: "usd", paidMinor: 4000, refundedMinor: 0 });
  await billing.reconcile("sub_rec");
  assert.equal((await affiliates.listCommissions({ affiliateId: rec.id })).length, 2);
  assert.equal(Number((await db("licenses").where({ subscription_id: "sub_rec" }).first()).paid_through), now + 150000);

  // Non-recurring attribution is independent of webhook timing AND grant availability:
  // even if the initial disputed invoice has no recognized grant while a later renewal does,
  // invoice.paidAt preserves chronology so the renewal never earns the one-time commission.
  await affiliates.updateAffiliate(once.id, { status: "active" });
  current = snapshot({
    subscriptionId: "sub_once_delayed",
    customerId: "cus_once_delayed",
    email: "once-delayed@example.test",
    affiliateCode: "ONCE20",
    grants: [
      { ...baseGrant, id: "gd_2", invoiceId: "ind_2", periodStart: now, periodEnd: now + 60000, paidAt: now },
    ],
    invoices: [
      { invoiceId: "ind_2", currency: "usd", paidMinor: 5000, refundedMinor: 0, paidAt: now },
      { invoiceId: "ind_1", currency: "usd", paidMinor: 10000, refundedMinor: 0, paidAt: now - 60000, disputed: true },
    ],
  });
  await billing.reconcile("sub_once_delayed");
  const delayedLicense = await db("licenses").where({ subscription_id: "sub_once_delayed" }).first();
  assert.equal(
    (await db("affiliate_commissions").where({ license_id: delayedLicense.id })).length,
    0,
  );
  current.invoices![1]!.disputed = false;
  await billing.reconcile("sub_once_delayed");
  const delayedCommissions = await db("affiliate_commissions").where({ license_id: delayedLicense.id });
  assert.equal(delayedCommissions.length, 1);
  assert.equal(delayedCommissions[0]!.order_reference, "ind_1");
  assert.equal(delayedCommissions[0]!.commission_minor, 2000);

  // Deactivating an affiliate code during checkout lookups aborts session creation.
  await affiliates.updateAffiliate(once.id, { status: "active" });
  await db("customers").insert({
    tenant_id: "primary", id: "aff_buyer", email: "aff-buyer@example.test", stripe_id: "cus_aff_buyer",
  });
  const source = new StripeBilling(db, config, primaryTenant);
  t.mock.method(source.stripe.prices, "retrieve", async () => {
    await affiliates.setCodeActive(onceCode.id, false);
    return { active: true, type: "recurring", unit_amount: 1000, recurring: { interval: "year", interval_count: 1 } };
  });
  const create = t.mock.method(source.stripe.checkout.sessions, "create", async () => ({
    url: "https://checkout.stripe.test/session",
  }));
  await assert.rejects(
    source.checkout(plan, "aff-buyer@example.test", "aff_buyer", "hosted", {}, { affiliateCode: "ONCE20" }),
    { status: 404, code: "affiliate_code_not_found" },
  );
  assert.equal(create.mock.callCount(), 0);
});

test("winning a dispute restores pending, matured, and paid affiliate commissions while keeping full refunds reversed", async () => {
  let clock = Date.now();
  const clockedLicenses = new Licenses(db, secret, [], primaryTenant, () => clock);
  const affiliates = new Affiliates(db, "primary", () => clock);
  const partner = await affiliates.createAffiliate({
    name: "Win Partner",
    email: "win-partner@example.test",
    commissionType: "percent",
    commissionValue: 2000,
    recurring: true,
    holdDays: 14,
  });
  await affiliates.createCode({ affiliateId: partner.id, code: "WIN20", productId: "product" });
  const baseGrant = snapshot().grants[0]!;
  let current = snapshot({
    subscriptionId: "sub_win",
    customerId: "cus_win",
    email: "win-buyer@example.test",
    affiliateCode: "WIN20",
    grants: [
      { ...baseGrant, id: "gw_1", invoiceId: "inw_1", periodStart: clock - 2000, periodEnd: clock + 60000, paidAt: clock - 2000 },
      { ...baseGrant, id: "gw_2", invoiceId: "inw_2", periodStart: clock - 1000, periodEnd: clock + 120000, paidAt: clock - 1000 },
      { ...baseGrant, id: "gw_3", invoiceId: "inw_3", periodStart: clock, periodEnd: clock + 180000, paidAt: clock },
    ],
    invoices: [
      { invoiceId: "inw_1", currency: "usd", paidMinor: 10000, refundedMinor: 0 },
      { invoiceId: "inw_2", currency: "usd", paidMinor: 10000, refundedMinor: 0 },
      { invoiceId: "inw_3", currency: "usd", paidMinor: 10000, refundedMinor: 0 },
      { invoiceId: "inw_extra", currency: "usd", paidMinor: 5000, refundedMinor: 0 },
    ],
  });
  const billing = new Billing(db, clockedLicenses, { snapshot: async () => current });
  await billing.reconcile("sub_win");
  current.invoices!.pop();
  const byRef = async () =>
    new Map((await affiliates.listCommissions({ affiliateId: partner.id })).map((c) => [c.order_reference, c]));

  // Mark inw_1 paid after maturity.
  const initial = await byRef();
  await db("affiliate_commissions").where({ id: initial.get("inw_1")!.id }).update({ available_at: clock - 1 });
  await affiliates.markPaid(initial.get("inw_1")!.id);

  // Open disputes on inw_1 (paid) and inw_2 (pending), plus full refund on inw_3.
  current.suspended = true;
  current.invoices![0]!.disputed = true;
  current.invoices![1]!.disputed = true;
  current.invoices![2]!.refundedMinor = 10000;
  await billing.reconcile("sub_win");
  let state = await byRef();
  assert.equal(state.get("inw_1")!.status, "reversed");
  assert.equal(state.get("inw_2")!.status, "reversed");
  assert.equal(state.get("inw_3")!.status, "reversed");

  // Win both disputes: inw_1 restores to paid; inw_2 restores to pending (not yet matured) with partial refund deducted; inw_3 stays reversed.
  current.suspended = false;
  current.invoices![0]!.disputed = false;
  current.invoices![1]!.disputed = false;
  current.invoices![1]!.refundedMinor = 2500;
  await billing.reconcile("sub_win");
  await billing.reconcile("sub_win");
  state = await byRef();
  assert.equal(state.get("inw_1")!.status, "paid");
  assert.equal(state.get("inw_1")!.reversed_at, null);
  assert.equal(state.get("inw_1")!.commission_minor, 2000);
  assert.equal(state.get("inw_2")!.status, "pending");
  assert.equal(state.get("inw_2")!.reversed_at, null);
  assert.equal(state.get("inw_2")!.commission_minor, 1500);
  assert.equal(state.get("inw_3")!.status, "reversed");

  // Another dispute on inw_2 then won after maturity restores directly to approved.
  current.invoices![1]!.disputed = true;
  await billing.reconcile("sub_win");
  assert.equal((await byRef()).get("inw_2")!.status, "reversed");
  clock += 15 * 86400000;
  current.invoices![1]!.disputed = false;
  current.invoices![1]!.refundedMinor = 0;
  await billing.reconcile("sub_win");
  state = await byRef();
  assert.equal(state.get("inw_2")!.status, "approved");
  assert.equal(state.get("inw_2")!.reversed_at, null);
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

test("affiliate-linked promotions drop invalid, zero-total, and Stripe-restricted discounts while keeping attribution", async (t) => {
  await db("tenants").where({ id: "primary" }).update({
    allow_promotion_codes: 1,
    stripe_account_id: "acct_primary",
    stripe_status: "connected",
  });
  const affiliates = new Affiliates(db, "primary");
  const partner = await affiliates.createAffiliate({
    name: "Partner",
    email: "partner-promo@example.test",
    commissionType: "percent",
    commissionValue: 20,
    holdDays: 0,
  });
  await affiliates.createCode({
    affiliateId: partner.id,
    code: "LINKED20",
    promotionCode: "PROMO_LINKED",
  });
  const tenant = await db("tenants").where({ id: "primary" }).first();
  const affConfig = loadConfig({
    DATA_DIR: root,
    DEPLOYMENT_MODE: "hosted",
    APP_SECRET: secret,
    OPERATOR_TOKEN: "review-operator-token".repeat(3),
    STRIPE_SECRET_KEY: "sk_test_affiliate_promo",
    STRIPE_WEBHOOK_SECRET: "whsec_affiliate_promo",
    HOSTED_APPLICATION_FEE_PERCENT: "10",
  });
  const source = new StripeBilling(db, affConfig, tenant);
  t.mock.method(source.stripe.customers, "create", async () => ({ id: "cus_aff_promo" }));
  t.mock.method(source.stripe.prices, "retrieve", async () => ({
    id: "price",
    active: true,
    type: "one_time",
    currency: "usd",
    unit_amount: 10000,
    product: "prod_1",
  }));

  // 1. Upfront 100%-off linked promotion is dropped while preserving affiliate_code and full hosted fee.
  let promoListResult: unknown[] = [
    {
      id: "promo_100",
      code: "PROMO_LINKED",
      active: true,
      promotion: { coupon: { id: "coup_100", valid: true, percent_off: 100 } },
    },
  ];
  t.mock.method(source.stripe.promotionCodes, "list", async () => ({ data: promoListResult }));
  const createdSessions: { params: Record<string, unknown>; idempotencyKey: string | undefined }[] = [];
  let failDiscountedOnce = false;
  t.mock.method(
    source.stripe.checkout.sessions,
    "create",
    async (params: Record<string, unknown>, opts?: { idempotencyKey?: string }) => {
      createdSessions.push({ params, idempotencyKey: opts?.idempotencyKey });
      if (failDiscountedOnce && "discounts" in params) {
        failDiscountedOnce = false;
        throw new Stripe.errors.StripeInvalidRequestError({
          type: "invalid_request_error",
          message: "This promotion code is restricted to first-time transactions.",
          statusCode: 400,
        });
      }
      return { id: `cs_aff_${createdSessions.length}`, url: `https://checkout.stripe.test/cs_aff_${createdSessions.length}` };
    },
  );

  await source.checkout(plan, "buyer-zero@example.test", undefined, "hosted", {}, {
    promotionCode: "PROMO_LINKED",
    affiliateCode: "LINKED20",
    affiliateLinkedPromotion: true,
  });
  assert.equal(createdSessions.length, 1);
  assert.equal("discounts" in createdSessions[0]!.params, false);
  assert.equal((createdSessions[0]!.params.metadata as Record<string, string>).affiliate_code, "LINKED20");
  assert.equal(
    (createdSessions[0]!.params.payment_intent_data as { application_fee_amount?: number }).application_fee_amount,
    1000,
  );

  // Explicit buyer-typed 100%-off code still rejects with 409 zero_amount_promotion.
  await assert.rejects(
    source.checkout(plan, "buyer-explicit@example.test", undefined, "hosted", {}, {
      promotionCode: "PROMO_LINKED",
      affiliateLinkedPromotion: false,
    }),
    { status: 409, code: "zero_amount_promotion" },
  );

  // 2. Stripe-side promo restriction during sessions.create retries once without discounts,
  //    rotates renewal attempt_id/idempotencyKey cleanly, recomputes full fee, and keeps attribution.
  promoListResult = [
    {
      id: "promo_20",
      code: "PROMO_LINKED",
      active: true,
      promotion: { coupon: { id: "coup_20", valid: true, percent_off: 20 } },
    },
  ];
  const buyer = await db("customers").where({ email: "buyer-zero@example.test" }).first();
  const renewId = randomUUID();
  await db("licenses").insert({
    tenant_id: "primary",
    id: renewId,
    customer_id: buyer.id,
    product_id: "product",
    plan_id: "plan",
    site_allowance: 1,
    subscription_id: null,
    one_time_payment_id: null,
    paid_through: 0,
    billing_status: "complimentary",
    provenance: "complimentary",
    key_hash: hash("DE-RENEW-AFF"),
    revoked: 0,
    refund_revoked: 0,
    suspended: 0,
    lock_version: 0,
  });
  failDiscountedOnce = true;
  createdSessions.length = 0;
  await source.checkout(plan, buyer.email, buyer.id, "hosted", {}, {
    promotionCode: "PROMO_LINKED",
    affiliateCode: "LINKED20",
    affiliateLinkedPromotion: true,
    renewLicenseId: renewId,
  });
  assert.equal(createdSessions.length, 2);
  assert.deepEqual(createdSessions[0]!.params.discounts, [{ promotion_code: "promo_20" }]);
  assert.equal("discounts" in createdSessions[1]!.params, false);
  assert.notEqual(createdSessions[0]!.idempotencyKey, createdSessions[1]!.idempotencyKey);
  assert.equal((createdSessions[1]!.params.metadata as Record<string, string>).affiliate_code, "LINKED20");
  assert.equal(
    (createdSessions[1]!.params.payment_intent_data as { application_fee_amount?: number }).application_fee_amount,
    1000,
  );
  const savedRenewal = await db("renewal_checkouts")
    .where({ tenant_id: "primary", license_id: renewId })
    .first();
  assert.equal(savedRenewal.stripe_session_id, "cs_aff_2");
});

test("subscriptionIds rethrows Stripe auth errors while logging and skipping single-row lookup failures", async (t) => {
  const tenant = await db("tenants").where({ id: "primary" }).first();
  const subIdsConfig = loadConfig({
    DATA_DIR: root,
    DEPLOYMENT_MODE: "standalone",
    APP_SECRET: secret,
    OPERATOR_TOKEN: "review-operator-token".repeat(3),
    STRIPE_SECRET_KEY: "sk_test_sub_ids_err",
    STRIPE_WEBHOOK_SECRET: "whsec_sub_ids_err",
  });
  const source = new StripeBilling(db, subIdsConfig, tenant);
  const customerId = randomUUID();
  const licenseId = randomUUID();
  await db("customers").insert({
    tenant_id: "primary",
    id: customerId,
    email: "subids@example.test",
    stripe_id: "cus_subids",
  });
  await db("licenses").insert({
    tenant_id: "primary",
    id: licenseId,
    customer_id: customerId,
    product_id: "product",
    plan_id: "plan",
    site_allowance: 1,
    subscription_id: null,
    one_time_payment_id: null,
    paid_through: 0,
    billing_status: "complimentary",
    provenance: "complimentary",
    key_hash: hash("DE-SUBIDS-ERR"),
    revoked: 0,
    refund_revoked: 0,
    suspended: 0,
    lock_version: 0,
  });
  await db("renewal_checkouts").insert({
    tenant_id: "primary",
    license_id: licenseId,
    request_hash: hash("err-row"),
    attempt_id: randomUUID(),
    stripe_session_id: "cs_err_row",
    lease_owner: null,
    lease_until: 0,
    updated_at: Date.now(),
  });
  t.mock.method(source.stripe.subscriptions, "list", async function* () {
    yield { id: "sub_ok" };
  });

  let retrievalError: Error = new Stripe.errors.StripeAuthenticationError({
    type: "api_error",
    message: "Invalid API Key",
    statusCode: 401,
  });
  t.mock.method(source.stripe.checkout.sessions, "retrieve", async () => {
    throw retrievalError;
  });
  const warns: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warns.push(args);
  });

  await assert.rejects(source.subscriptionIds(), Stripe.errors.StripeAuthenticationError);

  retrievalError = new Stripe.errors.StripePermissionError({
    type: "api_error",
    message: "Permission denied",
    statusCode: 403,
  });
  await assert.rejects(source.subscriptionIds(), Stripe.errors.StripePermissionError);

  retrievalError = new Stripe.errors.StripeInvalidRequestError({
    type: "invalid_request_error",
    message: "No such checkout session",
    statusCode: 404,
  });
  assert.deepEqual(await source.subscriptionIds(), ["sub_ok"]);
  assert.equal(warns.length, 0);

  retrievalError = new Stripe.errors.StripeAPIError({
    type: "api_error",
    message: "Upstream error",
    statusCode: 500,
  });
  assert.deepEqual(await source.subscriptionIds(), ["sub_ok"]);
  assert.equal(warns.length, 1);
});
