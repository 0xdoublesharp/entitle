import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { ZodError } from "zod";
import { loadConfig } from "../src/config.ts";
import { csrf, hash, unseal } from "../src/crypto.ts";
import { createTenant, migrate, type Tenant } from "../src/db.ts";
import type { Message } from "../src/email.ts";
import { AppError } from "../src/errors.ts";
import { PlatformAuth } from "../src/platform-auth.ts";
import type { TenantContextFor, TenantServices } from "../src/tenant-api.ts";
import { tenantApiKeyScopes } from "../src/tenants.ts";
import {
  Teams,
  roleCapabilities,
  roleHasCapability,
  workspaceRoleSchema,
  workspaceRoles,
  type TeamActor,
  type WorkspaceCapability,
  type WorkspaceRole,
} from "../src/teams.ts";
import {
  teamPlatformRoutes,
  teamSellerRoutes,
  type WorkspaceActorResolver,
} from "../src/teams-api.ts";
import { isolatedDatabase } from "./helpers/database.ts";

const secret = "ab".repeat(32);
const origin = "https://entitle.example";

async function fixture() {
  const database = await isolatedDatabase("sqlite::memory:");
  const db = database.db;
  await migrate(db);
  const config = loadConfig({
    APP_SECRET: secret,
    PUBLIC_ORIGIN: origin,
    OPERATOR_TOKEN: "x".repeat(32),
    DEPLOYMENT_MODE: "hosted",
  });
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };
  const tenant = await createTenant(db, {
    id: randomUUID(),
    slug: "acme",
    name: "Acme Software",
  });

  async function createUser(email: string, role?: WorkspaceRole) {
    advance(1);
    const id = randomUUID();
    await db("seller_users").insert({
      id,
      email: email.toLowerCase(),
      verified_at: now(),
      created_at: now(),
    });
    if (role) {
      await db("seller_memberships").insert({
        tenant_id: tenant.id,
        user_id: id,
        role,
        created_at: now(),
      });
    }
    return { id, email: email.toLowerCase() };
  }

  async function createSession(userId: string) {
    const token = `sess-${randomUUID()}`;
    await db("seller_sessions").insert({
      id: hash(token),
      user_id: userId,
      auth_method: "email",
      auth_generation: 0,
      auth_verified_at: Date.now(),
      created_at: Date.now(),
      expires_at: Date.now() + 86_400_000,
    });
    return {
      cookie: `de-seller-session=${token}`,
      csrfToken: csrf(token, config.secret),
    };
  }

  const owner = await createUser("owner@acme.test", "owner");
  const teams = new Teams(db, secret, origin, now);
  return {
    db,
    close: database.close,
    config,
    tenant,
    owner,
    teams,
    now,
    advance,
    createUser,
    createSession,
  };
}

function buildTestFastify() {
  const app = Fastify({ logger: false });
  app.register(cookie);
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply
        .status(err.status)
        .send({ error: err.code, message: err.message });
    }
    if (err instanceof ZodError) {
      return reply
        .status(400)
        .send({ error: "validation_error", issues: err.issues });
    }
    throw err;
  });
  return app;
}

function makeTenantContext(
  db: TenantServices["db"],
  config: TenantServices["config"],
  tenant: Tenant,
): TenantContextFor {
  return () => ({ db, config, tenant }) as TenantServices;
}

test("workspace roles and capabilities enforce least-privilege RBAC matrix", () => {
  assert.deepEqual(workspaceRoles, [
    "owner",
    "admin",
    "release_manager",
    "support",
    "billing",
    "viewer",
  ]);
  for (const role of workspaceRoles) {
    assert.equal(workspaceRoleSchema.parse(role), role);
  }
  assert.equal(workspaceRoleSchema.safeParse("superadmin").success, false);

  const allCapabilities: WorkspaceCapability[] = [
    ...tenantApiKeyScopes,
    "team:manage",
    "owner:only",
  ];
  for (const cap of allCapabilities) {
    assert.equal(roleHasCapability("owner", cap), true);
  }
  for (const cap of allCapabilities) {
    assert.equal(roleHasCapability("admin", cap), cap !== "owner:only");
  }
  assert.deepEqual(roleCapabilities.release_manager, [
    "read",
    "releases:write",
  ]);
  assert.deepEqual(roleCapabilities.support, ["read", "licenses:write"]);
  assert.deepEqual(roleCapabilities.billing, [
    "read",
    "billing:reconcile",
    "data:export",
  ]);
  assert.deepEqual(roleCapabilities.viewer, ["read"]);

  assert.equal(roleHasCapability("release_manager", "releases:write"), true);
  assert.equal(roleHasCapability("release_manager", "licenses:write"), false);
  assert.equal(roleHasCapability("support", "licenses:write"), true);
  assert.equal(roleHasCapability("support", "team:manage"), false);
  assert.equal(roleHasCapability("billing", "billing:reconcile"), true);
  assert.equal(roleHasCapability("billing", "data:export"), true);
  assert.equal(roleHasCapability("billing", "catalog:write"), false);
  assert.equal(roleHasCapability("viewer", "read"), true);
  assert.equal(roleHasCapability("viewer", "releases:write"), false);

  assert.equal(roleHasCapability("unknown", "read"), false);
  assert.equal(roleHasCapability("__proto__", "read"), false);
  assert.equal(roleHasCapability("toString", "read"), false);
});

test("invitations enqueue sealed email, revoke prior pending invites, enforce email/expiry/revocation, and accept into membership", async (t) => {
  const f = await fixture();
  t.after(() => f.close());

  const ownerActor: TeamActor = { userId: f.owner.id, role: "owner" };
  const viewer = await f.createUser("viewer@acme.test", "viewer");
  const viewerActor: TeamActor = { userId: viewer.id, role: "viewer" };
  const admin = await f.createUser("admin@acme.test", "admin");
  const adminActor: TeamActor = { userId: admin.id, role: "admin" };

  // Non-manager cannot invite
  await assert.rejects(
    () =>
      f.teams.inviteMember(f.tenant.id, viewerActor, {
        email: "new@acme.test",
        role: "viewer",
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "role_denied",
  );

  // Admin cannot invite owner
  await assert.rejects(
    () =>
      f.teams.inviteMember(f.tenant.id, adminActor, {
        email: "newowner@acme.test",
        role: "owner",
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "owner_required",
  );

  // Invalid email & expiry checks
  await assert.rejects(
    () =>
      f.teams.inviteMember(f.tenant.id, ownerActor, {
        email: "not-an-email",
        role: "support",
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_email",
  );
  await assert.rejects(
    () =>
      f.teams.inviteMember(f.tenant.id, ownerActor, {
        email: `${"a".repeat(250)}@b.test`,
        role: "support",
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_email",
  );
  for (const badHours of [0, 721, 1.5]) {
    await assert.rejects(
      () =>
        f.teams.inviteMember(f.tenant.id, ownerActor, {
          email: "valid@acme.test",
          role: "support",
          expiresInHours: badHours,
        }),
      (err: unknown) =>
        err instanceof AppError &&
        err.status === 400 &&
        err.code === "invalid_expiry",
    );
  }

  // Already a member
  await assert.rejects(
    () =>
      f.teams.inviteMember(f.tenant.id, ownerActor, {
        email: "VIEWER@acme.test",
        role: "support",
      }),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "already_member",
  );

  // First invite with default expiry (72h)
  const firstInvite = await f.teams.inviteMember(f.tenant.id, ownerActor, {
    email: "  Alice@Acme.Test ",
    role: "release_manager",
  });
  assert.equal(firstInvite.invitation.email, "alice@acme.test");
  assert.equal(firstInvite.invitation.role, "release_manager");
  assert.equal(firstInvite.invitation.expiresAt, f.now() + 72 * 3_600_000);

  // Verify sealed outbox payload
  const outboxRows = await f
    .db("platform_emails")
    .where({ kind: "team_invitation" })
    .orderBy("created_at");
  assert.equal(outboxRows.length, 1);
  const sealedMsg = unseal<Message>(outboxRows[0].payload, secret);
  assert.equal(sealedMsg.to, "alice@acme.test");
  assert.match(sealedMsg.text, new RegExp(firstInvite.inviteToken));
  assert.match(sealedMsg.text, /release_manager/);
  assert.equal(sealedMsg.messageId, `<${outboxRows[0].id}@entitle>`);

  // Re-inviting same email revokes prior pending invitation
  f.advance(1000);
  const secondInvite = await f.teams.inviteMember(f.tenant.id, adminActor, {
    email: "alice@acme.test",
    role: "billing",
    expiresInHours: 24,
  });
  assert.equal(secondInvite.invitation.expiresAt, f.now() + 24 * 3_600_000);

  // Pending invitation for bob (to test expiry + listTeam pending branch)
  const bobInvite = await f.teams.inviteMember(f.tenant.id, ownerActor, {
    email: "bob@acme.test",
    role: "support",
    expiresInHours: 1,
  });

  // Old revoked token fails
  const alice = await f.createUser("alice@acme.test");
  await assert.rejects(
    () => f.teams.acceptInvitation(firstInvite.inviteToken, alice),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_invitation",
  );

  // Missing token fails
  await assert.rejects(
    () => f.teams.acceptInvitation("nonexistent-token", alice),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_invitation",
  );

  // Wrong email fails
  const carol = await f.createUser("carol@acme.test");
  await assert.rejects(
    () => f.teams.acceptInvitation(secondInvite.inviteToken, carol),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "invitation_email_mismatch",
  );

  // Matching email (case-insensitive) succeeds
  const accepted = await f.teams.acceptInvitation(secondInvite.inviteToken, {
    id: alice.id,
    email: "  ALICE@ACME.TEST ",
  });
  assert.deepEqual(accepted, { tenantId: f.tenant.id, role: "billing" });

  // Re-accepting already-accepted token fails
  await assert.rejects(
    () => f.teams.acceptInvitation(secondInvite.inviteToken, alice),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_invitation",
  );

  // listTeam excludes revoked invites, never returns token_hash, includes pending & accepted
  const listed = await f.teams.listTeam(f.tenant.id);
  assert.equal(listed.members.length, 4);
  assert.deepEqual(
    listed.members.map((m) => ({ email: m.email, role: m.role })),
    [
      { email: "owner@acme.test", role: "owner" },
      { email: "viewer@acme.test", role: "viewer" },
      { email: "admin@acme.test", role: "admin" },
      { email: "alice@acme.test", role: "billing" },
    ],
  );
  assert.equal(listed.invitations.length, 2);
  for (const inv of listed.invitations) {
    assert.equal("token_hash" in inv, false);
    assert.equal("tokenHash" in inv, false);
  }
  const listedAliceInv = listed.invitations.find(
    (i) => i.id === secondInvite.invitation.id,
  );
  const listedBobInv = listed.invitations.find(
    (i) => i.id === bobInvite.invitation.id,
  );
  assert.ok(listedAliceInv && listedAliceInv.acceptedAt !== null);
  assert.ok(listedBobInv && listedBobInv.acceptedAt === null);

  // Revoke invitation rules
  await assert.rejects(
    () =>
      f.teams.revokeInvitation(
        f.tenant.id,
        viewerActor,
        bobInvite.invitation.id,
      ),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "role_denied",
  );
  await assert.rejects(
    () => f.teams.revokeInvitation(f.tenant.id, ownerActor, "missing-id"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 404 &&
      err.code === "invitation_not_found",
  );
  // Idempotent on already-accepted and already-revoked invitations
  await f.teams.revokeInvitation(
    f.tenant.id,
    ownerActor,
    secondInvite.invitation.id,
  );
  await f.teams.revokeInvitation(
    f.tenant.id,
    ownerActor,
    firstInvite.invitation.id,
  );

  // Expired invitation fails
  f.advance(2 * 3_600_000);
  const bob = await f.createUser("bob@acme.test");
  await assert.rejects(
    () => f.teams.acceptInvitation(bobInvite.inviteToken, bob),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 400 &&
      err.code === "invalid_invitation",
  );

  // Revoking pending bobInvite succeeds and records audit
  await f.teams.revokeInvitation(
    f.tenant.id,
    adminActor,
    bobInvite.invitation.id,
  );

  // Conflict merge: user invited while not a member, added before accepting, then accepts
  const mergeInvite = await f.teams.inviteMember(f.tenant.id, ownerActor, {
    email: "carol@acme.test",
    role: "owner",
  });
  await f.db("seller_memberships").insert({
    tenant_id: f.tenant.id,
    user_id: carol.id,
    role: "viewer",
    created_at: f.now(),
  });
  const merged = await f.teams.acceptInvitation(mergeInvite.inviteToken, carol);
  assert.deepEqual(merged, { tenantId: f.tenant.id, role: "owner" });
  const carolRow = await f
    .db("seller_memberships")
    .where({ tenant_id: f.tenant.id, user_id: carol.id })
    .first("role");
  assert.equal(carolRow.role, "owner");

  // Verify audit events
  const audits = await f
    .db("audit_events")
    .where({ tenant_id: f.tenant.id })
    .pluck("action");
  assert.ok(audits.includes("team.member_invited"));
  assert.ok(audits.includes("team.invitation_accepted"));
  assert.ok(audits.includes("team.invitation_revoked"));
});

test("role updates and member removal enforce owner_required, last-owner invariant, and self-removal", async (t) => {
  const f = await fixture();
  t.after(() => f.close());

  const admin = await f.createUser("admin@acme.test", "admin");
  const viewer = await f.createUser("viewer@acme.test", "viewer");
  const support = await f.createUser("support@acme.test", "support");

  const ownerActor: TeamActor = { userId: f.owner.id, role: "owner" };
  const adminActor: TeamActor = { userId: admin.id, role: "admin" };
  const viewerActor: TeamActor = { userId: viewer.id, role: "viewer" };

  // Non-manager cannot update roles
  await assert.rejects(
    () => f.teams.updateMemberRole(f.tenant.id, viewerActor, support.id, "billing"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "role_denied",
  );

  // Missing member on update
  await assert.rejects(
    () => f.teams.updateMemberRole(f.tenant.id, ownerActor, "missing", "admin"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 404 &&
      err.code === "member_not_found",
  );

  // Admin cannot promote to owner or demote an owner
  await assert.rejects(
    () => f.teams.updateMemberRole(f.tenant.id, adminActor, viewer.id, "owner"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "owner_required",
  );
  await assert.rejects(
    () => f.teams.updateMemberRole(f.tenant.id, adminActor, f.owner.id, "admin"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "owner_required",
  );

  // Admin can update non-owner roles
  const updated = await f.teams.updateMemberRole(
    f.tenant.id,
    adminActor,
    support.id,
    "release_manager",
  );
  assert.deepEqual(updated, { userId: support.id, role: "release_manager" });

  // Owner keeping role as owner is allowed
  const kept = await f.teams.updateMemberRole(
    f.tenant.id,
    ownerActor,
    f.owner.id,
    "owner",
  );
  assert.deepEqual(kept, { userId: f.owner.id, role: "owner" });

  // Last-owner invariant on demote
  await assert.rejects(
    () => f.teams.updateMemberRole(f.tenant.id, ownerActor, f.owner.id, "admin"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "last_owner_required",
  );

  // Last-owner invariant on remove
  await assert.rejects(
    () => f.teams.removeMember(f.tenant.id, ownerActor, f.owner.id),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "last_owner_required",
  );

  // Admin cannot remove owner
  await assert.rejects(
    () => f.teams.removeMember(f.tenant.id, adminActor, f.owner.id),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "owner_required",
  );

  // Non-manager cannot remove someone else
  await assert.rejects(
    () => f.teams.removeMember(f.tenant.id, viewerActor, support.id),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "role_denied",
  );

  // Missing member on remove
  await assert.rejects(
    () => f.teams.removeMember(f.tenant.id, ownerActor, "missing"),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 404 &&
      err.code === "member_not_found",
  );

  // Owner promotes admin to owner -> now 2 owners -> can demote original owner or remove second owner
  await f.teams.updateMemberRole(f.tenant.id, ownerActor, admin.id, "owner");
  const adminAsOwner: TeamActor = { userId: admin.id, role: "owner" };
  await f.teams.updateMemberRole(f.tenant.id, adminAsOwner, f.owner.id, "admin");
  // Promote back and remove second owner
  await f.teams.updateMemberRole(f.tenant.id, adminAsOwner, f.owner.id, "owner");
  const removedOwner = await f.teams.removeMember(
    f.tenant.id,
    ownerActor,
    admin.id,
  );
  assert.deepEqual(removedOwner, { ok: true });

  // Viewer self-removal succeeds
  const selfRemoved = await f.teams.removeMember(
    f.tenant.id,
    viewerActor,
    viewer.id,
  );
  assert.deepEqual(selfRemoved, { ok: true });

  // Verify audit trail
  const audits = await f
    .db("audit_events")
    .where({ tenant_id: f.tenant.id })
    .pluck("action");
  assert.ok(audits.includes("team.role_updated"));
  assert.ok(audits.includes("team.member_removed"));
});

test("HTTP teamSellerRoutes (with PlatformAuth) and teamPlatformRoutes never expose inviteToken and enforce RBAC", async (t) => {
  const f = await fixture();
  t.after(() => f.close());

  const auth = new PlatformAuth(f.db, f.config);
  const defaultTeams = new Teams(f.db, f.config.secret, f.config.origin);
  const app = buildTestFastify();
  t.after(() => app.close());

  const context = makeTenantContext(f.db, f.config, f.tenant);
  await teamSellerRoutes(app, context, auth);
  await teamPlatformRoutes(app, defaultTeams, (req, mutation) =>
    auth.seller(req, mutation),
  );

  const ownerSession = await f.createSession(f.owner.id);
  const viewer = await f.createUser("viewer@acme.test", "viewer");
  const viewerSession = await f.createSession(viewer.id);
  const outsider = await f.createUser("outsider@acme.test");
  const outsiderSession = await f.createSession(outsider.id);

  // Non-member denied via defaultWorkspaceActorResolver
  const outsiderRes = await app.inject({
    method: "GET",
    url: "/team",
    headers: { cookie: outsiderSession.cookie },
  });
  assert.equal(outsiderRes.statusCode, 403);
  assert.equal(outsiderRes.json().error, "tenant_denied");

  // Viewer can GET /team
  const viewerListRes = await app.inject({
    method: "GET",
    url: "/team",
    headers: { cookie: viewerSession.cookie },
  });
  assert.equal(viewerListRes.statusCode, 200);
  assert.equal(viewerListRes.json().members.length, 2);

  // Viewer cannot invite
  const viewerInviteRes = await app.inject({
    method: "POST",
    url: "/team/invitations",
    headers: {
      cookie: viewerSession.cookie,
      origin,
      "x-csrf-token": viewerSession.csrfToken,
    },
    payload: { email: "newbie@acme.test", role: "support" },
  });
  assert.equal(viewerInviteRes.statusCode, 403);
  assert.equal(viewerInviteRes.json().error, "role_denied");

  // Owner invites outsider -> response has invitation and NEVER exposes inviteToken
  const inviteRes = await app.inject({
    method: "POST",
    url: "/team/invitations",
    headers: {
      cookie: ownerSession.cookie,
      origin,
      "x-csrf-token": ownerSession.csrfToken,
    },
    payload: { email: "outsider@acme.test", role: "support", expiresInHours: 48 },
  });
  assert.equal(inviteRes.statusCode, 200);
  const inviteBody = inviteRes.json();
  assert.equal(inviteBody.invitation.email, "outsider@acme.test");
  assert.equal(inviteBody.invitation.role, "support");
  assert.equal("inviteToken" in inviteBody, false);
  assert.equal("token" in inviteBody.invitation, false);
  assert.equal("token_hash" in inviteBody.invitation, false);

  // Extract token from sealed outbox email and accept via platform endpoint
  const emailRow = await f
    .db("platform_emails")
    .where({ kind: "team_invitation" })
    .first();
  const message = unseal<Message>(emailRow.payload, f.config.secret);
  const match = /#team-invite=([A-Za-z0-9_-]+)/.exec(message.text);
  assert.ok(match?.[1]);
  const rawToken = match[1];

  const acceptRes = await app.inject({
    method: "POST",
    url: "/api/v1/platform/invitations/accept",
    headers: {
      cookie: outsiderSession.cookie,
      origin,
      "x-csrf-token": outsiderSession.csrfToken,
    },
    payload: { token: rawToken },
  });
  assert.equal(acceptRes.statusCode, 200);
  assert.deepEqual(acceptRes.json(), {
    tenantId: f.tenant.id,
    role: "support",
  });

  // Owner creates another invitation and revokes it via DELETE /team/invitations/:id
  const invite2Res = await app.inject({
    method: "POST",
    url: "/team/invitations",
    headers: {
      cookie: ownerSession.cookie,
      origin,
      "x-csrf-token": ownerSession.csrfToken,
    },
    payload: { email: "temp@acme.test", role: "viewer" },
  });
  assert.equal(invite2Res.statusCode, 200);
  const invite2Id = invite2Res.json().invitation.id as string;

  const revokeRes = await app.inject({
    method: "DELETE",
    url: `/team/invitations/${invite2Id}`,
    headers: {
      cookie: ownerSession.cookie,
      origin,
      "x-csrf-token": ownerSession.csrfToken,
    },
  });
  assert.equal(revokeRes.statusCode, 200);
  assert.deepEqual(revokeRes.json(), { ok: true });

  // Owner updates outsider's role via PATCH /team/members/:userId
  const patchRes = await app.inject({
    method: "PATCH",
    url: `/team/members/${outsider.id}`,
    headers: {
      cookie: ownerSession.cookie,
      origin,
      "x-csrf-token": ownerSession.csrfToken,
    },
    payload: { role: "billing" },
  });
  assert.equal(patchRes.statusCode, 200);
  assert.deepEqual(patchRes.json(), {
    member: { userId: outsider.id, role: "billing" },
  });

  // Viewer self-removes via DELETE /team/members/:userId
  const removeRes = await app.inject({
    method: "DELETE",
    url: `/team/members/${viewer.id}`,
    headers: {
      cookie: viewerSession.cookie,
      origin,
      "x-csrf-token": viewerSession.csrfToken,
    },
  });
  assert.equal(removeRes.statusCode, 200);
  assert.deepEqual(removeRes.json(), { ok: true });
});

test("teamSellerRoutes accepts a custom WorkspaceActorResolver and enforces read capability on GET /team", async (t) => {
  const f = await fixture();
  t.after(() => f.close());

  const app = buildTestFastify();
  t.after(() => app.close());

  const context = makeTenantContext(f.db, f.config, f.tenant);
  const customResolver: WorkspaceActorResolver = async (req) => ({
    userId: f.owner.id,
    role: req.headers["x-test-role"] as WorkspaceRole,
  });
  await teamSellerRoutes(app, context, customResolver);

  const okRes = await app.inject({
    method: "GET",
    url: "/team",
    headers: { "x-test-role": "viewer" },
  });
  assert.equal(okRes.statusCode, 200);

  const deniedRes = await app.inject({
    method: "GET",
    url: "/team",
    headers: { "x-test-role": "invalid_role" },
  });
  assert.equal(deniedRes.statusCode, 403);
  assert.equal(deniedRes.json().error, "role_denied");
});

test("Teams enforces live DB role inside lock(tx,'auth'), sole-owner invite protection, tenant availability, and appBasePath", async (t) => {
  const f = await fixture();
  t.after(() => f.close());

  const admin = await f.createUser("admin-race@acme.test", "admin");
  const support = await f.createUser("support-race@acme.test", "support");

  // Respect appBasePath in invitation URL
  const prefixedTeams = new Teams(f.db, secret, origin, f.now, "/app");
  const { invitation: prefixedInvite } = await prefixedTeams.inviteMember(
    f.tenant.id,
    { userId: f.owner.id, role: "owner" },
    { email: "prefixed@acme.test", role: "viewer" },
  );
  const emailRow = await f.db("platform_emails")
    .where({ kind: "team_invitation" })
    .orderBy("created_at", "desc")
    .first();
  const decoded = unseal<Message>(emailRow.payload, secret);
  assert.ok(decoded.text.includes("https://entitle.example/app/seller#team-invite="));
  await prefixedTeams.revokeInvitation(
    f.tenant.id,
    { userId: f.owner.id, role: "owner" },
    prefixedInvite.id,
  );

  // TOCTOU protection: stale actor role rejected inside transaction when concurrently demoted/removed
  await f.db("seller_memberships")
    .where({ tenant_id: f.tenant.id, user_id: admin.id })
    .update({ role: "viewer" });
  await assert.rejects(
    () =>
      f.teams.inviteMember(
        f.tenant.id,
        { userId: admin.id, role: "admin" },
        { email: "raced@acme.test", role: "viewer" },
      ),
    (err: unknown) =>
      err instanceof AppError && err.status === 403 && err.code === "role_denied",
  );
  await assert.rejects(
    () =>
      f.teams.revokeInvitation(
        f.tenant.id,
        { userId: admin.id, role: "admin" },
        prefixedInvite.id,
      ),
    (err: unknown) =>
      err instanceof AppError && err.status === 403 && err.code === "role_denied",
  );
  await assert.rejects(
    () =>
      f.teams.updateMemberRole(
        f.tenant.id,
        { userId: admin.id, role: "admin" },
        support.id,
        "viewer",
      ),
    (err: unknown) =>
      err instanceof AppError && err.status === 403 && err.code === "role_denied",
  );
  await assert.rejects(
    () =>
      f.teams.removeMember(
        f.tenant.id,
        { userId: admin.id, role: "admin" },
        support.id,
      ),
    (err: unknown) =>
      err instanceof AppError && err.status === 403 && err.code === "role_denied",
  );

  // Removed actor gets 403 tenant_denied inside transaction
  await f.db("seller_memberships")
    .where({ tenant_id: f.tenant.id, user_id: admin.id })
    .delete();
  await assert.rejects(
    () =>
      f.teams.inviteMember(
        f.tenant.id,
        { userId: admin.id, role: "admin" },
        { email: "raced2@acme.test", role: "viewer" },
      ),
    (err: unknown) =>
      err instanceof AppError && err.status === 403 && err.code === "tenant_denied",
  );

  // Sole owner accepting an older non-owner invitation cannot demote themselves
  const ownerSelfToken = `tok_owner_self_${randomUUID()}`;
  await f.db("seller_invitations").insert({
    id: randomUUID(),
    tenant_id: f.tenant.id,
    email: f.owner.email,
    role: "viewer",
    token_hash: hash(ownerSelfToken),
    invited_by: f.owner.id,
    expires_at: f.now() + 3600_000,
    accepted_at: null,
    revoked_at: null,
    created_at: f.now(),
  });
  await assert.rejects(
    () => f.teams.acceptInvitation(ownerSelfToken, f.owner),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 409 &&
      err.code === "last_owner_required",
  );

  // Suspended or archived workspace rejects invitation acceptance
  const { inviteToken: suspendedTok } = await f.teams.inviteMember(
    f.tenant.id,
    { userId: f.owner.id, role: "owner" },
    { email: "suspended-invite@acme.test", role: "viewer" },
  );
  const suspendedInvitee = await f.createUser("suspended-invite@acme.test");
  await f.db("tenants").where({ id: f.tenant.id }).update({ suspended: 1 });
  await assert.rejects(
    () => f.teams.acceptInvitation(suspendedTok, suspendedInvitee),
    (err: unknown) =>
      err instanceof AppError &&
      err.status === 403 &&
      err.code === "tenant_unavailable",
  );
  await f.db("tenants").where({ id: f.tenant.id }).update({ suspended: 0 });
});
