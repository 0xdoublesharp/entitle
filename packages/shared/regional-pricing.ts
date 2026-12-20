// ISO 3166-1 country codes for the seller picker and trusted edge validation.
export const markets =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(
    " ",
  );

// World Bank WDI, PA.NUS.PRVT.PLI (2025), US = 100. CC BY 4.0.
// https://data.worldbank.org/indicator/PA.NUS.PRVT.PLI
// Entitle's own bands, rounded to the closest of 0, 20, 40, 60, 75%.
// Unlisted economies (including missing observations) keep their list price.
export const regionalBands = new Map<string, number>();
for (const [discount, countries] of [
  [20, "AG AT BE DE EE FR HK IT NL NZ SG SM TO UY"],
  [
    40,
    "AE AL BZ CL CR CV CY CZ DM ES GD GR HR HU JM JP KI KM KR KW LB LC LR LT LV MD MO MT MV MX PE PG PL PT RS SC SI SK ST TT VC WS",
  ],
  [
    60,
    "AM AO BA BF BG BH BJ BN BO BR BW CF CG CI CM CN CO DJ DO EC FJ GA GE GH GN GQ GT GW GY HN IQ JO KE KG KH KZ LS MA ME MK ML MN MU MW MY MZ NA NE NI OM PA PH PY RO RU SA SN SR SV TD TG TL TN TR UG ZA ZM",
  ],
  [
    75,
    "AZ BD BI BT BY DZ EG ET ID IN IR LA LK MG MR NG PK RW SL TH TJ TZ UA UZ VN",
  ],
] as const) {
  for (const country of countries.split(" "))
    regionalBands.set(country, discount);
}

export interface RegionalPolicy {
  enabled: boolean;
  maxDiscount: number;
  minimums: Record<string, number>;
  countries: Record<
    string,
    {
      discount?: number | undefined;
      base?: string | undefined;
      currency?: string | undefined;
      rate?: number | undefined;
    }
  >;
  products: Record<string, number>;
}
export function defaultRegionalPolicy(): RegionalPolicy {
  return {
    enabled: false,
    maxDiscount: 60,
    minimums: {},
    countries: {},
    products: {},
  };
}
// Stripe's documented amount exponents. Every other currency, including ISK,
// UGX, HUF and TWD, uses two decimals even where Intl displays no minor units
// (unit_amount 500 is 5 ISK).
const stripeZeroDecimal = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);
const stripeThreeDecimal = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);
/** Decimal places in Stripe's integer amounts for a currency. */
export const stripeExponent = (currency: string) => {
  const code = currency.toUpperCase();
  return stripeZeroDecimal.has(code) ? 0 : stripeThreeDecimal.has(code) ? 3 : 2;
};

// Round up to a nearby retail ending. Never cross a floor, the discount
// cap, or the undiscounted price. Avoid large jumps for small amounts.
function retailAmount(minor: number, currency: string) {
  const scale = 10 ** stripeExponent(currency);
  const whole = minor / scale;
  const quantum = ["isk", "ugx"].includes(currency)
    ? 100
    : scale === 1000
      ? 10
      : 1;
  const step =
    whole >= 100000 ? 1000 : whole >= 1000 ? 100 : whole >= 100 ? 10 : 1;
  const ending = whole >= 100 || scale === 1 ? scale : quantum;
  if (minor % (scale * step) === 0) return minor;
  const target =
    Math.ceil((minor + ending) / (step * scale)) * step * scale - ending;
  if (target <= minor * 1.04) return target;
  const fallback = whole >= 10 ? scale : quantum;
  return Math.ceil(minor / fallback) * fallback;
}

export interface RegionalPlan {
  product_id: string;
  currency?: string | null;
  unit_amount?: number | null;
}
export function regionalPrice(
  policy: RegionalPolicy,
  plan: RegionalPlan,
  country?: string,
) {
  const base = plan.currency;
  const amount = plan.unit_amount;
  if (
    !policy.enabled ||
    !country ||
    !base ||
    !amount ||
    !Number.isSafeInteger(amount) ||
    amount < 1
  )
    return;
  const override = policy.countries[country];
  const discount = Math.min(
    policy.maxDiscount,
    policy.products[plan.product_id] ?? 100,
    override?.discount ?? regionalBands.get(country) ?? 0,
  );
  if (!discount) return;
  const local =
    override?.base === base && override.currency && override.rate
      ? override
      : undefined;
  const currency = local?.currency ?? base;
  // Rates are fixed at publication with up to six decimals. Scale once,
  // then take the ceiling in the destination currency's smallest unit.
  const numerator =
    BigInt(Math.round((local?.rate ?? 1) * 1e6)) *
    10n ** BigInt(stripeExponent(currency));
  const denominator = 1000000n * 10n ** BigInt(stripeExponent(base)) * 100n;
  const convert = (hundredths: number) =>
    Number((BigInt(hundredths) * numerator + denominator - 1n) / denominator);
  const floor = Math.max(
    amount * (100 - discount),
    (policy.minimums[base] ?? 0) * 100,
  );
  if (!Number.isSafeInteger(amount * 100) || floor >= amount * 100) return;
  // A USD account cannot normally settle payments below 50 cents.
  if (base === "usd" && floor < 5000) return;
  const minimum = Math.max(convert(floor), policy.minimums[currency] ?? 0);
  const unit_amount = retailAmount(minimum, currency);
  if (
    (currency === "usd" && unit_amount < 50) ||
    unit_amount >= convert(amount * 100) ||
    unit_amount > 99999999 ||
    unit_amount < 1
  )
    return;
  return { country, currency, unit_amount };
}
