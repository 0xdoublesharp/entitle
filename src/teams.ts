import { randomUUID } from "node:crypto";
import { z } from "zod";
import { appPath } from "../packages/shared/app-path.ts";
import { hash, random, seal } from "./crypto.ts";
import { lock, type DB, type Tx } from "./db.ts";
import { check } from "./errors.ts";
import { tenantApiKeyScopes } from "./tenants.ts";

export const workspaceRoles = [
  "owner",
  "admin",
  "release_manager",
  "support",
  "billing",
  "viewer",
] as const;

export type WorkspaceRole = (typeof workspaceRoles)[number];

export const workspaceRoleSchema = z.enum(workspaceRoles);

export type WorkspaceCapability =
  | (typeof tenantApiKeyScopes)[number]
  | "team:manage"
  | "owner:only";

export const roleCapabilities: Record<
  WorkspaceRole,
  readonly WorkspaceCapability[]
> = {
  owner: [...tenantApiKeyScopes, "team:manage", "owner:only"],
  admin: [...tenantApiKeyScopes, "team:manage"],
  release_manager: ["read", "releases:write"],
  support: ["read", "licenses:write"],
  billing: ["read", "billing:reconcile", "data:export"],
  viewer: ["read"],
};

const roleSet = new Set<string>(workspaceRoles);

export function roleHasCapability(
  role: string,
  capability: WorkspaceCapability,
): boolean {
  return (
    roleSet.has(role) &&
    roleCapabilities[role as WorkspaceRole].includes(capability)
  );
}

export interface TeamActor {
  userId: string;
  role: WorkspaceRole;
}

export interface TeamMember {
  userId: string;
  email: string;
  role: WorkspaceRole;
  createdAt: number;
}

export interface TeamInvitation {
  id: string;
  email: string;
  role: WorkspaceRole;
  invitedBy: string;
  expiresAt: number;
  acceptedAt: number | null;
  createdAt: number;
}

export interface InviteMemberInput {
  email: string;
  role: WorkspaceRole;
  expiresInHours?: number | undefined;
}

interface MemberRow {
  user_id: string;
  email: string;
  role: WorkspaceRole;
  created_at: number;
}

interface MembershipRow {
  tenant_id: string;
  user_id: string;
  role: WorkspaceRole;
  created_at: number;
}

interface InvitationRow {
  id: string;
  tenant_id: string;
  email: string;
  role: WorkspaceRole;
  token_hash: string;
  invited_by: string;
  expires_at: number;
  accepted_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

export class Teams {
  db: DB;
  secret: string;
  origin: string;
  now: () => number;
  appBasePath: string | undefined;

  constructor(
    db: DB,
    secret: string,
    origin: string,
    now: () => number = Date.now,
    appBasePath?: string,
  ) {
    this.db = db;
    this.secret = secret;
    this.origin = origin;
    this.now = now;
    this.appBasePath = appBasePath;
  }

  private async liveActorRole(
    tx: Tx,
    tenantId: string,
    actor: TeamActor,
  ): Promise<WorkspaceRole> {
    const row = await tx<MembershipRow>("seller_memberships")
      .where({ tenant_id: tenantId, user_id: actor.userId })
      .first("role");
    const parsed = workspaceRoleSchema.safeParse(row?.role);
    check(
      parsed.success,
      403,
      "tenant_denied",
      "You do not have access to this workspace.",
    );
    return parsed.data;
  }

  private async audit(
    tx: Tx,
    tenantId: string,
    actorId: string,
    action: string,
    details: Record<string, string>,
  ) {
    await tx("audit_events").insert({
      id: randomUUID(),
      tenant_id: tenantId,
      actor_type: "seller",
      actor_id: actorId,
      action,
      details: JSON.stringify(details),
      created_at: this.now(),
    });
  }

  async listTeam(tenantId: string): Promise<{
    members: TeamMember[];
    invitations: TeamInvitation[];
  }> {
    const memberRows = await this.db<MemberRow>("seller_memberships")
      .join("seller_users", "seller_users.id", "seller_memberships.user_id")
      .where({ "seller_memberships.tenant_id": tenantId })
      .select(
        "seller_memberships.user_id",
        "seller_users.email",
        "seller_memberships.role",
        "seller_memberships.created_at",
      )
      .orderBy([
        { column: "seller_memberships.created_at", order: "asc" },
        { column: "seller_memberships.user_id", order: "asc" },
      ]);
    const invitationRows = await this.db<InvitationRow>("seller_invitations")
      .where({ tenant_id: tenantId })
      .whereNull("revoked_at")
      .select(
        "id",
        "email",
        "role",
        "invited_by",
        "expires_at",
        "accepted_at",
        "created_at",
      )
      .orderBy([
        { column: "created_at", order: "desc" },
        { column: "id", order: "asc" },
      ])
      .limit(100);
    return {
      members: memberRows.map((row) => ({
        userId: row.user_id,
        email: row.email,
        role: row.role,
        createdAt: Number(row.created_at),
      })),
      invitations: invitationRows.map((row) => ({
        id: row.id,
        email: row.email,
        role: row.role,
        invitedBy: row.invited_by,
        expiresAt: Number(row.expires_at),
        acceptedAt: row.accepted_at === null ? null : Number(row.accepted_at),
        createdAt: Number(row.created_at),
      })),
    };
  }

  async inviteMember(
    tenantId: string,
    actor: TeamActor,
    input: InviteMemberInput,
  ) {
    check(
      roleHasCapability(actor.role, "team:manage"),
      403,
      "role_denied",
      "Your workspace role does not permit managing team members.",
    );
    check(
      input.role !== "owner" || actor.role === "owner",
      403,
      "owner_required",
      "Only a workspace owner can invite another owner.",
    );
    const email = input.email.trim().toLowerCase();
    check(
      email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),
      400,
      "invalid_email",
      "Enter a valid email address.",
    );
    const expiresInHours = input.expiresInHours ?? 72;
    check(
      Number.isInteger(expiresInHours) &&
        expiresInHours >= 1 &&
        expiresInHours <= 720,
      400,
      "invalid_expiry",
      "Invitation expiry must be an integer between 1 and 720 hours.",
    );
    const id = randomUUID();
    const inviteToken = random();
    return this.db.transaction(async (tx) => {
      await lock(tx, "auth");
      const actorRole = await this.liveActorRole(tx, tenantId, actor);
      check(
        roleHasCapability(actorRole, "team:manage"),
        403,
        "role_denied",
        "Your workspace role does not permit managing team members.",
      );
      check(
        input.role !== "owner" || actorRole === "owner",
        403,
        "owner_required",
        "Only a workspace owner can invite another owner.",
      );
      const existingMember = await tx("seller_memberships")
        .join("seller_users", "seller_users.id", "seller_memberships.user_id")
        .where({
          "seller_memberships.tenant_id": tenantId,
          "seller_users.email": email,
        })
        .first("seller_memberships.user_id");
      check(
        !existingMember,
        409,
        "already_member",
        "That user is already a member of this workspace.",
      );
      const now = this.now();
      const expiresAt = now + expiresInHours * 3600000;
      await tx("seller_invitations")
        .where({ tenant_id: tenantId, email })
        .whereNull("accepted_at")
        .whereNull("revoked_at")
        .update({ revoked_at: now });
      await tx("seller_invitations").insert({
        id,
        tenant_id: tenantId,
        email,
        role: input.role,
        token_hash: hash(inviteToken),
        invited_by: actor.userId,
        expires_at: expiresAt,
        accepted_at: null,
        revoked_at: null,
        created_at: now,
      });
      const emailId = randomUUID();
      const inviteUrl = new URL(
        `${appPath("/seller", this.appBasePath)}#team-invite=${inviteToken}`,
        this.origin,
      ).href;
      await tx("platform_emails").insert({
        id: emailId,
        kind: "team_invitation",
        created_at: now,
        payload: seal(
          {
            to: email,
            subject: "You have been invited to a workspace on Entitle",
            text: `You have been invited to join a workspace with the ${input.role} role. Accept your invitation here: ${inviteUrl}`,
            messageId: `<${emailId}@entitle>`,
          },
          this.secret,
        ),
      });
      await this.audit(tx, tenantId, actor.userId, "team.member_invited", {
        invitation_id: id,
        email,
        role: input.role,
      });
      return {
        invitation: { id, email, role: input.role, expiresAt },
        inviteToken,
      };
    });
  }

  async revokeInvitation(
    tenantId: string,
    actor: TeamActor,
    invitationId: string,
  ) {
    check(
      roleHasCapability(actor.role, "team:manage"),
      403,
      "role_denied",
      "Your workspace role does not permit managing team members.",
    );
    await this.db.transaction(async (tx) => {
      await lock(tx, "auth");
      const actorRole = await this.liveActorRole(tx, tenantId, actor);
      check(
        roleHasCapability(actorRole, "team:manage"),
        403,
        "role_denied",
        "Your workspace role does not permit managing team members.",
      );
      const invitation = await tx<InvitationRow>("seller_invitations")
        .where({ id: invitationId, tenant_id: tenantId })
        .first("id", "accepted_at", "revoked_at");
      check(
        invitation,
        404,
        "invitation_not_found",
        "Invitation was not found.",
      );
      if (invitation.revoked_at !== null || invitation.accepted_at !== null)
        return;
      await tx("seller_invitations")
        .where({ id: invitationId, tenant_id: tenantId })
        .update({ revoked_at: this.now() });
      await this.audit(tx, tenantId, actor.userId, "team.invitation_revoked", {
        invitation_id: invitationId,
      });
    });
  }

  async acceptInvitation(
    rawToken: string,
    acceptingUser: { id: string; email: string },
  ) {
    return this.db.transaction(async (tx) => {
      await lock(tx, "auth");
      const now = this.now();
      const invitation = await tx<InvitationRow>("seller_invitations")
        .where({ token_hash: hash(rawToken) })
        .first(
          "id",
          "tenant_id",
          "email",
          "role",
          "expires_at",
          "accepted_at",
          "revoked_at",
        );
      check(
        invitation &&
          invitation.revoked_at === null &&
          invitation.accepted_at === null &&
          Number(invitation.expires_at) > now,
        400,
        "invalid_invitation",
        "Invitation is invalid, expired, revoked, or already accepted.",
      );
      check(
        acceptingUser.email.trim().toLowerCase() ===
          invitation.email.toLowerCase(),
        403,
        "invitation_email_mismatch",
        "Sign in with the invited email address to accept this invitation.",
      );
      const tenant = await tx<{
        id: string;
        suspended: number;
        archived_at: number | null;
      }>("tenants")
        .where({ id: invitation.tenant_id })
        .first("suspended", "archived_at");
      check(
        tenant && !tenant.suspended && tenant.archived_at === null,
        403,
        "tenant_unavailable",
        "This workspace is not accepting team invitations.",
      );
      const existing = await tx<MembershipRow>("seller_memberships")
        .where({
          tenant_id: invitation.tenant_id,
          user_id: acceptingUser.id,
        })
        .first("role");
      if (existing?.role === "owner" && invitation.role !== "owner") {
        const owners = await tx("seller_memberships")
          .where({ tenant_id: invitation.tenant_id, role: "owner" })
          .count({ total: "user_id" })
          .first();
        check(
          Number(owners!.total) > 1,
          409,
          "last_owner_required",
          "A workspace must retain at least one owner.",
        );
      }
      await tx("seller_memberships")
        .insert({
          tenant_id: invitation.tenant_id,
          user_id: acceptingUser.id,
          role: invitation.role,
          created_at: now,
        })
        .onConflict(["tenant_id", "user_id"])
        .merge({ role: invitation.role });
      await tx("seller_invitations")
        .where({ id: invitation.id })
        .update({ accepted_at: now });
      await this.audit(
        tx,
        invitation.tenant_id,
        acceptingUser.id,
        "team.invitation_accepted",
        {
          invitation_id: invitation.id,
          role: invitation.role,
        },
      );
      return { tenantId: invitation.tenant_id, role: invitation.role };
    });
  }

  async updateMemberRole(
    tenantId: string,
    actor: TeamActor,
    targetUserId: string,
    newRole: WorkspaceRole,
  ) {
    check(
      roleHasCapability(actor.role, "team:manage"),
      403,
      "role_denied",
      "Your workspace role does not permit managing team members.",
    );
    return this.db.transaction(async (tx) => {
      await lock(tx, "auth");
      const actorRole = await this.liveActorRole(tx, tenantId, actor);
      check(
        roleHasCapability(actorRole, "team:manage"),
        403,
        "role_denied",
        "Your workspace role does not permit managing team members.",
      );
      const target = await tx<MembershipRow>("seller_memberships")
        .where({ tenant_id: tenantId, user_id: targetUserId })
        .first("role");
      check(target, 404, "member_not_found", "Workspace member was not found.");
      check(
        (target.role !== "owner" && newRole !== "owner") ||
          actorRole === "owner",
        403,
        "owner_required",
        "Only a workspace owner can change an owner's role or promote to owner.",
      );
      if (target.role === "owner" && newRole !== "owner") {
        const owners = await tx("seller_memberships")
          .where({ tenant_id: tenantId, role: "owner" })
          .count({ total: "user_id" })
          .first();
        check(
          Number(owners!.total) > 1,
          409,
          "last_owner_required",
          "A workspace must retain at least one owner.",
        );
      }
      await tx("seller_memberships")
        .where({ tenant_id: tenantId, user_id: targetUserId })
        .update({ role: newRole });
      await this.audit(tx, tenantId, actor.userId, "team.role_updated", {
        target_user_id: targetUserId,
        previous_role: target.role,
        role: newRole,
      });
      return { userId: targetUserId, role: newRole };
    });
  }

  async removeMember(
    tenantId: string,
    actor: TeamActor,
    targetUserId: string,
  ) {
    check(
      actor.userId === targetUserId ||
        roleHasCapability(actor.role, "team:manage"),
      403,
      "role_denied",
      "Your workspace role does not permit removing team members.",
    );
    await this.db.transaction(async (tx) => {
      await lock(tx, "auth");
      const actorRole = await this.liveActorRole(tx, tenantId, actor);
      check(
        actor.userId === targetUserId ||
          roleHasCapability(actorRole, "team:manage"),
        403,
        "role_denied",
        "Your workspace role does not permit removing team members.",
      );
      const target = await tx<MembershipRow>("seller_memberships")
        .where({ tenant_id: tenantId, user_id: targetUserId })
        .first("role");
      check(target, 404, "member_not_found", "Workspace member was not found.");
      if (target.role === "owner") {
        check(
          actorRole === "owner",
          403,
          "owner_required",
          "Only a workspace owner can remove an owner.",
        );
        const owners = await tx("seller_memberships")
          .where({ tenant_id: tenantId, role: "owner" })
          .count({ total: "user_id" })
          .first();
        check(
          Number(owners!.total) > 1,
          409,
          "last_owner_required",
          "A workspace must retain at least one owner.",
        );
      }
      await tx("seller_memberships")
        .where({ tenant_id: tenantId, user_id: targetUserId })
        .delete();
      await this.audit(tx, tenantId, actor.userId, "team.member_removed", {
        target_user_id: targetUserId,
        role: target.role,
      });
    });
    return { ok: true };
  }
}
