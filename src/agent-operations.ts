import { z } from "zod";
import { genericApi } from "./cli-api.ts";
import { readRegularFile } from "./cli-files.ts";
import { publisherInputSchema } from "./oidc-schema.ts";
import { strongIntentSchema } from "./strong-schema.ts";
import { bundleCollectionInput, bundleOfferInput } from "./bundle-offers.ts";
import { bundleCheckoutInput } from "./bundle-orders.ts";

const id = z
  .string()
  .min(1)
  .max(150)
  .regex(/^[A-Za-z0-9_-]+$/);
const uuid = z.string().uuid();
const slug = z
  .string()
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const path = z.string().min(1).max(4096);
const version = z
  .string()
  .min(1)
  .max(60)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.+-]*$/);
const filename = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/);
const queue = z.enum(["work", "emails"]);
const platformQueue = z.enum(["platform_work", "platform_emails"]);
const empty = z.object({}).strict();
const operationsSettings = z
  .object({
    failureThreshold: z.number().int().min(1).max(1000000).optional(),
    pendingAgeMs: z
      .number()
      .int()
      .min(1000)
      .max(30 * 86400000)
      .optional(),
    storageRatio: z.number().min(0.01).max(1).optional(),
    bandwidthBytes: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .optional(),
    cooldownMs: z
      .number()
      .int()
      .min(1000)
      .max(30 * 86400000)
      .optional(),
    notificationsEnabled: z.boolean().optional(),
    warningDays: z.number().int().min(1).max(90).optional(),
  })
  .strict();
const commerceSettings = z
  .object({
    automaticTax: z.boolean(),
    collectTaxId: z.boolean(),
    collectBillingAddress: z.boolean(),
    allowPromotionCodes: z.boolean().optional(),
  })
  .strict();
const licenseFilters = {
  productId: id.max(64).optional(),
  provenance: z.enum(["paid", "complimentary"]).optional(),
  status: z
    .enum([
      "active",
      "expiring",
      "expired",
      "pending",
      "canceled",
      "revoked",
      "suspended",
      "lifetime",
    ])
    .optional(),
  expiringWithinDays: z.number().int().min(1).max(90).optional(),
  q: z.string().trim().max(200).optional(),
};
const licenseFilterKeys = Object.keys(licenseFilters);
const event = z.enum([
  "license.created",
  "license.renewed",
  "license.revoked",
  "license.canceled",
  "license.expired",
  "activation.changed",
  "release.published",
  "release.withdrawn",
  "alert.raised",
]);
type Input = Record<string, unknown>;
type Operation = {
  description: string;
  schema: z.ZodType;
  mode: "api" | "operator-api" | "request";
  method: string;
  route: (input: Input, env: NodeJS.ProcessEnv) => string;
  body?: (input: Input) => Input;
  output?: (input: Input) => string | undefined;
  upload?: (input: Input) => {
    file: string;
    contentType: string;
    metadata: Input;
  };
  textResponse?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
};
const tenantPath = (env: NodeJS.ProcessEnv) => {
  if (
    !env.TENANT_SLUG ||
    env.TENANT_SLUG.length > 100 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(env.TENANT_SLUG)
  )
    throw Error("A valid TENANT_SLUG is required.");
  return `/api/v1/tenants/${env.TENANT_SLUG}`;
};
const routeId = (input: Input, name: string) =>
  encodeURIComponent(String(input[name]));

function queryRoute(route: string, input: Input, keys: string[]) {
  const query = new URLSearchParams();
  for (const key of keys) {
    if (input[key] !== undefined) query.set(key, String(input[key]));
  }
  return query.size ? `${route}?${query}` : route;
}

export const agentOperations: Record<string, Operation> = {
  "product-save": {
    description:
      "Create or update a product and its monthly, annual, or one-time lifetime plan mappings using structured fields.",
    schema: z
      .object({
        slug,
        createOnly: z.boolean().optional(),
        name: z.string().min(1).max(200),
        framework: z
          .enum([
            "wordpress",
            "joomla",
            "electron",
            "tauri",
            "sparkle",
            "jetbrains",
            "generic",
          ])
          .optional(),
        frameworkConfig: z.record(z.string(), z.unknown()).optional(),
        pluginBasename: z.string().max(255).optional(),
        plans: z
          .array(
            z
              .object({
                name: z.string().min(1).max(150),
                siteAllowance: z.number().int().min(1).max(100000),
                priceId: z.string().min(1).max(150),
              })
              .strict(),
          )
          .max(50),
      })
      .strict(),
    mode: "api",
    method: "POST",
    destructive: true,
    route: () => "/products",
    body: (v) => v,
  },
  "plan-archive": {
    description: "Archive a plan to stop new purchases, or restore it to the catalog.",
    schema: z.object({ id: id.max(64), archived: z.boolean() }).strict(),
    mode: "api",
    method: "POST",
    destructive: true,
    route: (v) => `/plans/${routeId(v, "id")}/archive`,
    body: (v) => ({ archived: v.archived }),
  },
  "bundle-offers": {
    description: "List workspace bundle offers and reusable product collections.",
    schema: empty,
    mode: "api",
    method: "GET",
    route: () => "/bundle-offers",
    readOnly: true,
  },
  "bundle-offer-save": {
    description: "Create or edit a fixed or choose-your-own bundle offer. An edit requires the offer ID and expected revision.",
    schema: bundleOfferInput,
    mode: "api",
    method: "POST",
    route: () => "/bundle-offers",
    destructive: true,
    body: (v) => v,
  },
  "bundle-collection-save": {
    description: "Create or edit a reusable bundle product collection. An edit requires the collection ID and expected revision.",
    schema: bundleCollectionInput,
    mode: "api",
    method: "POST",
    route: () => "/bundle-collections",
    destructive: true,
    body: (v) => v,
  },
  "release-publish": {
    description:
      "Publish a WordPress ZIP from a local file with structured metadata. Inspect release inventory after an uncertain response.",
    schema: z
      .object({
        product: slug,
        version,
        file: path,
        metadata: z
          .object({
            changelog: z.string().max(30000),
            minWp: z.string().max(60).optional(),
            minPhp: z.string().max(60).optional(),
            minFree: z.string().max(60).optional(),
            tested: z.string().max(60).optional(),
          })
          .strict(),
      })
      .strict(),
    mode: "api",
    method: "POST",
    destructive: false,
    route: (v) => `/releases/${routeId(v, "product")}/${routeId(v, "version")}`,
    upload: (v) => ({
      file: String(v.file),
      contentType: "application/zip",
      metadata: v.metadata as Input,
    }),
  },
  "asset-publish": {
    description:
      "Publish a native asset from a local file with structured metadata. Inspect release inventory after an uncertain response.",
    schema: z
      .object({
        product: slug,
        version,
        file: path,
        metadata: z
          .object({
            target: id,
            filename,
            changelog: z.string().max(6000),
            signature: z.string().min(1).max(2048).optional(),
            minSystemVersion: z.string().min(1).max(100).optional(),
          })
          .strict(),
      })
      .strict(),
    mode: "api",
    method: "POST",
    destructive: false,
    route: (v) => `/assets/${routeId(v, "product")}/${routeId(v, "version")}`,
    upload: (v) => ({
      file: String(v.file),
      contentType: "application/octet-stream",
      metadata: v.metadata as Input,
    }),
  },
  "owner-sessions": {
    description: "List the authenticated seller's sessions.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: () => "/api/v1/platform/account/sessions",
    readOnly: true,
  },
  "owner-session-revoke": {
    description:
      "Revoke a seller session; revoking the current session signs it out.",
    schema: z.object({ id }).strict(),
    mode: "request",
    method: "POST",
    destructive: true,
    route: () => "/api/v1/platform/account/sessions/revoke",
    body: (v) => v,
  },
  "owner-sessions-revoke-others": {
    description: "Revoke the seller's other sessions.",
    schema: empty,
    mode: "request",
    method: "POST",
    destructive: true,
    route: () => "/api/v1/platform/account/sessions/revoke-others",
    body: () => ({}),
  },
  "owner-sessions-revoke-all": {
    description: "Revoke all seller sessions, including the current session.",
    schema: empty,
    mode: "request",
    method: "POST",
    destructive: true,
    route: () => "/api/v1/platform/account/sessions/revoke-all",
    body: () => ({}),
  },
  "buyer-me": {
    description:
      "Inspect the signed-in buyer's licenses, installations and releases.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/me`,
    readOnly: true,
  },
  "buyer-notifications": {
    description: "Read the signed-in buyer's notices.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/notifications`,
    readOnly: true,
  },
  "buyer-notification-dismiss": {
    description: "Dismiss a buyer notice.",
    schema: z.object({ id }).strict(),
    mode: "request",
    method: "POST",
    destructive: true,
    route: (v, e) =>
      `${tenantPath(e)}/notifications/${routeId(v, "id")}/dismiss`,
    body: () => ({}),
  },
  "buyer-installation-deactivate": {
    description: "Deactivate an installation owned by the signed-in buyer.",
    schema: z.object({ id }).strict(),
    mode: "request",
    method: "POST",
    destructive: true,
    route: (v, e) =>
      `${tenantPath(e)}/installations/${routeId(v, "id")}/deactivate`,
    body: () => ({}),
  },
  "buyer-key-replace": {
    description:
      "Replace a buyer license key and revoke existing installation tokens. The new key is written to a new private file; do not retry after an uncertain response.",
    schema: z.object({ id, output: path }).strict(),
    mode: "request",
    method: "POST",
    destructive: true,
    route: (v, e) => `${tenantPath(e)}/licenses/${routeId(v, "id")}/key`,
    body: () => ({}),
    output: (v) => String(v.output),
  },
  "buyer-data-export": {
    description:
      "Write the buyer's private data export to a new owner-only file.",
    schema: z.object({ output: path }).strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/account/export`,
    output: (v) => String(v.output),
    readOnly: true,
  },
  "buyer-closure-status": {
    description: "Read the buyer's account closure request and blockers.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/account/closure`,
    readOnly: true,
  },
  "buyer-closure-request": {
    description:
      "Request account closure; completion remains an operator procedure.",
    schema: empty,
    mode: "request",
    method: "POST",
    destructive: true,
    route: (_v, e) => `${tenantPath(e)}/account/closure`,
    body: () => ({}),
  },
  "buyer-logout": {
    description: "Sign out the current buyer session.",
    schema: empty,
    mode: "request",
    method: "POST",
    destructive: true,
    route: (_v, e) => `${tenantPath(e)}/auth/logout`,
    body: () => ({}),
  },
  "buyer-release-download": {
    description:
      "Download a buyer's entitled WordPress release into a new private file.",
    schema: z.object({ licenseId: id, releaseId: uuid, output: path }).strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) =>
      `${tenantPath(e)}/licenses/${routeId(v, "licenseId")}/releases/${routeId(v, "releaseId")}/download`,
    output: (v) => String(v.output),
    readOnly: true,
  },
  "buyer-asset-download": {
    description:
      "Download a buyer's entitled native asset into a new private file.",
    schema: z.object({ licenseId: id, assetId: uuid, output: path }).strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) =>
      `${tenantPath(e)}/licenses/${routeId(v, "licenseId")}/assets/${routeId(v, "assetId")}/download`,
    output: (v) => String(v.output),
    readOnly: true,
  },
  "installation-release-download": {
    description:
      "Download an entitled WordPress release with an activation bearer token into a new private file.",
    schema: z.object({ releaseId: uuid, output: path }).strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) => `${tenantPath(e)}/packages/${routeId(v, "releaseId")}`,
    output: (v) => String(v.output),
    readOnly: true,
  },
  "installation-asset-download": {
    description:
      "Download an entitled native asset with an activation bearer token into a new private file.",
    schema: z
      .object({ product: slug, assetId: uuid, filename, output: path })
      .strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) =>
      `${tenantPath(e)}/packages/${routeId(v, "product")}/assets/${routeId(v, "assetId")}/${routeId(v, "filename")}`,
    output: (v) => String(v.output),
    readOnly: true,
  },
  "update-joomla": {
    description: "Read an authenticated Joomla update feed.",
    schema: z.object({ product: slug }).strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) =>
      `${tenantPath(e)}/updates/joomla/${routeId(v, "product")}.xml`,
    textResponse: true,
    readOnly: true,
  },
  "update-electron": {
    description: "Read an authenticated Electron update feed.",
    schema: z
      .object({
        product: slug,
        target: id,
        filename: z.enum([
          "latest.yml",
          "latest-mac.yml",
          "latest-linux.yml",
          "latest-linux-arm64.yml",
        ]),
      })
      .strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) =>
      `${tenantPath(e)}/updates/electron/${routeId(v, "product")}/${routeId(v, "target")}/${routeId(v, "filename")}`,
    textResponse: true,
    readOnly: true,
  },
  "update-tauri": {
    description: "Read an authenticated Tauri update feed.",
    schema: z
      .object({ product: slug, target: id, currentVersion: version })
      .strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) =>
      `${tenantPath(e)}/updates/tauri/${routeId(v, "product")}/${routeId(v, "target")}/${routeId(v, "currentVersion")}`,
    textResponse: true,
    readOnly: true,
  },
  "update-sparkle": {
    description: "Read an authenticated Sparkle appcast.",
    schema: z.object({ product: slug, target: id }).strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) =>
      `${tenantPath(e)}/updates/sparkle/${routeId(v, "product")}/${routeId(v, "target")}/appcast.xml`,
    textResponse: true,
    readOnly: true,
  },
  "update-jetbrains": {
    description: "Read an authenticated JetBrains update feed.",
    schema: z
      .object({
        product: slug,
        build: z.string().max(100).optional(),
        os: z.string().max(100).optional(),
        arch: z.string().max(100).optional(),
      })
      .strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) =>
      `${tenantPath(e)}/updates/jetbrains/${routeId(v, "product")}/updatePlugins.xml?${new URLSearchParams(Object.fromEntries(["build", "os", "arch"].filter((k) => v[k] !== undefined).map((k) => [k, String(v[k])])))}`,
    textResponse: true,
    readOnly: true,
  },
  "update-generic": {
    description: "Read an authenticated generic update feed.",
    schema: z
      .object({ product: slug, target: id, currentVersion: version.optional() })
      .strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) =>
      `${tenantPath(e)}/updates/generic/${routeId(v, "product")}/${routeId(v, "target")}${v.currentVersion === undefined ? "" : `?currentVersion=${encodeURIComponent(String(v.currentVersion))}`}`,
    textResponse: true,
    readOnly: true,
  },
  "licenses-list": {
    description:
      "List and filter workspace licenses by product, provenance, status, expiring window, or search query.",
    schema: z
      .object({
        ...licenseFilters,
        limit: z.number().int().min(1).max(500).optional(),
        after: id.max(64).optional(),
      })
      .strict(),
    mode: "api",
    method: "GET",
    readOnly: true,
    destructive: false,
    route: (v) =>
      queryRoute("/licenses", v, [...licenseFilterKeys, "limit", "after"]),
  },
  "licenses-export": {
    description:
      "Export filtered workspace licenses as CSV or JSON to a new private file (requires data:export scope).",
    schema: z
      .object({
        format: z.enum(["csv", "json"]).optional(),
        ...licenseFilters,
        output: path,
      })
      .strict(),
    mode: "api",
    method: "GET",
    readOnly: true,
    destructive: false,
    route: (v) =>
      queryRoute("/licenses/export", v, ["format", ...licenseFilterKeys]),
    output: (v) => String(v.output),
  },
  "license-detail": {
    description:
      "Inspect one license and a bounded page of installations. Pass nextCursor as after to continue.",
    schema: z
      .object({
        id,
        after: id.optional(),
        limit: z.number().int().min(1).max(500).optional(),
      })
      .strict(),
    mode: "api",
    method: "GET",
    destructive: false,
    route: (v) =>
      `/licenses/${routeId(v, "id")}?${new URLSearchParams({ ...(v.after === undefined ? {} : { after: String(v.after) }), ...(v.limit === undefined ? {} : { limit: String(v.limit) }) })}`,
    readOnly: true,
  },
  "license-update": {
    description:
      "Update a license's internal note, or adjust expiration and seat allowance on a complimentary license.",
    schema: z
      .object({
        id: id.max(64),
        internalNote: z.string().trim().max(2000).nullable().optional(),
        expiresAt: z.number().int().positive().max(8640000000000000).optional(),
        siteAllowance: z.number().int().min(1).max(100000).optional(),
      })
      .strict()
      .refine(
        (v) =>
          v.internalNote !== undefined ||
          v.expiresAt !== undefined ||
          v.siteAllowance !== undefined,
        "Provide at least one field to update.",
      ),
    mode: "api",
    method: "PATCH",
    destructive: true,
    route: (v) => `/licenses/${routeId(v, "id")}`,
    body: (v) => ({
      ...(v.internalNote === undefined ? {} : { internalNote: v.internalNote }),
      ...(v.expiresAt === undefined ? {} : { expiresAt: v.expiresAt }),
      ...(v.siteAllowance === undefined ? {} : { siteAllowance: v.siteAllowance }),
    }),
  },
  "license-installation-deactivate": {
    description: "Deactivate an installation on a seller's license.",
    schema: z.object({ id: id.max(64), installationId: id.max(64) }).strict(),
    mode: "api",
    method: "POST",
    destructive: true,
    route: (v) =>
      `/licenses/${routeId(v, "id")}/installations/${routeId(v, "installationId")}/deactivate`,
    body: () => ({}),
  },
  "license-complimentary": {
    description:
      "Issue an emailed complimentary license; reuse requestId and identical details after an uncertain response.",
    schema: z
      .object({
        email: z.email().max(254),
        productId: id,
        siteAllowance: z.number().int().min(1).max(100000),
        expiresAt: z.number().int().positive(),
        note: z.string().max(2000).optional(),
        requestId: uuid,
        confirm: z.literal(true),
      })
      .strict(),
    mode: "api",
    method: "POST",
    destructive: false,
    route: () => "/licenses/complimentary",
    body: (v) => v,
  },
  "job-retry": {
    description: "Retry one failed seller work or email job.",
    schema: z.object({ table: queue, id }).strict(),
    mode: "api",
    method: "POST",
    destructive: false,
    route: (v) => `/jobs/${v.table}/${routeId(v, "id")}/retry`,
    body: () => ({}),
  },
  "jobs-retry-failed": {
    description:
      "Retry a bounded set of failed seller jobs after resolving the failure.",
    schema: z
      .object({
        table: queue,
        limit: z.number().int().min(1).max(500).optional(),
      })
      .strict(),
    mode: "api",
    method: "POST",
    destructive: false,
    route: (v) => `/jobs/${v.table}/retry-failed`,
    body: (v) => (v.limit === undefined ? {} : { limit: v.limit }),
  },
  "platform-job-retry": {
    description: "Retry one failed platform job.",
    schema: z.object({ table: platformQueue, id }).strict(),
    mode: "operator-api",
    method: "POST",
    destructive: false,
    route: (v) => `/jobs/${v.table}/${routeId(v, "id")}/retry`,
    body: () => ({}),
  },
  "platform-jobs-retry-failed": {
    description: "Retry a bounded set of failed platform jobs.",
    schema: z
      .object({
        table: platformQueue,
        limit: z.number().int().min(1).max(500).optional(),
      })
      .strict(),
    mode: "operator-api",
    method: "POST",
    destructive: false,
    route: (v) => `/jobs/${v.table}/retry-failed`,
    body: (v) => (v.limit === undefined ? {} : { limit: v.limit }),
  },
  analytics: {
    description:
      "Read recurring revenue (MRR/ARR), retention counts, and per-product license analytics.",
    schema: empty,
    mode: "api",
    method: "GET",
    readOnly: true,
    destructive: false,
    route: () => "/analytics",
  },
  reports: {
    description: "Read daily download and storage reports.",
    schema: z
      .object({ days: z.number().int().min(1).max(365).optional() })
      .strict(),
    mode: "api",
    method: "GET",
    destructive: false,
    route: (v) =>
      `/operations/reports${v.days === undefined ? "" : `?days=${v.days}`}`,
    readOnly: true,
  },
  "operations-settings": {
    description: "Update operating thresholds and notice settings.",
    schema: z.object({ settings: operationsSettings }).strict(),
    mode: "api",
    method: "PUT",
    destructive: true,
    route: () => "/operations/settings",
    body: (v) => v.settings as Input,
  },
  "webhook-create": {
    description:
      "Create a webhook. The signing secret is returned once and is sensitive.",
    schema: z
      .object({
        url: z.string().url().max(1000),
        events: z.array(event).min(1).max(9),
      })
      .strict(),
    mode: "api",
    method: "POST",
    destructive: false,
    route: () => "/webhooks",
    body: (v) => v,
  },
  "webhook-rotate": {
    description:
      "Rotate a webhook signing secret; the new secret is returned once.",
    schema: z.object({ id: uuid }).strict(),
    mode: "api",
    method: "POST",
    destructive: true,
    route: (v) => `/webhooks/${routeId(v, "id")}/rotate`,
    body: () => ({}),
  },
  "webhook-delete": {
    description: "Disable a webhook and cancel queued deliveries.",
    schema: z.object({ id: uuid }).strict(),
    mode: "api",
    method: "DELETE",
    destructive: true,
    route: (v) => `/webhooks/${routeId(v, "id")}`,
    body: () => ({}),
  },
  "webhook-retry": {
    description: "Retry a failed webhook delivery by its 64-character hash.",
    schema: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    mode: "api",
    method: "POST",
    destructive: false,
    route: (v) => `/webhook-deliveries/${routeId(v, "id")}/retry`,
    body: () => ({}),
  },
  "export-list": {
    description: "List current workspace export handles.",
    schema: empty,
    mode: "api",
    method: "GET",
    destructive: false,
    route: () => "/exports",
    readOnly: true,
  },
  "export-delete": {
    description: "Delete a saved workspace export.",
    schema: z.object({ id: uuid }).strict(),
    mode: "api",
    method: "DELETE",
    destructive: true,
    route: (v) => `/exports/${routeId(v, "id")}`,
    body: () => ({}),
  },
  catalog: {
    description: "Read the public workspace catalog.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/catalog`,
    readOnly: true,
  },
  "checkout-create": {
    description:
      "Start a buyer checkout session for a plan, optionally applying a promotion code or renewing an existing license in place.",
    schema: z
      .object({
        planId: id.max(200),
        email: z.email().max(254),
        uiMode: z.enum(["hosted", "elements"]).optional(),
        promotionCode: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9_-]{1,64}$/)
          .optional(),
        renewLicenseId: uuid.optional(),
      })
      .strict(),
    mode: "request",
    method: "POST",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/checkout`,
    body: (v) => v,
  },
  "bundle-checkout-create": {
    description: "Start a one-time bundle checkout for an offer revision and selected product IDs. Reuse the request ID when retrying the same purchase.",
    schema: bundleCheckoutInput.extend({ offerId: id.max(64), email: z.email().max(254) }),
    mode: "request",
    method: "POST",
    route: (v, e) => `${tenantPath(e)}/bundle-offers/${routeId(v, "offerId")}/checkout`,
    body: ({ offerId: _offerId, ...checkout }) => checkout,
  },
  "activation-status": {
    description:
      "Read the current installation status using ENTITLE_AUTHORIZATION with an activation bearer token.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/activation`,
    readOnly: true,
  },
  "activation-deactivate": {
    description:
      "Deactivate the installation authenticated by ENTITLE_AUTHORIZATION.",
    schema: empty,
    mode: "request",
    method: "POST",
    destructive: true,
    route: (_v, e) => `${tenantPath(e)}/deactivate`,
    body: () => ({}),
  },
  "update-check": {
    description: "Check the WordPress update feed with an activation token.",
    schema: z.object({ product: id }).strict(),
    mode: "request",
    method: "GET",
    destructive: false,
    route: (v, e) => `${tenantPath(e)}/updates/${routeId(v, "product")}`,
    readOnly: true,
  },
  "owner-me": {
    description: "Inspect the interactive seller session and memberships.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: () => "/api/v1/platform/me",
    readOnly: true,
  },
  "owner-verification-request": {
    description:
      "Request fresh email verification for a sensitive owner action.",
    schema: z
      .object({
        purpose: z.enum([
          "security_enroll",
          "recovery_codes",
          "billing",
          "tenant_transfer",
        ]),
      })
      .strict(),
    mode: "request",
    method: "POST",
    destructive: false,
    route: () => "/api/v1/platform/account/verification/request",
    body: (v) => v,
  },
  "workspace-create": {
    description:
      "Create a hosted workspace with an interactive seller session and CSRF token.",
    schema: z
      .object({
        slug: z
          .string()
          .min(1)
          .max(63)
          .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
        name: z.string().min(1).max(200),
      })
      .strict(),
    mode: "request",
    method: "POST",
    destructive: false,
    route: () => "/api/v1/platform/tenants",
    body: (v) => v,
  },
  "owner-publishers": {
    description:
      "List trusted CI publishers and available OIDC providers using an owner session.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    readOnly: true,
    route: (_v, e) => `${tenantPath(e)}/seller/oidc/publishers`,
  },
  "owner-publisher-create": {
    description:
      "Trust one product and CI identity. Requires independently provisioned hardware approval bound to this exact publisher input.",
    schema: publisherInputSchema,
    mode: "request",
    method: "POST",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/oidc/publishers`,
    body: (v) => v,
  },
  "owner-publisher-revoke": {
    description:
      "Revoke a trusted publisher and its active CI credentials. Requires independently provisioned hardware approval for this publisher ID.",
    schema: z.object({ id: uuid }).strict(),
    mode: "request",
    method: "POST",
    destructive: true,
    route: (v, e) =>
      `${tenantPath(e)}/seller/oidc/publishers/${routeId(v, "id")}/revoke`,
    body: () => ({}),
  },
  "owner-recovery-status": {
    description: "View restricted recovery status and CSRF token.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: () => "/api/v1/platform/account/recovery/status",
    readOnly: true,
  },
  "owner-recovery-channel-request": {
    description: "Request confirmation at the existing recovery email.",
    schema: empty,
    mode: "request",
    method: "POST",
    destructive: false,
    route: () => "/api/v1/platform/account/recovery/channel/request",
    body: (v) => v,
  },
  "owner-recovery-channel-consume": {
    description:
      "Confirm the separate recovery email in this restricted session.",
    schema: z.object({ token: z.string().min(1).max(200) }).strict(),
    mode: "request",
    method: "POST",
    destructive: false,
    route: () => "/api/v1/platform/account/recovery/channel/consume",
    body: (v) => v,
  },
  "owner-recovery-complete": {
    description:
      "Complete ordinary recovery with a fresh replacement-key proof; invalidates sessions and publishing delegations.",
    schema: empty,
    mode: "request",
    method: "POST",
    destructive: true,
    route: () => "/api/v1/platform/account/recovery/complete",
    body: (v) => v,
  },
  "owner-recovery-cancel": {
    description:
      "Cancel a recovery flow; other sessions require a fresh original-key proof.",
    schema: z.object({ flowId: uuid }).strict(),
    mode: "request",
    method: "POST",
    destructive: true,
    route: () => "/api/v1/platform/account/recovery/cancel",
    body: (v) => v,
  },
  "owner-security": {
    description:
      "List enrolled passkeys, security keys and email-link fallback settings without secret material.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    readOnly: true,
    route: () => "/api/v1/platform/account/security",
  },
  "owner-reauth-options": {
    description:
      "Start passkey or security key verification bound to an exact publisher change or factor enrollment.",
    schema: strongIntentSchema,
    mode: "request",
    method: "POST",
    destructive: false,
    route: () => "/api/v1/platform/account/reauth/options",
    body: (v) => v,
  },
  "owner-email-login": {
    description:
      "Enable or disable email-link sign-in. Requires fresh passkey or security key approval for the exact enabled value.",
    schema: z.object({ enabled: z.boolean() }).strict(),
    mode: "request",
    method: "POST",
    destructive: true,
    route: () => "/api/v1/platform/account/security/email-login",
    body: (v) => v,
  },
  "owner-factor-remove": {
    description:
      "Remove a registered passkey or security key with fresh action-bound WebAuthn approval. The last key cannot be removed when email sign-in is disabled.",
    schema: z.object({ id: uuid }).strict(),
    mode: "request",
    method: "POST",
    destructive: true,
    route: (v) =>
      `/api/v1/platform/account/security/factors/${routeId(v, "id")}/remove`,
    body: () => ({}),
  },
  "owner-keys": {
    description: "List automation keys using an interactive owner session.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/keys`,
    readOnly: true,
  },
  "owner-key-create": {
    description:
      "Create a scoped automation key using an owner session, CSRF token, and fresh api_keys verification. The key is returned once.",
    schema: z
      .object({
        name: z.string().min(1).max(150),
        scopes: z
          .array(
            z.enum([
              "read",
              "catalog:write",
              "releases:write",
              "licenses:write",
              "billing:reconcile",
              "operations:write",
              "data:export",
            ]),
          )
          .min(1)
          .optional(),
        expiresInDays: z.number().int().min(1).max(365).optional(),
      })
      .strict(),
    mode: "request",
    method: "POST",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/keys`,
    body: (v) => v,
  },
  "owner-key-revoke": {
    description: "Revoke an automation key with fresh api_keys verification.",
    schema: z.object({ id }).strict(),
    mode: "request",
    method: "POST",
    destructive: true,
    route: (v, e) => `${tenantPath(e)}/seller/keys/${routeId(v, "id")}/revoke`,
    body: () => ({}),
  },
  "stripe-connect": {
    description:
      "Request a Stripe Connect URL using an interactive owner session; complete authorization in the same signed-in browser session.",
    schema: empty,
    mode: "request",
    method: "POST",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/stripe/connect`,
    body: () => ({}),
  },
  "platform-checkout": {
    description:
      "Request a platform subscription checkout URL using an owner session.",
    schema: z.object({ tier: z.enum(["starter", "pro"]).optional() }).strict(),
    mode: "request",
    method: "POST",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/platform/checkout`,
    body: (v) => v,
  },
  "platform-portal": {
    description:
      "Request the platform subscription portal URL using an owner session.",
    schema: empty,
    mode: "request",
    method: "POST",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/platform/portal`,
    body: () => ({}),
  },
  "sandbox-status": {
    description: "Inspect the sandbox using an interactive owner session.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/sandbox`,
    readOnly: true,
  },
  "sandbox-create": {
    description:
      "Create a fixture or Stripe-test sandbox using an interactive owner session.",
    schema: z.object({ mode: z.enum(["fixture", "stripe"]) }).strict(),
    mode: "request",
    method: "POST",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/sandbox`,
    body: (v) => v,
  },
  "sandbox-purchase": {
    description:
      "Create a sandbox fixture purchase to the verified seller email.",
    schema: z.object({ planId: id }).strict(),
    mode: "request",
    method: "POST",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/sandbox/purchase`,
    body: (v) => v,
  },
  "promotions-list": {
    description: "List active Stripe promotion codes for this workspace.",
    schema: empty,
    mode: "api",
    method: "GET",
    readOnly: true,
    destructive: false,
    route: () => "/promotions",
  },
  "commerce-settings": {
    description: "Read interactive owner commerce settings.",
    schema: empty,
    mode: "request",
    method: "GET",
    destructive: false,
    route: (_v, e) => `${tenantPath(e)}/seller/commerce/settings`,
    readOnly: true,
  },
  "commerce-settings-update": {
    description: "Update interactive owner commerce settings.",
    schema: z.object({ settings: commerceSettings }).strict(),
    mode: "request",
    method: "PUT",
    destructive: true,
    route: (_v, e) => `${tenantPath(e)}/seller/commerce/settings`,
    body: (v) => v.settings as Input,
  },
  "commerce-tax-code": {
    description: "Set a product Stripe tax code using an owner session.",
    schema: z
      .object({
        id,
        taxCode: z
          .string()
          .regex(/^txcd_\d{8}$/)
          .nullable(),
      })
      .strict(),
    mode: "request",
    method: "PUT",
    destructive: true,
    route: (v, e) =>
      `${tenantPath(e)}/seller/commerce/products/${routeId(v, "id")}/tax-code`,
    body: (v) => ({ taxCode: v.taxCode }),
  },
};

export const operationToolName = (name: string) =>
  `entitle_op_${name.replaceAll("-", "_")}`;

export function describeOperations(name?: string) {
  if (name === undefined)
    return Object.entries(agentOperations).map(([command, { description }]) => ({
      command,
      description,
    }));
  if (!Object.hasOwn(agentOperations, name)) throw Error("Unknown structured operation.");
  const { description, schema, mode, method } = agentOperations[name]!;
  return {
    command: name,
    tool: operationToolName(name),
    description,
    mode,
    method,
    inputSchema: z.toJSONSchema(schema, { io: "input" }),
  };
}

export async function runAgentOperation(
  name: string,
  value: unknown,
  env: NodeJS.ProcessEnv,
  io: Pick<Console, "log">,
) {
  const operation = agentOperations[name];
  if (!operation) throw Error("Unknown operation.");
  const input = operation.schema.parse(value) as Input;
  const upload = operation.upload?.(input);
  const output = operation.output?.(input);
  await genericApi(
    operation.mode,
    [
      operation.method,
      operation.route(input, env),
      ...(upload
        ? ["--upload", upload.file, "--content-type", upload.contentType]
        : []),
      ...(output ? ["--output", output] : []),
    ],
    env,
    io,
    operation.body?.(input),
    {
      ...(operation.textResponse ? { responseMode: "text" as const } : {}),
      ...(upload ? { inlineMetadata: upload.metadata } : {}),
    },
  );
}

export async function runAgentCli(
  name: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  io: Pick<Console, "log">,
) {
  if (name === "job-retry" && args.length === 2)
    return runAgentOperation(name, { table: args[0], id: args[1] }, env, io);
  if (args.length > 1)
    throw Error(
      "Supply one JSON input file, or omit it for an operation without arguments.",
    );
  const input = args[0]
    ? (JSON.parse((await readRegularFile(args[0])).toString("utf8")) as unknown)
    : {};
  return runAgentOperation(name, input, env, io);
}
