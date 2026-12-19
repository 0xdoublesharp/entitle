import { h, ref } from "vue";
import {
  markets,
  regionalBands,
  regionalPrice,
  stripeExponent,
  type RegionalPolicy,
} from "../packages/shared/regional-pricing.ts";
import { formatMinorAmount, planPrice, type PlanPricing } from "./checkout.ts";

interface Product {
  id: string;
  name: string;
  plans: (PlanPricing & { name: string; archived_at?: number | null })[];
}
export interface ReviewPayment {
  regional_country: string;
  invoice_id: string;
}
export interface RegionReport {
  regional_country: string;
  currency: string;
  payments: number | string;
  paid: number | string;
  refunded: number | string;
  reviews: number | string;
}
const names = new Intl.DisplayNames(["en"], { type: "region" });
const regionName = (country: string) => names.of(country) ?? country;
const sortedCountries = markets.toSorted((a, b) =>
  regionName(a).localeCompare(regionName(b)),
);
const entry = (event: Event) => (event.target as HTMLInputElement).value;
function numberField(
  label: string,
  value: number | undefined,
  update: (value?: number) => void,
  options: Record<string, unknown> = {},
) {
  return h("label", { class: "form-field" }, [
    label,
    h("input", {
      type: "number",
      min: 0,
      max: 90,
      value: value ?? "",
      ...options,
      onInput: (event: Event) =>
        update(entry(event) === "" ? undefined : Number(entry(event))),
    }),
  ]);
}
function dropdown(
  label: string,
  value: string,
  choices: string[],
  update: (value: string) => void,
  display = (v: string) => v.toUpperCase(),
) {
  return h("label", { class: "form-field" }, [
    label,
    h(
      "select",
      {
        value,
        onChange: (event: Event) => update(entry(event)),
      },
      choices.map((code) => h("option", { value: code }, display(code))),
    ),
  ]);
}

export function regionalEditor() {
  const policy = ref<RegionalPolicy>();
  const country = ref("IN");
  const routed = ref(false);
  const reports = ref<RegionReport[]>([]);
  const reviews = ref<ReviewPayment[]>([]);
  const currencies = Intl.supportedValuesOf("currency").map((value) =>
    value.toLowerCase(),
  );
  return {
    policy,
    routed,
    reports,
    reviews,
    render(products: Product[]) {
      const draft = policy.value!;
      const selected = country.value;
      const rule = draft.countries[selected];
      const plans = products.flatMap((product) =>
        product.plans
          .filter(
            (plan) => plan.currency && plan.unit_amount && !plan.archived_at,
          )
          .map((plan) => ({
            ...plan,
            product_id: product.id,
            product: product.name,
          })),
      );
      const bases = [
        ...new Set([
          ...plans.map((plan) => plan.currency!),
          ...Object.keys(draft.minimums),
        ]),
      ];
      const countries = sortedCountries;
      const suggested = regionalBands.get(selected) ?? 0;
      return h("div", { class: "regional-settings" }, [
        h("label", { class: "feature-checkbox" }, [
          h("input", {
            id: "regional-enabled",
            type: "checkbox",
            checked: draft.enabled,
            onChange: () => {
              draft.enabled = !draft.enabled;
            },
          }),
          "Offer regional prices on individual plans",
        ]),
        numberField(
          "Maximum discount (%)",
          draft.maxDiscount,
          (v) => {
            draft.maxDiscount = v ?? 0;
          },
          { required: true },
        ),
        !routed.value &&
          h(
            "p",
            { role: "status" },
            "Location routing is off. Buyers see standard prices until your operator connects a trusted country header.",
          ),
        h(
          "p",
          "World Bank household prices (2025) set the suggested discounts. Existing subscriptions keep their price. Promotion codes apply only to standard prices.",
        ),
        dropdown(
          "Preview country",
          selected,
          countries,
          (v) => {
            country.value = v;
          },
          regionName,
        ),
        numberField(
          "Country discount (%)",
          rule?.discount,
          (value) => {
            const update = (draft.countries[selected] ??= {});
            if (value === undefined) {
              delete update.discount;
              if (!update.currency) delete draft.countries[selected];
            } else update.discount = value;
          },
          { placeholder: "Automatic (" + suggested + "%)" },
        ),
        bases.length > 0 &&
          h("label", { class: "feature-checkbox" }, [
            h("input", {
              type: "checkbox",
              checked: !!rule?.currency,
              onChange: () => {
                if (!rule?.currency) {
                  const base = bases[0]!;
                  const currency =
                    selected === "IN" && base !== "inr"
                      ? "inr"
                      : base === "usd"
                        ? "eur"
                        : "usd";
                  draft.countries[selected] = { ...rule, base, currency };
                } else if (rule.discount === undefined)
                  delete draft.countries[selected];
                else draft.countries[selected] = { discount: rule.discount };
              },
            }),
            "Set a fixed local currency for " + regionName(selected),
          ]),
        rule?.currency &&
          h("div", { class: "regional-settings" }, [
            dropdown("Plan currency", rule.base!, bases, (base) => {
              rule.base = base;
              if (rule.currency === base)
                rule.currency = base === "usd" ? "eur" : "usd";
              delete rule.rate;
            }),
            dropdown(
              "Charge currency",
              rule.currency,
              currencies.filter((code) => code !== rule.base),
              (code) => {
                rule.currency = code;
                delete rule.rate;
              },
            ),
            numberField(
              rule.currency.toUpperCase() + " per " + rule.base!.toUpperCase(),
              rule.rate,
              (v) => {
                rule.rate = v;
              },
              { min: 0.000001, max: 1000000, step: 0.000001, required: true },
            ),
            h(
              "p",
              "Choose a currency your Stripe account supports. Review the fixed rate regularly. Plans in other currencies keep their own currency.",
            ),
          ]),
        h("div", { class: "regional-preview", "aria-live": "polite" }, [
          h("strong", regionName(selected) + " price preview"),
          ...plans.map((plan) => {
            const local = regionalPrice(
              { ...draft, enabled: true },
              plan,
              selected,
            );
            return h("p", [
              plan.product + " · " + plan.name,
              h(
                "strong",
                local
                  ? planPrice({ ...plan, ...local })
                  : planPrice(plan) + " (standard)",
              ),
            ]);
          }),
          !plans.length && h("p", "Add a paid plan to preview prices."),
        ]),
        ...Object.keys(draft.countries).map((code) =>
          h(
            "button",
            {
              type: "button",
              class: "button-secondary button-small",
              onClick: () => {
                country.value = code;
              },
            },
            "Edit " + regionName(code) + " override",
          ),
        ),
        rule &&
          h(
            "button",
            {
              type: "button",
              class: "button-secondary",
              onClick: () => {
                delete draft.countries[selected];
              },
            },
            "Reset " + regionName(selected),
          ),
        h("details", [
          h("summary", "Minimum prices and product limits"),
          h("div", { class: "regional-settings" }, [
            ...[
              ...new Set([
                ...bases,
                ...Object.values(draft.countries).flatMap((v) =>
                  v.currency ? [v.currency] : [],
                ),
              ]),
            ].map((code) => {
              const scale = 10 ** stripeExponent(code);
              const floor = draft.minimums[code];
              return numberField(
                "Minimum (" + code.toUpperCase() + ")",
                floor === undefined ? undefined : floor / scale,
                (v) => {
                  if (v === undefined) delete draft.minimums[code];
                  else draft.minimums[code] = Math.round(v * scale);
                },
                { max: 99999999 / scale, step: 1 / scale },
              );
            }),
            ...products.map((product) =>
              numberField(
                product.name + " maximum discount (%)",
                draft.products[product.id],
                (v) => {
                  if (v === undefined) delete draft.products[product.id];
                  else draft.products[product.id] = v;
                },
                { placeholder: "Workspace default" },
              ),
            ),
          ]),
        ]),
        reports.value.length > 0 &&
          h("details", [
            h("summary", "Regional payments and reviews"),
            h(
              "p",
              "A payment is flagged when both billing and card countries differ from the offer. Review flagged payments in Stripe before taking action.",
            ),
            ...reports.value.map((r) =>
              h(
                "p",
                regionName(r.regional_country) +
                  " · " +
                  r.payments +
                  " payments · " +
                  formatMinorAmount(r.currency, r.paid) +
                  " paid · " +
                  formatMinorAmount(r.currency, r.refunded) +
                  " refunded · " +
                  r.reviews +
                  " flagged",
              ),
            ),
            reviews.value.length > 0 &&
              h("p", "Flagged Stripe references (up to 25)"),
            ...reviews.value.map((review) =>
              h("p", [
                regionName(review.regional_country) + " ",
                h("code", review.invoice_id),
              ]),
            ),
          ]),
      ]);
    },
  };
}
