import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
} from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  EntitleApiError,
  EntitleClient,
  FileStorage,
  MemoryStorage,
  createPkcePair,
  verifyOfflineProof,
} from "../src/index.ts";

function makeEd25519KeyPair() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function signProof(
  payload: Record<string, unknown>,
  privateKeyPem: string,
  mode: "b64" | "raw" = "b64",
): string {
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const payloadB64 = payloadBytes.toString("base64url");
  const data =
    mode === "b64" ? Buffer.from(payloadB64, "utf8") : payloadBytes;
  const sig = cryptoSign(null, data, privateKeyPem).toString("base64url");
  return `${payloadB64}.${sig}`;
}

test("createPkcePair produces valid RFC 7636 S256 verifier and challenge", () => {
  const pair1 = createPkcePair();
  const pair2 = createPkcePair();

  assert.match(pair1.codeVerifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pair1.codeChallenge, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(pair1.codeVerifier, pair2.codeVerifier);

  const expectedChallenge = createHash("sha256")
    .update(pair1.codeVerifier, "utf8")
    .digest("base64url");
  assert.equal(pair1.codeChallenge, expectedChallenge);
});

test("verifyOfflineProof verifies Ed25519 proofs and rejects tampering, wrong keys, and expiry", () => {
  const keys = makeEd25519KeyPair();
  const otherKeys = makeEd25519KeyPair();
  const futureExp = Date.now() + 60_000;

  const payload = {
    v: 1,
    tenant: "acme",
    product: "studio",
    licenseId: "lic-1",
    entitled: true,
    features: { pro: true, maxSites: 10, tier: "agency" },
    exp: futureExp,
  };

  // Both compact base64url-signed and raw-JSON-signed proofs verify cleanly.
  const b64Proof = signProof(payload, keys.privateKey, "b64");
  const rawProof = signProof(payload, keys.privateKey, "raw");

  assert.deepEqual(
    verifyOfflineProof(b64Proof, keys.publicKey)?.features,
    payload.features,
  );
  assert.deepEqual(
    verifyOfflineProof(rawProof, keys.publicKey)?.features,
    payload.features,
  );

  // Tampered payload rejected.
  const [, sigPart] = b64Proof.split(".");
  const tamperedPayload = Buffer.from(
    JSON.stringify({ ...payload, features: { pro: true, maxSites: 9999 } }),
    "utf8",
  ).toString("base64url");
  assert.equal(
    verifyOfflineProof(`${tamperedPayload}.${sigPart}`, keys.publicKey),
    null,
  );

  // Tampered signature rejected.
  const [payloadPart] = b64Proof.split(".");
  const tamperedSig =
    (sigPart![0] === "A" ? "B" : "A") + sigPart!.slice(1);
  assert.equal(
    verifyOfflineProof(`${payloadPart}.${tamperedSig}`, keys.publicKey),
    null,
  );

  // Wrong public key rejected.
  assert.equal(verifyOfflineProof(b64Proof, otherKeys.publicKey), null);

  // Malformed tokens rejected.
  assert.equal(verifyOfflineProof("not-a-proof", keys.publicKey), null);
  assert.equal(verifyOfflineProof("a.b.c", keys.publicKey), null);
  assert.equal(verifyOfflineProof("", keys.publicKey), null);

  // Expired proof rejected (both ms and seconds epochs).
  const expiredMs = signProof(
    { ...payload, exp: Date.now() - 1000 },
    keys.privateKey,
  );
  assert.equal(verifyOfflineProof(expiredMs, keys.publicKey), null);

  const expiredSec = signProof(
    { ...payload, exp: Math.floor(Date.now() / 1000) - 10 },
    keys.privateKey,
  );
  assert.equal(verifyOfflineProof(expiredSec, keys.publicKey), null);

  // Valid seconds-based exp accepted.
  const validSec = signProof(
    { ...payload, exp: Math.floor(Date.now() / 1000) + 300 },
    keys.privateKey,
  );
  assert.equal(verifyOfflineProof(validSec, keys.publicKey)?.licenseId, "lic-1");
});

test("EntitleClient full lifecycle: activate, status, setChannel, checkUpdate, downloadVerified, reportInstall, deactivate", async () => {
  const keys = makeEd25519KeyPair();
  const proof = signProof(
    {
      tenant: "acme",
      product: "studio",
      entitled: true,
      features: { pro: true, seats: 5, planName: "team", disabledFlag: false },
      exp: Date.now() + 3600_000,
    },
    keys.privateKey,
  );
  const artifactBytes = Buffer.from("verified-release-archive-bytes", "utf8");
  const artifactSha256 = createHash("sha256")
    .update(artifactBytes)
    .digest("hex");

  const calls: Array<{
    url: string;
    method: string;
    auth: string | null;
    body: unknown;
  }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    calls.push({
      url,
      method,
      auth: headers.get("authorization"),
      body: bodyText ? JSON.parse(bodyText) : undefined,
    });

    if (url.endsWith("/activate") && method === "POST") {
      return Response.json({
        token: "tok_abc123",
        licenseId: "lic-42",
        installationId: "inst-12345678",
        siteAllowance: 3,
        paidThrough: Date.now() + 86400_000,
        entitlementProof: proof,
        features: { pro: true, seats: 5 },
      });
    }
    if (url.endsWith("/activation") && method === "GET") {
      return Response.json({
        licenseId: "lic-42",
        installationId: "inst-12345678",
        siteAllowance: 3,
        paidThrough: Date.now() + 86400_000,
        entitled: true,
        billingStatus: "active",
        channel: "nightly",
        entitlementProof: proof,
      });
    }
    if (url.endsWith("/activation/channel") && method === "PATCH") {
      return Response.json({
        channel: "nightly",
        currentVersion: "1.2.0",
        ok: true,
      });
    }
    if (
      url.includes("/updates/generic/studio/darwin-arm64") &&
      url.includes("currentVersion=2.0.0")
    ) {
      return new Response(null, { status: 204 });
    }
    if (url.includes("/updates/generic/studio/darwin-arm64")) {
      return Response.json({
        releaseId: "rel-99",
        version: "2.0.0-nightly.1",
        channel: "nightly",
        notes: "Nightly build",
        publishedAt: "2026-12-12T00:00:00.000Z",
        assets: [
          {
            target: "darwin-arm64",
            filename: "studio-2.0.0.tar.gz",
            size: artifactBytes.length,
            sha256: artifactSha256,
            sha512: "deadbeef",
            signature: null,
            minSystemVersion: null,
            url: "https://licenses.example.com/api/v1/tenants/acme/packages/studio/assets/asset-1/studio-2.0.0.tar.gz",
          },
        ],
      });
    }
    if (url.includes("/updates/studio?channel=beta")) {
      return Response.json({
        name: "Studio",
        slug: "studio",
        version: "2.0.0-beta.1",
        download_url:
          "https://licenses.example.com/api/v1/tenants/acme/packages/rel-wp-1",
        requires: "6.4",
        requires_php: "8.1",
        sha256: artifactSha256,
      });
    }
    if (
      url ===
      "https://licenses.example.com/api/v1/tenants/acme/packages/studio/assets/asset-1/studio-2.0.0.tar.gz"
    ) {
      return new Response(artifactBytes, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (url.endsWith("/updates/report") && method === "POST") {
      return Response.json({ ok: true, id: "rep-1" });
    }
    if (url.endsWith("/deactivate") && method === "POST") {
      return Response.json({ ok: true });
    }
    return Response.json(
      {
        error: {
          code: "not_found",
          message: "Not found.",
          requestId: "req-404",
        },
      },
      { status: 404 },
    );
  };

  const storage = new MemoryStorage();
  const client = new EntitleClient({
    apiBaseUrl: "https://licenses.example.com",
    tenant: "acme",
    product: "studio",
    installationId: "inst-12345678",
    installationLabel: "Test Mac",
    storage,
    publicKeyPem: keys.publicKey,
    fetch: mockFetch,
  });

  // Before activation, offline feature checks return false/undefined.
  assert.equal(client.hasFeature("pro"), false);
  assert.equal(client.featureValue("seats"), undefined);

  const activation = await client.activate("DE-SECRET-KEY");
  assert.equal(activation.token, "tok_abc123");
  assert.equal(client.hasFeature("pro"), true);
  assert.equal(client.hasFeature("disabledFlag"), false);
  assert.equal(client.hasFeature("missing"), false);
  assert.equal(client.featureValue("seats"), 5);
  assert.equal(client.featureValue("planName"), "team");

  const channelRes = await client.setChannel("nightly", "1.2.0");
  assert.equal(channelRes.channel, "nightly");

  const statusRes = await client.status();
  assert.equal(statusRes.entitled, true);
  assert.equal(statusRes.channel, "nightly");

  const genericUpdate = await client.checkUpdate({
    target: "darwin-arm64",
    currentVersion: "1.2.0",
    channel: "nightly",
  });
  assert.ok(genericUpdate && "assets" in genericUpdate);
  assert.equal(genericUpdate.version, "2.0.0-nightly.1");

  // 204 returns null.
  const noUpdate = await client.checkUpdate({
    target: "darwin-arm64",
    currentVersion: "2.0.0",
    channel: "nightly",
  });
  assert.equal(noUpdate, null);

  // WordPress feed option.
  const wpUpdate = await client.checkUpdate({
    framework: "wordpress",
    channel: "beta",
  });
  assert.ok(wpUpdate && "download_url" in wpUpdate);
  assert.equal(wpUpdate.version, "2.0.0-beta.1");

  // Verified download succeeds and returns exact bytes.
  const asset = genericUpdate.assets[0]!;
  const downloaded = await client.downloadVerified(asset.url, asset.sha256);
  assert.deepEqual(Buffer.from(downloaded), artifactBytes);

  // Install telemetry report.
  const reportRes = await client.reportInstall({
    releaseId: "rel-99",
    status: "succeeded",
    fromVersion: "1.2.0",
  });
  assert.equal(reportRes.ok, true);

  // Deactivation clears token and offline features.
  await client.deactivate();
  assert.equal(client.hasFeature("pro"), false);
  await assert.rejects(
    () => client.status(),
    (error: unknown) =>
      error instanceof EntitleApiError && error.code === "not_activated",
  );

  // Ensure auth header was sent on authenticated calls only.
  assert.equal(calls[0]?.auth, null);
  assert.equal(calls[1]?.auth, "Bearer tok_abc123");
});

test("downloadVerified strictly rejects foreign origins, wrong paths, redirects, and SHA-256 mismatches", async () => {
  let fetchCalled: boolean;
  const storage = new MemoryStorage();
  const payloadBytes = Buffer.from("good-bytes", "utf8");
  const goodSha = createHash("sha256").update(payloadBytes).digest("hex");
  const badSha = "0".repeat(64);

  const client = new EntitleClient({
    apiBaseUrl: "https://licenses.example.com",
    tenant: "acme",
    product: "studio",
    installationId: "inst-12345678",
    storage,
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/activate")) {
        return Response.json({
          token: "tok_secret_123",
          licenseId: "lic-1",
          installationId: "inst-12345678",
          siteAllowance: 1,
          paidThrough: Date.now() + 10_000,
        });
      }
      fetchCalled = true;
      if (url.endsWith("/redirect-me")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com/steal" },
        });
      }
      return new Response(payloadBytes, { status: 200 });
    },
  });

  await client.activate("DE-KEY-1");

  const untrustedUrls = [
    "https://evil.example.com/api/v1/tenants/acme/packages/studio/assets/a1/app.zip",
    "http://licenses.example.com/api/v1/tenants/acme/packages/studio/assets/a1/app.zip",
    "https://licenses.example.com/api/v1/tenants/other/packages/studio/assets/a1/app.zip",
    "https://licenses.example.com/api/v1/tenants/acme/packages/other-product/assets/a1/app.zip",
    "https://licenses.example.com/api/v1/tenants/acme/packages/studio/assets/a1/app.zip?x=1",
    "https://licenses.example.com/api/v1/tenants/acme/packages/studio/assets/a1/..%2fsecret",
    "https://user:pass@licenses.example.com/api/v1/tenants/acme/packages/rel-1",
  ];

  for (const url of untrustedUrls) {
    fetchCalled = false;
    await assert.rejects(
      () => client.downloadVerified(url, goodSha),
      (error: unknown) =>
        error instanceof EntitleApiError && error.code === "untrusted_url",
      `Expected untrusted_url for ${url}`,
    );
    assert.equal(fetchCalled, false, `Must never call fetch for ${url}`);
  }

  // Redirect response rejected.
  await assert.rejects(
    () =>
      client.downloadVerified(
        "https://licenses.example.com/api/v1/tenants/acme/packages/redirect-me",
        goodSha,
      ),
    (error: unknown) =>
      error instanceof EntitleApiError && error.code === "redirect_blocked",
  );

  // SHA-256 mismatch rejected.
  await assert.rejects(
    () =>
      client.downloadVerified(
        "https://licenses.example.com/api/v1/tenants/acme/packages/rel-valid",
        badSha,
      ),
    (error: unknown) =>
      error instanceof EntitleApiError && error.code === "checksum_mismatch",
  );
});

test("device & browser pairing persists token and offline proof once approved", async () => {
  const keys = makeEd25519KeyPair();
  const proof = signProof(
    {
      tenant: "acme",
      product: "studio",
      entitled: true,
      features: { keyless: true },
      exp: Date.now() + 60_000,
    },
    keys.privateKey,
  );
  const pkce = createPkcePair();
  let pollAttempt = 0;

  const client = new EntitleClient({
    apiBaseUrl: "https://licenses.example.com",
    tenant: "acme",
    product: "studio",
    installationId: "inst-pair-001",
    publicKeyPem: keys.publicKey,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      if (url.endsWith("/activations/pair/start")) {
        assert.equal(body.kind, "browser");
        assert.equal(body.codeChallenge, pkce.codeChallenge);
        return Response.json({
          deviceCode: "dev-code-123",
          userCode: "ABCD-EFGH",
          verificationUrl: "https://licenses.example.com/t/acme/pair?code=ABCD-EFGH",
          expiresAt: Date.now() + 300_000,
          intervalSeconds: 5,
        });
      }
      if (url.endsWith("/activations/pair/exchange")) {
        assert.equal(body.deviceCode, "dev-code-123");
        assert.equal(body.codeVerifier, pkce.codeVerifier);
        pollAttempt++;
        if (pollAttempt === 1) {
          return Response.json({ status: "pending" });
        }
        return Response.json({
          status: "approved",
          token: "tok_paired_999",
          licenseId: "lic-paired",
          installationId: "inst-pair-001",
          siteAllowance: 2,
          paidThrough: Date.now() + 86400_000,
          entitlementProof: proof,
        });
      }
      if (url.endsWith("/activation")) {
        const auth = new Headers(init?.headers).get("authorization");
        assert.equal(auth, "Bearer tok_paired_999");
        return Response.json({
          licenseId: "lic-paired",
          installationId: "inst-pair-001",
          siteAllowance: 2,
          paidThrough: Date.now() + 86400_000,
          entitled: true,
          billingStatus: "active",
        });
      }
      return new Response("Not found", { status: 404 });
    },
  });

  const started = await client.startDevicePairing("browser", pkce.codeChallenge);
  assert.equal(started.userCode, "ABCD-EFGH");

  const firstPoll = await client.pollDevicePairing(
    started.deviceCode,
    pkce.codeVerifier,
  );
  assert.equal(firstPoll.status, "pending");
  assert.equal(client.hasFeature("keyless"), false);

  const secondPoll = await client.pollDevicePairing(
    started.deviceCode,
    pkce.codeVerifier,
  );
  assert.equal(secondPoll.status, "approved");
  assert.equal(secondPoll.token, "tok_paired_999");
  assert.equal(client.hasFeature("keyless"), true);

  const status = await client.status();
  assert.equal(status.licenseId, "lic-paired");
});

test("EntitleApiError captures status, code, message, and requestId from server errors", async () => {
  const client = new EntitleClient({
    apiBaseUrl: "https://licenses.example.com",
    tenant: "acme",
    product: "studio",
    installationId: "inst-err-001",
    fetch: async () =>
      Response.json(
        {
          error: {
            code: "site_limit",
            message: "The installation allowance has been reached.",
            requestId: "req-xyz-789",
          },
        },
        { status: 409, headers: { "x-request-id": "req-xyz-789" } },
      ),
  });

  await assert.rejects(
    () => client.activate("DE-EXHAUSTED-KEY"),
    (error: unknown) => {
      assert.ok(error instanceof EntitleApiError);
      assert.equal(error.status, 409);
      assert.equal(error.code, "site_limit");
      assert.equal(error.requestId, "req-xyz-789");
      assert.match(error.message, /allowance/);
      return true;
    },
  );
});

test("FileStorage persists credentials and offline entitlement proofs across client restarts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "entitle-sdk-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "nested", "state.json");
  const keys = makeEd25519KeyPair();
  const proof = signProof(
    {
      tenant: "acme",
      product: "studio",
      entitled: true,
      features: { offlineMode: true, limit: 25 },
      exp: Date.now() + 60_000,
    },
    keys.privateKey,
  );

  const storage1 = new FileStorage(filePath);
  const client1 = new EntitleClient({
    apiBaseUrl: "https://licenses.example.com",
    tenant: "acme",
    product: "studio",
    installationId: "inst-file-001",
    storage: storage1,
    publicKeyPem: keys.publicKey,
    fetch: async () =>
      Response.json({
        token: "tok_persisted_555",
        licenseId: "lic-555",
        installationId: "inst-file-001",
        siteAllowance: 5,
        paidThrough: Date.now() + 86400_000,
        entitlementProof: proof,
      }),
  });

  await client1.activate("DE-FILE-KEY");
  const info = await stat(filePath);
  assert.equal(info.mode & 0o777, 0o600);

  // Restart with a brand-new client instance pointing at the same FileStorage.
  const storage2 = new FileStorage(filePath);
  const client2 = new EntitleClient({
    apiBaseUrl: "https://licenses.example.com",
    tenant: "acme",
    product: "studio",
    installationId: "inst-file-001",
    storage: storage2,
    publicKeyPem: keys.publicKey,
    fetch: async () => {
      throw new Error("Network should not be called for offline checks");
    },
  });

  await client2.loadState();
  assert.equal(client2.hasFeature("offlineMode"), true);
  assert.equal(client2.featureValue("limit"), 25);
});

test("cached feature grants expire at paidThrough, including after a restart", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const config = {
    apiBaseUrl: "https://licenses.example.com", tenant: "acme", product: "studio",
    installationId: "desktop-1", storage: new MemoryStorage(),
    fetch: async () => Response.json({
      token: "active_token", features: { pro: true }, paidThrough: now + 1000,
    }),
  };
  const client = new EntitleClient(config);
  await client.activate("DE-LOCAL");
  t.mock.timers.tick(999);
  assert.equal(client.hasFeature("pro"), true);
  t.mock.timers.tick(1);
  assert.equal(client.hasFeature("pro"), false);
  assert.equal(new EntitleClient(config).hasFeature("pro"), false);
});

test("a shared store keeps installations separate and loadState drops removed credentials", async () => {
  const config = {
    apiBaseUrl: "https://licenses.example.com", tenant: "acme", product: "studio",
    installationId: "desktop-1", storage: new MemoryStorage(),
    fetch: async () => Response.json({ token: "active_token", features: { pro: true }, paidThrough: Date.now() + 60000 }),
  };
  const first = new EntitleClient(config);
  await first.activate("DE-LOCAL");
  const other = new EntitleClient({ ...config, installationId: "desktop-2" });
  assert.equal(other.hasFeature("pro"), false);
  await assert.rejects(other.status(), { code: "not_activated" });
  const restarted = new EntitleClient(config);
  assert.equal(restarted.hasFeature("pro"), true);
  await first.deactivate();
  await restarted.loadState();
  assert.equal(restarted.hasFeature("pro"), false);
  await assert.rejects(restarted.status(), { code: "not_activated" });
});

test("revoked activations clear the local cache but an outage preserves it", async () => {
  let revoked = false;
  const config = {
    apiBaseUrl: "https://licenses.example.com", tenant: "acme", product: "studio",
    installationId: "desktop-1", storage: new MemoryStorage(),
    fetch: async (url: string | URL | Request) => String(url).endsWith("/activate")
      ? Response.json({ token: "old_token", features: { pro: true }, paidThrough: Date.now() + 60000 })
      : Response.json({ error: { code: revoked ? "invalid_activation" : "unavailable" } }, { status: revoked ? 401 : 503 }),
  };
  const client = new EntitleClient(config);
  await client.activate("DE-LOCAL");
  await assert.rejects(client.status(), { status: 503 });
  assert.equal(client.hasFeature("pro"), true);
  revoked = true;
  await assert.rejects(client.status(), { code: "invalid_activation" });
  assert.equal(client.hasFeature("pro"), false);
  await assert.rejects(new EntitleClient(config).status(), { code: "not_activated" });
});

test("a late status response cannot restore features after deactivation", async () => {
  const pending = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  const config = {
    apiBaseUrl: "https://licenses.example.com", tenant: "acme", product: "studio",
    installationId: "desktop-1", storage: new MemoryStorage(),
    fetch: async (url: string | URL | Request) => {
      if (String(url).endsWith("/activation")) {
        sent.resolve();
        return pending.promise;
      }
      return Response.json(String(url).endsWith("/deactivate") ? { ok: true } : { token: "active_token" });
    },
  };
  const client = new EntitleClient(config);
  await client.activate("DE-LOCAL");
  const refresh = client.status();
  await sent.promise;
  await client.deactivate();
  pending.resolve(Response.json({ entitled: true, features: { pro: true }, paidThrough: Date.now() + 60000 }));
  const outcome = await refresh.then(() => "applied", (error: EntitleApiError) => error.code);
  assert.equal(client.hasFeature("pro"), false);
  assert.equal(new EntitleClient(config).hasFeature("pro"), false);
  assert.equal(outcome, "activation_changed");
});

test("losing update entitlement drops cached grants but allows renewal without reactivation", async () => {
  const config = {
    apiBaseUrl: "https://licenses.example.com", tenant: "acme", product: "studio",
    installationId: "desktop-1", storage: new MemoryStorage(),
    fetch: async (url: string | URL | Request) => String(url).includes("/updates/")
      ? Response.json({ error: { code: "not_entitled" } }, { status: 403 })
      : Response.json({ token: "renewable_token", entitled: true, features: { pro: true }, paidThrough: Date.now() + 60000 }),
  };
  const client = new EntitleClient(config);
  await client.activate("DE-LOCAL");
  assert.equal(client.hasFeature("pro"), true);
  await assert.rejects(client.checkUpdate(), { code: "not_entitled" });
  const restarted = new EntitleClient(config);
  assert.equal(restarted.hasFeature("pro"), false);
  await restarted.status();
  assert.equal(restarted.hasFeature("pro"), true);
});

test("a negative status response supersedes the old proof even if no replacement is sent", async () => {
  const keys = makeEd25519KeyPair();
  const proof = signProof({ entitled: true, features: { pro: true }, paidThrough: Date.now() + 60000 }, keys.privateKey);
  const client = new EntitleClient({
    apiBaseUrl: "https://licenses.example.com", tenant: "acme", product: "studio",
    installationId: "desktop-1", publicKeyPem: keys.publicKey,
    fetch: async url => Response.json(String(url).endsWith("/activate")
      ? { token: "active_token", entitlementProof: proof }
      : { entitled: false }),
  });
  await client.activate("DE-LOCAL");
  assert.equal(client.hasFeature("pro"), true);
  await client.status();
  assert.equal(client.hasFeature("pro"), false);
});

test("EntitleClient clears features when status returns entitled:false and enforces tenant/installationId proof binding", async () => {
  const keys = makeEd25519KeyPair();
  const wrongTenantProof = signProof(
    {
      tenant: "other-tenant",
      product: "studio",
      installationId: "inst-bind-001",
      entitled: true,
      features: { pro: true },
    },
    keys.privateKey,
  );
  const wrongInstallProof = signProof(
    {
      tenant: "acme",
      product: "studio",
      installationId: "inst-other-999",
      entitled: true,
      features: { pro: true },
    },
    keys.privateKey,
  );

  // Proof binding checks with publicKeyPem configured
  const boundClient = new EntitleClient({
    apiBaseUrl: "https://licenses.example.com",
    tenant: "acme",
    product: "studio",
    installationId: "inst-bind-001",
    publicKeyPem: keys.publicKey,
  });
  await boundClient.setOfflineProof(wrongTenantProof);
  assert.equal(boundClient.hasFeature("pro"), false);
  await boundClient.setOfflineProof(wrongInstallProof);
  assert.equal(boundClient.hasFeature("pro"), false);

  // Without publicKeyPem, status() returning entitled:false clears previously cached features
  let entitled = true;
  const unkeyedClient = new EntitleClient({
    apiBaseUrl: "https://licenses.example.com",
    tenant: "acme",
    product: "studio",
    installationId: "inst-bind-001",
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/activate")) {
        return Response.json({
          token: "tok_unkeyed_1",
          licenseId: "lic-1",
          installationId: "inst-bind-001",
          siteAllowance: 1,
          paidThrough: Date.now() + 86400_000,
          features: { pro: true },
        });
      }
      return Response.json({
        licenseId: "lic-1",
        installationId: "inst-bind-001",
        siteAllowance: 1,
        paidThrough: Date.now() - 1000,
        entitled,
        billingStatus: entitled ? "active" : "revoked",
        features: { pro: true },
      });
    },
  });
  await unkeyedClient.activate("DE-KEY-UNKEYED");
  assert.equal(unkeyedClient.hasFeature("pro"), true);
  entitled = false;
  await unkeyedClient.status();
  assert.equal(unkeyedClient.hasFeature("pro"), false);
});
