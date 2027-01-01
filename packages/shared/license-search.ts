export const nonRenewingStatuses = ["canceled", "canceling"];

interface LicenseFields {
  id: string;
  product_name: string;
  plan_name: string;
  customer_email: string;
  billing_status: string;
  provenance?: "paid" | "complimentary" | undefined;
  internal_note?: string | null | undefined;
}

export const licenseBillingLabel = (license: LicenseFields) => {
  if (license.provenance === "complimentary") return "No subscription";
  const label =
    (
      ({
        active: "Active",
        canceled: "Canceled",
        canceling: "Cancels at period end",
        cancelled: "Canceled",
        refunded: "Refunded",
        trialing: "Trial",
        trial: "Trial",
        past_due: "Past due",
        unpaid: "Unpaid",
        incomplete: "Incomplete",
        incomplete_expired: "Expired",
        paused: "Paused",
      }) as Record<string, string>
    )[license.billing_status] || license.billing_status.replaceAll("_", " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
};

// Keep dashboard search and server-side exports in sync. Normalize the query once.
export function matchesLicenseSearch(license: LicenseFields, query: string) {
  return [
    license.customer_email,
    license.product_name,
    license.plan_name,
    license.id,
    license.billing_status,
    licenseBillingLabel(license),
    license.provenance ?? "paid",
    license.internal_note,
  ].join(" ").toLowerCase().includes(query);
}
