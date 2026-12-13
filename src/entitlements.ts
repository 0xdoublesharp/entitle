import { generateKeyPairSync, sign, verify } from "node:crypto";
import { z } from "zod";
import { seal, unseal } from "./crypto.ts";
import { lock, type DB, type License, type Plan } from "./db.ts";
import { AppError, check } from "./errors.ts";
import { effectiveLicense, entitlementEnd } from "./licensing.ts";

export const featureValueSchema = z.union([
  z.boolean(),
  z.number().finite(),
  z.string().max(120),
]);
export type FeatureValue = z.infer<typeof featureValueSchema>;

export const featureMapSchema = z.record(
  z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  featureValueSchema,
);
export type FeatureMap = z.infer<typeof featureMapSchema>;

export interface EntitlementProofPayload {
  v: 1;
  tenant: string;
  product: string;
  licenseId: string;
  installationId?: string;
  planId: string | null;
  entitled: boolean;
  paidThrough: number;
  siteAllowance: number;
  features: Record<string, boolean | number | string>;
  issuedAt: number;
  refreshAfter: number;
}

const entitlementProofSchema = z
  .object({
    v: z.literal(1),
    tenant: z.string().min(1),
    product: z.string().min(1),
    licenseId: z.string().min(1),
    installationId: z.string().min(1).optional(),
    planId: z.string().min(1).nullable(),
    entitled: z.boolean(),
    paidThrough: z.number(),
    siteAllowance: z.number().int().nonnegative(),
    features: featureMapSchema,
    issuedAt: z.number(),
    refreshAfter: z.number(),
  })
  .strict();

export function parseFeatureMap(
  raw: string | null | undefined,
): Record<string, boolean | number | string> {
  if (!raw) return {};
  try {
    const parsed = featureMapSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export function mergeFeatures(
  planFeatures: Record<string, boolean | number | string>,
  licenseOverrides: Record<string, boolean | number | string>,
): Record<string, boolean | number | string> {
  return { ...planFeatures, ...licenseOverrides };
}

export async function ensureTenantSigningKey(
  db: DB,
  tenantId: string,
  secret: string,
): Promise<{ publicKeyPem: string; privateKeyPem: string }> {
  return db.transaction(async (tx) => {
    await lock(tx, "schema", tenantId);
    const row = (await tx("tenants")
      .where({ id: tenantId })
      .first<{
        signing_public_key: string | null;
        signing_private_key_cipher: string | null;
      }>("signing_public_key", "signing_private_key_cipher"))!;
    if (row.signing_public_key) {
      return {
        publicKeyPem: row.signing_public_key,
        privateKeyPem: unseal<string>(row.signing_private_key_cipher!, secret),
      };
    }
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    await tx("tenants")
      .where({ id: tenantId })
      .update({
        signing_public_key: publicKey,
        signing_private_key_cipher: seal(privateKey, secret),
      });
    return { publicKeyPem: publicKey, privateKeyPem: privateKey };
  });
}

export function signEntitlementProof(
  payload: EntitlementProofPayload,
  privateKeyPem: string,
): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signature = sign(
    null,
    Buffer.from(body, "utf8"),
    privateKeyPem,
  ).toString("base64url");
  return `${body}.${signature}`;
}

export function verifyEntitlementProof(
  token: string,
  publicKeyPem: string,
): EntitlementProofPayload {
  const parts = token.split(".");
  check(
    parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0,
    400,
    "invalid_entitlement_proof",
    "Malformed entitlement proof.",
  );
  const [body, sig] = parts as [string, string];
  let valid: boolean;
  try {
    valid = verify(
      null,
      Buffer.from(body),
      publicKeyPem,
      Buffer.from(sig, "base64url"),
    );
  } catch {
    valid = false;
  }
  check(
    valid,
    400,
    "invalid_entitlement_proof",
    "Entitlement proof signature is invalid.",
  );
  try {
    return entitlementProofSchema.parse(
      JSON.parse(Buffer.from(body, "base64url").toString("utf8")),
    ) as EntitlementProofPayload;
  } catch {
    throw new AppError(
      400,
      "invalid_entitlement_proof",
      "Entitlement proof payload is invalid.",
    );
  }
}

export async function resolveLicenseFeatures(
  db: DB,
  tenantId: string,
  license: {
    id: string;
    plan_id: string | null;
    feature_overrides?: string | null;
  },
): Promise<Record<string, boolean | number | string>> {
  const plan = license.plan_id
    ? await db<Plan>("plans")
        .where({ tenant_id: tenantId, id: license.plan_id })
        .first("features")
    : undefined;
  return mergeFeatures(
    parseFeatureMap(plan?.features),
    parseFeatureMap(license.feature_overrides),
  );
}

export async function buildSignedEntitlement(
  db: DB,
  tenant: { id: string; slug: string },
  secret: string,
  license: License,
  productSlug: string,
  installationId?: string,
  now = Date.now(),
): Promise<{
  publicKey: string;
  proof: string;
  payload: EntitlementProofPayload;
}> {
  const [{ publicKeyPem, privateKeyPem }, effective] = await Promise.all([
    ensureTenantSigningKey(db, tenant.id, secret),
    effectiveLicense(license, db, tenant.id, now),
  ]);
  const features = await resolveLicenseFeatures(db, tenant.id, effective);
  const paidThrough = entitlementEnd(effective);
  const entitled =
    effective.tenant_id === tenant.id &&
    paidThrough > now &&
    !effective.revoked &&
    !effective.refund_revoked &&
    !effective.suspended;
  const payload: EntitlementProofPayload = {
    v: 1,
    tenant: tenant.slug,
    product: productSlug,
    licenseId: effective.id,
    ...(installationId !== undefined ? { installationId } : {}),
    planId: effective.plan_id,
    entitled,
    paidThrough,
    siteAllowance: effective.site_allowance,
    features,
    issuedAt: now,
    refreshAfter: now + 86400000,
  };
  return {
    publicKey: publicKeyPem,
    proof: signEntitlementProof(payload, privateKeyPem),
    payload,
  };
}
