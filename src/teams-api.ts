import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { check } from "./errors.ts";
import type { PlatformAuth } from "./platform-auth.ts";
import { apiLimit, type TenantContextFor } from "./tenant-api.ts";
import {
  Teams,
  roleHasCapability,
  workspaceRoleSchema,
  type TeamActor,
} from "./teams.ts";

export type WorkspaceActorResolver = (
  req: FastifyRequest,
  tenantId: string,
  mutation: boolean,
) => Promise<TeamActor>;

const inviteBodySchema = z
  .object({
    email: z.string().min(1).max(254),
    role: workspaceRoleSchema,
    expiresInHours: z.number().int().min(1).max(720).optional(),
  })
  .strict();

const invitationParamsSchema = z.object({ id: z.string().min(1).max(64) });
const memberParamsSchema = z.object({ userId: z.string().min(1).max(64) });
const updateRoleBodySchema = z.object({ role: workspaceRoleSchema }).strict();
const acceptInvitationBodySchema = z
  .object({ token: z.string().min(1).max(200) })
  .strict();

export function defaultWorkspaceActorResolver(
  auth: PlatformAuth,
): WorkspaceActorResolver {
  return async (req, tenantId, mutation) => {
    const { user } = await auth.seller(req, mutation);
    const membership = await auth
      .db<{ tenant_id: string; user_id: string; role: string }>(
        "seller_memberships",
      )
      .where({ tenant_id: tenantId, user_id: user.id })
      .first("role");
    const parsed = workspaceRoleSchema.safeParse(membership?.role);
    check(
      parsed.success,
      403,
      "tenant_denied",
      "You do not have access to this workspace.",
    );
    return { userId: user.id, role: parsed.data };
  };
}

export async function teamSellerRoutes(
  app: FastifyInstance,
  context: TenantContextFor,
  authOrResolver: PlatformAuth | WorkspaceActorResolver,
) {
  const resolveActor =
    typeof authOrResolver === "function"
      ? authOrResolver
      : defaultWorkspaceActorResolver(authOrResolver);

  app.get("/team", { config: apiLimit(30) }, async (req) => {
    const { db, config, tenant } = context(req);
    const actor = await resolveActor(req, tenant.id, false);
    check(
      roleHasCapability(actor.role, "read"),
      403,
      "role_denied",
      "Your workspace role does not permit viewing team members.",
    );
    return new Teams(
      db,
      config.secret,
      config.origin,
      Date.now,
      config.appBasePath,
    ).listTeam(tenant.id);
  });

  app.post("/team/invitations", { config: apiLimit(20) }, async (req) => {
    const { db, config, tenant } = context(req);
    const actor = await resolveActor(req, tenant.id, true);
    const input = inviteBodySchema.parse(req.body);
    const { invitation } = await new Teams(
      db,
      config.secret,
      config.origin,
      Date.now,
      config.appBasePath,
    ).inviteMember(tenant.id, actor, input);
    return { invitation };
  });

  app.delete("/team/invitations/:id", { config: apiLimit(20) }, async (req) => {
    const { db, config, tenant } = context(req);
    const actor = await resolveActor(req, tenant.id, true);
    const { id } = invitationParamsSchema.parse(req.params);
    await new Teams(
      db,
      config.secret,
      config.origin,
      Date.now,
      config.appBasePath,
    ).revokeInvitation(
      tenant.id,
      actor,
      id,
    );
    return { ok: true };
  });

  app.patch("/team/members/:userId", { config: apiLimit(20) }, async (req) => {
    const { db, config, tenant } = context(req);
    const actor = await resolveActor(req, tenant.id, true);
    const { userId } = memberParamsSchema.parse(req.params);
    const { role } = updateRoleBodySchema.parse(req.body);
    const member = await new Teams(
      db,
      config.secret,
      config.origin,
      Date.now,
      config.appBasePath,
    ).updateMemberRole(tenant.id, actor, userId, role);
    return { member };
  });

  app.delete("/team/members/:userId", { config: apiLimit(20) }, async (req) => {
    const { db, config, tenant } = context(req);
    const actor = await resolveActor(req, tenant.id, true);
    const { userId } = memberParamsSchema.parse(req.params);
    return new Teams(
      db,
      config.secret,
      config.origin,
      Date.now,
      config.appBasePath,
    ).removeMember(
      tenant.id,
      actor,
      userId,
    );
  });
}

export async function teamPlatformRoutes(
  app: FastifyInstance,
  teams: Teams,
  requireSeller: (
    req: FastifyRequest,
    mutation: boolean,
  ) => Promise<{ user: { id: string; email: string } }>,
) {
  app.post(
    "/api/v1/platform/invitations/accept",
    { config: apiLimit(20) },
    async (req) => {
      const { user } = await requireSeller(req, true);
      const { token } = acceptInvitationBodySchema.parse(req.body);
      return teams.acceptInvitation(token, user);
    },
  );
}
