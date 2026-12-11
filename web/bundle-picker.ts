import { h } from "vue";
import type { Framework } from "./api.ts";
import { planPrice } from "./checkout.ts";
import { icon, icons } from "./icons.ts";

export interface BundleProduct {
  id: string;
  name: string;
  framework: Framework;
  siteAllowance: number;
}

export interface BundleOffer {
  id: string;
  slug: string;
  name: string;
  description: string;
  revision: string;
  unitAmount: number;
  currency: string;
  count: number;
  mode: "choose" | "all";
  products: BundleProduct[];
  groups: { name: string; min: number; max: number; productIds: string[] }[];
}

export const bundlePrice = (
  offer: Pick<BundleOffer, "unitAmount" | "currency">,
) =>
  planPrice({
    unit_amount: offer.unitAmount,
    currency: offer.currency,
    billing_interval: "lifetime",
  });

export function bundleGroupCounts(offer: BundleOffer, selection: Set<string>) {
  return offer.groups.map((group) => ({
    ...group,
    selected: group.productIds.filter((id) => selection.has(id)).length,
  }));
}

// Search filters the list as the user types, inside a purchase or editing form.
export function preventSearchSubmit(event: KeyboardEvent) {
  if (event.key === "Enter") event.preventDefault();
}

export function renderBundlePicker(input: {
  offers: BundleOffer[];
  offer: BundleOffer;
  selection: string[];
  ownedProducts: Set<string>;
  search: string;
  checkoutEmail: string;
  signedIn: boolean;
  disabled: boolean;
  busy: boolean;
  onOffer: (id: string) => void;
  onProduct: (id: string, selected: boolean) => void;
  onEmail: (email: string) => void;
  onSearch: (value: string) => void;
  onCheckout: (event: Event) => void;
}) {
  const { offers, offer } = input;
  const selection = new Set(input.selection);
  const groups = bundleGroupCounts(offer, selection);
  const query = input.search.trim().toLowerCase();
  const products = offer.products.filter((product) =>
    product.name.toLowerCase().includes(query),
  );
  const ready =
    selection.size === offer.count &&
    groups.every(
      (group) => group.selected >= group.min && group.selected <= group.max,
    );
  const productLabel = (product: BundleProduct) => [
    h("strong", product.name),
    h(
      "span",
      { class: "muted small" },
      `${product.siteAllowance} installation${product.siteAllowance === 1 ? "" : "s"}`,
    ),
    input.ownedProducts.has(product.id) &&
      h("span", { class: "small muted" }, "Already in your account"),
  ];
  return h(
    "section",
    { id: "bundles", class: "catalog", "aria-labelledby": "bundles-title" },
    [
      h("div", { class: "page-heading" }, [
        h("h2", { id: "bundles-title" }, "Bundles"),
      ]),
      h("fieldset", { class: "product-plans" }, [
        h("legend", "Choose a bundle"),
        h(
          "div",
          { class: "plans-grid" },
          offers.map((item) =>
            h(
              "label",
              {
                key: item.id,
                class: ["plan-card", item.id === offer.id && "plan-selected"],
              },
              [
                h("input", {
                  type: "radio",
                  name: "bundle",
                  value: item.id,
                  checked: item.id === offer.id,
                  disabled: input.disabled,
                  onChange: () => input.onOffer(item.id),
                }),
                h("span", { class: "plan-name" }, item.name),
                h("span", { class: "plan-price" }, bundlePrice(item)),
                h(
                  "span",
                  { class: "muted small" },
                  item.mode === "all"
                    ? `${item.count} included`
                    : `Pick ${item.count}`,
                ),
              ],
            ),
          ),
        ),
      ]),
      h(
        "form",
        { class: "panel bundle-checkout-form", onSubmit: input.onCheckout },
        [
          h("h3", { id: "bundle-offer-heading" }, offer.name),
          offer.description && h("p", offer.description),
          offer.mode === "all"
            ? h(
                "ul",
                { class: "bundle-products", "aria-label": "Included products" },
                offer.products.map((product) =>
                  h("li", { key: product.id }, productLabel(product)),
                ),
              )
            : h(
                "fieldset",
                {
                  class: "bundle-choice",
                  "aria-describedby": "bundle-selection-status",
                },
                [
                  h("legend", `Choose ${offer.count} distinct products`),
                  h(
                    "p",
                    { id: "bundle-selection-status", role: "status" },
                    `${selection.size} of ${offer.count} selected`,
                  ),
                  groups.length > 0 &&
                    h(
                      "ul",
                      { class: "bundle-rules" },
                      groups.map((group, index) =>
                        h(
                          "li",
                          { key: index },
                          `${group.name} · ${group.min === group.max ? `Pick ${group.min}` : `Pick ${group.min}–${group.max}`} · ${group.selected} selected`,
                        ),
                      ),
                    ),
                  offer.products.length > 8 &&
                    h("input", {
                      type: "search",
                      "aria-label": "Search eligible products",
                      placeholder: "Search by name",
                      value: input.search,
                      onKeydown: preventSearchSubmit,
                      onInput: (event: Event) =>
                        input.onSearch(
                          (event.target as HTMLInputElement).value,
                        ),
                    }),
                  products.length === 0 &&
                    h("p", { class: "muted small" }, "No matches."),
                  h(
                    "div",
                    { class: "bundle-products" },
                    products.map((product) => {
                      const checked = selection.has(product.id);
                      const group = groups.find((item) =>
                        item.productIds.includes(product.id),
                      );
                      return h("label", { key: product.id }, [
                        h("input", {
                          type: "checkbox",
                          name: "bundle-product",
                          value: product.id,
                          checked,
                          disabled:
                            input.disabled ||
                            (!checked &&
                              (selection.size >= offer.count ||
                                (!!group && group.selected >= group.max))),
                          onChange: (event: Event) =>
                            input.onProduct(
                              product.id,
                              (event.target as HTMLInputElement).checked,
                            ),
                        }),
                        h("span", productLabel(product)),
                        group &&
                          h("span", { class: "muted small" }, group.name),
                      ]);
                    }),
                  ),
                ],
              ),
          h("div", { class: "checkout-bar" }, [
            h("div", { class: "checkout-email" }, [
              h("label", { for: "bundle-checkout-email" }, "Purchase email"),
              h("input", {
                id: "bundle-checkout-email",
                type: "email",
                value: input.checkoutEmail,
                autocomplete: "email",
                required: true,
                disabled: input.disabled,
                readOnly: input.signedIn,
                placeholder: "you@example.com",
                onInput: (event: Event) =>
                  input.onEmail((event.target as HTMLInputElement).value),
              }),
            ]),
            h(
              "button",
              { type: "submit", disabled: input.disabled || !ready },
              [
                icon(icons.arrow),
                input.busy
                  ? "Preparing secure payment…"
                  : "Continue to bundle payment",
              ],
            ),
          ]),
        ],
      ),
    ],
  );
}
