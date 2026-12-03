import { z } from "zod";
import { hash } from "./crypto.ts";
import type { Tx } from "./db.ts";
import { AppError, check } from "./errors.ts";
import type { Framework } from "./frameworks.ts";

const maxEligibleProducts = 250;
const maxSelectedProducts = 50;
const id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const name = z.string().trim().min(1).max(150);
const siteAllowance = z.number().int().min(1).max(100000);
const revision = z.number().int().min(1).max(2147483647);
const edit = { id: id.optional(), expectedRevision: revision.optional() };
const pairedEdit = (input: {
  id?: string | undefined;
  expectedRevision?: number | undefined;
}) => (input.id === undefined) === (input.expectedRevision === undefined);

export const bundleProductIdsSchema = z
  .array(id)
  .max(maxEligibleProducts)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    "Product IDs must be distinct.",
  );
const collectionIds = z
  .array(id)
  .max(maxSelectedProducts)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    "Collection IDs must be distinct.",
  );

export const bundleRulesSchema = z.strictObject({
  mode: z.enum(["choose", "all"]),
  pickCount: z.number().int().min(1).max(maxSelectedProducts).optional(),
  productIds: bundleProductIdsSchema,
  collectionIds,
  excludedProductIds: bundleProductIdsSchema,
  siteAllowance,
  productAllowances: z
    .array(z.strictObject({ productId: id, siteAllowance }))
    .max(maxEligibleProducts)
    .refine(
      (entries) =>
        new Set(entries.map((entry) => entry.productId)).size ===
        entries.length,
      "Product allowance overrides must be distinct.",
    ),
  groups: z
    .array(
      z.strictObject({
        name,
        min: z.number().int().min(0).max(maxSelectedProducts),
        max: z.number().int().min(0).max(maxSelectedProducts),
        productIds: bundleProductIdsSchema,
        collectionIds,
      }),
    )
    .max(maxSelectedProducts),
});

export const bundleOfferInput = z
  .strictObject({
    ...edit,
    slug: z
      .string()
      .max(100)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    name,
    description: z.string().trim().max(2000),
    status: z.enum(["draft", "published", "archived"]),
    stripePriceId: z
      .string()
      .min(1)
      .max(150)
      .regex(/^price_[A-Za-z0-9_]+$/),
    rules: bundleRulesSchema,
  })
  .refine(
    pairedEdit,
    "Editing an offer requires both its ID and expected revision.",
  );

export const bundleCollectionInput = z
  .strictObject({
    ...edit,
    name,
    productIds: bundleProductIdsSchema,
  })
  .refine(
    pairedEdit,
    "Editing a collection requires both its ID and expected revision.",
  );

export type BundleRules = z.infer<typeof bundleRulesSchema>;
export type BundleOfferRow = {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  description: string;
  status: z.infer<typeof bundleOfferInput>["status"];
  stripe_price_id: string;
  unit_amount: number;
  currency: string;
  rules: string;
  revision: number;
  updated_at: number;
};
export type BundleCollectionRow = {
  id: string;
  tenant_id: string;
  name: string;
  product_ids: string;
  revision: number;
  updated_at: number;
};
type Product = { id: string; name: string; framework: Framework };
type CatalogEntries = {
  products: Map<string, Product>;
  collections: Map<string, string[]>;
};
type BundleProduct = Product & { siteAllowance: number };
type BundleGroup = {
  name: string;
  min: number;
  max: number;
  productIds: string[];
};
export type PublicBundleOffer = {
  id: string;
  slug: string;
  name: string;
  description: string;
  revision: string;
  unitAmount: number;
  currency: string;
  count: number;
  mode: BundleRules["mode"];
  products: BundleProduct[];
  groups: BundleGroup[];
};
type EffectiveBundleRules = Pick<
  PublicBundleOffer,
  "count" | "mode" | "products" | "groups"
>;

export const parseBundleRules = (row: BundleOfferRow) =>
  bundleRulesSchema.parse(JSON.parse(row.rules));

export function bundleOfferForSeller(row: BundleOfferRow) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    status: row.status,
    stripePriceId: row.stripe_price_id,
    unitAmount: row.unit_amount,
    currency: row.currency,
    rules: parseBundleRules(row),
    revision: row.revision,
    updatedAt: Number(row.updated_at),
  };
}

export function bundleCollectionForSeller(row: BundleCollectionRow) {
  return {
    id: row.id,
    name: row.name,
    productIds: bundleProductIdsSchema.parse(JSON.parse(row.product_ids)),
    revision: row.revision,
    updatedAt: Number(row.updated_at),
  };
}

export async function bundleCatalogEntries(
  db: Tx,
  tenantId: string,
): Promise<CatalogEntries> {
  const [products, collections] = await Promise.all([
    db<Product>("products")
      .where("tenant_id", tenantId)
      .select("id", "name", "framework"),
    db<BundleCollectionRow>("bundle_collections").where({
      tenant_id: tenantId,
    }),
  ]);
  return {
    products: new Map(products.map((product) => [product.id, product])),
    collections: new Map(
      collections.map((row) => [
        row.id,
        bundleCollectionForSeller(row).productIds,
      ]),
    ),
  };
}

function productsBelongToWorkspace(
  productIds: string[],
  entries: CatalogEntries,
) {
  return productIds.every((productId) => entries.products.has(productId));
}

export function validateBundleProductReferences(
  productIds: string[],
  entries: CatalogEntries,
) {
  check(
    productsBelongToWorkspace(productIds, entries),
    400,
    "invalid_bundle_rules",
    "Bundle products must belong to this workspace.",
  );
}

export function bundleCollectionReferences(rules: BundleRules) {
  return [
    ...rules.collectionIds,
    ...rules.groups.flatMap((group) => group.collectionIds),
  ];
}

export function validateBundleRules(
  rules: BundleRules,
  entries: CatalogEntries,
  published: boolean,
) {
  const result = resolveBundleRules(rules, entries, published);
  if (typeof result === "string")
    throw new AppError(400, "invalid_bundle_rules", result);
  return result;
}

export function resolveBundleRules(
  rules: BundleRules,
  entries: CatalogEntries,
  published: boolean,
): EffectiveBundleRules | string {
  if (
    !productsBelongToWorkspace(
      [
        ...rules.productIds,
        ...rules.excludedProductIds,
        ...rules.productAllowances.map((override) => override.productId),
        ...rules.groups.flatMap((group) => group.productIds),
      ],
      entries,
    )
  )
    return "Bundle products must belong to this workspace.";
  if (
    !bundleCollectionReferences(rules).every((collectionId) =>
      entries.collections.has(collectionId),
    )
  )
    return "Bundle collections must belong to this workspace.";

  // The collection IDs were checked against this same map above.
  const expand = (selectedProducts: string[], selectedCollections: string[]) =>
    new Set([
      ...selectedProducts,
      ...selectedCollections.flatMap((collectionId) =>
        entries.collections.get(collectionId)!,
      ),
    ]);
  const included = expand(rules.productIds, rules.collectionIds);
  for (const productId of rules.excludedProductIds) included.delete(productId);
  if (included.size > maxEligibleProducts)
    return `A bundle can include at most ${maxEligibleProducts} eligible products.`;
  const allowances = new Map(
    rules.productAllowances.map((entry) => [
      entry.productId,
      entry.siteAllowance,
    ]),
  );
  const products: BundleProduct[] = [];
  for (const productId of [...included].sort()) {
    const product = entries.products.get(productId);
    if (!product)
      return "An eligible product no longer belongs to this workspace.";
    products.push({
      ...product,
      siteAllowance: allowances.get(productId) ?? rules.siteAllowance,
    });
  }
  const count = rules.mode === "all" ? products.length : (rules.pickCount ?? 0);
  const groups = rules.groups.map((group) => ({
    name: group.name,
    min: group.min,
    max: group.max,
    productIds: [...expand(group.productIds, group.collectionIds)]
      .filter((productId) => included.has(productId))
      .sort(),
  }));
  if (published) {
    if (count < 1 || count > maxSelectedProducts || count > products.length)
      return `Choose between 1 and ${maxSelectedProducts} products from the eligible pool.`;
    const grouped = new Set<string>();
    let minimum = 0;
    let groupCapacity = 0;
    for (const group of groups) {
      if (group.min > group.max || group.min > group.productIds.length)
        return `Group ${group.name} cannot meet its selection limits.`;
      for (const productId of group.productIds) {
        if (grouped.has(productId))
          return "An eligible product can belong to only one group.";
        grouped.add(productId);
      }
      minimum += group.min;
      groupCapacity += Math.min(group.productIds.length, group.max);
    }
    if (
      minimum > count ||
      count > products.length - grouped.size + groupCapacity
    )
      return "The group rules do not allow the required number of selections.";
  }
  return { count, mode: rules.mode, products, groups };
}

function publicOffer(
  row: BundleOfferRow,
  resolvedRules: EffectiveBundleRules,
): PublicBundleOffer {
  const terms = {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    unitAmount: row.unit_amount,
    currency: row.currency,
    ...resolvedRules,
  };
  const revision = hash(
    JSON.stringify([row.revision, row.stripe_price_id, terms]),
  );
  return { ...terms, revision };
}

export async function publicBundleOffers(
  db: Tx,
  tenantId: string,
): Promise<PublicBundleOffer[]> {
  const rows = await db<BundleOfferRow>("bundle_offers")
    .where({ tenant_id: tenantId, status: "published" })
    .orderBy("slug");
  if (!rows.length) return [];
  const entries = await bundleCatalogEntries(db, tenantId);
  const offers: PublicBundleOffer[] = [];
  for (const row of rows) {
    // A catalog GET can read an offer just before it is edited or archived,
    // then see a collection that became editable after that change.
    const result = resolveBundleRules(parseBundleRules(row), entries, true);
    if (typeof result !== "string") offers.push(publicOffer(row, result));
  }
  return offers;
}

export async function getPublishedBundleOffer(
  db: Tx,
  tenantId: string,
  offerId: string,
) {
  const row = await db<BundleOfferRow>("bundle_offers")
    .where({ tenant_id: tenantId, id: offerId, status: "published" })
    .first();
  check(row, 404, "not_found", "Bundle offer not found.");
  const entries = await bundleCatalogEntries(db, tenantId);
  const rules = validateBundleRules(parseBundleRules(row), entries, true);
  return { ...publicOffer(row, rules), stripePriceId: row.stripe_price_id };
}

export function validateBundleSelection(
  offer: PublicBundleOffer,
  revision: string,
  productIds: string[],
): BundleProduct[] {
  check(
    revision === offer.revision,
    409,
    "bundle_offer_changed",
    "This bundle has changed. Review the current offer before continuing.",
  );
  const selected = new Set(productIds);
  check(
    selected.size === productIds.length && selected.size === offer.count,
    400,
    "invalid_bundle_selection",
    `Choose exactly ${offer.count} distinct products.`,
  );
  const products = offer.products.filter((product) => selected.has(product.id));
  check(
    products.length === offer.count,
    400,
    "invalid_bundle_selection",
    "A selected product is not eligible for this bundle.",
  );
  for (const group of offer.groups) {
    const count = group.productIds.filter((productId) =>
      selected.has(productId),
    ).length;
    check(
      count >= group.min && count <= group.max,
      400,
      "invalid_bundle_selection",
      `Choose between ${group.min} and ${group.max} products from ${group.name}.`,
    );
  }
  return products;
}
