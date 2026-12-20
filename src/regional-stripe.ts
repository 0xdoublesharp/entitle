import type Stripe from "stripe";
import { hash } from "./crypto.ts";
import { lock, type Plan, type Tx } from "./db.ts";
import { check } from "./errors.ts";
import type { StripeBilling } from "./stripe.ts";
import type { quote } from "./regional-pricing.ts";

type RegionalQuote = NonNullable<ReturnType<typeof quote>>;
export async function checkBasePrice(tx: Tx, tenant_id: string, id: string) {
  check(
    !(await tx("regional_prices").where({ tenant_id, id }).first("id")),
    409,
    "price_conflict",
    "Regional prices cannot be used as list prices.",
  );
}

// Persist before opening Checkout. Renewals and refunds resolve by the
// original price ID even after the policy, rate, or catalog has changed.
export async function regionalStripePrice(
  source: StripeBilling,
  plan: Plan,
  base: Stripe.Price,
  price: RegionalQuote,
) {
  const options = source.options();
  const product =
    typeof base.product === "string" ? base.product : base.product.id;
  const { tenant_id } = plan;
  const key = {
    tenant_id,
    plan_id: plan.id,
    currency: price.currency,
    unit_amount: price.unit_amount,
  };
  const interval = base.recurring?.interval;
  check(
    product &&
      base.id === plan.stripe_price_id &&
      base.unit_amount === plan.unit_amount &&
      base.currency === plan.currency &&
      base.livemode === !!source.config.stripeLiveMode &&
      (base.type === "one_time" ? "lifetime" : interval) ===
        plan.billing_interval &&
      !base.transform_quantity &&
      base.recurring?.usage_type !== "metered" &&
      (!base.unit_amount_decimal ||
        Number(base.unit_amount_decimal) === base.unit_amount),
    409,
    "regional_price_changed",
    "Review the current price before continuing.",
  );
  const existing = await source.db("regional_prices").where(key).first("id");
  const params: Stripe.PriceCreateParams = {
    product,
    currency: price.currency,
    unit_amount: price.unit_amount,
    ...(interval ? { recurring: { interval, interval_count: 1 } } : {}),
    ...(base.tax_behavior && base.tax_behavior !== "unspecified"
      ? { tax_behavior: base.tax_behavior }
      : {}),
    metadata: { entitle_regional_plan: plan.id },
  };
  const result = existing
    ? await source.stripe.prices.retrieve(existing.id, {}, options)
    : await source.stripe.prices.create(params, {
        ...options,
        idempotencyKey:
          "entitle-regional-" + hash(JSON.stringify([key, params])),
      });
  check(
    result.active &&
      result.id &&
      result.id !== base.id &&
      (!existing || existing.id === result.id) &&
      result.livemode === base.livemode &&
      result.currency === price.currency &&
      result.unit_amount === price.unit_amount &&
      (typeof result.product === "string"
        ? result.product
        : result.product.id) === product &&
      result.type === base.type &&
      result.recurring?.interval === interval &&
      (!interval || result.recurring?.interval_count === 1) &&
      result.tax_behavior === base.tax_behavior,
    409,
    "regional_price_unavailable",
    "Regional price unavailable. Choose the standard price or contact the seller.",
  );
  if (existing) return result.id;
  return source.db.transaction(async (tx) => {
    await lock(tx, "schema", tenant_id);
    const saved = await tx("regional_prices").where(key).first("id");
    if (saved) return saved.id as string;
    const identity = { tenant_id, stripe_price_id: result.id };
    check(
      !(await tx("plans").where(identity).first("id")) &&
        !(await tx("bundle_offers").where(identity).first("id")),
      409,
      "price_conflict",
      "The regional price is already in use.",
    );
    await tx("regional_prices").insert({ ...key, id: result.id });
    return result.id;
  });
}
