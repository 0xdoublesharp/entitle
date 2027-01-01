import { z } from "zod";
import { nonRenewingStatuses } from "../packages/shared/license-search.ts";
import type { Tx } from "./db.ts";

export function trafficWindow(now: number): [string, string] {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return [day(now - 29 * 86400000), day(now)];
}

export const settingsSchema = z.object({
  failureThreshold: z.number().int().min(1).max(1000000),
  pendingAgeMs: z.number().int().min(1000).max(30 * 86400000),
  storageRatio: z.number().min(0.01).max(1),
  bandwidthBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  cooldownMs: z.number().int().min(1000).max(30 * 86400000),
  notificationsEnabled: z.boolean(), warningDays: z.number().int().min(1).max(90),
}).strict();
export type OperationSettings = z.infer<typeof settingsSchema>;
const defaults: OperationSettings = {failureThreshold: 1, pendingAgeMs: 3600000, storageRatio: 0.9, bandwidthBytes: 0, cooldownMs: 3600000, notificationsEnabled: true, warningDays: 7};

export async function readSettings(db: Tx, tenantId: string) {
  const row = await db("operation_settings").where({ tenant_id: tenantId }).first();
  return row ? settingsSchema.parse(JSON.parse(row.settings)) : { ...defaults };
}

// Apply the same current-state rules to the buyer inbox, enqueue and delivery.
// Filter before pagination so obsolete notices cannot hide current ones.
export function currentNotices(db: Tx, tenantId: string, now: number, warningDays: number) {
  return db("operation_notifications as n")
    .join("customers as c", function () {
      this.on("c.tenant_id", "n.tenant_id").andOn("c.id", "n.customer_id");
    })
    .join("licenses as l", function () {
      this.on("l.tenant_id", "n.tenant_id").andOn("l.id", "n.license_id").andOn("l.customer_id", "n.customer_id");
    })
    .where({ "n.tenant_id": tenantId, "n.dismissed": 0, "l.revoked": 0, "l.refund_revoked": 0, "l.suspended": 0 })
    .whereNot("l.billing_status", "lifetime")
    .whereRaw("n.paid_through = CASE WHEN l.provenance = 'complimentary' THEN COALESCE(l.expires_at, 0) ELSE l.paid_through END")
    .andWhere(function () {
      this.where(function () {
        this.where("n.kind", "expired").andWhere("n.paid_through", "<=", now);
      }).orWhere(function () {
        this.where("n.kind", "canceled_no_autorenew").whereIn("l.billing_status", nonRenewingStatuses)
          .andWhere("n.paid_through", ">", now);
      }).orWhere(function () {
        this.where("n.kind", "expiry_approaching").whereNotIn("l.billing_status", nonRenewingStatuses)
          .andWhere("n.paid_through", ">", now).andWhere("n.paid_through", "<=", now + warningDays * 86400000);
      });
    });
}

export function verifiedNotices(db: Tx, tenantId: string, now: number, warningDays: number) {
  return currentNotices(db, tenantId, now, warningDays)
    .whereNot("c.email", "like", "%.invalid")
    .andWhere(function () {
      this.whereExists(db("login_tokens as proof").select("proof.id")
        .whereRaw("?? = ??", ["proof.tenant_id", "n.tenant_id"]).whereRaw("?? = ??", ["proof.customer_id", "n.customer_id"])
        .andWhere("proof.used", 1))
        .orWhereExists(db("sessions as proof").select("proof.id")
          .whereRaw("?? = ??", ["proof.tenant_id", "n.tenant_id"]).whereRaw("?? = ??", ["proof.customer_id", "n.customer_id"])
          .andWhere("proof.expires_at", ">", now));
    });
}
