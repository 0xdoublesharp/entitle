import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";
import rateLimit from "@fastify/rate-limit";
import { ZodError } from "zod";
import {
  Affiliates,
  affiliateAttributionInput,
  affiliateCodeInput,
  affiliateCreateInput,
  affiliateUpdateInput,
  computeCommissionMinor,
  csvCell,
} from "../src/affiliates.ts";
import {
  affiliatePublicRoutes,
  affiliateSellerRoutes,
} from "../src/affiliates-api.ts";
import { createDb, createTenant, migrate, type DB } from "../src/db.ts";
import { AppError } from "../src/errors.ts";
import type { TenantContextFor, TenantServices } from "../src/tenant-api.ts";
import { primaryTenant } from "./helpers/tenant.ts";

async function setupDb(): Promise<DB> {
  const db = createDb("sqlite::memory:");
  await migrate(db);
  await createTenant(db, { id: "other", slug: "other", name: "Other" });
  await db("products").insert([
    {
      tenant_id: "primary",
      id: "prod_a",
      slug: "prod-a",
      name: "Product A",
      framework: "generic",
    },
    {
      tenant_id: "primary",
      id: "prod_b",
      slug: "prod-b",
      name: "Product B",
      framework: "generic",
    },
    {
      tenant_id: "other",
      id: "prod_other",
      slug: "prod-other",
      name: "Other Product",
      framework: "generic",
    },
  ]);
  await db("customers").insert({
    tenant_id: "primary",
    id: "cust_1",
    email: "buyer@example.com",
    stripe_id: null,
  });
  await db("licenses").insert({
    tenant_id: "primary",
    id: "lic_1",
    customer_id: "cust_1",
    product_id: "prod_a",
    plan_id: null,
    site_allowance: 1,
    paid_through: 0,
    billing_status: "active",
    subscription_id: null,
    key_hash: "hash_lic_1",
    revoked: 0,
    refund_revoked: 0,
    suspended: 0,
    lock_version: 0,
  });
  return db;
}

test("computeCommissionMinor, csvCell, and Zod schemas enforce bounds and formula neutralization", () => {
  assert.equal(computeCommissionMinor("percent", 2000, 9999), 1999);
  assert.equal(computeCommissionMinor("percent", 10000, 5000), 5000);
  assert.equal(computeCommissionMinor("percent", 2000, -100), 0);
  assert.equal(computeCommissionMinor("fixed", 1500, 5000), 1500);
  assert.equal(computeCommissionMinor("fixed", 1500, 900), 900);
  assert.equal(computeCommissionMinor("fixed", 1500, -50), 0);

  assert.equal(csvCell(null), "");
  assert.equal(csvCell(undefined), "");
  assert.equal(csvCell(0), "0");
  assert.equal(csvCell(1234), "1234");
  assert.equal(csvCell(-42), "-42");
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell("=CMD()"), "'=CMD()");
  assert.equal(csvCell("+1+2"), "'+1+2");
  assert.equal(csvCell("-SUM(A1:A2)"), "'-SUM(A1:A2)");
  assert.equal(csvCell("@HYPERLINK"), "'@HYPERLINK");
  assert.equal(csvCell("\tevil"), "'\tevil");
  assert.equal(csvCell("\revil"), "\"'\revil\"");
  assert.equal(csvCell('=1+1,"quoted"\nline'), "\"'=1+1,\"\"quoted\"\"\nline\"");

  assert.throws(
    () =>
      affiliateCreateInput.parse({
        name: "Bad",
        email: "bad@example.com",
        commissionType: "percent",
        commissionValue: 10001,
      }),
    ZodError,
  );
  assert.throws(
    () =>
      affiliateCreateInput.parse({
        name: "Bad Hold",
        email: "badhold@example.com",
        commissionType: "fixed",
        commissionValue: 100,
        holdDays: 366,
      }),
    ZodError,
  );
  assert.throws(() => affiliateUpdateInput.parse({}), ZodError);
  assert.throws(
    () =>
      affiliateCodeInput.parse({
        affiliateId: "aff_1",
        code: "x",
      }),
    ZodError,
  );
  assert.throws(
    () =>
      affiliateAttributionInput.parse({
        code: "VALID",
        orderReference: "ord_1",
        currency: "US",
        grossMinor: 1000,
      }),
    ZodError,
  );
});

test("Affiliates CRUD, codes, click tracking, resolution, and cross-tenant isolation", async (t) => {
  const db = await setupDb();
  t.after(() => db.destroy());

  let clock = 1_700_000_000_000;
  const primary = new Affiliates(db, "primary", () => clock);
  const other = new Affiliates(db, "other", () => clock);
  const defaultClock = new Affiliates(db, "primary");
  assert.equal(typeof defaultClock.now(), "number");

  const alice = await primary.createAffiliate({
    name: "Alice Partner",
    email: "Alice@Example.com",
    commissionValue: 2000,
  });
  assert.equal(alice.email, "alice@example.com");
  assert.equal(alice.status, "active");
  assert.equal(alice.commission_type, "percent");
  assert.equal(alice.commission_value, 2000);
  assert.equal(alice.recurring, 0);
  assert.equal(alice.hold_days, 14);

  clock += 1000;
  const bob = await primary.createAffiliate({
    name: "Bob Fixed",
    email: "bob@example.com",
    commissionType: "fixed",
    commissionValue: 25000,
    recurring: true,
    holdDays: 0,
  });
  assert.equal(bob.commission_type, "fixed");
  assert.equal(bob.commission_value, 25000);
  assert.equal(bob.recurring, 1);
  assert.equal(bob.hold_days, 0);

  // Duplicate email in same tenant rejected; same email in another tenant allowed
  await assert.rejects(
    () =>
      primary.createAffiliate({
        name: "Dup Alice",
        email: "ALICE@example.com",
        commissionValue: 1000,
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "affiliate_email_exists",
  );
  const otherAlice = await other.createAffiliate({
    name: "Other Alice",
    email: "alice@example.com",
    commissionValue: 1500,
  });
  assert.equal(otherAlice.tenant_id, "other");

  // Update affiliate: not found, cross-tenant, commission bounds, email conflict, full updates
  await assert.rejects(
    () => primary.updateAffiliate(otherAlice.id, { name: "Hijack" }),
    (err: unknown) =>
      err instanceof AppError && err.status === 404 && err.code === "not_found",
  );
  await assert.rejects(
    () => primary.updateAffiliate(bob.id, { commissionType: "percent" }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_commission",
  );
  await assert.rejects(
    () => primary.updateAffiliate(alice.id, { commissionValue: 15000 }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_commission",
  );
  await assert.rejects(
    () => primary.updateAffiliate(alice.id, { email: "BOB@example.com" }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "affiliate_email_exists",
  );

  clock += 1000;
  // Same email (case-only change) succeeds
  const aliceSameEmail = await primary.updateAffiliate(alice.id, {
    email: "ALICE@EXAMPLE.COM",
    recurring: true,
  });
  assert.equal(aliceSameEmail.email, "alice@example.com");
  assert.equal(aliceSameEmail.recurring, 1);

  const aliceUpdated = await primary.updateAffiliate(alice.id, {
    name: "Alice Updated",
    email: "alice.new@example.com",
    status: "paused",
    commissionType: "fixed",
    commissionValue: 500,
    recurring: false,
    holdDays: 7,
  });
  assert.equal(aliceUpdated.name, "Alice Updated");
  assert.equal(aliceUpdated.email, "alice.new@example.com");
  assert.equal(aliceUpdated.status, "paused");
  assert.equal(aliceUpdated.commission_type, "fixed");
  assert.equal(aliceUpdated.commission_value, 500);
  assert.equal(aliceUpdated.recurring, 0);
  assert.equal(aliceUpdated.hold_days, 7);

  // Restore Alice to active 20% with 14-day hold
  await primary.updateAffiliate(alice.id, {
    status: "active",
    commissionType: "percent",
    commissionValue: 2000,
    holdDays: 14,
  });

  const listed = await primary.listAffiliates();
  assert.equal(listed.length, 2);
  assert.equal(listed[0]!.id, bob.id);
  assert.equal(listed[1]!.id, alice.id);

  // Affiliate codes
  await assert.rejects(
    () => primary.createCode({ affiliateId: otherAlice.id, code: "NOPE" }),
    (err: unknown) => err instanceof AppError && err.status === 404,
  );
  await assert.rejects(
    () =>
      primary.createCode({
        affiliateId: alice.id,
        code: "BADPROD",
        productId: "prod_other",
      }),
    (err: unknown) => err instanceof AppError && err.status === 404,
  );

  const generalCode = await primary.createCode({
    affiliateId: alice.id,
    code: "  alice-20  ",
    promotionCode: "SAVE20",
  });
  assert.equal(generalCode.code, "ALICE-20");
  assert.equal(generalCode.product_id, null);
  assert.equal(generalCode.promotion_code, "SAVE20");
  assert.equal(generalCode.active, 1);

  const scopedCode = await primary.createCode({
    affiliateId: bob.id,
    code: "bob_proda",
    productId: "prod_a",
    active: false,
  });
  assert.equal(scopedCode.code, "BOB_PRODA");
  assert.equal(scopedCode.product_id, "prod_a");
  assert.equal(scopedCode.active, 0);

  // Duplicate code rejected in same tenant, allowed in other tenant
  await assert.rejects(
    () => primary.createCode({ affiliateId: bob.id, code: "alice-20" }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "affiliate_code_exists",
  );
  const otherCode = await other.createCode({
    affiliateId: otherAlice.id,
    code: "ALICE-20",
  });
  assert.equal(otherCode.tenant_id, "other");

  // List codes filtered & unfiltered
  assert.equal((await primary.listCodes()).length, 2);
  assert.equal((await primary.listCodes(alice.id)).length, 1);

  // setCodeActive
  await assert.rejects(
    () => primary.setCodeActive(otherCode.id, false),
    (err: unknown) => err instanceof AppError && err.status === 404,
  );
  const activated = await primary.setCodeActive(scopedCode.id, true);
  assert.equal(activated.active, 1);

  // trackClick & resolveCode
  const click1 = await primary.trackClick(" alice-20 ");
  assert.deepEqual(click1, {
    code: "ALICE-20",
    affiliateId: alice.id,
    affiliateName: "Alice Updated",
    productId: null,
    promotionCode: "SAVE20",
  });
  await primary.trackClick("ALICE-20");
  const codesAfterClicks = await primary.listCodes(alice.id);
  assert.equal(codesAfterClicks[0]!.clicks, 2);

  // resolveCode does not increment clicks
  const resolvedGeneral = await primary.resolveCode("alice-20");
  assert.equal(resolvedGeneral.code.id, generalCode.id);
  assert.equal((await primary.listCodes(alice.id))[0]!.clicks, 2);

  // Product-scoped resolution
  const resolvedScoped = await primary.resolveCode("BOB_PRODA", "prod_a");
  assert.equal(resolvedScoped.affiliate.id, bob.id);
  await assert.rejects(
    () => primary.resolveCode("BOB_PRODA", "prod_b"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "affiliate_code_product_mismatch",
  );
  await assert.rejects(
    () => primary.resolveCode("BOB_PRODA"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "affiliate_code_product_mismatch",
  );

  // Inactive code and paused affiliate rejected on trackClick
  await primary.setCodeActive(scopedCode.id, false);
  await assert.rejects(
    () => primary.trackClick("BOB_PRODA"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 404 &&
      err.code === "affiliate_code_not_found",
  );
  await primary.updateAffiliate(alice.id, { status: "paused" });
  await assert.rejects(
    () => primary.trackClick("ALICE-20"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 404 &&
      err.code === "affiliate_code_not_found",
  );
});

test("Affiliates commissions, idempotency, refunds, maturation, payouts, summaries, and formula-safe CSV", async (t) => {
  const db = await setupDb();
  t.after(() => db.destroy());

  const DAY = 86400000;
  let clock = 1_700_000_000_000;
  const primary = new Affiliates(db, "primary", () => clock);
  const other = new Affiliates(db, "other", () => clock);

  const alice = await primary.createAffiliate({
    name: '=CMD("alice"),Inc',
    email: "alice@example.com",
    commissionType: "percent",
    commissionValue: 2000, // 20%
    holdDays: 14,
  });
  const bob = await primary.createAffiliate({
    name: "Bob Instant",
    email: "bob@example.com",
    commissionType: "fixed",
    commissionValue: 1500,
    holdDays: 0,
  });
  const aliceCode = await primary.createCode({
    affiliateId: alice.id,
    code: "ALICE20",
  });
  const bobCode = await primary.createCode({
    affiliateId: bob.id,
    code: "BOB15",
    productId: "prod_a",
  });
  await primary.trackClick("ALICE20");
  await primary.trackClick("ALICE20");
  await primary.trackClick("ALICE20");

  // Pending commission (holdDays = 14) with licenseId & customerId
  const c1 = await primary.recordCommission({
    code: "alice20",
    orderReference: "+ord_1",
    currency: "USD",
    grossMinor: 10000,
    licenseId: "lic_1",
    customerId: "cust_1",
  });
  assert.equal(c1.affiliate_code_id, aliceCode.id);
  assert.equal(c1.currency, "usd");
  assert.equal(c1.commission_minor, 2000);
  assert.equal(c1.status, "pending");
  assert.equal(c1.available_at, clock + 14 * DAY);
  assert.equal(c1.license_id, "lic_1");
  assert.equal(c1.customer_id, "cust_1");

  // Idempotent accrual returns exact existing row without duplicating
  const c1Dup = await primary.recordCommission({
    code: "ALICE20",
    orderReference: "+ord_1",
    currency: "usd",
    grossMinor: 99999,
  });
  assert.equal(c1Dup.id, c1.id);
  assert.equal(c1Dup.commission_minor, 2000);

  // Instant approved commission (holdDays = 0, fixed capped at grossMinor)
  clock += 1000;
  const c2 = await primary.recordCommission({
    code: "BOB15",
    orderReference: "ord_2",
    currency: "usd",
    grossMinor: 1000,
    productId: "prod_a",
  });
  assert.equal(c2.affiliate_code_id, bobCode.id);
  assert.equal(c2.commission_minor, 1000);
  assert.equal(c2.status, "approved");

  // Second Alice order in EUR for summary & partial/full refund testing
  clock += 1000;
  const c3 = await primary.recordCommission({
    code: "ALICE20",
    orderReference: "ord_3",
    currency: "eur",
    grossMinor: 5000,
  });
  assert.equal(c3.commission_minor, 1000);
  assert.equal(c3.status, "pending");

  // Third Alice order in USD to become paid via matured pending path
  clock += 1000;
  const c4 = await primary.recordCommission({
    code: "ALICE20",
    orderReference: "ord_4",
    currency: "usd",
    grossMinor: 4000,
  });
  assert.equal(c4.commission_minor, 800);

  // Fourth Alice order in USD to test approved -> partial refund -> reversed
  clock += 1000;
  const c5 = await primary.recordCommission({
    code: "ALICE20",
    orderReference: "ord_5",
    currency: "usd",
    grossMinor: 6000,
  });
  assert.equal(c5.commission_minor, 1200);

  // Reverse nonexistent order -> null
  assert.equal(await primary.reverseCommission("missing_ord"), null);

  // Partial refund on pending c1 (refund 2500 of 10000 -> remaining 7500 -> 20% = 1500)
  const c1Partial = await primary.reverseCommission("+ord_1", 2500);
  assert.equal(c1Partial!.commission_minor, 1500);
  assert.equal(c1Partial!.status, "pending");

  // Non-positive refundMinor leaves row unchanged
  const c1Zero = await primary.reverseCommission("+ord_1", 0);
  assert.equal(c1Zero!.commission_minor, 1500);

  // Immature pending cannot be marked paid
  await assert.rejects(
    () => primary.markPaid(c1.id),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "commission_not_mature",
  );
  await assert.rejects(
    () => primary.markPaid(randomUUID()),
    (err: unknown) => err instanceof AppError && err.status === 404,
  );
  await assert.rejects(
    () => other.markPaid(c2.id),
    (err: unknown) => err instanceof AppError && err.status === 404,
  );

  // Pay approved c2
  const c2Paid = await primary.markPaid(c2.id);
  assert.equal(c2Paid.status, "paid");
  assert.equal(c2Paid.paid_at, clock);

  // Cannot pay already paid commission
  await assert.rejects(
    () => primary.markPaid(c2.id),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "commission_not_payable",
  );

  // Partial refund on already-paid c2 leaves it unchanged; full refund (undefined) reverses it
  const c2PartialPaid = await primary.reverseCommission("ord_2", 200);
  assert.equal(c2PartialPaid!.status, "paid");
  assert.equal(c2PartialPaid!.commission_minor, 1000);
  const c2Disputed = await primary.reverseCommission("ord_2");
  assert.equal(c2Disputed!.status, "reversed");
  assert.equal(c2Disputed!.reversed_at, clock);
  // Idempotent reversal keeps original reversed_at
  const originalReversedAt = c2Disputed!.reversed_at;
  clock += 5000;
  const c2ReReversed = await primary.reverseCommission("ord_2");
  assert.equal(c2ReReversed!.reversed_at, originalReversedAt);

  // Reversed commission cannot be paid
  await assert.rejects(
    () => primary.markPaid(c2.id),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "commission_not_payable",
  );

  // Approve matured with explicit nowOverride (before maturation -> 0)
  assert.deepEqual(await primary.approveMatured(clock), { approvedCount: 0 });

  // Advance clock so c1, c3, c4 mature, while c5 is 1s past? Actually advance 14 days from c5
  // First advance to c4.available_at (c1, c3, c4 mature; c5 still pending by 1s)
  clock = c4.available_at;
  // Pay matured pending c4 directly!
  const c4Paid = await primary.markPaid(c4.id);
  assert.equal(c4Paid.status, "paid");
  assert.equal(c4Paid.paid_at, clock);

  // Approve remaining matured (c1 and c3; c5 still immature)
  assert.deepEqual(await primary.approveMatured(), { approvedCount: 2 });

  // Partial refund on approved c1 (cumulative 5000 of 10000 -> net 5000 -> 20% = 1000)
  const c1ApprovedPartial = await primary.reverseCommission("+ord_1", 5000);
  assert.equal(c1ApprovedPartial!.status, "approved");
  assert.equal(c1ApprovedPartial!.commission_minor, 1000);

  // Raising affiliate's rate after the sale must NEVER let a partial refund inflate commission
  await primary.updateAffiliate(alice.id, { commissionValue: 8000 }); // 80%
  const c1RateRaisedPartial = await primary.reverseCommission("+ord_1", 5500);
  assert.equal(c1RateRaisedPartial!.commission_minor, 1000);
  await primary.updateAffiliate(alice.id, { commissionValue: 2000 }); // restore 20%

  // Negative or non-integer refundMinor is rejected
  await assert.rejects(
    () => primary.reverseCommission("+ord_1", -100),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_refund",
  );

  // Batch summaries cover empty tenants, explicit affiliate subsets, and default full listing
  const batchSummaries = await primary.affiliateSummaries();
  assert.deepEqual(batchSummaries[alice.id]!.totalClicks, 3);
  assert.deepEqual(await other.affiliateSummaries(), {});
  const subsetSummaries = await primary.affiliateSummaries([bob.id]);
  assert.equal(Object.keys(subsetSummaries).length, 1);
  assert.equal(subsetSummaries[alice.id], undefined);

  // Full refund (>= grossMinor) on c3
  const c3Reversed = await primary.reverseCommission("ord_3", 5000);
  assert.equal(c3Reversed!.status, "reversed");

  // Summary for Alice covers pending (c5: 1200 usd), approved (c1: 1000 usd), paid (c4: 800 usd), reversed (c3: 1000 eur)
  const aliceSummary = await primary.affiliateSummary(alice.id);
  assert.deepEqual(aliceSummary, {
    affiliateId: alice.id,
    totalClicks: 3,
    conversions: 3,
    byCurrency: {
      usd: {
        pendingMinor: 1200,
        approvedMinor: 1000,
        paidMinor: 800,
        reversedMinor: 0,
        conversions: 3,
      },
      eur: {
        pendingMinor: 0,
        approvedMinor: 0,
        paidMinor: 0,
        reversedMinor: 1000,
        conversions: 0,
      },
    },
  });

  // Missing affiliate summary -> 404
  await assert.rejects(
    () => other.affiliateSummary(alice.id),
    (err: unknown) => err instanceof AppError && err.status === 404,
  );

  // List commissions with and without filters
  assert.equal((await primary.listCommissions()).length, 5);
  assert.equal(
    (await primary.listCommissions({ affiliateId: bob.id })).length,
    1,
  );
  assert.equal(
    (await primary.listCommissions({ status: "approved" })).length,
    1,
  );
  assert.equal(
    (await primary.listCommissions({ affiliateId: alice.id, status: "paid" }))
      .length,
    1,
  );

  // Export CSV with formula neutralization
  const csv = await primary.exportCommissionsCsv({
    affiliateId: alice.id,
    status: "approved",
  });
  const lines = csv.trimEnd().split("\r\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[0]!.startsWith("commission_id,affiliate_id,affiliate_name,"));
  assert.ok(lines[1]!.includes("\"'=CMD(\"\"alice\"\"),Inc\""));
  assert.ok(lines[1]!.includes("'+ord_1"));
});

test("affiliateSellerRoutes and affiliatePublicRoutes handle all HTTP endpoints and hide PII publicly", async (t) => {
  const db = await setupDb();
  t.after(() => db.destroy());

  const audits: Array<{ action: string; details: Record<string, string> }> = [];
  const app = Fastify({ logger: false });
  t.after(() => app.close());

  await app.register(rateLimit, { global: false });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError)
      return reply
        .code(err.status)
        .send({ error: err.code, message: err.message });
    if (err instanceof ZodError)
      return reply
        .code(400)
        .send({ error: "validation_error", issues: err.issues });
    throw err;
  });

  const context: TenantContextFor = () =>
    ({ db, tenant: primaryTenant }) as unknown as TenantServices;
  const audit = async (
    _req: unknown,
    action: string,
    details: Record<string, string>,
  ) => {
    audits.push({ action, details });
  };

  await app.register(
    async (seller) => {
      await affiliateSellerRoutes(seller, context, audit);
    },
    { prefix: "/seller" },
  );
  await app.register(
    async (pub) => {
      await affiliatePublicRoutes(pub, context);
    },
    { prefix: "/public" },
  );
  await app.ready();

  // POST /seller/affiliates
  const createdRes = await app.inject({
    method: "POST",
    url: "/seller/affiliates",
    payload: {
      name: "Partner One",
      email: "partner@example.com",
      commissionType: "percent",
      commissionValue: 2500,
      holdDays: 0,
    },
  });
  assert.equal(createdRes.statusCode, 200);
  const affiliate = createdRes.json().affiliate;
  assert.equal(affiliate.email, "partner@example.com");

  // PATCH /seller/affiliates/:id
  const updatedRes = await app.inject({
    method: "PATCH",
    url: `/seller/affiliates/${affiliate.id}`,
    payload: { name: "Partner Renamed" },
  });
  assert.equal(updatedRes.statusCode, 200);
  assert.equal(updatedRes.json().affiliate.name, "Partner Renamed");

  // POST /seller/affiliate-codes
  const codeRes = await app.inject({
    method: "POST",
    url: "/seller/affiliate-codes",
    payload: {
      affiliateId: affiliate.id,
      code: "launch25",
      productId: "prod_a",
      promotionCode: "PROMO25",
    },
  });
  assert.equal(codeRes.statusCode, 200);
  const code = codeRes.json().code;
  assert.equal(code.code, "LAUNCH25");

  // GET /public/referrals/:code tracks click and never leaks PII
  const refRes = await app.inject({
    method: "GET",
    url: "/public/referrals/launch25",
  });
  assert.equal(refRes.statusCode, 200);
  const refBody = refRes.json();
  assert.deepEqual(refBody, {
    code: "LAUNCH25",
    productId: "prod_a",
    promotionCode: "PROMO25",
  });
  assert.equal("email" in refBody, false);
  assert.equal("affiliateId" in refBody, false);
  assert.equal("affiliateName" in refBody, false);

  // PATCH /seller/affiliate-codes/:id disables then re-enables code
  const disableRes = await app.inject({
    method: "PATCH",
    url: `/seller/affiliate-codes/${code.id}`,
    payload: { active: false },
  });
  assert.equal(disableRes.statusCode, 200);
  assert.equal(disableRes.json().code.active, 0);

  const disabledRefRes = await app.inject({
    method: "GET",
    url: "/public/referrals/LAUNCH25",
  });
  assert.equal(disabledRefRes.statusCode, 404);

  await app.inject({
    method: "PATCH",
    url: `/seller/affiliate-codes/${code.id}`,
    payload: { active: true },
  });

  // Record a commission via service and test commission seller routes
  const service = new Affiliates(db, "primary");
  const commission = await service.recordCommission({
    code: "LAUNCH25",
    orderReference: "ord_http_1",
    currency: "usd",
    grossMinor: 20000,
    productId: "prod_a",
  });

  // GET /seller/affiliates returns affiliates + codes + summaries
  const listAffRes = await app.inject({
    method: "GET",
    url: "/seller/affiliates",
  });
  assert.equal(listAffRes.statusCode, 200);
  const listAffBody = listAffRes.json();
  assert.equal(listAffBody.affiliates.length, 1);
  assert.equal(listAffBody.codes.length, 1);
  assert.equal(listAffBody.summaries[affiliate.id].totalClicks, 1);
  assert.equal(
    listAffBody.summaries[affiliate.id].byCurrency.usd.approvedMinor,
    5000,
  );

  // GET /seller/affiliate-commissions
  const listCommRes = await app.inject({
    method: "GET",
    url: `/seller/affiliate-commissions?affiliateId=${affiliate.id}&status=approved`,
  });
  assert.equal(listCommRes.statusCode, 200);
  assert.equal(listCommRes.json().commissions.length, 1);
  assert.equal(listCommRes.json().commissions[0].code, "LAUNCH25");

  // POST /seller/affiliate-commissions/approve
  const approveRes = await app.inject({
    method: "POST",
    url: "/seller/affiliate-commissions/approve",
  });
  assert.equal(approveRes.statusCode, 200);
  assert.deepEqual(approveRes.json(), { approvedCount: 0 });

  // POST /seller/affiliate-commissions/:id/pay
  const payRes = await app.inject({
    method: "POST",
    url: `/seller/affiliate-commissions/${commission.id}/pay`,
  });
  assert.equal(payRes.statusCode, 200);
  assert.equal(payRes.json().commission.status, "paid");

  // GET /seller/affiliate-commissions/export
  const exportRes = await app.inject({
    method: "GET",
    url: "/seller/affiliate-commissions/export?status=paid",
  });
  assert.equal(exportRes.statusCode, 200);
  assert.equal(
    exportRes.headers["content-type"],
    "text/csv; charset=utf-8",
  );
  assert.equal(
    exportRes.headers["content-disposition"],
    'attachment; filename="affiliate-commissions.csv"',
  );
  assert.equal(exportRes.headers["cache-control"], "no-store");
  assert.ok(exportRes.body.includes("ord_http_1"));

  assert.deepEqual(
    audits.map((entry) => entry.action),
    [
      "affiliate.created",
      "affiliate.updated",
      "affiliate_code.created",
      "affiliate_code.updated",
      "affiliate_code.updated",
      "affiliate_commission.approved",
      "affiliate_commission.paid",
    ],
  );
});
