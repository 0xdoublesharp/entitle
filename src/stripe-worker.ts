import { countryConflict, marketSignals, regionalMetrics } from "./regional-pricing.ts";
import type Stripe from "stripe";
import type { StripeBilling } from "./stripe.ts";
import { appliedInvoiceCredit, creditInvoiceTotal, merchantBillingStatus, merchantInvoiceLine, oneTimeTarget, settleMerchantGrants, type MerchantGrantCredit } from "./stripe.ts";
import { reconciliationLockId, type BillingEvent, type BillingSnapshot, type PaidGrant } from "./billing.ts";
import { hash } from "./crypto.ts";
import { check } from "./errors.ts";
import { LIFETIME_PAID_THROUGH } from "./licensing.ts";
import { workerTurn, type WorkerFact } from "./worker-continuation.ts";
import { checkoutAccount, checkoutEvidence, type CheckoutEvidence } from "./bundle-orders.ts";

const providerId = (value: string | { id: string } | null | undefined) =>
  typeof value === "string" ? value : value?.id;
type Source = Pick<StripeBilling, "db" | "tenant" | "stripe" | "options" | "config">;
const providerIdentity = (source: Source) => hash(JSON.stringify([
  source.options().stripeAccount ?? source.config.standaloneStripeAccountId ?? null,
  source.config.stripeLiveMode === true,
  hash(source.config.stripeSecret),
]));
interface Invoice {
  id: string; currency: string; amount: number; paidAt: number;
  creditTotal: number; readLines: boolean; prorationInvoice: boolean;
}
interface Payment { id: string; intent: string | null; charge: string | null }
interface Charge { review?: boolean; id: string; paid: boolean; refunded: number; disputed: boolean }
type SnapshotPhase = "subscription" | "customer" | "invoices" | "invoice" |
  "payments" | "payment" | "charges" | "direct-charge" | "charge" | "disputes" |
  "balances" | "lines" | "refresh-subscription" | "refresh-customer" | "done";
interface SnapshotState {
  version: 4; subscriptionId: string; revision: number; identity: string; phase: SnapshotPhase;
  customerId: string; email: string; billingStatus: string;
  regionalCountry?: string | undefined; review?: boolean; invoiceDisputed?: boolean;
  renewLicenseId?: string | undefined; renewalAttemptId?: string | undefined; affiliateCode?: string | undefined;
  invoicePage: Invoice[]; invoiceIndex: number; invoiceCursor: string | null;
  invoiceNext: string | null; invoiceMore: boolean;
  paymentPage: Payment[]; paymentIndex: number; paymentCursor: string | null;
  paymentNext: string | null; paymentMore: boolean;
  chargePage: Charge[]; chargeIndex: number; chargeCursor: string | null;
  chargeNext: string | null; chargeMore: boolean;
  disputeCursor: string | null; lineCursor: string | null; refunded: number;
  balanceCursor: string | null; appliedCredit: number; settled: boolean;
  suspended: boolean; fullyRefunded: boolean;
}
const charge = (value: Stripe.Charge, country?: string): Charge => ({
  review: countryConflict(country, marketSignals(value)), id: value.id, paid: value.paid, refunded: value.amount_refunded, disputed: value.disputed,
});
const cursor = (value: string | null) => value ? { starting_after: value } : {};
function nextPage<T extends { id: string }>(page: Stripe.ApiList<T>) {
  check(!page.has_more || page.data.length > 0, 502, "billing_pagination", "Provider pagination did not advance.");
  return page.data.at(-1)?.id ?? null;
}

interface OneTimeState {
  version: 4; target: string; revision: number; identity: string;
  phase: "session" | "customer" | "intent" | "charges" | "disputes" | "done";
  customerId: string; email: string; intentId?: string | undefined; priceId?: string | undefined;
  regionalCountry?: string | undefined; review?: boolean;
  renewLicenseId?: string | undefined; affiliateCode?: string | undefined; currency: string;
  checkout?: CheckoutEvidence;
  paid: number; refunded: number; paidAt: number; suspended: boolean;
  chargeCursor: string | null; chargeMore: boolean; seenCharges: string[];
  disputedCharges: string[]; disputeCursor: string | null;
}

export async function oneTimeSnapshot(source: Source, target: string): Promise<BillingSnapshot> {
  const turn = workerTurn();
  const sessionId = target.slice("one_time:".length);
  const slot = "merchant.one-time";
  const revision = turn ? Number((await source.db("locks")
    .where({ id: reconciliationLockId(source.tenant.id, target) }).first())?.version ?? 0) : 0;
  const initial: OneTimeState = {
    version: 4, target, revision, identity: turn ? providerIdentity(source) : "", phase: "session",
    customerId: "", email: "", currency: "", paid: 0, refunded: 0, paidAt: 0,
    suspended: false, chargeCursor: null, chargeMore: false, seenCharges: [], disputedCharges: [], disputeCursor: null,
  };
  let state = turn ? await turn.state(slot, initial) : initial;
  if (turn && (state.version !== initial.version || state.target !== target ||
    state.revision !== revision || state.identity !== initial.identity)) {
    await turn.reset(slot);
    state = initial;
  }
  const seenCharges = new Set(state.seenCharges);
  const read = <T>(call: (options: Stripe.RequestOptions) => Promise<T>) =>
    turn ? turn.read((options) => call({ ...source.options(), ...options })) : call(source.options());
  while (true) {
    switch (state.phase) {
      case "session": {
        const session = await read((options) => source.stripe.checkout.sessions.retrieve(
          sessionId, { expand: ["line_items"] }, options,
        ));
        check(session.id === sessionId && session.mode === "payment", 502, "billing_mismatch", "Billing snapshot mismatch.");
        state.checkout = checkoutEvidence(session, checkoutAccount(source));
        state.customerId = providerId(session.customer) ?? "";
        state.regionalCountry = session.metadata?.regional_country;
        state.renewLicenseId = session.metadata?.renew_license_id || undefined;
        state.affiliateCode = session.metadata?.affiliate_code || undefined;
        if (session.payment_status === "paid" && (session.amount_total ?? 0) > 0) {
          state.intentId = providerId(session.payment_intent);
          state.currency = session.currency ?? "";
          const lines = session.line_items;
          if (lines && !lines.has_more && lines.data.length === 1)
            state.priceId = lines.data[0]?.price?.id;
        }
        state.phase = state.customerId ? "customer" : "done";
        break;
      }
      case "customer": {
        const customer = await read((options) => source.stripe.customers.retrieve(state.customerId, {}, options));
        state.email = customer.deleted ? "" : customer.email ?? "";
        const checkout = state.checkout;
        if (state.intentId && state.priceId && state.currency) state.phase = "charges";
        else if ((checkout?.orderId || state.renewLicenseId) && checkout?.intentId && checkout.sessionStatus === "complete" && checkout.paymentStatus === "unpaid")
          state.phase = "intent";
        else state.phase = "done";
        break;
      }
      case "intent": {
        const checkout = state.checkout!;
        const intent = await read((options) => source.stripe.paymentIntents.retrieve(checkout.intentId!, {}, options));
        check(
          intent.id === checkout.intentId && intent.livemode === checkout.livemode &&
            providerId(intent.customer) === state.customerId,
          502, "billing_mismatch", "Billing snapshot mismatch.",
        );
        // A completed Checkout whose bank payment failed cannot be reopened.
        // An in-flight intent may still settle, even after the browser leaves.
        checkout.failed = intent.status === "canceled" ||
          (intent.status === "requires_payment_method" && intent.last_payment_error != null);
        state.phase = "done";
        break;
      }
      case "charges": {
        const page = await read((options) => source.stripe.charges.list({
          payment_intent: state.intentId!, limit: 100, ...cursor(state.chargeCursor),
        }, options));
        state.chargeCursor = nextPage(page);
        state.chargeMore = page.has_more;
        turn?.work(page.data.length);
        for (const charge of page.data) {
          // Retrying a malformed page from its cursor could keep counting the
          // same capture. Restart from the session on the next worker attempt.
          if (seenCharges.has(charge.id)) {
            await turn?.reset(slot);
            check(false, 502, "billing_pagination", "Stripe repeated a charge in the payment history.");
          }
          seenCharges.add(charge.id);
          state.seenCharges.push(charge.id);
          if (!charge.paid || charge.amount_captured <= 0) continue;
          // Compare amounts in the Checkout currency. Localized presentment
          // totals are separate and must never contribute to this sum.
          if (charge.currency !== state.currency || providerId(charge.payment_intent) !== state.intentId) {
            await turn?.reset(slot);
            check(false, 502, "billing_mismatch", "The captured charge does not match Checkout.");
          }
          state.review ||= countryConflict(state.regionalCountry, marketSignals(charge));
          state.paid += charge.amount_captured;
          state.refunded += Math.min(charge.amount_captured, charge.amount_refunded);
          const paidAt = charge.created * 1000;
          state.paidAt = state.paidAt ? Math.min(state.paidAt, paidAt) : paidAt;
          if (charge.disputed && !state.suspended) state.disputedCharges.push(charge.id);
        }
        state.phase = state.disputedCharges.length ? "disputes" : state.chargeMore ? "charges" : "done";
        break;
      }
      case "disputes": {
        const page = await read((options) => source.stripe.disputes.list({
          charge: state.disputedCharges[0]!, limit: 100, ...cursor(state.disputeCursor),
        }, options));
        const next = nextPage(page);
        turn?.work(page.data.length);
        if ((!page.data.length && !state.disputeCursor) ||
          page.data.some((item) => !["won", "warning_closed"].includes(item.status))) {
          state.suspended = true;
          state.disputedCharges = [];
        } else if (page.has_more) {
          state.disputeCursor = next;
          break;
        } else {
          state.disputedCharges.shift();
        }
        state.disputeCursor = null;
        if (!state.disputedCharges.length) state.phase = state.chargeMore ? "charges" : "done";
        break;
      }
      case "done": {
        turn?.beginApply();
        check(state.checkout, 502, "billing_mismatch", "Checkout payment evidence is incomplete.");
        const settled = state.paid > 0 && state.paid === state.checkout.amountTotal;
        const invoiceId = state.intentId ?? sessionId;
        return {
          subscriptionId: target, oneTimePaymentId: sessionId, renewLicenseId: state.renewLicenseId,
          affiliateCode: state.affiliateCode,
          oneTimeSession: state.checkout,
          customerId: state.customerId, email: state.email, billingStatus: "lifetime",
          suspended: state.suspended, fullyRefunded: settled && state.refunded >= state.paid,
          grants: settled ? [{
            id: sessionId, invoiceId, priceId: state.priceId!, periodStart: state.paidAt,
            periodEnd: LIFETIME_PAID_THROUGH, paidAt: state.paidAt, settled,
          }] : [],
          invoices: settled ? [{
            ...(state.suspended ? { disputed: true } : {}),
            ...regionalMetrics(state.regionalCountry, !!state.review),
            invoiceId, currency: state.currency, paidMinor: state.paid, refundedMinor: state.refunded,
            paidAt: state.paidAt,
          }] : [],
        };
      }
    }
    await turn?.save(slot, state, [], state.phase === "done");
  }
}

export async function workerSnapshot(source: Source, subscriptionId: string): Promise<BillingSnapshot> {
  if (subscriptionId.startsWith("one_time:")) return oneTimeSnapshot(source, subscriptionId);
  const turn = workerTurn()!;
  const slot = "merchant.snapshot";
  const revision = Number((await source.db("locks")
    .where({ id: reconciliationLockId(source.tenant.id, subscriptionId) }).first())?.version ?? 0);
  const initial: SnapshotState = {
    version: 4, subscriptionId, revision, identity: providerIdentity(source), phase: "subscription", customerId: "", email: "", billingStatus: "",
    invoicePage: [], invoiceIndex: 0, invoiceCursor: null, invoiceNext: null, invoiceMore: false,
    paymentPage: [], paymentIndex: 0, paymentCursor: null, paymentNext: null, paymentMore: false,
    chargePage: [], chargeIndex: 0, chargeCursor: null, chargeNext: null, chargeMore: false,
    disputeCursor: null, lineCursor: null, refunded: 0, suspended: false, fullyRefunded: false,
    balanceCursor: null, appliedCredit: 0, settled: false,
  };
  let state = await turn.state(slot, initial);
  if (state.version !== initial.version || state.subscriptionId !== subscriptionId || state.revision !== revision || state.identity !== initial.identity) {
    await turn.reset(slot);
    state = initial;
  }
  const read = <T>(call: (options: Stripe.RequestOptions) => Promise<T>) =>
    turn.read((options) => call({ ...source.options(), ...options }));
  while (true) {
    const invoice = state.invoicePage[state.invoiceIndex];
    const payment = state.paymentPage[state.paymentIndex];
    const selected = state.chargePage[state.chargeIndex];
    const facts: WorkerFact[] = [];
    switch (state.phase) {
      case "subscription":
      case "refresh-subscription": {
        const sub = await read((options) => source.stripe.subscriptions.retrieve(subscriptionId, {}, options));
        state.customerId = providerId(sub.customer)!;
        state.billingStatus = merchantBillingStatus(sub);
        state.regionalCountry = sub.metadata?.regional_country;
        state.renewLicenseId = sub.metadata?.renew_license_id || undefined;
        state.renewalAttemptId = sub.metadata?.renewal_attempt_id || undefined;
        state.affiliateCode = sub.metadata?.affiliate_code || undefined;
        state.phase = state.phase === "subscription" ? "customer" : "refresh-customer";
        break;
      }
      case "customer":
      case "refresh-customer": {
        const customer = await read((options) => source.stripe.customers.retrieve(state.customerId, {}, options));
        state.email = customer.deleted ? "" : customer.email ?? "";
        state.phase = state.phase === "customer" ? "invoices" : "done";
        break;
      }
      case "invoices": {
        const page = await read((options) => source.stripe.invoices.list({
          subscription: subscriptionId, limit: 100, ...cursor(state.invoiceCursor),
        }, options));
        state.invoiceNext = nextPage(page);
        state.invoiceMore = page.has_more;
        state.invoicePage = page.data.filter((item) => item.status === "paid").map((item) => ({
          id: item.id, currency: item.currency, amount: item.amount_paid,
          paidAt: (item.status_transitions.paid_at ?? item.created) * 1000,
          creditTotal: creditInvoiceTotal(item, state.customerId),
          readLines: item.amount_paid > 0 || (item.amount_due === 0 && item.amount_remaining === 0),
          prorationInvoice: item.total <= 0,
        }));
        state.invoiceIndex = 0;
        state.phase = "invoice";
        break;
      }
      case "invoice":
        if (!invoice) {
          state.invoiceCursor = state.invoiceNext;
          state.phase = state.invoiceMore ? "invoices" : "refresh-subscription";
        } else if (invoice.amount > 0) {
          state.settled = true;
          state.paymentCursor = null;
          state.review = false;
          state.invoiceDisputed = false;
          state.refunded = 0;
          state.phase = "payments";
        } else if (invoice.creditTotal > 0) {
          state.balanceCursor = null;
          state.appliedCredit = 0;
          state.phase = "balances";
        } else {
          state.settled = false;
          facts.push({ kind: "unsettled-invoice", id: invoice.id, value: invoice.id });
          if (invoice.readLines) {
            state.lineCursor = null;
            state.phase = "lines";
          } else state.invoiceIndex++;
        }
        break;
      case "payments": {
        const page = await read((options) => source.stripe.invoicePayments.list({
          invoice: invoice!.id, status: "paid", limit: 100, ...cursor(state.paymentCursor),
        }, options));
        state.paymentNext = nextPage(page);
        state.paymentMore = page.has_more;
        state.paymentPage = page.data.map((item) => ({ id: item.id,
          intent: providerId(item.payment.payment_intent) ?? null,
          charge: providerId(item.payment.charge) ?? null }));
        state.paymentIndex = 0;
        state.phase = "payment";
        break;
      }
      case "payment":
        if (!payment) {
          if (state.paymentMore) {
            state.paymentCursor = state.paymentNext;
            state.phase = "payments";
          } else {
            state.fullyRefunded ||= state.refunded >= invoice!.amount;
            facts.push({ kind: "invoices", id: invoice!.id, value: {
              ...(state.invoiceDisputed ? { disputed: true } : {}),
              ...regionalMetrics(state.regionalCountry, !!state.review),
              invoiceId: invoice!.id, currency: invoice!.currency,
              paidMinor: invoice!.amount, refundedMinor: Math.min(invoice!.amount, state.refunded),
              paidAt: invoice!.paidAt,
            } });
            state.lineCursor = null;
            state.phase = "lines";
          }
        } else if (payment.intent) {
          state.chargeCursor = null;
          state.phase = "charges";
        } else if (payment.charge) state.phase = "direct-charge";
        else state.paymentIndex++;
        break;
      case "charges": {
        const page = await read((options) => source.stripe.charges.list({
          payment_intent: payment!.intent!, limit: 100, ...cursor(state.chargeCursor),
        }, options));
        state.chargeNext = nextPage(page);
        state.chargeMore = page.has_more;
        state.chargePage = page.data.map((value) => charge(value, state.regionalCountry));
        state.chargeIndex = 0;
        state.phase = "charge";
        break;
      }
      case "direct-charge": {
        const selected = await read((options) => source.stripe.charges.retrieve(payment!.charge!, {}, options));
        state.chargePage = [charge(selected, state.regionalCountry)];
        state.chargeIndex = 0;
        state.chargeMore = false;
        state.phase = "charge";
        break;
      }
      case "charge":
        if (!selected) {
          if (state.chargeMore) {
            state.chargeCursor = state.chargeNext;
            state.phase = "charges";
          } else {
            state.paymentIndex++;
            state.phase = "payment";
          }
        } else {
          const seen = hash(JSON.stringify([invoice!.id, selected.id]));
          if (!selected.paid || await turn.fact(slot, "seen-charge", seen)) state.chargeIndex++;
          else {
            state.review ||= !!selected.review;
            state.refunded += selected.refunded;
            facts.push({ kind: "seen-charge", id: seen, value: true });
            if (selected.disputed) {
              state.disputeCursor = null;
              state.phase = "disputes";
            } else state.chargeIndex++;
          }
        }
        break;
      case "disputes": {
        const page = await read((options) => source.stripe.disputes.list({
          charge: selected!.id, limit: 100, ...cursor(state.disputeCursor),
        }, options));
        const next = nextPage(page);
        state.invoiceDisputed ||= (!state.disputeCursor && page.data.length === 0) ||
          page.data.some((item) => !["won", "warning_closed"].includes(item.status));
        state.suspended ||= state.invoiceDisputed;
        if (page.has_more) state.disputeCursor = next;
        else { state.chargeIndex++; state.phase = "charge"; }
        break;
      }
      case "balances": {
        const page = await read((options) => source.stripe.customers.listBalanceTransactions(
          state.customerId, { limit: 100, ...cursor(state.balanceCursor) }, options,
        ));
        const next = nextPage(page);
        for (const transaction of page.data)
          state.appliedCredit += appliedInvoiceCredit(
            transaction, invoice!, state.customerId, source.config.stripeLiveMode ?? false,
          );
        if (page.has_more) state.balanceCursor = next;
        else {
          state.settled = state.appliedCredit >= invoice!.creditTotal;
          if (!state.settled)
            facts.push({ kind: "unsettled-invoice", id: invoice!.id, value: invoice!.id });
          state.lineCursor = null;
          state.phase = "lines";
        }
        break;
      }
      case "lines": {
        const page = await read((options) => source.stripe.invoices.listLineItems(invoice!.id, {
          limit: 100, ...cursor(state.lineCursor),
        }, options));
        const next = nextPage(page);
        for (const line of page.data) {
          const { grant, credit } = merchantInvoiceLine(line, invoice!, state.settled, invoice!.prorationInvoice);
          if (grant) facts.push({ kind: "grants", id: line.id, value: grant });
          if (credit) facts.push({ kind: "grant-credit", id: line.id, value: credit });
        }
        if (page.has_more) state.lineCursor = next;
        else { state.invoiceIndex++; state.phase = "invoice"; }
        break;
      }
      case "done":
        turn.beginApply();
        return { subscriptionId, customerId: state.customerId, email: state.email,
          billingStatus: state.billingStatus, renewLicenseId: state.renewLicenseId,
          renewalAttemptId: state.renewalAttemptId,
          affiliateCode: state.affiliateCode,
          suspended: state.suspended, fullyRefunded: state.fullyRefunded,
          ...settleMerchantGrants(
            await turn.facts<PaidGrant>(slot, "grants"),
            await turn.facts<MerchantGrantCredit>(slot, "grant-credit"),
            await turn.facts<string>(slot, "unsettled-invoice"),
          ),
          invoices: await turn.facts<NonNullable<BillingSnapshot["invoices"]>[number]>(slot, "invoices") };
    }
    await turn.save(slot, state, facts, state.phase === "done");
  }
}

type ResolvePhase = "event" | "charge" | "intent-payments" | "intent-invoice" | "intent-checkout" |
  "customer-invoices" | "customer-invoice" | "legacy-payments" | "done";
interface ResolveState {
  version: 3; eventId: string; identity: string; phase: ResolvePhase; chargeId: string | null;
  customerId: string | null; intentId: string | null; result: string | null;
  cursor: string | null; next: string | null; more: boolean;
  invoices: { id: string; subscription: string | null }[]; index: number;
  payments: { id: string; invoice: string | null }[]; paymentIndex: number;
  paymentCursor: string | null;
}
export async function workerResolveSubscription(source: Source, event: BillingEvent): Promise<string | null> {
  const turn = workerTurn()!;
  const slot = "merchant.resolve";
  const initial: ResolveState = {
    version: 3, eventId: event.id, identity: providerIdentity(source), phase: "event", chargeId: null,
    customerId: null, intentId: null, result: null, cursor: null, next: null, more: false,
    invoices: [], index: 0, payments: [], paymentIndex: 0, paymentCursor: null,
  };
  let state = await turn.state<ResolveState>(slot, initial);
  if (state.eventId !== event.id || state.version !== initial.version || state.identity !== initial.identity) {
    await turn.reset(slot);
    state = initial;
  }
  const read = <T>(call: (options: Stripe.RequestOptions) => Promise<T>) =>
    turn.read((options) => call({ ...source.options(), ...options }));
  while (true) {
    const objectId = String(event.data.object.id);
    switch (state.phase) {
      case "event":
        if (event.type.startsWith("customer.subscription.")) {
          state.result = objectId; state.phase = "done";
        } else if (event.type.startsWith("invoice.")) {
          const invoice = await read((options) => source.stripe.invoices.retrieve(objectId, {}, options));
          state.result = providerId(invoice.parent?.subscription_details?.subscription) ?? null;
          state.phase = "done";
        } else if (event.type.startsWith("checkout.session.")) {
          const session = await read((options) => source.stripe.checkout.sessions.retrieve(objectId, {}, options));
          state.result = oneTimeTarget(session) ?? providerId(session.subscription) ?? null; state.phase = "done";
        } else if (event.type.startsWith("charge.dispute.")) {
          const dispute = await read((options) => source.stripe.disputes.retrieve(objectId, {}, options));
          state.chargeId = providerId(dispute.charge) ?? null;
          state.intentId = providerId(dispute.payment_intent) ?? null;
          state.phase = state.chargeId ? "charge" : state.intentId ? "intent-payments" : "done";
        } else if (event.type.startsWith("refund.") || event.type.startsWith("charge.refund.")) {
          const refund = await read((options) => source.stripe.refunds.retrieve(objectId, {}, options));
          state.chargeId = providerId(refund.charge) ?? null;
          state.intentId = providerId(refund.payment_intent) ?? null;
          state.phase = state.chargeId ? "charge" : state.intentId ? "intent-payments" : "done";
        } else if (event.type.startsWith("charge.")) {
          state.chargeId = objectId; state.phase = "charge";
        } else state.phase = "done";
        break;
      case "charge": {
        const charge = await read((options) => source.stripe.charges.retrieve(state.chargeId!, {}, options));
        state.intentId = providerId(charge.payment_intent) ?? state.intentId;
        state.customerId = providerId(charge.customer) ?? null;
        state.phase = state.intentId ? "intent-payments" : state.customerId ? "customer-invoices" : "done";
        break;
      }
      case "intent-payments": {
        const page = await read((options) => source.stripe.invoicePayments.list({
          payment: { type: "payment_intent", payment_intent: state.intentId! },
          limit: 100, ...cursor(state.cursor),
        }, options));
        state.next = nextPage(page); state.more = page.has_more;
        state.payments = page.data.map((item) => ({ id: item.id, invoice: providerId(item.invoice) ?? null }));
        state.paymentIndex = 0; state.phase = "intent-invoice";
        break;
      }
      case "intent-invoice": {
        const selected = state.payments[state.paymentIndex];
        if (!selected) {
          state.cursor = state.next; state.phase = state.more ? "intent-payments" : "intent-checkout";
        } else if (!selected.invoice) state.paymentIndex++;
        else {
          const invoice = await read((options) => source.stripe.invoices.retrieve(selected.invoice!, {}, options));
          state.result = providerId(invoice.parent?.subscription_details?.subscription) ?? null;
          if (state.result) state.phase = "done";
          else state.paymentIndex++;
        }
        break;
      }
      case "intent-checkout": {
        const page = await read((options) => source.stripe.checkout.sessions.list({
          payment_intent: state.intentId!, limit: 1,
        }, options));
        state.result = page.data[0] ? oneTimeTarget(page.data[0]) : null;
        state.phase = "done";
        break;
      }
      case "customer-invoices": {
        const page = await read((options) => source.stripe.invoices.list({
          customer: state.customerId!, limit: 100, ...cursor(state.cursor),
        }, options));
        state.next = nextPage(page); state.more = page.has_more;
        state.invoices = page.data.map((item) => ({ id: item.id,
          subscription: providerId(item.parent?.subscription_details?.subscription) ?? null }));
        state.index = 0; state.phase = "customer-invoice";
        break;
      }
      case "customer-invoice": {
        const selected = state.invoices[state.index];
        if (!selected) { state.cursor = state.next; state.phase = state.more ? "customer-invoices" : "done"; }
        else if (!selected.subscription) state.index++;
        else { state.paymentCursor = null; state.phase = "legacy-payments"; }
        break;
      }
      case "legacy-payments": {
        const selected = state.invoices[state.index]!;
        const page = await read((options) => source.stripe.invoicePayments.list({
          invoice: selected.id, limit: 100, ...cursor(state.paymentCursor),
        }, options));
        const next = nextPage(page);
        if (page.data.some((item) => providerId(item.payment.charge) === state.chargeId)) {
          state.result = selected.subscription; state.phase = "done";
        } else if (page.has_more) state.paymentCursor = next;
        else { state.index++; state.phase = "customer-invoice"; }
        break;
      }
      case "done": return state.result;
    }
    await turn.save(slot, state);
  }
}
