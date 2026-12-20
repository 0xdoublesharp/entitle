import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  rm,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import test, { type TestContext } from "node:test";
import type { FastifyRequest } from "fastify";
import { defaultRegionalPolicy } from "../packages/shared/regional-pricing.ts";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { CountryRouting } from "../src/country-routing.ts";
import { createDb, migrate } from "../src/db.ts";
import { InMemoryArtifactStore } from "../src/storage.ts";

const credentials = {
  APP_SECRET: "33".repeat(32),
  OPERATOR_TOKEN: "x".repeat(32),
};
const day = 86400000;
const buyer = { ip: "49.36.0.1" } as FastifyRequest;
async function work(t: TestContext) {
  const root = await mkdtemp("/Volumes/Scratch/entitle/tmp/country-");
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// Tiny IPv6 MMDB. Map 2000::/3 and the lower half of IPv4 to one country.
// The IPv4 subtree starts after 96 zero bits. All other branches miss.
function fixture(country = "IN", built = Date.now()) {
  const tree = Buffer.alloc(97 * 6 + 16);
  for (let i = 0; i <= 96; i++) {
    tree.writeUIntBE(i === 96 ? 113 : i + 1, i * 6, 3);
    tree.writeUIntBE(i === 2 ? 113 : 97, i * 6 + 3, 3);
  }
  const text = (v: string) =>
    Buffer.from(String.fromCharCode(0x40 + v.length) + v);
  const epoch = Buffer.alloc(5);
  epoch[0] = 0xc4;
  epoch.writeUInt32BE(Math.floor(built / 1000), 1);
  return Buffer.concat([
    tree,
    Buffer.of(0xe1),
    text("country"),
    Buffer.of(0xe1),
    text("iso_code"),
    text(country),
    Buffer.from("abcdef4d61784d696e642e636f6d", "hex"),
    Buffer.of(0xe5),
    text("node_count"),
    Buffer.of(0xa1, 97),
    text("record_size"),
    Buffer.of(0xa1, 24),
    text("ip_version"),
    Buffer.of(0xa1, 6),
    text("database_type"),
    text("GeoLite2-Country"),
    text("build_epoch"),
    epoch,
  ]);
}

test("auto prefers configured headers, local ignores them and off disables all sources", async () => {
  const env = {
    ...credentials,
    TRUST_PROXY: "loopback",
    PPP_COUNTRY_HEADER: "CF-IPCountry",
  };
  assert.equal(loadConfig(credentials).pppLocation, "local");
  assert.equal(loadConfig(env).pppLocation, "header");
  assert.throws(
    () => loadConfig({ ...credentials, PPP_LOCATION: "header" }),
    /PPP_COUNTRY_HEADER/,
  );
  assert.throws(() => loadConfig({ ...credentials, PPP_LOCATION: "other" }));
  const config = loadConfig({ ...env, PPP_LOCATION: "off" });
  const disabled = new CountryRouting(config, console);
  assert.equal(await disabled.available(false), false);
  assert.equal(await disabled.lookup(buyer), undefined);
  assert.equal(
    loadConfig({ ...env, PPP_LOCATION: "local" }).pppCountryHeader,
    undefined,
  );
});

test("automatic refresh is lazy, shared, verified, restart-safe and bounded by database age", async (t) => {
  const root = await work(t);
  const config = loadConfig({ ...credentials, WORK_DIR: root });
  const data = fixture();
  let release = data;
  const requests: string[] = [];
  let corrupt = false;
  const warnings: string[] = [];
  const create = () =>
    new CountryRouting(
      config,
      {
        warn: (msg: string) => {
          warnings.push(msg);
        },
      },
      async (url) => {
        requests.push(String(url));
        return String(url).endsWith(".sha256")
          ? new Response(
              createHash("sha256").update(release).digest("hex") +
                "  user-country.mmdb\n",
            )
          : new Response(Uint8Array.from(corrupt ? fixture("BR") : release));
      },
    );
  const first = create();
  assert.equal(await first.available(false), true);
  assert.equal(requests.length, 0);
  const initial = await Promise.all(
    Array.from({ length: 12 }, () => first.lookup(buyer)),
  );
  assert.ok(initial.every((code) => code === undefined));
  await t.waitFor(async () => assert.equal(await first.lookup(buyer), "IN"));
  await first.close();
  assert.equal(requests.length, 2);
  assert.ok(requests.every((url) => !url.includes(buyer.ip)));
  const cache = root + "/user-country.cache";
  const original = await readFile(cache);
  const warm = create();
  assert.equal(await warm.lookup(buyer), "IN");
  assert.equal(requests.length, 2);
  await warm.close();

  const old = new Date(Date.now() - 2 * day);
  await utimes(cache, old, old);
  corrupt = true;
  const retry = create();
  assert.equal(await retry.lookup(buyer), "IN");
  await t.waitFor(() => assert.equal(warnings.length, 1));
  assert.equal(await retry.lookup(buyer), "IN");
  assert.equal(requests.length, 4);
  assert.deepEqual(await readFile(cache), original);
  corrupt = false;
  let now = Date.now() + 3600001;
  t.mock.method(Date, "now", () => now);
  release = fixture("BR", now - day);
  assert.equal(await retry.lookup(buyer), "IN");
  await t.waitFor(() => assert.equal(warnings.length, 2));
  assert.deepEqual(await readFile(cache), original);
  release = fixture("BR", now);
  now += 3600001;
  assert.equal(await retry.lookup(buyer), "IN");
  await t.waitFor(async () => assert.equal(await retry.lookup(buyer), "BR"));
  now += 31 * day;
  assert.equal(await retry.lookup(buyer), undefined);
  await retry.close();
});

test("operator database stays offline, reloads replacements and rejects invalid countries and stale data", async (t) => {
  const path = (await work(t)) + "/country.mmdb";
  const config = loadConfig({ ...credentials, PPP_MMDB_PATH: path });
  let network = 0;
  const routing = new CountryRouting(config, { warn() {} }, async () => {
    network++;
    throw Error("offline");
  });
  t.after(() => routing.close());
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  for (const [data, expected] of [
    [Buffer.from("bad file"), undefined],
    [fixture("BR", time - 31 * day), undefined],
    [fixture("XX"), undefined],
    [fixture("IN"), "IN"],
    [Buffer.from("incomplete"), "IN"],
    [fixture("BR"), "BR"],
  ] as const) {
    time += 3600001;
    await writeFile(path, data);
    assert.equal(await routing.lookup(buyer), expected);
  }
  await truncate(path, 33 * 1024 ** 2);
  time += 3600001;
  assert.equal(await routing.lookup(buyer), "BR");
  const badPointer = fixture();
  badPointer.writeUIntBE(0xffffff, 96 * 6, 3);
  time += 3600001;
  await writeFile(path, badPointer);
  assert.equal(await routing.lookup(buyer), undefined);
  assert.equal(network, 0);
});

test("catalog and checkout resolve the same local country through the trusted proxy chain", async (t) => {
  const root = await work(t);
  const path = root + "/country.mmdb";
  await writeFile(path, fixture());
  const config = loadConfig({
    ...credentials,
    DATA_DIR: root,
    DEPLOYMENT_MODE: "standalone",
    TRUST_PROXY: "loopback",
    PPP_MMDB_PATH: path,
    STRIPE_SECRET_KEY: "sk_test_fixture",
    STRIPE_WEBHOOK_SECRET: "whsec_fixture",
  });
  const db = createDb("sqlite::memory:");
  t.after(() => db.destroy());
  await migrate(db);
  await db("tenants")
    .where({ id: "primary" })
    .update({
      regional_pricing: JSON.stringify({
        ...defaultRegionalPolicy(),
        enabled: true,
      }),
    });
  await db("products").insert({
    tenant_id: "primary",
    id: "product",
    slug: "p",
    name: "Plugin",
  });
  await db("plans").insert({
    tenant_id: "primary",
    id: "plan",
    product_id: "product",
    stripe_price_id: "price_one",
    name: "Pro",
    site_allowance: 1,
    unit_amount: 9900,
    currency: "usd",
    billing_interval: "year",
  });
  const app = await buildApp(config, db, undefined, {
    store: new InMemoryArtifactStore(),
  });
  t.after(() => app.close());
  await app.ready();
  const api = "/api/v1/tenants/primary";
  const headers = { "x-forwarded-for": buyer.ip, "cf-ipcountry": "BR" };
  const catalog = async (remoteAddress: string, forwarded = buyer.ip) => {
    const res = await app.inject({
      url: api + "/catalog",
      remoteAddress,
      headers: { ...headers, "x-forwarded-for": forwarded },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().products[0].plans[0];
  };
  const india = await catalog("127.0.0.1");
  assert.equal(india.regional.country, "IN");
  assert.equal(india.unit_amount, 3999);
  for (const address of [buyer.ip, "::ffff:49.36.0.1", "2405:201:8000::1"])
    assert.deepEqual(await catalog(address), india);
  assert.equal((await catalog("198.51.100.1")).unit_amount, 9900);
  assert.equal(
    (await catalog("127.0.0.1", "49.36.0.1, 198.51.100.1")).unit_amount,
    9900,
  );
  assert.equal((await catalog("127.0.0.1", "invalid")).unit_amount, 9900);
  for (const [remoteAddress, code] of [
    ["198.51.100.1", "regional_price_changed"],
    ["127.0.0.1", "promotions_disabled"],
  ] as const) {
    // A matching quote gets past country validation and reaches the promotion check.
    const res = await app.inject({
      method: "POST",
      url: api + "/checkout",
      headers,
      remoteAddress,
      payload: {
        planId: india.id,
        regionalQuote: india.regional.revision,
        email: "buyer@example.test",
        promotionCode: "SAVE",
      },
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json().error.code, code);
  }
});

test("bad cache, failed requests and malformed or oversized downloads retain standard pricing", async (t) => {
  const root = await work(t);
  const config = loadConfig({ ...credentials, WORK_DIR: root });
  await writeFile(root + "/user-country.cache", fixture());
  for (const response of [
    new Response(null, { status: 503 }),
    new Response(null),
    new Response("bad", { headers: { "Content-Length": "257" } }),
    new Response("a".repeat(257)),
    new Response("invalid checksum"),
  ]) {
    const warned = Promise.withResolvers<void>();
    const service = new CountryRouting(
      config,
      { warn: () => warned.resolve() },
      async () => response,
    );
    assert.equal(await service.lookup(buyer), undefined);
    await warned.promise;
    assert.equal(await service.lookup(buyer), undefined);
    await service.close();
  }
});

test("shutdown cancels pending refreshes without blocking checkout", async (t) => {
  const config = loadConfig({ ...credentials, WORK_DIR: await work(t) });
  let aborted = false;
  const service = new CountryRouting(
    config,
    console,
    async (_url, options) =>
      new Promise((_resolve, reject) => {
        options!.signal!.addEventListener("abort", () => {
          aborted = true;
          reject(Error("cancelled"));
        });
      }),
  );
  assert.equal(await service.lookup(buyer), undefined);
  await service.close();
  assert.ok(aborted);
});
