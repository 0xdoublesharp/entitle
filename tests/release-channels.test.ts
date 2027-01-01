import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import Fastify from "fastify";
import { ZodError } from "zod";
import { buildApp } from "../src/app.ts";
import { Artifacts } from "../src/artifacts.ts";
import { loadConfig } from "../src/config.ts";
import { hash, unseal } from "../src/crypto.ts";
import { migrate, type Tenant } from "../src/db.ts";
import { AppError } from "../src/errors.ts";
import { Licenses } from "../src/licensing.ts";
import { Auth } from "../src/auth.ts";
import { CustomerAccounts } from "../src/account-management.ts";
import {
  OidcPublishing,
  oidcChannelAllowed,
  parseAllowedChannels,
} from "../src/oidc-publishing.ts";
import { publisherInputSchema } from "../src/oidc-schema.ts";
import {
  ReleaseChannelService,
  releaseChannelClientRoutes,
  releaseChannelSchema,
  releaseChannelSellerRoutes,
  releaseChannels,
  rolloutEligible,
  validateVersionForChannel,
  type AdoptionSummary,
  type ReleaseChannel,
} from "../src/release-channels.ts";
import { Releases } from "../src/releases.ts";
import { InMemoryArtifactStore } from "../src/storage.ts";
import type { TenantServices } from "../src/tenant-api.ts";
import { isolatedDatabase } from "./helpers/database.ts";
import { oidcFixture, publisherInput } from "./helpers/oidc.ts";
import { zipBytes } from "./helpers/zip.ts";

process.env.NODE_ENV = "test";
const TMP_PARENT = "/Volumes/Scratch/entitle/tmp";

async function makeTempDir(prefix: string) {
  await mkdir(TMP_PARENT, { recursive: true });
  return mkdtemp(join(TMP_PARENT, prefix));
}

async function setupDb(t: TestContext) {
  const root = await makeTempDir("rc-unit-");
  const { db, close } = await isolatedDatabase(`sqlite:${root}/db`);
  await migrate(db);
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  const tenant = (await db<Tenant>("tenants").where({ id: "primary" }).first())!;
  return { root, db, tenant };
}

function findInstallationByEligibility(
  releaseId: string,
  rolloutPercent: number,
  wantEligible: boolean,
): string {
  for (let i = 0; i < 1000; i++) {
    const id = `inst-${wantEligible ? "yes" : "no"}-${i}`;
    if (rolloutEligible(id, releaseId, rolloutPercent, 0) === wantEligible)
      return id;
  }
  throw Error("Could not find installation ID matching eligibility");
}

test("release channel schema, version validation, and rollout eligibility", () => {
  assert.deepEqual(releaseChannels, [
    "mainline",
    "beta",
    "dev",
    "nightly",
    "lts",
  ]);
  for (const ch of releaseChannels)
    assert.equal(releaseChannelSchema.parse(ch), ch);
  assert.throws(() => releaseChannelSchema.parse("canary"));

  validateVersionForChannel("1.2.3", "mainline");
  validateVersionForChannel("2.0.0", "lts");
  validateVersionForChannel("2.4.0", "beta");
  validateVersionForChannel("2.4.0-beta.1", "beta");
  validateVersionForChannel("2.4.0-dev.1", "dev");
  validateVersionForChannel("2.4.0-nightly.20261212", "nightly");

  for (const [ver, ch] of [
    ["1.2.3-beta.1", "mainline"],
    ["2.0.0-rc.1", "lts"],
    ["v1.2.3", "mainline"],
    ["not-a-version", "beta"],
    ["2.4", "nightly"],
  ] as [string, ReleaseChannel][]) {
    assert.throws(
      () => validateVersionForChannel(ver, ch),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 400 &&
        err.code === "invalid_version",
    );
  }

  assert.equal(rolloutEligible("inst-1", "rel-1", 100, 1), false);
  assert.equal(rolloutEligible("inst-1", "rel-1", 0, 0), false);
  assert.equal(rolloutEligible("inst-1", "rel-1", -10, 0), false);
  assert.equal(rolloutEligible("inst-1", "rel-1", 100, 0), true);
  assert.equal(rolloutEligible("inst-1", "rel-1", 150, 0), true);

  const first = rolloutEligible("inst-fixed", "rel-fixed", 50, 0);
  assert.equal(rolloutEligible("inst-fixed", "rel-fixed", 50, 0), first);

  let eligibleCount = 0;
  for (let i = 0; i < 200; i++) {
    if (rolloutEligible(`inst-${i}`, "rel-dist", 50, 0)) eligibleCount++;
  }
  assert.ok(
    eligibleCount > 50 && eligibleCount < 150,
    `expected ~100/200 eligible, got ${eligibleCount}`,
  );
});

async function reportingFixture(t: TestContext) {
  const { db } = await setupDb(t);
  const service = new ReleaseChannelService(db, "primary");
  const productId = randomUUID(),
    releaseId = randomUUID();
  await db("products").insert({
    tenant_id: "primary",
    id: productId,
    slug: "reporting",
    name: "Reporting",
    framework: "generic",
    framework_config: "{}",
  });
  await db("releases").insert({
    tenant_id: "primary",
    id: releaseId,
    product_id: productId,
    version: "1.0.0",
    changelog: "",
    checksum: "a".repeat(64),
    size: 10,
    published_at: 1000,
    min_wp: "",
    min_php: "",
    min_free: "",
    tested: "",
  });
  const report = (installationId: string, status: "succeeded" | "failed") =>
    service.recordInstallReport({
      releaseId,
      installationId,
      status,
      autoPauseThreshold: { minReports: 5, maxFailureRate: 0.5 },
    });
  return { db, service, productId, releaseId, report };
}

test("rollout pauses when a successful fifth installation completes a sample with four failures", async (t) => {
  const { db, service, report, releaseId } = await reportingFixture(t);
  for (let i = 0; i < 4; i++) {
    assert.equal((await report(`device-${i}`, "failed")).autoPaused, false);
  }
  assert.equal((await report("device-4", "succeeded")).autoPaused, true);
  assert.equal(
    (await db("releases").where({ id: releaseId }).first()).rollout_paused,
    1,
  );
  await service.updateRollout(releaseId, { rolloutPaused: false });
  assert.equal((await report("device-4", "succeeded")).autoPaused, false);
  assert.equal((await report("device-5", "succeeded")).autoPaused, false);
  assert.equal((await report("device-6", "failed")).autoPaused, true);
});

test("release adoption counts a retried installation once, using its latest outcome", async (t) => {
  const { db, service, report, productId } = await reportingFixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await report("retry", "failed");
  await report("retry", "failed");
  t.mock.timers.tick(1000);
  await report("retry", "succeeded");
  await report("other", "failed");
  for (const filter of [undefined, productId]) {
    const { releases } = await service.adoptionSummary(filter);
    const { succeeded, failed, failureRate } = releases[0]!;
    assert.deepEqual(
      { succeeded, failed, failureRate },
      { succeeded: 1, failed: 1, failureRate: 0.5 },
    );
  }
  assert.equal((await db("release_install_reports")).length, 4);
});

test("customer closure preserves distinct installation identities in rollout failure counts and auto-pause", async (t) => {
  const { db, service, productId, releaseId, report } = await reportingFixture(t);
  const tenant = (await db<Tenant>("tenants").where({ id: "primary" }).first())!;
  const config = loadConfig({
    APP_SECRET: "42".repeat(32),
    OPERATOR_TOKEN: "release-channels-closure-operator-token",
  });
  await db("customers").insert({
    tenant_id: "primary",
    id: "cust-a",
    email: "a@example.test",
    stripe_id: null,
  });
  await db("licenses").insert({
    tenant_id: "primary",
    id: "lic-a",
    customer_id: "cust-a",
    product_id: productId,
    plan_id: null,
    site_allowance: 2,
    paid_through: 0,
    billing_status: "canceled",
    subscription_id: null,
    provenance: "paid",
    key_hash: hash("closed-key"),
    revoked: 1,
    refund_revoked: 0,
    suspended: 0,
    lock_version: 0,
  });
  await db("installations").insert([
    {
      tenant_id: "primary",
      id: "inst-a1",
      license_id: "lic-a",
      installation_id: "client-a1",
      site_url: "a1.example.test",
      active: 1,
      exempt: 0,
      token_hash: hash("tok-a1"),
      token_cipher: "cipher-a1",
    },
    {
      tenant_id: "primary",
      id: "inst-a2",
      license_id: "lic-a",
      installation_id: "client-a2",
      site_url: "a2.example.test",
      active: 1,
      exempt: 0,
      token_hash: hash("tok-a2"),
      token_cipher: "cipher-a2",
    },
  ]);

  // Customer A reports 2 failed installs; Customer B reports 1 failed and 1 succeeded.
  assert.equal((await report("client-a1", "failed")).autoPaused, false);
  assert.equal((await report("client-a2", "failed")).autoPaused, false);
  assert.equal((await report("client-b1", "failed")).autoPaused, false);
  assert.equal((await report("client-b2", "succeeded")).autoPaused, false);

  // Close Customer A: both of A's reports are scrubbed to distinct anonymized IDs.
  const requestId = randomUUID();
  await db("account_closures").insert({
    tenant_id: "primary",
    customer_id: "cust-a",
    id: requestId,
    status: "awaiting_operator",
    blockers: "[]",
    requested_at: Date.now(),
    completed_at: null,
  });
  const accounts = new CustomerAccounts(db, new Auth(db, config, tenant));
  const closure = await accounts.approveClosure("cust-a", requestId, "op-1", {
    quiesced: true,
    stripeReconciled: true,
    retentionReviewed: true,
  });
  assert.equal(closure.status, "completed");
  const scrubbed = await db("release_install_reports")
    .where("installation_id", "like", "closed-%")
    .select("installation_id");
  assert.equal(scrubbed.length, 2);
  assert.notEqual(scrubbed[0]!.installation_id, scrubbed[1]!.installation_id);

  // Fifth distinct installation succeeds -> 3 failures out of 5 (60% >= 50%) -> auto-pause triggers!
  assert.equal((await report("client-c1", "succeeded")).autoPaused, true);
  assert.equal(
    (await db("releases").where({ id: releaseId }).first()).rollout_paused,
    1,
  );
  const summary = (await service.adoptionSummary(productId)).releases[0]!;
  assert.deepEqual(
    { succeeded: summary.succeeded, failed: summary.failed, failureRate: summary.failureRate },
    { succeeded: 2, failed: 3, failureRate: 0.6 },
  );
});

test("customer closure anonymizes only the closing customer's rollout reports when another customer shares a client installation ID", async (t) => {
  const { db, service, productId, releaseId } = await reportingFixture(t);
  const tenant = (await db<Tenant>("tenants").where({ id: "primary" }).first())!;
  const config = loadConfig({
    APP_SECRET: "42".repeat(32),
    OPERATOR_TOKEN: "release-channels-shared-id-operator-token",
  });
  await db("customers").insert([
    { tenant_id: "primary", id: "cust-a", email: "a@example.test", stripe_id: null },
    { tenant_id: "primary", id: "cust-b", email: "b@example.test", stripe_id: null },
  ]);
  await db("licenses").insert([
    {
      tenant_id: "primary",
      id: "lic-a",
      customer_id: "cust-a",
      product_id: productId,
      plan_id: null,
      site_allowance: 1,
      paid_through: 0,
      billing_status: "canceled",
      subscription_id: null,
      provenance: "paid",
      key_hash: hash("closed-key-a"),
      revoked: 1,
      refund_revoked: 0,
      suspended: 0,
      lock_version: 0,
    },
    {
      tenant_id: "primary",
      id: "lic-b",
      customer_id: "cust-b",
      product_id: productId,
      plan_id: null,
      site_allowance: 1,
      paid_through: Date.now() + 86400000,
      billing_status: "active",
      subscription_id: null,
      provenance: "paid",
      key_hash: hash("active-key-b"),
      revoked: 0,
      refund_revoked: 0,
      suspended: 0,
      lock_version: 0,
    },
  ]);
  await db("installations").insert([
    {
      tenant_id: "primary",
      id: "inst-row-a",
      license_id: "lic-a",
      installation_id: "shared-site-1",
      site_url: "a.example.test",
      active: 1,
      exempt: 0,
      token_hash: hash("tok-shared-a"),
      token_cipher: "cipher-a",
    },
    {
      tenant_id: "primary",
      id: "inst-row-b",
      license_id: "lic-b",
      installation_id: "shared-site-1",
      site_url: "b.example.test",
      active: 1,
      exempt: 0,
      token_hash: hash("tok-shared-b"),
      token_cipher: "cipher-b",
    },
  ]);

  await service.recordInstallReport({
    releaseId,
    installationId: "shared-site-1",
    installationRowId: "inst-row-a",
    status: "failed",
    autoPauseThreshold: { minReports: 5, maxFailureRate: 0.5 },
  });
  await service.recordInstallReport({
    releaseId,
    installationId: "shared-site-1",
    installationRowId: "inst-row-b",
    status: "succeeded",
    autoPauseThreshold: { minReports: 5, maxFailureRate: 0.5 },
  });

  const requestId = randomUUID();
  await db("account_closures").insert({
    tenant_id: "primary",
    customer_id: "cust-a",
    id: requestId,
    status: "awaiting_operator",
    blockers: "[]",
    requested_at: Date.now(),
    completed_at: null,
  });
  const accounts = new CustomerAccounts(db, new Auth(db, config, tenant));
  const closure = await accounts.approveClosure("cust-a", requestId, "op-1", {
    quiesced: true,
    stripeReconciled: true,
    retentionReviewed: true,
  });
  assert.equal(closure.status, "completed");

  const reports = await db("release_install_reports").orderBy("status");
  assert.equal(reports.length, 2);
  const failedRow = reports.find((r) => r.status === "failed")!;
  const succeededRow = reports.find((r) => r.status === "succeeded")!;
  assert.match(failedRow.installation_id, /^closed-/);
  assert.match(failedRow.installation_row_id, /^closed-/);
  assert.ok(failedRow.installation_id.length <= 150);
  assert.ok(failedRow.installation_row_id.length <= 150);
  // Customer B's report is completely untouched.
  assert.equal(succeededRow.installation_id, "shared-site-1");
  assert.equal(succeededRow.installation_row_id, "inst-row-b");

  // Customer B reporting again updates B's own latest outcome rather than creating a third installation.
  await service.recordInstallReport({
    releaseId,
    installationId: "shared-site-1",
    installationRowId: "inst-row-b",
    status: "succeeded",
    autoPauseThreshold: { minReports: 5, maxFailureRate: 0.5 },
  });
  const summary = (await service.adoptionSummary(productId)).releases[0]!;
  assert.deepEqual(
    { succeeded: summary.succeeded, failed: summary.failed },
    { succeeded: 1, failed: 1 },
  );
});

test("a successful retry in the same millisecond supersedes the failure regardless of UUID order", async (t) => {
  const { db, service, report, releaseId } = await reportingFixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  // The first report has a UUID that sorts after any subsequent random v4 ID.
  await db("release_install_reports").insert({
    tenant_id: "primary",
    release_id: releaseId,
    installation_id: "retry",
    id: "ffffffff-ffff-4fff-bfff-ffffffffffff",
    status: "failed",
    reported_at: Date.now(),
  });
  await report("retry", "succeeded");
  await report("device-2", "succeeded");
  await report("device-3", "succeeded");
  await report("device-4", "failed");
  assert.equal((await report("device-5", "failed")).autoPaused, false);
  assert.equal((await service.adoptionSummary()).releases[0]!.failureRate, 0.4);
});

test("ReleaseChannelService covers rollout updates, install reports, auto-pause, pruning, and adoption summary", async (t) => {
  const { db } = await setupDb(t);
  const service = new ReleaseChannelService(db, "primary");

  // Empty adoption summary
  const emptySummary = await service.adoptionSummary();
  assert.deepEqual(emptySummary, {
    totalActiveInstallations: 0,
    byChannel: {},
    byVersion: {},
    releases: [],
  });

  const prodA = randomUUID();
  const prodB = randomUUID();
  await db("products").insert([
    {
      tenant_id: "primary",
      id: prodA,
      slug: "prod-a",
      name: "Product A",
      framework: "generic",
      framework_config: "{}",
    },
    {
      tenant_id: "primary",
      id: prodB,
      slug: "prod-b",
      name: "Product B",
      framework: "generic",
      framework_config: "{}",
    },
  ]);

  const customerId = randomUUID();
  await db("customers").insert({
    tenant_id: "primary",
    id: customerId,
    email: "user@example.test",
    stripe_id: null,
  });
  const licA = randomUUID();
  const licB = randomUUID();
  await db("licenses").insert([
    {
      tenant_id: "primary",
      id: licA,
      customer_id: customerId,
      product_id: prodA,
      plan_id: null,
      site_allowance: 5,
      paid_through: Date.now() + 86400000,
      billing_status: "active",
      subscription_id: null,
      key_hash: hash("key-a"),
      revoked: 0,
      refund_revoked: 0,
      suspended: 0,
      lock_version: 0,
    },
    {
      tenant_id: "primary",
      id: licB,
      customer_id: customerId,
      product_id: prodB,
      plan_id: null,
      site_allowance: 5,
      paid_through: Date.now() + 86400000,
      billing_status: "active",
      subscription_id: null,
      key_hash: hash("key-b"),
      revoked: 0,
      refund_revoked: 0,
      suspended: 0,
      lock_version: 0,
    },
  ]);

  const seedRelease = async (
    productId: string,
    version: string,
    channel: ReleaseChannel,
    publishedAt: number,
  ) => {
    const id = randomUUID();
    await db("releases").insert({
      tenant_id: "primary",
      id,
      product_id: productId,
      version,
      changelog: "notes",
      published_at: publishedAt,
      withdrawn: 0,
      checksum: "a".repeat(64),
      size: 100,
      min_wp: "",
      min_php: "",
      min_free: "",
      tested: "",
      channel,
      rollout_percent: 100,
      rollout_paused: 0,
    });
    return id;
  };

  const relBeta = await seedRelease(prodA, "2.0.0-beta.1", "beta", 1000);
  const relStable = await seedRelease(prodA, "1.0.0", "beta", 2000);
  const relProdB = await seedRelease(prodB, "1.0.0", "mainline", 3000);

  // updateRollout validation & errors
  await assert.rejects(service.updateRollout(relStable, { rolloutPercent: -1 }), {
    code: "invalid_rollout",
  });
  await assert.rejects(
    service.updateRollout(relStable, { rolloutPercent: 101 }),
    { code: "invalid_rollout" },
  );
  await assert.rejects(
    service.updateRollout(relStable, { rolloutPercent: 12.5 }),
    { code: "invalid_rollout" },
  );
  await assert.rejects(
    service.updateRollout(randomUUID(), { rolloutPercent: 50 }),
    { code: "not_found" },
  );
  await assert.rejects(service.updateRollout(relStable, {}), {
    code: "invalid_rollout",
  });
  await assert.rejects(
    service.updateRollout(relBeta, { channel: "mainline" }),
    { code: "invalid_version" },
  );
  await assert.rejects(service.updateRollout(relBeta, { channel: "lts" }), {
    code: "invalid_version",
  });

  // updateRollout valid mutations
  const moved = await service.updateRollout(relStable, {
    channel: "mainline",
    rolloutPercent: 25,
    rolloutPaused: true,
  });
  assert.equal(moved.channel, "mainline");
  assert.equal(moved.rollout_percent, 25);
  assert.equal(moved.rollout_paused, 1);

  const resumed = await service.updateRollout(relStable, {
    rolloutPaused: false,
  });
  assert.equal(resumed.rollout_paused, 0);

  // Installations for adoption and version tracking
  await db("installations").insert([
    {
      tenant_id: "primary",
      id: randomUUID(),
      license_id: licA,
      installation_id: "inst-a-1",
      site_url: "device://a1",
      active: 1,
      exempt: 0,
      token_hash: hash("tok-a1"),
      token_cipher: "c",
      channel: "mainline",
      current_version: null,
    },
    {
      tenant_id: "primary",
      id: randomUUID(),
      license_id: licA,
      installation_id: "inst-a-2",
      site_url: "device://a2",
      active: 1,
      exempt: 0,
      token_hash: hash("tok-a2"),
      token_cipher: "c",
      channel: "mainline",
      current_version: "1.0.0",
    },
    {
      tenant_id: "primary",
      id: randomUUID(),
      license_id: licA,
      installation_id: "inst-a-3",
      site_url: "device://a3",
      active: 1,
      exempt: 0,
      token_hash: hash("tok-a3"),
      token_cipher: "c",
      channel: "beta",
      current_version: null,
    },
    {
      tenant_id: "primary",
      id: randomUUID(),
      license_id: licA,
      installation_id: "inst-a-inactive",
      site_url: "device://a4",
      active: 0,
      exempt: 0,
      token_hash: hash("tok-a4"),
      token_cipher: "c",
      channel: "beta",
      current_version: "0.9.0",
    },
    {
      tenant_id: "primary",
      id: randomUUID(),
      license_id: licB,
      installation_id: "inst-a-1",
      site_url: "device://b1",
      active: 1,
      exempt: 0,
      token_hash: hash("tok-b1"),
      token_cipher: "c",
      channel: "lts",
      current_version: "0.5.0",
    },
  ]);

  // recordInstallReport: non-existent release
  await assert.rejects(
    service.recordInstallReport({
      releaseId: randomUUID(),
      installationId: "inst-a-1",
      status: "succeeded",
    }),
    { code: "not_found" },
  );

  // Pre-seed telemetry row for prodB with null first_install_report_at to test null branch
  await db("integration_telemetry").insert({
    tenant_id: "primary",
    product_id: prodB,
    first_install_report_at: null,
    last_event_at: 100,
  });
  await service.recordInstallReport({
    releaseId: relProdB,
    installationId: "inst-a-1",
    status: "failed",
    errorCode: "E_DISK",
  });
  const telB = await db("integration_telemetry")
    .where({ tenant_id: "primary", product_id: prodB })
    .first();
  assert.ok(telB.first_install_report_at > 0);

  // First succeeded report on prodA creates integration_telemetry and updates inst-a-1 only on prodA
  const r1 = await service.recordInstallReport({
    releaseId: relStable,
    installationId: "inst-a-1",
    status: "succeeded",
    fromVersion: "0.9.0",
  });
  assert.equal(r1.autoPaused, false);
  assert.ok(r1.reportId);

  const instA1 = await db("installations")
    .where({ license_id: licA, installation_id: "inst-a-1" })
    .first();
  assert.equal(instA1.current_version, "1.0.0");
  const instB1 = await db("installations")
    .where({ license_id: licB, installation_id: "inst-a-1" })
    .first();
  assert.equal(instB1.current_version, "0.5.0");

  const telAFirst = await db("integration_telemetry")
    .where({ tenant_id: "primary", product_id: prodA })
    .first();
  assert.ok(telAFirst.first_install_report_at > 0);

  // Second succeeded report preserves original first_install_report_at
  await service.recordInstallReport({
    releaseId: relStable,
    installationId: "inst-a-2",
    status: "succeeded",
  });
  const telASecond = await db("integration_telemetry")
    .where({ tenant_id: "primary", product_id: prodA })
    .first();
  assert.equal(
    telASecond.first_install_report_at,
    telAFirst.first_install_report_at,
  );

  // Auto-pause threshold: 2 succeeded so far
  const threshold = { minReports: 5, maxFailureRate: 0.5 };
  // 3rd report (1 failed, total 3 < 5) -> no auto-pause
  assert.equal(
    (
      await service.recordInstallReport({
        releaseId: relStable,
        installationId: "inst-x1",
        status: "failed",
        errorCode: "E_FAIL",
        autoPauseThreshold: threshold,
      })
    ).autoPaused,
    false,
  );
  // 4th report (3 succeeded, 1 failed, total 4)
  await service.recordInstallReport({
    releaseId: relStable,
    installationId: "inst-x2",
    status: "succeeded",
  });
  // 5th report (3 succeeded, 2 failed, total 5 >= 5, rate 0.4 < 0.5) -> no auto-pause
  assert.equal(
    (
      await service.recordInstallReport({
        releaseId: relStable,
        installationId: "inst-x3",
        status: "failed",
        autoPauseThreshold: threshold,
      })
    ).autoPaused,
    false,
  );
  // 6th report (3 succeeded, 3 failed, total 6 >= 5, rate 0.5 >= 0.5) -> auto-pause!
  assert.equal(
    (
      await service.recordInstallReport({
        releaseId: relStable,
        installationId: "inst-x4",
        status: "failed",
        autoPauseThreshold: threshold,
      })
    ).autoPaused,
    true,
  );
  const pausedRow = await db("releases").where({ id: relStable }).first();
  assert.equal(pausedRow.rollout_paused, 1);

  // Already paused release returns autoPaused: false on subsequent failures
  assert.equal(
    (
      await service.recordInstallReport({
        releaseId: relStable,
        installationId: "inst-x5",
        status: "failed",
        autoPauseThreshold: threshold,
      })
    ).autoPaused,
    false,
  );

  // pruneChannelReleases validation & execution
  await assert.rejects(
    service.pruneChannelReleases(prodA, "mainline" as "dev", 2),
    { code: "invalid_channel" },
  );
  await assert.rejects(service.pruneChannelReleases(prodA, "dev", -1), {
    code: "invalid_keep_latest",
  });
  await assert.rejects(service.pruneChannelReleases(prodA, "dev", 1.5), {
    code: "invalid_keep_latest",
  });
  await assert.rejects(service.pruneChannelReleases(prodA, "dev", 1001), {
    code: "invalid_keep_latest",
  });

  const n1 = await seedRelease(prodA, "2.0.0-nightly.1", "nightly", 10000);
  const n2 = await seedRelease(prodA, "2.0.0-nightly.2", "nightly", 20000);
  const n3 = await seedRelease(prodA, "2.0.0-nightly.3", "nightly", 30000);
  const n4 = await seedRelease(prodA, "2.0.0-nightly.4", "nightly", 40000);
  const d1 = await seedRelease(prodA, "2.0.0-dev.1", "dev", 10000);

  assert.deepEqual(await service.pruneChannelReleases(prodA, "nightly", 2), {
    withdrawnCount: 2,
  });
  const nightlies = await db("releases")
    .whereIn("id", [n1, n2, n3, n4])
    .select("id", "withdrawn");
  const byId = new Map(nightlies.map((r) => [r.id, r.withdrawn]));
  assert.equal(byId.get(n1), 1);
  assert.equal(byId.get(n2), 1);
  assert.equal(byId.get(n3), 0);
  assert.equal(byId.get(n4), 0);

  assert.deepEqual(await service.pruneChannelReleases(prodA, "dev", 5), {
    withdrawnCount: 0,
  });
  assert.deepEqual(await service.pruneChannelReleases(prodA, "dev", 0), {
    withdrawnCount: 1,
  });
  assert.equal((await db("releases").where({ id: d1 }).first()).withdrawn, 1);
  assert.deepEqual(await service.pruneChannelReleases(prodA, "nightly", 2), {
    withdrawnCount: 0,
  });
  assert.deepEqual(
    (await db("business_events").where({ type: "release.withdrawn" }).pluck("resource_id")).sort(),
    [n1, n2, d1].sort(),
  );

  // adoptionSummary: unfiltered and filtered
  const allAdoption = await service.adoptionSummary();
  assert.equal(allAdoption.totalActiveInstallations, 4);
  assert.deepEqual(allAdoption.byChannel, { mainline: 2, beta: 1, lts: 1 });
  assert.deepEqual(allAdoption.byVersion, {
    "1.0.0": 2,
    unknown: 1,
    "0.5.0": 1,
  });
  const stableMetrics = allAdoption.releases.find(
    (r) => r.releaseId === relStable,
  )!;
  assert.equal(stableMetrics.succeeded, 3);
  assert.equal(stableMetrics.failed, 4);
  assert.ok(Math.abs(stableMetrics.failureRate - 4 / 7) < 1e-9);
  const betaMetrics = allAdoption.releases.find((r) => r.releaseId === relBeta)!;
  assert.equal(betaMetrics.succeeded, 0);
  assert.equal(betaMetrics.failed, 0);
  assert.equal(betaMetrics.failureRate, 0);

  const filtered = await service.adoptionSummary(prodA);
  assert.equal(filtered.totalActiveInstallations, 3);
  assert.ok(filtered.releases.every((r) => r.productId === prodA));
});

test("releaseChannelSellerRoutes and releaseChannelClientRoutes handle all HTTP endpoints", async (t) => {
  const { db, tenant } = await setupDb(t);
  const licensing = new Licenses(db, "ab".repeat(32), [], tenant);

  const prodA = randomUUID();
  const prodB = randomUUID();
  await db("products").insert([
    {
      tenant_id: "primary",
      id: prodA,
      slug: "desktop-app",
      name: "Desktop App",
      framework: "generic",
      framework_config: "{}",
    },
    {
      tenant_id: "primary",
      id: prodB,
      slug: "other-app",
      name: "Other App",
      framework: "generic",
      framework_config: "{}",
    },
  ]);

  const issued = await licensing.issueComplimentary(
    {
      email: "buyer@example.test",
      productId: prodA,
      siteAllowance: 2,
      expiresAt: Date.now() + 86400000,
      requestId: randomUUID(),
      confirm: true,
    },
    { type: "seller", id: "seller-1" },
  );
  const emailRow = await db("emails").where({ license_id: issued.id }).first();
  const message = unseal<{ text: string }>(emailRow.payload, "ab".repeat(32));
  const keyMatch = /DE-[A-Za-z0-9_-]+/.exec(message.text);
  assert.ok(keyMatch);
  const activation = await licensing.activate(
    keyMatch[0],
    "device-0001",
    undefined,
    "desktop-app",
  );

  const relMain = randomUUID();
  const relNightly1 = randomUUID();
  const relNightly2 = randomUUID();
  const relOther = randomUUID();
  await db("releases").insert([
    {
      tenant_id: "primary",
      id: relMain,
      product_id: prodA,
      version: "1.0.0",
      changelog: "main",
      published_at: 1000,
      withdrawn: 0,
      checksum: "a".repeat(64),
      size: 10,
      min_wp: "",
      min_php: "",
      min_free: "",
      tested: "",
      channel: "mainline",
      rollout_percent: 100,
      rollout_paused: 0,
    },
    {
      tenant_id: "primary",
      id: relNightly1,
      product_id: prodA,
      version: "1.1.0-nightly.1",
      changelog: "n1",
      published_at: 2000,
      withdrawn: 0,
      checksum: "b".repeat(64),
      size: 10,
      min_wp: "",
      min_php: "",
      min_free: "",
      tested: "",
      channel: "nightly",
      rollout_percent: 100,
      rollout_paused: 0,
    },
    {
      tenant_id: "primary",
      id: relNightly2,
      product_id: prodA,
      version: "1.1.0-nightly.2",
      changelog: "n2",
      published_at: 3000,
      withdrawn: 0,
      checksum: "c".repeat(64),
      size: 10,
      min_wp: "",
      min_php: "",
      min_free: "",
      tested: "",
      channel: "nightly",
      rollout_percent: 100,
      rollout_paused: 0,
    },
    {
      tenant_id: "primary",
      id: relOther,
      product_id: prodB,
      version: "1.0.0",
      changelog: "other",
      published_at: 1000,
      withdrawn: 0,
      checksum: "d".repeat(64),
      size: 10,
      min_wp: "",
      min_php: "",
      min_free: "",
      tested: "",
      channel: "mainline",
      rollout_percent: 100,
      rollout_paused: 0,
    },
  ]);

  const audits: Array<{ action: string; details: Record<string, string> }> = [];
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError)
      return reply
        .code(err.status)
        .send({ error: { code: err.code, message: err.message } });
    if (err instanceof ZodError)
      return reply
        .code(400)
        .send({ error: { code: "invalid_input", issues: err.issues } });
    return reply.code(500).send({ error: { code: "internal" } });
  });
  const ctx = () =>
    ({ db, tenant, licensing }) as unknown as TenantServices;
  await releaseChannelSellerRoutes(app, ctx, async (_req, action, details) => {
    audits.push({ action, details });
  });
  await releaseChannelClientRoutes(app, ctx);
  t.after(() => app.close());

  // PATCH /releases/:id/rollout
  const patchRes = await app.inject({
    method: "PATCH",
    url: `/releases/${relMain}/rollout`,
    payload: { rolloutPercent: 50, rolloutPaused: false, channel: "lts" },
  });
  assert.equal(patchRes.statusCode, 200, patchRes.body);
  assert.equal(patchRes.json().rollout_percent, 50);
  assert.equal(patchRes.json().channel, "lts");
  assert.equal(audits.at(-1)?.action, "release.rollout_updated");

  // POST /products/:slug/channels/:channel/prune
  const missingProd = await app.inject({
    method: "POST",
    url: "/products/missing-app/channels/nightly/prune",
    payload: { keepLatest: 1 },
  });
  assert.equal(missingProd.statusCode, 404);

  const pruneRes = await app.inject({
    method: "POST",
    url: "/products/desktop-app/channels/nightly/prune",
    payload: { keepLatest: 1 },
  });
  assert.equal(pruneRes.statusCode, 200, pruneRes.body);
  assert.deepEqual(pruneRes.json(), { withdrawnCount: 1 });
  assert.equal(audits.at(-1)?.action, "release.channel_pruned");

  // PATCH /activation/channel (current_version null -> stays null)
  const authHeaders = { authorization: `Bearer ${activation.token}` };
  const ch1 = await app.inject({
    method: "PATCH",
    url: "/activation/channel",
    headers: authHeaders,
    payload: { channel: "beta" },
  });
  assert.equal(ch1.statusCode, 200, ch1.body);
  assert.deepEqual(ch1.json(), {
    installationId: "device-0001",
    channel: "beta",
    currentVersion: null,
  });

  // PATCH /activation/channel with currentVersion
  const ch2 = await app.inject({
    method: "PATCH",
    url: "/activation/channel",
    headers: authHeaders,
    payload: { channel: "nightly", currentVersion: "1.1.0-nightly.2" },
  });
  assert.equal(ch2.statusCode, 200, ch2.body);
  assert.deepEqual(ch2.json(), {
    installationId: "device-0001",
    channel: "nightly",
    currentVersion: "1.1.0-nightly.2",
  });

  // PATCH /activation/channel without currentVersion preserves existing current_version
  const ch3 = await app.inject({
    method: "PATCH",
    url: "/activation/channel",
    headers: authHeaders,
    payload: { channel: "lts" },
  });
  assert.equal(ch3.statusCode, 200, ch3.body);
  assert.equal(ch3.json().currentVersion, "1.1.0-nightly.2");

  // POST /updates/report wrong product -> 404
  const wrongProd = await app.inject({
    method: "POST",
    url: "/updates/report",
    headers: authHeaders,
    payload: { releaseId: relOther, status: "succeeded" },
  });
  assert.equal(wrongProd.statusCode, 404);

  // POST /updates/report succeeded + 5 failures -> auto-pause
  const repOk = await app.inject({
    method: "POST",
    url: "/updates/report",
    headers: authHeaders,
    payload: {
      releaseId: relMain,
      status: "succeeded",
      fromVersion: "0.9.0",
    },
  });
  assert.equal(repOk.statusCode, 200, repOk.body);
  assert.equal(repOk.json().ok, true);
  assert.equal(repOk.json().autoPaused, false);

  // A single installation spamming 5 failed reports must NOT auto-pause the global rollout!
  for (let i = 0; i < 5; i++) {
    const r = await app.inject({
      method: "POST",
      url: "/updates/report",
      headers: authHeaders,
      payload: {
        releaseId: relMain,
        status: "failed",
        errorCode: "E_CHECKSUM",
      },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().autoPaused, false);
  }
  // Four more devices failing brings the total to five distinct failures.
  await db("licenses").where({ id: issued.id }).update({ site_allowance: 10 });
  const extraTokens: string[] = [];
  for (let i = 2; i <= 5; i++) {
    const act = await licensing.activate(keyMatch[0], `device-000${i}`, undefined, "desktop-app");
    extraTokens.push(act.token);
  }
  for (let i = 0; i < 3; i++) {
    const r = await app.inject({
      method: "POST",
      url: "/updates/report",
      headers: { authorization: `Bearer ${extraTokens[i]}` },
      payload: {
        releaseId: relMain,
        status: "failed",
        errorCode: "E_CHECKSUM",
      },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().autoPaused, false);
  }
  const repPause = await app.inject({
    method: "POST",
    url: "/updates/report",
    headers: { authorization: `Bearer ${extraTokens[3]}` },
    payload: {
      releaseId: relMain,
      status: "failed",
      errorCode: "E_CHECKSUM",
    },
  });
  assert.equal(repPause.statusCode, 200, repPause.body);
  assert.equal(repPause.json().autoPaused, true);

  // These same installations report a different mix on another release.
  for (const token of extraTokens) {
    const failure = await app.inject({
      method: "POST",
      url: "/updates/report",
      headers: { authorization: `Bearer ${token}` },
      payload: { releaseId: relNightly2, status: "failed" },
    });
    assert.equal(failure.json().autoPaused, false);
  }
  const lastSuccess = await app.inject({
    method: "POST",
    url: "/updates/report",
    headers: authHeaders,
    payload: { releaseId: relNightly2, status: "succeeded" },
  });
  assert.equal(lastSuccess.json().autoPaused, true);

  // Unentitled (revoked) license is rejected on PATCH /activation/channel and POST /updates/report
  await db("licenses").where({ id: issued.id }).update({ revoked: 1 });
  const unentitledCh = await app.inject({
    method: "PATCH",
    url: "/activation/channel",
    headers: authHeaders,
    payload: { channel: "beta" },
  });
  assert.equal(unentitledCh.statusCode, 403);
  const unentitledRep = await app.inject({
    method: "POST",
    url: "/updates/report",
    headers: authHeaders,
    payload: { releaseId: relMain, status: "succeeded" },
  });
  assert.equal(unentitledRep.statusCode, 403);
  await db("licenses").where({ id: issued.id }).update({ revoked: 0 });

  // GET /releases/adoption (all & filtered)
  const adoptAll = await app.inject({
    method: "GET",
    url: "/releases/adoption",
  });
  assert.equal(adoptAll.statusCode, 200);
  assert.equal(adoptAll.json().totalActiveInstallations, 5);

  const adoptFiltered = await app.inject({
    method: "GET",
    url: `/releases/adoption?productId=${prodA}`,
  });
  assert.equal(adoptFiltered.statusCode, 200);
  assert.equal(adoptFiltered.json().releases.length, 3);
  for (const response of [adoptAll, adoptFiltered]) {
    const { releases } = response.json<AdoptionSummary>();
    const main = releases.find((row) => row.releaseId === relMain)!;
    assert.equal(main.failed, 5);
    assert.equal(main.succeeded, 0);
    const nightly = releases.find((row) => row.releaseId === relNightly2)!;
    assert.equal(nightly.rolloutPaused, true);
    assert.equal(nightly.failureRate, 0.8);
  }
});

test("Releases supports channels, prereleases on pre-release channels, and staged rollout eligibility", async (t) => {
  const { root, db, tenant } = await setupDb(t);
  const store = new InMemoryArtifactStore();
  const releases = new Releases(db, store, tenant, join(root, "work"));

  const productId = randomUUID();
  await db("products").insert({
    tenant_id: "primary",
    id: productId,
    slug: "wp-plugin",
    name: "WP Plugin",
    framework: "wordpress",
    framework_config: "{}",
  });

  const makeZip = async (version: string) => {
    const file = join(root, `wp-${version}.zip`);
    await writeFile(
      file,
      zipBytes([
        {
          name: "wp-plugin/wp-plugin.php",
          data: `<?php\n/*\nPlugin Name: WP Plugin\nVersion: ${version}\n*/`,
        },
      ]),
    );
    return file;
  };
  const base = {
    product: "wp-plugin",
    changelog: "Notes",
    minWp: "6.0",
    minPhp: "8.0",
    minFree: "1.0.0",
    tested: "6.7",
  };

  // Invalid rollout percent
  await assert.rejects(
    releases.publish({
      ...base,
      version: "1.0.0",
      file: await makeZip("1.0.0"),
      rolloutPercent: 105,
    }),
    { code: "invalid_rollout" },
  );

  // Prerelease rejected on mainline and lts
  await assert.rejects(
    releases.publish({
      ...base,
      version: "1.0.0-beta.1",
      file: await makeZip("1.0.0-beta.1"),
    }),
    { code: "invalid_version" },
  );
  await assert.rejects(
    releases.publish({
      ...base,
      version: "1.0.0-rc.1",
      file: await makeZip("1.0.0-rc.1"),
      channel: "lts",
    }),
    { code: "invalid_version" },
  );

  // Publish v1.0.0 (mainline 100%), v2.0.0 (mainline 50%), v2.1.0-beta.1 (beta 100%)
  const v1 = await releases.publish({
    ...base,
    version: "1.0.0",
    file: await makeZip("1.0.0"),
  });
  const v2 = await releases.publish({
    ...base,
    version: "2.0.0",
    file: await makeZip("2.0.0"),
    channel: "mainline",
    rolloutPercent: 50,
  });
  const vBeta = await releases.publish({
    ...base,
    version: "2.1.0-beta.1",
    file: await makeZip("2.1.0-beta.1"),
    channel: "beta",
  });
  assert.equal(v1.channel, "mainline");
  assert.equal(v2.rollout_percent, 50);
  assert.equal(vBeta.channel, "beta");

  // Backwards-compatible latest(productId) returns mainline highest
  assert.equal((await releases.latest(productId))?.version, "2.0.0");
  // Channel-specific latest
  assert.equal(
    (await releases.latest(productId, { channel: "beta" }))?.version,
    "2.1.0-beta.1",
  );
  assert.equal(
    await releases.latest(productId, { channel: "nightly" }),
    undefined,
  );

  // Staged rollout eligibility: eligible gets 2.0.0, ineligible falls back to 1.0.0
  const yesInst = findInstallationByEligibility(v2.id, 50, true);
  const noInst = findInstallationByEligibility(v2.id, 50, false);
  assert.equal(
    (await releases.latest(productId, { installationId: yesInst }))?.version,
    "2.0.0",
  );
  assert.equal(
    (await releases.latest(productId, { installationId: noInst }))?.version,
    "1.0.0",
  );

  // Paused release is skipped
  await new ReleaseChannelService(db, "primary").updateRollout(v2.id, {
    rolloutPaused: true,
  });
  assert.equal(
    (await releases.latest(productId, { installationId: yesInst }))?.version,
    "1.0.0",
  );
});

test("Artifacts supports channels, multi-target channel validation, and staged rollout eligibility", async (t) => {
  const { root, db, tenant } = await setupDb(t);
  const store = new InMemoryArtifactStore();
  const artifacts = new Artifacts(db, store, tenant);

  const productId = randomUUID();
  await db("products").insert({
    tenant_id: "primary",
    id: productId,
    slug: "cli-tool",
    name: "CLI Tool",
    framework: "generic",
    framework_config: JSON.stringify({ activationKind: "device" }),
  });

  const file = join(root, "cli.bin");
  await writeFile(file, Buffer.from("binary-payload"));

  // Invalid rolloutPercent
  await assert.rejects(
    artifacts.publish({
      product: "cli-tool",
      version: "1.0.0",
      target: "linux-x64",
      filename: "cli-linux.bin",
      changelog: "init",
      file,
      rolloutPercent: -5,
    }),
    { code: "invalid_rollout" },
  );

  // Publish v1.0.0 mainline 100%, v2.0.0 mainline 50%, v2.1.0-dev.1 dev 100%
  const r1 = await artifacts.publish({
    product: "cli-tool",
    version: "1.0.0",
    target: "linux-x64",
    filename: "cli-1.bin",
    changelog: "v1",
    file,
  });
  const r2 = await artifacts.publish({
    product: "cli-tool",
    version: "2.0.0",
    target: "linux-x64",
    filename: "cli-2.bin",
    changelog: "v2",
    file,
    channel: "mainline",
    rolloutPercent: 50,
  });
  const rDev = await artifacts.publish({
    product: "cli-tool",
    version: "2.1.0-dev.1",
    target: "linux-x64",
    filename: "cli-dev-linux.bin",
    changelog: "dev",
    file,
    channel: "dev",
  });
  assert.equal(r1.release.channel, "mainline");
  assert.equal(r2.release.rollout_percent, 50);
  assert.equal(rDev.release.channel, "dev");

  // Adding a second target on same version: matching channel succeeds, mismatched channel fails
  const rDevMac = await artifacts.publish({
    product: "cli-tool",
    version: "2.1.0-dev.1",
    target: "darwin-arm64",
    filename: "cli-dev-mac.bin",
    changelog: "dev",
    file,
    channel: "dev",
  });
  assert.equal(rDevMac.release.id, rDev.release.id);

  await assert.rejects(
    artifacts.publish({
      product: "cli-tool",
      version: "2.1.0-dev.1",
      target: "win32-x64",
      filename: "cli-dev-win.bin",
      changelog: "dev",
      file,
      channel: "beta",
    }),
    { code: "release_channel_changed" },
  );

  // Backwards-compatible latest(productId, target)
  assert.equal(
    (await artifacts.latest(productId, "linux-x64"))?.release.version,
    "2.0.0",
  );
  // Channel latest
  assert.equal(
    (await artifacts.latest(productId, "linux-x64", { channel: "dev" }))
      ?.release.version,
    "2.1.0-dev.1",
  );

  // Staged rollout eligibility
  const yesInst = findInstallationByEligibility(r2.release.id, 50, true);
  const noInst = findInstallationByEligibility(r2.release.id, 50, false);
  assert.equal(
    (
      await artifacts.latest(productId, "linux-x64", {
        installationId: yesInst,
      })
    )?.release.version,
    "2.0.0",
  );
  assert.equal(
    (
      await artifacts.latest(productId, "linux-x64", {
        installationId: noInst,
      })
    )?.release.version,
    "1.0.0",
  );
});

test("framework-api resolves Electron channel feeds, query overrides, rollout eligibility, and currentVersion tracking", async (t) => {
  const root = await makeTempDir("rc-fw-");
  const config = loadConfig({
    DEPLOYMENT_MODE: "hosted",
    APP_SECRET: "ef".repeat(32),
    OPERATOR_TOKEN: "framework-operator-fixture-1234567890",
    DATA_DIR: root,
    LOCAL_BILLING: "true",
  });
  const database = await isolatedDatabase(config.databaseUrl);
  const db = database.db;
  await migrate(db);
  const store = new InMemoryArtifactStore();
  const app = await buildApp(config, db, { send: async () => {} }, { store });
  t.after(async () => {
    await app.close();
    await database.close();
    await rm(root, { recursive: true, force: true });
  });

  const tenant = (await db<Tenant>("tenants").where({ id: "primary" }).first())!;
  const licensing = new Licenses(db, config.secret, [], tenant);
  const artifacts = new Artifacts(db, store, tenant);

  const electronProdId = randomUUID();
  const genericProdId = randomUUID();
  await db("products").insert([
    {
      tenant_id: "primary",
      id: electronProdId,
      slug: "elec-app",
      name: "Electron App",
      framework: "electron",
      framework_config: "{}",
    },
    {
      tenant_id: "primary",
      id: genericProdId,
      slug: "gen-app",
      name: "Generic App",
      framework: "generic",
      framework_config: JSON.stringify({ activationKind: "device" }),
    },
  ]);

  const activateProduct = async (productId: string, slug: string, instId: string) => {
    const issued = await licensing.issueComplimentary(
      {
        email: `${instId}@example.test`,
        productId,
        siteAllowance: 2,
        expiresAt: Date.now() + 86400000,
        requestId: randomUUID(),
        confirm: true,
      },
      { type: "seller", id: "seller-1" },
    );
    const emailRow = await db("emails").where({ license_id: issued.id }).first();
    const message = unseal<{ text: string }>(emailRow.payload, config.secret);
    const key = /DE-[A-Za-z0-9_-]+/.exec(message.text)![0];
    return licensing.activate(key, instId, undefined, slug);
  };

  // Create valid artifacts for electron (zip, AppImage, PE exe) and generic
  const dmgZip = join(root, "app.zip");
  await writeFile(dmgZip, zipBytes([{ name: "App.app/Contents/Info.plist", data: "ok" }]));
  const appImageBuf = Buffer.alloc(64);
  Buffer.from([127, 69, 76, 70]).copy(appImageBuf, 0);
  Buffer.from([65, 73, 2]).copy(appImageBuf, 8);
  const appImageFile = join(root, "app.AppImage");
  await writeFile(appImageFile, appImageBuf);
  const peBuf = Buffer.alloc(128);
  peBuf.write("MZ", 0);
  peBuf.writeUInt32LE(64, 60);
  peBuf.write("PE\0\0", 64);
  const peFile = join(root, "app.exe");
  await writeFile(peFile, peBuf);
  const binFile = join(root, "app.bin");
  await writeFile(binFile, Buffer.from("generic-bin"));

  // Publish Electron releases across mainline, beta, dev, nightly, lts
  await artifacts.publish({
    product: "elec-app",
    version: "1.0.0",
    target: "darwin-arm64",
    filename: "app-1.0.0-mac.zip",
    changelog: "mainline",
    file: dmgZip,
    channel: "mainline",
  });
  await artifacts.publish({
    product: "elec-app",
    version: "2.0.0-beta.1",
    target: "darwin-arm64",
    filename: "app-2.0.0-beta.1-mac.zip",
    changelog: "beta",
    file: dmgZip,
    channel: "beta",
  });
  await artifacts.publish({
    product: "elec-app",
    version: "2.0.0-dev.1",
    target: "linux-x64",
    filename: "app-2.0.0-dev.1-linux.AppImage",
    changelog: "dev",
    file: appImageFile,
    channel: "dev",
  });
  await artifacts.publish({
    product: "elec-app",
    version: "2.0.0-nightly.1",
    target: "linux-arm64",
    filename: "app-2.0.0-nightly.1-arm64.AppImage",
    changelog: "nightly",
    file: appImageFile,
    channel: "nightly",
  });
  await artifacts.publish({
    product: "elec-app",
    version: "1.0.1",
    target: "windows-x64",
    filename: "app-1.0.1-win.exe",
    changelog: "lts",
    file: peFile,
    channel: "lts",
  });

  // Publish Generic releases: v1.0.0 (100%) and v2.0.0 (50% rollout)
  await artifacts.publish({
    product: "gen-app",
    version: "1.0.0",
    target: "linux-x64",
    filename: "gen-1.bin",
    changelog: "v1",
    file: binFile,
    channel: "mainline",
  });
  const genV2 = await artifacts.publish({
    product: "gen-app",
    version: "2.0.0",
    target: "linux-x64",
    filename: "gen-2.bin",
    changelog: "v2",
    file: binFile,
    channel: "mainline",
    rolloutPercent: 50,
  });

  const elecAct = await activateProduct(electronProdId, "elec-app", "elec-device-1");
  const elecHeaders = { authorization: `Bearer ${elecAct.token}` };
  const prefix = "/api/v1/tenants/primary";

  // Valid Electron channel-prefixed feeds
  const mainMac = await app.inject({
    method: "GET",
    url: `${prefix}/updates/electron/elec-app/darwin-arm64/latest-mac.yml`,
    headers: elecHeaders,
  });
  assert.equal(mainMac.statusCode, 200, mainMac.body);
  assert.match(mainMac.body, /version: "1\.0\.0"/);

  const betaMac = await app.inject({
    method: "GET",
    url: `${prefix}/updates/electron/elec-app/darwin-arm64/beta-mac.yml`,
    headers: elecHeaders,
  });
  assert.equal(betaMac.statusCode, 200, betaMac.body);
  assert.match(betaMac.body, /version: "2\.0\.0-beta\.1"/);

  const devLinux = await app.inject({
    method: "GET",
    url: `${prefix}/updates/electron/elec-app/linux-x64/dev-linux.yml`,
    headers: elecHeaders,
  });
  assert.equal(devLinux.statusCode, 200, devLinux.body);
  assert.match(devLinux.body, /version: "2\.0\.0-dev\.1"/);

  const nightlyArm = await app.inject({
    method: "GET",
    url: `${prefix}/updates/electron/elec-app/linux-arm64/nightly-linux-arm64.yml`,
    headers: elecHeaders,
  });
  assert.equal(nightlyArm.statusCode, 200, nightlyArm.body);
  assert.match(nightlyArm.body, /version: "2\.0\.0-nightly\.1"/);

  const ltsWin = await app.inject({
    method: "GET",
    url: `${prefix}/updates/electron/elec-app/windows-x64/lts.yml`,
    headers: elecHeaders,
  });
  assert.equal(ltsWin.statusCode, 200, ltsWin.body);
  assert.match(ltsWin.body, /version: "1\.0\.1"/);

  // Query param ?channel= overrides filename
  const queryOverride = await app.inject({
    method: "GET",
    url: `${prefix}/updates/electron/elec-app/darwin-arm64/beta-mac.yml?channel=mainline`,
    headers: elecHeaders,
  });
  assert.equal(queryOverride.statusCode, 200, queryOverride.body);
  assert.match(queryOverride.body, /version: "1\.0\.0"/);

  // Installation channel used when latest-mac.yml has no query override
  await db("installations")
    .where({ installation_id: "elec-device-1" })
    .update({ channel: "beta" });
  const instChannelFeed = await app.inject({
    method: "GET",
    url: `${prefix}/updates/electron/elec-app/darwin-arm64/latest-mac.yml`,
    headers: elecHeaders,
  });
  assert.equal(instChannelFeed.statusCode, 200, instChannelFeed.body);
  assert.match(instChannelFeed.body, /version: "2\.0\.0-beta\.1"/);

  // Invalid Electron filenames & target mismatches
  for (const url of [
    `${prefix}/updates/electron/elec-app/darwin-arm64/mainline.yml`,
    `${prefix}/updates/electron/elec-app/windows-x64/beta-mac.yml`,
    `${prefix}/updates/electron/elec-app/linux-arm64/dev-linux.yml`,
    `${prefix}/updates/electron/elec-app/linux-x64/nightly-linux-arm64.yml`,
  ]) {
    const bad = await app.inject({ method: "GET", url, headers: elecHeaders });
    assert.equal(bad.statusCode, 400, url);
    assert.equal(bad.json().error.code, "invalid_feed");
  }

  // Generic feed: rollout eligibility + currentVersion tracking
  const yesInst = findInstallationByEligibility(genV2.release.id, 50, true);
  const noInst = findInstallationByEligibility(genV2.release.id, 50, false);
  const yesAct = await activateProduct(genericProdId, "gen-app", yesInst);
  const noAct = await activateProduct(genericProdId, "gen-app", noInst);

  const yesFeed = await app.inject({
    method: "GET",
    url: `${prefix}/updates/generic/gen-app/linux-x64?currentVersion=0.9.0`,
    headers: { authorization: `Bearer ${yesAct.token}` },
  });
  assert.equal(yesFeed.statusCode, 200, yesFeed.body);
  assert.equal(yesFeed.json().version, "2.0.0");
  const assetUrl = new URL(yesFeed.json().assets[0].url).pathname;
  const download = (token: string, method: "GET" | "HEAD" = "GET") =>
    app.inject({
      method,
      url: assetUrl,
      headers: { authorization: `Bearer ${token}`, range: "bytes=0-1" },
    });
  assert.equal((await download(yesAct.token)).statusCode, 206);
  assert.equal((await download(noAct.token)).statusCode, 404);
  assert.equal((await download(noAct.token, "HEAD")).statusCode, 404);

  // current_version updated in DB
  assert.equal(
    (await db("installations").where({ installation_id: yesInst }).first())
      .current_version,
    "0.9.0",
  );
  // Repeat check with same currentVersion hits unchanged branch
  const repeatFeed = await app.inject({
    method: "GET",
    url: `${prefix}/updates/generic/gen-app/linux-x64?currentVersion=0.9.0`,
    headers: { authorization: `Bearer ${yesAct.token}` },
  });
  assert.equal(repeatFeed.statusCode, 200);

  // Ineligible installation falls back to 1.0.0; when currentVersion=1.0.0 returns 204
  const noFeed = await app.inject({
    method: "GET",
    url: `${prefix}/updates/generic/gen-app/linux-x64?currentVersion=1.0.0`,
    headers: { authorization: `Bearer ${noAct.token}` },
  });
  assert.equal(noFeed.statusCode, 204);
  await new ReleaseChannelService(db, "primary").updateRollout(genV2.release.id, {
    rolloutPaused: true,
  });
  assert.equal((await download(yesAct.token)).statusCode, 404);
  assert.equal(
    (await db("installations").where({ installation_id: noInst }).first())
      .current_version,
    "1.0.0",
  );
});

test("OIDC schema and publishing enforce allowedChannels on create, list, exchange, session, and authorize", async (t) => {
  // Schema validation
  assert.deepEqual(
    publisherInputSchema.parse({
      ...publisherInput,
      allowedChannels: ["beta", "nightly"],
    }).allowedChannels,
    ["beta", "nightly"],
  );
  assert.throws(() =>
    publisherInputSchema.parse({ ...publisherInput, allowedChannels: [] }),
  );
  assert.throws(() =>
    publisherInputSchema.parse({
      ...publisherInput,
      allowedChannels: ["mainline", "beta", "dev", "nightly", "lts", "mainline"],
    }),
  );
  assert.throws(() =>
    publisherInputSchema.parse({
      ...publisherInput,
      allowedChannels: ["invalid"],
    }),
  );

  // Helpers
  assert.deepEqual(parseAllowedChannels(null), ["mainline"]);
  assert.deepEqual(parseAllowedChannels(undefined), ["mainline"]);
  assert.deepEqual(parseAllowedChannels('["beta","dev"]'), ["beta", "dev"]);
  assert.equal(oidcChannelAllowed(null, "mainline"), true);
  assert.equal(oidcChannelAllowed(null, "beta"), false);
  assert.equal(oidcChannelAllowed('["beta","dev"]', "beta"), true);
  assert.equal(oidcChannelAllowed('["beta","dev"]', "mainline"), false);

  // Full OidcPublishing flow
  const f = await oidcFixture();
  t.after(() => f.close());

  const tenant = (await f
    .db<Tenant>("tenants")
    .where({ id: "primary" })
    .first())!;
  const service = new OidcPublishing(f.db, f.config, async () =>
    Response.json({ keys: [] }),
  );

  const createdScoped = await service.create(
    tenant,
    f.userId,
    { ...publisherInput, name: "Beta CI", allowedChannels: ["beta", "nightly"] },
    async () => {},
  );
  assert.deepEqual(createdScoped.allowedChannels, ["beta", "nightly"]);

  const createdDefault = await service.create(
    tenant,
    f.userId,
    { ...publisherInput, name: "Default CI" },
    async () => {},
  );
  assert.deepEqual(createdDefault.allowedChannels, ["mainline"]);

  const listed = await service.list(tenant);
  const byName = new Map(listed.publishers.map((p) => [p.name, p.allowedChannels]));
  assert.deepEqual(byName.get("Beta CI"), ["beta", "nightly"]);
  assert.deepEqual(byName.get("Default CI"), ["mainline"]);

  // Exchange via HTTP endpoint returns allowedChannels
  const exchangeScoped = await f.exchange(createdScoped.id, await f.token());
  assert.equal(exchangeScoped.statusCode, 200, exchangeScoped.body);
  assert.deepEqual(exchangeScoped.json().allowedChannels, ["beta", "nightly"]);
  const scopedToken = exchangeScoped.json().accessToken as string;

  const exchangeDefault = await f.exchange(createdDefault.id, await f.token());
  assert.equal(exchangeDefault.statusCode, 200, exchangeDefault.body);
  assert.deepEqual(exchangeDefault.json().allowedChannels, ["mainline"]);

  // session() lookup
  assert.equal(await service.session(f.db, "bad-token", "primary"), undefined);
  assert.equal(
    await service.session(f.db, `DE-CI-${"A".repeat(43)}`, "primary"),
    undefined,
  );
  const activeSession = await service.session(f.db, scopedToken, "primary");
  assert.deepEqual(activeSession, {
    publisherId: createdScoped.id,
    productId: createdScoped.product_id,
    allowedChannels: ["beta", "nightly"],
  });

  // authorize() with and without channel enforcement
  assert.equal(
    await service.authorize(f.db, scopedToken, "primary", "plugin"),
    createdScoped.id,
  );
  assert.equal(
    await service.authorize(f.db, scopedToken, "primary", "plugin", "beta"),
    createdScoped.id,
  );
  await assert.rejects(
    service.authorize(f.db, scopedToken, "primary", "plugin", "mainline"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "oidc_channel_denied",
  );
});
