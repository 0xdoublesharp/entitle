import { createHash, randomUUID } from "node:crypto";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { isIP, SocketAddress } from "node:net";
import { join } from "node:path";
import type { FastifyBaseLogger, FastifyRequest } from "fastify";
import { Reader, type CountryResponse } from "mmdb-lib";
import { markets } from "../packages/shared/regional-pricing.ts";
import type { Config } from "./config.ts";
import { edgeCountry } from "./regional-pricing.ts";

const releases = "https://github.com/sapics/ip-location-db/releases/download/";
const hour = 3600000;
const day = 24 * hour;
const maxBytes = 32 * 1024 ** 2;
const digest = (data: Buffer) => createHash("sha256").update(data).digest();

function database(bytes: Buffer) {
  const reader = new Reader<CountryResponse>(bytes);
  const { databaseType, searchTreeSize, ipVersion, buildEpoch } =
    reader.metadata;
  const built = buildEpoch.getTime();
  if (
    !databaseType?.includes("Country") ||
    ipVersion !== 6 ||
    !(searchTreeSize > 0 && searchTreeSize + 16 < bytes.length) ||
    !(built > Date.now() - 30 * day && built <= Date.now() + hour)
  )
    throw Error("Invalid or outdated country database");
  return reader;
}

// Fastify applies TRUST_PROXY before exposing req.ip. Never parse forwarded
// headers here. IPv4-mapped sockets must use the IPv4 branch of the MMDB.
function clientIP(ip: string) {
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6 || ip.includes("%")) return;
  return new SocketAddress({ address: ip, family: "ipv6" }).address.replace(
    /^::ffff:/,
    "",
  );
}

async function download(
  request: typeof fetch,
  path: string,
  limit: number,
  signal: AbortSignal,
) {
  const res = await request(releases + path, { signal });
  if (
    !res.ok ||
    !res.body ||
    Number(res.headers.get("content-length")) > limit
  ) {
    await res.body?.cancel();
    throw Error("Country download unavailable");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw Error("Oversized country download");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

// One reader per API process. Check for updates on use, so idle installations
// have no polling job. Buyer requests never wait for the network.
export class CountryRouting {
  private config: Config;
  private log: Pick<FastifyBaseLogger, "warn">;
  private request: typeof fetch;
  private file: string;
  private reader?: Reader<CountryResponse>;
  private nextCheck = 0;
  private loading: Promise<void> | undefined;
  private updating: Promise<void> | undefined;
  private shutdown = new AbortController();

  constructor(
    config: Config,
    log: Pick<FastifyBaseLogger, "warn">,
    request = fetch,
  ) {
    this.config = config;
    this.log = log;
    this.request = request;
    this.file =
      config.pppDatabase ?? join(config.storage, "user-country.cache");
  }

  async available(enabled: boolean) {
    if (this.config.pppLocation === "off") return false;
    if (this.config.pppCountryHeader || !enabled) return true;
    if (Date.now() >= this.nextCheck && !this.updating)
      this.loading ??= this.load().finally(() => {
        this.loading = undefined;
      });
    if (this.loading) await this.loading;
    return (
      !!this.reader &&
      this.reader.metadata.buildEpoch.getTime() > Date.now() - 30 * day
    );
  }

  async lookup(req: FastifyRequest) {
    if (!(await this.available(true))) return;
    if (this.config.pppCountryHeader) return edgeCountry(req, this.config);
    try {
      const ip = clientIP(req.ip);
      const code = ip && this.reader?.get(ip)?.country?.iso_code;
      if (code && markets.includes(code)) return code;
    } catch {
      // Unknown addresses and unreadable records retain the standard price.
    }
  }

  private async load() {
    this.nextCheck = Date.now() + hour;
    const managed = !this.config.pppDatabase;
    try {
      const file = await open(this.file, "r");
      try {
        const { size, mtimeMs } = await file.stat();
        if (size > maxBytes + 32) throw Error("Oversized database");
        const data = await file.readFile();
        // Cache checksum and payload together for atomic replacement.
        const bytes = managed ? data.subarray(32) : data;
        if (managed && !digest(bytes).equals(data.subarray(0, 32)))
          throw Error("Invalid cached checksum");
        this.reader = database(bytes);
        if (!managed) return;
        if (mtimeMs > Date.now() - day && mtimeMs <= Date.now()) {
          this.nextCheck = mtimeMs + day;
          return;
        }
      } finally {
        await file.close();
      }
    } catch {
      if (!managed) {
        this.log.warn(
          "Could not load PPP_MMDB_PATH. Check the country database and its age.",
        );
        return;
      }
    }
    this.updating = this.update()
      .catch(() => {
        if (!this.shutdown.signal.aborted)
          this.log.warn(
            "Country database refresh failed. Will retry on use in an hour.",
          );
      })
      .finally(() => {
        this.updating = undefined;
      });
  }

  private async update() {
    const signal = AbortSignal.any([
      this.shutdown.signal,
      AbortSignal.timeout(30000),
    ]);
    const checksum = await download(
      this.request,
      "checksum/user-country.mmdb.sha256",
      256,
      signal,
    );
    const match = /^([a-f0-9]{64})\s+user-country\.mmdb$/.exec(
      checksum.toString().trim(),
    );
    if (!match) throw Error("Invalid country checksum");
    const bytes = await download(
      this.request,
      "latest/user-country.mmdb",
      maxBytes,
      signal,
    );
    const hash = digest(bytes);
    if (hash.toString("hex") !== match[1])
      throw Error("Country checksum mismatch");
    const reader = database(bytes);
    if (
      this.reader &&
      reader.metadata.buildEpoch < this.reader.metadata.buildEpoch
    )
      throw Error("Country database rollback");
    const temp = this.file + "." + randomUUID();
    try {
      await writeFile(temp, [hash, bytes], { flag: "wx", mode: 0o600 });
      await rename(temp, this.file);
    } finally {
      await rm(temp, { force: true });
    }
    this.reader = reader;
    this.nextCheck = Date.now() + day;
  }

  async close() {
    this.shutdown.abort();
    await this.loading;
    await this.updating;
  }
}
