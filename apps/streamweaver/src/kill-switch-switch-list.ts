import { createAsyncJsonRecordStore } from "@spmt/async-json-store/factory";
import type { AsyncJsonRecordStore } from "@spmt/async-json-store";

// The kill switch's authorized-user list — the !switchadd list (MT's
// settled design, 2026-12-27; built 2026-12-29 after standing two days
// as the crew's confessed omission). The broadcaster of a channel can
// add a user with "!switchadd @username" and remove one with
// "!switchremove @username"; a listed user's !cover / !uncover counts
// like the broadcaster's own. Nobody else can change the list.
//
// The list is state the switch cannot afford to lose, so it rides the
// same durable road as the other StreamWeaver tenant stores (the
// Async*Store pattern in this codebase): the shared async JSON record
// store, whose mode is picked by environment — sqlite beside the
// StreamWeaver database by default, and Turso (the apollo database)
// when STREAMWEAVER_KILL_SWITCH_STORE=turso is set with the node's
// STREAMWEAVER_TURSO_* pair present, which the Node 2 env sync maps
// from the sealed pair. MT's ruling, 2026-12-29 06:04 CST: state that
// was parked in local files only because Turso was down goes back to
// the durable store — "change it all back."

const NS = "kill-switch-switch-list";

export interface KillSwitchSwitchListStoreOptions {
  databasePath?: string;
  mode?: "sqlite" | "turso" | "dev-store";
  url?: string;
  authToken?: string;
}

interface ChannelList { users: string[]; }

function cleanUsername(raw: string): string {
  const value = String(raw ?? "").trim().replace(/^@/, "").toLowerCase();
  return /^[a-z0-9_]{1,64}$/.test(value) ? value : "";
}

function cleanChannel(raw: string): string {
  const value = String(raw ?? "").replace(/^#/, "").trim().toLowerCase();
  return /^[a-z0-9_]{1,64}$/.test(value) ? value : "";
}

export class KillSwitchSwitchListStore {
  private readonly records: AsyncJsonRecordStore;
  constructor(options: KillSwitchSwitchListStoreOptions = {}) {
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

  async list(tenantId: string, channelId: string): Promise<string[]> {
    await this.initialize();
    const channel = cleanChannel(channelId);
    if (!tenantId || !channel) return [];
    const record = await this.records.get<ChannelList>(NS, tenantId, channel);
    return [...new Set((record?.users ?? []).map(cleanUsername).filter(Boolean))].sort();
  }

  /** Returns true when the list actually changed. */
  async add(tenantId: string, channelId: string, username: string): Promise<boolean> {
    const channel = cleanChannel(channelId);
    const user = cleanUsername(username);
    if (!tenantId || !channel || !user) return false;
    let changed = false;
    await this.update(tenantId, channel, (users) => { if (!users.includes(user)) { users.push(user); changed = true; } });
    return changed;
  }

  /** Returns true when the list actually changed. */
  async remove(tenantId: string, channelId: string, username: string): Promise<boolean> {
    const channel = cleanChannel(channelId);
    const user = cleanUsername(username);
    if (!tenantId || !channel || !user) return false;
    let changed = false;
    await this.update(tenantId, channel, (users) => { const next = users.filter((entry) => entry !== user); if (next.length !== users.length) { users.length = 0; users.push(...next); changed = true; } });
    return changed;
  }

  private async update(tenantId: string, channel: string, change: (users: string[]) => void): Promise<void> {
    await this.initialize();
    await this.records.transaction(async (tx) => {
      const record = (await tx.get<ChannelList>(NS, tenantId, channel)) ?? { users: [] };
      const users = [...new Set((record.users ?? []).map(cleanUsername).filter(Boolean))];
      change(users);
      await tx.put(NS, tenantId, channel, { users: users.sort() } satisfies ChannelList);
    });
  }
}

export { cleanUsername as cleanKillSwitchUsername };
