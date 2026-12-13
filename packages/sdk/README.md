# `@entitle/sdk`

Official zero-dependency TypeScript/JavaScript SDK for [Entitle](https://entitle.doublesharp.com) licensing, release channels, keyless device/browser pairing, SHA-256 verified downloads, and offline Ed25519 entitlement proofs.

## Testing from a checkout

Use Node.js 22 or later. After installing the workspace dependencies, run
`pnpm --filter @entitle/sdk pack` to build JavaScript and type declarations.
Install the resulting tarball in your app with `npm install /path/to/entitle-sdk-0.1.0.tgz`.

## Quickstart

```ts
import {
  EntitleClient,
  FileStorage,
  createPkcePair,
  verifyOfflineProof,
} from "@entitle/sdk";

const client = new EntitleClient({
  apiBaseUrl: "https://licenses.example.com",
  tenant: "acme",
  product: "studio-cli",
  installationId: "550e8400-e29b-41d4-a716-446655440000",
  installationLabel: "Build Laptop",
  storage: new FileStorage("./.entitle-state.json"),
  publicKeyPem: process.env.ENTITLE_PUBLIC_KEY_PEM,
});

// Hydrate previously persisted token & offline proof on startup:
await client.loadState();

// 1. Activate with a license key (key is never stored locally)
await client.activate("DE-YOUR-LICENSE-KEY");

// 2. Switch release channels ("mainline" | "beta" | "dev" | "nightly" | "lts")
await client.setChannel("nightly", "1.4.0");

// 3. Check for updates & download with origin + SHA-256 verification
const update = await client.checkUpdate({
  target: "darwin-arm64",
  currentVersion: "1.4.0",
  channel: "nightly",
});

if (update && "assets" in update && update.assets[0]) {
  const asset = update.assets[0];
  const bytes = await client.downloadVerified(asset.url, asset.sha256);
  // Install verified artifact, then report rollout telemetry:
  if (update.releaseId) {
    await client.reportInstall({
      releaseId: update.releaseId,
      status: "succeeded",
      fromVersion: "1.4.0",
    });
  }
}

// 4. Evaluate offline feature entitlements (zero network round-trip)
if (client.hasFeature("cloud-sync")) {
  const maxWorkspaces = client.featureValue("max-workspaces");
  console.log("Cloud sync enabled, limit:", maxWorkspaces);
}
```

## Local state

Keep the same installation ID across restarts. The SDK separates saved activations by server, tenant, product and installation ID. Clients upgrading from a cache that omitted the installation ID need to activate once more. Cached grants expire at `paidThrough` even if the service is offline. A later status check can restore access after renewal.

## Keyless Device & Browser Pairing

```ts
const pkce = createPkcePair();
const pairing = await client.startDevicePairing("browser", pkce.codeChallenge);
console.log(`Visit ${pairing.verificationUrl} and enter code ${pairing.userCode}`);

// Poll until the customer approves; token and offline proof are persisted automatically:
const exchanged = await client.pollDevicePairing(
  pairing.deviceCode,
  pkce.codeVerifier,
);
```

## Standalone Offline Proof Verification

```ts
const payload = verifyOfflineProof(proofToken, tenantPublicKeyPem);
if (payload && payload.entitled !== false) {
  console.log(payload.features);
}
```
