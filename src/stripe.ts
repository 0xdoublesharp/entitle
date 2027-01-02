import { countryConflict, marketSignals, quote, readPolicy, regionalMetrics } from "./regional-pricing.ts";
import { regionalStripePrice } from "./regional-stripe.ts";
import { appUrl } from "../packages/shared/app-path.ts";
import Stripe from "stripe";
import { hash } from "./crypto.ts";
import { randomUUID } from "node:crypto";
import type {
  BillingSnapshot,
  BillingEvent,
  BillingSource,
  PaidGrant,
} from "./billing.ts";
import type { Customer, DB, License, Plan, Tenant, Tx } from "./db.ts";
import { lock } from "./db.ts";
import type { Config } from "./config.ts";
import { AppError, check } from "./errors.ts";
import { stripeApiVersion, stripeWorkerHttpClient, workerTurn } from "./worker-continuation.ts";
import { oneTimeSnapshot, workerSnapshot, workerResolveSubscription } from "./stripe-worker.ts";
import { licenseCanRenew, subscriptionCanRenew } from "./licensing.ts";
import { Affiliates } from "./affiliates.ts";
import { openBundleCheckout, bundleSessionIds, type BundleCheckoutInput } from "./bundle-orders.ts";
const id = (value: string | { id: string } | null | undefined) =>
  typeof value === "string" ? value : value?.id;
export function isSupportedRecurringPrice(
  price: Pick<Stripe.Price, "active" | "type" | "recurring" | "unit_amount">,
): boolean {
  const recurring = price.recurring;
  return price.active === true &&
    price.type === "recurring" &&
    (recurring?.interval === "month" || recurring?.interval === "year") &&
    recurring.interval_count === 1 &&
    (price.unit_amount ?? 0) > 0;
}
export function isSupportedPlanPrice(
  price: Parameters<typeof isSupportedRecurringPrice>[0],
): boolean {
  return isSupportedRecurringPrice(price) ||
    (price.active === true && price.type === "one_time" && (price.unit_amount ?? 0) > 0);
}
export function promotionCoupon(promotion: Stripe.PromotionCode) {
  const coupon = promotion.promotion?.coupon;
  return coupon !== null && typeof coupon === "object" ? coupon : null;
}
// A scheduled cancellation ends auto-renewal, but the subscription is
// still live. Only a terminal cancellation permits a replacement checkout.
export function merchantBillingStatus(
  sub: Pick<Stripe.Subscription, "status" | "cancel_at_period_end"> & {
    cancel_at?: number | null;
    items?: { data: Array<{ current_period_end?: number | null }> };
  },
) {
  if (sub.status !== "active" && sub.status !== "trialing") return sub.status;
  if (sub.cancel_at_period_end) return "canceling";
  if (
    sub.cancel_at &&
    Math.max(
      0,
      ...(sub.items?.data ?? []).map((item) => item.current_period_end ?? 0),
    ) >= sub.cancel_at
  )
    return "canceling";
  return sub.status;
}
export const oneTimeTarget = (session: Stripe.Checkout.Session) =>
  session.mode === "payment" ? `one_time:${session.id}` : null;
export function creditInvoiceTotal(invoice: Stripe.Invoice, customerId: string): number {
  return invoice.amount_paid === 0 &&
    invoice.amount_due === 0 &&
    invoice.amount_remaining === 0 &&
    invoice.total > 0 &&
    id(invoice.customer) === customerId
    ? invoice.total : 0;
}
export function appliedInvoiceCredit(
  transaction: Stripe.CustomerBalanceTransaction,
  invoice: Pick<Stripe.Invoice, "id" | "currency">,
  customerId: string,
  livemode: boolean,
): number {
  if (
    id(transaction.customer) !== customerId ||
    id(transaction.invoice) !== invoice.id ||
    transaction.currency !== invoice.currency ||
    !["applied_to_invoice", "unapplied_from_invoice"].includes(transaction.type)
  ) return 0;
  check(
    transaction.livemode === livemode,
    400,
    "stripe_mode",
    "Stripe test and live modes cannot be mixed.",
  );
  return transaction.amount;
}
export interface MerchantGrantCredit {
  sourceInvoiceId: string;
  invoiceId: string;
  lineIds: string[];
  priceId: string;
  start: number;
  end: number;
}
export function merchantInvoiceLine(
  line: Stripe.InvoiceLineItem,
  invoice: { id: string; paidAt: number },
  settled: boolean,
  prorationInvoice: boolean,
): { grant?: PaidGrant; credit?: MerchantGrantCredit } {
  const priceId = id(line.pricing?.price_details?.price);
  const details = line.parent?.subscription_item_details;
  if (!priceId || !details || line.period.end <= line.period.start) return {};
  const start = line.period.start * 1000;
  const end = line.period.end * 1000;
  if ((settled || prorationInvoice) && line.amount > 0) return {
    grant: {
      id: line.id, invoiceId: invoice.id, priceId,
      periodStart: start, periodEnd: end, paidAt: invoice.paidAt, settled,
    },
  };
  const credited = details.proration_details?.credited_items;
  if (line.amount < 0 && details.proration && credited) return {
    credit: {
      sourceInvoiceId: invoice.id,
      invoiceId: credited.invoice,
      lineIds: credited.invoice_line_items,
      priceId, start, end,
    },
  };
  return {};
}
function matchesCredit(grant: PaidGrant, credit: MerchantGrantCredit) {
  return grant.invoiceId === credit.invoiceId &&
    grant.priceId === credit.priceId &&
    grant.periodStart <= credit.start && grant.periodEnd >= credit.end;
}

function retain<T>(values: T[], keep: (value: T) => boolean) {
  let retained = 0;
  for (const value of values) if (keep(value)) values[retained++] = value;
  values.length = retained;
}

export function settleMerchantGrants(
  grants: PaidGrant[],
  credits: MerchantGrantCredit[],
  unsettledInvoiceIds: string[],
) {
  const turn = workerTurn();
  turn?.work(grants.length + credits.length + unsettledInvoiceIds.length);
  const candidates = Map.groupBy(grants.filter((line) => !line.settled), (line) => line.invoiceId);
  // Keep the worker's counted fact arrays through to billing apply.
  retain(grants, (line) => line.settled);
  const creditsByLine = new Map<string, MerchantGrantCredit[]>();
  for (const credit of credits) {
    turn?.work(credit.lineIds.length);
    for (const lineId of credit.lineIds) {
      const existing = creditsByLine.get(lineId);
      if (existing) existing.push(credit);
      else creditsByLine.set(lineId, [credit]);
    }
  }
  const settledInvoices = new Set<string>();
  // Follow provider references from settled debits. Appended grants can fund
  // later adjustments even when Stripe returns those invoices first.
  for (const grant of grants) {
    const linkedCredits = creditsByLine.get(grant.id) ?? [];
    turn?.work(1 + linkedCredits.length);
    for (const credit of linkedCredits) {
      const invoiceLines = candidates.get(credit.sourceInvoiceId);
      if (!invoiceLines || !matchesCredit(grant, credit)) continue;
      candidates.delete(credit.sourceInvoiceId);
      settledInvoices.add(credit.sourceInvoiceId);
      turn?.work(invoiceLines.length);
      for (const line of invoiceLines) grants.push({ ...line, settled: true });
    }
  }
  retain(unsettledInvoiceIds, (id) => !settledInvoices.has(id));
  return {
    grants: truncateCreditedGrants(grants, credits),
    unsettledInvoiceIds,
  };
}

function truncateCreditedGrants(grants: PaidGrant[], credits: MerchantGrantCredit[]) {
  const byLine = new Map(grants.map((grant) => [grant.id, grant]));
  const ends = new Map<string, number>();
  const turn = workerTurn();
  turn?.work(grants.length + credits.length);
  for (const credit of credits) {
    turn?.work(credit.lineIds.length);
    for (const lineId of credit.lineIds) {
      const grant = byLine.get(lineId);
      if (grant && matchesCredit(grant, credit))
        ends.set(lineId, Math.min(ends.get(lineId) ?? grant.periodEnd, credit.start));
    }
  }
  turn?.work(ends.size);
  for (const [lineId, end] of ends) byLine.get(lineId)!.periodEnd = end;
  return grants;
}
export interface GuestCheckout {
  guestCustomerId?: string;
  issueGuestClaim?: (customerId: string) => void;
}
export class StripeBilling implements BillingSource {
  private client: Stripe | undefined;
  db: DB;
  config: Config;
  readonly tenant: Readonly<Tenant>;
  constructor(db: DB, config: Config, tenant: Tenant) {
    this.tenant = Object.freeze({ ...tenant });
    this.db = db;
    this.config = config;
  }
  get stripe(): Stripe {
    check(
      this.client || this.config.stripeSecret,
      503,
      "billing_unavailable",
      "Stripe billing is not configured.",
    );
    return (this.client ??= new Stripe(this.config.stripeSecret, {
      apiVersion: stripeApiVersion,
      maxNetworkRetries: 2,
      timeout: 20000,
      httpClient: stripeWorkerHttpClient(),
    }));
  }
  set stripe(client: Stripe) {
    this.client = client;
  }
  options(): Stripe.RequestOptions {
    void this.stripe;
    if (this.config.deploymentMode === "standalone") {
      check(
        this.tenant.id === "primary" && !this.tenant.stripe_account_id,
        409,
        "standalone_tenant",
        "Standalone commerce requires the primary merchant account.",
      );
      return {};
    }
    check(
      this.tenant.stripe_account_id,
      409,
      "stripe_not_connected",
      "Connect a Stripe account before starting commerce.",
    );
    return { stripeAccount: this.tenant.stripe_account_id };
  }
  async snapshot(subscriptionId: string): Promise<BillingSnapshot> {
    check(
      !this.config.localBilling,
      503,
      "local_billing",
      "Stripe reconciliation is disabled in local fixture mode.",
    );
    if (workerTurn()) return workerSnapshot(this, subscriptionId);
    if (subscriptionId.startsWith("one_time:")) return oneTimeSnapshot(this, subscriptionId);
    const sub = await this.stripe.subscriptions.retrieve(
      subscriptionId,
      {},
      this.options(),
    );
    const customerId = id(sub.customer)!;
    const customer = await this.stripe.customers.retrieve(
      customerId,
      {},
      this.options(),
    );
    const grants: PaidGrant[] = [];
    const credits: MerchantGrantCredit[] = [];
    const unsettledInvoiceIds: string[] = [];
    const invoices: NonNullable<BillingSnapshot["invoices"]> = [];
    let suspended = false,
      fullyRefunded = false;
    for await (const invoice of this.stripe.invoices.list(
      {
        subscription: subscriptionId,
        limit: 100,
      },
      this.options(),
    )) {
      if (invoice.status !== "paid") continue;
      const cashPaid = invoice.amount_paid > 0;
      const creditTotal = creditInvoiceTotal(invoice, customerId);
      let appliedCredit = 0;
      if (creditTotal) {
        for await (const transaction of this.stripe.customers.listBalanceTransactions(
          customerId,
          { limit: 100 },
          this.options(),
        )) appliedCredit += appliedInvoiceCredit(
          transaction, invoice, customerId, this.config.stripeLiveMode ?? false,
        );
      }
      const settled = cashPaid || (creditTotal > 0 && appliedCredit >= creditTotal);
      if (!settled) unsettledInvoiceIds.push(invoice.id);
      if (cashPaid) {
        let refunded = 0, review = false, disputed = false;
        const seenCharges = new Set<string>();
        for await (const payment of this.stripe.invoicePayments.list(
          {
            invoice: invoice.id,
            status: "paid",
            limit: 100,
          },
          this.options(),
        )) {
          const charges: Stripe.Charge[] = [];
          const pi = id(payment.payment.payment_intent);
          if (pi) {
            for await (const charge of this.stripe.charges.list(
              {
                payment_intent: pi,
                limit: 100,
              },
              this.options(),
            ))
              charges.push(charge);
          } else if (payment.payment.charge)
            charges.push(
              await this.stripe.charges.retrieve(
                id(payment.payment.charge)!,
                {},
                this.options(),
              ),
            );
          for (const charge of charges) {
            if (!charge.paid || seenCharges.has(charge.id)) continue;
            seenCharges.add(charge.id);
            review ||= countryConflict(sub.metadata?.regional_country, marketSignals(charge));
            refunded += charge.amount_refunded;
            if (charge.disputed) {
              let found = false;
              for await (const dispute of this.stripe.disputes.list(
                {
                  charge: charge.id,
                  limit: 100,
                },
                this.options(),
              )) {
                found = true;
                if (!["won", "warning_closed"].includes(dispute.status))
                  disputed = true;
              }
              if (!found) disputed = true;
            }
          }
        }
        suspended ||= disputed;
        invoices.push({
          ...(disputed ? { disputed } : {}),
          invoiceId: invoice.id,
          ...regionalMetrics(sub.metadata?.regional_country, review),
          currency: invoice.currency,
          paidMinor: invoice.amount_paid,
          refundedMinor: Math.min(invoice.amount_paid, refunded),
          paidAt: (invoice.status_transitions.paid_at ?? invoice.created) * 1000,
        });
        if (refunded >= invoice.amount_paid) fullyRefunded = true;
      }
      if (!cashPaid && (invoice.amount_due !== 0 || invoice.amount_remaining !== 0)) continue;
      for await (const line of this.stripe.invoices.listLineItems(
        invoice.id,
        {
          limit: 100,
        },
        this.options(),
      )) {
        const { grant, credit } = merchantInvoiceLine(line, {
          id: invoice.id,
          paidAt: (invoice.status_transitions.paid_at ?? invoice.created) * 1000,
        }, settled, invoice.total <= 0);
        if (grant) grants.push(grant);
        if (credit) credits.push(credit);
      }
    }
    return {
      subscriptionId,
      customerId,
      // Missing provider email must not prevent unrelated subscriptions or an
      // already-known customer from reconciling. New issuance validates it.
      email: customer.deleted ? "" : (customer.email ?? ""),
      billingStatus: merchantBillingStatus(sub),
      renewLicenseId: sub.metadata?.renew_license_id || undefined,
      renewalAttemptId: sub.metadata?.renewal_attempt_id || undefined,
      affiliateCode: sub.metadata?.affiliate_code || undefined,
      ...settleMerchantGrants(grants, credits, unsettledInvoiceIds),
      invoices,
      suspended,
      fullyRefunded,
    };
  }
  async validateTaxSettings(): Promise<void> {
    check(
      !this.config.localBilling,
      503,
      "local_billing",
      "Stripe Tax configuration cannot be verified in local fixture mode.",
    );
    const settings = await this.stripe.tax.settings.retrieve(
      {},
      this.options(),
    );
    check(
      settings.status === "active",
      409,
      "tax_configuration",
      "Complete Stripe Tax settings in the merchant account before enabling automatic tax.",
    );
  }
  async syncProductTaxCode(
    productId: string,
    taxCode: string | null,
  ): Promise<void> {
    const product = await this.db("products")
      .where({ tenant_id: this.tenant.id, id: productId })
      .first();
    check(product, 404, "not_found", "Product not found.");
    check(
      taxCode === null || /^txcd_[0-9]{8}$/.test(taxCode),
      409,
      "tax_configuration",
      "Product tax code is invalid.",
    );
    check(
      !this.config.localBilling,
      503,
      "local_billing",
      "Stripe product tax configuration cannot be verified in local fixture mode.",
    );
    void this.stripe;
    if (taxCode)
      await this.stripe.taxCodes.retrieve(taxCode, {}, this.options());
    const plans = await this.db<Plan>("plans").where({
      tenant_id: this.tenant.id,
      product_id: productId,
    });
    const seen = new Set<string>();
    for (const plan of plans) {
      const price = await this.stripe.prices.retrieve(
        plan.stripe_price_id,
        {},
        this.options(),
      );
      const processorId = id(price.product);
      check(
        processorId,
        409,
        "tax_configuration",
        "The canonical Stripe price must identify a product.",
      );
      if (seen.has(processorId)) continue;
      seen.add(processorId);
      const processor = await this.stripe.products.retrieve(
        processorId,
        {},
        this.options(),
      );
      if ((id(processor.tax_code) ?? null) !== taxCode)
        await this.stripe.products.update(
          processorId,
          { tax_code: taxCode ?? "" },
          this.options(),
        );
    }
  }
  private async checkoutTax(
    tenant: Tenant,
    productId?: string,
  ): Promise<Partial<Stripe.Checkout.SessionCreateParams>> {
    const flags = [
      tenant.automatic_tax,
      tenant.collect_tax_id,
      tenant.collect_billing_address,
    ];
    check(
      flags.every((flag) => flag === 0 || flag === 1),
      409,
      "tax_configuration",
      "Tax collection settings are invalid.",
    );
    const [automatic, taxId, address] = flags;
    const product = productId === undefined ? undefined : await this.db("products")
      .where({ tenant_id: this.tenant.id, id: productId }).first();
    if (product?.tax_code != null) {
      check(
        /^txcd_[0-9]{8}$/.test(product.tax_code),
        409,
        "tax_configuration",
        "Product tax code is invalid.",
      );
    }
    if (automatic) await this.validateTaxSettings();
    return {
      ...(automatic ? { automatic_tax: { enabled: true } } : {}),
      ...(taxId ? { tax_id_collection: { enabled: true } } : {}),
      ...(address ? { billing_address_collection: "required" } : {}),
      ...(automatic || taxId || address
        ? {
            customer_update: {
              ...(automatic || address ? { address: "auto" } : {}),
              ...(taxId ? { name: "auto" } : {}),
            },
          }
        : {}),
    };
  }
  private checkoutAvailable() {
    check(
      !this.config.localBilling,
      503,
      "local_billing",
      "Stripe checkout is disabled in local fixture mode. Configure Stripe test credentials to exercise checkout.",
    );
    // Reject unavailable billing before creating a local customer or guest claim.
    void this.stripe;
    check(
      !["disconnected", "restricted"].includes(this.tenant.stripe_status),
      409,
      "stripe_not_connected",
      "Reconnect an enabled Stripe account before starting commerce.",
    );
  }
  private checkoutModeAvailable(uiMode: "hosted" | "elements") {
    if (uiMode === "elements")
      check(
        this.config.stripePublishableKey,
        503,
        "stripe_elements_unconfigured",
        "Stripe Elements checkout is not configured.",
      );
  }
  async checkoutBuyer(
    tx: Tx,
    email: string,
    authenticatedCustomerId: string | undefined,
    guest: GuestCheckout,
    { mustExist = false, allowGuestRetry = false } = {},
  ): Promise<{ customer: Customer; created: boolean }> {
    const customer = await tx<Customer>("customers")
      .where({ tenant_id: this.tenant.id, email })
      .first();
    if (customer) {
      const ownsGuest =
        !mustExist &&
        authenticatedCustomerId !== customer.id &&
        guest.guestCustomerId === customer.id &&
        (allowGuestRetry || !(await tx("licenses")
          .where({ tenant_id: this.tenant.id, customer_id: customer.id }).first()));
      check(
        authenticatedCustomerId === customer.id || ownsGuest,
        authenticatedCustomerId ? 409 : 401,
        authenticatedCustomerId ? "checkout_identity_conflict" : "login_required",
        "Sign in with this email address before purchasing another license.",
      );
      return { customer, created: false };
    }
    check(!mustExist, 409, "checkout_identity_conflict", "Use the email address on your signed-in account.");
    const created: Customer = {
      tenant_id: this.tenant.id,
      id: randomUUID(),
      email,
      stripe_id: null,
    };
    await tx("customers").insert(created);
    return { customer: created, created: true };
  }
  async checkoutStripeCustomer(
    customer: Customer,
    verify?: (tx: Tx) => Promise<unknown>,
  ): Promise<string> {
    if (customer.stripe_id) return customer.stripe_id;
    const external = await this.stripe.customers.create(
      { email: customer.email },
      {
        ...this.options(),
        idempotencyKey: `double-entitle-customer-${this.tenant.id}-${customer.id}`,
      },
    );
    await this.db.transaction(async (tx) => {
      await lock(tx, "billing", this.tenant.id);
      await verify?.(tx);
      const mapped = await tx("customers")
        .where({ tenant_id: this.tenant.id, id: customer.id, email: customer.email })
        .andWhere((q) => q.whereNull("stripe_id").orWhere("stripe_id", external.id))
        .update({ stripe_id: external.id });
      check(mapped, 409, "billing_customer_conflict", "Billing customer mapping changed. Retry after signing in.");
    });
    return external.id;
  }
  private checkoutReturnUrl(result: "return" | "success" | "canceled") {
    return appUrl(this.config, `/t/${this.tenant.slug}?checkout=${result}`);
  }
  private checkoutPresentation(uiMode: "hosted" | "elements"): Partial<Stripe.Checkout.SessionCreateParams> {
    return uiMode === "elements"
      ? { ui_mode: "elements", return_url: this.checkoutReturnUrl("return") }
      : { success_url: this.checkoutReturnUrl("success"), cancel_url: this.checkoutReturnUrl("canceled") };
  }
  async bundleCheckout(
    offerId: string,
    input: BundleCheckoutInput,
    authenticatedCustomerId?: string,
    guest: GuestCheckout = {},
  ) {
    this.checkoutAvailable();
    this.checkoutModeAvailable(input.uiMode);
    const session = await openBundleCheckout(
      this,
      offerId,
      input,
      authenticatedCustomerId,
      guest,
      async (tenant) => ({
        ...await this.checkoutTax(tenant),
        ...this.checkoutPresentation(input.uiMode),
      }),
    );
    return this.checkoutResponse(session, input.uiMode, session.return_url ?? undefined);
  }
  async checkout(
    plan: Plan,
    email: string,
    authenticatedCustomerId?: string,
    uiMode: "hosted" | "elements" = "hosted",
    guest: GuestCheckout = {},
    { promotionCode, affiliateCode, affiliateLinkedPromotion, renewLicenseId, country, regionalQuote }: {
      promotionCode?: string | undefined; affiliateCode?: string | undefined;
      affiliateLinkedPromotion?: boolean | undefined;
      renewLicenseId?: string | undefined;
      country?: string | undefined; regionalQuote?: string | undefined;
    } = {},
  ) {
    this.checkoutAvailable();
    check(plan.tenant_id === this.tenant.id, 403, "tenant_denied", "Plan belongs to another tenant.");
    this.checkoutModeAvailable(uiMode);
    if (renewLicenseId)
      check(authenticatedCustomerId, 401, "login_required", "Sign in before renewing a license.");
    const regional = regionalQuote ? quote(readPolicy(this.tenant), plan, country) : undefined;
    const validateQuote = (current: typeof regional) => {
      check(!regionalQuote || current?.revision === regionalQuote,
        409, "regional_price_changed", "Your regional price changed. Review the updated price before continuing.");
    };
    validateQuote(regional);
    check(!regional || !promotionCode, 409, "promotions_disabled",
      "Use the standard price to apply a promotion code.");
    const renewalTarget = async (tx: Tx) => {
      if (!renewLicenseId) return;
      const license = await tx<License>("licenses")
        .where({ tenant_id: this.tenant.id, id: renewLicenseId })
        .first();
      check(license && license.customer_id === authenticatedCustomerId, 404, "not_found", "License not found.");
      check(license.product_id === plan.product_id, 409, "renewal_product_mismatch", "Choose a plan for the same product.");
      check(licenseCanRenew(license, Date.now()), 409, "renewal_not_allowed", "This license is not eligible for renewal.");
      return license;
    };
    // Commit the local identity before HTTP so retries retain the same provider
    // idempotency key even if the network response or subsequent database write fails.
    const { customer, created, renewal } = await this.db.transaction(async (tx) => {
      await lock(tx, "billing", this.tenant.id);
      const renewal = await renewalTarget(tx);
      const buyer = await this.checkoutBuyer(tx, email, authenticatedCustomerId, guest, { mustExist: !!renewLicenseId });
      return { ...buyer, renewal };
    });
    if (created) guest.issueGuestClaim?.(customer.id);
    // An expired paid period does not mean Stripe has stopped collecting.
    if (renewal?.subscription_id) {
      const previous = await this.stripe.subscriptions.retrieve(renewal.subscription_id, {}, this.options());
      check(previous.id === renewal.subscription_id && id(previous.customer) === customer.stripe_id &&
        subscriptionCanRenew(previous.status), 409, "renewal_not_allowed",
        "Your subscription may still collect payment. Manage it from your billing page.");
    }
    const price = await this.stripe.prices.retrieve(
      plan.stripe_price_id,
      {},
      this.options(),
    );
    check(
      isSupportedPlanPrice(price),
      409,
      "invalid_price",
      "Plan must use an active, paid monthly, annual, or one-time Stripe price.",
    );
    const tenant = await this.db<Tenant>("tenants").where({ id: this.tenant.id }).first();
    check(tenant, 404, "tenant_not_found", "Tenant was not found.");
    const tax = await this.checkoutTax(tenant, plan.product_id);
    if (regional) validateQuote(quote(readPolicy(tenant), plan, country));
    const hostedFee = this.config.deploymentMode === "hosted" ? this.config.hostedApplicationFeePercent : 0;
    const fixedFee = price.type === "one_time" && hostedFee > 0;
    const baseFeeBasis = regional?.unit_amount ?? price.unit_amount!;
    let feeBasis = baseFeeBasis;
    const allowPromoCodes = !regional && tenant.allow_promotion_codes === 1;
    // Payment mode fixes fees at session creation and renewals reject $0
    // completions; collect codes in the storefront so discounts validate upfront.
    const defaultPromotion: Pick<Stripe.Checkout.SessionCreateParams, "allow_promotion_codes" | "discounts"> =
      { allow_promotion_codes: allowPromoCodes && !fixedFee && !renewal };
    let promotion: Pick<Stripe.Checkout.SessionCreateParams, "allow_promotion_codes" | "discounts"> =
      defaultPromotion;
    let effectivePromotionCode = promotionCode;
    let appliedAffiliateLinkedPromotion = false;
    if (promotionCode !== undefined) {
      if (affiliateLinkedPromotion && !allowPromoCodes) {
        effectivePromotionCode = undefined;
      } else {
        check(allowPromoCodes, 409, "promotions_disabled", "Promotion codes are disabled for this workspace.");
        const { data } = await this.stripe.promotionCodes.list(
          { code: promotionCode, active: true, limit: 1, expand: [
            "data.promotion.coupon", "data.promotion.coupon.currency_options", "data.promotion.coupon.applies_to",
          ] },
          this.options(),
        );
        const promo = data.find((p) => p.active && p.code.toLowerCase() === promotionCode.toLowerCase());
        const coupon = promo && promotionCoupon(promo);
        const products = coupon?.applies_to?.products;
        const productAllowed = !products?.length || products.includes(id(price.product)!);
        const fixedOff = coupon && coupon.percent_off == null
          ? (coupon.currency === price.currency
              ? coupon.amount_off
              : coupon.currency_options?.[price.currency]?.amount_off)
          : undefined;
        const candidateBasis =
          coupon?.valid === true && productAllowed
            ? coupon.percent_off != null
              ? baseFeeBasis - Math.round(baseFeeBasis * coupon.percent_off / 100)
              : fixedOff != null
                ? baseFeeBasis - fixedOff
                : null
            : null;
        if (affiliateLinkedPromotion) {
          if (promo && candidateBasis != null && candidateBasis > 0) {
            feeBasis = candidateBasis;
            promotion = { discounts: [{ promotion_code: promo.id }] };
            appliedAffiliateLinkedPromotion = true;
          } else {
            effectivePromotionCode = undefined;
          }
        } else {
          check(promo && coupon?.valid === true, 400, "invalid_promotion_code", "Promotion code is invalid.");
          check(productAllowed, 400, "invalid_promotion_code",
            "This promotion does not apply to this product.");
          check(candidateBasis != null, 400, "invalid_promotion_code",
            "This promotion does not apply to this currency.");
          check(
            candidateBasis > 0,
            409,
            "zero_amount_promotion",
            "Promotion codes must leave a positive amount due. Use complimentary licenses for free access.",
          );
          feeBasis = candidateBasis;
          promotion = { discounts: [{ promotion_code: promo.id }] };
        }
      }
    }
    if (regional && customer.stripe_id) {
      const previous = await this.stripe.customers.retrieve(customer.stripe_id, {}, this.options());
      check(!previous.deleted && (!previous.address?.country || previous.address.country === country),
        409, "regional_address", "Your saved billing country differs. Choose the standard price or update your billing address.");
    }
    const regionalError = (error: unknown): never => {
      // An account may reject a currency or have a higher settlement minimum.
      // Never silently start a second session for a different amount.
      if (regional && error instanceof Stripe.errors.StripeInvalidRequestError)
        throw new AppError(409, "regional_price_unavailable",
          "Stripe could not accept this regional checkout. Choose the standard price or contact the seller.");
      throw error;
    };
    const priceId = regional
      ? await regionalStripePrice(this, plan, price, regional).catch(regionalError)
      : plan.stripe_price_id;
    const stripeId = await this.checkoutStripeCustomer(customer);
    let normalizedAffiliate: string | undefined;
    const renewalLease = randomUUID();
    let renewalClaim:
      | { attemptId: string; sessionId: string | null; sameRequest: boolean; updatedAt: number }
      | undefined;
    await this.db.transaction(async (tx) => {
      await lock(tx, "billing", this.tenant.id);
      const active = await tx<Plan>("plans")
        .where({ tenant_id: tenant.id, id: plan.id, stripe_price_id: plan.stripe_price_id })
        .whereNull("archived_at").first();
      check(active, 409, "plan_archived", "This plan is no longer available for new purchases.");
      if (affiliateCode) {
        normalizedAffiliate = (await new Affiliates(this.db, this.tenant.id).resolveCode(
          affiliateCode, plan.product_id, tx,
        )).code.code;
      }
      if (regional) {
        const current = await tx<Tenant>("tenants").where({ id: tenant.id }).first();
        validateQuote(current ? quote(readPolicy(current), active, country) : undefined);
      }
      if (renewal) {
        const current = await renewalTarget(tx);
        check(current?.subscription_id === renewal.subscription_id, 409, "renewal_not_allowed",
          "This license changed. Refresh your account before renewing.");
      }
      // Price and customer lookups happen outside SQL. Closure or reassignment
      // during either request must not open Checkout for the old identity.
      const mapped = await tx("customers").where({
        tenant_id: this.tenant.id, id: customer.id, email, stripe_id: stripeId,
      }).first("id");
      check(mapped, 409, "billing_customer_conflict", "Billing customer mapping changed. Retry after signing in.");
      if (authenticatedCustomerId !== customer.id)
        check(
          !(await tx("licenses")
            .where({ tenant_id: this.tenant.id, customer_id: customer.id })
            .first()),
          authenticatedCustomerId ? 409 : 401,
          authenticatedCustomerId ? "checkout_identity_conflict" : "login_required",
          "Sign in before purchasing another license.",
        );
      if (renewal) {
        const now = Date.now();
        const requestHash = hash(JSON.stringify([
          plan.id, priceId, uiMode, effectivePromotionCode ?? null, normalizedAffiliate ?? null, regional?.revision ?? null,
        ]));
          const prior = await tx("renewal_checkouts")
            .where({ tenant_id: this.tenant.id, license_id: renewal.id })
            .first<{
              request_hash: string;
              attempt_id: string;
              stripe_session_id: string | null;
              lease_until: number;
              updated_at: number;
            }>();
          if (prior) {
            check(
              Number(prior.lease_until) <= now,
              409,
              "renewal_checkout_pending",
              "Another renewal checkout is already opening for this license. Retry shortly.",
            );
            await tx("renewal_checkouts")
              .where({ tenant_id: this.tenant.id, license_id: renewal.id })
              .update({ lease_owner: renewalLease, lease_until: now + 180000 });
            renewalClaim = {
              attemptId: prior.attempt_id,
              sessionId: prior.stripe_session_id,
              sameRequest: prior.request_hash === requestHash,
              updatedAt: Number(prior.updated_at),
            };
          } else {
            const attemptId = randomUUID();
            await tx("renewal_checkouts").insert({
              tenant_id: this.tenant.id,
              license_id: renewal.id,
              request_hash: requestHash,
              attempt_id: attemptId,
              stripe_session_id: null,
              lease_owner: renewalLease,
              lease_until: now + 180000,
              updated_at: now,
            });
            renewalClaim = { attemptId, sessionId: null, sameRequest: true, updatedAt: now };
          }
      }
    });
    const metadata = {
      product_id: plan.product_id,
      plan_id: plan.id,
      ...(regional ? { regional_country: regional.country } : {}),
      ...(renewLicenseId ? { renew_license_id: renewLicenseId } : {}),
      ...(normalizedAffiliate ? { affiliate_code: normalizedAffiliate } : {}),
    };
    const fee = Math.round(feeBasis * hostedFee / 100);
    const finish = (session: Stripe.Checkout.Session) => {
      const response = this.checkoutResponse(session, uiMode);
      return regional && uiMode === "elements" ? { ...response, regionalCountry: regional.country } : response;
    };
    const updateRenewalClaim = async (patch: Record<string, unknown>) => {
      const now = Date.now();
      const updated = await this.db("renewal_checkouts")
        .where({
          tenant_id: this.tenant.id,
          license_id: renewal!.id,
          lease_owner: renewalLease,
        })
        .andWhere("lease_until", ">", now)
        .update({ ...patch, lease_until: now + 180000 });
      check(
        updated === 1,
        409,
        "renewal_checkout_pending",
        "Another renewal checkout is already opening for this license. Retry shortly.",
      );
    };
    try {
      if (renewal && renewalClaim) {
        const requestHash = hash(JSON.stringify([
          plan.id, priceId, uiMode, effectivePromotionCode ?? null, normalizedAffiliate ?? null, regional?.revision ?? null,
        ]));
        if (renewalClaim.sessionId) {
          let existing = await this.stripe.checkout.sessions.retrieve(
            renewalClaim.sessionId, {}, this.options(),
          );
          if (existing.status === "open") {
            if (renewalClaim.sameRequest) return finish(existing);
            // Validate and extend lease ownership before expiring an open
            // session so a stalled caller cannot expire an adopted session.
            await updateRenewalClaim({});
            try {
              existing = await this.stripe.checkout.sessions.expire(
                existing.id, {}, this.options(),
              );
            } catch {
              existing = await this.stripe.checkout.sessions.retrieve(
                renewalClaim.sessionId, {}, this.options(),
              );
            }
          }
          check(
            existing.status !== "open",
            409,
            "renewal_checkout_pending",
            "A renewal checkout is already open for this license. Complete it or wait for it to expire.",
          );
          let terminallyDead = existing.status === "expired";
          if (!terminallyDead && existing.status === "complete") {
            const subId = existing.mode === "subscription" ? id(existing.subscription) : undefined;
            const intentId = existing.mode === "payment" ? id(existing.payment_intent) : undefined;
            const zeroCompleted =
              existing.payment_status === "no_payment_required" &&
              (existing.amount_total ?? 0) === 0;
            if (zeroCompleted && (existing.mode === "payment" || !subId)) {
              terminallyDead = true;
            } else if (existing.payment_status === "unpaid" || zeroCompleted) {
              if (subId) {
                const sub = await this.stripe.subscriptions.retrieve(subId, {}, this.options());
                terminallyDead = subscriptionCanRenew(sub.status);
              } else if (intentId) {
                const intent = await this.stripe.paymentIntents.retrieve(intentId, {}, this.options());
                terminallyDead =
                  intent.status === "canceled" ||
                  (intent.status === "requires_payment_method" && intent.last_payment_error != null);
              }
            }
          }
          check(
            terminallyDead,
            409,
            "renewal_checkout_pending",
            "A renewal payment for this license is already being processed. Refresh your account shortly.",
          );
          const refreshedAt = Date.now();
          renewalClaim = { attemptId: randomUUID(), sessionId: null, sameRequest: true, updatedAt: refreshedAt };
          await updateRenewalClaim({
            request_hash: requestHash,
            attempt_id: renewalClaim.attemptId,
            stripe_session_id: null,
            updated_at: refreshedAt,
          });
        } else if (!renewalClaim.sameRequest) {
          check(
            Date.now() - renewalClaim.updatedAt >= 24 * 3600000,
            409,
            "renewal_checkout_pending",
            "An earlier renewal checkout is still being verified. Retry shortly.",
          );
          const refreshedAt = Date.now();
          renewalClaim = { attemptId: randomUUID(), sessionId: null, sameRequest: true, updatedAt: refreshedAt };
          await updateRenewalClaim({
            request_hash: requestHash,
            attempt_id: renewalClaim.attemptId,
            updated_at: refreshedAt,
          });
        } else {
          // Verify and extend our lease right before creating a Stripe session.
          await updateRenewalClaim({});
        }
      }
      const createSession = (
        promo: Pick<Stripe.Checkout.SessionCreateParams, "allow_promotion_codes" | "discounts">,
        feeAmount: number,
        claim: typeof renewalClaim,
      ) => {
        const subscriptionMetadata = claim
          ? { ...metadata, renewal_attempt_id: claim.attemptId }
          : metadata;
        const createOptions = claim
          ? { ...this.options(), idempotencyKey: `double-entitle-renewal-${this.tenant.id}-${claim.attemptId}` }
          : this.options();
        return this.stripe.checkout.sessions.create(
          {
            ...(price.type === "one_time"
              ? {
                  mode: "payment" as const,
                  metadata,
                  payment_intent_data: {
                    metadata,
                    ...(feeAmount > 0 ? { application_fee_amount: feeAmount } : {}),
                  },
                }
              : {
                  mode: "subscription" as const,
                  subscription_data: {
                    metadata: subscriptionMetadata,
                    ...(hostedFee > 0 ? { application_fee_percent: hostedFee } : {}),
                  },
                }),
            ...tax,
            ...promo,
            ...(regional ? {
              currency: regional.currency,
              adaptive_pricing: { enabled: false },
              billing_address_collection: "required" as const,
              customer_update: { ...tax.customer_update, address: "auto" as const },
            } : {}),
            line_items: [{ price: priceId, quantity: 1 }],
            customer: stripeId,
            ...this.checkoutPresentation(uiMode),
          },
          createOptions,
        );
      };
      let session: Stripe.Checkout.Session;
      try {
        try {
          session = await createSession(promotion, fee, renewalClaim);
        } catch (error) {
          if (
            !appliedAffiliateLinkedPromotion ||
            !(error instanceof Stripe.errors.StripeInvalidRequestError)
          ) {
            throw error;
          }
          // Stripe rejected the affiliate's linked promotion (for example
          // first_time_transaction or minimum_amount). Retry once without the
          // discount so the buyer can pay and the affiliate keeps attribution.
          if (renewal && renewalClaim) {
            const refreshedAt = Date.now();
            const fallbackHash = hash(JSON.stringify([
              plan.id, priceId, uiMode, null, normalizedAffiliate ?? null, regional?.revision ?? null,
            ]));
            renewalClaim = {
              attemptId: randomUUID(),
              sessionId: null,
              sameRequest: true,
              updatedAt: refreshedAt,
            };
            await updateRenewalClaim({
              request_hash: fallbackHash,
              attempt_id: renewalClaim.attemptId,
              updated_at: refreshedAt,
            });
          }
          const baseFee = Math.round(baseFeeBasis * hostedFee / 100);
          session = await createSession(defaultPromotion, baseFee, renewalClaim);
        }
      } catch (error) {
        if (
          renewal &&
          error instanceof Stripe.errors.StripeError &&
          (error.statusCode ?? 0) >= 400 &&
          (error.statusCode ?? 0) < 500 &&
          error.statusCode !== 409 &&
          error.statusCode !== 429
        ) {
          await this.db("renewal_checkouts")
            .where({ tenant_id: this.tenant.id, license_id: renewal.id, lease_owner: renewalLease })
            .whereNull("stripe_session_id")
            .delete();
        }
        return regionalError(error);
      }
      if (renewal && session.id) {
        const now = Date.now();
        const saved = await this.db("renewal_checkouts")
          .where({ tenant_id: this.tenant.id, license_id: renewal.id, lease_owner: renewalLease })
          .andWhere("lease_until", ">", now)
          .update({ stripe_session_id: session.id, updated_at: now });
        if (saved !== 1) {
          // Only expire the session if another caller did NOT adopt the same
          // attempt or already save this exact idempotent session ID.
          const current = await this.db("renewal_checkouts")
            .where({ tenant_id: this.tenant.id, license_id: renewal.id })
            .first<{ attempt_id: string; stripe_session_id: string | null }>(
              "attempt_id",
              "stripe_session_id",
            );
          const adopted =
            current !== undefined &&
            (current.stripe_session_id === session.id ||
              current.attempt_id === renewalClaim!.attemptId);
          if (
            current &&
            current.attempt_id === renewalClaim!.attemptId &&
            current.stripe_session_id === null
          ) {
            await this.db("renewal_checkouts")
              .where({
                tenant_id: this.tenant.id,
                license_id: renewal.id,
                attempt_id: renewalClaim!.attemptId,
              })
              .whereNull("stripe_session_id")
              .update({ stripe_session_id: session.id, updated_at: now });
          } else if (!adopted) {
            await this.stripe.checkout.sessions
              .expire(session.id, {}, this.options())
              .catch(() => {});
          }
          check(
            false,
            409,
            "renewal_checkout_pending",
            "Another renewal checkout is already opening for this license. Retry shortly.",
          );
        }
      }
      return finish(session);
    } finally {
      if (renewal) {
        await this.db("renewal_checkouts")
          .where({ tenant_id: this.tenant.id, license_id: renewal.id, lease_owner: renewalLease })
          .update({ lease_owner: null, lease_until: 0 });
      }
    }
  }
  private checkoutResponse(
    session: Stripe.Checkout.Session,
    uiMode: "hosted" | "elements",
    returnUrl = this.checkoutReturnUrl("return"),
  ) {
    if (uiMode === "elements") {
      check(
        session.client_secret,
        502,
        "stripe_session",
        "Stripe did not return an Elements session.",
      );
      return {
        uiMode: "elements" as const,
        clientSecret: session.client_secret,
        publishableKey: this.config.stripePublishableKey!,
        ...(this.config.deploymentMode === "hosted"
          ? { stripeAccount: this.tenant.stripe_account_id! }
          : {}),
        returnUrl,
      };
    }
    check(
      session.url,
      502,
      "stripe_session",
      "Stripe did not return a checkout URL.",
    );
    return { url: session.url };
  }

  async portal(customerId: string) {
    check(
      !this.config.localBilling,
      503,
      "local_billing",
      "Stripe portal is disabled in local fixture mode.",
    );
    const session = await this.stripe.billingPortal.sessions.create(
      {
        customer: customerId,
        return_url: appUrl(this.config, `/t/${this.tenant.slug}`),
      },
      this.options(),
    );
    return { url: session.url };
  }
  // Privacy attribution must not depend on local subscription/license history:
  // one-off payments and old closed customers can have neither. All reads stay
  // in this merchant account. Null means the canonical object has no customer;
  // unknown event families and unavailable provider evidence must retry.
  async resolveCustomer(event: BillingEvent): Promise<string | null> {
    check(
      !this.config.localBilling,
      503,
      "local_billing",
      "Stripe attribution is disabled in local fixture mode.",
    );
    const options = this.options();
    const mode = this.config.stripeLiveMode ?? false;
    check(
      event.livemode === undefined || event.livemode === mode,
      400,
      "stripe_mode",
      "Stripe test and live modes cannot be mixed.",
    );
    const objectId = event.data.object.id;
    check(
      typeof objectId === "string" && objectId.length > 0,
      503,
      "billing_privacy_attribution_required",
      "Canonical event identity is required.",
    );
    const verify = <T extends { id: string; livemode: boolean }>(
      object: T,
      expected: string,
    ): T => {
      check(
        object.id === expected && object.livemode === mode,
        503,
        "billing_privacy_attribution_required",
        "Canonical provider identity or mode did not match.",
      );
      return object;
    };
    const customerId = (
      customer: string | Stripe.Customer | Stripe.DeletedCustomer | null,
    ): string | null => {
      const value = id(customer);
      check(
        customer === null || (typeof value === "string" && value.length > 0),
        503,
        "billing_privacy_attribution_required",
        "Canonical customer attribution is malformed.",
      );
      return value ?? null;
    };
    const chargeCustomer = async (chargeId: string) =>
      customerId(
        verify(
          await this.stripe.charges.retrieve(chargeId, {}, options),
          chargeId,
        ).customer,
      );
    const intentCustomer = async (intentId: string) =>
      customerId(
        verify(
          await this.stripe.paymentIntents.retrieve(intentId, {}, options),
          intentId,
        ).customer,
      );
    if (event.type.startsWith("charge.dispute.")) {
      const dispute = verify(
        await this.stripe.disputes.retrieve(objectId, {}, options),
        objectId,
      );
      const chargeId = id(dispute.charge);
      check(
        chargeId,
        503,
        "billing_privacy_attribution_required",
        "Canonical dispute charge is required.",
      );
      return chargeCustomer(chargeId);
    }
    if (
      event.type.startsWith("refund.") ||
      event.type.startsWith("charge.refund.")
    ) {
      const refund = await this.stripe.refunds.retrieve(objectId, {}, options);
      // Refund has no livemode in Stripe's schema. Its exact identity, the
      // signed envelope mode and the merchant-scoped canonical read prove
      // its context. Charge/PaymentIntent relations additionally verify mode.
      check(
        refund.id === objectId && event.livemode === mode,
        503,
        "billing_privacy_attribution_required",
        "Canonical refund identity and signed event mode are required.",
      );
      const customer = customerId(refund.customer);
      if (customer) return customer;
      const chargeId = id(refund.charge);
      if (chargeId) return chargeCustomer(chargeId);
      const intentId = id(refund.payment_intent);
      if (intentId) return intentCustomer(intentId);
      check(
        refund.charge === null && refund.payment_intent === null,
        503,
        "billing_privacy_attribution_required",
        "Canonical refund payment attribution is malformed.",
      );
      return null;
    }
    if (event.type.startsWith("charge.")) return chargeCustomer(objectId);
    if (event.type.startsWith("payment_intent."))
      return intentCustomer(objectId);
    let canonical:
      Stripe.Invoice | Stripe.Subscription | Stripe.Checkout.Session;
    if (event.type.startsWith("invoice."))
      canonical = await this.stripe.invoices.retrieve(objectId, {}, options);
    else if (event.type.startsWith("customer.subscription."))
      canonical = await this.stripe.subscriptions.retrieve(
        objectId,
        {},
        options,
      );
    else {
      check(
        event.type.startsWith("checkout.session."),
        503,
        "billing_privacy_attribution_required",
        "This event family requires canonical customer attribution support.",
      );
      canonical = await this.stripe.checkout.sessions.retrieve(
        objectId,
        {},
        options,
      );
    }
    return customerId(verify(canonical, objectId).customer);
  }
  async resolveSubscription(event: BillingEvent): Promise<string | null> {
    check(
      !this.config.localBilling,
      503,
      "local_billing",
      "Stripe reconciliation is disabled in local fixture mode.",
    );
    this.options();
    if (workerTurn()) return workerResolveSubscription(this, event);
    const obj = event.data.object;
    if (event.type.startsWith("customer.subscription.")) return String(obj.id);
    if (event.type.startsWith("invoice.")) {
      const invoice = await this.stripe.invoices.retrieve(
        String(obj.id),
        {},
        this.options(),
      );
      return id(invoice.parent?.subscription_details?.subscription) ?? null;
    }
    if (event.type.startsWith("checkout.session.")) {
      const session = await this.stripe.checkout.sessions.retrieve(
        String(obj.id),
        {},
        this.options(),
      );
      return oneTimeTarget(session) ?? id(session.subscription) ?? null;
    }
    let charge: Stripe.Charge | undefined;
    let eventIntent: string | undefined;
    if (event.type.startsWith("charge.dispute.")) {
      const dispute = await this.stripe.disputes.retrieve(
        String(obj.id),
        {},
        this.options(),
      );
      eventIntent = id(dispute.payment_intent);
      if (dispute.charge)
        charge = await this.stripe.charges.retrieve(
          id(dispute.charge)!,
          {},
          this.options(),
        );
    } else if (
      event.type.startsWith("refund.") ||
      event.type.startsWith("charge.refund.")
    ) {
      const refund = await this.stripe.refunds.retrieve(
        String(obj.id),
        {},
        this.options(),
      );
      eventIntent = id(refund.payment_intent);
      if (refund.charge)
        charge = await this.stripe.charges.retrieve(
          id(refund.charge)!,
          {},
          this.options(),
        );
    } else if (event.type.startsWith("charge."))
      charge = await this.stripe.charges.retrieve(
        String(obj.id),
        {},
        this.options(),
      );
    const pi = id(charge?.payment_intent) ?? eventIntent;
    if (pi) {
      for await (const payment of this.stripe.invoicePayments.list(
        {
          payment: { type: "payment_intent", payment_intent: pi },
          limit: 100,
        },
        this.options(),
      )) {
        const invoiceId = id(payment.invoice);
        if (!invoiceId) continue;
        const invoice = await this.stripe.invoices.retrieve(
          invoiceId,
          {},
          this.options(),
        );
        const sub = id(invoice.parent?.subscription_details?.subscription);
        if (sub) return sub;
      }
      const sessions = await this.stripe.checkout.sessions.list(
        { payment_intent: pi, limit: 1 },
        this.options(),
      );
      return sessions.data[0] ? oneTimeTarget(sessions.data[0]) : null;
    } else if (charge?.customer) {
      // Legacy direct-charge invoice payments cannot be filtered by charge in
      // Stripe's list API. Inspect this customer's invoices with pagination.
      for await (const invoice of this.stripe.invoices.list(
        {
          customer: id(charge.customer)!,
          limit: 100,
        },
        this.options(),
      )) {
        const subscription = id(
          invoice.parent?.subscription_details?.subscription,
        );
        if (!subscription) continue;
        for await (const payment of this.stripe.invoicePayments.list(
          {
            invoice: invoice.id,
            limit: 100,
          },
          this.options(),
        )) {
          if (id(payment.payment.charge) === charge.id) return subscription;
        }
      }
    }
    return null;
  }
  async subscriptionIds() {
    check(
      !this.config.localBilling,
      503,
      "local_billing",
      "Stripe reconciliation is disabled in local fixture mode.",
    );
    const result: string[] = [];
    for await (const s of this.stripe.subscriptions.list(
      {
        status: "all",
        limit: 100,
      },
      this.options(),
    ))
      result.push(s.id);
    // Stripe's subscription list never includes lifetime purchases. Revisit
    // their saved Checkout IDs so a missed refund or dispute is recoverable.
    const payments = await this.db("licenses")
      .join("customers", function () {
        this.on("customers.tenant_id", "licenses.tenant_id").andOn("customers.id", "licenses.customer_id");
      })
      .where({ "licenses.tenant_id": this.tenant.id, "licenses.refund_revoked": 0 })
      .whereNotNull("customers.stripe_id")
      .whereNotNull("licenses.one_time_payment_id")
      .pluck<string[]>("one_time_payment_id");
    // Full refunds permanently revoke access. Keep suspended and manually
    // revoked purchases current, and retain legacy IDs without a mode prefix.
    const oppositeMode = this.config.stripeLiveMode ? "cs_test_" : "cs_live_";
    for (const session of payments)
      if (!session.startsWith(oppositeMode)) result.push(`one_time:${session}`);
    const known = new Set(result);
    const now = Date.now();
    const pendingRenewals = await this.db("renewal_checkouts")
      .where({ tenant_id: this.tenant.id })
      .andWhere("lease_until", "<=", now)
      .select<{
        license_id: string;
        attempt_id: string;
        stripe_session_id: string | null;
        updated_at: number;
      }[]>("license_id", "attempt_id", "stripe_session_id", "updated_at");
    for (const row of pendingRenewals) {
      if (!row.stripe_session_id) {
        if (Number(row.updated_at) <= now - 25 * 3600000) {
          await this.db("renewal_checkouts")
            .where({
              tenant_id: this.tenant.id,
              license_id: row.license_id,
              attempt_id: row.attempt_id,
            })
            .whereNull("stripe_session_id")
            .andWhere("lease_until", "<=", now)
            .delete();
        }
        continue;
      }
      if (row.stripe_session_id.startsWith(oppositeMode)) continue;
      let session: Stripe.Checkout.Session;
      try {
        session = await this.stripe.checkout.sessions.retrieve(
          row.stripe_session_id,
          {},
          this.options(),
        );
      } catch (error) {
        if (
          error instanceof Stripe.errors.StripeAuthenticationError ||
          error instanceof Stripe.errors.StripePermissionError
        ) {
          throw error;
        }
        if (
          !(
            error instanceof Stripe.errors.StripeInvalidRequestError &&
            error.statusCode === 404
          )
        ) {
          console.warn("Skipping renewal checkout session lookup during reconcile", {
            tenantId: this.tenant.id,
            licenseId: row.license_id,
            sessionId: row.stripe_session_id,
            code: error instanceof Stripe.errors.StripeError ? error.code : undefined,
            statusCode: error instanceof Stripe.errors.StripeError ? error.statusCode : undefined,
          });
        }
        continue;
      }
      const zeroCompleted =
        session.status === "complete" &&
        session.payment_status === "no_payment_required" &&
        (session.amount_total ?? 0) === 0 &&
        (session.mode === "payment" || !id(session.subscription));
      if (session.status === "expired" || zeroCompleted) {
        await this.db("renewal_checkouts")
          .where({
            tenant_id: this.tenant.id,
            license_id: row.license_id,
            stripe_session_id: row.stripe_session_id,
          })
          .andWhere("lease_until", "<=", Date.now())
          .delete();
      } else if (session.status === "complete") {
        const target =
          session.mode === "payment"
            ? `one_time:${session.id}`
            : id(session.subscription);
        if (target && !known.has(target)) {
          known.add(target);
          result.push(target);
        }
      }
    }
    return result.concat(await bundleSessionIds(this));
  }
}
