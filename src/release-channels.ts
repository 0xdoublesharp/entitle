import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import semver from "semver";
import { z } from "zod";
import { bearer } from "./auth.ts";
import { recordBusinessEvent } from "./business-events.ts";
import { lock, type DB, type Release, type Tx } from "./db.ts";
import { check } from "./errors.ts";
import type { TenantContextFor } from "./tenant-api.ts";

const rateLimit = (max: number) => ({
  rateLimit: { max, timeWindow: "1 minute" },
});

export const releaseChannels = [
  "mainline",
  "beta",
  "dev",
  "nightly",
  "lts",
] as const;
export type ReleaseChannel = (typeof releaseChannels)[number];
export const releaseChannelSchema = z.enum(releaseChannels);

const slugSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(100);
const semverSchema = z
  .string()
  .max(60)
  .refine((value) => semver.valid(value) === value);

export function validateVersionForChannel(
  version: string,
  channel: ReleaseChannel,
): void {
  const stableOnly = channel === "mainline" || channel === "lts";
  check(
    semver.valid(version) === version &&
      (!stableOnly || semver.prerelease(version) === null),
    400,
    "invalid_version",
    "Release version must be valid semantic versioning for this channel.",
  );
}

export function validateRolloutPercent(rolloutPercent: number): void {
  check(
    Number.isInteger(rolloutPercent) &&
      rolloutPercent >= 0 &&
      rolloutPercent <= 100,
    400,
    "invalid_rollout",
    "Rollout percentage must be an integer between 0 and 100.",
  );
}

export function rolloutEligible(
  installationId: string | undefined,
  releaseId: string,
  rolloutPercent: number,
  rolloutPaused: number,
): boolean {
  if (rolloutPaused !== 0 || rolloutPercent <= 0) return false;
  if (rolloutPercent >= 100) return true;
  // Account downloads have no installation to assign to a staged rollout.
  if (installationId === undefined) return false;
  const digest = createHash("sha256")
    .update(`${installationId}:${releaseId}`)
    .digest();
  return digest.readUInt32BE(0) % 100 < rolloutPercent;
}

export interface RolloutUpdateInput {
  rolloutPercent?: number | undefined;
  rolloutPaused?: boolean | undefined;
  channel?: ReleaseChannel | undefined;
}

export interface InstallReportInput {
  releaseId: string;
  installationId: string;
  installationRowId?: string | undefined;
  status: "succeeded" | "failed";
  fromVersion?: string | undefined;
  errorCode?: string | undefined;
  autoPauseThreshold?:
    | {
        minReports: number;
        maxFailureRate: number;
      }
    | undefined;
}

export interface AdoptionSummary {
  totalActiveInstallations: number;
  byChannel: Record<string, number>;
  byVersion: Record<string, number>;
  releases: Array<{
    releaseId: string;
    productId: string;
    version: string;
    channel: string;
    rolloutPercent: number;
    rolloutPaused: boolean;
    withdrawn: boolean;
    succeeded: number;
    failed: number;
    failureRate: number;
  }>;
}

export class ReleaseChannelService {
  readonly db: DB;
  readonly tenantId: string;

  constructor(db: DB, tenantId: string) {
    this.db = db;
    this.tenantId = tenantId;
  }

  async updateRollout(
    releaseId: string,
    input: RolloutUpdateInput,
  ): Promise<Release> {
    if (input.rolloutPercent !== undefined)
      validateRolloutPercent(input.rolloutPercent);
    const channel =
      input.channel === undefined
        ? undefined
        : releaseChannelSchema.parse(input.channel);
    return this.db.transaction(async (tx) => {
      await lock(tx, "schema", this.tenantId);
      const release = await tx<Release>("releases")
        .where({ tenant_id: this.tenantId, id: releaseId })
        .first();
      check(release, 404, "not_found", "Release not found.");
      if (channel !== undefined)
        validateVersionForChannel(release.version, channel);
      const patch: Partial<
        Pick<Release, "channel" | "rollout_percent" | "rollout_paused">
      > = {};
      if (input.rolloutPercent !== undefined)
        patch.rollout_percent = input.rolloutPercent;
      if (input.rolloutPaused !== undefined)
        patch.rollout_paused = input.rolloutPaused ? 1 : 0;
      if (channel !== undefined) patch.channel = channel;
      check(
        Object.keys(patch).length > 0,
        400,
        "invalid_rollout",
        "Provide at least one rollout field to update.",
      );
      await tx("releases")
        .where({ tenant_id: this.tenantId, id: releaseId })
        .update(patch);
      return { ...release, ...patch };
    });
  }

  async recordInstallReport(
    input: InstallReportInput,
  ): Promise<{ reportId: string; autoPaused: boolean }> {
    const reportId = randomUUID();
    return this.db.transaction(async (tx) => {
      await lock(tx, "schema", this.tenantId);
      const release = await tx<Release>("releases")
        .where({ tenant_id: this.tenantId, id: input.releaseId })
        .first();
      check(release, 404, "not_found", "Release not found.");
      const scope = {
        tenant_id: this.tenantId,
        release_id: release.id,
        installation_id: input.installationId,
      };
      // The tenant lock serializes these writes. Keep each installation's
      // timestamps increasing even for retries in one tick or after clock skew.
      const prevQuery = tx("release_install_reports").where({
        tenant_id: this.tenantId,
        release_id: release.id,
      });
      if (input.installationRowId !== undefined)
        prevQuery.andWhere({ installation_row_id: input.installationRowId });
      else
        prevQuery
          .andWhere({ installation_id: input.installationId })
          .whereNull("installation_row_id");
      const previous = await prevQuery
        .orderBy("reported_at", "desc")
        .first<{ reported_at: number }>("reported_at");
      const now = Date.now();
      await tx("release_install_reports").insert({
        id: reportId,
        ...scope,
        installation_row_id: input.installationRowId ?? null,
        status: input.status,
        from_version: input.fromVersion ?? null,
        error_code: input.errorCode ?? null,
        reported_at: previous
          ? Math.max(now, Number(previous.reported_at) + 1)
          : now,
      });
      const telemetry = await tx("integration_telemetry")
        .where({ tenant_id: this.tenantId, product_id: release.product_id })
        .first<{ first_install_report_at: number | null }>(
          "first_install_report_at",
        );
      if (!telemetry) {
        await tx("integration_telemetry").insert({
          tenant_id: this.tenantId,
          product_id: release.product_id,
          first_install_report_at: now,
          last_event_at: now,
        });
      } else {
        await tx("integration_telemetry")
          .where({ tenant_id: this.tenantId, product_id: release.product_id })
          .update({
            first_install_report_at: telemetry.first_install_report_at ?? now,
            last_event_at: now,
          });
      }
      if (input.status === "succeeded") {
        const targetInstallations = tx("installations").where({
          tenant_id: this.tenantId,
          active: 1,
        });
        if (input.installationRowId !== undefined) {
          targetInstallations.andWhere({ id: input.installationRowId });
        } else {
          targetInstallations
            .andWhere({ installation_id: input.installationId })
            .whereIn(
              "license_id",
              tx("licenses").select("id").where({
                tenant_id: this.tenantId,
                product_id: release.product_id,
              }),
            );
        }
        await targetInstallations.update({ current_version: release.version });
      }
      let autoPaused = false;
      // A success only needs to trigger a pause when it first completes the
      // minimum sample. Later successes must respect a seller's manual resume.
      const threshold = input.autoPauseThreshold;
      if (
        threshold &&
        !release.rollout_paused &&
        (input.status === "failed" || !previous)
      ) {
        const counts = await this.latestInstallCounts(tx, {
          releaseId: release.id,
        });
        const { succeeded, failed } = counts.get(release.id)!;
        const total = succeeded + failed;
        const ready =
          input.status === "failed"
            ? total >= threshold.minReports
            : total === threshold.minReports;
        if (ready && failed / total >= threshold.maxFailureRate) {
          await tx("releases")
            .where({ tenant_id: this.tenantId, id: release.id })
            .update({ rollout_paused: 1 });
          autoPaused = true;
        }
      }
      return { reportId, autoPaused };
    });
  }

  async pruneChannelReleases(
    productId: string,
    channel: "dev" | "nightly",
    keepLatest: number,
  ): Promise<{ withdrawnCount: number }> {
    check(
      channel === "dev" || channel === "nightly",
      400,
      "invalid_channel",
      "Only dev and nightly channels can be pruned.",
    );
    check(
      Number.isInteger(keepLatest) && keepLatest >= 0 && keepLatest <= 1000,
      400,
      "invalid_keep_latest",
      "keepLatest must be an integer between 0 and 1000.",
    );
    return this.db.transaction(async (tx) => {
      await lock(tx, "schema", this.tenantId);
      const active = await tx<Release>("releases")
        .where({
          tenant_id: this.tenantId,
          product_id: productId,
          channel,
          withdrawn: 0,
        })
        .orderBy([
          { column: "published_at", order: "desc" },
          { column: "id", order: "desc" },
        ])
        .select("id");
      const ids = active.slice(keepLatest).map((row) => row.id);
      if (ids.length > 0) {
        await tx("releases")
          .where({ tenant_id: this.tenantId })
          .whereIn("id", ids)
          .update({ withdrawn: 1 });
        for (const id of ids)
          await recordBusinessEvent(tx, this.tenantId, "release.withdrawn", id, "withdrawn");
      }
      return { withdrawnCount: ids.length };
    });
  }

  // Keep the attempt history, but count only each installation's last outcome
  // for both the rollout decision and the seller's adoption report.
  private async latestInstallCounts(
    db: Tx,
    filter: { releaseId?: string; productId?: string | undefined },
  ) {
    const ranked = db("release_install_reports")
      .where({ tenant_id: this.tenantId })
      .select(
        "release_id",
        "status",
        db.raw(
          "ROW_NUMBER() OVER (PARTITION BY release_id, COALESCE(installation_row_id, installation_id) ORDER BY reported_at DESC, id DESC) AS outcome_rank",
        ),
      );
    if (filter.releaseId !== undefined)
      ranked.andWhere({ release_id: filter.releaseId });
    if (filter.productId !== undefined) {
      ranked.whereIn(
        "release_id",
        db("releases")
          .where({ tenant_id: this.tenantId, product_id: filter.productId })
          .select("id"),
      );
    }
    const rows = await db
      .from(ranked.as("outcomes"))
      .where("outcome_rank", 1)
      .groupBy("release_id", "status")
      .select("release_id", "status")
      .count<
        {
          release_id: string;
          status: "succeeded" | "failed";
          count: string | number;
        }[]
      >("* as count");
    const counts = new Map<string, { succeeded: number; failed: number }>();
    for (const row of rows) {
      const entry = counts.get(row.release_id) ?? { succeeded: 0, failed: 0 };
      entry[row.status] = Number(row.count);
      counts.set(row.release_id, entry);
    }
    return counts;
  }

  async adoptionSummary(productId?: string): Promise<AdoptionSummary> {
    const installQuery = this.db("installations")
      .join("licenses", function () {
        this.on("licenses.id", "=", "installations.license_id").andOn(
          "licenses.tenant_id",
          "=",
          "installations.tenant_id",
        );
      })
      .where({
        "installations.tenant_id": this.tenantId,
        "installations.active": 1,
      })
      .select<{ channel: string; current_version: string | null }[]>(
        "installations.channel",
        "installations.current_version",
      );
    if (productId !== undefined)
      installQuery.andWhere("licenses.product_id", productId);
    const installations = await installQuery;
    const channelCounts = new Map<string, number>();
    const versionCounts = new Map<string, number>();
    for (const row of installations) {
      channelCounts.set(row.channel, (channelCounts.get(row.channel) ?? 0) + 1);
      const ver = row.current_version ?? "unknown";
      versionCounts.set(ver, (versionCounts.get(ver) ?? 0) + 1);
    }

    const releaseQuery = this.db<Release>("releases")
      .where({ tenant_id: this.tenantId })
      .orderBy("published_at", "desc");
    if (productId !== undefined)
      releaseQuery.andWhere({ product_id: productId });
    const releases = await releaseQuery;
    const counts = await this.latestInstallCounts(this.db, { productId });
    return {
      totalActiveInstallations: installations.length,
      byChannel: Object.fromEntries(channelCounts),
      byVersion: Object.fromEntries(versionCounts),
      releases: releases.map((release) => {
        const entry = counts.get(release.id) ?? { succeeded: 0, failed: 0 };
        const total = entry.succeeded + entry.failed;
        return {
          releaseId: release.id,
          productId: release.product_id,
          version: release.version,
          channel: release.channel!,
          rolloutPercent: Number(release.rollout_percent),
          rolloutPaused: Boolean(release.rollout_paused),
          withdrawn: Boolean(release.withdrawn),
          succeeded: entry.succeeded,
          failed: entry.failed,
          failureRate: total > 0 ? entry.failed / total : 0,
        };
      }),
    };
  }
}

export async function releaseChannelSellerRoutes(
  app: FastifyInstance,
  context: TenantContextFor,
  audit: (
    req: FastifyRequest,
    action: string,
    details: Record<string, string>,
  ) => Promise<void>,
) {
  app.patch("/releases/:id/rollout", async (req) => {
    const { db, tenant } = context(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        rolloutPercent: z.number().int().min(0).max(100).optional(),
        rolloutPaused: z.boolean().optional(),
        channel: releaseChannelSchema.optional(),
      })
      .strict()
      .parse(req.body);
    const updated = await new ReleaseChannelService(db, tenant.id).updateRollout(
      id,
      body,
    );
    await audit(req, "release.rollout_updated", {
      release_id: id,
      channel: String(updated.channel),
      rollout_percent: String(updated.rollout_percent),
      rollout_paused: String(updated.rollout_paused),
    });
    return updated;
  });

  app.post("/products/:slug/channels/:channel/prune", async (req) => {
    const { db, tenant } = context(req);
    const { slug, channel } = z
      .object({
        slug: slugSchema,
        channel: z.enum(["dev", "nightly"]),
      })
      .parse(req.params);
    const { keepLatest } = z
      .object({ keepLatest: z.number().int().min(0).max(1000) })
      .strict()
      .parse(req.body);
    const product = await db("products")
      .where({ tenant_id: tenant.id, slug })
      .first<{ id: string }>("id");
    check(product, 404, "not_found", "Product not found.");
    const result = await new ReleaseChannelService(
      db,
      tenant.id,
    ).pruneChannelReleases(product.id, channel, keepLatest);
    await audit(req, "release.channel_pruned", {
      product_id: product.id,
      channel,
      withdrawn_count: String(result.withdrawnCount),
    });
    return result;
  });

  app.get("/releases/adoption", async (req) => {
    const { db, tenant } = context(req);
    const { productId } = z
      .object({ productId: z.string().min(1).max(64).optional() })
      .strict()
      .parse(req.query);
    return new ReleaseChannelService(db, tenant.id).adoptionSummary(productId);
  });
}

export async function releaseChannelClientRoutes(
  api: FastifyInstance,
  context: TenantContextFor,
) {
  api.patch("/activation/channel", { config: rateLimit(30) }, async (req) => {
    const { db, tenant, licensing } = context(req);
    const { installation, license } = await licensing.resolve(bearer(req));
    check(
      licensing.entitled(license),
      403,
      "not_entitled",
      "Updates and channel changes are unavailable for this license.",
    );
    const body = z
      .object({
        channel: releaseChannelSchema,
        currentVersion: semverSchema.optional(),
      })
      .strict()
      .parse(req.body);
    const patch: { channel: ReleaseChannel; current_version?: string } = {
      channel: body.channel,
    };
    if (body.currentVersion !== undefined)
      patch.current_version = body.currentVersion;
    await db("installations")
      .where({ tenant_id: tenant.id, id: installation.id })
      .update(patch);
    return {
      installationId: installation.installation_id,
      channel: body.channel,
      currentVersion:
        body.currentVersion ?? installation.current_version ?? null,
    };
  });

  api.post("/updates/report", { config: rateLimit(60) }, async (req) => {
    const { db, tenant, licensing } = context(req);
    const { installation, license } = await licensing.resolve(bearer(req));
    check(
      licensing.entitled(license),
      403,
      "not_entitled",
      "Update reporting is unavailable for this license.",
    );
    const body = z
      .object({
        releaseId: z.string().uuid(),
        status: z.enum(["succeeded", "failed"]),
        fromVersion: semverSchema.optional(),
        errorCode: z.string().trim().min(1).max(100).optional(),
      })
      .strict()
      .parse(req.body);
    const release = await db<Release>("releases")
      .where({
        tenant_id: tenant.id,
        id: body.releaseId,
        product_id: license.product_id,
      })
      .andWhere("published_at", "<=", Date.now())
      .first("id");
    check(
      release,
      404,
      "not_found",
      "Release not found for this license's product.",
    );
    const result = await new ReleaseChannelService(
      db,
      tenant.id,
    ).recordInstallReport({
      releaseId: body.releaseId,
      installationId: installation.installation_id,
      installationRowId: installation.id,
      status: body.status,
      fromVersion: body.fromVersion,
      errorCode: body.errorCode,
      autoPauseThreshold: { minReports: 5, maxFailureRate: 0.5 },
    });
    return { ok: true, ...result };
  });
}
