import {
  computed,
  createApp,
  defineComponent,
  h,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  watch,
} from "vue";
import type { VNodeArrayChildren } from "vue";
import { ApiClient, ApiError, errorMessage, watchLoginTokens } from "./api.ts";
import type { Account, License, Plan, Product } from "./api.ts";
import "./style.css";
import { mountSellerApp } from "./site.ts";
import { mountDocumentation } from "./documentation.ts";
import {
  applicationRoute,
  applicationHref,
  applicationAsset,
} from "./navigation.ts";
import {
  frameworkInfo,
  frameworkOf,
  installationName,
  seatUnit,
} from "./frameworks.ts";
import { SellerFeaturePanel } from "./features.ts";
import { disclosureLabel, icon, icons } from "./icons.ts";
import { bundleGroupCounts, renderBundlePicker } from "./bundle-picker.ts";
import type { BundleOffer } from "./bundle-picker.ts";
import { site } from "../packages/shared/site.ts";
import {
  CheckoutController,
  emptyCheckoutState,
  planInterval,
  planPrice,
  stripeLoader,
} from "./checkout.ts";
import type {
  CheckoutLoader,
  CheckoutState,
  ElementsCheckout,
  PlanPricing,
} from "./checkout.ts";

type CatalogPlan = Plan & PlanPricing & {
  regional?: { country: string; revision: string; standardAmount: number; standardCurrency: string };
};
type CatalogProduct = Omit<Product, "plans"> & { plans: CatalogPlan[] };
type CheckoutPurchase = {
  path: string;
  body: Record<string, unknown>;
  email: string;
  terms: string;
  affiliateCodes?: string[];
  bundle?: { name: string; products: string[]; attemptKey: string };
};

function canRenewLicense(license: License) {
  return (
    !license.revoked &&
    !license.suspended &&
    license.billing_status !== "lifetime" &&
    (license.provenance === "complimentary" ||
      ["canceled", "incomplete_expired"].includes(
        license.billing_status,
      ))
  );
}

const tabularNumbers = { fontVariantNumeric: "tabular-nums" };
const date = (value: number | null) =>
  value
    ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
        new Date(value),
      )
    : "Not yet available";
const button = (
  label: string | VNodeArrayChildren,
  action: () => void,
  options: Record<string, unknown> = {},
  leading?: string,
) =>
  h(
    "button",
    { type: "button", onClick: action, ...options },
    leading ? [icon(leading), label] : label,
  );

const Confirmation = defineComponent({
  props: {
    title: { type: String, required: true },
    description: { type: String, required: true },
    confirmLabel: { type: String, required: true },
  },
  emits: ["confirm", "cancel"],
  setup(props, { emit }) {
    const dialog = ref<HTMLDialogElement>();
    onMounted(() => {
      dialog.value?.showModal();
    });
    return () =>
      h(
        "dialog",
        {
          ref: dialog,
          class: "confirm-dialog",
          "aria-labelledby": "confirm-title",
          "aria-describedby": "confirm-description",
          onCancel: (event: Event) => {
            event.preventDefault();
            emit("cancel");
          },
        },
        [
          h("p", { class: "eyebrow" }, [
            icon(icons.warning),
            " Please confirm",
          ]),
          h("h2", { id: "confirm-title" }, props.title),
          h("p", { id: "confirm-description" }, props.description),
          h("div", { class: "button-row" }, [
            button("Cancel", () => emit("cancel"), {
              class: "button-secondary",
              autofocus: true,
            }),
            button(props.confirmLabel, () => emit("confirm"), {
              class: "button-danger",
            }),
          ]),
        ],
      );
  },
});

export function mountCustomerApp(
  target: string | Element = "#app",
  transport?: typeof fetch,
  checkoutLoader: CheckoutLoader = stripeLoader,
) {
  const tenant = /^\/t\/([a-z0-9][a-z0-9-]*)(?:\/)?$/.exec(
    applicationRoute(),
  )?.[1];
  if (!tenant) {
    const invalid = createApp({
      render: () =>
        h("main", { id: "main", class: "page-main" }, [
          h("section", { class: "panel", role: "alert" }, [
            h("h1", "Invalid workspace address."),
            h(
              "p",
              "Check the link from the publisher and try again. Workspace addresses use lowercase letters, numbers, and hyphens.",
            ),
            h("a", { href: applicationHref("/") }, `Go to ${site.name}`),
          ]),
        ]),
    });
    invalid.mount(target);
    return invalid;
  }
  const api = new ApiClient(transport, `/api/v1/tenants/${tenant}`);
  const App = defineComponent({
    setup() {
      const account = ref<Account | null>(null);
      const privacyOpen = ref(false);
      const products = ref<CatalogProduct[]>([]);
      const offers = ref<BundleOffer[]>([]);
      const selectedBundle = ref("");
      const selectedBundleProducts = ref<string[]>([]);
      const bundleSearch = ref("");
      const currentBundle = computed(() =>
        offers.value.find((offer) => offer.id === selectedBundle.value),
      );
      const bundleAttempts = new Map<string, string>();
      const billingAvailable = ref(true);
      const allowPromotionCodes = ref(false);
      const loading = ref(true);
      const catalogLoading = ref(true);
      const sessionError = ref("");
      const catalogError = ref("");
      const availableBundle = computed(() =>
        billingAvailable.value && !catalogError.value
          ? currentBundle.value
          : undefined,
      );
      const error = ref("");
      const notice = ref("");
      const busy = ref("");
      const returnUrl = new URL(window.location.href);
      const checkoutReturn = returnUrl.searchParams.get("checkout");
      if (["return", "success", "canceled"].includes(checkoutReturn!)) {
        notice.value =
          checkoutReturn === "canceled"
            ? "Checkout was canceled. You can try again."
            : "Payment submitted. Confirmation is pending. After payment is confirmed, check your email for the license keys or sign in to view your licenses.";
        returnUrl.searchParams.delete("checkout");
        window.history.replaceState(
          null,
          "",
          returnUrl.pathname + returnUrl.search + returnUrl.hash,
        );
      }

      const purchaseInReview = ref<CheckoutPurchase | null>(null);
      const checkoutOpen = computed(() => purchaseInReview.value !== null);
      const checkoutState = ref<CheckoutState>({ ...emptyCheckoutState });
      const payment = new CheckoutController(checkoutLoader, (state) => {
        checkoutState.value = state;
        const bundle = purchaseInReview.value?.bundle;
        if (bundle && (state.expired || state.phase === "complete"))
          bundleAttempts.delete(bundle.attemptKey);
      });
      const interactionBusy = () =>
        !!busy.value || checkoutState.value.phase === "submitting";
      let checkoutRevision = 0;
      const closeCheckout = () => {
        checkoutRevision++;
        purchaseInReview.value = null;
        payment.dispose();
      };
      onUnmounted(closeCheckout);
      const loginToken = ref<string | null>(null);
      const stopLoginWatcher = watchLoginTokens(
        window.location,
        window.history,
        window,
        (token) => {
          loginToken.value = token;
        },
      );
      onUnmounted(stopLoginWatcher);
      const email = ref("");
      const checkoutEmail = ref("");
      const selectedPlan = ref("");
      const query = new URLSearchParams(window.location.search);
      const selectBundle = (id: string) => {
        selectedBundle.value = id;
        bundleSearch.value = "";
        selectedBundleProducts.value =
          currentBundle.value?.mode === "all"
            ? currentBundle.value.products.map(({ id }) => id)
            : [];
      };
      const selectBundleProduct = (id: string, checked: boolean) => {
        selectedBundleProducts.value = checked
          ? [...selectedBundleProducts.value, id]
          : selectedBundleProducts.value.filter((item) => item !== id);
      };
      const prefilledPromotionCode = query.get("promo")?.trim() ?? "";
      const affiliateCandidates = [
        ...new Set(
          [query.get("affiliate"), query.get("ref")]
            .map((value) => value?.trim() ?? "")
            .filter((value) => /^[A-Za-z0-9_-]{2,64}$/.test(value)),
        ),
      ];
      const promotionCode = ref(prefilledPromotionCode);
      const renewLicenseId = ref("");
      let requestedRenewal = query.get("renew");
      const renewalProduct = (license: License) =>
        billingAvailable.value && canRenewLicense(license)
          ? products.value.find(
              (product) =>
                product.id === license.product_id && product.plans.length > 0,
            )
          : undefined;
      const renewingLicense = computed(() =>
        account.value?.licenses.find(
          (license) =>
            license.id === renewLicenseId.value && renewalProduct(license),
        ),
      );
      const buyerEmail = computed(
        () => account.value?.customer.email ?? checkoutEmail.value,
      );
      const planEmail = computed(() =>
        renewingLicense.value ? buyerEmail.value : checkoutEmail.value,
      );
      const checkoutProducts = computed(() =>
        products.value.filter(
          (product) =>
            product.plans.length > 0 &&
            (!renewingLicense.value ||
              product.id === renewingLicense.value.product_id),
        ),
      );
      const standardPrice = ref(false);
      const market = computed(() => checkoutProducts.value.flatMap((p) => p.plans)
        .find((p) => p.id === selectedPlan.value)?.regional);
      const useRegional = computed(() => !!market.value && !standardPrice.value);
      const selectRenewal = (license: License) => {
        const product = renewalProduct(license);
        if (!product) return;
        if (!product.plans.some((plan) => plan.id === selectedPlan.value))
          selectedPlan.value = product.plans[0]!.id;
        renewLicenseId.value = license.id;
        requestedRenewal = null;
      };
      watch([account, products, billingAvailable], () => {
        if (renewLicenseId.value && !renewingLicense.value)
          renewLicenseId.value = "";
        if (!requestedRenewal || checkoutOpen.value) return;
        const license = account.value?.licenses.find(
          (item) => item.id === requestedRenewal,
        );
        if (license) selectRenewal(license);
      });
      const loginSentTo = ref("");
      const pairingEntry = window.location.hash === "#pair";
      const pairCode = ref("");
      interface Pairing {
        userCode: string;
        productId: string;
        productName: string;
        installationId: string;
        installationLabel: string | null;
        siteUrl: string | null;
      }
      const pairing = ref<Pairing | null>(null);
      const clearPairing = () => {
        pairing.value = null;
        pairCode.value = "";
      };
      const newKey = ref<{ licenseId: string; value: string } | null>(null);
      const keyInput = ref<HTMLInputElement>();
      const confirmation = ref<{
        title: string;
        description: string;
        label: string;
        run: () => Promise<void>;
      } | null>(null);

      const clearBuyer = () => {
        clearPairing();
        account.value = null;
        api.csrfToken = "";
        privacyOpen.value = false;
        confirmation.value = null;
        newKey.value = null;
        email.value = "";
        loginSentTo.value = "";
        checkoutEmail.value = "";
        renewLicenseId.value = "";
        bundleAttempts.clear();
        closeCheckout();
      };
      const fetchAccount = async () => {
        sessionError.value = "";
        const previous = account.value;
        try {
          const value = await api.get<Account>("/me");
          if (account.value !== previous) return;
          const address = value.customer.email;
          if (
            typeof address !== "string" ||
            !Array.isArray(value.licenses) ||
            typeof value.csrfToken !== "string"
          ) {
            throw new Error("Invalid account response.");
          }
          if (previous && previous.customer.id !== value.customer.id)
            clearBuyer();
          if (
            !account.value ||
            checkoutEmail.value === account.value.customer.email
          )
            checkoutEmail.value = address;
          api.csrfToken = value.csrfToken;
          account.value = value;
        } catch (failure) {
          if (failure instanceof ApiError && failure.status === 401) {
            if (account.value) clearBuyer();
          } else if (account.value) {
            error.value = errorMessage(failure);
          } else {
            sessionError.value = errorMessage(failure);
          }
        } finally {
          loading.value = false;
        }
      };
      const fetchCatalog = async () => {
        catalogLoading.value = true;
        catalogError.value = "";
        try {
          const catalog = await api.get<{
            products: CatalogProduct[];
            offers?: BundleOffer[];
            billingAvailable?: boolean;
            allowPromotionCodes?: boolean;
          }>("/catalog");
          billingAvailable.value = catalog.billingAvailable !== false;
          allowPromotionCodes.value = catalog.allowPromotionCodes === true;
          products.value = catalog.products;
          const olderOffer = currentBundle.value;
          offers.value = catalog.offers ?? [];
          if (!currentBundle.value) {
            const linked = offers.value.find(
              (offer) => offer.slug === query.get("bundle"),
            );
            selectBundle(linked?.id ?? offers.value[0]?.id ?? "");
          } else if (currentBundle.value.revision !== olderOffer?.revision) {
            selectBundle(currentBundle.value.id);
          }
          const plans = checkoutProducts.value.flatMap(
            (product) => product.plans,
          );
          if (!plans.some((plan) => plan.id === selectedPlan.value))
            selectedPlan.value =
              plans.find((plan) => plan.id === query.get("plan"))?.id ??
              plans[0]?.id ??
              "";
        } catch (failure) {
          catalogError.value = errorMessage(failure);
        } finally {
          catalogLoading.value = false;
        }
      };
      const run = async (
        name: string,
        action: () => Promise<void>,
        expireSessionOnUnauthorized = true,
      ) => {
        if (interactionBusy()) return;
        busy.value = name;
        error.value = "";
        notice.value = "";
        try {
          await action();
        } catch (failure) {
          error.value = errorMessage(failure);
          if (
            expireSessionOnUnauthorized &&
            failure instanceof ApiError &&
            failure.status === 401 &&
            account.value
          )
            clearBuyer();
        } finally {
          busy.value = "";
        }
      };
      const renderPairing = (licenses: License[]) => {
        const request = pairing.value;
        const code = pairCode.value.toUpperCase().replace(/[\s-]/g, "");
        const ready = /^[A-HJ-NP-Z2-9]{8}$/.test(code) && !interactionBusy();
        const review = (event: Event) => {
          event.preventDefault();
          if (!ready) return;
          void run("review-connection", async () => {
            const formatted = code.slice(0, 4) + "-" + code.slice(4);
            pairing.value = await api.get<Pairing>("/account/pairings/" + formatted);
          });
        };
        const decide = (licenseId?: string) =>
          void run("decide-connection", async () => {
            const path = "/account/pairings/" + encodeURIComponent(request!.userCode);
            if (licenseId) await api.post(path + "/approve", { licenseId });
            else await api.post(path + "/deny", {});
            clearPairing();
            notice.value = licenseId
              ? "Connection approved. Return to your app or site to finish connecting."
              : "Connection denied.";
          });
        const eligible = request
          ? licenses.filter((license) => license.product_id === request.productId && license.entitled)
          : [];
        const disabled = interactionBusy();
        return h("details", { id: "pair", class: "account-pairing", open: pairingEntry }, [
          h("summary", disclosureLabel("Connect a device or site", icons.key)),
          request
            ? h("div", [
                h("h3", request.productName),
                h("p", `${request.userCode} · ${request.installationLabel || request.installationId}`),
                request.siteUrl && h("p", request.siteUrl),
                h("p", "Only approve a connection you started on this device or site."),
                !eligible.length && h("p", "No active license for this product on this account."),
                h("div", { class: "button-row" }, [
                  ...eligible.map((license) =>
                    button(`Approve ${license.plan_name} (${license.id})`, () => decide(license.id), { disabled }),
                  ),
                  button("Deny connection", () => decide(), { disabled }),
                  button("Enter another code", clearPairing, { disabled, class: "button-secondary" }),
                ]),
              ])
            : h("form", { onSubmit: review }, [
                h("label", { for: "pair-code" }, "Enter the code shown in your app or site"),
                h("input", {
                  id: "pair-code", value: pairCode.value, placeholder: "ABCD-2345",
                  autocomplete: "off", maxlength: 16, disabled,
                  onInput: (event: Event) => {
                    pairCode.value = (event.target as HTMLInputElement).value;
                  },
                }),
                h("button", { type: "submit", disabled: !ready }, "Review connection"),
              ]),
        ]);
      };
      const requestLogin = (event: Event) => {
        event.preventDefault();
        void run("login-request", async () => {
          const address = email.value.trim();
          await api.post("/auth/request", { email: address }, false);
          loginSentTo.value = address;
        });
      };
      const consumeLogin = () =>
        void run(
          "login-confirm",
          async () => {
            await api.post("/auth/consume", { token: loginToken.value }, false);
            loginToken.value = null;
            clearBuyer();
            await fetchAccount();
            if (account.value) notice.value = "You are signed in.";
          },
          false,
        );
      const logout = () =>
        void run("logout", async () => {
          await api.post("/auth/logout", {});
          clearBuyer();
          notice.value = "You are signed out.";
        });
      const beginCheckout = (purchase: CheckoutPurchase) =>
        void run("checkout", async () => {
          const revision = ++checkoutRevision;
          payment.dispose();
          purchaseInReview.value = purchase;
          checkoutState.value = { ...emptyCheckoutState, phase: "loading" };
          let result: ElementsCheckout | { url: string };
          try {
            const body = { ...purchase.body };
            const candidates = purchase.affiliateCodes?.length
              ? [...purchase.affiliateCodes]
              : [];
            const send = () =>
              api.post<ElementsCheckout | { url: string }>(
                purchase.path,
                body,
                false,
              );
            while (true) {
              if (candidates.length > 0) body.affiliateCode = candidates[0];
              else delete body.affiliateCode;
              let attemptKey = purchase.bundle?.attemptKey;
              if (purchase.bundle) {
                attemptKey = JSON.stringify([
                  purchase.bundle.attemptKey,
                  body.affiliateCode ?? null,
                ]);
                const requestId =
                  bundleAttempts.get(attemptKey) ?? crypto.randomUUID();
                bundleAttempts.set(attemptKey, requestId);
                body.requestId = requestId;
              }
              try {
                result = await send();
                if (purchase.bundle && attemptKey) {
                  purchaseInReview.value = {
                    ...purchase,
                    bundle: { ...purchase.bundle, attemptKey },
                  };
                }
                break;
              } catch (failure) {
                const canFallback =
                  Boolean(body.affiliateCode) &&
                  failure instanceof ApiError &&
                  (failure.code === "affiliate_code_not_found" ||
                    failure.code === "affiliate_code_product_mismatch" ||
                    (!body.promotionCode &&
                      (failure.code === "invalid_promotion_code" ||
                        failure.code === "zero_amount_promotion")));
                if (!canFallback || revision !== checkoutRevision) throw failure;
                if (attemptKey) bundleAttempts.delete(attemptKey);
                candidates.shift();
              }
            }
          } catch (failure) {
            if (revision !== checkoutRevision) return;
            const activeBundle = purchaseInReview.value?.bundle ?? purchase.bundle;
            closeCheckout();
            if (failure instanceof ApiError) {
              if (
                failure.code === "bundle_offer_changed" ||
                failure.code === "plan_archived" ||
                failure.code === "regional_price_changed" ||
                failure.code === "not_found"
              ) {
                await fetchCatalog();
              } else if (
                activeBundle &&
                (failure.code === "bundle_checkout_expired" ||
                  failure.code === "bundle_checkout_complete")
              ) {
                const candidateKeys = purchase.affiliateCodes?.length
                  ? [...purchase.affiliateCodes, null]
                  : [null];
                for (const code of candidateKeys)
                  bundleAttempts.delete(
                    JSON.stringify([purchase.bundle!.attemptKey, code]),
                  );
                bundleAttempts.delete(activeBundle.attemptKey);
                if (failure.code === "bundle_checkout_complete" && account.value)
                  await fetchAccount();
              }
            }
            throw failure;
          }
          await nextTick();
          if (revision !== checkoutRevision) {
            if ("clientSecret" in result) result.clientSecret = "";
            return;
          }
          if ("url" in result) {
            closeCheckout();
            window.location.assign(result.url);
          } else {
            document.getElementById("payment-title")?.focus();
            void payment.start(
              result,
              document.getElementById("stripe-payment")!,
              purchase.email,
              document.getElementById("stripe-billing")!,
            );
          }
        });
      const checkout = (event: Event) => {
        event.preventDefault();
        if (loading.value || checkoutOpen.value) return;
        const plan = checkoutProducts.value
          .flatMap((product) => product.plans)
          .find((item) => item.id === selectedPlan.value);
        if (!plan) return;
        const promo = promotionCode.value.trim();
        const address = planEmail.value.trim();
        const renewal = planInterval(plan).renewal;
        beginCheckout({
          path: "/checkout",
          email: address,
          terms:
            plan.billing_interval === "lifetime"
              ? renewal
              : `${renewal} Manage or cancel your subscription from your account billing page.`,
          ...(affiliateCandidates.length
            ? { affiliateCodes: affiliateCandidates }
            : {}),
          body: {
            planId: plan.id,
            ...(useRegional.value ? { regionalQuote: plan.regional!.revision } : {}),
            email: address,
            uiMode: "elements",
            ...(promo && !useRegional.value ? { promotionCode: promo } : {}),
            ...(renewingLicense.value
              ? { renewLicenseId: renewLicenseId.value }
              : {}),
          },
        });
      };
      const checkoutBundle = (event: Event) => {
        event.preventDefault();
        const offer = availableBundle.value;
        if (!offer || loading.value || checkoutOpen.value || interactionBusy())
          return;
        const picked = new Set(selectedBundleProducts.value);
        const selected = offer.products.filter(({ id }) => picked.has(id));
        if (
          selected.length !== offer.count ||
          bundleGroupCounts(offer, picked).some(
            (group) => group.selected < group.min || group.selected > group.max,
          )
        )
          return;
        const address = buyerEmail.value.trim();
        const productIds = selected.map(({ id }) => id);
        const attemptKey = JSON.stringify([
          account.value?.customer.id,
          address.toLowerCase(),
          offer.id,
          offer.revision,
          productIds,
        ]);
        beginCheckout({
          path: `/bundle-offers/${encodeURIComponent(offer.id)}/checkout`,
          email: address,
          terms: "One payment for lifetime access to the selected products.",
          ...(affiliateCandidates.length
            ? { affiliateCodes: affiliateCandidates }
            : {}),
          bundle: {
            name: offer.name,
            products: selected.map(({ name }) => name),
            attemptKey,
          },
          body: {
            revision: offer.revision,
            productIds,
            email: address,
            uiMode: "elements",
          },
        });
      };
      const portal = () =>
        void run("portal", async () => {
          const result = await api.post<{ url: string }>("/portal", {});
          window.location.assign(result.url);
        });
      const rotateKey = (license: License) => {
        confirmation.value = {
          title: "Replace this license key?",
          description: `The current key and all activation tokens for ${license.product_name} will be revoked. Reconnect your ${seatUnit(license)}s with the new key to receive updates. ${frameworkOf(license) === "wordpress" ? "Installed plugin features stay available." : "Installed software stays available."} A recovery email will also be sent.`,
          label: "Replace key",
          run: async () => {
            await run(`key-${license.id}`, async () => {
              const result = await api.post<{ key: string }>(
                `/licenses/${encodeURIComponent(license.id)}/key`,
                {},
              );
              newKey.value = { licenseId: license.id, value: result.key };
              await fetchAccount();
              await nextTick();
              keyInput.value?.focus();
            });
          },
        };
      };
      const deactivate = (id: string, site: string) => {
        confirmation.value = {
          title: "Deactivate this installation?",
          description: `${site} will stop receiving licensed updates and free its seat. Installed software stays available. You can activate the installation again using your license key.`,
          label: "Deactivate installation",
          run: async () => {
            await run(`deactivate-${id}`, async () => {
              await api.post(
                `/installations/${encodeURIComponent(id)}/deactivate`,
                {},
              );
              await fetchAccount();
              notice.value = "Installation deactivated.";
            });
          },
        };
      };
      const copyKey = () =>
        void run("copy-key", async () => {
          if (!newKey.value) return;
          if (!navigator.clipboard) {
            keyInput.value?.focus();
            keyInput.value?.select();
            notice.value = "Key selected. Copy it using your keyboard.";
            return;
          }
          await navigator.clipboard.writeText(newKey.value.value);
          notice.value = "License key copied.";
        });
      onMounted(() => {
        void fetchAccount();
        void fetchCatalog();
      });

      const renderCheckout = (purchase: CheckoutPurchase) => {
        const state = checkoutState.value;
        const finished =
          state.phase === "complete" || state.phase === "pending";
        return h(
          "section",
          {
            class: "payment-panel panel",
            "aria-labelledby": "payment-title",
            "aria-busy":
              state.phase === "loading" || state.phase === "submitting",
          },
          [
            h("p", { class: "eyebrow" }, [
              icon(icons.shield),
              " Secure checkout",
            ]),
            h(
              "h2",
              { id: "payment-title", tabindex: -1 },
              "Complete your purchase",
            ),
            purchase.bundle &&
              h("div", { class: "bundle-checkout-review" }, [
                h("h3", purchase.bundle.name),
                h(
                  "ul",
                  purchase.bundle.products.map((name, index) =>
                    h("li", { key: index }, name),
                  ),
                ),
              ]),
            state.amount &&
              h("div", { class: "order-summary" }, [
                h("span", "Total due today"),
                h(
                  "strong",
                  { style: tabularNumbers },
                  `${state.amount} ${state.currency.toUpperCase()}`,
                ),
                h("p", purchase.terms),
                h("p", { class: "account-email" }, `Purchase for ${purchase.email}`),
              ]),
            state.phase === "loading" &&
              h("p", { role: "status" }, "Loading secure payment form…"),
            state.error &&
              h("p", { class: "payment-error", role: "alert" }, [
                icon(icons.warning),
                " " + state.error,
              ]),
            finished
              ? h("div", { class: "payment-result", role: "status" }, [
                  h("h3", [
                    icon(
                      state.phase === "complete" ? icons.check : icons.receipt,
                    ),
                    state.phase === "complete"
                      ? " Payment completed"
                      : " Payment submitted. Confirmation is pending.",
                  ]),
                  h(
                    "p",
                    purchase.bundle
                      ? "Check your email for the product license keys after payment is confirmed."
                      : account.value
                      ? "Your license appears after payment is confirmed. Check your email for the key or refresh your licenses."
                      : "Check your email for the license key after payment is confirmed.",
                  ),
                  account.value &&
                    button(
                      busy.value === "refresh"
                        ? "Refreshing licenses…"
                        : "Refresh licenses",
                      () => void run("refresh", fetchAccount),
                      {
                        class: "button-secondary",
                        disabled: interactionBusy(),
                      },
                      icons.refresh,
                    ),
                ])
              : h(
                  "form",
                  {
                    class: "payment-form",
                    onSubmit: (event: Event) => {
                      event.preventDefault();
                      if (!interactionBusy()) void payment.confirm();
                    },
                  },
                  [
                    h("div", { id: "stripe-billing", "aria-label": "Billing address" }),
                    h("div", {
                      id: "stripe-payment",
                      class: "payment-element",
                      "aria-label": "Payment details",
                    }),
                    h("p", { class: "small muted" }, [
                      icon(icons.shield),
                      " Your payment details are sent directly to Stripe.",
                    ]),
                    h(
                      "button",
                      {
                        type: "submit",
                        disabled:
                          interactionBusy() ||
                          state.phase !== "ready" ||
                          !state.canConfirm,
                      },
                      [
                        icon(icons.card),
                        state.phase === "submitting"
                          ? "Submitting payment…"
                          : "Pay now",
                      ],
                    ),
                  ],
                ),
            h("div", { class: "button-row" }, [
              state.phase === "error" &&
                button(
                  "Retry secure checkout",
                  () => beginCheckout(purchase),
                  {},
                  icons.refresh,
                ),
              button(
                finished ? "Close checkout" : "Cancel checkout",
                closeCheckout,
                {
                  class: "button-secondary",
                  disabled: state.phase === "submitting",
                },
              ),
            ]),
          ],
        );
      };

      const stateLabel = (license: License) =>
        license.revoked
          ? "Revoked"
          : license.suspended
            ? "Suspended"
            : license.billing_status === "lifetime"
              ? "Lifetime"
              : license.paid_through === 0 && license.provenance === "paid"
                ? "Pending"
                : license.entitled
                  ? "Active"
                  : "Expired";
      const renderLicense = (license: License) => {
        const lifetime = license.billing_status === "lifetime";
        const active = license.installations.filter(
          (item) => item.active && !item.exempt,
        ).length;
        return h(
          "article",
          {
            class: "license-card",
            key: license.id,
            "aria-labelledby": `license-${license.id}`,
          },
          [
            h("div", { class: "card-heading" }, [
              h("div", [
                h(
                  "p",
                  { class: "eyebrow" },
                  license.provenance === "complimentary"
                    ? "Complimentary"
                    : license.plan_name,
                ),
                h("h3", { id: `license-${license.id}` }, [
                  icon(icons.box),
                  " " + license.product_name,
                ]),
              ]),
              h(
                "span",
                {
                  class: [
                    "status",
                    license.entitled ? "status-active" : "status-inactive",
                  ],
                },
                [
                  icon(license.entitled ? icons.check : icons.warning),
                  stateLabel(license),
                ],
              ),
            ]),
            h("dl", { class: "license-facts" }, [
              h("div", [
                h(
                  "dt",
                  lifetime
                    ? "Access"
                    : license.provenance === "complimentary"
                      ? "Expires"
                      : "Paid through",
                ),
                h(
                  "dd",
                  { style: tabularNumbers },
                  lifetime
                    ? "Lifetime"
                    : date(
                        license.provenance === "complimentary"
                          ? (license.expires_at ?? null)
                          : license.paid_through,
                      ),
                ),
              ]),
              h("div", [
                h(
                  "dt",
                  seatUnit(license) === "site" ? "Site seats" : "Device seats",
                ),
                h(
                  "dd",
                  { style: tabularNumbers },
                  `${active} of ${license.site_allowance} used`,
                ),
              ]),
              h("div", [
                h(
                  "dt",
                  license.provenance === "complimentary"
                    ? "License type"
                    : "Billing",
                ),
                h(
                  "dd",
                  { class: "capitalize" },
                  license.provenance === "complimentary"
                    ? "Complimentary · no subscription"
                    : license.billing_status === "canceling"
                      ? "Cancels at period end"
                      : license.billing_status.replaceAll("_", " "),
                ),
              ]),
            ]),
            renewalProduct(license) &&
              button(
                license.provenance === "complimentary"
                  ? "Upgrade to paid"
                  : "Renew license",
                () => {
                  selectRenewal(license);
                  void nextTick(() =>
                    document.getElementById("renewal-notice")?.focus(),
                  );
                },
                {
                  class: "button-secondary",
                  disabled: interactionBusy() || checkoutOpen.value,
                },
              ),
            !license.entitled &&
              h("p", { class: "access-note" }, [
                icon(icons.warning),
                frameworkOf(license) === "wordpress"
                  ? " Downloads and updates are unavailable for this license. Installed plugin features stay available."
                  : " Downloads and updates are unavailable for this license. Installed software stays available.",
              ]),
            newKey.value?.licenseId === license.id &&
              h(
                "section",
                {
                  class: "key-notice",
                  "aria-labelledby": `key-title-${license.id}`,
                },
                [
                  h("h4", { id: `key-title-${license.id}` }, [
                    icon(icons.key),
                    " Save your new license key",
                  ]),
                  h(
                    "p",
                    "This key is shown once. Save it somewhere secure before dismissing it. Use it to reconnect each installation.",
                  ),
                  h(
                    "label",
                    { class: "sr-only", for: "new-license-key" },
                    "New license key",
                  ),
                  h("input", {
                    ref: keyInput,
                    id: "new-license-key",
                    class: "key-input",
                    type: "text",
                    readonly: true,
                    value: newKey.value.value,
                    autocomplete: "off",
                    spellcheck: false,
                    onFocus: (event: FocusEvent) =>
                      (event.target as HTMLInputElement).select(),
                  }),
                  h("div", { class: "button-row" }, [
                    button(
                      busy.value === "copy-key" ? "Copying…" : "Copy key",
                      copyKey,
                      { disabled: interactionBusy() },
                      icons.key,
                    ),
                    button(
                      "I saved my key",
                      () => {
                        newKey.value = null;
                      },
                      {
                        class: "button-secondary",
                        disabled: interactionBusy(),
                      },
                      icons.check,
                    ),
                  ]),
                ],
              ),
            h(
              "section",
              { class: "license-section", "aria-label": "Downloads" },
              [
                h("div", { class: "section-heading" }, [
                  h("h4", [icon(icons.download), " Downloads"]),
                  h(
                    "span",
                    { class: "muted small" },
                    frameworkOf(license) === "wordpress"
                      ? "WordPress plugin ZIP"
                      : `${frameworkInfo[frameworkOf(license)].name} target assets`,
                  ),
                ]),
                license.releases.length === 0
                  ? h(
                      "p",
                      { class: "empty-message" },
                      "No releases are available yet.",
                    )
                  : h(
                      "ul",
                      { class: "release-list" },
                      license.releases.map((release) =>
                        h("li", { key: release.id }, [
                          h("div", { class: "release-row" }, [
                            h("div", [
                              h("strong", { class: "record-metadata" }, [
                                "Version ",
                                h(
                                  "code",
                                  { class: "metadata-chip" },
                                  release.version,
                                ),
                                release.channel && h("span", { class: "metadata-chip" }, `Channel: ${release.channel}`),
                              ]),
                              h(
                                "p",
                                { class: "muted small requirements" },
                                [
                                  release.min_wp &&
                                    `WordPress ${release.min_wp}+`,
                                  release.min_php && `PHP ${release.min_php}+`,
                                  release.min_free &&
                                    `Free plugin ${release.min_free}+`,
                                ]
                                  .filter(Boolean)
                                  .join(" · "),
                              ),
                            ]),
                            frameworkOf(license) === "wordpress" &&
                              (license.entitled
                                ? h(
                                    "a",
                                    {
                                      class:
                                        "button button-secondary button-small",
                                      href: `${api.basePath}/licenses/${encodeURIComponent(license.id)}/releases/${encodeURIComponent(release.id)}/download`,
                                    },
                                    [icon(icons.download), "Download"],
                                  )
                                : h(
                                    "span",
                                    { class: "muted small" },
                                    "Access unavailable",
                                  )),
                          ]),
                          frameworkOf(license) !== "wordpress" &&
                            (release.assets?.length
                              ? h(
                                  "ul",
                                  { class: "asset-list" },
                                  release.assets.map((asset) =>
                                    h("li", { key: asset.id }, [
                                      h("div", { class: "record-metadata" }, [
                                        h(
                                          "code",
                                          { class: "metadata-chip" },
                                          asset.target,
                                        ),
                                        ` · ${asset.filename} · ${asset.size} bytes`,
                                      ]),
                                      asset.min_system_version &&
                                        h(
                                          "p",
                                          `Minimum system version ${asset.min_system_version}`,
                                        ),
                                      h("p", { class: "record-metadata" }, [
                                        "SHA-256 ",
                                        h(
                                          "code",
                                          { class: "checksum metadata-chip" },
                                          asset.checksum,
                                        ),
                                      ]),
                                      license.entitled
                                        ? h(
                                            "a",
                                            {
                                              class:
                                                "button button-secondary button-small",
                                              href: `${api.basePath}/licenses/${encodeURIComponent(license.id)}/assets/${encodeURIComponent(asset.id)}/download`,
                                            },
                                            [
                                              icon(icons.download),
                                              "Download " + asset.target,
                                            ],
                                          )
                                        : h("span", "Access unavailable"),
                                    ]),
                                  ),
                                )
                              : h("p", "No target assets are available.")),
                          h("details", { class: "release-details" }, [
                            h(
                              "summary",
                              disclosureLabel(
                                `Release notes and checksum for ${release.version}`,
                              ),
                            ),
                            h(
                              "p",
                              { class: "changelog" },
                              release.changelog || "No release notes provided.",
                            ),
                            h("p", { class: "small muted" }, "SHA-256"),
                            h("div", { class: "record-metadata" }, [
                              h(
                                "code",
                                { class: "checksum metadata-chip" },
                                release.checksum,
                              ),
                            ]),
                          ]),
                        ]),
                      ),
                    ),
              ],
            ),
            h(
              "section",
              { class: "license-section", "aria-label": "Installations" },
              [
                h("div", { class: "section-heading" }, [
                  h("h4", [icon(icons.layers), " Installations"]),
                  h(
                    "span",
                    { class: "muted small", style: tabularNumbers },
                    `${license.installations.filter((item) => item.active).length} active`,
                  ),
                ]),
                license.installations.length === 0
                  ? h(
                      "p",
                      { class: "empty-message" },
                      frameworkOf(license) === "wordpress"
                        ? "Activate the plugin on your WordPress site using your license key. Your installations will appear here."
                        : `Activate your ${seatUnit(license) === "site" ? "extension on your site" : "app on your device"} using your license key. Your installations will appear here.`,
                    )
                  : h(
                      "ul",
                      { class: "installation-list" },
                      license.installations.map((installation) =>
                        h("li", { key: installation.id }, [
                          h("div", { class: "site-info" }, [
                            h("div", { class: "record-metadata" }, [
                              h(
                                installation.label ? "span" : "code",
                                {
                                  class: installation.label
                                    ? "site-url"
                                    : "metadata-chip",
                                },
                                installationName(installation),
                              ),
                            ]),
                            h(
                              "span",
                              { class: "muted small" },
                              `${installation.active ? "Active" : "Inactive"}${installation.exempt ? " · Does not use a seat" : ""}`,
                            ),
                          ]),
                          installation.active &&
                            button(
                              busy.value === `deactivate-${installation.id}`
                                ? "Deactivating…"
                                : "Deactivate",
                              () =>
                                deactivate(
                                  installation.id,
                                  installationName(installation),
                                ),
                              {
                                class: "button-danger button-small",
                                disabled: interactionBusy(),
                                "aria-label": `Deactivate ${installationName(installation)}`,
                              },
                            ),
                        ]),
                      ),
                    ),
              ],
            ),
            h("div", { class: "license-footer" }, [
              h(
                "p",
                { class: "muted small" },
                "Lost your license key? Replace it to get a new one.",
              ),
              button(
                busy.value === `key-${license.id}`
                  ? "Replacing…"
                  : "Replace license key",
                () => rotateKey(license),
                {
                  class: "button-danger button-small",
                  disabled: interactionBusy(),
                },
                icons.key,
              ),
            ]),
          ],
        );
      };

      return () =>
        h("div", { class: "app" }, [
          h("a", { href: "#main", class: "skip-link" }, "Skip to content"),
          h("header", { class: "site-header" }, [
            h(
              "a",
              {
                href: applicationHref("/"),
                class: "brand",
                "aria-label": `${site.name} home`,
              },
              [
                h("img", {
                  class: "brand-mark",
                  src: applicationAsset("/favicon.svg"),
                  alt: "",
                  width: 36,
                  height: 36,
                  "aria-hidden": "true",
                }),
                h("span", site.name),
              ],
            ),
            h("nav", { "aria-label": "Main navigation" }, [
              availableBundle.value && h("a", { href: "#bundles" }, "Bundles"),
              h("a", { href: "#plans" }, "Plans"),
              account.value
                ? button(
                    busy.value === "logout" ? "Signing out…" : "Sign out",
                    logout,
                    { class: "button-text", disabled: interactionBusy() },
                    icons.logout,
                  )
                : h("a", { href: "#sign-in" }, "Sign in"),
            ]),
          ]),
          h("main", { id: "main", class: "page-main" }, [
            h(
              "div",
              {
                class: "global-messages",
                "aria-live": "polite",
                "aria-atomic": "true",
              },
              [notice.value && h("p", { class: "notice" }, notice.value)],
            ),
            error.value &&
              h("div", { class: "error-banner", role: "alert" }, [
                h("p", error.value),
                button(
                  "Dismiss",
                  () => {
                    error.value = "";
                  },
                  { class: "button-text" },
                ),
              ]),
            loginToken.value !== null &&
              h(
                "section",
                {
                  class: "login-confirm panel",
                  "aria-labelledby": "login-confirm-title",
                },
                [
                  h("div", { class: "panel-icon" }, [icon(icons.shield)]),
                  h("div", [
                    h(
                      "h1",
                      { id: "login-confirm-title" },
                      account.value
                        ? "Switch to the account from this link?"
                        : "Continue to your account",
                    ),
                    h(
                      "p",
                      `${account.value ? `You are signed in as ${account.value.customer.email}. Confirm to sign in with the emailed link instead, or cancel to stay signed in. ` : "Confirm below to use your emailed sign-in link. "}Links expire after 15 minutes and can only be used once.`,
                    ),
                    h("div", { class: "button-row" }, [
                      button(
                        busy.value === "login-confirm"
                          ? "Signing in…"
                          : "Confirm sign in",
                        consumeLogin,
                        {
                          disabled:
                            loading.value ||
                            interactionBusy() ||
                            !loginToken.value,
                        },
                        icons.key,
                      ),
                      button(
                        "Cancel",
                        () => {
                          loginToken.value = null;
                        },
                        {
                          class: "button-secondary",
                          disabled: interactionBusy(),
                        },
                      ),
                    ]),
                  ]),
                ],
              ),
            loading.value
              ? h(
                  "div",
                  { class: "loading-panel", role: "status" },
                  "Loading your account…",
                )
              : sessionError.value
                ? h("section", { class: "panel" }, [
                    h("h1", "Your account could not be loaded"),
                    h("p", { role: "alert" }, sessionError.value),
                    button(
                      "Try again",
                      () => {
                        loading.value = true;
                        void fetchAccount();
                      },
                      { disabled: interactionBusy() },
                    ),
                  ])
                : account.value
                  ? h(
                      "section",
                      {
                        class: "dashboard",
                        "aria-labelledby": "dashboard-title",
                      },
                      [
                        h("div", { class: "page-heading" }, [
                          h("div", [
                            h("p", { class: "eyebrow" }, "Customer account"),
                            h("h1", { id: "dashboard-title" }, "Your licenses"),
                            h(
                              "p",
                              { class: "muted account-email" },
                              account.value.customer.email,
                            ),
                          ]),
                          h("div", { class: "button-row account-actions" }, [
                            account.value.licenses.length > 0 &&
                              button(
                                busy.value === "refresh"
                                  ? "Refreshing licenses…"
                                  : "Refresh licenses",
                                () => void run("refresh", fetchAccount),
                                {
                                  class: "button-secondary",
                                  disabled: interactionBusy(),
                                },
                                icons.refresh,
                              ),
                            account.value.billingAvailable !== false &&
                              button(
                                [
                                  icon(icons.card),
                                  busy.value === "portal"
                                    ? "Opening billing…"
                                    : "Manage billing",
                                  // Retain the existing button text for portal integrations.
                                  busy.value !== "portal" &&
                                    h("span", { hidden: true }, " ↗"),
                                ],
                                portal,
                                {
                                  class: "button-secondary",
                                  disabled: interactionBusy(),
                                },
                              ),
                          ]),
                        ]),
                        renderPairing(account.value.licenses),
                        h(
                          "details",
                          {
                            class: "account-privacy",
                            onToggle: (event: Event) => {
                              privacyOpen.value = (
                                event.target as HTMLDetailsElement
                              ).open;
                            },
                          },
                          [
                            h(
                              "summary",
                              disclosureLabel(
                                "Notifications and privacy",
                                icons.shield,
                              ),
                            ),
                            privacyOpen.value &&
                              h(SellerFeaturePanel, {
                                key: account.value.customer.id,
                                page: "customer",
                                api,
                                platform: api,
                                hosted: false,
                                products: [],
                                confirm: (
                                  title: string,
                                  label: string,
                                  run: () => Promise<void>,
                                ) => {
                                  confirmation.value = {
                                    title,
                                    description:
                                      "The service operator will review your request. Manage subscription renewals separately in billing.",
                                    label,
                                    run,
                                  };
                                },
                                onExpired: clearBuyer,
                              }),
                          ],
                        ),
                        account.value.licenses.length
                          ? h(
                              "div",
                              { class: "license-grid" },
                              account.value.licenses.map(renderLicense),
                            )
                          : h("div", { class: "panel empty-account" }, [
                              h("h2", "No licenses in this account"),
                              h(
                                "p",
                                "If you just paid, wait for the license email, then refresh. If you expected a license, sign in with the address that received it.",
                              ),
                              button(
                                "Refresh licenses",
                                () => void run("refresh", fetchAccount),
                                {
                                  class: "button-secondary",
                                  disabled: interactionBusy(),
                                },
                                icons.refresh,
                              ),
                            ]),
                      ],
                    )
                  : h(
                      "section",
                      { class: "welcome", "aria-labelledby": "welcome-title" },
                      [
                        h("div", { class: "welcome-copy" }, [
                          h("h1", { id: "welcome-title" }, "Your software licenses"),
                          h(
                            "p",
                            { class: "intro" },
                            "Sign in to download releases, replace a license key, or manage your installations.",
                          ),
                          h(
                            "p",
                            { class: "small muted" },
                            "Purchases and accounts are specific to this seller.",
                          ),
                        ]),
                        h(
                          "section",
                          {
                            id: "sign-in",
                            class: "sign-in-card",
                            "aria-labelledby": "sign-in-title",
                          },
                          [
                            h("span", { class: "panel-icon" }, [
                              icon(icons.key),
                            ]),
                            h(
                              "h2",
                              { id: "sign-in-title" },
                              "Sign in to your account",
                            ),
                            h(
                              "p",
                              pairingEntry
                                ? "Sign in to connect your device or site. Then open Connect a device or site and enter the code shown in your app."
                                : "Enter the email address you used for your license.",
                            ),
                            h("form", { onSubmit: requestLogin }, [
                              h(
                                "label",
                                { for: "login-email" },
                                "Email address",
                              ),
                              h("input", {
                                id: "login-email",
                                type: "email",
                                required: true,
                                autocomplete: "email",
                                placeholder: "you@example.com",
                                value: email.value,
                                onInput: (event: Event) => {
                                  email.value = (
                                    event.target as HTMLInputElement
                                  ).value;
                                  loginSentTo.value = "";
                                },
                              }),
                              h(
                                "button",
                                { type: "submit", disabled: interactionBusy() },
                                [
                                  icon(icons.arrow),
                                  busy.value === "login-request"
                                    ? "Sending link…"
                                    : "Email me a sign-in link",
                                ],
                              ),
                            ]),
                            loginSentTo.value &&
                              h(
                                "div",
                                {
                                  class: "inline-notice seller-signin-sent",
                                  role: "status",
                                },
                                [
                                  icon(icons.mailCheck),
                                  h("div", [
                                    h("h3", "Check your email"),
                                    h("p", [h("strong", loginSentTo.value)]),
                                    h(
                                      "p",
                                      "If an account exists for this address, check your inbox or spam folder for a sign-in link. The link works once and expires after 15 minutes.",
                                    ),
                                  ]),
                                ],
                              ),
                          ],
                        ),
                      ],
                    ),
            availableBundle.value &&
              renderBundlePicker({
                offers: offers.value,
                offer: availableBundle.value,
                selection: selectedBundleProducts.value,
                ownedProducts: new Set(
                  account.value?.licenses
                    .filter((license) => license.entitled)
                    .map((license) => license.product_id),
                ),
                search: bundleSearch.value,
                checkoutEmail: buyerEmail.value,
                signedIn: !!account.value,
                disabled:
                  loading.value ||
                  catalogLoading.value ||
                  interactionBusy() ||
                  checkoutOpen.value,
                busy: busy.value === "checkout" && !!purchaseInReview.value?.bundle,
                onOffer: selectBundle,
                onProduct: selectBundleProduct,
                onEmail: (address) => {
                  checkoutEmail.value = address;
                },
                onSearch: (value) => {
                  bundleSearch.value = value;
                },
                onCheckout: checkoutBundle,
              }),
            h(
              "section",
              {
                id: "plans",
                class: "catalog",
                "aria-labelledby": "plans-title",
              },
              [
                h("div", { class: "page-heading" }, [
                  h("div", [
                    h(
                      "h2",
                      { id: "plans-title" },
                      "Available plans",
                    ),
                  ]),
                ]),
                catalogLoading.value
                  ? h("p", { role: "status" }, "Loading plans…")
                  : catalogError.value
                    ? h("div", { class: "panel" }, [
                        h("p", { role: "alert" }, catalogError.value),
                        button(
                          "Reload plans",
                          () => {
                            void fetchCatalog();
                          },
                          { class: "button-secondary" },
                        ),
                      ])
                    : !billingAvailable.value
                      ? h(
                          "p",
                          { class: "empty-message" },
                          "Paid checkout is unavailable. Contact the publisher about purchase options.",
                        )
                      : products.value.length === 0
                        ? h(
                            "p",
                            { class: "empty-message" },
                            "No plans are available yet. Please check back soon.",
                          )
                        : checkoutProducts.value.length === 0
                          ? h(
                              "p",
                              { class: "empty-message" },
                              "No paid plans are available yet.",
                            )
                          : h(
                              "form",
                              { onSubmit: checkout, class: "checkout-form" },
                              [
                                renewingLicense.value &&
                                  h(
                                    "div",
                                    { class: "access-note renewal-notice" },
                                    [
                                      h(
                                        "p",
                                        { id: "renewal-notice", tabindex: -1 },
                                        `Renewing existing license for ${renewingLicense.value.product_name} — your current license key and active installations stay intact.`,
                                      ),
                                      button(
                                        "Cancel renewal",
                                        () => {
                                          renewLicenseId.value = "";
                                        },
                                        {
                                          class:
                                            "button-secondary button-small",
                                          disabled: checkoutOpen.value,
                                        },
                                      ),
                                    ],
                                  ),
                                ...checkoutProducts.value.map((product) =>
                                  h(
                                    "fieldset",
                                    { key: product.id, class: "product-plans" },
                                    [
                                      h("legend", [
                                        icon(icons.box),
                                        " " + product.name,
                                      ]),
                                      h(
                                        "div",
                                        { class: "plans-grid" },
                                        product.plans.map((plan) => {
                                          const price = planPrice(standardPrice.value && plan.regional
                                            ? { ...plan, currency: plan.regional.standardCurrency, unit_amount: plan.regional.standardAmount }
                                            : plan);
                                          return h(
                                            "label",
                                            {
                                              class: [
                                                "plan-card",
                                                selectedPlan.value ===
                                                  plan.id && "plan-selected",
                                              ],
                                              key: plan.id,
                                            },
                                            [
                                              h("input", {
                                                type: "radio",
                                                name: "plan",
                                                value: plan.id,
                                                checked:
                                                  selectedPlan.value ===
                                                  plan.id,
                                                onChange: () => {
                                                  selectedPlan.value = plan.id;
                                                },
                                                required: true,
                                                disabled: checkoutOpen.value,
                                              }),
                                              h(
                                                "span",
                                                { class: "plan-name" },
                                                plan.name,
                                              ),
                                              h(
                                                "span",
                                                {
                                                  class: "plan-seats",
                                                  style: tabularNumbers,
                                                },
                                                [
                                                  String(plan.site_allowance),
                                                  h(
                                                    "span",
                                                    ` ${seatUnit(product)}${plan.site_allowance === 1 ? "" : "s"}`,
                                                  ),
                                                ],
                                              ),
                                              price &&
                                                h(
                                                  "span",
                                                  {
                                                    class: "plan-price",
                                                    style: tabularNumbers,
                                                  },
                                                  price,
                                                ),
                                              h(
                                                "span",
                                                { class: "muted small" },
                                                [
                                                  icon(icons.card),
                                                  " " +
                                                    planInterval(plan).label,
                                                ],
                                              ),
                                            ],
                                          );
                                        }),
                                      ),
                                    ],
                                  ),
                                ),
                                market.value && h("label", { class: "regional-choice" }, [
                                  h("input", {
                                    type: "checkbox", id: "regional-price", checked: useRegional.value,
                                    disabled: checkoutOpen.value,
                                    onChange: (event: Event) => {
                                      standardPrice.value = !(event.target as HTMLInputElement).checked;
                                    },
                                  }),
                                  "Use regional pricing for " + new Intl.DisplayNames(["en"], { type: "region" }).of(market.value.country) +
                                  ". Choose this if your billing address is here. Uncheck for the standard price" +
                                  (allowPromotionCodes.value ? " and promotion codes." : "."),
                                ]),
                                h("div", { class: "checkout-bar" }, [
                                  h("div", { class: "checkout-email" }, [
                                    h(
                                      "label",
                                      { for: "checkout-email" },
                                      "Purchase email",
                                    ),
                                    h("input", {
                                      id: "checkout-email",
                                      disabled: checkoutOpen.value,
                                      type: "email",
                                      autocomplete: "email",
                                      required: true,
                                      placeholder: "you@example.com",
                                      value: planEmail.value,
                                      readOnly: !!renewingLicense.value,
                                      onInput: (event: Event) => {
                                        checkoutEmail.value = (
                                          event.target as HTMLInputElement
                                        ).value;
                                      },
                                    }),
                                  ]),
                                  !useRegional.value && (allowPromotionCodes.value ||
                                    prefilledPromotionCode) &&
                                    h("div", { class: "checkout-email" }, [
                                      h(
                                        "label",
                                        { for: "promotion-code" },
                                        "Promotion code",
                                      ),
                                      h("input", {
                                        id: "promotion-code",
                                        type: "text",
                                        placeholder: "BF30",
                                        disabled: checkoutOpen.value,
                                        value: promotionCode.value,
                                        onInput: (event: Event) => {
                                          promotionCode.value = (
                                            event.target as HTMLInputElement
                                          ).value;
                                        },
                                      }),
                                    ]),
                                  h(
                                    "button",
                                    {
                                      type: "submit",
                                      disabled:
                                        loading.value ||
                                        interactionBusy() ||
                                        !selectedPlan.value ||
                                        checkoutOpen.value,
                                    },
                                    [
                                      icon(icons.arrow),
                                      busy.value === "checkout"
                                        ? "Preparing secure payment…"
                                        : "Continue to payment",
                                    ],
                                  ),
                                ]),
                                h(
                                  "p",
                                  { class: "small muted checkout-note" },
                                  "Your license becomes available after payment is confirmed. Expired licenses do not disable installed software.",
                                ),
                              ],
                            ),
              ],
            ),
            purchaseInReview.value && renderCheckout(purchaseInReview.value),
          ]),
          h("footer", { class: "site-footer" }, [
            h("span", site.name),
            h("span", "Software licenses by doublesharp"),
            h(
              "a",
              { href: applicationHref("/docs#licensing") },
              "Source & licenses",
            ),
          ]),
          confirmation.value &&
            h(Confirmation, {
              title: confirmation.value.title,
              description: confirmation.value.description,
              confirmLabel: confirmation.value.label,
              onCancel: () => {
                confirmation.value = null;
              },
              onConfirm: () => {
                const action = confirmation.value?.run;
                confirmation.value = null;
                void action?.();
              },
            }),
        ]);
    },
  });

  const app = createApp(App);
  app.mount(target);
  return app;
}

export function mountSiteApp(
  target: string | Element = "#app",
  transport?: typeof fetch,
) {
  const route = applicationRoute();
  if (route.startsWith("/t/")) return mountCustomerApp(target, transport);
  if (/^\/docs\/?$/.test(route)) return mountDocumentation(target, transport);
  return mountSellerApp(target, transport);
}
