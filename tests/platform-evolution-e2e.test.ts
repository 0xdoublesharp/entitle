import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import Stripe from "stripe";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { hash, unseal } from "../src/crypto.ts";
import { migrate } from "../src/db.ts";
import type { Message } from "../src/email.ts";
import { InMemoryArtifactStore } from "../src/storage.ts";
import { PlatformBilling } from "../src/platform-billing.ts";
import { StripeBilling } from "../src/stripe.ts";
import { Affiliates } from "../src/affiliates.ts";
import {
  EntitleClient,
  MemoryStorage,
  createPkcePair,
  verifyOfflineProof,
  type GenericUpdateRelease,
} from "../packages/sdk/src/index.ts";
import { isolatedDatabase } from "./helpers/database.ts";
import { hardwareHeaders } from "./helpers/oidc.ts";
import { testTenantKey } from "./helpers/tenant.ts";
import { zipBytes } from "./helpers/zip.ts";

process.env.NODE_ENV = "test";

const tenantSlug = "primary";
const tenantApiPrefix = `/api/v1/tenants/${tenantSlug}`;
const sellerPrefix = `${tenantApiPrefix}/seller`;
const phpClientPath = resolve(
  process.cwd(),
  "packages/wordpress-sdk/src/Client.php",
);
const phpApiExceptionPath = resolve(
  process.cwd(),
  "packages/wordpress-sdk/src/ApiException.php",
);

interface CapturedCheckout {
  planId: string;
  email: string;
  promotionCode: string | undefined;
  affiliateCode: string | undefined;
  renewLicenseId: string | undefined;
}

interface HttpSession {
  cookie: string;
  csrfToken: string;
  origin: string;
  userId?: string;
}

function cookiePair(res: Response, nameFragment: string): string {
  const raw = res.headers
    .getSetCookie()
    .find((entry) => entry.includes(nameFragment));
  assert.ok(
    raw,
    `Expected Set-Cookie containing "${nameFragment}", got: ${JSON.stringify(res.headers.getSetCookie())}`,
  );
  return raw.split(";")[0]!;
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; headers: Headers; body: T; raw: string }> {
  const res = await fetch(url, { redirect: "error", ...init });
  const raw = await res.text();
  let body: unknown = {};
  if (raw.length > 0) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
  }
  return { status: res.status, headers: res.headers, body: body as T, raw };
}

async function waitFor<T>(
  probe: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await probe();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    last = await probe();
  }
  return last;
}

async function createLiveFixture(
  t: TestContext,
  options: { stubCheckout?: boolean } = {},
) {
  await mkdir("/Volumes/Scratch/entitle/tmp", { recursive: true });
  const root = await mkdtemp(
    "/Volumes/Scratch/entitle/tmp/platform-evolution-e2e-",
  );
  const config = loadConfig({
    DEPLOYMENT_MODE: "hosted",
    APP_BASE_PATH: "",
    APP_SECRET: "42".repeat(32),
    OPERATOR_TOKEN: "operator-e2e-secret-token-for-tests-123456",
    DATA_DIR: root,
    WEB_DIR: `${root}/web`,
    LOCAL_BILLING: "true",
    STRIPE_CONNECT_CLIENT_ID: "ca_e2e_fixture",
    PLATFORM_STRIPE_PRICE_ID: "price_platform_e2e",
    STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_connect_e2e",
    STRIPE_WEBHOOK_SECRET: "whsec_platform_e2e",
  });
  await mkdir(config.staticDir, { recursive: true });
  await writeFile(
    `${config.staticDir}/index.html`,
    "<!doctype html><title>Entitle E2E</title>",
  );

  const database = await isolatedDatabase(config.databaseUrl);
  const db = database.db;
  await migrate(db);
  await db("tenants")
    .where({ id: "primary" })
    .update({ stripe_account_id: "acct_primary", stripe_status: "connected" });

  const store = new InMemoryArtifactStore();
  const offlineStripe = () =>
    new Stripe("sk_test_offline_e2e", {
      host: "127.0.0.1",
      port: 9,
      protocol: "http",
      maxNetworkRetries: 0,
    });
  const platform = new PlatformBilling(db, config, offlineStripe());
  const checkoutCalls: CapturedCheckout[] = [];
  const sent: Message[] = [];

  const app = await buildApp(
    config,
    db,
    {
      send: async (message) => {
        sent.push(message);
      },
    },
    {
      store,
      platformBilling: platform,
      stripeFactory: (tenant) => {
        const billing = new StripeBilling(db, config, tenant);
        billing.stripe = offlineStripe();
        if (options.stubCheckout) {
          billing.checkout = async (
            plan,
            email,
            _customerId,
            _uiMode,
            _guest,
            checkoutOptions,
          ) => {
            checkoutCalls.push({
              planId: plan.id,
              email,
              promotionCode: checkoutOptions?.promotionCode,
              affiliateCode: checkoutOptions?.affiliateCode,
              renewLicenseId: checkoutOptions?.renewLicenseId,
            });
            return { url: "https://checkout.stripe.test/cs_e2e_stub" };
          };
        }
        return billing;
      },
    },
  );

  const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  config.origin = baseUrl;

  t.after(async () => {
    await app.close();
    await database.close();
    await rm(root, { recursive: true, force: true });
  });

  async function seedTenantApiKey(
    scopes = [
      "read",
      "catalog:write",
      "releases:write",
      "licenses:write",
      "billing:reconcile",
      "data:export",
      "operations:write",
    ],
  ) {
    const token = `${testTenantKey}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await db("tenant_api_keys").insert({
      id: randomUUID(),
      tenant_id: "primary",
      name: "E2E API Key",
      key_hash: hash(token),
      created_at: Date.now(),
      revoked_at: null,
      scopes: JSON.stringify(scopes),
      expires_at: Date.now() + 86400000,
      last_used_at: null,
      display_prefix: token.slice(0, 14),
    });
    return { authorization: `Bearer ${token}` };
  }

  async function signInSeller(email: string): Promise<HttpSession> {
    const reqRes = await httpJson(`${baseUrl}/api/v1/platform/auth/request`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ email }),
    });
    assert.equal(reqRes.status, 200, reqRes.raw);
    const preauthCookie = cookiePair(reqRes.headers ? new Response(null, { headers: reqRes.headers }) : new Response(), "preauth");

    const jobs = await db("platform_emails")
      .where({ kind: "seller_login" })
      .orderBy("created_at", "desc")
      .select("payload");
    let token: string | undefined;
    for (const job of jobs) {
      const msg = unseal<Message>(job.payload, config.secret);
      if (msg.to.toLowerCase() === email.toLowerCase()) {
        token = /#seller-login=([A-Za-z0-9_-]+)/.exec(msg.text)?.[1];
        if (token) break;
      }
    }
    assert.ok(token, `No seller_login email found for ${email}`);

    const consumeRes = await fetch(`${baseUrl}/api/v1/platform/auth/consume`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
        cookie: preauthCookie,
      },
      body: JSON.stringify({ token }),
    });
    assert.equal(consumeRes.status, 200, await consumeRes.text());
    const sessionCookie = cookiePair(consumeRes, "seller-session");

    const meRes = await httpJson<{
      user: { id: string; email: string };
      csrfToken: string;
    }>(`${baseUrl}/api/v1/platform/me`, {
      headers: { cookie: sessionCookie },
    });
    assert.equal(meRes.status, 200, meRes.raw);
    return {
      cookie: sessionCookie,
      csrfToken: meRes.body.csrfToken,
      origin: baseUrl,
      userId: meRes.body.user.id,
    };
  }

  async function assignOwner(email: string) {
    const res = await httpJson(
      `${baseUrl}/api/v1/operator/tenants/${tenantSlug}/owner`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.operatorToken}`,
        },
        body: JSON.stringify({ email }),
      },
    );
    assert.equal(res.status, 200, res.raw);
  }

  async function signInBuyer(email: string): Promise<HttpSession> {
    const reqRes = await httpJson(`${baseUrl}${tenantApiPrefix}/auth/request`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ email }),
    });
    assert.equal(reqRes.status, 200, reqRes.raw);

    const jobs = await db("emails")
      .where({ tenant_id: "primary", kind: "login" })
      .orderBy("created_at", "desc")
      .select("payload");
    let token: string | undefined;
    for (const job of jobs) {
      const msg = unseal<Message>(job.payload, config.secret);
      if (msg.to.toLowerCase() === email.toLowerCase()) {
        token = /#login=([A-Za-z0-9_-]+)/.exec(msg.text)?.[1];
        if (token) break;
      }
    }
    assert.ok(token, `No buyer login email found for ${email}`);

    const consumeRes = await fetch(
      `${baseUrl}${tenantApiPrefix}/auth/consume`,
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({ token }),
      },
    );
    assert.equal(consumeRes.status, 200, await consumeRes.text());
    const sessionCookie = cookiePair(consumeRes, "de-session-primary");

    const meRes = await httpJson<{ csrfToken: string }>(
      `${baseUrl}${tenantApiPrefix}/me`,
      { headers: { cookie: sessionCookie } },
    );
    assert.equal(meRes.status, 200, meRes.raw);
    return {
      cookie: sessionCookie,
      csrfToken: meRes.body.csrfToken,
      origin: baseUrl,
    };
  }

  async function licenseKeyFor(licenseId: string): Promise<string> {
    const row = await db("emails")
      .where({ tenant_id: "primary", license_id: licenseId, kind: "license_key" })
      .orderBy("created_at", "desc")
      .first("payload");
    assert.ok(row, `Expected license_key email for ${licenseId}`);
    const msg = unseal<{ text: string }>(row.payload, config.secret);
    const match = /Your license key is (DE-[A-Za-z0-9_-]+)/.exec(msg.text);
    assert.ok(match, `Could not parse license key from email: ${msg.text}`);
    return match[1]!;
  }

  return {
    root,
    config,
    db,
    store,
    app,
    baseUrl,
    checkoutCalls,
    sent,
    seedTenantApiKey,
    signInSeller,
    assignOwner,
    signInBuyer,
    licenseKeyFor,
  };
}

function sessionHeaders(session: HttpSession): Record<string, string> {
  return {
    cookie: session.cookie,
    origin: session.origin,
    "x-csrf-token": session.csrfToken,
  };
}

test("Scenario A: @entitle/sdk full lifecycle against live Entitle HTTP server", async (t) => {
  const f = await createLiveFixture(t);
  const sellerKey = await f.seedTenantApiKey();

  // 1. Seller configures generic product + plan + plan features + affiliate for purchase accrual.
  const productRes = await httpJson<{
    product: { id: string; slug: string };
    plans: Array<{ id: string; name: string }>;
  }>(`${f.baseUrl}${sellerPrefix}/products`, {
    method: "POST",
    headers: { ...sellerKey, "content-type": "application/json" },
    body: JSON.stringify({
      slug: "validator-cli",
      name: "Validator CLI",
      framework: "generic",
      plans: [
        { name: "Pro", siteAllowance: 3, priceId: "price_local_5" },
      ],
    }),
  });
  assert.equal(productRes.status, 200, productRes.raw);
  const productId = productRes.body.product.id;
  const planId = productRes.body.plans[0]!.id;

  const planFeatRes = await httpJson(
    `${f.baseUrl}${sellerPrefix}/plans/${planId}/features`,
    {
      method: "PATCH",
      headers: { ...sellerKey, "content-type": "application/json" },
      body: JSON.stringify({
        features: {
          "advanced-validation": true,
          "monthly-credits": 10000,
        },
      }),
    },
  );
  assert.equal(planFeatRes.status, 200, planFeatRes.raw);

  // Set up an affiliate code so local/purchase accrues a commission in the same flow.
  const affiliateRes = await httpJson<{ affiliate: { id: string } }>(
    `${f.baseUrl}${sellerPrefix}/affiliates`,
    {
      method: "POST",
      headers: { ...sellerKey, "content-type": "application/json" },
      body: JSON.stringify({
        name: "CLI Partner",
        email: "partner-cli@example.test",
        commissionType: "percent",
        commissionValue: 2000,
        holdDays: 0,
      }),
    },
  );
  assert.equal(affiliateRes.status, 200, affiliateRes.raw);
  const codeRes = await httpJson(`${f.baseUrl}${sellerPrefix}/affiliate-codes`, {
    method: "POST",
    headers: { ...sellerKey, "content-type": "application/json" },
    body: JSON.stringify({
      affiliateId: affiliateRes.body.affiliate.id,
      code: "CLILAUNCH",
      productId,
    }),
  });
  assert.equal(codeRes.status, 200, codeRes.raw);

  // 2. Seller publishes mainline 1.0.0, older nightly 2.0.0-nightly.20261211, and nightly 2.0.0-nightly.20261212.
  async function publishGeneric(
    version: string,
    channel: "mainline" | "nightly",
    payloadBytes: Buffer,
    rolloutPercent = 100,
  ) {
    const meta = Buffer.from(
      JSON.stringify({
        target: "any",
        filename: `validator-${version}.tar.gz`,
        changelog: `Release ${version} on ${channel}`,
        channel,
        rolloutPercent,
      }),
    ).toString("base64url");
    const res = await httpJson<{
      release: { id: string; version: string; channel: string };
      asset: { id: string; checksum: string };
    }>(`${f.baseUrl}${sellerPrefix}/assets/validator-cli/${version}`, {
      method: "POST",
      headers: {
        ...sellerKey,
        "content-type": "application/octet-stream",
        "content-length": String(payloadBytes.length),
        "x-release-metadata": meta,
      },
      body: new Uint8Array(payloadBytes),
    });
    assert.equal(res.status, 200, res.raw);
    return res.body;
  }

  const mainlineBytes = Buffer.from("validator-cli-binary-v1.0.0-stable");
  const olderNightlyBytes = Buffer.from("validator-cli-binary-v2.0.0-nightly-old");
  const nightlyBytes = Buffer.from("validator-cli-binary-v2.0.0-nightly-20261212");

  const mainlineRelease = await publishGeneric("1.0.0", "mainline", mainlineBytes);
  assert.equal(mainlineRelease.release.channel, "mainline");

  const olderNightlyRelease = await publishGeneric(
    "2.0.0-nightly.20261211",
    "nightly",
    olderNightlyBytes,
  );
  // Ensure distinct published_at ordering for deterministic keepLatest pruning.
  await f.db("releases")
    .where({ id: olderNightlyRelease.release.id })
    .update({ published_at: Date.now() - 60000 });

  const nightlyRelease = await publishGeneric(
    "2.0.0-nightly.20261212",
    "nightly",
    nightlyBytes,
    100,
  );
  assert.equal(nightlyRelease.release.channel, "nightly");

  // 3. Offline POST /local/purchase issues a license and accrues affiliate commission.
  const buyerEmail = "sdk-buyer@example.test";
  const purchaseRes = await httpJson<{
    ok: boolean;
    subscriptionId: string;
    commission: { id: string; commission_minor: number; status: string };
  }>(`${f.baseUrl}${sellerPrefix}/local/purchase`, {
    method: "POST",
    headers: { ...sellerKey, "content-type": "application/json" },
    body: JSON.stringify({
      planId,
      email: buyerEmail,
      affiliateCode: "CLILAUNCH",
    }),
  });
  assert.equal(purchaseRes.status, 200, purchaseRes.raw);
  assert.equal(purchaseRes.body.ok, true);
  assert.equal(purchaseRes.body.commission.commission_minor, 2000);
  assert.equal(purchaseRes.body.commission.status, "approved");

  const commissionsCheck = await httpJson<{
    commissions: Array<{ id: string; code: string; commission_minor: number }>;
  }>(`${f.baseUrl}${sellerPrefix}/affiliate-commissions`, {
    headers: sellerKey,
  });
  assert.equal(commissionsCheck.status, 200, commissionsCheck.raw);
  assert.equal(commissionsCheck.body.commissions.length, 1);
  assert.equal(commissionsCheck.body.commissions[0]!.code, "CLILAUNCH");

  const licenseRow = await f.db("licenses")
    .where({ tenant_id: "primary", product_id: productId })
    .first<{ id: string }>("id");
  assert.ok(licenseRow);
  const licenseKey = await f.licenseKeyFor(licenseRow.id);

  // 4. Client uses @entitle/sdk against live HTTP server.
  const signingKeyRes = await httpJson<{
    tenant: string;
    algorithm: string;
    publicKey: string;
  }>(`${f.baseUrl}${tenantApiPrefix}/signing-key`);
  assert.equal(signingKeyRes.status, 200, signingKeyRes.raw);
  assert.equal(signingKeyRes.body.algorithm, "Ed25519");
  const publicKeyPem = signingKeyRes.body.publicKey;

  const storage = new MemoryStorage();
  const client = new EntitleClient({
    apiBaseUrl: f.baseUrl,
    tenant: tenantSlug,
    product: "validator-cli",
    installationId: "inst-sdk-e2e-device-001",
    installationLabel: "CI Build Agent",
    storage,
    publicKeyPem,
    allowHttp: true,
  });

  // Keyless Device-Code Pairing (+ verify PKCE pair helper works).
  const pkce = createPkcePair();
  assert.ok(pkce.codeVerifier.length >= 43);
  assert.ok(pkce.codeChallenge.length >= 43);

  const started = await client.startDevicePairing("device", pkce.codeChallenge);
  assert.equal(started.verificationUrl, `${f.baseUrl}/t/${tenantSlug}#pair`);
  assert.ok(started.deviceCode.length >= 16);
  assert.ok(started.userCode.length >= 4);

  const pendingPoll = await client.pollDevicePairing(
    started.deviceCode,
    pkce.codeVerifier,
  );
  assert.equal(pendingPoll.status, "pending");

  // Buyer signs in and approves the pairing.
  const buyerSession = await f.signInBuyer(buyerEmail);
  const describeRes = await httpJson<{
    pairingId: string;
    userCode: string;
    productSlug: string;
    installationLabel: string;
    kind: string;
  }>(
    `${f.baseUrl}${tenantApiPrefix}/account/pairings/${encodeURIComponent(started.userCode)}`,
    { headers: { cookie: buyerSession.cookie } },
  );
  assert.equal(describeRes.status, 200, describeRes.raw);
  assert.equal(describeRes.body.userCode, started.userCode);
  assert.equal(describeRes.body.productSlug, "validator-cli");
  assert.equal(describeRes.body.installationLabel, "CI Build Agent");
  assert.equal(describeRes.body.kind, "device");

  const approveRes = await httpJson<{ ok: boolean; licenseId: string }>(
    `${f.baseUrl}${tenantApiPrefix}/account/pairings/${encodeURIComponent(started.userCode)}/approve`,
    {
      method: "POST",
      headers: {
        ...sessionHeaders(buyerSession),
        "content-type": "application/json",
      },
      body: JSON.stringify({ licenseId: licenseRow.id }),
    },
  );
  assert.equal(approveRes.status, 200, approveRes.raw);
  assert.equal(approveRes.body.ok, true);

  const approvedPoll = await client.pollDevicePairing(
    started.deviceCode,
    pkce.codeVerifier,
  );
  assert.equal(approvedPoll.status, "approved");
  assert.ok(approvedPoll.token);
  assert.ok(approvedPoll.entitlementProof);
  assert.deepEqual(approvedPoll.features, {
    "advanced-validation": true,
    "monthly-credits": 10000,
  });

  // Verify offline feature entitlements with zero network calls.
  assert.equal(client.hasFeature("advanced-validation"), true);
  assert.equal(client.featureValue("monthly-credits"), 10000);
  assert.equal(client.hasFeature("nonexistent-flag"), false);

  const verifiedPayload = verifyOfflineProof(
    approvedPoll.entitlementProof!,
    publicKeyPem,
  );
  assert.ok(verifiedPayload);
  assert.equal(verifiedPayload.entitled, true);
  assert.equal(verifiedPayload.product, "validator-cli");
  assert.deepEqual(verifiedPayload.features, {
    "advanced-validation": true,
    "monthly-credits": 10000,
  });

  // Tampered proof must fail verification.
  const [payloadB64, sigB64] = approvedPoll.entitlementProof!.split(".");
  const tamperedPayload = Buffer.from(
    JSON.stringify({ ...verifiedPayload, features: { "monthly-credits": 999999 } }),
  ).toString("base64url");
  assert.equal(
    verifyOfflineProof(`${tamperedPayload}.${sigB64}`, publicKeyPem),
    null,
  );
  assert.equal(
    verifyOfflineProof(`${payloadB64}.${"A".repeat(86)}`, publicKeyPem),
    null,
  );

  // Classic POST /activate and GET /activation + license-level feature override.
  const classicClient = new EntitleClient({
    apiBaseUrl: f.baseUrl,
    tenant: tenantSlug,
    product: "validator-cli",
    installationId: "inst-sdk-classic-002",
    publicKeyPem,
    allowHttp: true,
  });
  const activated = await classicClient.activate(licenseKey);
  assert.ok(activated.token);
  assert.ok(activated.entitlementProof);
  assert.deepEqual(activated.features, {
    "advanced-validation": true,
    "monthly-credits": 10000,
  });
  assert.equal(classicClient.hasFeature("advanced-validation"), true);
  assert.equal(classicClient.featureValue("monthly-credits"), 10000);
  assert.equal(
    verifyOfflineProof(activated.entitlementProof, publicKeyPem, { now: activated.paidThrough }),
    null,
  );

  const initialStatus = await classicClient.status();
  assert.equal(initialStatus.entitled, true);
  assert.equal(initialStatus.channel, "mainline");
  assert.equal(initialStatus.currentVersion, null);
  assert.ok(initialStatus.entitlementProof);
  assert.deepEqual(initialStatus.features, {
    "advanced-validation": true,
    "monthly-credits": 10000,
  });

  // Override features at the license level and verify GET /activation reflects overrides.
  const overrideRes = await httpJson(
    `${f.baseUrl}${sellerPrefix}/licenses/${licenseRow.id}/features`,
    {
      method: "PATCH",
      headers: { ...sellerKey, "content-type": "application/json" },
      body: JSON.stringify({
        features: {
          "monthly-credits": 50000,
          "priority-support": true,
        },
      }),
    },
  );
  assert.equal(overrideRes.status, 200, overrideRes.raw);

  const refreshedStatus = await classicClient.status();
  assert.deepEqual(refreshedStatus.features, {
    "advanced-validation": true,
    "monthly-credits": 50000,
    "priority-support": true,
  });
  assert.equal(classicClient.featureValue("monthly-credits"), 50000);
  assert.equal(classicClient.hasFeature("priority-support"), true);
  const overrideVerified = verifyOfflineProof(
    refreshedStatus.entitlementProof!,
    publicKeyPem,
  );
  assert.ok(overrideVerified);
  assert.equal(overrideVerified.features?.["monthly-credits"], 50000);

  // Check update on default mainline channel -> gets 1.0.0.
  const mainlineUpdate = (await client.checkUpdate({
    currentVersion: "0.9.0",
    target: "any",
  })) as GenericUpdateRelease | null;
  assert.ok(mainlineUpdate);
  assert.equal(mainlineUpdate.version, "1.0.0");

  // Switch channel to nightly and check update -> gets 2.0.0-nightly.20261212.
  const channelResult = await client.setChannel("nightly", "1.0.0");
  assert.equal(channelResult.channel, "nightly");
  assert.equal(channelResult.currentVersion, "1.0.0");

  const statusAfterChannel = await client.status();
  assert.equal(statusAfterChannel.channel, "nightly");
  assert.equal(statusAfterChannel.currentVersion, "1.0.0");

  const nightlyUpdate = (await client.checkUpdate({
    currentVersion: "1.0.0",
    target: "any",
  })) as GenericUpdateRelease | null;
  assert.ok(nightlyUpdate);
  assert.equal(nightlyUpdate.version, "2.0.0-nightly.20261212");
  assert.equal(nightlyUpdate.releaseId, nightlyRelease.release.id);
  assert.equal(nightlyUpdate.channel, "nightly");
  assert.equal(nightlyUpdate.assets.length, 1);

  // Download & SHA-256 verify the nightly artifact via client.downloadVerified.
  const nightlyAsset = nightlyUpdate.assets[0]!;
  const downloaded = await client.downloadVerified(
    nightlyAsset.url,
    nightlyAsset.sha256,
  );
  assert.deepEqual(Buffer.from(downloaded), nightlyBytes);

  // Report install telemetry via client.reportInstall.
  const report = await client.reportInstall({
    releaseId: nightlyUpdate.releaseId!,
    status: "succeeded",
    fromVersion: "1.0.0",
  });
  assert.equal(report.ok, true);
  assert.equal(report.autoPaused, false);

  // Verify Live Observed Integration Diagnostics shows all 7 signals true.
  type DiagnosticEntry = {
    productId: string;
    slug: string;
    productConfigured: boolean;
    plansConfigured: boolean;
    releasePublished: boolean;
    activationObserved: boolean;
    updateCheckObserved: boolean;
    downloadObserved: boolean;
    installReportObserved: boolean;
  };
  const diag = await waitFor(
    async () => {
      const res = await httpJson<{ products: DiagnosticEntry[] }>(
        `${f.baseUrl}${sellerPrefix}/diagnostics/integration?productId=${encodeURIComponent(productId)}`,
        { headers: sellerKey },
      );
      assert.equal(res.status, 200, res.raw);
      return res.body.products[0]!;
    },
    (entry) => entry.downloadObserved === true,
  );
  assert.equal(diag.productConfigured, true);
  assert.equal(diag.plansConfigured, true);
  assert.equal(diag.releasePublished, true);
  assert.equal(diag.activationObserved, true);
  assert.equal(diag.updateCheckObserved, true);
  assert.equal(diag.downloadObserved, true);
  assert.equal(diag.installReportObserved, true);

  // Verify Fleet Adoption Summary reflects nightly channel and 2.0.0-nightly.20261212.
  const adoptionRes = await httpJson<{
    totalActiveInstallations: number;
    byChannel: Record<string, number>;
    byVersion: Record<string, number>;
    releases: Array<{
      releaseId: string;
      version: string;
      channel: string;
      succeeded: number;
      failed: number;
    }>;
  }>(
    `${f.baseUrl}${sellerPrefix}/releases/adoption?productId=${encodeURIComponent(productId)}`,
    { headers: sellerKey },
  );
  assert.equal(adoptionRes.status, 200, adoptionRes.raw);
  assert.equal(adoptionRes.body.byChannel.nightly, 1);
  assert.equal(adoptionRes.body.byVersion["2.0.0-nightly.20261212"], 1);
  const nightlyAdoption = adoptionRes.body.releases.find(
    (r) => r.releaseId === nightlyRelease.release.id,
  );
  assert.ok(nightlyAdoption);
  assert.equal(nightlyAdoption.succeeded, 1);
  assert.equal(nightlyAdoption.failed, 0);

  // Verify Channel Prune withdraws older nightly builds while keeping latest.
  const pruneRes = await httpJson<{ withdrawnCount: number }>(
    `${f.baseUrl}${sellerPrefix}/products/validator-cli/channels/nightly/prune`,
    {
      method: "POST",
      headers: { ...sellerKey, "content-type": "application/json" },
      body: JSON.stringify({ keepLatest: 1 }),
    },
  );
  assert.equal(pruneRes.status, 200, pruneRes.raw);
  assert.equal(pruneRes.body.withdrawnCount, 1);

  const olderRow = await f.db("releases")
    .where({ id: olderNightlyRelease.release.id })
    .first<{ withdrawn: number }>("withdrawn");
  assert.equal(Number(olderRow!.withdrawn), 1);

  // Verify Staged Rollout Pause hides the nightly release from checkUpdate (returns null / HTTP 204).
  const pauseRes = await httpJson<{ rollout_paused: number }>(
    `${f.baseUrl}${sellerPrefix}/releases/${nightlyRelease.release.id}/rollout`,
    {
      method: "PATCH",
      headers: { ...sellerKey, "content-type": "application/json" },
      body: JSON.stringify({ rolloutPaused: true }),
    },
  );
  assert.equal(pauseRes.status, 200, pauseRes.raw);
  assert.equal(Number(pauseRes.body.rollout_paused), 1);

  const pausedUpdate = await client.checkUpdate({
    currentVersion: "1.0.0",
    target: "any",
  });
  assert.equal(pausedUpdate, null);
});

test("Scenario B: WordPress channel feed + Node<->PHP Ed25519 offline proof interop", async (t) => {
  const f = await createLiveFixture(t);
  const sellerKey = await f.seedTenantApiKey();

  // 1. Configure WordPress product + plan + features.
  const productRes = await httpJson<{
    product: { id: string; slug: string };
    plans: Array<{ id: string }>;
  }>(`${f.baseUrl}${sellerPrefix}/products`, {
    method: "POST",
    headers: { ...sellerKey, "content-type": "application/json" },
    body: JSON.stringify({
      slug: "acme-wp-plugin",
      name: "Acme WP Plugin",
      framework: "wordpress",
      pluginBasename: "acme-wp-plugin/acme-wp-plugin.php",
      plans: [{ name: "Agency", siteAllowance: 5, priceId: "price_local_5" }],
    }),
  });
  assert.equal(productRes.status, 200, productRes.raw);
  const productId = productRes.body.product.id;
  const planId = productRes.body.plans[0]!.id;

  const featRes = await httpJson(
    `${f.baseUrl}${sellerPrefix}/plans/${planId}/features`,
    {
      method: "PATCH",
      headers: { ...sellerKey, "content-type": "application/json" },
      body: JSON.stringify({
        features: { "wp-multisite": true, "sync-limit": 250 },
      }),
    },
  );
  assert.equal(featRes.status, 200, featRes.raw);

  // Publish mainline 1.0.0 and nightly 2.0.0-nightly.1 WordPress ZIPs.
  async function publishWp(
    version: string,
    channel: "mainline" | "nightly",
    rolloutPercent = 100,
  ) {
    const zip = zipBytes([
      {
        name: "acme-wp-plugin/acme-wp-plugin.php",
        data: `<?php\n/*\nPlugin Name: Acme WP Plugin\nVersion: ${version}\n*/\n`,
      },
    ]);
    const meta = Buffer.from(
      JSON.stringify({
        changelog: `WP release ${version}`,
        minWp: "6.4",
        minPhp: "8.2",
        channel,
        rolloutPercent,
      }),
    ).toString("base64url");
    const res = await httpJson<{ id: string; version: string; checksum: string }>(
      `${f.baseUrl}${sellerPrefix}/releases/acme-wp-plugin/${version}`,
      {
        method: "POST",
        headers: {
          ...sellerKey,
          "content-type": "application/zip",
          "x-release-metadata": meta,
        },
        body: new Uint8Array(zip),
      },
    );
    assert.equal(res.status, 200, res.raw);
    return { release: res.body, zip };
  }

  const wpMainline = await publishWp("1.0.0", "mainline", 100);
  const wpNightly = await publishWp("2.0.0-nightly.1", "nightly", 100);

  // Issue license via offline local/purchase.
  const purchaseRes = await httpJson(`${f.baseUrl}${sellerPrefix}/local/purchase`, {
    method: "POST",
    headers: { ...sellerKey, "content-type": "application/json" },
    body: JSON.stringify({
      planId,
      email: "wp-buyer@example.test",
    }),
  });
  assert.equal(purchaseRes.status, 200, purchaseRes.raw);

  const licenseRow = await f.db("licenses")
    .where({ tenant_id: "primary", product_id: productId })
    .first<{ id: string }>("id");
  assert.ok(licenseRow);
  const licenseKey = await f.licenseKeyFor(licenseRow.id);

  // 2. Activate via POST /activate.
  const activateRes = await httpJson<{
    token: string;
    entitlementProof: string;
    features: Record<string, boolean | number | string>;
  }>(`${f.baseUrl}${tenantApiPrefix}/activate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      key: licenseKey,
      product: "acme-wp-plugin",
      installationId: "wp-site-install-uuid-0001",
      siteUrl: "https://shop.example.org",
    }),
  });
  assert.equal(activateRes.status, 200, activateRes.raw);
  assert.ok(activateRes.body.token);
  assert.ok(activateRes.body.entitlementProof);
  assert.deepEqual(activateRes.body.features, {
    "wp-multisite": true,
    "sync-limit": 250,
  });

  const authHeader = { authorization: `Bearer ${activateRes.body.token}` };

  // GET /updates/:product -> mainline 1.0.0.
  const mainlineFeed = await httpJson<{
    release_id: string;
    channel: string;
    version: string;
    download_url: string;
    sha256: string;
  }>(`${f.baseUrl}${tenantApiPrefix}/updates/acme-wp-plugin`, {
    headers: authHeader,
  });
  assert.equal(mainlineFeed.status, 200, mainlineFeed.raw);
  assert.equal(mainlineFeed.body.version, "1.0.0");
  assert.equal(mainlineFeed.body.channel, "mainline");
  assert.equal(mainlineFeed.body.release_id, wpMainline.release.id);

  // GET /updates/:product?channel=nightly&currentVersion=1.0.0 -> nightly 2.0.0-nightly.1 + persists current_version.
  const nightlyFeed = await httpJson<{
    release_id: string;
    channel: string;
    version: string;
    download_url: string;
    sha256: string;
  }>(
    `${f.baseUrl}${tenantApiPrefix}/updates/acme-wp-plugin?channel=nightly&currentVersion=1.0.0`,
    {
      headers: authHeader,
    },
  );
  assert.equal(nightlyFeed.status, 200, nightlyFeed.raw);
  assert.equal(nightlyFeed.body.version, "2.0.0-nightly.1");
  assert.equal(nightlyFeed.body.channel, "nightly");
  assert.equal(nightlyFeed.body.release_id, wpNightly.release.id);
  const wpInstAfterCheck = await f.db("installations")
    .where({ tenant_id: "primary", installation_id: "wp-site-install-uuid-0001" })
    .first("current_version");
  assert.equal(wpInstAfterCheck.current_version, "1.0.0");

  // Download the ZIP via GET /packages/:id and verify SHA-256.
  const zipRes = await fetch(nightlyFeed.body.download_url, {
    headers: authHeader,
    redirect: "error",
  });
  assert.equal(zipRes.status, 200);
  const downloadedZip = Buffer.from(await zipRes.arrayBuffer());
  const actualSha256 = createHash("sha256").update(downloadedZip).digest("hex");
  assert.equal(actualSha256, nightlyFeed.body.sha256);
  assert.deepEqual(downloadedZip, wpNightly.zip);

  // Report WordPress install outcome so all integration signals are observed.
  const reportRes = await httpJson(`${f.baseUrl}${tenantApiPrefix}/updates/report`, {
    method: "POST",
    headers: { ...authHeader, "content-type": "application/json" },
    body: JSON.stringify({
      releaseId: wpNightly.release.id,
      status: "succeeded",
      fromVersion: "1.0.0",
    }),
  });
  assert.equal(reportRes.status, 200, reportRes.raw);

  // Verify GET /diagnostics/integration records all WordPress signals.
  type WpDiag = {
    productConfigured: boolean;
    plansConfigured: boolean;
    releasePublished: boolean;
    activationObserved: boolean;
    updateCheckObserved: boolean;
    downloadObserved: boolean;
    installReportObserved: boolean;
  };
  const wpDiag = await waitFor(
    async () => {
      const res = await httpJson<{ products: WpDiag[] }>(
        `${f.baseUrl}${sellerPrefix}/diagnostics/integration?productId=${encodeURIComponent(productId)}`,
        { headers: sellerKey },
      );
      assert.equal(res.status, 200, res.raw);
      return res.body.products[0]!;
    },
    (entry) => entry.downloadObserved === true,
  );
  assert.equal(wpDiag.productConfigured, true);
  assert.equal(wpDiag.plansConfigured, true);
  assert.equal(wpDiag.releasePublished, true);
  assert.equal(wpDiag.activationObserved, true);
  assert.equal(wpDiag.updateCheckObserved, true);
  assert.equal(wpDiag.downloadObserved, true);
  assert.equal(wpDiag.installReportObserved, true);

  // 3. Verify server-issued Ed25519 entitlementProof + publicKey inside PHP Client::verifyOfflineProof!
  const keyRes = await httpJson<{ publicKey: string }>(
    `${f.baseUrl}${tenantApiPrefix}/signing-key`,
  );
  assert.equal(keyRes.status, 200, keyRes.raw);

  const phpCode = `
require ${JSON.stringify(phpApiExceptionPath)};
require ${JSON.stringify(phpClientPath)};
use Doublesharp\\Entitle\\Client;

$input = json_decode(stream_get_contents(STDIN), true, 512, JSON_THROW_ON_ERROR);
$verified = Client::verifyOfflineProof($input['proof'], $input['publicKey']);
$parts = explode('.', $input['proof']);
$tamperedPayload = rtrim(strtr(base64_encode(json_encode(['entitled' => true, 'features' => ['sync-limit' => 99999]])), '+/', '-_'), '=');
$tampered = Client::verifyOfflineProof($tamperedPayload . '.' . $parts[1], $input['publicKey']);

$client = new Client(
    $input['baseUrl'],
    $input['tenant'],
    $input['product'],
    'https://shop.example.org',
    'wp-site-install-uuid-0001',
    $input['publicKey'],
    null,
    null,
    true
);
$client->setOfflineProof($input['proof']);

echo json_encode([
    'verified' => $verified,
    'expired' => Client::verifyOfflineProof($input['proof'], $input['publicKey'], $verified['paidThrough']),
    'tampered' => $tampered,
    'hasMultisite' => $client->hasFeature('wp-multisite'),
    'syncLimit' => $client->featureValue('sync-limit'),
    'hasMissing' => $client->hasFeature('nonexistent'),
], JSON_THROW_ON_ERROR);
`;

  const phpOutput = execFileSync("php", ["-r", phpCode], {
    input: JSON.stringify({
      proof: activateRes.body.entitlementProof,
      publicKey: keyRes.body.publicKey,
      baseUrl: f.baseUrl,
      tenant: tenantSlug,
      product: "acme-wp-plugin",
    }),
    encoding: "utf8",
  });
  const parsedPhp = JSON.parse(phpOutput) as {
    verified: {
      entitled: boolean;
      product: string;
      features: Record<string, boolean | number | string>;
    } | null;
    tampered: unknown;
    expired: unknown;
    hasMultisite: boolean;
    syncLimit: number;
    hasMissing: boolean;
  };
  assert.ok(parsedPhp.verified, "PHP Client::verifyOfflineProof must accept server Ed25519 proof");
  assert.equal(parsedPhp.verified.entitled, true);
  assert.equal(parsedPhp.verified.product, "acme-wp-plugin");
  assert.deepEqual(parsedPhp.verified.features, {
    "wp-multisite": true,
    "sync-limit": 250,
  });
  assert.equal(parsedPhp.tampered, null);
  assert.equal(parsedPhp.expired, null);
  assert.equal(parsedPhp.hasMultisite, true);
  assert.equal(parsedPhp.syncLimit, 250);
  assert.equal(parsedPhp.hasMissing, false);
});

test("Scenario C: Affiliates full E2E (local/purchase + checkout forwarding + approval/payout + clawback + CSV)", async (t) => {
  const f = await createLiveFixture(t, { stubCheckout: true });
  const sellerKey = await f.seedTenantApiKey();

  // Configure two products so we can verify product-scoped code validation too.
  const prodARes = await httpJson<{
    product: { id: string };
    plans: Array<{ id: string }>;
  }>(`${f.baseUrl}${sellerPrefix}/products`, {
    method: "POST",
    headers: { ...sellerKey, "content-type": "application/json" },
    body: JSON.stringify({
      slug: "pro-suite",
      name: "Pro Suite",
      framework: "generic",
      plans: [{ name: "Annual", siteAllowance: 5, priceId: "price_local_5" }],
    }),
  });
  assert.equal(prodARes.status, 200, prodARes.raw);
  const productAId = prodARes.body.product.id;
  const planAId = prodARes.body.plans[0]!.id;

  const prodBRes = await httpJson<{
    product: { id: string };
    plans: Array<{ id: string }>;
  }>(`${f.baseUrl}${sellerPrefix}/products`, {
    method: "POST",
    headers: { ...sellerKey, "content-type": "application/json" },
    body: JSON.stringify({
      slug: "other-tool",
      name: "Other Tool",
      framework: "generic",
      plans: [{ name: "Annual", siteAllowance: 1, priceId: "price_local_1" }],
    }),
  });
  assert.equal(prodBRes.status, 200, prodBRes.raw);
  const planBId = prodBRes.body.plans[0]!.id;

  // 1. Create affiliate + code DOUBLESHARP20 with linked promotionCode.
  const affRes = await httpJson<{ affiliate: { id: string } }>(
    `${f.baseUrl}${sellerPrefix}/affiliates`,
    {
      method: "POST",
      headers: { ...sellerKey, "content-type": "application/json" },
      body: JSON.stringify({
        name: "DoubleSharp Creator",
        email: "creator@doublesharp.test",
        commissionType: "percent",
        commissionValue: 2000, // 20%
        holdDays: 7,
      }),
    },
  );
  assert.equal(affRes.status, 200, affRes.raw);
  const affiliateId = affRes.body.affiliate.id;

  const codeRes = await httpJson<{ code: { id: string; code: string } }>(
    `${f.baseUrl}${sellerPrefix}/affiliate-codes`,
    {
      method: "POST",
      headers: { ...sellerKey, "content-type": "application/json" },
      body: JSON.stringify({
        affiliateId,
        code: "DOUBLESHARP20",
        productId: productAId,
        promotionCode: "BF30",
      }),
    },
  );
  assert.equal(codeRes.status, 200, codeRes.raw);
  assert.equal(codeRes.body.code.code, "DOUBLESHARP20");

  // Track referral click -> increments clicks and returns zero PII.
  const referralRes = await httpJson<Record<string, unknown>>(
    `${f.baseUrl}${tenantApiPrefix}/referrals/DOUBLESHARP20`,
  );
  assert.equal(referralRes.status, 200, referralRes.raw);
  assert.deepEqual(referralRes.body, {
    code: "DOUBLESHARP20",
    productId: productAId,
    promotionCode: "BF30",
  });
  assert.equal("email" in referralRes.body, false);
  assert.equal("affiliateName" in referralRes.body, false);
  assert.equal("affiliateId" in referralRes.body, false);

  const listAffRes = await httpJson<{
    codes: Array<{ code: string; clicks: number }>;
    summaries: Record<string, { totalClicks: number }>;
  }>(`${f.baseUrl}${sellerPrefix}/affiliates`, { headers: sellerKey });
  assert.equal(listAffRes.status, 200, listAffRes.raw);
  assert.equal(listAffRes.body.codes[0]!.clicks, 1);
  assert.equal(listAffRes.body.summaries[affiliateId]!.totalClicks, 1);

  // 2. Run POST /local/purchase with affiliateCode: "DOUBLESHARP20" -> verifies commission accrued.
  const sub1 = `sub_local_aff_1_${randomUUID().slice(0, 8)}`;
  const purchase1 = await httpJson<{
    ok: boolean;
    commission: { id: string; commission_minor: number; status: string };
  }>(`${f.baseUrl}${sellerPrefix}/local/purchase`, {
    method: "POST",
    headers: { ...sellerKey, "content-type": "application/json" },
    body: JSON.stringify({
      planId: planAId,
      email: "buyer1@example.test",
      subscriptionId: sub1,
      affiliateCode: "DOUBLESHARP20",
    }),
  });
  assert.equal(purchase1.status, 200, purchase1.raw);
  assert.equal(purchase1.body.commission.commission_minor, 2000);
  assert.equal(purchase1.body.commission.status, "pending");

  const commList1 = await httpJson<{
    commissions: Array<{
      id: string;
      code: string;
      order_reference: string;
      commission_minor: number;
      status: string;
    }>;
  }>(`${f.baseUrl}${sellerPrefix}/affiliate-commissions`, { headers: sellerKey });
  assert.equal(commList1.status, 200, commList1.raw);
  assert.equal(commList1.body.commissions.length, 1);
  assert.equal(commList1.body.commissions[0]!.code, "DOUBLESHARP20");
  assert.equal(commList1.body.commissions[0]!.order_reference, `in_${sub1}`);

  // 3. Verify POST /checkout with affiliateCode:
  //    (a) when allow_promotion_codes = 0, does not auto-apply promotionCode (avoids 409 promotions_disabled)
  const checkoutNoPromo = await httpJson<{ url: string }>(
    `${f.baseUrl}${tenantApiPrefix}/checkout`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: f.baseUrl },
      body: JSON.stringify({
        planId: planAId,
        email: "checkout-buyer@example.test",
        affiliateCode: "DOUBLESHARP20",
      }),
    },
  );
  assert.equal(checkoutNoPromo.status, 200, checkoutNoPromo.raw);
  assert.equal(f.checkoutCalls.length, 1);
  assert.equal(f.checkoutCalls[0]!.promotionCode, undefined);
  assert.equal(f.checkoutCalls[0]!.affiliateCode, "DOUBLESHARP20");

  //    (b) when allow_promotion_codes = 1, resolves code & forwards linked promotion_code ("BF30")
  await f.db("tenants").where({ id: "primary" }).update({ allow_promotion_codes: 1 });
  const checkoutOk = await httpJson<{ url: string }>(
    `${f.baseUrl}${tenantApiPrefix}/checkout`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: f.baseUrl },
      body: JSON.stringify({
        planId: planAId,
        email: "checkout-buyer@example.test",
        affiliateCode: "DOUBLESHARP20",
      }),
    },
  );
  assert.equal(checkoutOk.status, 200, checkoutOk.raw);
  assert.equal(f.checkoutCalls.length, 2);
  assert.equal(f.checkoutCalls[1]!.promotionCode, "BF30");
  assert.equal(f.checkoutCalls[1]!.affiliateCode, "DOUBLESHARP20");
  assert.equal(f.checkoutCalls[1]!.planId, planAId);

  // Verify wrong-product affiliate code is rejected with 409 and unknown code with 404.
  const checkoutMismatch = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${tenantApiPrefix}/checkout`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: f.baseUrl },
      body: JSON.stringify({
        planId: planBId,
        email: "checkout-buyer@example.test",
        affiliateCode: "DOUBLESHARP20",
      }),
    },
  );
  assert.equal(checkoutMismatch.status, 409, checkoutMismatch.raw);
  assert.equal(
    checkoutMismatch.body.error.code,
    "affiliate_code_product_mismatch",
  );

  const checkoutMissing = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${tenantApiPrefix}/checkout`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: f.baseUrl },
      body: JSON.stringify({
        planId: planAId,
        email: "checkout-buyer@example.test",
        affiliateCode: "DOESNOTEXIST",
      }),
    },
  );
  assert.equal(checkoutMissing.status, 404, checkoutMissing.raw);
  assert.equal(checkoutMissing.body.error.code, "affiliate_code_not_found");

  // 4. Mature & approve commission, mark paid, export CSV, and verify refund clawback.
  await f.db("affiliate_commissions")
    .where({ id: purchase1.body.commission.id })
    .update({ available_at: Date.now() - 1000 });

  const approveRes = await httpJson<{ approvedCount: number }>(
    `${f.baseUrl}${sellerPrefix}/affiliate-commissions/approve`,
    { method: "POST", headers: sellerKey },
  );
  assert.equal(approveRes.status, 200, approveRes.raw);
  assert.equal(approveRes.body.approvedCount, 1);

  const payRes = await httpJson<{
    commission: { id: string; status: string; paid_at: number };
  }>(
    `${f.baseUrl}${sellerPrefix}/affiliate-commissions/${purchase1.body.commission.id}/pay`,
    { method: "POST", headers: sellerKey },
  );
  assert.equal(payRes.status, 200, payRes.raw);
  assert.equal(payRes.body.commission.status, "paid");
  assert.ok(Number(payRes.body.commission.paid_at) > 0);

  // Create a second purchase and claw it back via Affiliates.reverseCommission.
  const sub2 = `sub_local_aff_2_${randomUUID().slice(0, 8)}`;
  const purchase2 = await httpJson<{
    commission: { id: string };
  }>(`${f.baseUrl}${sellerPrefix}/local/purchase`, {
    method: "POST",
    headers: { ...sellerKey, "content-type": "application/json" },
    body: JSON.stringify({
      planId: planAId,
      email: "buyer2@example.test",
      subscriptionId: sub2,
      affiliateCode: "DOUBLESHARP20",
    }),
  });
  assert.equal(purchase2.status, 200, purchase2.raw);

  const reversed = await new Affiliates(f.db, "primary").reverseCommission(
    `in_${sub2}`,
  );
  assert.ok(reversed);
  assert.equal(reversed.status, "reversed");
  assert.ok(reversed.reversed_at);

  // Export CSV and verify both paid and reversed commissions appear cleanly.
  const csvRes = await fetch(
    `${f.baseUrl}${sellerPrefix}/affiliate-commissions/export`,
    { headers: sellerKey },
  );
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get("content-type") ?? "", /^text\/csv/);
  const csvText = await csvRes.text();
  const lines = csvText.trim().split("\r\n");
  assert.equal(lines.length, 3);
  assert.ok(lines[0]!.startsWith("commission_id,affiliate_id,affiliate_name"));
  assert.ok(csvText.includes(`in_${sub1},usd,10000,2000,paid`));
  assert.ok(csvText.includes(`in_${sub2},usd,10000,2000,reversed`));
});

test("Scenario D: Publisher teams & live RBAC enforcement", async (t) => {
  const f = await createLiveFixture(t);

  // 1. Owner signs in and owns primary tenant.
  const ownerEmail = "owner@example.test";
  const owner = await f.signInSeller(ownerEmail);
  await f.assignOwner(ownerEmail);

  // Seed a product and an initial release so RBAC checks hit real resources.
  const productRes = await httpJson<{
    product: { id: string; slug: string };
    plans: Array<{ id: string }>;
  }>(`${f.baseUrl}${sellerPrefix}/products`, {
    method: "POST",
    headers: { ...sessionHeaders(owner), "content-type": "application/json" },
    body: JSON.stringify({
      slug: "team-app",
      name: "Team App",
      framework: "generic",
      plans: [{ name: "Standard", siteAllowance: 2, priceId: "price_local_5" }],
    }),
  });
  assert.equal(productRes.status, 200, productRes.raw);
  const productId = productRes.body.product.id;

  // Owner invites release_manager, support, and viewer.
  const invites = [
    { email: "release@example.test", role: "release_manager" },
    { email: "support@example.test", role: "support" },
    { email: "viewer@example.test", role: "viewer" },
  ] as const;

  for (const invite of invites) {
    const invRes = await httpJson<{
      invitation: { id: string; email: string; role: string };
      inviteToken?: string;
    }>(`${f.baseUrl}${sellerPrefix}/team/invitations`, {
      method: "POST",
      headers: { ...sessionHeaders(owner), "content-type": "application/json" },
      body: JSON.stringify(invite),
    });
    assert.equal(invRes.status, 200, invRes.raw);
    assert.equal(invRes.body.invitation.email, invite.email);
    assert.equal(invRes.body.invitation.role, invite.role);
    assert.equal(invRes.body.inviteToken, undefined);
  }

  // 2. Extract invite tokens from platform_emails (using unseal), sign each user in, and accept.
  const inviteRows = await f.db("platform_emails")
    .where({ kind: "team_invitation" })
    .select("payload");
  const tokenByEmail = new Map<string, string>();
  for (const row of inviteRows) {
    const msg = unseal<Message>(row.payload, f.config.secret);
    const match = /#team-invite=([A-Za-z0-9_-]+)/.exec(msg.text);
    assert.ok(match, `Missing team invite token for ${msg.to}`);
    tokenByEmail.set(msg.to.toLowerCase(), match[1]!);
  }

  const sessions = new Map<string, HttpSession>();
  for (const invite of invites) {
    const session = await f.signInSeller(invite.email);
    const acceptRes = await httpJson<{ tenantId: string; role: string }>(
      `${f.baseUrl}/api/v1/platform/invitations/accept`,
      {
        method: "POST",
        headers: {
          ...sessionHeaders(session),
          "content-type": "application/json",
        },
        body: JSON.stringify({ token: tokenByEmail.get(invite.email)! }),
      },
    );
    assert.equal(acceptRes.status, 200, acceptRes.raw);
    assert.equal(acceptRes.body.tenantId, "primary");
    assert.equal(acceptRes.body.role, invite.role);

    // 3. Verify each user sees the primary workspace in GET /api/v1/platform/me.
    const meRes = await httpJson<{
      tenants: Array<{ id: string; slug: string; role: string }>;
    }>(`${f.baseUrl}/api/v1/platform/me`, {
      headers: { cookie: session.cookie },
    });
    assert.equal(meRes.status, 200, meRes.raw);
    assert.equal(meRes.body.tenants.find((t) => t.id === "primary")?.role, invite.role);
    assert.ok(
      meRes.body.tenants.some((tenant) => tenant.slug === tenantSlug),
      `${invite.email} should see primary workspace in /api/v1/platform/me`,
    );
    sessions.set(invite.role, session);
  }

  const releaseMgr = sessions.get("release_manager")!;
  const support = sessions.get("support")!;
  const viewer = sessions.get("viewer")!;

  // 4a. Viewer RBAC checks.
  const viewerOverview = await httpJson(`${f.baseUrl}${sellerPrefix}/overview`, {
    headers: { cookie: viewer.cookie },
  });
  assert.equal(viewerOverview.status, 200, viewerOverview.raw);

  const viewerTeam = await httpJson<{ members: Array<{ email: string }> }>(
    `${f.baseUrl}${sellerPrefix}/team`,
    { headers: { cookie: viewer.cookie } },
  );
  assert.equal(viewerTeam.status, 200, viewerTeam.raw);
  assert.equal(viewerTeam.body.members.length, 4);

  const viewerCreateProduct = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${sellerPrefix}/products`,
    {
      method: "POST",
      headers: { ...sessionHeaders(viewer), "content-type": "application/json" },
      body: JSON.stringify({
        slug: "viewer-denied",
        name: "Viewer Denied",
        plans: [],
      }),
    },
  );
  assert.equal(viewerCreateProduct.status, 403, viewerCreateProduct.raw);
  assert.equal(viewerCreateProduct.body.error.code, "role_denied");

  const viewerKeys = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${sellerPrefix}/keys`,
    { headers: { cookie: viewer.cookie } },
  );
  assert.equal(viewerKeys.status, 403, viewerKeys.raw);
  assert.equal(viewerKeys.body.error.code, "role_denied");

  const viewerInvite = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${sellerPrefix}/team/invitations`,
    {
      method: "POST",
      headers: { ...sessionHeaders(viewer), "content-type": "application/json" },
      body: JSON.stringify({ email: "blocked@example.test", role: "viewer" }),
    },
  );
  assert.equal(viewerInvite.status, 403, viewerInvite.raw);
  assert.equal(viewerInvite.body.error.code, "role_denied");

  // 4b. Release manager CAN publish releases (with fresh hardware reauth) & update rollout.
  const publishPath = `${sellerPrefix}/assets/team-app/1.0.0`;
  const verifiedReleaseHeaders = await hardwareHeaders(
    f,
    sessionHeaders(releaseMgr),
    publishPath,
    "release_publish",
  );
  const artifactBytes = Buffer.from("team-app-v1.0.0-artifact");
  const publishMeta = Buffer.from(
    JSON.stringify({
      target: "any",
      filename: "team-app-1.0.0.bin",
      changelog: "Team release",
      channel: "mainline",
      rolloutPercent: 50,
    }),
  ).toString("base64url");
  const releasePublishRes = await httpJson<{ release: { id: string } }>(
    `${f.baseUrl}${publishPath}`,
    {
      method: "POST",
      headers: {
        ...verifiedReleaseHeaders,
        "content-type": "application/octet-stream",
        "content-length": String(artifactBytes.length),
        "x-release-metadata": publishMeta,
      },
      body: new Uint8Array(artifactBytes),
    },
  );
  assert.equal(releasePublishRes.status, 200, releasePublishRes.raw);
  const releaseId = releasePublishRes.body.release.id;

  const rmRolloutRes = await httpJson<{ rollout_percent: number }>(
    `${f.baseUrl}${sellerPrefix}/releases/${releaseId}/rollout`,
    {
      method: "PATCH",
      headers: {
        ...sessionHeaders(releaseMgr),
        "content-type": "application/json",
      },
      body: JSON.stringify({ rolloutPercent: 100 }),
    },
  );
  assert.equal(rmRolloutRes.status, 200, rmRolloutRes.raw);
  assert.equal(Number(rmRolloutRes.body.rollout_percent), 100);

  // 4c. Support CAN issue complimentary licenses & override license features, CANNOT update rollout.
  const compRes = await httpJson<{ id: string; customerId: string; emailQueued: boolean }>(
    `${f.baseUrl}${sellerPrefix}/licenses/complimentary`,
    {
      method: "POST",
      headers: { ...sessionHeaders(support), "content-type": "application/json" },
      body: JSON.stringify({
        productId,
        email: "vip@example.test",
        siteAllowance: 2,
        expiresAt: Date.now() + 90 * 86400000,
        note: "Support grant",
        requestId: randomUUID(),
        confirm: true,
      }),
    },
  );
  assert.equal(compRes.status, 200, compRes.raw);
  const supportLicenseId = compRes.body.id;

  const supportFeaturesRes = await httpJson(
    `${f.baseUrl}${sellerPrefix}/licenses/${supportLicenseId}/features`,
    {
      method: "PATCH",
      headers: { ...sessionHeaders(support), "content-type": "application/json" },
      body: JSON.stringify({ features: { "vip-tier": true } }),
    },
  );
  assert.equal(supportFeaturesRes.status, 200, supportFeaturesRes.raw);

  const supportRolloutRes = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${sellerPrefix}/releases/${releaseId}/rollout`,
    {
      method: "PATCH",
      headers: { ...sessionHeaders(support), "content-type": "application/json" },
      body: JSON.stringify({ rolloutPaused: true }),
    },
  );
  assert.equal(supportRolloutRes.status, 403, supportRolloutRes.raw);
  assert.equal(supportRolloutRes.body.error.code, "role_denied");

  // 4d. Release manager CANNOT revoke licenses and CANNOT view API keys.
  const rmRevokeRes = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${sellerPrefix}/licenses/${supportLicenseId}/revoke`,
    {
      method: "POST",
      headers: {
        ...sessionHeaders(releaseMgr),
        "content-type": "application/json",
      },
      body: JSON.stringify({ revoked: true }),
    },
  );
  assert.equal(rmRevokeRes.status, 403, rmRevokeRes.raw);
  assert.equal(rmRevokeRes.body.error.code, "role_denied");

  const rmKeysRes = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${sellerPrefix}/keys`,
    { headers: { cookie: releaseMgr.cookie } },
  );
  assert.equal(rmKeysRes.status, 403, rmKeysRes.raw);
  assert.equal(rmKeysRes.body.error.code, "role_denied");

  // 5. Member self-removal succeeds; sole owner removal is blocked by last_owner_required.
  const viewerLeaveRes = await httpJson<{ ok: boolean }>(
    `${f.baseUrl}${sellerPrefix}/team/members/${viewer.userId}`,
    {
      method: "DELETE",
      headers: sessionHeaders(viewer),
    },
  );
  assert.equal(viewerLeaveRes.status, 200, viewerLeaveRes.raw);
  assert.equal(viewerLeaveRes.body.ok, true);

  const viewerAfterLeave = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${sellerPrefix}/overview`,
    { headers: { cookie: viewer.cookie } },
  );
  assert.equal(viewerAfterLeave.status, 403, viewerAfterLeave.raw);
  assert.equal(viewerAfterLeave.body.error.code, "tenant_denied");

  const ownerSelfRemove = await httpJson<{ error: { code: string } }>(
    `${f.baseUrl}${sellerPrefix}/team/members/${owner.userId}`,
    {
      method: "DELETE",
      headers: sessionHeaders(owner),
    },
  );
  assert.equal(ownerSelfRemove.status, 409, ownerSelfRemove.raw);
  assert.equal(ownerSelfRemove.body.error.code, "last_owner_required");
});
