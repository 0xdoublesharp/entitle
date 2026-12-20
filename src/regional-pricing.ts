import type { FastifyRequest } from "fastify";
import type Stripe from "stripe";
import { z } from "zod";
import {
  defaultRegionalPolicy,
  markets,
  regionalPrice,
} from "../packages/shared/regional-pricing.ts";
import type { Config } from "./config.ts";
import { hash } from "./crypto.ts";
import type { Plan, Tenant } from "./db.ts";

const currencies = new Set(
  Intl.supportedValuesOf("currency").map((code) => code.toLowerCase()),
);
const currency = z
  .string()
  .regex(/^[a-z]{3}$/)
  .refine((code) => currencies.has(code));
const country = z
  .string()
  .regex(/^[A-Z]{2}$/)
  .refine((code) => markets.includes(code));
const discount = z.number().int().min(0).max(90);
const override = z
  .object({
    discount: discount.optional(),
    base: currency.optional(),
    currency: currency.optional(),
    rate: z.number().min(0.000001).max(1000000).optional(),
  })
  .strict()
  .refine((v) => {
    if (!v.base && !v.currency && v.rate === undefined)
      return v.discount !== undefined;
    return (
      v.base &&
      v.currency &&
      v.base !== v.currency &&
      v.rate &&
      Math.round(v.rate * 1e6) / 1e6 === v.rate
    );
  });
export const regionalPolicySchema = z
  .object({
    enabled: z.boolean(),
    maxDiscount: discount,
    minimums: z.record(currency, z.number().int().min(0).max(99999999)),
    countries: z.record(country, override),
    products: z.record(z.uuid(), discount),
  })
  .strict()
  .refine((v) => JSON.stringify(v).length <= 32000);

export function readPolicy(tenant: Pick<Tenant, "regional_pricing">) {
  return tenant.regional_pricing
    ? regionalPolicySchema.parse(JSON.parse(tenant.regional_pricing))
    : defaultRegionalPolicy();
}

export function edgeCountry(req: FastifyRequest, config: Config) {
  // Fastify truncates the proxy chain at the first untrusted hop. Only
  // consume an explicitly configured, edge-overwritten header behind it.
  if (
    !config.pppCountryHeader ||
    !config.trustProxy ||
    (req.ips?.length ?? 0) < 2
  )
    return;
  const value = req.headers[config.pppCountryHeader];
  if (typeof value === "string" && markets.includes(value)) return value;
}

export function quote(
  policy: ReturnType<typeof readPolicy>,
  plan: Plan,
  location?: string,
) {
  const price = regionalPrice(policy, plan, location);
  if (!price) return;
  // A revision for detecting stale displays, never authority to set a price.
  return {
    ...price,
    revision: hash(
      JSON.stringify([
        plan.tenant_id,
        plan.id,
        plan.stripe_price_id,
        plan.billing_interval,
        price,
      ]),
    ),
  };
}

export function marketSignals(value: Stripe.Charge) {
  return {
    billing: value.billing_details?.address?.country ?? null,
    issuer: value.payment_method_details?.card?.country ?? null,
  };
}
export function regionalMetrics(location: string | undefined, review: boolean) {
  return location && country.safeParse(location).success
    ? { regionalCountry: location, regionalReview: review }
    : {};
}
export function countryConflict(
  location: string | undefined,
  signals: Partial<ReturnType<typeof marketSignals>>,
) {
  // A foreign card alone is common. Only flag two contradictory signals.
  return !!(
    location &&
    signals.billing &&
    signals.issuer &&
    signals.billing !== location &&
    signals.issuer !== location
  );
}
