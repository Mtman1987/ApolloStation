import { DatabaseSync } from "node:sqlite";

// YouTube live chat ban ids. YouTube's liveChatBans resource has only
// insert and delete -- there is no list road -- and delete takes the
// ban id that insert returned, not the banned channel id. So a ban
// Apollo places has to remember its id here, in the StreamWeaver
// database beside the other sqlite stores, or unban has nothing to
// lift. Bans placed outside Apollo (or before this store existed)
// have no recorded id and unban fails plainly for them instead of
// pretending.

export class SqliteStreamWeaverYouTubeBanStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    if (!path) throw new Error("YouTube ban store database path is required");
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec("CREATE TABLE IF NOT EXISTS youtube_live_chat_bans(tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, ban_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(tenant_id, user_id)) STRICT;");
  }
  close(): void { this.db.close(); }
  recordBan(tenantId: string, userId: string, banId: string, createdAt: string): void {
    this.db.prepare("INSERT INTO youtube_live_chat_bans(tenant_id, user_id, ban_id, created_at) VALUES(?, ?, ?, ?) ON CONFLICT(tenant_id, user_id) DO UPDATE SET ban_id = excluded.ban_id, created_at = excluded.created_at")
      .run(tenantId, userId.trim(), banId, createdAt);
  }
  banIdFor(tenantId: string, userId: string): string | undefined {
    const row = this.db.prepare("SELECT ban_id AS banId FROM youtube_live_chat_bans WHERE tenant_id = ? AND user_id = ?")
      .get(tenantId, userId.trim()) as { banId: string } | undefined;
    return row?.banId;
  }
  forgetBan(tenantId: string, userId: string): void {
    this.db.prepare("DELETE FROM youtube_live_chat_bans WHERE tenant_id = ? AND user_id = ?")
      .run(tenantId, userId.trim());
  }
}
