/**
 * Donor startup functionality (DiscordStreamHub api/startup +
 * discord-orphan-cleanup-service), re-expressed as a pure planner on
 * Apollo's existing DSH surfaces: no donor base code, no direct Discord
 * token handling here. The live worker supplies scanned messages, the
 * tracked (keep) message ids from shoutout/spotlight/config state, and
 * performs deletes through its existing grant road.
 */
export interface DshOrphanEmbedMessageV1 {
  id: string;
  channelId: string;
  authorId?: string;
  authorBot?: boolean;
  embeds?: Array<{ title?: string; description?: string; url?: string; footerText?: string }>;
  componentCustomIds?: string[];
}
export interface DshOrphanCleanupPlanV1 {
  status: "ready" | "skipped-no-credential" | "skipped-disabled" | "skipped-unknown-bot";
  channelsChecked: number;
  messagesScanned: number;
  kept: number;
  deleteIds: Array<{ channelId: string; messageId: string }>;
  limitReached: boolean;
}
export const DSH_ORPHAN_CLEANUP_DEFAULT_MAX_DELETES = 20;

const TARGET_TEXT = /is now LIVE on Twitch|COMMUNITY SPOTLIGHT|Get Featured Stream Shoutouts|automatic stream shoutouts/i;
const TARGET_COMPONENTS = new Set(["link_twitch_account", "spmt_join_recover"]);

/** Real bot id or undefined: blank/non-string identity is unknown, never a wildcard. */
export function dshOrphanBotId(botId?: string | undefined): string | undefined {
  const id = typeof botId === "string" ? botId.trim() : "";
  return id || undefined;
}

export function isDshOrphanEmbedTarget(message: DshOrphanEmbedMessageV1, botId?: string | undefined): boolean {
  if (!message.authorBot) return false;
  // Fail closed: without our own bot id (or the author's) we cannot prove the
  // embed is ours, so another bot's matching embed is never a delete target.
  const own = dshOrphanBotId(botId);
  if (!own || !message.authorId || message.authorId !== own) return false;
  const text = (message.embeds ?? []).map((e) => [e.title, e.description, e.url, e.footerText].filter(Boolean).join(" ")).join(" ");
  if (TARGET_TEXT.test(text)) return true;
  return (message.componentCustomIds ?? []).some((id) => TARGET_COMPONENTS.has(id));
}

/** Credential gate + bounded delete plan; tracked embeds are always kept. */
export function planDshOrphanEmbedCleanup(input: {
  credentialConfigured: boolean;
  startupServicesDisabled?: boolean;
  botId?: string | undefined;
  keepMessageIds: Iterable<string>;
  messages: DshOrphanEmbedMessageV1[];
  maxDeletesPerRun?: number;
}): DshOrphanCleanupPlanV1 {
  const channels = new Set(input.messages.map((m) => m.channelId));
  const base = { channelsChecked: channels.size, messagesScanned: input.messages.length, kept: 0, deleteIds: [] as DshOrphanCleanupPlanV1["deleteIds"], limitReached: false };
  if (input.startupServicesDisabled) return { ...base, status: "skipped-disabled" };
  if (!input.credentialConfigured) return { ...base, status: "skipped-no-credential" };
  if (!dshOrphanBotId(input.botId)) return { ...base, status: "skipped-unknown-bot" };
  const keep = new Set(input.keepMessageIds);
  const max = Math.max(0, input.maxDeletesPerRun ?? DSH_ORPHAN_CLEANUP_DEFAULT_MAX_DELETES);
  let kept = 0;
  for (const message of input.messages) {
    if (!isDshOrphanEmbedTarget(message, input.botId)) continue;
    if (keep.has(message.id)) { kept += 1; continue; }
    if (base.deleteIds.length >= max) return { ...base, kept, status: "ready", limitReached: true };
    base.deleteIds.push({ channelId: message.channelId, messageId: message.id });
  }
  return { ...base, kept, status: "ready", limitReached: base.deleteIds.length >= max && max > 0 };
}

/** Donor startup GET status, extended with scanner/watcher lanes. */
export function dshScannerStartupStatus(input: {
  startupServicesDisabled?: boolean;
  credentialConfigured: boolean;
  twitchWatcher: "running" | "queued" | "stopped" | "unavailable";
  orphanCleanup: DshOrphanCleanupPlanV1["status"] | "not-run";
  queued: boolean;
}) {
  return {
    message: "Startup endpoint ready",
    startupServicesDisabled: Boolean(input.startupServicesDisabled),
    credentialGate: input.credentialConfigured ? "configured" : "missing",
    twitchWatcher: input.startupServicesDisabled ? "stopped" : input.twitchWatcher,
    orphanEmbedCleanup: input.orphanCleanup,
    startupWorkQueued: input.queued,
  } as const;
}

/** Twitch watcher cleanup: dedupe tracked logins, drop ended/stale entries. */
export function cleanupDshTwitchWatcherEntries<T extends { twitchLogin: string; isLive: boolean; lastSeenAt: string }>(
  entries: T[], nowMs: number, staleAfterMs = 24 * 60 * 60 * 1000,
): { kept: T[]; removed: string[] } {
  const seen = new Set<string>(); const kept: T[] = []; const removed: string[] = [];
  for (const entry of entries) {
    const login = entry.twitchLogin.trim().toLowerCase();
    const stale = !entry.isLive && nowMs - Date.parse(entry.lastSeenAt) > staleAfterMs;
    if (!login || seen.has(login) || stale) { removed.push(login || entry.twitchLogin); continue; }
    seen.add(login); kept.push(entry);
  }
  return { kept, removed };
}

/** Startup executor: scan channels, plan, delete bounded orphans once. */
export async function runDshOrphanCleanupStartup(input: {
  credentialConfigured: boolean; startupServicesDisabled?: boolean; botId?: string | undefined;
  channelIds: string[]; keepMessageIds: Iterable<string>; maxDeletesPerRun?: number;
  scan(channelId: string): Promise<DshOrphanEmbedMessageV1[]>;
  deleteMessage(channelId: string, messageId: string): Promise<void>;
}): Promise<DshOrphanCleanupPlanV1 & { deleted: number; failed: number }> {
  const channels = [...new Set(input.channelIds.filter(Boolean))].slice(0, 50);
  const messages: DshOrphanEmbedMessageV1[] = [];
  if (input.credentialConfigured && !input.startupServicesDisabled && dshOrphanBotId(input.botId))
    for (const channelId of channels) messages.push(...await input.scan(channelId).catch(() => []));
  const plan = planDshOrphanEmbedCleanup({ ...input, messages });
  let deleted = 0, failed = 0;
  for (const target of plan.deleteIds)
    try { await input.deleteMessage(target.channelId, target.messageId); deleted += 1; } catch { failed += 1; }
  return { ...plan, channelsChecked: channels.length, deleted, failed };
}

/** Map a raw Discord message row onto the planner shape. */
export function dshOrphanMessageFromDiscord(channelId: string, row: any): DshOrphanEmbedMessageV1 {
  const ids: string[] = [];
  const walk = (c: any) => { if (c?.custom_id) ids.push(String(c.custom_id)); for (const child of c?.components ?? []) walk(child); };
  for (const c of row?.components ?? []) walk(c);
  return { id: String(row?.id ?? ""), channelId, authorId: row?.author?.id, authorBot: Boolean(row?.author?.bot),
    embeds: (row?.embeds ?? []).map((e: any) => ({ title: e?.title, description: e?.description, url: e?.url, footerText: e?.footer?.text })),
    componentCustomIds: ids };
}
