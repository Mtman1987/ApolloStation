import { DatabaseSync } from "node:sqlite";
export const DSH_BOT_ACTIONS = ["dsh.moderation.preview", "dsh.moderation.execute", "dsh.shoutouts.guest.remove", "dsh.calendar.raid.read", "dsh.calendar.raid.reserve", "dsh.calendar.raid.cancel", "dsh.shoutouts.active.read", "dsh.shoutouts.live.read", "dsh.shoutouts.post", "dsh.message.delete", "dsh.calendar.read", "dsh.calendar.captain.read", "dsh.calendar.captain.create", "dsh.calendar.event.create", "dsh.calendar.deploy", "dsh.calendar.refresh", "dsh.applications.read", "dsh.applications.deploy", "dsh.applications.decide"] as const;
export type DshBotActionIdV1 = typeof DSH_BOT_ACTIONS[number];
export interface DshBotActionRequestV1 { action: DshBotActionIdV1; tenantId: string; actorUserId?: string; actorRole: "guest" | "member" | "moderator" | "admin" | "owner"; args: Record<string, string>; idempotencyKey: string; simulation?: boolean; progress?:()=>Promise<void>; }
export interface DshBotActionOperationsV1 {
  cleanupChannel?(input:DshBotActionRequestV1):Promise<Record<string,unknown>>;
  removeGuestShoutout?(input:DshBotActionRequestV1):Promise<Record<string,unknown>>;
  raidTrain?(input: DshBotActionRequestV1): Promise<Record<string, unknown>>;
  readShoutouts(input: DshBotActionRequestV1, liveOnly: boolean): Promise<Record<string, unknown>>;
  postShoutout(input: DshBotActionRequestV1): Promise<Record<string, unknown>>;
  deleteMessage?(input: DshBotActionRequestV1): Promise<Record<string, unknown>>;
  readCalendar(input: DshBotActionRequestV1, captainsLogOnly: boolean): Promise<Record<string, unknown>>;
  createCalendarEntry(input: DshBotActionRequestV1): Promise<Record<string, unknown>>;
  deployCalendar(input: DshBotActionRequestV1): Promise<Record<string, unknown>>;
  refreshCalendar(input: DshBotActionRequestV1): Promise<Record<string, unknown>>;
  readApplications(input: DshBotActionRequestV1): Promise<Record<string, unknown>>;
  deployApplications(input: DshBotActionRequestV1): Promise<Record<string, unknown>>;
  decideApplication(input: DshBotActionRequestV1): Promise<Record<string, unknown>>;
}

/**
 * Donor `withIdempotencyReceipt` (`botActionReceipts`): a retried mutating
 * bot action returns its recorded result with `duplicate: true` instead of
 * posting/deleting/deciding twice. Reads are never receipted, and channel
 * cleanup is excluded because its execute step is resumable by design.
 * A receipt key reused for a different action/actor/args is an error, and
 * a claim left pending by a crashed worker can be reclaimed after its lease.
 */
export interface DshBotActionReceiptStoreV1 {
  claim(tenantId: string, key: string, signature: string, nowMs: number): { state: "claimed" } | { state: "pending" } | { state: "done"; result: Record<string, unknown> };
  complete(tenantId: string, key: string, result: Record<string, unknown>): void;
  release(tenantId: string, key: string): void;
}
const RECEIPT_LEASE_MS = 300_000;
const RECEIPTED_ACTIONS = new Set<DshBotActionIdV1>([
  "dsh.shoutouts.guest.remove", "dsh.calendar.raid.reserve", "dsh.calendar.raid.cancel",
  "dsh.shoutouts.post", "dsh.message.delete", "dsh.calendar.captain.create",
  "dsh.calendar.event.create", "dsh.calendar.deploy", "dsh.calendar.refresh",
  "dsh.applications.deploy", "dsh.applications.decide",
]);
export class MemoryDshBotActionReceiptStore implements DshBotActionReceiptStoreV1 {
  private readonly rows = new Map<string, { signature: string; claimedAt: number; result?: Record<string, unknown> }>();
  claim(tenantId: string, key: string, signature: string, nowMs: number) {
    const id = `${tenantId}\0${key}`, prior = this.rows.get(id);
    if (prior) {
      if (prior.signature !== signature) throw new Error("This bot action receipt belongs to another request");
      if (prior.result) return { state: "done" as const, result: structuredClone(prior.result) };
      if (nowMs - prior.claimedAt < RECEIPT_LEASE_MS) return { state: "pending" as const };
    }
    this.rows.set(id, { signature, claimedAt: nowMs });
    return { state: "claimed" as const };
  }
  complete(tenantId: string, key: string, result: Record<string, unknown>) {
    const row = this.rows.get(`${tenantId}\0${key}`); if (row) row.result = structuredClone(result);
  }
  release(tenantId: string, key: string) { this.rows.delete(`${tenantId}\0${key}`); }
}
export class SqliteDshBotActionReceiptStore implements DshBotActionReceiptStoreV1 {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS dsh_bot_action_receipts (
      tenant_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, signature TEXT NOT NULL,
      claimed_at INTEGER NOT NULL, result TEXT, PRIMARY KEY(tenant_id, idempotency_key)) STRICT;`);
  }
  close() { this.db.close(); }
  claim(tenantId: string, key: string, signature: string, nowMs: number) {
    const prior = this.db.prepare("SELECT signature, claimed_at AS claimedAt, result FROM dsh_bot_action_receipts WHERE tenant_id=? AND idempotency_key=?")
      .get(tenantId, key) as { signature: string; claimedAt: number; result: string | null } | undefined;
    if (prior) {
      if (prior.signature !== signature) throw new Error("This bot action receipt belongs to another request");
      if (prior.result) return { state: "done" as const, result: JSON.parse(prior.result) as Record<string, unknown> };
      if (nowMs - prior.claimedAt < RECEIPT_LEASE_MS) return { state: "pending" as const };
      this.db.prepare("UPDATE dsh_bot_action_receipts SET claimed_at=? WHERE tenant_id=? AND idempotency_key=?").run(nowMs, tenantId, key);
      return { state: "claimed" as const };
    }
    this.db.prepare("INSERT INTO dsh_bot_action_receipts(tenant_id,idempotency_key,signature,claimed_at) VALUES(?,?,?,?)")
      .run(tenantId, key, signature, nowMs);
    return { state: "claimed" as const };
  }
  complete(tenantId: string, key: string, result: Record<string, unknown>) {
    this.db.prepare("UPDATE dsh_bot_action_receipts SET result=? WHERE tenant_id=? AND idempotency_key=?")
      .run(JSON.stringify(result), tenantId, key);
  }
  release(tenantId: string, key: string) {
    this.db.prepare("DELETE FROM dsh_bot_action_receipts WHERE tenant_id=? AND idempotency_key=? AND result IS NULL").run(tenantId, key);
  }
}

/** Keeps provider credentials and mutations inside DSH's app-owned operations. */
export class DshBotActionAdapter {
  constructor(private readonly operations: DshBotActionOperationsV1, private readonly receipts: DshBotActionReceiptStoreV1 = new MemoryDshBotActionReceiptStore(), private readonly nowMs: () => number = Date.now) {}
  execute(input: DshBotActionRequestV1): Promise<Record<string, unknown>> {
    if (!(DSH_BOT_ACTIONS as readonly string[]).includes(input.action)) throw new Error("Unsupported Discord Stream Hub bot action");
    const minimum = DSH_BOT_ACTION_MINIMUM_ROLE[input.action];
    if (roleLevel(input.actorRole) < roleLevel(minimum)) throw new Error(`${input.action} requires ${minimum} access`);
    const key = String(input.idempotencyKey ?? "").trim().slice(0, 160);
    if (!key || !RECEIPTED_ACTIONS.has(input.action)) return this.dispatch(input);
    return this.executeReceipted(input, key);
  }
  private async executeReceipted(input: DshBotActionRequestV1, key: string): Promise<Record<string, unknown>> {
    const signature = JSON.stringify([input.action, input.actorUserId ?? "", input.simulation === true, input.args]);
    const claim = this.receipts.claim(input.tenantId, key, signature, this.nowMs());
    if (claim.state === "done") return { ...claim.result, duplicate: true };
    if (claim.state === "pending") throw new Error("This bot action is already in progress; retry with the same idempotency key");
    try {
      const result = await this.dispatch(input);
      this.receipts.complete(input.tenantId, key, result);
      return { ...result, duplicate: false };
    } catch (error) { this.receipts.release(input.tenantId, key); throw error; }
  }
  private dispatch(input: DshBotActionRequestV1): Promise<Record<string, unknown>> {
    if (input.action.startsWith("dsh.moderation.")){if(!this.operations.cleanupChannel)throw Error("Channel cleanup is unavailable");return this.operations.cleanupChannel(input);}
    if (input.action==="dsh.shoutouts.guest.remove") {if(!this.operations.removeGuestShoutout)throw Error("Guest shoutout removal is unavailable");return this.operations.removeGuestShoutout(input);}
    if (input.action.startsWith("dsh.calendar.raid.")) { if(!this.operations.raidTrain)throw new Error("Raid Train is unavailable"); return this.operations.raidTrain(input); }
    if (input.action === "dsh.shoutouts.active.read" || input.action === "dsh.shoutouts.live.read") return this.operations.readShoutouts(input, input.action.endsWith(".live.read"));
    if (input.action === "dsh.shoutouts.post") return this.operations.postShoutout(input);
    if (input.action === "dsh.message.delete") { if (!this.operations.deleteMessage) throw new Error("DSH message deletion is unavailable"); return this.operations.deleteMessage(input); }
    if (input.action === "dsh.calendar.read" || input.action === "dsh.calendar.captain.read") return this.operations.readCalendar(input, input.action.endsWith(".captain.read"));
    if (input.action === "dsh.calendar.captain.create" || input.action === "dsh.calendar.event.create") return this.operations.createCalendarEntry(input);
    if (input.action === "dsh.calendar.deploy") return this.operations.deployCalendar(input);
    if (input.action === "dsh.calendar.refresh") return this.operations.refreshCalendar(input);
    if (input.action === "dsh.applications.read") return this.operations.readApplications(input);
    if (input.action === "dsh.applications.deploy") return this.operations.deployApplications(input);
    return this.operations.decideApplication(input);
  }
}

const DSH_BOT_ACTION_MINIMUM_ROLE: Record<DshBotActionIdV1, DshBotActionRequestV1["actorRole"]> = {
  "dsh.moderation.preview": "admin", "dsh.moderation.execute": "admin",
  "dsh.shoutouts.guest.remove": "moderator",
  "dsh.calendar.raid.read": "member", "dsh.calendar.raid.reserve": "member", "dsh.calendar.raid.cancel": "member",
  "dsh.shoutouts.active.read": "member", "dsh.shoutouts.live.read": "member", "dsh.shoutouts.post": "moderator",
  "dsh.message.delete": "admin",
  "dsh.calendar.read": "member", "dsh.calendar.captain.read": "member", "dsh.calendar.captain.create": "member", "dsh.calendar.event.create": "admin", "dsh.calendar.deploy": "admin", "dsh.calendar.refresh": "admin",
  "dsh.applications.read": "admin", "dsh.applications.deploy": "admin", "dsh.applications.decide": "owner",
};
function roleLevel(role: DshBotActionRequestV1["actorRole"]): number { return { guest: 0, member: 1, moderator: 2, admin: 3, owner: 4 }[role]; }
