import { checkBasePrice } from "./regional-stripe.ts";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  bundleCatalogEntries,
  bundleCollectionForSeller,
  bundleCollectionInput,
  bundleCollectionReferences,
  bundleOfferForSeller,
  bundleOfferInput,
  parseBundleRules,
  resolveBundleRules,
  validateBundleProductReferences,
  validateBundleRules,
  type BundleCollectionRow,
  type BundleOfferRow,
} from "./bundle-offers.ts";
import { stripeConfigured } from "./config.ts";
import { lock } from "./db.ts";
import { AppError, check } from "./errors.ts";
import { requireTenantCapacity } from "./publication-policy.ts";
import type { TenantContextFor, TenantServices } from "./tenant-api.ts";

type Audit = (
  req: FastifyRequest,
  action: string,
  details: Record<string, string>,
) => Promise<void>;
type Price = Pick<BundleOfferRow, "unit_amount" | "currency">;

async function bundlePrice(
  { config, tenant, stripe }: TenantServices,
  priceId: string,
): Promise<Price> {
  if (config.localBilling) {
    check(
      /^price_local_lifetime_[0-9]+$/.test(priceId),
      409,
      "invalid_price",
      "Choose a one-time fixture price.",
    );
    return { unit_amount: 29900, currency: "usd" };
  }
  check(
    stripeConfigured(config),
    503,
    "billing_unavailable",
    "Stripe billing is not configured.",
  );
  check(
    config.deploymentMode === "standalone" || tenant.stripe_account_id,
    409,
    "stripe_not_connected",
    "Connect a Stripe account first.",
  );
  const price = await stripe.stripe.prices.retrieve(
    priceId,
    {},
    stripe.options(),
  );
  const unitAmount = price.unit_amount;
  check(
    price.id === priceId &&
      price.active &&
      price.type === "one_time" &&
      price.livemode === !!config.stripeLiveMode &&
      unitAmount !== null &&
      Number.isSafeInteger(unitAmount) &&
      unitAmount > 0 &&
      unitAmount <= 99999999 &&
      /^[a-z]{3}$/.test(price.currency),
    409,
    "invalid_price",
    "Choose an active, positive one-time Stripe price.",
  );
  return { unit_amount: unitAmount, currency: price.currency };
}

export async function bundleSellerRoutes(
  app: FastifyInstance,
  context: TenantContextFor,
  audit: Audit,
) {
  app.get("/bundle-offers", async (req) => {
    const { db, tenant } = context(req);
    const [offers, collections] = await Promise.all([
      db<BundleOfferRow>("bundle_offers")
        .where({ tenant_id: tenant.id })
        .orderBy("slug"),
      db<BundleCollectionRow>("bundle_collections")
        .where({ tenant_id: tenant.id })
        .orderBy(["name", "id"]),
    ]);
    return {
      offers: offers.map(bundleOfferForSeller),
      collections: collections.map(bundleCollectionForSeller),
    };
  });

  app.post("/bundle-offers", async (req) => {
    const services = context(req);
    const { db, tenant, config } = services;
    const input = bundleOfferInput.parse(req.body);
    const existing =
      input.id === undefined
        ? undefined
        : await db<BundleOfferRow>("bundle_offers")
            .where({ tenant_id: tenant.id, id: input.id })
            .first();
    if (input.id !== undefined) {
      check(existing, 404, "not_found", "Bundle offer not found.");
      check(
        existing.revision === input.expectedRevision,
        409,
        "bundle_offer_changed",
        "Bundle offer changed. Reload it before saving.",
      );
    }
    const price =
      input.status !== "published" &&
      existing?.stripe_price_id === input.stripePriceId
        ? { unit_amount: existing.unit_amount, currency: existing.currency }
        : await bundlePrice(services, input.stripePriceId);
    const row = await db.transaction(async (tx) => {
      await lock(tx, "schema", tenant.id);
      await requireTenantCapacity(tx, tenant.id, config);
      if (existing) {
        const current = await tx<BundleOfferRow>("bundle_offers")
          .where({ tenant_id: tenant.id, id: existing.id })
          .first("revision");
        check(
          current?.revision === input.expectedRevision,
          409,
          "bundle_offer_changed",
          "Bundle offer changed. Reload it before saving.",
        );
      }
      const slugOwner = await tx<BundleOfferRow>("bundle_offers")
        .where({ tenant_id: tenant.id, slug: input.slug })
        .first("id");
      check(
        !slugOwner || slugOwner.id === existing?.id,
        409,
        "bundle_slug_conflict",
        "This bundle slug is already in use.",
      );
      await checkBasePrice(tx, tenant.id, input.stripePriceId);
      const offerOwner = await tx<BundleOfferRow>("bundle_offers")
        .where({ tenant_id: tenant.id, stripe_price_id: input.stripePriceId })
        .first("id");
      const planOwner = await tx("plans")
        .where({ tenant_id: tenant.id, stripe_price_id: input.stripePriceId })
        .first("id");
      check(
        !planOwner && (!offerOwner || offerOwner.id === existing?.id),
        409,
        "price_conflict",
        "This Stripe price is already used by another offer or plan.",
      );
      validateBundleRules(
        input.rules,
        await bundleCatalogEntries(tx, tenant.id),
        input.status === "published",
      );

      const row: BundleOfferRow = {
        id: existing?.id ?? randomUUID(),
        tenant_id: tenant.id,
        slug: input.slug,
        name: input.name,
        description: input.description,
        status: input.status,
        stripe_price_id: input.stripePriceId,
        ...price,
        rules: JSON.stringify(input.rules),
        revision: (existing?.revision ?? 0) + 1,
        updated_at: Date.now(),
      };
      if (existing)
        await tx("bundle_offers")
          .where({ tenant_id: tenant.id, id: row.id })
          .update(row);
      else await tx("bundle_offers").insert(row);
      return row;
    });
    await audit(req, "bundle_offer.configured", {
      offer_id: row.id,
      status: row.status,
    });
    return { offer: bundleOfferForSeller(row) };
  });

  app.post("/bundle-collections", async (req) => {
    const { db, tenant, config } = context(req);
    const input = bundleCollectionInput.parse(req.body);
    const row = await db.transaction(async (tx) => {
      await lock(tx, "schema", tenant.id);
      await requireTenantCapacity(tx, tenant.id, config);
      const existing =
        input.id === undefined
          ? undefined
          : await tx<BundleCollectionRow>("bundle_collections")
              .where({ tenant_id: tenant.id, id: input.id })
              .first();
      if (input.id !== undefined) {
        check(existing, 404, "not_found", "Bundle collection not found.");
        check(
          existing.revision === input.expectedRevision,
          409,
          "bundle_collection_changed",
          "Bundle collection changed. Reload it before saving.",
        );
      }
      const entries = await bundleCatalogEntries(tx, tenant.id);
      validateBundleProductReferences(input.productIds, entries);
      const row: BundleCollectionRow = {
        id: existing?.id ?? randomUUID(),
        tenant_id: tenant.id,
        name: input.name,
        product_ids: JSON.stringify(input.productIds),
        revision: (existing?.revision ?? 0) + 1,
        updated_at: Date.now(),
      };
      if (existing) {
        entries.collections.set(row.id, input.productIds);
        const offers = await tx<BundleOfferRow>("bundle_offers").where({
          tenant_id: tenant.id,
          status: "published",
        });
        for (const offer of offers) {
          const rules = parseBundleRules(offer);
          if (!bundleCollectionReferences(rules).includes(row.id)) continue;
          const result = resolveBundleRules(rules, entries, true);
          if (typeof result === "string") {
            throw new AppError(
              409,
              "bundle_collection_in_use",
              `Update ${offer.name} before changing this collection. ${result}`,
            );
          }
        }
        await tx("bundle_collections")
          .where({ tenant_id: tenant.id, id: row.id })
          .update(row);
      } else {
        await tx("bundle_collections").insert(row);
      }
      return row;
    });
    await audit(req, "bundle_collection.configured", { collection_id: row.id });
    return { collection: bundleCollectionForSeller(row) };
  });
}
