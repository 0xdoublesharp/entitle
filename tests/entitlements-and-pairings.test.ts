import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import test from "node:test";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { ZodError } from "zod";
import {
  ActivationPairings,
  getIntegrationDiagnostics,
  recordIntegrationSignal,
} from "../src/activation-pairings.ts";
import {
  activationPairingBuyerRoutes,
  activationPairingPublicRoutes,
  activationPairingSellerRoutes,
} from "../src/activation-pairings-api.ts";
import { Auth } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { csrf, hash, random } from "../src/crypto.ts";
import { createTenant, migrate, type License, type Tenant } from "../src/db.ts";
import {
  buildSignedEntitlement,
  ensureTenantSigningKey,
  featureMapSchema,
  featureValueSchema,
  mergeFeatures,
  parseFeatureMap,
  resolveLicenseFeatures,
  signEntitlementProof,
  verifyEntitlementProof,
  type EntitlementProofPayload,
} from "../src/entitlements.ts";
import { AppError } from "../src/errors.ts";
import { Licenses } from "../src/licensing.ts";
import type { TenantContextFor, TenantServices } from "../src/tenant-api.ts";
import { isolatedDatabase } from "./helpers/database.ts";

const SECRET = "ab".repeat(32);

function pkcePair(seed = "verifier-0123456789abcdefghijklmnopqrstuvwxyz-ABCDEFGHIJ") {
  const verifier = seed;
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function createFixture() {
  const database = await isolatedDatabase("sqlite::memory:");
  const db = database.db;
  await migrate(db);

  const config = loadConfig({
    APP_SECRET: SECRET,
    OPERATOR_TOKEN: "x".repeat(32),
    APP_ORIGIN: "http://entitle.test",
    DEVELOPMENT_HOST_SUFFIXES: "local,staging.example",
  });

  const tenant: Tenant = await createTenant(db, {
    id: randomUUID(),
    slug: "acme",
    name: "Acme Software",
    stripe_account_id: "acct_acme",
  });

  let currentNow = 1_750_000_000_000;
  const now = () => currentNow;
  const advance = (ms: number) => {
    currentNow += ms;
  };

  const wpProductId = randomUUID();
  const desktopProductId = randomUUID();
  await db("products").insert([
    {
      tenant_id: tenant.id,
      id: wpProductId,
      slug: "wp-pro",
      name: "WP Pro Plugin",
      framework: "wordpress",
      framework_config: "{}",
    },
    {
      tenant_id: tenant.id,
      id: desktopProductId,
      slug: "desk-app",
      name: "Desktop App",
      framework: "electron",
      framework_config: "{}",
    },
  ]);

  const wpPlanId = randomUUID();
  const desktopPlanId = randomUUID();
  await db("plans").insert([
    {
      tenant_id: tenant.id,
      id: wpPlanId,
      product_id: wpProductId,
      name: "Agency",
      site_allowance: 2,
      stripe_price_id: "price_wp_agency",
      features: JSON.stringify({
        ai_assist: true,
        max_projects: 10,
        tier: "agency",
      }),
    },
    {
      tenant_id: tenant.id,
      id: desktopPlanId,
      product_id: desktopProductId,
      name: "Pro Desktop",
      site_allowance: 1,
      stripe_price_id: "price_desk_pro",
      features: null,
    },
  ]);

  const customerId = randomUUID();
  const otherCustomerId = randomUUID();
  await db("customers").insert([
    {
      tenant_id: tenant.id,
      id: customerId,
      email: "buyer@example.test",
      stripe_id: "cus_buyer",
    },
    {
      tenant_id: tenant.id,
      id: otherCustomerId,
      email: "other@example.test",
      stripe_id: null,
    },
  ]);

  const wpLicenseId = randomUUID();
  const desktopLicenseId = randomUUID();
  const expiredLicenseId = randomUUID();
  const wpKey = `DE-${random()}`;
  const desktopKey = `DE-${random()}`;
  const expiredKey = `DE-${random()}`;

  const wpLicense: License = {
    tenant_id: tenant.id,
    id: wpLicenseId,
    customer_id: customerId,
    product_id: wpProductId,
    plan_id: wpPlanId,
    site_allowance: 2,
    paid_through: currentNow + 30 * 86_400_000,
    billing_status: "active",
    subscription_id: "sub_wp",
    key_hash: hash(wpKey),
    revoked: 0,
    refund_revoked: 0,
    suspended: 0,
    lock_version: 0,
    feature_overrides: JSON.stringify({ max_projects: 25, custom_sso: true }),
  };

  const desktopLicense: License = {
    tenant_id: tenant.id,
    id: desktopLicenseId,
    customer_id: customerId,
    product_id: desktopProductId,
    plan_id: desktopPlanId,
    site_allowance: 1,
    paid_through: currentNow + 30 * 86_400_000,
    billing_status: "active",
    subscription_id: "sub_desk",
    key_hash: hash(desktopKey),
    revoked: 0,
    refund_revoked: 0,
    suspended: 0,
    lock_version: 0,
    feature_overrides: null,
  };

  const expiredLicense: License = {
    tenant_id: tenant.id,
    id: expiredLicenseId,
    customer_id: customerId,
    product_id: wpProductId,
    plan_id: null,
    site_allowance: 1,
    paid_through: currentNow - 1000,
    billing_status: "canceled",
    subscription_id: null,
    key_hash: hash(expiredKey),
    revoked: 0,
    refund_revoked: 0,
    suspended: 0,
    lock_version: 0,
    feature_overrides: null,
  };

  await db("licenses").insert([wpLicense, desktopLicense, expiredLicense]);

  const licensing = new Licenses(
    db,
    config.secret,
    config.exemptSuffixes,
    tenant,
    now,
  );
  const auth = new Auth(db, config, tenant);

  return {
    db,
    close: database.close,
    config,
    tenant,
    now,
    advance,
    wpProductId,
    desktopProductId,
    wpPlanId,
    desktopPlanId,
    customerId,
    otherCustomerId,
    wpLicenseId,
    desktopLicenseId,
    expiredLicenseId,
    wpLicense,
    desktopLicense,
    expiredLicense,
    wpKey,
    desktopKey,
    licensing,
    auth,
  };
}

test("entitlements: feature schemas, parsing, merging, Ed25519 keygen, signing and verification", async (t) => {
  const f = await createFixture();
  t.after(() => f.close());

  // Schemas
  assert.equal(featureValueSchema.parse(true), true);
  assert.equal(featureValueSchema.parse(42), 42);
  assert.equal(featureValueSchema.parse("enterprise"), "enterprise");
  assert.throws(() => featureValueSchema.parse(Number.POSITIVE_INFINITY));
  assert.throws(() => featureValueSchema.parse("x".repeat(121)));

  assert.deepEqual(
    featureMapSchema.parse({
      "ai.assist_v2": true,
      "seats-max": 5,
      tier: "pro",
    }),
    { "ai.assist_v2": true, "seats-max": 5, tier: "pro" },
  );
  assert.throws(() => featureMapSchema.parse({ INVALID: true }));
  assert.throws(() => featureMapSchema.parse({ "-leading": true }));

  // parseFeatureMap branches
  assert.deepEqual(parseFeatureMap(null), {});
  assert.deepEqual(parseFeatureMap(undefined), {});
  assert.deepEqual(parseFeatureMap(""), {});
  assert.deepEqual(parseFeatureMap("{broken"), {});
  assert.deepEqual(parseFeatureMap('["not","a","map"]'), {});
  assert.deepEqual(parseFeatureMap('{"BAD_KEY":true}'), {});
  assert.deepEqual(parseFeatureMap('{"sync":true,"limit":10}'), {
    sync: true,
    limit: 10,
  });

  // mergeFeatures
  assert.deepEqual(
    mergeFeatures({ a: true, b: 1 }, { b: 2, c: "yes" }),
    { a: true, b: 2, c: "yes" },
  );

  // resolveLicenseFeatures (plan + override, null plan, null plan features)
  assert.deepEqual(
    await resolveLicenseFeatures(f.db, f.tenant.id, f.wpLicense),
    { ai_assist: true, max_projects: 25, tier: "agency", custom_sso: true },
  );
  assert.deepEqual(
    await resolveLicenseFeatures(f.db, f.tenant.id, f.desktopLicense),
    {},
  );
  assert.deepEqual(
    await resolveLicenseFeatures(f.db, f.tenant.id, f.expiredLicense),
    {},
  );

  // ensureTenantSigningKey lazily creates and then reuses
  const firstKeys = await ensureTenantSigningKey(
    f.db,
    f.tenant.id,
    f.config.secret,
  );
  assert.match(firstKeys.publicKeyPem, /BEGIN PUBLIC KEY/);
  assert.match(firstKeys.privateKeyPem, /BEGIN PRIVATE KEY/);
  const secondKeys = await ensureTenantSigningKey(
    f.db,
    f.tenant.id,
    f.config.secret,
  );
  assert.equal(secondKeys.publicKeyPem, firstKeys.publicKeyPem);
  assert.equal(secondKeys.privateKeyPem, firstKeys.privateKeyPem);

  // buildSignedEntitlement (explicit now + installationId, default now without installationId)
  const signed = await buildSignedEntitlement(
    f.db,
    f.tenant,
    f.config.secret,
    f.wpLicense,
    "wp-pro",
    "inst-12345678",
    f.now(),
  );
  assert.equal(signed.publicKey, firstKeys.publicKeyPem);
  assert.equal(signed.payload.v, 1);
  assert.equal(signed.payload.entitled, true);
  assert.equal(signed.payload.installationId, "inst-12345678");
  assert.equal(signed.payload.refreshAfter, f.now() + 86_400_000);
  assert.deepEqual(signed.payload.features, {
    ai_assist: true,
    max_projects: 25,
    tier: "agency",
    custom_sso: true,
  });

  const verified = verifyEntitlementProof(signed.proof, signed.publicKey);
  assert.deepEqual(verified, signed.payload);

  // Default now & omitted installationId
  const signedDefaultNow = await buildSignedEntitlement(
    f.db,
    f.tenant,
    f.config.secret,
    f.desktopLicense,
    "desk-app",
  );
  assert.equal("installationId" in signedDefaultNow.payload, false);
  assert.deepEqual(
    verifyEntitlementProof(signedDefaultNow.proof, signedDefaultNow.publicKey),
    signedDefaultNow.payload,
  );

  // Non-entitled branches in buildSignedEntitlement
  const expiredProof = await buildSignedEntitlement(
    f.db,
    f.tenant,
    f.config.secret,
    f.expiredLicense,
    "wp-pro",
    undefined,
    f.now(),
  );
  assert.equal(expiredProof.payload.entitled, false);

  const revokedProof = await buildSignedEntitlement(
    f.db,
    f.tenant,
    f.config.secret,
    { ...f.wpLicense, revoked: 1 },
    "wp-pro",
    undefined,
    f.now(),
  );
  assert.equal(revokedProof.payload.entitled, false);

  const refundRevokedProof = await buildSignedEntitlement(
    f.db,
    f.tenant,
    f.config.secret,
    { ...f.wpLicense, refund_revoked: 1 },
    "wp-pro",
    undefined,
    f.now(),
  );
  assert.equal(refundRevokedProof.payload.entitled, false);

  const suspendedProof = await buildSignedEntitlement(
    f.db,
    f.tenant,
    f.config.secret,
    { ...f.wpLicense, suspended: 1 },
    "wp-pro",
    undefined,
    f.now(),
  );
  assert.equal(suspendedProof.payload.entitled, false);

  const otherTenantProof = await buildSignedEntitlement(
    f.db,
    f.tenant,
    f.config.secret,
    { ...f.wpLicense, tenant_id: "other-tenant" },
    "wp-pro",
    undefined,
    f.now(),
  );
  assert.equal(otherTenantProof.payload.entitled, false);

  // Malformed tokens
  for (const malformed of ["", "no-dot", "a.b.c", ".sig", "body."]) {
    assert.throws(
      () => verifyEntitlementProof(malformed, signed.publicKey),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 400 &&
        err.code === "invalid_entitlement_proof",
    );
  }

  // Tampered payload
  const [body, sig] = signed.proof.split(".");
  const tamperedPayload: EntitlementProofPayload = {
    ...signed.payload,
    siteAllowance: 999,
  };
  const tamperedBody = Buffer.from(JSON.stringify(tamperedPayload)).toString(
    "base64url",
  );
  assert.throws(
    () => verifyEntitlementProof(`${tamperedBody}.${sig}`, signed.publicKey),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_entitlement_proof",
  );

  // Wrong Ed25519 key
  const otherKey = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  assert.throws(
    () => verifyEntitlementProof(signed.proof, otherKey.publicKey),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_entitlement_proof",
  );

  // Invalid PEM triggers crypto verify exception branch
  assert.throws(
    () => verifyEntitlementProof(`${body}.${sig}`, "not-a-valid-pem"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_entitlement_proof",
  );

  // Valid signature over schema-invalid JSON payload
  const badPayloadBody = Buffer.from(JSON.stringify({ v: 2 })).toString(
    "base64url",
  );
  const badPayloadSig = sign(
    null,
    Buffer.from(badPayloadBody, "utf8"),
    firstKeys.privateKeyPem,
  ).toString("base64url");
  assert.throws(
    () =>
      verifyEntitlementProof(
        `${badPayloadBody}.${badPayloadSig}`,
        firstKeys.publicKeyPem,
      ),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_entitlement_proof",
  );

  // Direct signEntitlementProof smoke test
  const manualToken = signEntitlementProof(
    signed.payload,
    firstKeys.privateKeyPem,
  );
  assert.deepEqual(
    verifyEntitlementProof(manualToken, firstKeys.publicKeyPem),
    signed.payload,
  );
});

test("pairing expiry while awaiting the license lock cannot consume a seat", async (t) => {
  const f = await createFixture();
  t.after(() => f.close());
  const pairings = new ActivationPairings(f.db, f.licensing, f.tenant, f.now);
  const pairing = await pairings.start({
    product: "desk-app", installationId: "queued-device", kind: "device",
  });
  await pairings.approve(pairing.userCode, f.customerId, f.desktopLicenseId);
  f.advance(599_999);
  const delayLock = ({ sql }: { sql: string }) => {
    if (/update .*licenses.*lock_version/i.test(sql)) f.advance(1);
  };
  f.db.on("query", delayLock);
  try {
    await assert.rejects(pairings.exchange({ deviceCode: pairing.deviceCode }), {
      status: 410, code: "pairing_expired",
    });
  } finally {
    f.db.off("query", delayLock);
  }
  assert.equal((await f.db("installations")).length, 0);
});

test("activation pairings: browser PKCE, device pairing, denial, expiry, seat limits and race safety", async (t) => {
  const f = await createFixture();
  t.after(() => f.close());

  const pairings = new ActivationPairings(f.db, f.licensing, f.tenant, f.now);

  // Default now constructor works
  const defaultNowPairings = new ActivationPairings(
    f.db,
    f.licensing,
    f.tenant,
  );
  assert.equal(typeof defaultNowPairings.now(), "number");

  // Validation failures on start
  await assert.rejects(
    () =>
      pairings.start({
        product: "missing-slug",
        installationId: "inst-11111111",
        siteUrl: "https://shop.example.test",
        kind: "device",
      }),
    (err: unknown) => err instanceof AppError && err.status === 404,
  );

  await assert.rejects(
    () =>
      pairings.start({
        product: "wp-pro",
        installationId: "inst-11111111",
        kind: "device",
      }),
    (err: unknown) =>
      err instanceof AppError && err.status === 400 && err.code === "invalid_site",
  );

  await assert.rejects(
    () =>
      pairings.start({
        product: "desk-app",
        installationId: "inst-11111111",
        siteUrl: "https://should-not-pass.example",
        kind: "device",
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_activation_input",
  );

  await assert.rejects(
    () =>
      pairings.start({
        product: "wp-pro",
        installationId: "inst-11111111",
        siteUrl: "https://site1.example.test/",
        kind: "browser",
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_code_challenge",
  );

  await assert.rejects(
    () =>
      pairings.start({
        product: "desk-app",
        installationId: "inst-11111111",
        kind: "device",
        codeChallenge: "too-short",
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_code_challenge",
  );

  // 1. Browser PKCE flow for site product
  const pkce = pkcePair();
  const browserStart = await pairings.start({
    product: "wp-pro",
    installationId: "wp-site-0001",
    siteUrl: "https://Shop.Example.Test/blog/",
    installationLabel: "Production Blog",
    kind: "browser",
    codeChallenge: pkce.challenge,
  });
  assert.match(browserStart.userCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.equal(browserStart.kind, "browser");
  assert.equal(browserStart.expiresAt, f.now() + 600_000);

  // describeForBuyer with unformatted lowercase code
  const desc = await pairings.describeForBuyer(
    browserStart.userCode.replace("-", " ").toLowerCase(),
  );
  assert.equal(desc.productSlug, "wp-pro");
  assert.equal(desc.productName, "WP Pro Plugin");
  assert.equal(desc.siteUrl, "shop.example.test/blog");
  assert.equal(desc.installationLabel, "Production Blog");

  // Pending exchange before approval
  const pending = await pairings.exchange({
    deviceCode: browserStart.deviceCode,
  });
  assert.deepEqual(pending, {
    status: "pending",
    expiresAt: browserStart.expiresAt,
  });

  // Approve validation failures
  await assert.rejects(
    () => pairings.approve("SHORT", f.customerId, f.wpLicenseId),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_user_code",
  );
  await assert.rejects(
    () => pairings.approve("AAAA-BBBB", f.customerId, f.wpLicenseId),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 404 &&
      err.code === "pairing_not_found",
  );
  await assert.rejects(
    () =>
      pairings.approve(browserStart.userCode, f.otherCustomerId, f.wpLicenseId),
    (err: unknown) =>
      err instanceof AppError && err.status === 404 && err.code === "not_found",
  );
  await assert.rejects(
    () =>
      pairings.approve(browserStart.userCode, f.customerId, f.desktopLicenseId),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "wrong_product",
  );
  await assert.rejects(
    () =>
      pairings.approve(browserStart.userCode, f.customerId, f.expiredLicenseId),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "not_entitled",
  );

  // Approve succeeds
  const approved = await pairings.approve(
    browserStart.userCode,
    f.customerId,
    f.wpLicenseId,
  );
  assert.deepEqual(approved, {
    ok: true,
    pairingId: browserStart.pairingId,
    licenseId: f.wpLicenseId,
  });

  // Re-describing / re-approving non-pending pairing fails
  await assert.rejects(
    () => pairings.describeForBuyer(browserStart.userCode),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "pairing_not_pending",
  );
  await assert.rejects(
    () => pairings.approve(browserStart.userCode, f.customerId, f.wpLicenseId),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "pairing_not_pending",
  );

  // PKCE missing or wrong verifier rejected with 403
  await assert.rejects(
    () => pairings.exchange({ deviceCode: browserStart.deviceCode }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "invalid_code_verifier",
  );
  await assert.rejects(
    () =>
      pairings.exchange({
        deviceCode: browserStart.deviceCode,
        codeVerifier: "wrong-verifier-0123456789abcdefghijklmnopqrstuvwxyz",
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "invalid_code_verifier",
  );

  // Unknown deviceCode rejected
  await assert.rejects(
    () => pairings.exchange({ deviceCode: "unknown-device-code-000000" }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 404 &&
      err.code === "pairing_not_found",
  );

  // Concurrent exchange: exactly one succeeds, the second gets 409 pairing_consumed
  const [firstResult, secondResult] = await Promise.allSettled([
    pairings.exchange({
      deviceCode: browserStart.deviceCode,
      codeVerifier: pkce.verifier,
    }),
    pairings.exchange({
      deviceCode: browserStart.deviceCode,
      codeVerifier: pkce.verifier,
    }),
  ]);
  const fulfilled = [firstResult, secondResult].filter(
    (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof pairings.exchange>>> =>
      r.status === "fulfilled",
  );
  const rejected = [firstResult, secondResult].filter(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.ok(
    rejected[0]!.reason instanceof AppError &&
      rejected[0]!.reason.status === 409 &&
      rejected[0]!.reason.code === "pairing_consumed",
  );
  const exchanged = fulfilled[0]!.value;
  assert.equal(exchanged.status, "approved");
  if (exchanged.status !== "approved") throw Error("Expected approved");
  assert.equal(exchanged.licenseId, f.wpLicenseId);
  assert.equal(exchanged.installationId, "wp-site-0001");
  assert.equal(exchanged.siteAllowance, 2);

  // Token resolves via Licensing
  const status = await f.licensing.status(exchanged.token);
  assert.equal(status.licenseId, f.wpLicenseId);
  assert.equal(status.entitled, true);

  // Subsequent exchange after consumption -> 409 pairing_consumed
  await assert.rejects(
    () =>
      pairings.exchange({
        deviceCode: browserStart.deviceCode,
        codeVerifier: pkce.verifier,
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "pairing_consumed",
  );

  // 2. Re-pairing already-active installation: same site returns same token; different site throws 409 site_changed
  const sameSiteStart = await pairings.start({
    product: "wp-pro",
    installationId: "wp-site-0001",
    siteUrl: "https://shop.example.test/blog",
    kind: "device",
  });
  await pairings.approve(sameSiteStart.userCode, f.customerId, f.wpLicenseId);
  const sameSiteExchanged = await pairings.exchange({
    deviceCode: sameSiteStart.deviceCode,
  });
  assert.equal(sameSiteExchanged.status, "approved");
  if (sameSiteExchanged.status === "approved") {
    assert.equal(sameSiteExchanged.token, exchanged.token);
  }

  const movedSiteStart = await pairings.start({
    product: "wp-pro",
    installationId: "wp-site-0001",
    siteUrl: "https://moved.example.test",
    kind: "device",
  });
  await pairings.approve(movedSiteStart.userCode, f.customerId, f.wpLicenseId);
  await assert.rejects(
    () => pairings.exchange({ deviceCode: movedSiteStart.deviceCode }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "site_changed",
  );

  // 3. Seat limit, exempt suffixes, stale exempt flag refresh, and reactivation
  const secondSite = await pairings.start({
    product: "wp-pro",
    installationId: "wp-site-0002",
    siteUrl: "https://two.example.test",
    kind: "device",
  });
  await pairings.approve(secondSite.userCode, f.customerId, f.wpLicenseId);
  const secondExchanged = await pairings.exchange({
    deviceCode: secondSite.deviceCode,
  });
  assert.equal(secondExchanged.status, "approved");

  // 3rd non-exempt site hits site_limit (allowance = 2)
  const thirdSite = await pairings.start({
    product: "wp-pro",
    installationId: "wp-site-0003",
    siteUrl: "https://three.example.test",
    kind: "device",
  });
  await pairings.approve(thirdSite.userCode, f.customerId, f.wpLicenseId);
  await assert.rejects(
    () => pairings.exchange({ deviceCode: thirdSite.deviceCode }),
    (err: unknown) =>
      err instanceof AppError && err.status === 409 && err.code === "site_limit",
  );

  // Exempt site (*.local) is allowed even when seats are full
  const stagingSite = await pairings.start({
    product: "wp-pro",
    installationId: "wp-site-local",
    siteUrl: "https://dev.local",
    kind: "device",
  });
  await pairings.approve(stagingSite.userCode, f.customerId, f.wpLicenseId);
  const stagingExchanged = await pairings.exchange({
    deviceCode: stagingSite.deviceCode,
  });
  assert.equal(stagingExchanged.status, "approved");

  // Flip stored exempt flag to stale value (0 on dev.local) to verify refresh branch on next exchange
  await f.db("installations")
    .where({ tenant_id: f.tenant.id, installation_id: "wp-site-local" })
    .update({ exempt: 0 });

  // Deactivate wp-site-0002, then reactivate it via pairing (exercises existing inactive row update + exempt refresh)
  if (secondExchanged.status === "approved") {
    await f.licensing.deactivate(secondExchanged.token);
  }
  const reactivateStart = await pairings.start({
    product: "wp-pro",
    installationId: "wp-site-0002",
    siteUrl: "https://two.example.test",
    kind: "device",
  });
  await pairings.approve(reactivateStart.userCode, f.customerId, f.wpLicenseId);
  const reactivated = await pairings.exchange({
    deviceCode: reactivateStart.deviceCode,
  });
  assert.equal(reactivated.status, "approved");
  const refreshedLocal = await f.db("installations")
    .where({ tenant_id: f.tenant.id, installation_id: "wp-site-local" })
    .first("exempt");
  assert.equal(Number(refreshedLocal.exempt), 1);

  // 4. Device product pairing (no siteUrl, optional PKCE)
  const devPkce = pkcePair("device-verifier-0123456789abcdefghijklmnopqrstuvwxyz");
  const deviceStart = await pairings.start({
    product: "desk-app",
    installationId: "macbook-pro-001",
    installationLabel: "Justin's Mac",
    kind: "device",
    codeChallenge: devPkce.challenge,
  });
  const deviceDesc = await pairings.describeForBuyer(deviceStart.userCode);
  assert.equal(deviceDesc.siteUrl, null);
  await pairings.approve(
    deviceStart.userCode,
    f.customerId,
    f.desktopLicenseId,
  );
  const deviceExchanged = await pairings.exchange({
    deviceCode: deviceStart.deviceCode,
    codeVerifier: devPkce.verifier,
  });
  assert.equal(deviceExchanged.status, "approved");
  const deviceInst = await f.db("installations")
    .where({ tenant_id: f.tenant.id, installation_id: "macbook-pro-001" })
    .first("site_url");
  assert.equal(deviceInst.site_url, "device:macbook-pro-001");

  // 5. License revoked after approval -> 403 not_entitled during exchange
  const revokeStart = await pairings.start({
    product: "desk-app",
    installationId: "macbook-pro-002",
    kind: "device",
  });
  await pairings.approve(
    revokeStart.userCode,
    f.customerId,
    f.desktopLicenseId,
  );
  await f.db("licenses")
    .where({ tenant_id: f.tenant.id, id: f.desktopLicenseId })
    .update({ revoked: 1 });
  await assert.rejects(
    () => pairings.exchange({ deviceCode: revokeStart.deviceCode }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "not_entitled",
  );

  // 6. Denial flow + deny validation errors
  const denyStart = await pairings.start({
    product: "wp-pro",
    installationId: "wp-site-deny",
    siteUrl: "https://deny.example.test",
    kind: "device",
  });
  await assert.rejects(
    () => pairings.deny(denyStart.userCode, "missing-customer"),
    (err: unknown) =>
      err instanceof AppError && err.status === 404 && err.code === "not_found",
  );
  await assert.rejects(
    () => pairings.deny("ZZZZ-9999", f.customerId),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 404 &&
      err.code === "pairing_not_found",
  );
  const denied = await pairings.deny(denyStart.userCode, f.customerId);
  assert.deepEqual(denied, { ok: true, pairingId: denyStart.pairingId });
  await assert.rejects(
    () => pairings.deny(denyStart.userCode, f.customerId),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "pairing_not_pending",
  );
  await assert.rejects(
    () => pairings.exchange({ deviceCode: denyStart.deviceCode }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "pairing_denied",
  );

  // 7. Expiration flow
  const expireStart = await pairings.start({
    product: "wp-pro",
    installationId: "wp-site-expire",
    siteUrl: "https://expire.example.test",
    kind: "device",
  });
  f.advance(600_001);
  await assert.rejects(
    () => pairings.describeForBuyer(expireStart.userCode),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 410 &&
      err.code === "pairing_expired",
  );
  await assert.rejects(
    () => pairings.approve(expireStart.userCode, f.customerId, f.wpLicenseId),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 410 &&
      err.code === "pairing_expired",
  );
  await assert.rejects(
    () => pairings.deny(expireStart.userCode, f.customerId),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 410 &&
      err.code === "pairing_expired",
  );
  // First exchange marks status='expired' and throws 410
  await assert.rejects(
    () => pairings.exchange({ deviceCode: expireStart.deviceCode }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 410 &&
      err.code === "pairing_expired",
  );
  const expiredRow = await f.db("activation_pairings")
    .where({ id: expireStart.pairingId })
    .first("status");
  assert.equal(expiredRow.status, "expired");
  // Second exchange sees status==='expired' directly
  await assert.rejects(
    () => pairings.exchange({ deviceCode: expireStart.deviceCode }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 410 &&
      err.code === "pairing_expired",
  );
});

test("integration telemetry and diagnostics track first-seen signals and observed counts", async (t) => {
  const f = await createFixture();
  t.after(() => f.close());

  // Unknown productId returns empty array
  assert.deepEqual(
    await getIntegrationDiagnostics(f.db, f.tenant.id, "nonexistent-product"),
    [],
  );

  // Add a third product with no plans, no releases, no licenses, no telemetry
  const bareProductId = randomUUID();
  await f.db("products").insert({
    tenant_id: f.tenant.id,
    id: bareProductId,
    slug: "zzz-bare",
    name: "Bare Product",
    framework: "generic",
    framework_config: "{}",
  });

  // Insert an actual release for desktopProductId (no telemetry row yet)
  await f.db("releases").insert({
    tenant_id: f.tenant.id,
    id: randomUUID(),
    product_id: f.desktopProductId,
    version: "1.0.0",
    changelog: "Initial",
    published_at: f.now(),
    withdrawn: 0,
    checksum: "a".repeat(64),
    size: 1024,
    min_wp: "",
    min_php: "",
    min_free: "",
    tested: "",
  });

  // Record all 5 signals on wpProductId; verify first_*_at stays sticky while last_event_at advances
  const t1 = 1_750_000_001_000;
  const t2 = 1_750_000_002_000;
  await recordIntegrationSignal(f.db, f.tenant.id, f.wpProductId, "release", t1);
  await recordIntegrationSignal(
    f.db,
    f.tenant.id,
    f.wpProductId,
    "release",
    t2,
  );
  await recordIntegrationSignal(
    f.db,
    f.tenant.id,
    f.wpProductId,
    "activation",
    t1 + 100,
  );
  await recordIntegrationSignal(
    f.db,
    f.tenant.id,
    f.wpProductId,
    "update_check",
    t1 + 200,
  );
  await recordIntegrationSignal(
    f.db,
    f.tenant.id,
    f.wpProductId,
    "download",
    t1 + 300,
  );
  await recordIntegrationSignal(
    f.db,
    f.tenant.id,
    f.wpProductId,
    "install_report",
  );

  const all = await getIntegrationDiagnostics(f.db, f.tenant.id);
  assert.equal(all.length, 3);

  const bySlug = new Map(all.map((p) => [p.productSlug, p]));
  const wp = bySlug.get("wp-pro")!;
  assert.equal(wp.productConfigured, true);
  assert.equal(wp.plansConfigured, true);
  assert.equal(wp.releasePublished, true);
  assert.equal(wp.activationObserved, true);
  assert.equal(wp.updateCheckObserved, true);
  assert.equal(wp.downloadObserved, true);
  assert.equal(wp.installReportObserved, true);
  assert.equal(wp.timestamps.firstReleaseAt, t1);
  assert.equal(wp.timestamps.firstActivationAt, t1 + 100);
  assert.equal(wp.timestamps.firstUpdateCheckAt, t1 + 200);
  assert.equal(wp.timestamps.firstDownloadAt, t1 + 300);
  assert.ok(wp.timestamps.firstInstallReportAt !== null);
  assert.ok(wp.timestamps.lastEventAt! >= wp.timestamps.firstInstallReportAt!);
  assert.equal(wp.counts.plans, 1);
  assert.equal(wp.counts.releases, 0);
  assert.equal(wp.counts.licenses, 2);
  assert.equal(wp.counts.installations, 0);

  const desk = bySlug.get("desk-app")!;
  assert.equal(desk.releasePublished, true);
  assert.equal(desk.activationObserved, false);
  assert.equal(desk.counts.releases, 1);
  assert.equal(desk.timestamps.firstReleaseAt, null);

  const bare = bySlug.get("zzz-bare")!;
  assert.equal(bare.plansConfigured, false);
  assert.equal(bare.releasePublished, false);
  assert.equal(bare.activationObserved, false);
  assert.deepEqual(bare.counts, {
    plans: 0,
    releases: 0,
    licenses: 0,
    installations: 0,
  });

  // Filtered by productId
  const filtered = await getIntegrationDiagnostics(
    f.db,
    f.tenant.id,
    f.wpProductId,
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]!.productId, f.wpProductId);
});

test("activation pairings and entitlements HTTP routes (public, buyer, seller)", async (t) => {
  const f = await createFixture();
  f.config.appBasePath = "/app";
  t.after(() => f.close());

  // Use real current time for cookie/session tests
  const liveLicensing = new Licenses(
    f.db,
    f.config.secret,
    f.config.exemptSuffixes,
    f.tenant,
  );
  await f.db("licenses")
    .where({ tenant_id: f.tenant.id, id: f.wpLicenseId })
    .update({ paid_through: Date.now() + 30 * 86_400_000 });

  const sessionToken = random();
  await f.db("sessions").insert({
    tenant_id: f.tenant.id,
    id: hash(sessionToken),
    customer_id: f.customerId,
    expires_at: Date.now() + 86_400_000,
  });
  const buyerCookie = `${f.auth.cookieName}=${sessionToken}`;
  const buyerCsrf = csrf(sessionToken, f.config.secret);

  const otherSessionToken = random();
  await f.db("sessions").insert({
    tenant_id: f.tenant.id,
    id: hash(otherSessionToken),
    customer_id: f.otherCustomerId,
    expires_at: Date.now() + 86_400_000,
  });
  const otherCookie = `${f.auth.cookieName}=${otherSessionToken}`;

  const audits: Array<{ action: string; details: Record<string, string> }> = [];
  const app = Fastify();
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply
        .code(err.status)
        .send({ error: err.code, message: err.message });
    }
    if (err instanceof ZodError) {
      return reply
        .code(400)
        .send({ error: "validation_error", issues: err.issues });
    }
    throw err;
  });

  const context: TenantContextFor = () =>
    ({
      db: f.db,
      config: f.config,
      tenant: f.tenant,
      licensing: liveLicensing,
      auth: f.auth,
    }) as TenantServices;

  await activationPairingPublicRoutes(app, context);
  await activationPairingBuyerRoutes(app, context);
  await activationPairingSellerRoutes(app, context, async (_req, action, details) => {
    audits.push({ action, details });
  });
  t.after(() => app.close());

  // 1. GET /signing-key
  const keyRes = await app.inject({ method: "GET", url: "/signing-key" });
  assert.equal(keyRes.statusCode, 200);
  const keyBody = keyRes.json();
  assert.equal(keyBody.tenant, "acme");
  assert.equal(keyBody.algorithm, "Ed25519");
  assert.match(keyBody.publicKey, /BEGIN PUBLIC KEY/);

  // 2. Seller PATCH /plans/:id/features & PATCH /licenses/:id/features
  const planPatch = await app.inject({
    method: "PATCH",
    url: `/plans/${f.wpPlanId}/features`,
    payload: { features: { ai_assist: true, max_projects: 50 } },
  });
  assert.equal(planPatch.statusCode, 200);
  assert.deepEqual(planPatch.json(), {
    id: f.wpPlanId,
    features: { ai_assist: true, max_projects: 50 },
  });

  const planMissing = await app.inject({
    method: "PATCH",
    url: "/plans/does-not-exist/features",
    payload: { features: { a: true } },
  });
  assert.equal(planMissing.statusCode, 404);

  const licensePatch = await app.inject({
    method: "PATCH",
    url: `/licenses/${f.wpLicenseId}/features`,
    payload: { features: { vip_support: true } },
  });
  assert.equal(licensePatch.statusCode, 200);
  assert.deepEqual(licensePatch.json(), {
    id: f.wpLicenseId,
    features: { vip_support: true },
  });

  const licenseMissing = await app.inject({
    method: "PATCH",
    url: "/licenses/does-not-exist/features",
    payload: { features: { a: true } },
  });
  assert.equal(licenseMissing.statusCode, 404);

  assert.deepEqual(audits, [
    { action: "plan.features_updated", details: { plan_id: f.wpPlanId } },
    {
      action: "license.features_updated",
      details: { license_id: f.wpLicenseId },
    },
  ]);

  // 3. Public pairing start -> pending exchange -> buyer describe & approve -> exchange with signed proof
  const pkce = pkcePair();
  const startRes = await app.inject({
    method: "POST",
    url: "/activations/pair/start",
    payload: {
      product: "wp-pro",
      installationId: "http-inst-0001",
      siteUrl: "https://client.example.test",
      installationLabel: "Client Site",
      kind: "browser",
      codeChallenge: pkce.challenge,
    },
  });
  assert.equal(startRes.statusCode, 200);
  const started = startRes.json();
  assert.equal(started.verificationUrl, `${f.config.origin}/app/t/acme#pair`);

  const pendingRes = await app.inject({
    method: "POST",
    url: "/activations/pair/exchange",
    payload: { deviceCode: started.deviceCode },
  });
  assert.equal(pendingRes.statusCode, 200);
  assert.equal(pendingRes.json().status, "pending");

  // Buyer describe requires session
  const unauthDesc = await app.inject({
    method: "GET",
    url: `/account/pairings/${started.userCode}`,
  });
  assert.equal(unauthDesc.statusCode, 401);

  const descRes = await app.inject({
    method: "GET",
    url: `/account/pairings/${started.userCode}`,
    headers: { cookie: buyerCookie },
  });
  assert.equal(descRes.statusCode, 200);
  assert.equal(descRes.json().productSlug, "wp-pro");

  // Buyer approve requires CSRF
  const noCsrfApprove = await app.inject({
    method: "POST",
    url: `/account/pairings/${started.userCode}/approve`,
    headers: { cookie: buyerCookie, origin: f.config.origin },
    payload: { licenseId: f.wpLicenseId },
  });
  assert.equal(noCsrfApprove.statusCode, 403);

  const approveRes = await app.inject({
    method: "POST",
    url: `/account/pairings/${started.userCode}/approve`,
    headers: {
      cookie: buyerCookie,
      origin: f.config.origin,
      "x-csrf-token": buyerCsrf,
    },
    payload: { licenseId: f.wpLicenseId },
  });
  assert.equal(approveRes.statusCode, 200);
  assert.equal(approveRes.json().ok, true);

  // Exchange returns activation token + signed entitlementProof + merged features
  const exchangeRes = await app.inject({
    method: "POST",
    url: "/activations/pair/exchange",
    payload: {
      deviceCode: started.deviceCode,
      codeVerifier: pkce.verifier,
    },
  });
  assert.equal(exchangeRes.statusCode, 200);
  const exchangeBody = exchangeRes.json();
  assert.equal(exchangeBody.status, "approved");
  assert.equal(exchangeBody.licenseId, f.wpLicenseId);
  assert.deepEqual(exchangeBody.features, {
    ai_assist: true,
    max_projects: 50,
    vip_support: true,
  });
  const verifiedExchangeProof = verifyEntitlementProof(
    exchangeBody.entitlementProof,
    keyBody.publicKey,
  );
  assert.equal(verifiedExchangeProof.installationId, "http-inst-0001");
  assert.deepEqual(verifiedExchangeProof.features, exchangeBody.features);

  // 4. Buyer deny route
  const denyStartRes = await app.inject({
    method: "POST",
    url: "/activations/pair/start",
    payload: {
      product: "wp-pro",
      installationId: "http-inst-deny",
      siteUrl: "https://deny-http.example.test",
      kind: "device",
    },
  });
  assert.equal(denyStartRes.statusCode, 200);
  const denyStarted = denyStartRes.json();

  const denyRes = await app.inject({
    method: "POST",
    url: `/account/pairings/${denyStarted.userCode}/deny`,
    headers: {
      cookie: buyerCookie,
      origin: f.config.origin,
      "x-csrf-token": buyerCsrf,
    },
    payload: {},
  });
  assert.equal(denyRes.statusCode, 200);
  assert.equal(denyRes.json().ok, true);

  // 5. Buyer offline proof route
  const otherProofRes = await app.inject({
    method: "GET",
    url: `/account/licenses/${f.wpLicenseId}/offline-proof`,
    headers: { cookie: otherCookie },
  });
  assert.equal(otherProofRes.statusCode, 404);

  const proofRes = await app.inject({
    method: "GET",
    url: `/account/licenses/${f.wpLicenseId}/offline-proof`,
    headers: { cookie: buyerCookie },
  });
  assert.equal(proofRes.statusCode, 200);
  assert.equal(proofRes.headers["cache-control"], "no-store");
  const proofBody = proofRes.json();
  assert.equal(proofBody.publicKey, keyBody.publicKey);
  const offlineVerified = verifyEntitlementProof(
    proofBody.proof,
    proofBody.publicKey,
  );
  assert.deepEqual(offlineVerified, proofBody.payload);
  assert.deepEqual(offlineVerified.features, {
    ai_assist: true,
    max_projects: 50,
    vip_support: true,
  });

  // 6. Seller GET /diagnostics/integration (all and filtered)
  const diagAllRes = await app.inject({
    method: "GET",
    url: "/diagnostics/integration",
  });
  assert.equal(diagAllRes.statusCode, 200);
  assert.equal(diagAllRes.json().products.length, 2);

  const diagWpRes = await app.inject({
    method: "GET",
    url: `/diagnostics/integration?productId=${f.wpProductId}`,
  });
  assert.equal(diagWpRes.statusCode, 200);
  const diagWp = diagWpRes.json().products[0];
  assert.equal(diagWp.productSlug, "wp-pro");
  assert.equal(diagWp.activationObserved, true);
  assert.equal(diagWp.counts.installations, 1);
  assert.ok(diagWp.timestamps.firstActivationAt !== null);
});
