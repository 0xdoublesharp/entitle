import { stripeExponent } from "../packages/shared/regional-pricing.ts";
export { stripeExponent };
import { loadStripe } from "@stripe/stripe-js/pure/index.js";
import type {
  Appearance,
  StripeCheckoutElementsSdkOptions,
  StripeCheckoutSession,
} from "@stripe/stripe-js";

export interface ElementsCheckout {
  uiMode: "elements";
  clientSecret: string;
  publishableKey: string;
  stripeAccount?: string;
  regionalCountry?: string;
  returnUrl: string;
}
export type CheckoutSession = Pick<
  StripeCheckoutSession,
  "currency" | "status" | "canConfirm"
> & {
  total: Pick<StripeCheckoutSession["total"], "total">;
};
export interface CheckoutActions {
  getSession(): CheckoutSession;
  confirm(options: {
    returnUrl: string;
    redirect: "if_required";
  }): Promise<
    | { type: "success"; session: CheckoutSession }
    | { type: "error"; error: { message: string } }
  >;
}
export interface CheckoutSdk {
  on(event: "change", callback: (session: CheckoutSession) => void): void;
  createBillingAddressElement?(): {
    mount(container: HTMLElement): void;
    destroy(): void;
    getValue(): Promise<{ complete: boolean; value: { address: { country: string } } }>;
  };
  createPaymentElement(): {
    on(event: "loaderror", callback: () => void): void;
    mount(container: HTMLElement): void;
    destroy(): void;
  };
  loadActions(): Promise<
    | { type: "success"; actions: CheckoutActions }
    | { type: "error"; error: { message: string } }
  >;
}
export type CheckoutLoader = (
  key: string,
  options: { stripeAccount?: string },
) => Promise<{
  initCheckoutElementsSdk(
    options: StripeCheckoutElementsSdkOptions,
  ): CheckoutSdk;
} | null>;
export const stripeLoader: CheckoutLoader = loadStripe;
export const appearance: Appearance = {
  theme: "stripe",
  variables: {
    colorPrimary: "#286551",
    colorBackground: "#ffffff",
    colorText: "#1d302d",
    colorDanger: "#8b2d38",
    fontFamily:
      'Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    borderRadius: "6px",
    spacingUnit: "4px",
  },
  rules: {
    ".Input": {
      borderColor: "#788b7e",
      boxShadow: "none",
      padding: "12px 13px",
    },
    ".Input:focus": { borderColor: "#165e44", boxShadow: "0 0 0 3px #e5efe8" },
    ".Label": { fontWeight: "650", fontSize: "13px", marginBottom: "8px" },
  },
};
export interface CheckoutState {
  phase:
    | "idle"
    | "loading"
    | "ready"
    | "submitting"
    | "error"
    | "pending"
    | "complete";
  amount: string;
  currency: string;
  error: string;
  expired: boolean;
  canConfirm: boolean;
}
export const emptyCheckoutState: CheckoutState = {
  phase: "idle",
  amount: "",
  currency: "",
  error: "",
  expired: false,
  canConfirm: false,
};

export class CheckoutController {
  state: CheckoutState = { ...emptyCheckoutState };
  private revision = 0;
  private details: ElementsCheckout | null = null;
  private element: ReturnType<CheckoutSdk["createPaymentElement"]> | null =
    null;
  private address: ReturnType<NonNullable<CheckoutSdk["createBillingAddressElement"]>> | null = null;
  private actions: CheckoutActions | null = null;
  private loader: CheckoutLoader;
  private changed: (state: CheckoutState) => void;
  constructor(loader: CheckoutLoader, changed: (state: CheckoutState) => void) {
    this.loader = loader;
    this.changed = changed;
  }
  private update(patch: Partial<CheckoutState>) {
    this.state = { ...this.state, ...patch };
    this.changed(this.state);
  }
  private release() {
    if (this.details) this.details.clientSecret = "";
    this.details = null;
    this.actions = null;
    this.address?.destroy();
    this.address = null;
    this.element?.destroy();
    this.element = null;
  }
  private sync(session: CheckoutSession, confirmed = false) {
    if (session.status.type === "expired") {
      this.revision++;
      this.release();
      this.update({
        phase: "error",
        error: "This checkout session expired. Start again to continue.",
        expired: true,
        canConfirm: false,
      });
      return false;
    }
    const totals = {
      amount: session.total.total.amount,
      currency: session.currency,
    };
    if (session.status.type === "complete" || confirmed) {
      const paid =
        session.status.type === "complete" &&
        session.status.paymentStatus !== "unpaid";
      this.revision++;
      this.release();
      this.update({
        ...totals,
        phase: paid ? "complete" : "pending",
        error: "",
        canConfirm: false,
      });
      return false;
    }
    this.update({ ...totals, canConfirm: session.canConfirm });
    return true;
  }
  async start(
    details: ElementsCheckout,
    container: HTMLElement,
    email: string,
    addressContainer?: HTMLElement,
  ) {
    this.dispose();
    const revision = this.revision;
    this.details = details;
    this.update({ phase: "loading" });
    try {
      const stripe = await this.loader(details.publishableKey, {
        ...(details.stripeAccount ? { stripeAccount: details.stripeAccount } : {}),
      });
      if (revision !== this.revision) return;
      if (!stripe) throw Error("Stripe unavailable");
      const sdk = stripe.initCheckoutElementsSdk({
        clientSecret: details.clientSecret,
        elementsOptions: { appearance },
        defaultValues: { email, ...(details.regionalCountry
          ? { billingAddress: { address: { country: details.regionalCountry } } } : {}) },
      });
      details.clientSecret = "";
      if (details.regionalCountry) {
        if (!addressContainer || !sdk.createBillingAddressElement) throw Error("Billing form unavailable");
        this.address = sdk.createBillingAddressElement();
        this.address.mount(addressContainer);
      }
      this.element = sdk.createPaymentElement();
      this.element.on("loaderror", () => {
        if (revision !== this.revision || !this.element) return;
        this.revision++;
        this.release();
        this.update({
          phase: "error",
          error: "Payment form could not load. Try again.",
          canConfirm: false,
        });
      });
      this.element.mount(container);
      const result = await sdk.loadActions();
      if (revision !== this.revision) return;
      if (result.type === "error") {
        this.release();
        this.update({ phase: "error", error: result.error.message });
        return;
      }
      this.actions = result.actions;
      if (!this.sync(this.actions.getSession())) return;
      this.update({ phase: "ready" });
      sdk.on("change", (session) => {
        if (revision === this.revision && this.actions) this.sync(session);
      });
    } catch {
      if (revision !== this.revision) return;
      this.release();
      this.update({
        phase: "error",
        error: "Secure checkout could not load. Try again.",
      });
    }
  }
  async confirm() {
    if (
      this.state.phase !== "ready" ||
      !this.state.canConfirm ||
      !this.actions ||
      !this.details
    )
      return;
    const revision = this.revision;
    this.update({ phase: "submitting", error: "" });
    try {
      if (this.address) {
        const billing = await this.address.getValue();
        if (revision !== this.revision) return;
        if (!billing.complete || billing.value.address.country !== this.details.regionalCountry) {
          this.update({ phase: "ready", error: !billing.complete ? "Complete your billing address." :
            "This price is for a different billing country. Cancel checkout and uncheck regional pricing to use the standard price." });
          return;
        }
      }
      const result = await this.actions.confirm({
        returnUrl: this.details.returnUrl,
        redirect: "if_required",
      });
      if (revision !== this.revision) return;
      if (result.type === "error") {
        this.update({ phase: "ready", error: result.error.message });
        return;
      }
      this.sync(result.session, true);
    } catch {
      if (revision !== this.revision) return;
      this.update({
        phase: "ready",
        error: "Payment could not be submitted. Try again.",
      });
    }
  }
  dispose() {
    this.revision++;
    this.release();
    this.update({ ...emptyCheckoutState });
  }
}

export interface PlanPricing {
  unit_amount?: number | null;
  currency?: string | null;
  billing_interval?: string | null;
}
const intervals = {
  month: {
    suffix: " / month",
    label: "Monthly subscription",
    renewal: "Renews monthly until canceled.",
  },
  year: {
    suffix: " / year",
    label: "Annual subscription",
    renewal: "Renews annually until canceled.",
  },
  lifetime: {
    suffix: " one-time",
    label: "Lifetime license",
    renewal: "One-time purchase. No recurring renewal.",
  },
};
// Plans recorded before billing intervals existed accepted annual prices only.
export const planInterval = (plan: PlanPricing) => {
  if (plan.billing_interval === "lifetime") return intervals.lifetime;
  return plan.billing_interval === "month" ? intervals.month : intervals.year;
};
/** Formats integer Stripe amounts without losing precision on large totals. */
export function formatMinorAmount(
  currency: string,
  minor: string | number,
  options?: Intl.NumberFormatOptions,
) {
  const formatter = new Intl.NumberFormat("en-US", {
    ...options,
    style: "currency",
    currency: currency.toUpperCase(),
  });
  const digits = formatter.resolvedOptions().maximumFractionDigits!;
  const value = BigInt(minor);
  const scale = 10n ** BigInt(stripeExponent(currency));
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const fraction = (absolute % scale).toString().padStart(digits, "0");
  return (
    (negative ? "-" : "") +
    formatter
      .formatToParts(absolute / scale)
      .map((part) => (part.type === "fraction" ? fraction : part.value))
      .join("")
  );
}
// Catalog prices are rendered again on every keystroke in the purchase form.
const priceFormatters = new Map<string, Intl.NumberFormat>();
/** Formats a catalog price such as "$49 / year", or "" when the plan has no usable price. */
export function planPrice(plan: PlanPricing) {
  if (typeof plan.unit_amount !== "number" || !plan.currency) return "";
  const currency = plan.currency.toUpperCase();
  let formatter = priceFormatters.get(currency);
  if (!formatter) {
    try {
      formatter = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
        trailingZeroDisplay: "stripIfInteger",
      });
    } catch {
      return "";
    }
    if (priceFormatters.size >= 32) priceFormatters.clear();
    priceFormatters.set(currency, formatter);
  }
  const scale = 10 ** stripeExponent(currency);
  return `${formatter.format(plan.unit_amount / scale)}${planInterval(plan).suffix}`;
}
