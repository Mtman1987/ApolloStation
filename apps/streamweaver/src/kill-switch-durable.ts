import { createAsyncJsonRecordStore } from "@spmt/async-json-store/factory";
import type { AsyncJsonRecordStore } from "@spmt/async-json-store";

// Durable kill-switch cover + StreamWeaver Twitch selection (MT's
// change-back ruling, 2026-12-29 06:04 CST: state that was parked in
// local files only because Turso was down goes back to the durable
// store — "change it all back"). Both records used to live only in
// Node 2's runtime-database snapshot chain (scripts/hostless/
// streamweaver-persistence.mjs): a restart restores the last whole-file
// snapshot, so a selection written after that snapshot rolled back
// (2026-12-29 19:37Z and again 20:43Z) and a cover its owner had
// already cleared resurrected until its original expiry (Defect Two,
// 19:25:07Z clear undone by the 19:24:20Z snapshot). The snapshot chain
// stays as the bulk store for the runtime database; these two records
// get the road the switch list already rides — the shared async JSON
// record store, whose mode is picked per store by environment: Turso
// (the apollo database) when the node's STREAMWEAVER_TURSO_* pair is
// present, sqlite beside the StreamWeaver database otherwise, the
// Discord dev-store in MT's sandbox lane when a store names it.
//
// The local tables stay as the synchronous working copy every reader
// already uses. Every mutation also writes the durable record (the
// synchronous call sites kick the write first and log its failure
// rather than swallowing it), and the boot restore runs before the
// listener subscribes and merges by each record's own stamp — the
// durable row wins only when it is newer, a locally cleared cover is a
// tombstone rather than an absence, and nothing the snapshot carried
// can resurrect state the durable record shows was superseded.

export const KILL_SWITCH_DURABLE_NAMESPACE = "kill-switch-cover";
export const TWITCH_SETTINGS_DURABLE_NAMESPACE = "streamweaver-twitch-settings";
export const TWITCH_SETTINGS_DURABLE_TENANT = "_streamweaver";
export const TWITCH_SETTINGS_DURABLE_KEY = "selection";

export interface KillSwitchCoverRecordV1 {
  tenantId: string;
  channelId: string;
  coveredUntil: string;
  updatedAt: string;
}

export interface KillSwitchCoverTombstoneV1 {
  tenantId: string;
  channelId: string;
  clearedAt: string;
}

export interface StreamWeaverTwitchSelectionRecordV1 {
  tenantId: string;
  broadcasterId: string;
  updatedAt: string;
}

export interface StreamWeaverDurableOptions {
  databasePath?: string;
  mode?: "sqlite" | "turso" | "dev-store";
  url?: string;
  authToken?: string;
}

export function cleanKillSwitchChannel(raw: string): string {
  return String(raw ?? "").replace(/^#/, "").trim().toLowerCase();
}

export class KillSwitchDurableStore {
  private readonly records: AsyncJsonRecordStore;
  constructor(options: StreamWeaverDurableOptions = {}) {
    this.records = createAsyncJsonRecordStore({
      service: "streamweaver",
      ...(options.databasePath ? { databasePath: options.databasePath } : {}),
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.url ? { url: options.url } : {}),
      ...(options.authToken ? { authToken: options.authToken } : {}),
    });
  }
  initialize() { return this.records.initialize(); }
  health() { return this.records.health(); }
  close() { return this.records.close(); }

  /** The cover as the durable store holds it: a live record, a
   * tombstone (cleared — the clear is itself durable state), or
   * nothing (the durable store has never seen this channel). */
  async coverState(tenantId: string, channelId: string): Promise<
    | { kind: "covered"; record: KillSwitchCoverRecordV1 }
    | { kind: "cleared"; tombstone: KillSwitchCoverTombstoneV1 }
    | { kind: "none" }
  > {
    await this.initialize();
    const channel = cleanKillSwitchChannel(channelId);
    if (!tenantId || !channel) return { kind: "none" };
    const record = await this.records.get<KillSwitchCoverRecordV1 | KillSwitchCoverTombstoneV1>(KILL_SWITCH_DURABLE_NAMESPACE, tenantId, channel);
    if (!record) return { kind: "none" };
    if ("clearedAt" in record) return { kind: "cleared", tombstone: record as KillSwitchCoverTombstoneV1 };
    return { kind: "covered", record: record as KillSwitchCoverRecordV1 };
  }

  async writeCover(record: KillSwitchCoverRecordV1): Promise<void> {
    await this.initialize();
    const channel = cleanKillSwitchChannel(record.channelId);
    if (!record.tenantId || !channel) return;
    await this.records.put(KILL_SWITCH_DURABLE_NAMESPACE, record.tenantId, channel, { ...record, channelId: channel });
  }

  /** Clearing writes a tombstone, never a bare delete: after a restart
   * the absence of a record must not let an older snapshot's cover
   * stand as if the clear never happened. */
  async writeCleared(tenantId: string, channelId: string, clearedAt: string): Promise<void> {
    await this.initialize();
    const channel = cleanKillSwitchChannel(channelId);
    if (!tenantId || !channel) return;
    await this.records.put(KILL_SWITCH_DURABLE_NAMESPACE, tenantId, channel, { tenantId, channelId: channel, clearedAt } satisfies KillSwitchCoverTombstoneV1);
  }

  async readTwitchSelection(tenantId: string): Promise<StreamWeaverTwitchSelectionRecordV1 | undefined> {
    await this.initialize();
    if (!tenantId) return undefined;
    const rows = await this.records.list<StreamWeaverTwitchSelectionRecordV1>(TWITCH_SETTINGS_DURABLE_NAMESPACE, TWITCH_SETTINGS_DURABLE_TENANT);
    return rows.map((row) => row.value).find((value) => value?.tenantId === tenantId);
  }

  async writeTwitchSelection(record: StreamWeaverTwitchSelectionRecordV1): Promise<void> {
    await this.initialize();
    if (!record.tenantId) return;
    await this.records.put(TWITCH_SETTINGS_DURABLE_NAMESPACE, TWITCH_SETTINGS_DURABLE_TENANT, record.tenantId, record);
  }
}

/** The durable mode the kill-switch family of stores runs in, resolved
 * once from the environment the same way for the switch list, the
 * cover, and the Twitch selection: STREAMWEAVER_KILL_SWITCH_STORE picks
 * the mode, Turso reads the node's STREAMWEAVER_TURSO_* pair (the
 * Node 2 env sync maps them from the sealed apollo pair), and a turso
 * mode missing its pair degrades to sqlite with the failure named in
 * the log — the switch is a safety device and a config slip must not
 * take the runtime down with it. */
export function resolveKillSwitchDurableOptions(
  databasePath: string,
  simulation: boolean,
  log: Pick<Console, "warn"> = console,
): StreamWeaverDurableOptions {
  const mode = simulation === true ? "sqlite" : process.env.STREAMWEAVER_KILL_SWITCH_STORE ?? "sqlite";
  if (mode !== "sqlite" && mode !== "turso" && mode !== "dev-store") throw new Error("STREAMWEAVER_KILL_SWITCH_STORE must be sqlite, turso or dev-store");
  const tursoReady = Boolean(process.env.STREAMWEAVER_TURSO_DATABASE_URL && process.env.STREAMWEAVER_TURSO_AUTH_TOKEN);
  if (mode === "turso" && !tursoReady) log.warn("[streamweaver] kill-switch durable state: STREAMWEAVER_KILL_SWITCH_STORE=turso but the STREAMWEAVER_TURSO_* pair is not set; the state stays in sqlite until the pair lands");
  return {
    databasePath,
    mode: (mode === "turso" && tursoReady ? "turso" : mode === "dev-store" ? "dev-store" : "sqlite") as "sqlite" | "turso" | "dev-store",
    ...(tursoReady ? { url: process.env.STREAMWEAVER_TURSO_DATABASE_URL!, authToken: process.env.STREAMWEAVER_TURSO_AUTH_TOKEN! } : {}),
  };
}
