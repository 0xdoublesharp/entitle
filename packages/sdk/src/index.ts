import {
  createHash,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type ReleaseChannel = "mainline" | "beta" | "dev" | "nightly" | "lts";

export const RELEASE_CHANNELS: readonly ReleaseChannel[] = [
  "mainline",
  "beta",
  "dev",
  "nightly",
  "lts",
] as const;

export type FeatureValue = boolean | number | string;
export type FeatureMap = Record<string, FeatureValue>;

export interface EntitlementProofPayload {
  v?: number;
  iss?: string;
  sub?: string;
  tenant?: string;
  tenantId?: string;
  product?: string;
  productId?: string;
  licenseId?: string;
  installationId?: string;
  planId?: string | null;
  entitled?: boolean;
  paidThrough?: number;
  siteAllowance?: number;
  features?: FeatureMap;
  issuedAt?: number;
  refreshAfter?: number;
  iat?: number;
  nbf?: number;
  exp?: number;
  [key: string]: unknown;
}

export interface VerifyOfflineProofOptions {
  now?: number;
}

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
}

export interface EntitleStorage {
  get(key: string): Promise<string | undefined> | string | undefined;
  set(key: string, value: string | undefined): Promise<void> | void;
}

export interface EntitleClientConfig {
  apiBaseUrl: string;
  tenant: string;
  product: string;
  installationId: string;
  siteUrl?: string;
  installationLabel?: string;
  storage?: EntitleStorage;
  publicKeyPem?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  allowHttp?: boolean;
}

export interface ActivationResult {
  token: string;
  licenseId: string;
  installationId: string;
  siteAllowance: number;
  paidThrough: number;
  channel?: ReleaseChannel;
  entitlementProof?: string;
  features?: FeatureMap;
}

export interface ActivationStatus {
  licenseId: string;
  installationId: string;
  siteAllowance: number;
  paidThrough: number;
  entitled: boolean;
  billingStatus: string;
  channel?: ReleaseChannel;
  currentVersion?: string | null;
  entitlementProof?: string;
  features?: FeatureMap;
}

export interface ChannelUpdateResult {
  installationId?: string;
  channel: ReleaseChannel;
  currentVersion?: string | null;
  ok?: boolean;
}

export interface CheckUpdateOptions {
  channel?: ReleaseChannel | string;
  currentVersion?: string;
  target?: string;
  framework?: "generic" | "wordpress";
}

export interface GenericReleaseAsset {
  target: string;
  filename: string;
  size: number;
  sha256: string;
  sha512: string;
  signature: string | null;
  minSystemVersion: string | null;
  url: string;
}

export interface GenericUpdateRelease {
  releaseId?: string;
  version: string;
  channel?: ReleaseChannel;
  notes: string;
  publishedAt: string;
  assets: GenericReleaseAsset[];
}

export interface WordPressUpdateRelease {
  release_id?: string;
  releaseId?: string;
  name: string;
  slug: string;
  version: string;
  channel?: ReleaseChannel;
  download_url: string;
  requires: string;
  requires_php: string;
  min_free?: string | null;
  tested?: string | null;
  sections?: { changelog?: string };
  sha256: string;
}

export type UpdateCheckResult =
  | GenericUpdateRelease
  | WordPressUpdateRelease
  | null;

export interface ReportInstallInput {
  releaseId: string;
  status: "succeeded" | "failed";
  fromVersion?: string;
  errorCode?: string;
}

export interface ReportInstallResult {
  ok: boolean;
  id?: string;
  reportId?: string;
  autoPaused?: boolean;
}

export interface DevicePairingStartResult {
  pairingId?: string;
  deviceCode: string;
  userCode: string;
  verificationUrl?: string;
  expiresAt: number;
  kind?: "device" | "browser";
  intervalSeconds?: number;
}

export interface DevicePairingExchangeResult {
  status?: "pending" | "approved" | "expired" | "denied" | string;
  token?: string;
  licenseId?: string;
  installationId?: string;
  siteAllowance?: number;
  paidThrough?: number;
  channel?: ReleaseChannel;
  entitlementProof?: string;
  features?: FeatureMap;
}

interface PersistedState {
  token?: string;
  entitlementProof?: string;
  features?: FeatureMap;
  paidThrough?: number;
  channel?: ReleaseChannel;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TARGET_RE = /^[A-Za-z0-9_-]{1,100}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,1024}$/;
const SHA256_RE = /^[a-fA-F0-9]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_TIMEOUT_MS = 30_000;

export class EntitleApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
  ) {
    super(message);
    this.name = "EntitleApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export class MemoryStorage implements EntitleStorage {
  private readonly store = new Map<string, string>();

  get(key: string): string | undefined {
    return this.store.get(key);
  }

  set(key: string, value: string | undefined): void {
    if (value === undefined) {
      this.store.delete(key);
    } else {
      this.store.set(key, value);
    }
  }
}

export class FileStorage implements EntitleStorage {
  private readonly filePath: string;
  private pendingWrite: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    if (!filePath || typeof filePath !== "string") {
      throw new Error("FileStorage requires a non-empty file path.");
    }
    this.filePath = filePath;
  }

  private async readAll(): Promise<Record<string, string>> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") out[k] = v;
        }
        return out;
      }
      return {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return {};
      }
      throw error;
    }
  }

  async get(key: string): Promise<string | undefined> {
    await this.pendingWrite;
    const all = await this.readAll();
    return all[key];
  }

  async set(key: string, value: string | undefined): Promise<void> {
    const task = this.pendingWrite.then(async () => {
      const all = await this.readAll();
      if (value === undefined) {
        delete all[key];
      } else {
        all[key] = value;
      }
      const dir = dirname(this.filePath);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmpPath = `${this.filePath}.${randomBytes(6).toString("hex")}.tmp`;
      const payload = JSON.stringify(all, null, 2);
      try {
        await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
        await rename(tmpPath, this.filePath);
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
      }
    });
    this.pendingWrite = task.catch(() => undefined);
    await task;
  }
}

export function createPkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256")
    .update(codeVerifier, "utf8")
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

function normalizeEpochMs(value: number): number {
  return value < 1_000_000_000_000 ? value * 1000 : value;
}

function validProofTimes(payload: Record<string, unknown>, now: number): boolean {
  // Entitle grants end at paidThrough (milliseconds). refreshAfter is advisory.
  const { paidThrough, exp, nbf } = payload;
  return (
    (paidThrough === undefined || (typeof paidThrough === "number" && Number.isFinite(paidThrough) && paidThrough > now)) &&
    (exp === undefined || (typeof exp === "number" && Number.isFinite(exp) && normalizeEpochMs(exp) > now)) &&
    (nbf === undefined || (typeof nbf === "number" && Number.isFinite(nbf) && normalizeEpochMs(nbf) <= now))
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeFeatureMap(value: unknown): FeatureMap | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: FeatureMap = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      typeof entry === "boolean" ||
      typeof entry === "number" ||
      typeof entry === "string"
    ) {
      out[key] = entry;
    }
  }
  return out;
}

/**
 * Verify a compact Ed25519 entitlement proof formatted as `base64url(payload).base64url(sig)`.
 * Returns the decoded payload when the signature and timestamps are valid, or `null` otherwise.
 */
export function verifyOfflineProof(
  token: string,
  publicKeyPem: string,
  options?: VerifyOfflineProofOptions,
): EntitlementProofPayload | null {
  if (typeof token !== "string" || typeof publicKeyPem !== "string") {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (
    !payloadB64 ||
    !sigB64 ||
    !BASE64URL_RE.test(payloadB64) ||
    !BASE64URL_RE.test(sigB64)
  ) {
    return null;
  }
  const payloadBytes = Buffer.from(payloadB64, "base64url");
  const sigBytes = Buffer.from(sigB64, "base64url");
  // Enforce canonical base64url encoding and exact Ed25519 signature size (64 bytes).
  if (
    payloadBytes.length === 0 ||
    sigBytes.length !== 64 ||
    payloadBytes.toString("base64url") !== payloadB64 ||
    sigBytes.toString("base64url") !== sigB64
  ) {
    return null;
  }

  let verified: boolean;
  try {
    verified =
      cryptoVerify(
        null,
        Buffer.from(payloadB64, "utf8"),
        publicKeyPem,
        sigBytes,
      ) || cryptoVerify(null, payloadBytes, publicKeyPem, sigBytes);
  } catch {
    return null;
  }
  if (!verified) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  if (!validProofTimes(parsed, options?.now ?? Date.now())) return null;

  return parsed as EntitlementProofPayload;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
}

function isReleaseChannel(value: string): value is ReleaseChannel {
  return (RELEASE_CHANNELS as readonly string[]).includes(value);
}

export class EntitleClient {
  readonly tenant: string;
  readonly product: string;
  readonly installationId: string;
  readonly tenantBaseUrl: string;

  private readonly baseOrigin: URL;
  private readonly tenantPath: string;
  private readonly siteUrl: string | undefined;
  private readonly installationLabel: string | undefined;
  private readonly storage: EntitleStorage;
  private readonly storageKey: string;
  private readonly publicKeyPem: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly assetUrlPattern: RegExp;
  private readonly wpPackageUrlPattern: RegExp;

  private cachedToken: string | undefined;
  private cachedProof: string | undefined;
  private cachedFeatures: FeatureMap | undefined;
  private cachedPaidThrough: number | undefined;
  private cachedChannel: ReleaseChannel | undefined;

  constructor(config: EntitleClientConfig) {
    if (!SLUG_RE.test(config.tenant)) {
      throw new Error(`Invalid Entitle tenant slug: "${config.tenant}"`);
    }
    if (!SLUG_RE.test(config.product)) {
      throw new Error(`Invalid Entitle product slug: "${config.product}"`);
    }
    if (
      typeof config.installationId !== "string" ||
      config.installationId.trim().length === 0 ||
      config.installationId.length > 150
    ) {
      throw new Error("installationId must be a non-empty string up to 150 characters.");
    }

    const parsedBase = new URL(config.apiBaseUrl);
    const allowHttp =
      config.allowHttp === true || isLocalhostHostname(parsedBase.hostname);
    if (
      (parsedBase.protocol !== "https:" &&
        !(allowHttp && parsedBase.protocol === "http:")) ||
      parsedBase.username ||
      parsedBase.password ||
      parsedBase.search ||
      parsedBase.hash
    ) {
      throw new Error("apiBaseUrl must be a clean HTTPS URL (or localhost HTTP for testing) without credentials, query, or hash.");
    }

    const cleanPath = parsedBase.pathname.replace(/\/+$/, "");
    const expectedSuffix = `/api/v1/tenants/${config.tenant}`;
    const tenantPath = cleanPath.endsWith(expectedSuffix)
      ? cleanPath
      : `${cleanPath}${expectedSuffix}`;

    this.baseOrigin = parsedBase;
    this.tenantPath = tenantPath;
    this.tenantBaseUrl = `${parsedBase.origin}${tenantPath}`;
    this.tenant = config.tenant;
    this.product = config.product;
    this.installationId = config.installationId.trim();
    this.siteUrl = config.siteUrl;
    this.installationLabel = config.installationLabel;
    this.storage = config.storage ?? new MemoryStorage();
    this.storageKey = `entitle:${this.tenantBaseUrl}|${this.product}|${this.installationId}`;
    this.publicKeyPem = config.publicKeyPem;
    this.fetchImpl = config.fetch ?? fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const escapedTenantPath = escapeRegExp(this.tenantPath);
    const escapedProduct = escapeRegExp(this.product);
    this.assetUrlPattern = new RegExp(
      `^${escapedTenantPath}/packages/${escapedProduct}/assets/[A-Za-z0-9-]+/[^/%?#]+$`,
    );
    this.wpPackageUrlPattern = new RegExp(
      `^${escapedTenantPath}/packages/[A-Za-z0-9-]+$`,
    );

    // Hydrate synchronously when storage supports synchronous reads (e.g. MemoryStorage).
    const initial = this.storage.get(this.storageKey);
    if (typeof initial === "string") {
      this.applySerializedState(initial);
    } else if (initial) {
      // Asynchronous callers await loadState(), which surfaces read failures.
      void initial.catch(() => undefined);
    }
  }

  private applySerializedState(raw: string | undefined): void {
    this.cachedToken = undefined;
    this.cachedProof = undefined;
    this.cachedFeatures = undefined;
    this.cachedPaidThrough = undefined;
    this.cachedChannel = undefined;
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed)) return;
      if (typeof parsed.token === "string" && TOKEN_RE.test(parsed.token)) {
        this.cachedToken = parsed.token;
      }
      if (typeof parsed.entitlementProof === "string") {
        this.cachedProof = parsed.entitlementProof;
      }
      const features = sanitizeFeatureMap(parsed.features);
      if (features) {
        this.cachedFeatures = features;
      }
      if (typeof parsed.paidThrough === "number") {
        this.cachedPaidThrough = parsed.paidThrough;
      }
      if (typeof parsed.channel === "string" && isReleaseChannel(parsed.channel)) {
        this.cachedChannel = parsed.channel;
      }
    } catch {
      // Ignore corrupt persisted state; caller can re-activate or refresh.
    }
  }

  /** Hydrate cached token, entitlement proof, and features from async storage (e.g. FileStorage). */
  async loadState(): Promise<void> {
    const raw = await this.storage.get(this.storageKey);
    this.applySerializedState(raw);
  }

  private async persistState(): Promise<void> {
    const state: PersistedState = {
      ...(this.cachedToken !== undefined ? { token: this.cachedToken } : {}),
      ...(this.cachedProof !== undefined
        ? { entitlementProof: this.cachedProof }
        : {}),
      ...(this.cachedFeatures !== undefined
        ? { features: this.cachedFeatures }
        : {}),
      ...(this.cachedPaidThrough !== undefined
        ? { paidThrough: this.cachedPaidThrough }
        : {}),
      ...(this.cachedChannel !== undefined
        ? { channel: this.cachedChannel }
        : {}),
    };
    if (Object.keys(state).length === 0) {
      await this.storage.set(this.storageKey, undefined);
      return;
    }
    await this.storage.set(this.storageKey, JSON.stringify(state));
  }

  private async resolveToken(): Promise<string> {
    if (!this.cachedToken) {
      await this.loadState();
    }
    if (!this.cachedToken || !TOKEN_RE.test(this.cachedToken)) {
      throw new EntitleApiError(
        401,
        "not_activated",
        "No activation token is stored. Activate a license first.",
      );
    }
    return this.cachedToken;
  }

  /** Cache an offline entitlement proof (and persist to storage). */
  async setOfflineProof(proof: string | undefined): Promise<void> {
    this.cachedProof = proof;
    this.cachedFeatures = undefined;
    this.cachedPaidThrough = undefined;
    await this.persistState();
  }

  /** Return the currently cached entitlement proof token, if any. */
  getEntitlementProof(): string | undefined {
    return this.cachedProof;
  }

  private cacheEntitlementsFromResponse(response: {
    entitled?: unknown;
    paidThrough?: unknown;
    entitlementProof?: unknown;
    features?: unknown;
    channel?: unknown;
  }): void {
    this.cachedProof = response.entitled !== false && typeof response.entitlementProof === "string"
      ? response.entitlementProof : undefined;
    this.cachedFeatures = response.entitled === false ? undefined : sanitizeFeatureMap(response.features);
    this.cachedPaidThrough = typeof response.paidThrough === "number" ? response.paidThrough : undefined;
    if (
      typeof response.channel === "string" &&
      isReleaseChannel(response.channel)
    ) {
      this.cachedChannel = response.channel;
    }
  }

  private async requestJson<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      authenticated?: boolean;
      allow204?: boolean;
      applyToActivation?: (result: T) => void;
    } = {},
  ): Promise<T> {
    const method = options.method ?? "GET";
    const authenticated = options.authenticated ?? true;
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const token = authenticated ? await this.resolveToken() : undefined;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await this.fetchImpl(`${this.tenantBaseUrl}${path}`, {
      method,
      headers,
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(this.timeoutMs),
      ...(options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
    });

    if (response.status >= 300 && response.status < 400) {
      throw new EntitleApiError(
        response.status,
        "redirect_blocked",
        "Redirects are not permitted for Entitle API requests.",
        response.headers.get("x-request-id") ?? undefined,
      );
    }

    if (options.allow204 && response.status === 204) {
      return null as T;
    }

    if (!response.ok) {
      throw await this.handleApiError(response, token);
    }

    const text = await response.text();
    let result: T;
    try {
      result = (text ? JSON.parse(text) : {}) as T;
    } catch {
      throw new EntitleApiError(
        response.status,
        "invalid_response",
        "Entitle returned a non-JSON response.",
        response.headers.get("x-request-id") ?? undefined,
      );
    }
    if (options.applyToActivation) {
      // A response can arrive after deactivation or a switch to another license.
      if (!token || token !== this.cachedToken) {
        throw new EntitleApiError(409, "activation_changed", "The activation changed while the request was in progress.");
      }
      options.applyToActivation(result);
      await this.persistState();
    }
    return result;
  }

  private async handleApiError(response: Response, token?: string): Promise<EntitleApiError> {
    const error = await this.parseApiError(response);
    // A delayed response for a previous activation must not clear its replacement.
    if (token && token === this.cachedToken) {
      if (error.status === 401 && error.code === "invalid_activation") {
        this.applySerializedState(undefined);
        await this.persistState();
      } else if (error.status === 403 && error.code === "not_entitled") {
        await this.setOfflineProof(undefined);
      }
    }
    return error;
  }

  private async parseApiError(response: Response): Promise<EntitleApiError> {
    const headerReqId = response.headers.get("x-request-id") ?? undefined;
    try {
      const parsed = (await response.json()) as unknown;
      if (isPlainObject(parsed) && isPlainObject(parsed.error)) {
        const err = parsed.error;
        const code =
          typeof err.code === "string" ? err.code : `http_${response.status}`;
        const message =
          typeof err.message === "string"
            ? err.message
            : `Request failed with HTTP ${response.status}.`;
        const requestId =
          typeof err.requestId === "string" ? err.requestId : headerReqId;
        return new EntitleApiError(response.status, code, message, requestId);
      }
      if (isPlainObject(parsed) && typeof parsed.code === "string") {
        const message =
          typeof parsed.message === "string"
            ? parsed.message
            : `Request failed with HTTP ${response.status}.`;
        const requestId =
          typeof parsed.requestId === "string" ? parsed.requestId : headerReqId;
        return new EntitleApiError(
          response.status,
          parsed.code,
          message,
          requestId,
        );
      }
    } catch {
      // Fall through to generic HTTP error.
    }
    return new EntitleApiError(
      response.status,
      `http_${response.status}`,
      `Request failed with HTTP ${response.status}.`,
      headerReqId,
    );
  }

  /** Activate a license key, persist the returned activation token, and cache entitlements. */
  async activate(
    licenseKey: string,
    options?: { installationLabel?: string },
  ): Promise<ActivationResult> {
    const trimmedKey = licenseKey.trim();
    if (!trimmedKey || trimmedKey.length > 200) {
      throw new EntitleApiError(
        400,
        "invalid_license_key",
        "License key must be a non-empty string.",
      );
    }
    const label = options?.installationLabel ?? this.installationLabel;
    const result = await this.requestJson<ActivationResult>("/activate", {
      method: "POST",
      authenticated: false,
      body: {
        key: trimmedKey,
        product: this.product,
        installationId: this.installationId,
        ...(this.siteUrl !== undefined ? { siteUrl: this.siteUrl } : {}),
        ...(label !== undefined ? { installationLabel: label } : {}),
      },
    });
    if (
      !result ||
      typeof result.token !== "string" ||
      !TOKEN_RE.test(result.token) ||
      (result.installationId !== undefined &&
        result.installationId !== this.installationId)
    ) {
      throw new EntitleApiError(
        502,
        "invalid_activation_response",
        "Server returned an invalid activation payload.",
      );
    }
    this.cachedToken = result.token;
    this.cacheEntitlementsFromResponse(result);
    await this.persistState();
    return result;
  }

  /** Deactivate this installation on the server and clear all stored credentials and caches. */
  async deactivate(): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>("/deactivate", {
      method: "POST",
      authenticated: true,
      body: {},
      applyToActivation: () => this.applySerializedState(undefined),
    });
  }

  /** Fetch current activation status and refresh cached entitlement proof and features. */
  async status(): Promise<ActivationStatus> {
    return this.requestJson<ActivationStatus>("/activation", {
      method: "GET",
      authenticated: true,
      applyToActivation: (result) => this.cacheEntitlementsFromResponse(result),
    });
  }

  /** Switch this installation's release channel (`mainline`, `beta`, `dev`, `nightly`, `lts`). */
  async setChannel(
    channel: ReleaseChannel,
    currentVersion?: string,
  ): Promise<ChannelUpdateResult> {
    if (!isReleaseChannel(channel)) {
      throw new EntitleApiError(
        400,
        "invalid_channel",
        `Unsupported release channel "${String(channel)}".`,
      );
    }
    return this.requestJson<ChannelUpdateResult>(
      "/activation/channel",
      {
        method: "PATCH",
        authenticated: true,
        body: {
          channel,
          ...(currentVersion !== undefined ? { currentVersion } : {}),
        },
        applyToActivation: (result) => {
          this.cachedChannel = result.channel ?? channel;
        },
      },
    );
  }

  /** Check for an available update release. Returns `null` when HTTP 204 (up to date). */
  async checkUpdate(options?: CheckUpdateOptions): Promise<UpdateCheckResult> {
    const framework = options?.framework ?? "generic";
    const query = new URLSearchParams();
    if (options?.currentVersion !== undefined) {
      query.set("currentVersion", options.currentVersion);
    }
    if (options?.channel !== undefined) {
      query.set("channel", options.channel);
    }
    const qs = query.toString() ? `?${query.toString()}` : "";

    if (framework === "wordpress") {
      return this.requestJson<WordPressUpdateRelease | null>(
        `/updates/${encodeURIComponent(this.product)}${qs}`,
        { method: "GET", authenticated: true, allow204: true },
      );
    }

    const target = options?.target ?? "any";
    if (!TARGET_RE.test(target)) {
      throw new EntitleApiError(
        400,
        "invalid_target",
        `Invalid update target "${target}".`,
      );
    }
    return this.requestJson<GenericUpdateRelease | null>(
      `/updates/generic/${encodeURIComponent(this.product)}/${encodeURIComponent(target)}${qs}`,
      { method: "GET", authenticated: true, allow204: true },
    );
  }

  /**
   * Verify that a download URL matches the configured Entitle origin and exact tenant package path.
   * Rejects foreign origins, protocol downgrades, embedded credentials, query/hash, and path traversal.
   */
  isTrustedPackageUrl(url: string): boolean {
    if (typeof url !== "string" || url.length === 0) return false;
    if (/(?:%2f|%5c|\.\.)/i.test(url)) return false;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (
      parsed.protocol !== this.baseOrigin.protocol ||
      parsed.origin !== this.baseOrigin.origin ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return false;
    }
    return (
      this.assetUrlPattern.test(parsed.pathname) ||
      this.wpPackageUrlPattern.test(parsed.pathname)
    );
  }

  /**
   * Download a release package directly from the verified Entitle origin, rejecting redirects
   * and foreign origins, and verifying the SHA-256 checksum before returning bytes.
   */
  async downloadVerified(
    url: string,
    expectedSha256: string,
  ): Promise<Uint8Array> {
    if (typeof expectedSha256 !== "string" || !SHA256_RE.test(expectedSha256)) {
      throw new EntitleApiError(
        400,
        "invalid_checksum",
        "expectedSha256 must be a 64-character hex SHA-256 digest.",
      );
    }
    if (!this.isTrustedPackageUrl(url)) {
      throw new EntitleApiError(
        0,
        "untrusted_url",
        "Refused to send credentials to an untrusted download URL.",
      );
    }

    const token = await this.resolveToken();
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/octet-stream",
        Authorization: `Bearer ${token}`,
      },
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (response.status >= 300 && response.status < 400) {
      throw new EntitleApiError(
        response.status,
        "redirect_blocked",
        "Redirects are not permitted during verified package downloads.",
        response.headers.get("x-request-id") ?? undefined,
      );
    }
    if (!response.ok) {
      throw await this.handleApiError(response, token);
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const actualHex = createHash("sha256").update(bytes).digest("hex");
    const expectedHex = expectedSha256.toLowerCase();
    const matches = timingSafeEqual(
      Buffer.from(actualHex, "utf8"),
      Buffer.from(expectedHex, "utf8"),
    );
    if (!matches) {
      throw new EntitleApiError(
        0,
        "checksum_mismatch",
        `Downloaded package failed SHA-256 verification (expected ${expectedHex}, got ${actualHex}).`,
      );
    }
    return bytes;
  }

  /** Report release installation outcome (`succeeded` or `failed`) for rollout health tracking. */
  async reportInstall(input: ReportInstallInput): Promise<ReportInstallResult> {
    if (input.status !== "succeeded" && input.status !== "failed") {
      throw new EntitleApiError(
        400,
        "invalid_install_status",
        'Install report status must be "succeeded" or "failed".',
      );
    }
    return this.requestJson<ReportInstallResult>("/updates/report", {
      method: "POST",
      authenticated: true,
      body: {
        releaseId: input.releaseId,
        status: input.status,
        ...(input.fromVersion !== undefined
          ? { fromVersion: input.fromVersion }
          : {}),
        ...(input.errorCode !== undefined
          ? { errorCode: input.errorCode }
          : {}),
      },
    });
  }

  /** Begin keyless device or browser activation pairing. */
  async startDevicePairing(
    kind: "device" | "browser" = "device",
    codeChallenge?: string,
  ): Promise<DevicePairingStartResult> {
    return this.requestJson<DevicePairingStartResult>(
      "/activations/pair/start",
      {
        method: "POST",
        authenticated: false,
        body: {
          product: this.product,
          installationId: this.installationId,
          kind,
          ...(this.siteUrl !== undefined ? { siteUrl: this.siteUrl } : {}),
          ...(this.installationLabel !== undefined
            ? { installationLabel: this.installationLabel }
            : {}),
          ...(codeChallenge !== undefined ? { codeChallenge } : {}),
        },
      },
    );
  }

  /** Poll or exchange a pairing code; persists the activation token and entitlement proof once approved. */
  async pollDevicePairing(
    deviceCode: string,
    codeVerifier?: string,
  ): Promise<DevicePairingExchangeResult> {
    const result = await this.requestJson<DevicePairingExchangeResult>(
      "/activations/pair/exchange",
      {
        method: "POST",
        authenticated: false,
        body: {
          deviceCode,
          ...(codeVerifier !== undefined ? { codeVerifier } : {}),
        },
      },
    );
    if (typeof result.token === "string" && TOKEN_RE.test(result.token)) {
      this.cachedToken = result.token;
      this.cacheEntitlementsFromResponse(result);
      await this.persistState();
    }
    return result;
  }

  private resolveLocalFeatures(now?: number): FeatureMap | undefined {
    const currentNow = now ?? Date.now();
    if (this.cachedPaidThrough !== undefined && this.cachedPaidThrough <= currentNow) return undefined;
    if (this.publicKeyPem !== undefined) {
      if (!this.cachedProof) return undefined;
      const verified = verifyOfflineProof(this.cachedProof, this.publicKeyPem, {
        ...(now !== undefined ? { now } : {}),
      });
      if (!verified) return undefined;
      if (verified.entitled === false) return undefined;
      if (
        typeof verified.tenant === "string" &&
        verified.tenant !== this.tenant
      ) {
        return undefined;
      }
      if (
        typeof verified.product === "string" &&
        verified.product !== this.product
      ) {
        return undefined;
      }
      if (
        typeof verified.installationId === "string" &&
        verified.installationId !== this.installationId
      ) {
        return undefined;
      }
      return sanitizeFeatureMap(verified.features);
    }

    if (this.cachedFeatures !== undefined) {
      return this.cachedFeatures;
    }

    if (this.cachedProof) {
      const parts = this.cachedProof.split(".");
      const payloadB64 = parts[0];
      if (parts.length === 2 && payloadB64 && BASE64URL_RE.test(payloadB64)) {
        try {
          const parsed = JSON.parse(
            Buffer.from(payloadB64, "base64url").toString("utf8"),
          ) as unknown;
          if (isPlainObject(parsed)) {
            if (!validProofTimes(parsed, currentNow)) return undefined;
            if (parsed.entitled === false) return undefined;
            return sanitizeFeatureMap(parsed.features);
          }
        } catch {
          return undefined;
        }
      }
    }

    return undefined;
  }

  /**
   * Read a feature entitlement value locally with zero network round-trip.
   * When `publicKeyPem` is configured, verifies the cached Ed25519 offline proof first.
   */
  featureValue(key: string): FeatureValue | undefined {
    const features = this.resolveLocalFeatures();
    if (!features) return undefined;
    return Object.prototype.hasOwnProperty.call(features, key)
      ? features[key]
      : undefined;
  }

  /**
   * Check whether a feature is enabled locally with zero network round-trip.
   * Returns `false` if absent, disabled, expired, or if offline proof verification fails.
   */
  hasFeature(key: string): boolean {
    const value = this.featureValue(key);
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value > 0;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      return (
        normalized.length > 0 && normalized !== "false" && normalized !== "0"
      );
    }
    return false;
  }
}
