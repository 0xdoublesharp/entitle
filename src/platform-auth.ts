import { appUrl } from "../packages/shared/app-path.ts";
import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Config } from "./config.ts";
import type { DB, Job, Tenant, Tx } from "./db.ts";
import { lock } from "./db.ts";
import { csrf, equal, hash, random, seal, unseal } from "./crypto.ts";
import { check } from "./errors.ts";
import type { Mailer, Message } from "./email.ts";
import { runQueue, DeferredJob } from "./queue.ts";
import { tenantApiKeyScopes } from "./tenants.ts";
import { signInEmail } from "./sign-in-email.ts";
import {
  consumeCapabilityProof,
  type privilegedPurposes,
} from "./auth-policy.ts";
import { OidcPublishing } from "./oidc-publishing.ts";
import { roleHasCapability, type WorkspaceCapability } from "./teams.ts";
import type { ReleaseChannel } from "./release-channels.ts";

/** Seller email sign-in links stay valid for fifteen minutes. */
const loginLinkTtlMs = 900000;

export interface SellerUser {
  email_login_disabled?: number;
  security_generation?: number;
  recovered_ordinary?: number;
  privileged_suspended?: number;
  id: string;
  email: string;
  verified_at: number | null;
  created_at: number;
}
export interface SellerSession {
  user: SellerUser;
  csrfToken: string;
  sessionHash: string;
}

export class PlatformAuth {
  db: DB;
  config: Config;
  cookieName: string;
  preauthCookieName: string;
  oidc: OidcPublishing;
  readonly oidcActors = new WeakMap<FastifyRequest, string>();
  constructor(db: DB, config: Config, oidcFetch?: typeof fetch) {
    this.db = db;
    this.config = config;
    this.oidc = new OidcPublishing(db, config, oidcFetch);
    this.cookieName = config.production
      ? "__Host-de-seller-session"
      : "de-seller-session";
    this.preauthCookieName = config.production
      ? "__Host-de-seller-preauth"
      : "de-seller-preauth";
  }
  async request(email: string, req: FastifyRequest, reply: FastifyReply) {
    this.origin(req);
    email = email.trim().toLowerCase();
    const supplied = req.cookies[this.preauthCookieName];
    const browser =
      typeof supplied === "string" && /^[A-Za-z0-9_-]{43}$/.test(supplied)
        ? supplied
        : random();
    // Set the binding cookie on every same-origin request, before any account
    // lookup, so its presence never reveals whether an account exists, is
    // disabled, is not the standalone owner, or was rate limited.
    reply.setCookie(this.preauthCookieName, browser, {
      path: "/",
      httpOnly: true,
      secure: this.config.production,
      sameSite: "lax",
      maxAge: 86400,
    });
    if (
      this.config.deploymentMode === "standalone" &&
      email !== this.config.standaloneOwnerEmail
    )
      return;
    check(
      email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),
      400,
      "invalid_email",
      "Enter a valid email address.",
    );
    await this.db.transaction(async (tx) => {
      await lock(tx, "auth");
      const now = Date.now();
      let user = await tx<SellerUser>("seller_users").where({ email }).first();
      if (user?.email_login_disabled) return;
      if (!user) {
        // All accounts start unverified; later verification must not free a creation slot.
        const signups = await tx("seller_users")
          .where("created_at", ">", now - 3600000)
          .count({ total: "id" })
          .first();
        if (
          Number(signups!.total) >= (this.config.maxSellerSignupsPerHour ?? 500)
        )
          return;
        user = {
          id: randomUUID(),
          email,
          verified_at: null,
          created_at: Date.now(),
        };
        await tx("seller_users").insert(user);
      }
      const browserHash = hash(browser);
      const recent = await tx("seller_login_tokens")
        .where({ user_id: user.id, browser_hash: browserHash })
        .andWhere("created_at", ">", now - 60000)
        .first();
      const daily = await tx("seller_login_tokens")
        .where({ user_id: user.id, browser_hash: browserHash })
        .andWhere("created_at", ">", now - 86400000)
        .count({ total: "id" })
        .first();
      const addressDaily = await tx("seller_login_tokens")
        .where({ user_id: user.id })
        .andWhere("created_at", ">", now - 86400000)
        .count({ total: "id" })
        .first();
      if (
        recent ||
        Number(daily!.total) >= 10 ||
        // Sign-in links draw on their own daily SMTP budget; this cap keeps one
        // address from exhausting it for everyone else.
        Number(addressDaily!.total) >= 30
      )
        return;
      const token = random();
      const id = randomUUID();
      await tx("seller_login_tokens").insert({
        id: hash(token),
        user_id: user.id,
        expires_at: now + loginLinkTtlMs,
        browser_hash: browserHash,
        created_at: now,
      });
      await tx("platform_emails").insert({
        id,
        kind: "seller_login",
        created_at: Date.now(),
        payload: seal(
          {
            ...signInEmail(
              email,
              appUrl(this.config, `/seller#seller-login=${token}`),
              "seller",
            ),
            messageId: `<${id}@entitle>`,
          },
          this.config.secret,
        ),
      });
    });
  }
  origin(req: FastifyRequest) {
    check(
      req.headers.origin === this.config.origin,
      403,
      "origin_denied",
      "A same-origin request is required.",
    );
  }
  async consume(token: string, req: FastifyRequest, reply: FastifyReply) {
    this.origin(req);
    const session = random();
    await this.db.transaction(async (tx) => {
      await lock(tx, "auth");
      const link = await tx("seller_login_tokens")
        .where({ id: hash(token), used: 0 })
        .andWhere("expires_at", ">", Date.now())
        .first();
      check(
        link &&
          typeof req.cookies[this.preauthCookieName] === "string" &&
          !!link.browser_hash &&
          equal(link.browser_hash, hash(req.cookies[this.preauthCookieName]!)),
        401,
        "invalid_login",
        "Login link is invalid, expired, or already used.",
      );
      const loginUser = await tx<SellerUser>("seller_users")
        .where({ id: link.user_id })
        .first();
      check(
        loginUser && !loginUser.email_login_disabled,
        401,
        "invalid_login",
        "Email-link sign-in is unavailable for this account.",
      );
      if (this.config.deploymentMode === "standalone") {
        const owner = await tx<SellerUser>("seller_users")
          .where({ id: link.user_id })
          .first();
        check(
          owner?.email === this.config.standaloneOwnerEmail &&
            !!this.config.standaloneOwnerEmail,
          401,
          "invalid_login",
          "Login link is invalid, expired, or already used.",
        );
        await tx("seller_memberships")
          .insert({
            tenant_id: "primary",
            user_id: link.user_id,
            role: "owner",
            created_at: Date.now(),
          })
          .onConflict(["tenant_id", "user_id"])
          .ignore();
      }
      await tx("seller_login_tokens")
        .where({ id: link.id })
        .update({ used: 1 });
      await tx("seller_users")
        .where({ id: link.user_id })
        .whereNull("verified_at")
        .update({ verified_at: Date.now() });
      await tx("seller_sessions").insert({
        id: hash(session),
        user_id: link.user_id,
        auth_method: "email",
        auth_generation: Number(loginUser.security_generation),
        auth_verified_at: Date.now(),
        created_at: Date.now(),
        expires_at: Date.now() + 7 * 86400000,
      });
      await tx("audit_events").insert({
        id: randomUUID(),
        tenant_id: null,
        actor_type: "seller",
        actor_id: link.user_id,
        action: "seller.login",
        details: "{}",
        created_at: Date.now(),
      });
    });
    reply.setCookie(this.cookieName, session, {
      path: "/",
      httpOnly: true,
      secure: this.config.production,
      sameSite: "lax",
      maxAge: 7 * 86400,
    });
  }
  async seller(
    req: FastifyRequest,
    mutation = true,
    allowRecovery = false,
  ): Promise<SellerSession> {
    const token = req.cookies[this.cookieName];
    check(
      token,
      401,
      "seller_login_required",
      "Sign in as a seller to continue.",
    );
    const session = await this.db("seller_sessions")
      .where({ id: hash(token) })
      .andWhere("expires_at", ">", Date.now())
      .first();
    check(
      session,
      401,
      "seller_login_required",
      "Your seller session has expired. Sign in again.",
    );
    const csrfToken = csrf(token, this.config.secret);
    if (mutation) {
      this.origin(req);
      check(
        typeof req.headers["x-csrf-token"] === "string" &&
          equal(req.headers["x-csrf-token"], csrfToken),
        403,
        "csrf_denied",
        "CSRF token is missing or invalid.",
      );
    }
    const user = await this.db<SellerUser>("seller_users")
      .where({ id: session.user_id })
      .whereNotNull("verified_at")
      .first();
    check(
      user &&
        (this.config.deploymentMode !== "standalone" ||
          user.email === this.config.standaloneOwnerEmail),
      401,
      "seller_login_required",
      "Verify your email and sign in again.",
    );
    check(
      Number(session.auth_generation) === Number(user.security_generation),
      401,
      "seller_login_required",
      "Sign in again.",
    );
    check(
      allowRecovery || !session.recovery_id,
      403,
      "recovery_restricted",
      "Complete account recovery before continuing.",
    );
    return { user, csrfToken, sessionHash: session.id as string };
  }
  async capabilityAuthorization(
    req: FastifyRequest,
    purpose: (typeof privilegedPurposes)[number],
    consume = true,
  ) {
    const session = await this.seller(req, true);
    const proof = req.headers["x-account-verification"];
    check(
      typeof proof === "string" && proof.length <= 200,
      403,
      "reauth_required",
      this.config.privilegedAuthPolicy === "passkey"
        ? "Fresh passkey or security-key verification is required."
        : "Fresh hardware verification is required.",
    );
    return async (tx: Tx, commit = true) => {
      await lock(tx, "auth");
      await consumeCapabilityProof(
        tx,
        session,
        proof,
        { action: "account.privileged", purpose, path: req.url.split("?")[0]! },
        this.config.secret,
        consume && commit,
        this.config.privilegedAuthPolicy,
      );
    };
  }
  async publicationAuthorization(
    req: FastifyRequest,
    tenantId: string,
    channel?: ReleaseChannel,
  ) {
    if (req.headers.authorization === undefined) {
      const authorize = await this.capabilityAuthorization(
        req,
        "release_publish",
      );
      return async (tx: Tx, commit = true) => {
        await lock(tx, "auth");
        const token = req.cookies[this.cookieName];
        const session =
          token &&
          (await tx("seller_sessions")
            .where({ id: hash(token) })
            .first());
        const membership =
          session &&
          (await tx("seller_memberships")
            .where({
              tenant_id: tenantId,
              user_id: session.user_id,
            })
            .first());
        check(
          membership && roleHasCapability(membership.role, "releases:write"),
          403,
          "tenant_denied",
          "You do not own this workspace.",
        );
        await authorize(tx, commit);
      };
    }
    if (req.headers.authorization.startsWith("Bearer DE-CI-")) {
      const token = req.headers.authorization.slice(7);
      const { product } = req.params as { product: string };
      return async (tx: Tx) => {
        await lock(tx, "auth");
        await this.oidc.authorize(tx, token, tenantId, product, channel);
      };
    }
    const keyHash = hash(req.headers.authorization.slice(7));
    return async (tx: Tx) => {
      // Revocation takes the same lock. Keep it until the publication commits,
      // acquiring it before publication's schema and tenant-row locks.
      await lock(tx, "auth");
      const key = await tx("tenant_api_keys")
        .where({ tenant_id: tenantId, key_hash: keyHash })
        .whereNull("revoked_at")
        .andWhere("expires_at", ">", Date.now())
        .first();
      check(key, 403, "tenant_denied", "Tenant credentials are invalid.");
      let scopes: unknown;
      try {
        scopes = JSON.parse(key.scopes as string);
      } catch {
        scopes = [];
      }
      check(
        Array.isArray(scopes) && scopes.includes("releases:write"),
        403,
        "scope_denied",
        "This API key does not permit that operation.",
      );
    };
  }
  async tenant(
    req: FastifyRequest,
    slug: string,
    mutation = true,
    allowApiKey = false,
    requiredScope?: string,
  ): Promise<Tenant> {
    const tenant = await this.db<Tenant>("tenants").where({ slug }).first();
    check(tenant, 404, "tenant_not_found", "Tenant was not found.");
    if (req.headers.authorization !== undefined) {
      check(
        allowApiKey,
        401,
        "seller_login_required",
        "An interactive seller session is required.",
      );
      check(
        requiredScope &&
          tenantApiKeyScopes.includes(
            requiredScope as (typeof tenantApiKeyScopes)[number],
          ),
        403,
        "scope_required",
        "An explicit tenant API key scope is required.",
      );
      const header = req.headers.authorization;
      if (header.startsWith("Bearer DE-CI-")) {
        const route = req.routeOptions.url!;
        check(
          req.method === "POST" &&
            (route.endsWith("/releases/:product/:version") ||
              route.endsWith("/assets/:product/:version")),
          403,
          "scope_denied",
          "CI credentials permit publishing only.",
        );
        const { product } = req.params as { product: string };
        this.oidcActors.set(
          req,
          await this.oidc.authorize(
            this.db,
            header.slice(7),
            tenant.id,
            product,
          ),
        );
        return tenant;
      }
      check(
        header.startsWith("Bearer DE-TK-"),
        403,
        "tenant_denied",
        "Tenant credentials are invalid.",
      );
      const key = await this.db("tenant_api_keys")
        .where({ tenant_id: tenant.id, key_hash: hash(header.slice(7)) })
        .whereNull("revoked_at")
        .andWhere("expires_at", ">", Date.now())
        .first();
      check(key, 403, "tenant_denied", "Tenant credentials are invalid.");
      let scopes: unknown;
      try {
        scopes = JSON.parse(key.scopes as string);
      } catch {
        scopes = [];
      }
      check(
        Array.isArray(scopes) && scopes.includes(requiredScope),
        403,
        "scope_denied",
        "This API key does not permit that operation.",
      );
      await this.db("tenant_api_keys")
        .where({ id: key.id, tenant_id: tenant.id })
        .update({ last_used_at: Date.now() });
    } else {
      const { user } = await this.seller(req, mutation);
      const membership = await this.db("seller_memberships")
        .where({ tenant_id: tenant.id, user_id: user.id })
        .first();
      check(membership, 403, "tenant_denied", "You do not own this tenant.");
      const needed = (requiredScope ?? "owner:only") as WorkspaceCapability;
      check(
        roleHasCapability(membership.role, needed),
        403,
        "role_denied",
        "Your workspace role does not permit that operation.",
      );
    }
    return tenant;
  }
}

export class PlatformOutbox {
  db: DB;
  secret: string;
  mailer: Mailer;
  dailyLimit: number;
  constructor(db: DB, secret: string, mailer: Mailer, dailyLimit = 1000) {
    this.db = db;
    this.secret = secret;
    this.mailer = mailer;
    this.dailyLimit = dailyLimit;
  }
  message(job: Job): Message {
    return unseal<Message>(job.payload, this.secret);
  }
  async run() {
    await runQueue(this.db, "platform_emails", async (job) => {
      const current = await this.db<Job>("platform_emails")
        .where({ id: job.id })
        .first();
      if (current?.state === "canceled") return;
      const login = job.kind === "seller_login";
      if (login && Number(job.created_at) + loginLinkTtlMs <= Date.now()) {
        // The link inside has expired; drop it without spending SMTP budget.
        await this.db("platform_emails")
          .where({ id: job.id, lease_owner: job.lease_owner, state: "running" })
          .update({
            state: "canceled",
            payload: "",
            lease_until: 0,
            lease_owner: null,
          });
        return;
      }
      // Reserve attempts before SMTP. Failures consume budget; deferral preserves credentials.
      // Unauthenticated sign-in requests have a separate budget so they cannot
      // starve recovery, verification, and account-security mail.
      const day = Math.floor(Date.now() / 86400000),
        id = `platform:${login ? "login-email" : "email"}-budget:${day}`;
      const allowed = await this.db.transaction(async (tx) => {
        await tx("locks").insert({ id, version: 0 }).onConflict("id").ignore();
        return tx("locks")
          .where({ id })
          .andWhere("version", "<", this.dailyLimit)
          .increment("version", 1);
      });
      if (!allowed) throw new DeferredJob((day + 1) * 86400000);
      await this.mailer.send(this.message(job));
    });
  }
}
