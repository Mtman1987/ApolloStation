/**
 * DSH acceptance harness: one structured verdict over the surfaces that
 * already exist in Apollo — effective tenant settings, the mounted live
 * worker, guest shoutout lifecycle/media, and tenant migration/restore.
 *
 * This deliberately imports nothing from the live worker module. The
 * mounted worker is taken as the structural surface its starter actually
 * uses (`ready()` + `runOnce()`), so acceptance keeps proving the mounted
 * path even while worker internals change. No donor code is restored:
 * every check runs through Apollo's settings resolver, guest store,
 * shoutout presentation, and tenant-migration helpers.
 *
 * Checks never throw for a failed expectation; they are collected so an
 * owner sees every failing section at once. The guest-lifecycle section
 * is the one mutating part — it expires the named guest — so it must only
 * be pointed at a sandbox/acceptance guest, never a real shoutout.
 */
import {
  buildDshGuestShoutout,
  dshGuestMediaDue,
  DSH_GUEST_OFFLINE_GRACE_MS,
  type DshGuestMediaDueV1,
  type DshGuestMediaV1,
  type DshGuestShoutoutStore,
  type DshGuestShoutoutV1,
} from "./guest-shoutouts.js";
import {
  resolveDshEffectiveSettings,
  type DshEffectiveSettingsV1,
  type DshTenantSettingsV1,
} from "./settings.js";
import {
  discoverDshDirectChildIds,
  listDshTenantDescriptors,
  resolveDshServerBranding,
  resolveDshTenantBalance,
  type DshResolvedTenantBalanceV1,
  type DshTenantDescriptorV1,
} from "./tenant-migration.js";

export interface DshAcceptanceCheckV1 {
  id: string;
  ok: boolean;
  detail: string;
}

export interface DshAcceptanceReportV1 {
  schemaVersion: 1;
  ok: boolean;
  passed: number;
  failed: number;
  checks: DshAcceptanceCheckV1[];
}

export function combineDshAcceptanceReports(
  sections: ReadonlyArray<{ checks: readonly DshAcceptanceCheckV1[] }>,
): DshAcceptanceReportV1 {
  const checks = sections.flatMap((section) => section.checks);
  const failed = checks.filter((check) => !check.ok).length;
  return { schemaVersion: 1, ok: failed === 0, passed: checks.length - failed, failed, checks };
}

class Checks {
  readonly list: DshAcceptanceCheckV1[] = [];
  add(id: string, ok: boolean, detail: string) {
    this.list.push({ id, ok, detail });
    return ok;
  }
  get ok() {
    return this.list.every((check) => check.ok);
  }
}

function reason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 300);
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/* ------------------------------------------------------------------ */
/* Effective settings (+ restore)                                      */
/* ------------------------------------------------------------------ */

export type DshSavedSettingsSnapshotV1 = Pick<
  DshTenantSettingsV1,
  "pollIntervalSeconds" | "spotlightEnabled" | "spotlightChannelId" | "groupChannels" | "revision"
>;

export interface DshEffectiveSettingsAcceptanceV1 {
  ok: boolean;
  checks: DshAcceptanceCheckV1[];
  effective: DshEffectiveSettingsV1;
}

/**
 * Saved settings win only after the tenant has actually saved
 * (revision > 0); before that the deployment config poll interval stands.
 * When `restored` is supplied (the same store reopened after a restart or
 * database restore) it must resolve to the identical effective settings.
 */
export function evaluateDshEffectiveSettingsAcceptance(input: {
  config: { pollIntervalSeconds: number };
  saved?: DshSavedSettingsSnapshotV1;
  restored?: DshSavedSettingsSnapshotV1;
}): DshEffectiveSettingsAcceptanceV1 {
  const checks = new Checks();
  const effective = resolveDshEffectiveSettings(input.config, input.saved);
  const hasSaved = Boolean(input.saved && input.saved.revision > 0);
  checks.add(
    "effective-settings.poll-source",
    effective.pollSource === (hasSaved ? "saved" : "config")
      && effective.pollIntervalSeconds === (hasSaved ? input.saved!.pollIntervalSeconds : input.config.pollIntervalSeconds),
    hasSaved
      ? `saved revision ${input.saved!.revision} supplies the ${effective.pollIntervalSeconds}s poll interval`
      : `no saved revision yet, config supplies the ${effective.pollIntervalSeconds}s poll interval`,
  );
  checks.add(
    "effective-settings.revision",
    effective.revision === (input.saved?.revision ?? 0),
    `effective revision ${effective.revision} matches saved revision ${input.saved?.revision ?? 0}`,
  );
  checks.add(
    "effective-settings.spotlight-and-groups",
    effective.spotlightEnabled === (input.saved?.spotlightEnabled ?? true)
      && effective.spotlightChannelId === input.saved?.spotlightChannelId
      && sameJson(effective.groupChannels, input.saved?.groupChannels ?? {})
      && effective.groupChannels !== input.saved?.groupChannels,
    "spotlight flag/channel and group channels are carried from saved settings as a copy, not a live reference",
  );
  if (input.restored) {
    const restored = resolveDshEffectiveSettings(input.config, input.restored);
    checks.add(
      "effective-settings.restore",
      sameJson(restored, effective),
      `reopened settings resolve identically (revision ${restored.revision}, ${restored.pollIntervalSeconds}s, source ${restored.pollSource})`,
    );
  }
  return { ok: checks.ok, checks: checks.list, effective };
}

/* ------------------------------------------------------------------ */
/* Mounted worker                                                      */
/* ------------------------------------------------------------------ */

/** The surface `live-worker-start` mounts: readiness, then poll cycles. */
export interface DshMountedWorkerSurfaceV1 {
  ready(): Promise<{
    schemaVersion: number;
    workerId: string;
    operationMode: string;
    egressMode?: string;
    configuredTenants: number;
    pollIntervalSeconds: number;
    startup?: unknown;
  }>;
  runOnce(scheduled?: boolean): Promise<{
    schemaVersion: number;
    skipped: boolean;
    results: ReadonlyArray<{
      tenantId: string;
      status: string;
      liveCount?: number;
      memberCount?: number;
      delivered?: number;
      failed?: number;
      reason?: string;
    }>;
  }>;
}

export interface DshMountedWorkerAcceptanceV1 {
  ok: boolean;
  checks: DshAcceptanceCheckV1[];
  ready?: Awaited<ReturnType<DshMountedWorkerSurfaceV1["ready"]>>;
  first?: Awaited<ReturnType<DshMountedWorkerSurfaceV1["runOnce"]>>;
  replay?: Awaited<ReturnType<DshMountedWorkerSurfaceV1["runOnce"]>>;
}

const WORKER_STATUSES = new Set(["completed", "reauthorization-required", "unavailable"]);
const nonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Prove the mounted worker path end to end: it reports readiness for
 * exactly the configured tenants, one cycle covers every tenant exactly
 * once (one tenant's failure is reported for that tenant, never silently
 * dropping the rest), and an immediate replay of the same period delivers
 * nothing a second time.
 */
export async function runDshMountedWorkerAcceptance(input: {
  worker: DshMountedWorkerSurfaceV1;
  expectedTenantIds: readonly string[];
  configPollIntervalSeconds: number;
  /** Require every tenant to complete; leave off to accept reported per-tenant degradation. */
  requireCompleted?: boolean;
  /** Run the same-period replay check. Defaults to true. */
  replay?: boolean;
}): Promise<DshMountedWorkerAcceptanceV1> {
  const checks = new Checks();
  const out: DshMountedWorkerAcceptanceV1 = { ok: false, checks: checks.list };
  try {
    out.ready = await input.worker.ready();
  } catch (error) {
    checks.add("mounted-worker.ready", false, `ready() failed: ${reason(error)}`);
    return out;
  }
  const ready = out.ready;
  checks.add(
    "mounted-worker.ready",
    ready.schemaVersion === 1 && Boolean(ready.workerId)
      && ready.configuredTenants === input.expectedTenantIds.length
      && ready.pollIntervalSeconds === input.configPollIntervalSeconds,
    `worker ${ready.workerId || "(unnamed)"} ready for ${ready.configuredTenants} tenant(s) on the ${ready.pollIntervalSeconds}s config cycle`,
  );
  if (ready.egressMode !== undefined) {
    checks.add(
      "mounted-worker.egress-mode",
      ready.egressMode === (ready.operationMode === "read-only" ? "shadow" : "provider"),
      `operation mode ${ready.operationMode} egresses via ${ready.egressMode}`,
    );
  }
  try {
    out.first = await input.worker.runOnce(false);
  } catch (error) {
    checks.add("mounted-worker.cycle", false, `runOnce() failed: ${reason(error)}`);
    return out;
  }
  const first = out.first;
  const tenantIds = first.results.map((result) => result.tenantId);
  checks.add(
    "mounted-worker.cycle-coverage",
    first.schemaVersion === 1 && !first.skipped && sameJson(tenantIds, [...input.expectedTenantIds]),
    `one cycle reported [${tenantIds.join(", ")}] for configured [${input.expectedTenantIds.join(", ")}]`,
  );
  checks.add(
    "mounted-worker.cycle-results",
    first.results.every((result) => WORKER_STATUSES.has(result.status)
      && (result.status !== "completed"
        || (nonNegativeInt(result.liveCount) && nonNegativeInt(result.memberCount)
          && nonNegativeInt(result.delivered) && nonNegativeInt(result.failed)
          && result.liveCount <= result.memberCount))),
    first.results.map((result) => result.status === "completed"
      ? `${result.tenantId}: ${result.liveCount}/${result.memberCount} live, ${result.delivered} delivered, ${result.failed} failed`
      : `${result.tenantId}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`).join("; ") || "no tenant results",
  );
  if (input.requireCompleted) {
    checks.add(
      "mounted-worker.all-completed",
      first.results.every((result) => result.status === "completed" && result.failed === 0),
      "every configured tenant completed with no failed deliveries",
    );
  }
  if (input.replay !== false) {
    try {
      out.replay = await input.worker.runOnce(false);
      const cleanFirst = first.results.every((result) => result.status === "completed" && result.failed === 0);
      const replayDelivered = out.replay.results.reduce((sum, result) => sum + (result.delivered ?? 0), 0);
      checks.add(
        "mounted-worker.replay-idempotent",
        !out.replay.skipped && sameJson(out.replay.results.map((r) => r.tenantId), [...input.expectedTenantIds])
          && (!cleanFirst || replayDelivered === 0),
        cleanFirst
          ? `same-period replay delivered ${replayDelivered} further message(s)`
          : "replay covered every tenant; redelivery is allowed only because the first cycle was not clean",
      );
    } catch (error) {
      checks.add("mounted-worker.replay-idempotent", false, `replay runOnce() failed: ${reason(error)}`);
    }
  }
  out.ok = checks.ok;
  return out;
}

/* ------------------------------------------------------------------ */
/* Guest media presentation + request cooldowns                        */
/* ------------------------------------------------------------------ */

export interface DshGuestMediaAcceptanceV1 {
  ok: boolean;
  checks: DshAcceptanceCheckV1[];
  payload: ReturnType<typeof buildDshGuestShoutout>;
  due: DshGuestMediaDueV1;
}

/**
 * Donor manual-shoutout media rules through Apollo's presentation: the
 * generated role banner leads, a stored clip GIF outranks the stream
 * preview, mentions never ping, and only a live guest with missing media
 * outside its request cooldowns (GIF 12h, banner 30m) asks for more.
 */
export function evaluateDshGuestMediaAcceptance(input: {
  target: DshGuestShoutoutV1;
  media?: DshGuestMediaV1;
  now: string;
}): DshGuestMediaAcceptanceV1 {
  const checks = new Checks();
  const { target, media } = input;
  const payload = buildDshGuestShoutout(target, undefined, media);
  const embeds = payload.embeds as Array<{ image?: { url: string }; footer?: { text: string } }>;
  checks.add(
    "guest-media.nonce-and-mentions",
    payload.enforce_nonce === true && typeof payload.nonce === "string" && payload.nonce.length > 0
      && sameJson(payload.allowed_mentions, { parse: [] }),
    "guest shoutout is nonce-enforced and pings nobody",
  );
  if (media?.bannerUrl) {
    checks.add(
      "guest-media.banner-leads",
      embeds.length >= 2 && embeds[0]?.image?.url === media.bannerUrl,
      "generated role banner is the first embed, ahead of the shoutout card",
    );
  }
  if (media?.imageUrl) {
    const preview = target.stream?.thumbnailUrl.replace("{width}", "1920").replace("{height}", "1080");
    checks.add(
      "guest-media.gif-outranks-preview",
      embeds.some((embed) => embed.image?.url === media.imageUrl)
        && !embeds.some((embed) => preview && embed.image?.url === preview),
      "stored clip GIF is the card image instead of the stream preview",
    );
  }
  if (!target.stream) {
    checks.add(
      "guest-media.offline-expiry-labelled",
      embeds.some((embed) => /expires after one hour/.test(embed.footer?.text ?? "")),
      "offline guest card states its one-hour expiry",
    );
  }
  const due = dshGuestMediaDue(target, { hasGif: Boolean(media?.imageUrl), hasBanner: Boolean(media?.bannerUrl) }, input.now);
  const firstRequest = dshGuestMediaDue(
    target.stream ? { stream: target.stream } : {},
    { hasGif: false, hasBanner: false },
    input.now,
  );
  checks.add(
    "guest-media.request-cooldowns",
    target.stream
      ? firstRequest.requestGif && firstRequest.requestBanner
        && !dshGuestMediaDue(target, { hasGif: true, hasBanner: true }, input.now).requestGif
        && !dshGuestMediaDue(target, { hasGif: true, hasBanner: true }, input.now).requestBanner
      : !due.requestGif && !due.requestBanner && !firstRequest.requestGif && !firstRequest.requestBanner,
    target.stream
      ? "a live guest missing both media requests both; with both present it requests neither"
      : "an offline guest never requests generated media",
  );
  return { ok: checks.ok, checks: checks.list, payload, due };
}

/* ------------------------------------------------------------------ */
/* Guest lifecycle (mutating: sandbox guest only)                      */
/* ------------------------------------------------------------------ */

export interface DshGuestLifecycleAcceptanceV1 {
  ok: boolean;
  checks: DshAcceptanceCheckV1[];
  final?: DshGuestShoutoutV1;
}

/**
 * Drive one live, tracked guest through the rest of its lifecycle on the
 * real store: media-delivery recording (cooldowns, stale-revision fence),
 * offline grace, expiry after the grace window, and tenant isolation.
 * This expires the guest; point it only at an acceptance guest.
 */
export function runDshGuestLifecycleAcceptance(input: {
  guests: Pick<DshGuestShoutoutStore, "get" | "list" | "observe" | "recordMediaDelivery">;
  tenantId: string;
  guestId: string;
  /** When the guest is first observed offline. */
  offlineAt: string;
  media?: { hasGif: boolean; hasBanner: boolean };
}): DshGuestLifecycleAcceptanceV1 {
  const checks = new Checks();
  const { guests, tenantId, guestId } = input;
  const media = input.media ?? { hasGif: false, hasBanner: false };
  const before = guests.get(tenantId, guestId);
  if (!checks.add(
    "guest-lifecycle.active-live-guest",
    Boolean(before && before.state === "active" && before.trackWhileLive && before.stream),
    before
      ? `guest ${before.twitchLogin} is ${before.state}, tracked while live, generation ${before.generation} revision ${before.revision}`
      : `guest ${guestId} does not exist for tenant ${tenantId}`,
  ) || !before) {
    return { ok: false, checks: checks.list, ...(before ? { final: before } : {}) };
  }

  const expectedDue = dshGuestMediaDue(before, media, input.offlineAt);
  const due = guests.recordMediaDelivery(tenantId, guestId, before.generation, before.revision, media, input.offlineAt);
  const recorded = guests.get(tenantId, guestId);
  checks.add(
    "guest-lifecycle.media-delivery-recorded",
    sameJson(due, expectedDue) && recorded?.revision === before.revision
      && (!expectedDue.requestGif || recorded?.lastGifRequestAt === new Date(Date.parse(input.offlineAt)).toISOString())
      && (!expectedDue.requestBanner || recorded?.bannerRequestedAt === new Date(Date.parse(input.offlineAt)).toISOString()),
    `media delivery recorded without a revision bump; due gif=${due?.requestGif} banner=${due?.requestBanner}`,
  );
  const repeat = guests.recordMediaDelivery(tenantId, guestId, before.generation, before.revision, media, input.offlineAt);
  checks.add(
    "guest-lifecycle.media-cooldown",
    repeat !== undefined && !repeat.requestGif && !repeat.requestBanner,
    "an immediate second delivery requests no further GIF or banner inside the cooldowns",
  );
  checks.add(
    "guest-lifecycle.stale-revision-fenced",
    guests.recordMediaDelivery(tenantId, guestId, before.generation, before.revision + 1, media, input.offlineAt) === undefined,
    "media delivery for a stale generation/revision records nothing",
  );

  guests.observe(tenantId, [], input.offlineAt);
  const inGrace = guests.get(tenantId, guestId);
  checks.add(
    "guest-lifecycle.offline-grace",
    inGrace?.state === "active" && Boolean(inGrace.offlineDetectedAt),
    "first offline observation starts the grace window instead of expiring the guest",
  );
  const expireAt = new Date(Date.parse(input.offlineAt) + DSH_GUEST_OFFLINE_GRACE_MS).toISOString();
  guests.observe(tenantId, [], expireAt);
  const final = guests.get(tenantId, guestId);
  checks.add(
    "guest-lifecycle.expires-after-grace",
    final?.state === "expired"
      && !guests.list(tenantId).some((guest) => guest.id === guestId)
      && guests.recordMediaDelivery(tenantId, guestId, final.generation, final.revision, media, expireAt) === undefined,
    `guest expired after the ${DSH_GUEST_OFFLINE_GRACE_MS / 60_000}-minute offline grace and left the active list`,
  );
  checks.add(
    "guest-lifecycle.tenant-isolation",
    !guests.list(`${tenantId}-acceptance-other`, false).some((guest) => guest.id === guestId),
    "the guest never appears under another tenant",
  );
  return { ok: checks.ok, checks: checks.list, ...(final ? { final } : {}) };
}

/* ------------------------------------------------------------------ */
/* Tenant migration / restore                                          */
/* ------------------------------------------------------------------ */

export interface DshTenantMigrationAcceptanceV1 {
  ok: boolean;
  checks: DshAcceptanceCheckV1[];
  descriptors: DshTenantDescriptorV1[];
  balances: Record<string, DshResolvedTenantBalanceV1>;
}

/**
 * Donor-shaped tenant records during migration: tenants that exist only
 * as nested records still surface, the current tenant is included exactly
 * once, branding falls back to the tenant's own identity (never labelling
 * every migrated tenant "Space Mountain"), and a canonical SPMT wallet
 * always wins over stale legacy points, which restore only as fallback.
 */
export async function evaluateDshTenantMigrationAcceptance(input: {
  collectionPath: string;
  documentPaths: Iterable<string>;
  currentTenantId?: string;
  brandingDocuments?: Record<string, {
    server?: Record<string, unknown>;
    branding?: Record<string, unknown>;
    defaultServerName?: string;
  }>;
  balances?: Record<string, {
    canonical: { currentPoints: number; lifetimePoints: number; rank: number | null } | null;
    legacyPoints: number;
    legacyRank: number | null;
  }>;
}): Promise<DshTenantMigrationAcceptanceV1> {
  const checks = new Checks();
  const discovered = discoverDshDirectChildIds(input.collectionPath, input.documentPaths);
  checks.add(
    "tenant-migration.nested-discovery",
    sameJson(discovered, [...new Set(discovered)].sort()),
    `discovered tenants [${discovered.join(", ")}] from ${input.collectionPath} document paths, sorted and unique`,
  );
  const descriptors = await listDshTenantDescriptors(discovered, input.currentTenantId, (id) => {
    const documents = input.brandingDocuments?.[id];
    return resolveDshServerBranding(id, documents?.server ?? {}, documents?.branding ?? {}, documents?.defaultServerName ?? "");
  });
  const expectedIds = [...new Set([...discovered, ...(input.currentTenantId?.trim() ? [input.currentTenantId.trim()] : [])])].sort();
  checks.add(
    "tenant-migration.descriptors",
    sameJson(descriptors.map((descriptor) => descriptor.id), expectedIds)
      && descriptors.every((descriptor) => descriptor.branding.serverName.trim().length > 0),
    `descriptors cover [${expectedIds.join(", ")}] exactly once each, every one branded`,
  );
  checks.add(
    "tenant-migration.branding-fallback",
    descriptors.every((descriptor) => {
      const documents = input.brandingDocuments?.[descriptor.id];
      const configured = [documents?.branding?.serverName, documents?.server?.serverName,
        documents?.server?.name, documents?.server?.twitchChannel, documents?.defaultServerName]
        .some((value) => typeof value === "string" && value.trim());
      return configured || descriptor.branding.serverName === descriptor.id;
    }),
    "tenants with no configured branding fall back to their own tenant id, not a shared default name",
  );
  const balances: Record<string, DshResolvedTenantBalanceV1> = {};
  for (const descriptor of descriptors) {
    const balance = input.balances?.[descriptor.id];
    if (balance) balances[descriptor.id] = resolveDshTenantBalance(balance.canonical, balance.legacyPoints, balance.legacyRank);
  }
  if (input.balances) {
    checks.add(
      "tenant-migration.canonical-over-legacy",
      Object.entries(balances).every(([id, resolved]) => {
        const balance = input.balances![id]!;
        return balance.canonical
          ? resolved.source === "spmt" && resolved.currentPoints === balance.canonical.currentPoints
            && resolved.lifetimePoints === balance.canonical.lifetimePoints && resolved.rank === balance.canonical.rank
          : resolved.source === "legacy" && resolved.currentPoints === balance.legacyPoints
            && resolved.lifetimePoints === balance.legacyPoints && resolved.rank === balance.legacyRank;
      }),
      "canonical SPMT wallets win over legacy points; legacy values restore only where no wallet exists",
    );
  }
  return { ok: checks.ok, checks: checks.list, descriptors, balances };
}

/* ------------------------------------------------------------------ */
/* Whole-harness orchestration                                         */
/* ------------------------------------------------------------------ */

export interface DshAcceptanceInputV1 {
  effectiveSettings?: Parameters<typeof evaluateDshEffectiveSettingsAcceptance>[0];
  mountedWorker?: Parameters<typeof runDshMountedWorkerAcceptance>[0];
  guestMedia?: Parameters<typeof evaluateDshGuestMediaAcceptance>[0];
  tenantMigration?: Parameters<typeof evaluateDshTenantMigrationAcceptance>[0];
  /** Runs last: it expires the named guest. Sandbox guests only. */
  guestLifecycle?: Parameters<typeof runDshGuestLifecycleAcceptance>[0];
}

export interface DshAcceptanceResultV1 {
  report: DshAcceptanceReportV1;
  effectiveSettings?: DshEffectiveSettingsAcceptanceV1;
  mountedWorker?: DshMountedWorkerAcceptanceV1;
  guestMedia?: DshGuestMediaAcceptanceV1;
  tenantMigration?: DshTenantMigrationAcceptanceV1;
  guestLifecycle?: DshGuestLifecycleAcceptanceV1;
}

/** Run whichever acceptance sections are supplied, in a safe order. */
export async function runDshAcceptance(input: DshAcceptanceInputV1): Promise<DshAcceptanceResultV1> {
  const result: DshAcceptanceResultV1 = { report: combineDshAcceptanceReports([]) };
  const sections: Array<{ checks: readonly DshAcceptanceCheckV1[] }> = [];
  if (input.effectiveSettings) sections.push(result.effectiveSettings = evaluateDshEffectiveSettingsAcceptance(input.effectiveSettings));
  if (input.mountedWorker) sections.push(result.mountedWorker = await runDshMountedWorkerAcceptance(input.mountedWorker));
  if (input.guestMedia) sections.push(result.guestMedia = evaluateDshGuestMediaAcceptance(input.guestMedia));
  if (input.tenantMigration) sections.push(result.tenantMigration = await evaluateDshTenantMigrationAcceptance(input.tenantMigration));
  if (input.guestLifecycle) sections.push(result.guestLifecycle = runDshGuestLifecycleAcceptance(input.guestLifecycle));
  result.report = combineDshAcceptanceReports(sections);
  return result;
}
