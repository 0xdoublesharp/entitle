import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { appUrl } from "../packages/shared/app-path.ts";
import {
  ActivationPairings,
  getIntegrationDiagnostics,
} from "./activation-pairings.ts";
import { lock, type License } from "./db.ts";
import {
  buildSignedEntitlement,
  ensureTenantSigningKey,
  featureMapSchema,
} from "./entitlements.ts";
import { check } from "./errors.ts";
import { apiLimit, type TenantContextFor } from "./tenant-api.ts";

const bounded = z.string().min(1).max(200);
const empty = z.object({}).strict();
const userCodeParams = z.object({ userCode: z.string().min(1).max(32) });
const idParams = z.object({ id: bounded });

const startPairingInput = z
  .object({
    product: bounded,
    installationId: z.string().min(8).max(150),
    siteUrl: z.url().max(500).optional(),
    installationLabel: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[^\p{Cc}]*$/u)
      .optional(),
    kind: z.enum(["browser", "device"]),
    codeChallenge: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43,128}$/)
      .optional(),
  })
  .strict();

const exchangePairingInput = z
  .object({
    deviceCode: z.string().min(16).max(200),
    codeVerifier: z.string().min(43).max(128).optional(),
  })
  .strict();

const approvePairingInput = z
  .object({
    licenseId: bounded,
  })
  .strict();

const featuresBody = z
  .object({
    features: featureMapSchema,
  })
  .strict();

const diagnosticsQuery = z
  .object({
    productId: bounded.optional(),
  })
  .strict();

export async function activationPairingPublicRoutes(
  api: FastifyInstance,
  context: TenantContextFor,
) {
  api.get("/signing-key", { config: apiLimit(60) }, async (req) => {
    const { db, tenant, config } = context(req);
    const { publicKeyPem } = await ensureTenantSigningKey(
      db,
      tenant.id,
      config.secret,
    );
    return {
      tenant: tenant.slug,
      algorithm: "Ed25519",
      publicKey: publicKeyPem,
    };
  });

  api.post("/activations/pair/start", { config: apiLimit(20) }, async (req) => {
    const { db, licensing, tenant, config } = context(req);
    const input = startPairingInput.parse(req.body);
    const pairing = await new ActivationPairings(db, licensing, tenant).start(input);
    return {
      ...pairing,
      verificationUrl: appUrl(config, `/t/${tenant.slug}#pair`),
    };
  });

  api.post(
    "/activations/pair/exchange",
    { config: apiLimit(30) },
    async (req) => {
      const { db, licensing, tenant, config } = context(req);
      const input = exchangePairingInput.parse(req.body);
      const result = await new ActivationPairings(
        db,
        licensing,
        tenant,
      ).exchange(input);
      if (result.status === "pending") return result;

      const license = (await db<License>("licenses")
        .where({ tenant_id: tenant.id, id: result.licenseId })
        .first())!;
      const product = (await db("products")
        .where({ tenant_id: tenant.id, id: license.product_id })
        .first<{ slug: string }>("slug"))!;
      const signed = await buildSignedEntitlement(
        db,
        tenant,
        config.secret,
        license,
        product.slug,
        result.installationId,
      );
      return {
        ...result,
        entitlementProof: signed.proof,
        features: signed.payload.features,
      };
    },
  );
}

export async function activationPairingBuyerRoutes(
  api: FastifyInstance,
  context: TenantContextFor,
) {
  api.get(
    "/account/pairings/:userCode",
    { config: apiLimit(30) },
    async (req) => {
      const { db, licensing, tenant, auth } = context(req);
      await auth.customer(req, false);
      const { userCode } = userCodeParams.parse(req.params);
      return new ActivationPairings(db, licensing, tenant).describeForBuyer(
        userCode,
      );
    },
  );

  api.post(
    "/account/pairings/:userCode/approve",
    { config: apiLimit(20) },
    async (req) => {
      const { db, licensing, tenant, auth } = context(req);
      const { customer } = await auth.customer(req, true);
      const { userCode } = userCodeParams.parse(req.params);
      const { licenseId } = approvePairingInput.parse(req.body);
      return new ActivationPairings(db, licensing, tenant).approve(
        userCode,
        customer.id,
        licenseId,
      );
    },
  );

  api.post(
    "/account/pairings/:userCode/deny",
    { config: apiLimit(20) },
    async (req) => {
      empty.parse(req.body);
      const { db, licensing, tenant, auth } = context(req);
      const { customer } = await auth.customer(req, true);
      const { userCode } = userCodeParams.parse(req.params);
      return new ActivationPairings(db, licensing, tenant).deny(
        userCode,
        customer.id,
      );
    },
  );

  api.get(
    "/account/licenses/:id/offline-proof",
    { config: apiLimit(30) },
    async (req, reply) => {
      const { db, tenant, auth, config } = context(req);
      const { customer } = await auth.customer(req, false);
      const { id } = idParams.parse(req.params);
      const license = await db<License>("licenses")
        .where({ tenant_id: tenant.id, id, customer_id: customer.id })
        .first();
      check(license, 404, "not_found", "License not found.");
      const product = (await db("products")
        .where({ tenant_id: tenant.id, id: license.product_id })
        .first<{ slug: string }>("slug"))!;
      reply.header("Cache-Control", "no-store");
      return buildSignedEntitlement(
        db,
        tenant,
        config.secret,
        license,
        product.slug,
      );
    },
  );
}

export async function activationPairingSellerRoutes(
  app: FastifyInstance,
  context: TenantContextFor,
  audit: (
    req: FastifyRequest,
    action: string,
    details: Record<string, string>,
  ) => Promise<void>,
) {
  app.get("/diagnostics/integration", { config: apiLimit(60) }, async (req) => {
    const { db, tenant } = context(req);
    const { productId } = diagnosticsQuery.parse(req.query);
    return {
      products: await getIntegrationDiagnostics(db, tenant.id, productId),
    };
  });

  app.patch("/plans/:id/features", { config: apiLimit(30) }, async (req) => {
    const { db, tenant } = context(req);
    const { id } = idParams.parse(req.params);
    const { features } = featuresBody.parse(req.body);
    await db.transaction(async (tx) => {
      await lock(tx, "schema", tenant.id);
      const updated = await tx("plans")
        .where({ tenant_id: tenant.id, id })
        .update({ features: JSON.stringify(features) });
      check(updated === 1, 404, "not_found", "Plan not found.");
    });
    await audit(req, "plan.features_updated", { plan_id: id });
    return { id, features };
  });

  app.patch("/licenses/:id/features", { config: apiLimit(30) }, async (req) => {
    const { db, tenant } = context(req);
    const { id } = idParams.parse(req.params);
    const { features } = featuresBody.parse(req.body);
    await db.transaction(async (tx) => {
      const updated = await tx("licenses")
        .where({ tenant_id: tenant.id, id })
        .increment("lock_version", 1)
        .update({ feature_overrides: JSON.stringify(features) });
      check(updated === 1, 404, "not_found", "License not found.");
    });
    await audit(req, "license.features_updated", { license_id: id });
    return { id, features };
  });
}
