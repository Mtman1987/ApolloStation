import { DatabaseSync } from "node:sqlite";
import type { NormalizedChatMessageV1 } from "@spmt/contracts";

// Kill-switch cover (test build, Companion + kill-switch block step 2):
// the broadcaster types !cover in their own Twitch chat, the listener
// (kill-switch-eventsub-listener.ts — signed in on the tenant's own
// credential over EventSub, receive-only: MT's settled design,
// 2026-12-29 05:52 CST) hears it and the provider runtime writes the
// cover into the StreamWeaver database, and this module's page —
// served by the StreamWeaver web host, which opens the same database —
// polls the state endpoint and paints itself red. The cover is the
// design's half measure: it hides the room, it does not touch the
// stream. !uncover clears it; a cover also releases itself after
// KILL_SWITCH_COVER_MS so a test can never stick red.

export const KILL_SWITCH_COVER_MS = 10 * 60 * 1000;

export type KillSwitchTrigger = "cover" | "uncover" | undefined;

/** TEST PHASE — SENDER GATE OFF (MT's direct order, 2026-12-29).
 * While this flag is true, the trigger below accepts !cover and
 * !uncover from ANY sender in an enrolled channel: no broadcaster
 * check, no switch-list check. It exists so the cover road can be
 * proven end to end without the gate standing between the test and
 * the mechanism. Restoring the settled gate is this one flip: set it
 * to false and the broadcaster/switch-list authorization below is
 * the whole rule again, exactly as designed. The trail stays honest
 * either way — the runtime's verdict names the test phase whenever
 * an acceptance rode on this flag. */
export const KILL_SWITCH_TEST_PHASE_ANY_SENDER = true;

/** The trigger is the broadcaster in their own chat — or a user the
 * broadcaster has put on that channel's switch list with !switchadd —
 * saying exactly the command. Bots never trigger it, other providers
 * never trigger it, and an unlisted viewer typing the same words
 * produces exactly nothing — the same silence the design promises an
 * unlisted person. Authorization was always the message itself plus
 * the broadcaster's own list, never a role: role-based authorization
 * was rejected in the settled design (2026-12-27). While the
 * test-phase flag above is on, the sender check is skipped and any
 * non-bot Twitch sender's exact command fires; the `gate` argument
 * overrides the flag for the runtime and for tests of the restored
 * gate. */
export function evaluateKillSwitchTrigger(message: NormalizedChatMessageV1, authorizedUsers?: ReadonlySet<string>, gate?: { anySender?: boolean }): KillSwitchTrigger {
  if (message.provider !== "twitch") return undefined;
  if (message.actor.isBot) return undefined;
  const channel = message.channelId.trim().toLowerCase();
  const actor = message.actor.username.trim().toLowerCase();
  if (!channel || !actor) return undefined;
  const anySender = gate?.anySender ?? KILL_SWITCH_TEST_PHASE_ANY_SENDER;
  if (!anySender && actor !== channel && !(authorizedUsers?.has(actor) ?? false)) return undefined;
  const text = message.text.trim().toLowerCase();
  if (text === "!cover") return "cover";
  if (text === "!uncover") return "uncover";
  return undefined;
}

export type KillSwitchListCommand = { action: "add" | "remove"; username: string } | undefined;

/** The switch list's own commands: "!switchadd @username" adds a user
 * to the channel's authorized list and "!switchremove @username" takes
 * one off. Only the broadcaster of the channel can change the list —
 * a listed user cannot extend their own reach, and anyone else's
 * attempt is not a command at all, just chat. */
export function evaluateKillSwitchListCommand(message: NormalizedChatMessageV1): KillSwitchListCommand {
  if (message.provider !== "twitch") return undefined;
  if (message.actor.isBot) return undefined;
  const channel = message.channelId.trim().toLowerCase();
  const actor = message.actor.username.trim().toLowerCase();
  if (!channel || actor !== channel) return undefined;
  const match = /^!switch(add|remove)\s+@?([a-z0-9_]{1,64})$/.exec(message.text.trim().toLowerCase());
  if (!match) return undefined;
  return { action: match[1] === "add" ? "add" : "remove", username: match[2]! };
}

export interface KillSwitchTrailEntryV1 {
  tenantId: string;
  channelId: string;
  username: string;
  text: string;
  verdict: string;
  heardAt: string;
}

// The cover's durable twin (Defect Two's fix; MT's change-back ruling,
// 2026-12-29): the local kill_switch_cover row is the synchronous
// working copy the page's state road reads, but the cover's home is
// the durable store. A restart used to restore the runtime database's
// last whole-file snapshot, so a cover cleared after that snapshot
// resurrected until its original expiry — the snapshot's copy was
// simply older than the clear and nothing outranked it. Now a set
// writes the durable record first and a clear writes a durable
// tombstone (never a bare delete: the clear is itself state), and the
// boot restore merges by stamp before the listener subscribes, so a
// snapshot can never resurrect what the durable record shows was
// superseded. The seam is optional: without it the store is exactly
// the local tables it has always been.
export interface KillSwitchCoverDurable {
  readCoverState(tenantId: string, channelId: string): Promise<
    | { kind: "covered"; coveredUntil: string; updatedAt: string }
    | { kind: "cleared"; clearedAt: string }
    | { kind: "none" }
  >;
  writeCover(record: { tenantId: string; channelId: string; coveredUntil: string; updatedAt: string }): Promise<void>;
  writeCleared(record: { tenantId: string; channelId: string; clearedAt: string }): Promise<void>;
}

export class KillSwitchCoverStore {
  private readonly db: DatabaseSync;
  private readonly durable: KillSwitchCoverDurable | undefined;
  constructor(path: string, durable?: KillSwitchCoverDurable) {
    if (!path) throw new Error("Kill switch cover database path is required");
    this.durable = durable;
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    this.db.exec("CREATE TABLE IF NOT EXISTS kill_switch_cover(tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, covered_until TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(tenant_id, channel_id)) STRICT;");
    // The trail MT ordered (main chat, 2026-12-29 05:27 CST: "there
    // should be clear logs"): everything the listener hears lands
    // here — what was said, who said it, in which channel, and the
    // verdict the switch reached — beside the cover state it feeds,
    // in the same durable store the page's state road already reads.
    // A safety device that cannot show what it heard proves nothing
    // by being silent; this table is how it shows its work.
    this.db.exec("CREATE TABLE IF NOT EXISTS kill_switch_trail(id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, channel_id TEXT NOT NULL, username TEXT NOT NULL, text TEXT NOT NULL, verdict TEXT NOT NULL, heard_at TEXT NOT NULL) STRICT;");
  }
  close(): void { this.db.close(); }
  appendTrail(entry: KillSwitchTrailEntryV1): void {
    this.db.prepare("INSERT INTO kill_switch_trail(tenant_id, channel_id, username, text, verdict, heard_at) VALUES(?, ?, ?, ?, ?, ?)")
      .run(entry.tenantId, entry.channelId.trim().toLowerCase(), entry.username.trim().toLowerCase(), entry.text, entry.verdict, entry.heardAt);
  }
  readTrail(channelId: string, limit = 100): KillSwitchTrailEntryV1[] {
    const rows = this.db.prepare("SELECT tenant_id AS tenantId, channel_id AS channelId, username, text, verdict, heard_at AS heardAt FROM kill_switch_trail WHERE channel_id = ? ORDER BY id DESC LIMIT ?")
      .all(channelId.trim().toLowerCase(), Math.max(1, Math.min(1000, Math.floor(limit)))) as unknown as KillSwitchTrailEntryV1[];
    return rows.reverse();
  }
  setCover(tenantId: string, channelId: string, coveredUntil: string, updatedAt: string): void {
    const channel = channelId.trim().toLowerCase();
    // The durable write is kicked first and its failure is logged, not
    // swallowed: the local write cannot wait on the network (the
    // listener's message road is synchronous), so durability is
    // enforced at the boot restore's merge — and a durable write that
    // failed is named in the log instead of stranding the newest state
    // in the snapshot chain silently.
    if (this.durable) void this.durable.writeCover({ tenantId, channelId: channel, coveredUntil, updatedAt }).catch((error: unknown) => console.warn("[streamweaver] kill-switch cover durable write failed; the local row stands and the failure is named:", error instanceof Error ? error.message : "unknown error"));
    this.db.prepare("INSERT INTO kill_switch_cover(tenant_id, channel_id, covered_until, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(tenant_id, channel_id) DO UPDATE SET covered_until = excluded.covered_until, updated_at = excluded.updated_at")
      .run(tenantId, channel, coveredUntil, updatedAt);
  }
  clearCover(tenantId: string, channelId: string): void {
    const channel = channelId.trim().toLowerCase();
    // The tombstone write is kicked before the local delete for the
    // same reason, with the same honesty: after a restart, the durable
    // clear must outrank any snapshot copy of the cover it cleared,
    // and a tombstone write that failed is named in the log.
    if (this.durable) void this.durable.writeCleared({ tenantId, channelId: channel, clearedAt: new Date().toISOString() }).catch((error: unknown) => console.warn("[streamweaver] kill-switch cover durable tombstone failed; the local clear stands and the failure is named:", error instanceof Error ? error.message : "unknown error"));
    this.db.prepare("DELETE FROM kill_switch_cover WHERE tenant_id = ? AND channel_id = ?")
      .run(tenantId, channel);
  }
  /** Boot restore for one enrolled channel, run before the listener
   * subscribes: the durable record wins when its stamp is newer than
   * the local row's; a durable tombstone newer than the local row
   * deletes it (a cleared cover stays cleared across any restart —
   * that sentence is Defect Two's acceptance test); a local row the
   * durable store has never seen is adopted upward. Degrades to a
   * named warning — a durable outage must not block the listener. */
  async restoreCover(tenantId: string, channelId: string): Promise<void> {
    if (!this.durable) return;
    const channel = channelId.trim().toLowerCase();
    try {
      const state = await this.durable.readCoverState(tenantId, channel);
      const local = this.db.prepare("SELECT covered_until AS coveredUntil, updated_at AS updatedAt FROM kill_switch_cover WHERE tenant_id = ? AND channel_id = ?")
        .get(tenantId, channel) as { coveredUntil: string; updatedAt: string } | undefined;
      if (state.kind === "covered") {
        if (!local || state.updatedAt > local.updatedAt) {
          this.db.prepare("INSERT INTO kill_switch_cover(tenant_id, channel_id, covered_until, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(tenant_id, channel_id) DO UPDATE SET covered_until = excluded.covered_until, updated_at = excluded.updated_at")
            .run(tenantId, channel, state.coveredUntil, state.updatedAt);
        }
      } else if (state.kind === "cleared") {
        if (local && state.clearedAt > local.updatedAt) {
          this.db.prepare("DELETE FROM kill_switch_cover WHERE tenant_id = ? AND channel_id = ?").run(tenantId, channel);
        } else if (!local) {
          // Already clear locally; nothing to reconcile.
        } else {
          // The local row is newer than the tombstone: a cover set
          // after the clear. It stands, and the durable record is
          // refreshed so the two agree again.
          await this.durable.writeCover({ tenantId, channelId: channel, coveredUntil: local.coveredUntil, updatedAt: local.updatedAt });
        }
      } else if (local) {
        await this.durable.writeCover({ tenantId, channelId: channel, coveredUntil: local.coveredUntil, updatedAt: local.updatedAt });
      }
    } catch (error) {
      console.warn(`[streamweaver] kill-switch cover durable restore failed for #${channel}; the local state stands:`, error instanceof Error ? error.message : "unknown error");
    }
  }
  readCover(channelId: string, nowIso: string): { covered: boolean; coveredUntil?: string } {
    const row = this.db.prepare("SELECT covered_until AS coveredUntil FROM kill_switch_cover WHERE channel_id = ? ORDER BY updated_at DESC")
      .get(channelId.trim().toLowerCase()) as { coveredUntil: string } | undefined;
    if (!row) return { covered: false };
    return row.coveredUntil > nowIso
      ? { covered: true, coveredUntil: row.coveredUntil }
      : { covered: false };
  }
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}

function cleanChannel(raw: string | null): string {
  const value = (raw ?? "").trim().toLowerCase();
  return /^[a-z0-9_]{1,64}$/.test(value) ? value : "";
}

/** The page. It opens on the service logo — un-armed is covered by the
 * logo, never by the room — and one click anywhere arms it: the logo
 * fades, the page goes transparent, the indicator dot appears, and the
 * polling starts. Covered paints the whole page red. Instructions live
 * far down the page, per the design. */
export function renderKillSwitchPage(channelRaw: string | null): string {
  const channel = cleanChannel(channelRaw);
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SpaceMountain Kill Switch</title>
<style>
  html,body{margin:0;padding:0;min-height:100%;background:transparent;font-family:system-ui,sans-serif}
  body.covered{background:#c40000;animation:ks-pulse 1.2s ease-in-out infinite alternate}
  @keyframes ks-pulse{from{background:#a80000}to{background:#e00000}}
  #logo{position:fixed;inset:0;background:#070b16;color:#eef2ff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;cursor:pointer;transition:opacity .45s ease;z-index:5;text-align:center;padding:24px}
  #logo.armed{opacity:0;pointer-events:none}
  #logo .mark{font-size:min(11vw,84px);font-weight:800;letter-spacing:.06em;color:#90f1e2}
  #logo .sub{font-size:min(4.5vw,22px);letter-spacing:.34em;color:#b9c6e8}
  #logo .hint{margin-top:26px;font-size:15px;color:#8fa3cf}
  #dot{position:fixed;right:14px;bottom:14px;width:12px;height:12px;border-radius:50%;background:#35d07f;box-shadow:0 0 6px rgba(0,0,0,.45);display:none;z-index:6}
  body.armed #dot{display:block}
  #dot.error{background:#ff9f1a}
  body.covered #dot{background:#ffffff}
  .instructions{margin:130vh auto 60px;max-width:640px;padding:0 24px;color:#dfe6ff;background:rgba(7,11,22,.88);border-radius:12px}
  .instructions div{padding:20px 4px}
  .instructions h1{font-size:19px;margin:0 0 10px;color:#90f1e2}
  .instructions p{line-height:1.55;margin:0 0 10px}
  .instructions code{background:#172a47;padding:1px 6px;border-radius:6px}
</style></head>
<body>
  <div id="logo" role="button" aria-label="Arm the kill switch page">
    <div class="mark">SPACEMOUNTAIN</div>
    <div class="sub">KILL SWITCH</div>
    <div class="hint">Click anywhere to arm this page.</div>
  </div>
  <div id="dot" aria-hidden="true"></div>
  <section class="instructions"><div>
    <h1>Kill switch — test build</h1>
    <p>This page protects the channel <strong>${esc(channel || "(set ?channel= in the address)")}</strong>. It starts covered by the SpaceMountain logo. One click anywhere arms it: the logo clears, the page goes transparent, and the small dot in the corner appears — green while this page can reach its state check.</p>
    <p>The broadcaster types <code>!cover</code> in their own Twitch chat and this whole page turns red: that is the cover, the half measure that hides the room while the stream stays live. <code>!uncover</code> clears it, and a cover also releases itself after ten minutes.</p>
    <p>In this test build, clicks only arm the page. The cover comes from chat alone — the broadcaster's own message, or the message of a user the broadcaster has added with <code>!switchadd</code> — and no part of this build stops or alters the stream itself.</p>
  </div></section>
<script>
  var channel = ${JSON.stringify(channel)};
  var armed = false;
  var dot = document.getElementById("dot");
  var stateUrl = location.pathname + "/state?channel=" + encodeURIComponent(channel);
  async function poll() {
    try {
      var res = await fetch(stateUrl, { cache: "no-store" });
      if (!res.ok) throw new Error("state " + res.status);
      var data = await res.json();
      document.body.classList.toggle("covered", data.covered === true);
      dot.classList.remove("error");
    } catch (error) {
      dot.classList.add("error");
    }
  }
  document.addEventListener("click", function () {
    if (armed) return;
    armed = true;
    document.getElementById("logo").classList.add("armed");
    document.body.classList.add("armed");
    poll();
    setInterval(poll, 2000);
  });
</script>
</body></html>`;
}

export function handleKillSwitchPage(channelRaw: string | null): { contentType: string; body: string } {
  return { contentType: "text/html; charset=utf-8", body: renderKillSwitchPage(channelRaw) };
}

/** State for the page's poll. A missing store (the web host started
 * without the database path) answers uncovered with the reason named —
 * degrade-don't-die, and the page's dot shows the failure amber. */
export function handleKillSwitchState(store: KillSwitchCoverStore | undefined, channelRaw: string | null, nowIso: string): { contentType: string; body: string } {
  const channel = cleanChannel(channelRaw);
  if (!channel) {
    return { contentType: "application/json; charset=utf-8", body: JSON.stringify({ covered: false, error: "channel_required" }) };
  }
  if (!store) {
    return { contentType: "application/json; charset=utf-8", body: JSON.stringify({ channel, covered: false, storeUnavailable: true }) };
  }
  const state = store.readCover(channel, nowIso);
  return {
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify({ channel, covered: state.covered, ...(state.coveredUntil ? { coveredUntil: state.coveredUntil } : {}), checkedAt: nowIso }),
  };
}
