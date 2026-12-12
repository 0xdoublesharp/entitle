import {
  computed,
  defineComponent,
  h,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
} from "vue";
import type { PropType } from "vue";
import { ApiClient, ApiError, errorMessage } from "./api.ts";
import type { Product } from "./api.ts";
import { bundlePrice, preventSearchSubmit } from "./bundle-picker.ts";
import { applicationHref } from "./navigation.ts";

interface BundleCollection {
  id: string;
  revision: number;
  name: string;
  productIds: string[];
}

interface Membership {
  productIds: string[];
  collectionIds: string[];
}

interface BundleGroup extends Membership {
  name: string;
  min: number;
  max: number;
}

interface OfferRules extends Membership {
  mode: "choose" | "all";
  pickCount?: number;
  excludedProductIds: string[];
  siteAllowance: number;
  productAllowances: { productId: string; siteAllowance: number }[];
  groups: BundleGroup[];
}

type OfferStatus = "draft" | "published" | "archived";
interface SellerOffer {
  id: string;
  revision: number;
  slug: string;
  name: string;
  description: string;
  status: OfferStatus;
  stripePriceId: string;
  unitAmount: number;
  currency: string;
  rules: OfferRules;
}

interface SellerPrice {
  id: string;
  interval: string;
  productName: string;
  nickname: string | null;
  unit_amount: number | null;
  currency: string;
}

type CollectionDraft = Omit<BundleCollection, "id" | "revision"> & {
  id?: string;
  revision?: number;
};
type OfferDraft = Omit<
  SellerOffer,
  "id" | "revision" | "unitAmount" | "currency"
> & { id?: string; revision?: number };
const newOffer = (): OfferDraft => ({
  slug: "",
  name: "",
  description: "",
  status: "draft",
  stripePriceId: "",
  rules: {
    mode: "choose",
    pickCount: 2,
    productIds: [],
    collectionIds: [],
    excludedProductIds: [],
    siteAllowance: 1,
    productAllowances: [],
    groups: [],
  },
});

const slugFor = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 100)
    .replace(/^-|-$/g, "");
const inputValue = (event: Event) => (event.target as HTMLInputElement).value;
const textField = (
  id: string,
  label: string,
  value: string,
  update: (value: string) => void,
  attributes: Record<string, unknown> = {},
) =>
  h("div", [
    h("label", { for: id }, label),
    h("input", {
      id,
      value,
      onInput: (event: Event) => update(inputValue(event)),
      ...attributes,
    }),
  ]);

const numberField = (
  id: string,
  label: string,
  value: number,
  update: (value: number) => void,
  min: number,
  max: number,
) =>
  textField(id, label, String(value), (value) => update(Number(value)), {
    type: "number",
    required: true,
    min,
    max,
    step: 1,
  });

const button = (title: string, onClick: () => void, disabled: boolean) =>
  h(
    "button",
    {
      type: "button",
      class: "button-secondary button-small",
      onClick,
      disabled,
    },
    title,
  );

const BundleChecklist = defineComponent({
  props: {
    name: { type: String, required: true },
    label: { type: String, required: true },
    options: {
      type: Array as PropType<{ id: string; name: string }[]>,
      required: true,
    },
    selected: { type: Array as PropType<string[]>, required: true },
    onSelect: {
      type: Function as PropType<(value: string[]) => void>,
      required: true,
    },
  },
  setup(props) {
    const search = ref("");
    const visible = computed(() => {
      const query = search.value.trim().toLowerCase();
      return props.options.filter((option) =>
        option.name.toLowerCase().includes(query),
      );
    });
    return () =>
      h("fieldset", { class: "bundle-seller-checklist" }, [
        h("legend", props.label),
        props.options.length > 8 &&
          h("input", {
            type: "search",
            "aria-label": `Search ${props.label.toLowerCase()}`,
            placeholder: "Search by name",
            value: search.value,
            onKeydown: preventSearchSubmit,
            onInput: (event: Event) => {
              search.value = inputValue(event);
            },
          }),
        visible.value.length === 0
          ? h(
              "p",
              { class: "muted small" },
              props.options.length ? "No matches." : "None available.",
            )
          : h(
              "div",
              { class: "bundle-seller-choices" },
              visible.value.map((option) =>
                h("label", { key: option.id }, [
                  h("input", {
                    type: "checkbox",
                    name: props.name,
                    value: option.id,
                    checked: props.selected.includes(option.id),
                    onChange: (event: Event) => {
                      props.onSelect(
                        (event.target as HTMLInputElement).checked
                          ? [...props.selected, option.id]
                          : props.selected.filter((id) => id !== option.id),
                      );
                    },
                  }),
                  h("span", option.name),
                ]),
              ),
            ),
      ]);
  },
});

export const SellerBundlePanel = defineComponent({
  props: {
    api: { type: Object as PropType<ApiClient>, required: true },
    tenantSlug: { type: String, required: true },
    products: { type: Array as PropType<Product[]>, required: true },
    prices: { type: Array as PropType<SellerPrice[]>, required: true },
    onPricesChanged: Function as PropType<(ids: string[]) => void>,
    onExpired: { type: Function as PropType<() => void>, required: true },
  },
  setup(props) {
    const offers = ref<SellerOffer[]>([]);
    const collections = ref<BundleCollection[]>([]);
    const offerEdit = ref<OfferDraft>();
    const collectionEdit = ref<CollectionDraft>();
    const slugEdited = ref(false);
    const loaded = ref(false);
    const working = ref(false);
    const listDisabled = computed(
      () => working.value || !!offerEdit.value || !!collectionEdit.value,
    );
    const failure = ref("");
    const notice = ref("");
    let active = true;
    onUnmounted(() => {
      active = false;
    });
    const load = async () => {
      const data = await props.api.get<{
        offers: SellerOffer[];
        collections: BundleCollection[];
      }>("/bundle-offers");
      if (!active) return;
      offers.value = data.offers;
      props.onPricesChanged?.(data.offers.map((offer) => offer.stripePriceId));
      collections.value = data.collections;
      offerEdit.value = undefined;
      collectionEdit.value = undefined;
      loaded.value = true;
    };
    const run = async (action: () => Promise<void>) => {
      if (working.value) return;
      working.value = true;
      failure.value = "";
      notice.value = "";
      try {
        await action();
      } catch (error) {
        if (!active) return;
        if (error instanceof ApiError && error.status === 401)
          props.onExpired();
        failure.value = errorMessage(error);
      } finally {
        working.value = false;
      }
    };
    onMounted(() => {
      void run(load);
    });

    const resolveProducts = (membership: Membership) =>
      new Set([
        ...membership.productIds,
        ...collections.value
          .filter((collection) =>
            membership.collectionIds.includes(collection.id),
          )
          .flatMap((collection) => collection.productIds),
      ]);
    const eligible = (rules: OfferRules) => {
      const included = resolveProducts(rules);
      return props.products.filter(
        (product) =>
          included.has(product.id) &&
          !rules.excludedProductIds.includes(product.id),
      );
    };
    const editOffer = (offer?: SellerOffer) => {
      collectionEdit.value = undefined;
      slugEdited.value = !!offer;
      offerEdit.value = offer
        ? (JSON.parse(JSON.stringify(offer)) as OfferDraft)
        : newOffer();
      void nextTick(() => {
        if (active) document.getElementById("bundle-name")?.focus();
      });
    };
    const editCollection = (collection?: BundleCollection) => {
      offerEdit.value = undefined;
      collectionEdit.value = collection
        ? { ...collection, productIds: [...collection.productIds] }
        : { name: "", productIds: [] };
      void nextTick(() => {
        if (active) document.getElementById("bundle-collection-name")?.focus();
      });
    };
    const shareLink = (offer: SellerOffer) =>
      applicationHref(
        `/t/${encodeURIComponent(props.tenantSlug)}?bundle=${encodeURIComponent(offer.slug)}`,
      );
    const saveOffer = (offer: OfferDraft, status: OfferStatus) =>
      run(async () => {
        const { rules, id, revision } = offer;
        const { pickCount, ...rest } = rules;
        const eligibleIds = new Set(
          eligible(rules).map((product) => product.id),
        );
        await props.api.post("/bundle-offers", {
          ...(id ? { id, expectedRevision: revision } : {}),
          slug: offer.slug,
          name: offer.name.trim(),
          description: offer.description.trim(),
          stripePriceId: offer.stripePriceId.trim(),
          status,
          rules: {
            ...rest,
            ...(rules.mode === "choose" ? { pickCount: pickCount ?? 2 } : {}),
            productAllowances: rules.productAllowances.filter((term) =>
              eligibleIds.has(term.productId),
            ),
          },
        });
        if (!active) return;
        offerEdit.value = undefined;
        notice.value =
          status === "published"
            ? "Offer published."
            : status === "archived"
              ? "Offer archived."
              : "Draft saved.";
        await load();
      });
    const saveCollection = (event: Event, collection: CollectionDraft) => {
      event.preventDefault();
      void run(async () => {
        await props.api.post("/bundle-collections", {
          ...(collection.id
            ? { id: collection.id, expectedRevision: collection.revision }
            : {}),
          name: collection.name.trim(),
          productIds: collection.productIds,
        });
        if (!active) return;
        collectionEdit.value = undefined;
        notice.value = "Collection saved.";
        await load();
      });
    };
    const checklist = (
      name: string,
      label: string,
      options: { id: string; name: string }[],
      selected: string[],
      onSelect: (value: string[]) => void,
    ) => h(BundleChecklist, { name, label, options, selected, onSelect });
    const membershipEditor = (
      prefix: string,
      membership: Membership,
      items: Product[],
    ) => [
      collections.value.length > 0 &&
        checklist(
          `${prefix}-collections`,
          "Collections",
          collections.value,
          membership.collectionIds,
          (ids) => {
            membership.collectionIds = ids;
          },
        ),
      checklist(
        `${prefix}-products`,
        "Products",
        items,
        membership.productIds,
        (ids) => {
          membership.productIds = ids;
        },
      ),
    ];
    const groupEditor = (rules: OfferRules, items: Product[]) =>
      h("details", { class: "bundle-seller-section" }, [
        h("summary", "Selection groups"),
        h(
          "p",
          { class: "muted small" },
          "Set a minimum or maximum for a group. Each eligible product can belong to one group.",
        ),
        ...rules.groups.map((group, index) => {
          const prefix = `bundle-group-${index}`;
          return h("fieldset", { class: "bundle-seller-section" }, [
            h("legend", group.name || "New group"),
            textField(
              `${prefix}-name`,
              "Group name",
              group.name,
              (value) => {
                group.name = value;
              },
              { required: true, maxlength: 150 },
            ),
            h("div", { class: "bundle-seller-grid" }, [
              numberField(
                `${prefix}-min`,
                "Minimum picks",
                group.min,
                (value) => {
                  group.min = value;
                },
                0,
                50,
              ),
              numberField(
                `${prefix}-max`,
                "Maximum picks",
                group.max,
                (value) => {
                  group.max = value;
                },
                0,
                50,
              ),
            ]),
            ...membershipEditor(prefix, group, items),
            button(
              "Remove group",
              () => {
                rules.groups.splice(index, 1);
              },
              working.value,
            ),
          ]);
        }),
        button(
          "Add group",
          () => {
            rules.groups.push({
              name: "",
              min: 0,
              max: rules.pickCount ?? 2,
              productIds: [],
              collectionIds: [],
            });
          },
          working.value,
        ),
      ]);
    const installationEditor = (rules: OfferRules, items: Product[]) =>
      h("details", { class: "bundle-seller-section" }, [
        h("summary", "Installation allowances"),
        numberField(
          "bundle-allowance",
          "Default installations",
          rules.siteAllowance,
          (value) => {
            rules.siteAllowance = value;
          },
          1,
          100000,
        ),
        h(
          "p",
          { class: "muted small" },
          "Leave a product blank to use the default.",
        ),
        h(
          "div",
          { class: "bundle-seller-grid" },
          items.map((product) =>
            textField(
              `bundle-allowance-${product.id}`,
              product.name,
              rules.productAllowances
                .find((entry) => entry.productId === product.id)
                ?.siteAllowance.toString() ?? "",
              (value) => {
                rules.productAllowances = rules.productAllowances.filter(
                  (entry) => entry.productId !== product.id,
                );
                if (value)
                  rules.productAllowances.push({
                    productId: product.id,
                    siteAllowance: Number(value),
                  });
              },
              {
                type: "number",
                min: 1,
                max: 100000,
                step: 1,
                placeholder: String(rules.siteAllowance),
              },
            ),
          ),
        ),
      ]);
    const preview = (rules: OfferRules, items: Product[]) =>
      h("div", { class: "bundle-eligibility-preview access-note" }, [
        h(
          "strong",
          `${items.length} eligible product${items.length === 1 ? "" : "s"}`,
        ),
        items.length > 0 &&
          h(
            "ul",
            items.map((product) => h("li", { key: product.id }, product.name)),
          ),
        rules.groups.length > 0 &&
          h(
            "ul",
            rules.groups.map((group, index) => {
              const members = resolveProducts(group);
              const qualifying = items.filter((product) =>
                members.has(product.id),
              ).length;
              return h(
                "li",
                { key: index },
                `${group.name || "Unnamed group"} · ${qualifying} eligible · ${group.min}–${group.max} picks`,
              );
            }),
          ),
      ]);
    const offerForm = (offer: OfferDraft) => {
      const rules = offer.rules;
      const items = eligible(rules);
      const claimed = new Set([
        ...offers.value
          .filter((entry) => entry.id !== offer.id)
          .map((entry) => entry.stripePriceId),
        ...props.products.flatMap((product) =>
          product.plans.map(
            (plan) => (plan as { stripe_price_id?: string }).stripe_price_id,
          ),
        ),
      ]);
      const prices = props.prices.filter(
        (price) =>
          price.interval === "lifetime" &&
          !!price.unit_amount &&
          !claimed.has(price.id),
      );
      return h(
        "form",
        {
          class: "bundle-offer-form",
          onSubmit: (event: SubmitEvent) => {
            event.preventDefault();
            const submitted = (event.submitter as HTMLButtonElement | null)
              ?.value;
            const status =
              submitted === "published" || offer.status === "published"
                ? "published"
                : "draft";
            void saveOffer(offer, status);
          },
        },
        [
          h("h3", offer.id ? "Edit offer" : "New offer"),
          h(
            "fieldset",
            { class: "bundle-seller-form-fields", disabled: working.value },
            [
              h("div", { class: "bundle-seller-grid" }, [
                textField(
                  "bundle-name",
                  "Offer name",
                  offer.name,
                  (value) => {
                    offer.name = value;
                    if (!slugEdited.value) offer.slug = slugFor(value);
                  },
                  { required: true, maxlength: 150 },
                ),
                textField(
                  "bundle-slug",
                  "Link slug",
                  offer.slug,
                  (value) => {
                    slugEdited.value = true;
                    offer.slug = value;
                  },
                  {
                    required: true,
                    maxlength: 100,
                    pattern: "[a-z0-9]+(?:-[a-z0-9]+)*",
                  },
                ),
              ]),
              h("div", [
                h("label", { for: "bundle-description" }, "Description"),
                h("textarea", {
                  id: "bundle-description",
                  rows: 2,
                  maxlength: 2000,
                  value: offer.description,
                  onInput: (event: Event) => {
                    offer.description = inputValue(event);
                  },
                }),
              ]),
              textField(
                "bundle-price",
                "One-time Stripe Price ID",
                offer.stripePriceId,
                (value) => {
                  offer.stripePriceId = value;
                },
                {
                  required: true,
                  maxlength: 150,
                  list: "bundle-prices",
                  pattern: "price_[A-Za-z0-9_]+",
                },
              ),
              h(
                "datalist",
                { id: "bundle-prices" },
                prices.map((price) =>
                  h("option", {
                    key: price.id,
                    value: price.id,
                    label: `${price.nickname || price.productName} · ${bundlePrice({ unitAmount: price.unit_amount!, currency: price.currency })}`,
                  }),
                ),
              ),
              h("div", { class: "bundle-seller-grid" }, [
                h("div", [
                  h("label", { for: "bundle-mode" }, "What buyers receive"),
                  h(
                    "select",
                    {
                      id: "bundle-mode",
                      value: rules.mode,
                      onChange: (event: Event) => {
                        rules.mode =
                          inputValue(event) === "all" ? "all" : "choose";
                      },
                    },
                    [
                      h("option", { value: "choose" }, "Choose a set number"),
                      h("option", { value: "all" }, "Every eligible product"),
                    ],
                  ),
                ]),
                rules.mode === "choose" &&
                  numberField(
                    "bundle-pick-count",
                    "Products to choose",
                    rules.pickCount ?? 2,
                    (value) => {
                      rules.pickCount = value;
                    },
                    1,
                    50,
                  ),
              ]),
              h("details", { class: "bundle-seller-section", open: true }, [
                h("summary", "Eligible products"),
                ...membershipEditor("offer", rules, props.products),
              ]),
              h("details", { class: "bundle-seller-section" }, [
                h("summary", "Exclude products"),
                checklist(
                  "offer-exclusions",
                  "Excluded products",
                  props.products,
                  rules.excludedProductIds,
                  (ids) => {
                    rules.excludedProductIds = ids;
                  },
                ),
              ]),
              groupEditor(rules, items),
              installationEditor(rules, items),
              preview(rules, items),
              h("div", { class: "button-row" }, [
                offer.status !== "published" &&
                  h(
                    "button",
                    {
                      type: "submit",
                      value: "draft",
                      class: "button-secondary",
                    },
                    "Save draft",
                  ),
                h(
                  "button",
                  { type: "submit", value: "published" },
                  offer.status === "published"
                    ? "Save changes"
                    : "Publish offer",
                ),
                button(
                  "Cancel",
                  () => {
                    offerEdit.value = undefined;
                  },
                  working.value,
                ),
              ]),
            ],
          ),
        ],
      );
    };
    const collectionForm = (collection: CollectionDraft) =>
      h(
        "form",
        {
          class: "bundle-collection-form",
          onSubmit: (event: Event) => saveCollection(event, collection),
        },
        [
          h("h3", collection.id ? "Edit collection" : "New collection"),
          h(
            "fieldset",
            { class: "bundle-seller-form-fields", disabled: working.value },
            [
              textField(
                "bundle-collection-name",
                "Collection name",
                collection.name,
                (value) => {
                  collection.name = value;
                },
                {
                  required: true,
                  maxlength: 150,
                },
              ),
              checklist(
                "collection-products",
                "Products",
                props.products,
                collection.productIds,
                (ids) => {
                  collection.productIds = ids;
                },
              ),
              h("div", { class: "button-row" }, [
                h("button", { type: "submit" }, "Save collection"),
                button(
                  "Cancel",
                  () => {
                    collectionEdit.value = undefined;
                  },
                  working.value,
                ),
              ]),
            ],
          ),
        ],
      );
    return () =>
      h("section", { class: "panel bundle-seller-panel" }, [
        h("h2", "Bundle offers"),
        failure.value &&
          h("p", { class: "payment-error", role: "alert" }, failure.value),
        notice.value &&
          h("p", { class: "inline-notice", role: "status" }, notice.value),
        !loaded.value
          ? working.value
            ? h("p", { role: "status" }, "Loading bundle offers…")
            : button(
                "Reload bundle offers",
                () => {
                  void run(load);
                },
                working.value,
              )
          : h("div", { class: "bundle-seller-layout" }, [
              h("div", { class: "button-row" }, [
                button("New offer", () => editOffer(), listDisabled.value),
                button(
                  "New collection",
                  () => editCollection(),
                  listDisabled.value,
                ),
                button(
                  offerEdit.value || collectionEdit.value
                    ? "Discard changes and reload"
                    : "Reload",
                  () => {
                    void run(load);
                  },
                  working.value,
                ),
              ]),
              offerEdit.value && offerForm(offerEdit.value),
              collectionEdit.value && collectionForm(collectionEdit.value),
              offers.value.length === 0
                ? h(
                    "p",
                    { class: "muted" },
                    "Create a fixed bundle or let buyers choose from eligible products.",
                  )
                : h(
                    "ul",
                    {
                      class: "bundle-seller-list",
                      "aria-label": "Bundle offers",
                    },
                    offers.value.map((offer) =>
                      h("li", { key: offer.id }, [
                        h("div", [
                          h("strong", offer.name),
                          h("p", { class: "muted small" }, [
                            offer.status === "published"
                              ? "Published"
                              : offer.status === "archived"
                                ? "Archived"
                                : "Draft",
                            " · ",
                            bundlePrice(offer),
                            " · ",
                            offer.rules.mode === "all"
                              ? "All eligible products"
                              : `Pick ${offer.rules.pickCount}`,
                          ]),
                        ]),
                        h("div", { class: "button-row" }, [
                          offer.status === "published" &&
                            h(
                              "a",
                              {
                                href: shareLink(offer),
                                class: "bundle-share-link",
                              },
                              "View buyer link",
                            ),
                          button(
                            `Edit ${offer.name}`,
                            () => editOffer(offer),
                            listDisabled.value,
                          ),
                          offer.status !== "archived" &&
                            button(
                              "Archive",
                              () => {
                                void saveOffer(offer, "archived");
                              },
                              listDisabled.value,
                            ),
                        ]),
                      ]),
                    ),
                  ),
              collections.value.length > 0 &&
                h("div", [
                  h("h3", "Product collections"),
                  h(
                    "ul",
                    { class: "bundle-seller-list" },
                    collections.value.map((collection) =>
                      h("li", { key: collection.id }, [
                        h("div", [
                          h("strong", collection.name),
                          h(
                            "p",
                            { class: "muted small" },
                            `${collection.productIds.length} products`,
                          ),
                        ]),
                        button(
                          `Edit ${collection.name}`,
                          () => editCollection(collection),
                          listDisabled.value,
                        ),
                      ]),
                    ),
                  ),
                ]),
            ]),
      ]);
  },
});
