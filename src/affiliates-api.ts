import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  Affiliates,
  affiliateCodeInput,
  affiliateCreateInput,
  affiliateUpdateInput,
  commissionStatuses,
} from "./affiliates.ts";
import { apiLimit, type TenantContextFor } from "./tenant-api.ts";

type Audit = (
  req: FastifyRequest,
  action: string,
  details: Record<string, string>,
) => Promise<void>;

const idParam = z.object({ id: z.string().min(1).max(64) });
const empty = z.strictObject({});
const codeToggleInput = z.strictObject({ active: z.boolean() });
const commissionFilterQuery = z.strictObject({
  affiliateId: z.string().min(1).max(64).optional(),
  status: z.enum(commissionStatuses).optional(),
});
const referralParams = z.object({
  code: z.string().trim().min(1).max(64),
});

export async function affiliateSellerRoutes(
  app: FastifyInstance,
  context: TenantContextFor,
  audit: Audit,
) {
  app.get("/affiliates", async (req) => {
    const { db, tenant } = context(req);
    const service = new Affiliates(db, tenant.id);
    const [affiliates, codes] = await Promise.all([
      service.listAffiliates(),
      service.listCodes(),
    ]);
    const summaries = await service.affiliateSummaries(
      affiliates.map((affiliate) => affiliate.id),
      codes,
    );
    return { affiliates, codes, summaries };
  });

  app.post("/affiliates", async (req) => {
    const { db, tenant } = context(req);
    const affiliate = await new Affiliates(db, tenant.id).createAffiliate(
      affiliateCreateInput.parse(req.body),
    );
    await audit(req, "affiliate.created", {
      affiliate_id: affiliate.id,
      email: affiliate.email,
    });
    return { affiliate };
  });

  app.patch("/affiliates/:id", async (req) => {
    const { db, tenant } = context(req);
    const { id } = idParam.parse(req.params);
    const affiliate = await new Affiliates(db, tenant.id).updateAffiliate(
      id,
      affiliateUpdateInput.parse(req.body),
    );
    await audit(req, "affiliate.updated", {
      affiliate_id: affiliate.id,
      status: affiliate.status,
    });
    return { affiliate };
  });

  app.post("/affiliate-codes", async (req) => {
    const { db, tenant } = context(req);
    const code = await new Affiliates(db, tenant.id).createCode(
      affiliateCodeInput.parse(req.body),
    );
    await audit(req, "affiliate_code.created", {
      code_id: code.id,
      affiliate_id: code.affiliate_id,
      code: code.code,
    });
    return { code };
  });

  app.patch("/affiliate-codes/:id", async (req) => {
    const { db, tenant } = context(req);
    const { id } = idParam.parse(req.params);
    const { active } = codeToggleInput.parse(req.body);
    const code = await new Affiliates(db, tenant.id).setCodeActive(id, active);
    await audit(req, "affiliate_code.updated", {
      code_id: code.id,
      active: String(active),
    });
    return { code };
  });

  app.get("/affiliate-commissions", async (req) => {
    const { db, tenant } = context(req);
    const filter = commissionFilterQuery.parse(req.query);
    const commissions = await new Affiliates(db, tenant.id).listCommissions(
      filter,
    );
    return { commissions };
  });

  app.post("/affiliate-commissions/approve", async (req) => {
    empty.parse(req.body ?? {});
    const { db, tenant } = context(req);
    const result = await new Affiliates(db, tenant.id).approveMatured();
    await audit(req, "affiliate_commission.approved", {
      approved_count: String(result.approvedCount),
    });
    return result;
  });

  app.post("/affiliate-commissions/:id/pay", async (req) => {
    empty.parse(req.body ?? {});
    const { db, tenant } = context(req);
    const { id } = idParam.parse(req.params);
    const commission = await new Affiliates(db, tenant.id).markPaid(id);
    await audit(req, "affiliate_commission.paid", {
      commission_id: commission.id,
      affiliate_id: commission.affiliate_id,
    });
    return { commission };
  });

  app.get("/affiliate-commissions/export", async (req, reply) => {
    const { db, tenant } = context(req);
    const filter = commissionFilterQuery.parse(req.query);
    const csv = await new Affiliates(db, tenant.id).exportCommissionsCsv(
      filter,
    );
    return reply
      .header("Cache-Control", "no-store")
      .type("text/csv; charset=utf-8")
      .header(
        "Content-Disposition",
        'attachment; filename="affiliate-commissions.csv"',
      )
      .send(csv);
  });
}

export async function affiliatePublicRoutes(
  api: FastifyInstance,
  context: TenantContextFor,
) {
  api.get("/referrals/:code", { config: apiLimit(60) }, async (req) => {
    const { db, tenant } = context(req);
    const { code } = referralParams.parse(req.params);
    const tracked = await new Affiliates(db, tenant.id).trackClick(code);
    return {
      code: tracked.code,
      productId: tracked.productId,
      promotionCode: tracked.promotionCode,
    };
  });
}
