import { randomUUID } from "node:crypto";
import { z } from "zod";
import { lock, type DB, type Tx } from "./db.ts";
import { check } from "./errors.ts";
import { workerTurn } from "./worker-continuation.ts";

const DAY_MS = 86400000;

export const affiliateStatuses = ["active", "paused", "revoked"] as const;
export const commissionTypes = ["percent", "fixed"] as const;
export const commissionStatuses = [
  "pending",
  "approved",
  "paid",
  "reversed",
] as const;

export type AffiliateStatus = (typeof affiliateStatuses)[number];
export type CommissionType = (typeof commissionTypes)[number];
export type CommissionStatus = (typeof commissionStatuses)[number];

const idSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

const codeSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{2,64}$/)
  .transform((value) => value.toUpperCase());

export const affiliateCreateInput = z
  .strictObject({
    name: z.string().trim().min(1).max(150),
    email: z.email().max(254),
    status: z.enum(affiliateStatuses).default("active"),
    commissionType: z.enum(commissionTypes).default("percent"),
    commissionValue: z.number().int().min(1).max(99999999),
    recurring: z.boolean().default(false),
    holdDays: z.number().int().min(0).max(365).default(14),
  })
  .refine(
    (input) =>
      input.commissionType !== "percent" || input.commissionValue <= 10000,
    "Percent commission must be between 1 and 10000 basis points.",
  );

export const affiliateUpdateInput = z
  .strictObject({
    name: z.string().trim().min(1).max(150).optional(),
    email: z.email().max(254).optional(),
    status: z.enum(affiliateStatuses).optional(),
    commissionType: z.enum(commissionTypes).optional(),
    commissionValue: z.number().int().min(1).max(99999999).optional(),
    recurring: z.boolean().optional(),
    holdDays: z.number().int().min(0).max(365).optional(),
  })
  .refine(
    (input) =>
      input.name !== undefined ||
      input.email !== undefined ||
      input.status !== undefined ||
      input.commissionType !== undefined ||
      input.commissionValue !== undefined ||
      input.recurring !== undefined ||
      input.holdDays !== undefined,
    "Provide at least one affiliate update.",
  );

export const affiliateCodeInput = z.strictObject({
  affiliateId: idSchema,
  code: codeSchema,
  productId: idSchema.nullable().optional(),
  promotionCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .nullable()
    .optional(),
  active: z.boolean().default(true),
});

export const affiliateAttributionInput = z.strictObject({
  code: codeSchema,
  orderReference: z.string().trim().min(1).max(150),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/)
    .transform((value) => value.toLowerCase()),
  grossMinor: z.number().int().min(1).max(99999999),
  productId: idSchema.optional(),
  licenseId: idSchema.nullable().optional(),
  customerId: idSchema.nullable().optional(),
});

export type AffiliateCreateInput = z.input<typeof affiliateCreateInput>;
export type AffiliateUpdateInput = z.input<typeof affiliateUpdateInput>;
export type AffiliateCodeInput = z.input<typeof affiliateCodeInput>;
export type AffiliateAttributionInput = z.input<
  typeof affiliateAttributionInput
>;

export interface AffiliateRow {
  id: string;
  tenant_id: string;
  name: string;
  email: string;
  status: AffiliateStatus;
  commission_type: CommissionType;
  commission_value: number;
  recurring: number;
  hold_days: number;
  created_at: number;
  updated_at: number;
}

export interface AffiliateCodeRow {
  id: string;
  tenant_id: string;
  affiliate_id: string;
  code: string;
  product_id: string | null;
  promotion_code: string | null;
  active: number;
  clicks: number;
  created_at: number;
}

export interface AffiliateCommissionRow {
  id: string;
  tenant_id: string;
  affiliate_id: string;
  affiliate_code_id: string;
  license_id: string | null;
  customer_id: string | null;
  order_reference: string;
  currency: string;
  gross_minor: number;
  commission_minor: number;
  status: CommissionStatus;
  available_at: number;
  paid_at: number | null;
  reversed_at: number | null;
  created_at: number;
}

export interface AffiliateCommissionDetails extends AffiliateCommissionRow {
  affiliate_name: string;
  affiliate_email: string;
  code: string;
}

export interface CommissionFilter {
  affiliateId?: string | undefined;
  status?: CommissionStatus | undefined;
}

export interface CurrencyCommissionTotals {
  pendingMinor: number;
  approvedMinor: number;
  paidMinor: number;
  reversedMinor: number;
  conversions: number;
}

export interface AffiliateSummary {
  affiliateId: string;
  totalClicks: number;
  conversions: number;
  byCurrency: Record<string, CurrencyCommissionTotals>;
}

export function computeCommissionMinor(
  commissionType: CommissionType,
  commissionValue: number,
  grossMinor: number,
): number {
  const safeGross = Math.max(0, grossMinor);
  if (commissionType === "percent")
    return Math.floor((safeGross * commissionValue) / 10000);
  return Math.min(safeGross, commissionValue);
}

export function csvCell(value: string | number | null | undefined): string {
  let cell = value == null ? "" : String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(cell))
    cell = `'${cell}`;
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

export class Affiliates {
  readonly db: DB;
  readonly tenantId: string;
  readonly now: () => number;

  constructor(db: DB, tenantId: string, now: () => number = Date.now) {
    this.db = db;
    this.tenantId = tenantId;
    this.now = now;
  }

  async createAffiliate(input: AffiliateCreateInput): Promise<AffiliateRow> {
    const parsed = affiliateCreateInput.parse(input);
    const email = parsed.email.toLowerCase();
    return this.db.transaction(async (tx) => {
      await lock(tx, "schema", this.tenantId);
      const existing = await tx<AffiliateRow>("affiliates")
        .where({ tenant_id: this.tenantId, email })
        .first("id");
      check(
        !existing,
        409,
        "affiliate_email_exists",
        "An affiliate with this email already exists.",
      );
      const now = this.now();
      const row: AffiliateRow = {
        id: randomUUID(),
        tenant_id: this.tenantId,
        name: parsed.name,
        email,
        status: parsed.status,
        commission_type: parsed.commissionType,
        commission_value: parsed.commissionValue,
        recurring: parsed.recurring ? 1 : 0,
        hold_days: parsed.holdDays,
        created_at: now,
        updated_at: now,
      };
      await tx("affiliates").insert(row);
      return row;
    });
  }

  async updateAffiliate(
    id: string,
    input: AffiliateUpdateInput,
  ): Promise<AffiliateRow> {
    const parsed = affiliateUpdateInput.parse(input);
    return this.db.transaction(async (tx) => {
      await lock(tx, "schema", this.tenantId);
      const existing = await tx<AffiliateRow>("affiliates")
        .where({ tenant_id: this.tenantId, id })
        .first();
      check(existing, 404, "not_found", "Affiliate not found.");
      const nextType = parsed.commissionType ?? existing.commission_type;
      const nextValue = parsed.commissionValue ?? existing.commission_value;
      check(
        nextType !== "percent" || nextValue <= 10000,
        400,
        "invalid_commission",
        "Percent commission must be between 1 and 10000 basis points.",
      );
      const nextEmail =
        parsed.email === undefined ? existing.email : parsed.email.toLowerCase();
      if (nextEmail !== existing.email) {
        const owner = await tx<AffiliateRow>("affiliates")
          .where({ tenant_id: this.tenantId, email: nextEmail })
          .first("id");
        check(
          !owner,
          409,
          "affiliate_email_exists",
          "An affiliate with this email already exists.",
        );
      }
      const updated: AffiliateRow = {
        ...existing,
        name: parsed.name ?? existing.name,
        email: nextEmail,
        status: parsed.status ?? existing.status,
        commission_type: nextType,
        commission_value: nextValue,
        recurring:
          parsed.recurring === undefined
            ? existing.recurring
            : parsed.recurring
              ? 1
              : 0,
        hold_days: parsed.holdDays ?? existing.hold_days,
        updated_at: this.now(),
      };
      await tx("affiliates")
        .where({ tenant_id: this.tenantId, id })
        .update(updated);
      return updated;
    });
  }

  async listAffiliates(): Promise<AffiliateRow[]> {
    return this.db<AffiliateRow>("affiliates")
      .where({ tenant_id: this.tenantId })
      .orderBy("created_at", "desc")
      .orderBy("id", "asc");
  }

  async createCode(input: AffiliateCodeInput): Promise<AffiliateCodeRow> {
    const parsed = affiliateCodeInput.parse(input);
    return this.db.transaction(async (tx) => {
      await lock(tx, "schema", this.tenantId);
      const affiliate = await tx<AffiliateRow>("affiliates")
        .where({ tenant_id: this.tenantId, id: parsed.affiliateId })
        .first("id");
      check(affiliate, 404, "not_found", "Affiliate not found.");
      if (parsed.productId) {
        const product = await tx("products")
          .where({ tenant_id: this.tenantId, id: parsed.productId })
          .first("id");
        check(product, 404, "not_found", "Product not found.");
      }
      const existing = await tx<AffiliateCodeRow>("affiliate_codes")
        .where({ tenant_id: this.tenantId, code: parsed.code })
        .first("id");
      check(
        !existing,
        409,
        "affiliate_code_exists",
        "This affiliate code is already in use.",
      );
      const row: AffiliateCodeRow = {
        id: randomUUID(),
        tenant_id: this.tenantId,
        affiliate_id: parsed.affiliateId,
        code: parsed.code,
        product_id: parsed.productId ?? null,
        promotion_code: parsed.promotionCode ?? null,
        active: parsed.active ? 1 : 0,
        clicks: 0,
        created_at: this.now(),
      };
      await tx("affiliate_codes").insert(row);
      return row;
    });
  }

  async setCodeActive(id: string, active: boolean): Promise<AffiliateCodeRow> {
    return this.db.transaction(async (tx) => {
      await lock(tx, "schema", this.tenantId);
      const existing = await tx<AffiliateCodeRow>("affiliate_codes")
        .where({ tenant_id: this.tenantId, id })
        .first();
      check(existing, 404, "not_found", "Affiliate code not found.");
      const nextActive = active ? 1 : 0;
      await tx("affiliate_codes")
        .where({ tenant_id: this.tenantId, id })
        .update({ active: nextActive });
      return { ...existing, active: nextActive };
    });
  }

  async listCodes(affiliateId?: string): Promise<AffiliateCodeRow[]> {
    const query = this.db<AffiliateCodeRow>("affiliate_codes").where({
      tenant_id: this.tenantId,
    });
    if (affiliateId !== undefined) query.where({ affiliate_id: affiliateId });
    return query.orderBy("created_at", "desc").orderBy("id", "asc");
  }

  private async findActiveCode(tx: Tx, rawCode: string) {
    const normalized = rawCode.trim().toUpperCase();
    const code = await tx<AffiliateCodeRow>("affiliate_codes")
      .where({ tenant_id: this.tenantId, code: normalized, active: 1 })
      .first();
    check(code, 404, "affiliate_code_not_found", "Affiliate code not found.");
    const affiliate = await tx<AffiliateRow>("affiliates")
      .where({
        tenant_id: this.tenantId,
        id: code.affiliate_id,
        status: "active",
      })
      .first();
    check(
      affiliate,
      404,
      "affiliate_code_not_found",
      "Affiliate code not found.",
    );
    return { code, affiliate };
  }

  private async resolveCodeIn(tx: Tx, rawCode: string, productId?: string) {
    const resolved = await this.findActiveCode(tx, rawCode);
    if (resolved.code.product_id !== null) {
      check(
        productId === resolved.code.product_id,
        409,
        "affiliate_code_product_mismatch",
        "Affiliate code is not valid for this product.",
      );
    }
    return resolved;
  }

  async resolveCodeForProducts(
    rawCode: string,
    productIds: readonly string[],
    tx: Tx = this.db,
  ) {
    const resolved = await this.findActiveCode(tx, rawCode);
    if (resolved.code.product_id !== null) {
      check(
        productIds.includes(resolved.code.product_id),
        409,
        "affiliate_code_product_mismatch",
        "Affiliate code is not valid for this product.",
      );
    }
    return resolved;
  }

  async trackClick(rawCode: string) {
    const { code, affiliate } = await this.findActiveCode(this.db, rawCode);
    await this.db("affiliate_codes")
      .where({ tenant_id: this.tenantId, id: code.id, active: 1 })
      .increment("clicks", 1);
    return {
      code: code.code,
      affiliateId: affiliate.id,
      affiliateName: affiliate.name,
      productId: code.product_id,
      promotionCode: code.promotion_code,
    };
  }

  async resolveCode(rawCode: string, productId?: string, tx: Tx = this.db) {
    return this.resolveCodeIn(tx, rawCode, productId);
  }

  private async reverseRowIn(
    tx: Tx,
    row: AffiliateCommissionRow,
    refundMinor?: number,
  ): Promise<AffiliateCommissionRow> {
    if (row.status === "reversed") return row;
    const grossMinor = Number(row.gross_minor);
    const currentCommission = Number(row.commission_minor);
    if (refundMinor === undefined || refundMinor >= grossMinor) {
      const reversedAt = this.now();
      await tx("affiliate_commissions")
        .where({ tenant_id: this.tenantId, id: row.id })
        .update({ status: "reversed", reversed_at: reversedAt });
      return { ...row, status: "reversed", reversed_at: reversedAt };
    }
    if (
      refundMinor > 0 &&
      (row.status === "pending" || row.status === "approved")
    ) {
      const affiliate = (await tx<AffiliateRow>("affiliates")
        .where({ tenant_id: this.tenantId, id: row.affiliate_id })
        .first())!;
      const recomputed = computeCommissionMinor(
        affiliate.commission_type,
        Number(affiliate.commission_value),
        grossMinor - refundMinor,
      );
      // Never allow a partial refund to increase an existing commission
      // (e.g., if the affiliate's rate was raised after the order).
      const commissionMinor = Math.min(currentCommission, recomputed);
      if (commissionMinor !== currentCommission) {
        await tx("affiliate_commissions")
          .where({ tenant_id: this.tenantId, id: row.id })
          .update({ commission_minor: commissionMinor });
      }
      return { ...row, commission_minor: commissionMinor };
    }
    return row;
  }

  async reconcileBillingCommissions(
    tx: Tx,
    input: {
      affiliateCode?: string | undefined;
      licenseId: string | null;
      customerId: string;
      productId?: string | undefined;
      productIds?: readonly string[] | undefined;
      invoices?: readonly {
        invoiceId: string;
        currency: string;
        paidMinor: number;
        refundedMinor: number;
        paidAt?: number | undefined;
        disputed?: boolean | undefined;
      }[] | undefined;
      grantPaidAt: ReadonlyMap<string, number>;
      unsettledInvoiceIds?: readonly string[] | undefined;
    },
  ): Promise<void> {
    const turn = workerTurn();
    const byId = new Map<
      string,
      {
        invoiceId: string;
        currency: string;
        paidMinor: number;
        refundedMinor: number;
        paidAt?: number | undefined;
        disputed?: boolean | undefined;
      }
    >();
    for (const invoice of input.invoices ?? []) {
      turn?.work();
      byId.set(invoice.invoiceId, invoice);
    }
    const unsettled = new Set(input.unsettledInvoiceIds ?? []);
    const allRefs = [...new Set([...byId.keys(), ...unsettled])];
    if (allRefs.length === 0) return;
    const batchSize = 100;
    const existingByRef = new Map<string, AffiliateCommissionRow>();
    for (let i = 0; i < allRefs.length; i += batchSize) {
      const batch = allRefs.slice(i, i + batchSize);
      const query = tx<AffiliateCommissionRow>("affiliate_commissions")
        .where({ tenant_id: this.tenantId })
        .whereIn("order_reference", batch);
      const rows = turn
        ? await turn.rows<AffiliateCommissionRow>(query)
        : await query;
      for (const row of rows) existingByRef.set(row.order_reference, row);
    }

    // 1. Accrue commissions for settled cash invoices when an active code matches.
    //    Never throw on revoked/paused/missing codes so paid buyer licenses always reconcile.
    const rawCode = input.affiliateCode?.trim().toUpperCase();
    const now = this.now();
    if (rawCode && byId.size > 0) {
      const cashInvoices = [...byId.values()]
        .filter((inv) => inv.paidMinor > 0 && /^[a-z]{3}$/i.test(inv.currency))
        .sort((a, b) => {
          const pa = a.paidAt ?? input.grantPaidAt.get(a.invoiceId) ?? Number.MAX_SAFE_INTEGER;
          const pb = b.paidAt ?? input.grantPaidAt.get(b.invoiceId) ?? Number.MAX_SAFE_INTEGER;
          return pa - pb || a.invoiceId.localeCompare(b.invoiceId);
        });
      const hasUnrecordedEligible = cashInvoices.some(
        (inv) =>
          !existingByRef.has(inv.invoiceId) &&
          !inv.disputed &&
          inv.refundedMinor < inv.paidMinor &&
          !unsettled.has(inv.invoiceId),
      );
      if (hasUnrecordedEligible) {
        const code = await tx<AffiliateCodeRow>("affiliate_codes")
          .where({ tenant_id: this.tenantId, code: rawCode, active: 1 })
          .first();
        const productMatches =
          code !== undefined &&
          (code.product_id === null ||
            (input.productIds !== undefined
              ? input.productIds.includes(code.product_id)
              : code.product_id === input.productId));
        const affiliate = productMatches
          ? await tx<AffiliateRow>("affiliates")
              .where({
                tenant_id: this.tenantId,
                id: code.affiliate_id,
                status: "active",
              })
              .first()
          : undefined;
        if (code && affiliate) {
          let hasLicenseCommission = false;
          if (!affiliate.recurring && input.licenseId !== null) {
            const existingForLicense = await tx<AffiliateCommissionRow>("affiliate_commissions")
              .where({
                tenant_id: this.tenantId,
                license_id: input.licenseId,
                affiliate_code_id: code.id,
              })
              .first("id");
            hasLicenseCommission = Boolean(existingForLicense);
          }
          // Non-recurring affiliates attribute only the chronologically initial
          // cash invoice, even if that invoice was refunded or disputed before
          // first reconciliation and a later renewal is already paid.
          const pool = affiliate.recurring
            ? cashInvoices
            : cashInvoices.slice(0, 1);
          for (const inv of pool) {
            turn?.work();
            if (
              existingByRef.has(inv.invoiceId) ||
              inv.disputed ||
              inv.refundedMinor >= inv.paidMinor ||
              unsettled.has(inv.invoiceId)
            )
              continue;
            if (!affiliate.recurring && hasLicenseCommission) continue;
            const row: AffiliateCommissionRow = {
              id: randomUUID(),
              tenant_id: this.tenantId,
              affiliate_id: affiliate.id,
              affiliate_code_id: code.id,
              license_id: input.licenseId,
              customer_id: input.customerId,
              order_reference: inv.invoiceId,
              currency: inv.currency.toLowerCase(),
              gross_minor: inv.paidMinor,
              commission_minor: computeCommissionMinor(
                affiliate.commission_type,
                Number(affiliate.commission_value),
                inv.paidMinor,
              ),
              status: Number(affiliate.hold_days) === 0 ? "approved" : "pending",
              available_at: now + Number(affiliate.hold_days) * DAY_MS,
              paid_at: null,
              reversed_at: null,
              created_at: now,
            };
            await tx("affiliate_commissions").insert(row);
            existingByRef.set(inv.invoiceId, row);
            hasLicenseCommission = true;
          }
        }
      }
    }

    // 2. Reconcile existing commissions against refunds, disputes, and won-dispute restorations,
    //    even if affiliate_code metadata is absent or the affiliate was later paused/revoked.
    for (const [invoiceId, row] of existingByRef) {
      turn?.work();
      const inv = byId.get(invoiceId);
      if (unsettled.has(invoiceId) || inv?.disputed) {
        await this.reverseRowIn(tx, row, undefined);
      } else if (inv && inv.paidMinor > 0 && inv.refundedMinor >= inv.paidMinor) {
        await this.reverseRowIn(tx, row, inv.refundedMinor);
      } else if (inv && inv.paidMinor > 0 && inv.refundedMinor < inv.paidMinor) {
        if (row.status === "reversed") {
          const restoredStatus: CommissionStatus =
            row.paid_at !== null
              ? "paid"
              : Number(row.available_at) <= now
                ? "approved"
                : "pending";
          const restored: AffiliateCommissionRow = {
            ...row,
            status: restoredStatus,
            reversed_at: null,
          };
          await tx("affiliate_commissions")
            .where({ tenant_id: this.tenantId, id: row.id })
            .update({ status: restoredStatus, reversed_at: null });
          if (inv.refundedMinor > 0)
            await this.reverseRowIn(tx, restored, inv.refundedMinor);
        } else if (inv.refundedMinor > 0) {
          await this.reverseRowIn(tx, row, inv.refundedMinor);
        }
      }
    }
  }

  async recordCommission(
    input: AffiliateAttributionInput,
  ): Promise<AffiliateCommissionRow> {
    const parsed = affiliateAttributionInput.parse(input);
    return this.db.transaction(async (tx) => {
      await lock(tx, "billing", this.tenantId);
      const existing = await tx<AffiliateCommissionRow>("affiliate_commissions")
        .where({
          tenant_id: this.tenantId,
          order_reference: parsed.orderReference,
        })
        .first();
      if (existing) return existing;
      const { code, affiliate } = await this.resolveCodeIn(
        tx,
        parsed.code,
        parsed.productId,
      );
      const now = this.now();
      const row: AffiliateCommissionRow = {
        id: randomUUID(),
        tenant_id: this.tenantId,
        affiliate_id: affiliate.id,
        affiliate_code_id: code.id,
        license_id: parsed.licenseId ?? null,
        customer_id: parsed.customerId ?? null,
        order_reference: parsed.orderReference,
        currency: parsed.currency,
        gross_minor: parsed.grossMinor,
        commission_minor: computeCommissionMinor(
          affiliate.commission_type,
          affiliate.commission_value,
          parsed.grossMinor,
        ),
        status: affiliate.hold_days === 0 ? "approved" : "pending",
        available_at: now + affiliate.hold_days * DAY_MS,
        paid_at: null,
        reversed_at: null,
        created_at: now,
      };
      await tx("affiliate_commissions").insert(row);
      return row;
    });
  }

  async reverseCommission(
    orderReference: string,
    refundMinor?: number,
  ): Promise<AffiliateCommissionRow | null> {
    if (refundMinor !== undefined) {
      check(
        Number.isSafeInteger(refundMinor) && refundMinor >= 0,
        400,
        "invalid_refund",
        "Refund amount must be a non-negative integer.",
      );
    }
    return this.db.transaction(async (tx) => {
      await lock(tx, "billing", this.tenantId);
      const row = await tx<AffiliateCommissionRow>("affiliate_commissions")
        .where({ tenant_id: this.tenantId, order_reference: orderReference })
        .first();
      if (!row) return null;
      return this.reverseRowIn(tx, row, refundMinor);
    });
  }

  async approveMatured(
    nowOverride?: number,
  ): Promise<{ approvedCount: number }> {
    const now = nowOverride ?? this.now();
    return this.db.transaction(async (tx) => {
      await lock(tx, "billing", this.tenantId);
      const approvedCount = await tx("affiliate_commissions")
        .where({ tenant_id: this.tenantId, status: "pending" })
        .andWhere("available_at", "<=", now)
        .update({ status: "approved" });
      return { approvedCount };
    });
  }

  async markPaid(commissionId: string): Promise<AffiliateCommissionRow> {
    return this.db.transaction(async (tx) => {
      await lock(tx, "billing", this.tenantId);
      const row = await tx<AffiliateCommissionRow>("affiliate_commissions")
        .where({ tenant_id: this.tenantId, id: commissionId })
        .first();
      check(row, 404, "not_found", "Commission not found.");
      check(
        row.status !== "paid" && row.status !== "reversed",
        409,
        "commission_not_payable",
        "Commission cannot be marked as paid.",
      );
      const now = this.now();
      if (row.status === "pending") {
        check(
          Number(row.available_at) <= now,
          409,
          "commission_not_mature",
          "Commission is still in its hold period.",
        );
      }
      await tx("affiliate_commissions")
        .where({ tenant_id: this.tenantId, id: commissionId })
        .update({ status: "paid", paid_at: now });
      return { ...row, status: "paid", paid_at: now };
    });
  }

  async listCommissions(
    filter?: CommissionFilter,
  ): Promise<AffiliateCommissionDetails[]> {
    const query = this.db<AffiliateCommissionDetails>(
      "affiliate_commissions as c",
    )
      .join("affiliates as a", function () {
        this.on("a.id", "=", "c.affiliate_id").andOn(
          "a.tenant_id",
          "=",
          "c.tenant_id",
        );
      })
      .join("affiliate_codes as ac", function () {
        this.on("ac.id", "=", "c.affiliate_code_id").andOn(
          "ac.tenant_id",
          "=",
          "c.tenant_id",
        );
      })
      .where("c.tenant_id", this.tenantId);
    if (filter?.affiliateId !== undefined)
      query.where("c.affiliate_id", filter.affiliateId);
    if (filter?.status !== undefined) query.where("c.status", filter.status);
    return query
      .select<AffiliateCommissionDetails[]>("c.*", {
        affiliate_name: "a.name",
        affiliate_email: "a.email",
        code: "ac.code",
      })
      .orderBy("c.created_at", "desc")
      .orderBy("c.id", "asc");
  }

  async affiliateSummaries(
    affiliateIds?: readonly string[],
    preloadedCodes?: readonly AffiliateCodeRow[],
  ): Promise<Record<string, AffiliateSummary>> {
    const ids =
      affiliateIds ??
      (await this.db<AffiliateRow>("affiliates")
        .where({ tenant_id: this.tenantId })
        .pluck("id"));
    const summaries = new Map<string, AffiliateSummary>(
      ids.map((id) => [
        id,
        { affiliateId: id, totalClicks: 0, conversions: 0, byCurrency: {} },
      ]),
    );
    if (!ids.length) return {};
    const [codes, commissions] = await Promise.all([
      preloadedCodes
        ? Promise.resolve(preloadedCodes)
        : this.db<AffiliateCodeRow>("affiliate_codes")
            .where({ tenant_id: this.tenantId })
            .select("affiliate_id", "clicks"),
      this.db<AffiliateCommissionRow>("affiliate_commissions")
        .where({ tenant_id: this.tenantId })
        .select("affiliate_id", "currency", "commission_minor", "status"),
    ]);
    for (const code of codes) {
      const summary = summaries.get(code.affiliate_id);
      if (summary) summary.totalClicks += Number(code.clicks);
    }
    for (const row of commissions) {
      const summary = summaries.get(row.affiliate_id);
      if (!summary) continue;
      const entry = (summary.byCurrency[row.currency] ??= {
        pendingMinor: 0,
        approvedMinor: 0,
        paidMinor: 0,
        reversedMinor: 0,
        conversions: 0,
      });
      const minor = Number(row.commission_minor);
      if (row.status === "pending") {
        entry.pendingMinor += minor;
        entry.conversions++;
        summary.conversions++;
      } else if (row.status === "approved") {
        entry.approvedMinor += minor;
        entry.conversions++;
        summary.conversions++;
      } else if (row.status === "paid") {
        entry.paidMinor += minor;
        entry.conversions++;
        summary.conversions++;
      } else {
        entry.reversedMinor += minor;
      }
    }
    return Object.fromEntries(summaries);
  }

  async affiliateSummary(affiliateId: string): Promise<AffiliateSummary> {
    const affiliate = await this.db<AffiliateRow>("affiliates")
      .where({ tenant_id: this.tenantId, id: affiliateId })
      .first("id");
    check(affiliate, 404, "not_found", "Affiliate not found.");
    const [codes, commissions] = await Promise.all([
      this.db<AffiliateCodeRow>("affiliate_codes")
        .where({ tenant_id: this.tenantId, affiliate_id: affiliateId })
        .select("clicks"),
      this.db<AffiliateCommissionRow>("affiliate_commissions")
        .where({ tenant_id: this.tenantId, affiliate_id: affiliateId })
        .select("currency", "commission_minor", "status"),
    ]);
    let totalClicks = 0;
    for (const code of codes) totalClicks += Number(code.clicks);
    const byCurrency: Record<string, CurrencyCommissionTotals> = {};
    let conversions = 0;
    for (const row of commissions) {
      const entry = (byCurrency[row.currency] ??= {
        pendingMinor: 0,
        approvedMinor: 0,
        paidMinor: 0,
        reversedMinor: 0,
        conversions: 0,
      });
      if (row.status === "pending") {
        entry.pendingMinor += row.commission_minor;
        entry.conversions += 1;
        conversions += 1;
      } else if (row.status === "approved") {
        entry.approvedMinor += row.commission_minor;
        entry.conversions += 1;
        conversions += 1;
      } else if (row.status === "paid") {
        entry.paidMinor += row.commission_minor;
        entry.conversions += 1;
        conversions += 1;
      } else {
        entry.reversedMinor += row.commission_minor;
      }
    }
    return { affiliateId, totalClicks, conversions, byCurrency };
  }

  async exportCommissionsCsv(filter?: CommissionFilter): Promise<string> {
    const rows = await this.listCommissions(filter);
    const header = [
      "commission_id",
      "affiliate_id",
      "affiliate_name",
      "affiliate_email",
      "code",
      "order_reference",
      "currency",
      "gross_minor",
      "commission_minor",
      "status",
      "available_at",
      "paid_at",
      "reversed_at",
      "created_at",
    ]
      .map(csvCell)
      .join(",");
    const lines = rows.map((row) =>
      [
        row.id,
        row.affiliate_id,
        row.affiliate_name,
        row.affiliate_email,
        row.code,
        row.order_reference,
        row.currency,
        row.gross_minor,
        row.commission_minor,
        row.status,
        row.available_at,
        row.paid_at,
        row.reversed_at,
        row.created_at,
      ]
        .map(csvCell)
        .join(","),
    );
    return [header, ...lines].join("\r\n") + "\r\n";
  }
}
