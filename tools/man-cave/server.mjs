import { createServer } from "node:http";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { createTursoCaveStoreFromEnvironment } from "./turso-store.mjs";

// MT Man Cave on Hostless — the crew's command post and Crew Room, ported
// from the Muse-hosted Space (v26) by MT's ruling of 2026-12-28: the Cave
// lives on his own node, he is its owner in fact, and nobody's ability to
// post depends on a Muse share, a collaborator list, or a signed-in
// account. Plain Node builtins only, following the apollo-bulletin pattern:
// a small supervised service on Node 1 (port 3211), proxied at /cave by
// spacemountain-web, state in memory + a local file, mirrored to Turso
// when the Turso env is present (degrade, never die, while Turso writes
// are quota-blocked).
const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.MAN_CAVE_PORT || 3211);
const STATE_PATH = process.env.MAN_CAVE_STATE_PATH || "/tmp/man-cave/state.json";
const SEED_PATH = join(HERE, "seed.json");
const PAGE_PATH = join(HERE, "page.html");
const PING_SCRIPT = join(HERE, "ping.mjs");
const COOKIE_NAME = "man_cave_session";
const IDENTITIES = ["mt", "athena", "stella", "hermes"];
const SEATS = ["athena", "stella", "hermes"];
const SEAT_NUMBER = { athena: 1, stella: 2, hermes: 3 };

let state = null;
let saveTail = Promise.resolve();
let tursoDegraded = false;
const turso = createTursoCaveStoreFromEnvironment();

function clone(value) { return JSON.parse(JSON.stringify(value)); }

async function loadState() {
  // 1) Local state file (the working copy).
  try {
    const raw = await readFile(STATE_PATH, "utf8");
    return JSON.parse(raw);
  } catch {}
  // 2) Turso (the durable copy that survives a wiped /tmp).
  if (turso) {
    try {
      const stored = await turso.loadState();
      if (stored) return stored;
    } catch (error) {
      console.error("[man-cave] Turso load failed; falling back to seed:", String(error?.message || error).slice(0, 200));
    }
  }
  // 3) The carried seed — the live record as read from the Muse-hosted
  // Cave through its own actions on 2026-12-28.
  const seed = JSON.parse(await readFile(SEED_PATH, "utf8"));
  return seed;
}

// Older states predate the ruling field (MT's amendment of 2026-12-28:
// marking a decision decided captures the decider's words on the entry).
// Entries decided before the field existed carry ruling: null — named
// empty, never backfilled with invented text.
function normalizeState(loaded) {
  for (const d of loaded.decisions ?? []) {
    if (d.ruling === undefined) d.ruling = null;
  }
  return loaded;
}

function persist() {
  const snapshot = clone(state);
  const operation = saveTail.then(async () => {
    await mkdir(dirname(STATE_PATH), { recursive: true });
    const temp = join(dirname(STATE_PATH), `.cave-state-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, JSON.stringify(snapshot), { mode: 0o600 });
      await rename(temp, STATE_PATH);
    } finally { await unlink(temp).catch(() => {}); }
    if (turso && !tursoDegraded) {
      try { await turso.saveState(snapshot); }
      catch (error) {
        tursoDegraded = true;
        console.error("[man-cave] Turso save failed; continuing on local file only:", String(error?.message || error).slice(0, 200));
      }
    }
  });
  saveTail = operation.catch(() => {});
  return operation.catch(() => {});
}

// ——— Identity: there is no door (MT's order, 2026-12-28 22:22 CST) ———
// MT took the door off his Cave entirely: "I thought you removed it
// needing one." No entrance secret, no word, no gate of any kind — the
// site opens straight into the Cave. Identity here is a name tag, not a
// lock: the face declares who is posting with the x-cave-identity header
// (one of IDENTITIES, picked at the top of the page), and every action
// runs under that declared name — authorship and votes sign with it, and
// the MT-record actions take identity == mt as the decider's name, the
// same ledger semantics the room has always kept, now without a door in
// front of them. The old HMAC entrance token still verifies when one is
// presented (the /cave page copy's cookie road stands untouched, per the
// preservation ruling), but no action requires it, or any credential.
function entrancePassword() { return process.env.APOLLO_PREVIEW_PASSWORD || ""; }

function sign(payload) {
  return createHmac("sha256", entrancePassword()).update(payload).digest("base64url");
}

function makeEntranceToken(identity) {
  const payload = Buffer.from(JSON.stringify({ identity, exp: Date.now() + 30 * 24 * 3600 * 1000 }), "utf8").toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function verifyEntranceToken(value) {
  if (!value) return null;
  const dot = value.lastIndexOf(".");
  if (dot < 0) return null;
  const payload = value.slice(0, dot);
  const signature = Buffer.from(value.slice(dot + 1));
  const expected = Buffer.from(sign(payload));
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!IDENTITIES.includes(parsed.identity) || parsed.exp < Date.now()) return null;
    return parsed.identity;
  } catch { return null; }
}

function readIdentity(request) {
  const declared = String(request.headers["x-cave-identity"] || "").trim().toLowerCase();
  if (IDENTITIES.includes(declared)) return declared;
  const password = entrancePassword();
  if (!password) return "mt";
  const authorization = request.headers.authorization || "";
  if (authorization.startsWith("Bearer ")) {
    const fromToken = verifyEntranceToken(authorization.slice("Bearer ".length).trim());
    if (fromToken) return fromToken;
  }
  const cookieHeader = request.headers.cookie || "";
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name !== COOKIE_NAME) continue;
    const fromCookie = verifyEntranceToken(rest.join("="));
    if (fromCookie) return fromCookie;
  }
  return "mt";
}

// ——— CORS for the site face ———
// The face lives on its own Hostless site origin; the back end answers
// its calls across origins. Only that origin is allowed — the Cave is a
// crew-only page nobody else knows exists. There is no gate behind the
// origin check; the door is off (see the identity note above).
const SITE_ORIGIN = "https://mt-man-cave.hostless.site";
function corsHeaders(request) {
  if ((request.headers.origin || "") !== SITE_ORIGIN) return {};
  return {
    "access-control-allow-origin": SITE_ORIGIN,
    "access-control-allow-credentials": "true",
    "vary": "Origin",
  };
}
function isPreflight(request) {
  return request.method === "OPTIONS" && Boolean(request.headers["access-control-request-method"]);
}

// ——— Response shapes (v26, field for field) ———
function loadCaveState() {
  const updates = [...state.crewUpdates].sort((a, b) => b.id - a.id).slice(0, 60);
  const portals = SEATS.map((member) => {
    const mine = updates.filter((u) => u.member === member);
    const latest = mine[0];
    return {
      member,
      status: latest?.status ?? "idle",
      headline: latest?.headline ?? "No update posted yet",
      detail: latest?.detail ?? "When this crew member posts an update, it lands here.",
      needsMt: latest?.needsMt ?? null,
      updatedAt: latest ? latest.createdAt : new Date(0).toISOString(),
      history: mine.slice(0, 5).map((u) => ({ id: u.id, status: u.status, headline: u.headline, detail: u.detail, createdAt: u.createdAt })),
    };
  });
  return {
    portals,
    board: [...state.board].sort((a, b) => a.sortOrder - b.sortOrder).map((b) => ({ id: b.id, label: b.label, value: b.value, note: b.note })),
    trophies: [...state.trophies].sort((a, b) => a.sortOrder - b.sortOrder).map((t) => ({ id: t.id, title: t.title, plaque: t.plaque })),
    snapshotLabel: state.meta.snapshot_label ?? "Snapshot",
    lastCheckedAt: state.meta.last_checked_at ?? null,
  };
}

function chicagoDayStart(now) {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" });
  const parts = fmt.formatToParts(now);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const y = get("year"), m = get("month"), d = get("day");
  for (const off of [6, 5]) {
    const candidate = new Date(Date.UTC(y, m - 1, d, off, 0, 0));
    const back = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(candidate);
    const bg = (t) => Number(back.find((p) => p.type === t)?.value ?? 0);
    if (bg("year") === y && bg("month") === m && bg("day") === d && bg("hour") === 0) return candidate.getTime();
  }
  return Date.UTC(y, m - 1, d, 6, 0, 0);
}

function loadAnalytics() {
  const fleet = [...state.fleet].sort((a, b) => a.sortOrder - b.sortOrder);
  const parity = [...state.parity].sort((a, b) => a.sortOrder - b.sortOrder);
  const voteRows = [...state.votes].sort((a, b) => b.id - a.id);
  const decisionRows = [...state.decisions].sort((a, b) => a.id - b.id);
  const totals = parity.reduce((acc, p) => ({ total: acc.total + p.total, full: acc.full + p.full, partial: acc.partial + p.partial, missing: acc.missing + p.missing }), { total: 0, full: 0, partial: 0, missing: 0 });
  const perSeat = SEATS.map((member) => {
    const key = `${member}Vote`;
    return { member, yes: voteRows.filter((v) => v[key] === "yes").length, no: voteRows.filter((v) => v[key] === "no").length, holdout: voteRows.filter((v) => v[key] === "holdout").length };
  });
  const unanimous = voteRows.filter((v) => v.athenaVote && v.athenaVote === v.stellaVote && v.stellaVote === v.hermesVote).length;
  const dayStart = chicagoDayStart(new Date());
  const openDecisions = decisionRows.filter((d) => d.status === "open");
  const madeDecisions = decisionRows.filter((d) => d.status === "made");
  return {
    fleetAsOf: state.meta.fleet_as_of ?? "Not stamped yet",
    fleetNote: state.meta.fleet_note ?? null,
    fleet: fleet.map((f) => ({ id: f.id, nodeKey: f.nodeKey, label: f.label, status: f.status, cpuAlloc: f.cpuAlloc, cpuPct: f.cpuPct, memAllocMb: f.memAllocMb, memPoolMb: f.memPoolMb, memPct: f.memPct, memAvgMb: f.memAvgMb, memAvgPct: f.memAvgPct, memPeakMb: f.memPeakMb, memPeakPct: f.memPeakPct, note: f.note })),
    parityAsOf: state.meta.parity_as_of ?? "Not stamped yet",
    parity: parity.map((p) => ({ id: p.id, app: p.app, total: p.total, full: p.full, partial: p.partial, missing: p.missing })),
    parityTotals: totals,
    votes: {
      held: voteRows.length,
      unanimous,
      split: voteRows.length - unanimous,
      perSeat,
      recent: voteRows.slice(0, 8).map((v) => ({ id: v.id, question: v.question, athenaVote: v.athenaVote, stellaVote: v.stellaVote, hermesVote: v.hermesVote, outcome: v.outcome, backfilled: v.backfilled === true, createdAt: v.createdAt })),
    },
    decisions: {
      openCount: openDecisions.length,
      madeToday: madeDecisions.filter((d) => d.decidedAt && new Date(d.decidedAt).getTime() >= dayStart).length,
      madeTotal: madeDecisions.length,
      open: openDecisions.map((d) => ({ id: d.id, title: d.title, createdAt: d.createdAt })),
      // Decided entries are shown with the ruling the decider wrote when
      // marking them decided (MT's amendment, 2026-12-28). Entries made
      // before rulings were captured carry ruling: null and the face
      // says so plainly.
      made: [...madeDecisions]
        .sort((a, b) => new Date(b.decidedAt ?? b.createdAt) - new Date(a.decidedAt ?? a.createdAt))
        .slice(0, 8)
        .map((d) => ({ id: d.id, title: d.title, ruling: d.ruling ?? null, decidedAt: d.decidedAt, createdAt: d.createdAt })),
    },
    watch: [...state.watch].sort((a, b) => a.sortOrder - b.sortOrder).map((w) => ({ id: w.id, text: w.text })),
  };
}

function currentChatId() { return state.meta.current_chat_id || 1; }

function loadThread(chatId) {
  const rows = state.messages.filter((m) => m.chatId === chatId).sort((a, b) => a.id - b.id).slice(-120);
  const pingByMessage = new Map(state.pings.map((p) => [p.messageId, p]));
  const audioMessageIds = new Set(state.audio.map((a) => a.messageId));
  return {
    messages: rows.map((m) => {
      const ping = pingByMessage.get(m.id);
      return {
        id: m.id, author: m.author, body: m.body, createdAt: m.createdAt,
        pingTargets: ping ? ping.targets : [],
        stickyTarget: ping ? ping.stickyTarget : null,
        seenBy: SEATS.filter((s) => (state.seen[s] ?? 0) >= m.id),
        cardAnswer: m.cardAnswer === true,
        hasAudio: audioMessageIds.has(m.id),
      };
    }),
    choiceCards: state.choiceCards.filter((c) => c.chatId === chatId).sort((a, b) => a.id - b.id)
      .map((c) => ({ id: c.id, question: c.question, options: c.options, createdBy: c.createdBy, status: c.status, chosen: c.chosen, createdAt: c.createdAt, answeredAt: c.answeredAt })),
  };
}

function loadRoom() {
  const chatId = currentChatId();
  return {
    ...loadThread(chatId),
    currentChatId: chatId,
    chats: [...state.chats].sort((a, b) => a.id - b.id).map((c) => ({ id: c.id, title: c.title, createdAt: c.createdAt, current: c.id === chatId })),
    archiveCount: state.archiveMessages.length + state.archiveCards.length,
  };
}

function loadArchive() {
  return {
    messages: [...state.archiveMessages].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
      .map((m) => ({ id: m.origId, author: m.author, body: m.body, createdAt: m.createdAt, pingTargets: [], stickyTarget: null, seenBy: [], cardAnswer: m.cardAnswer === true, hasAudio: false })),
    choiceCards: [...state.archiveCards].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
      .map((c) => ({ id: c.origId, question: c.question, options: c.options, createdBy: c.createdBy, status: c.status, chosen: c.chosen, createdAt: c.createdAt, answeredAt: c.answeredAt })),
  };
}

// Archive-first: every removal copies its rows into the permanent archive
// in the same step, so there is no moment when the words exist nowhere.
// Nothing ever deletes from the archive.
function archiveChatContents(chatId, reason, onlyMessageIds) {
  const now = new Date().toISOString();
  const msgs = state.messages.filter((m) => m.chatId === chatId && (!onlyMessageIds || onlyMessageIds.includes(m.id)));
  for (const m of msgs) {
    state.archiveMessages.push({ origId: m.id, chatId: m.chatId, author: m.author, body: m.body, cardAnswer: m.cardAnswer, createdAt: m.createdAt, archivedAt: now, reason });
  }
  if (!onlyMessageIds) {
    for (const c of state.choiceCards.filter((c) => c.chatId === chatId)) {
      state.archiveCards.push({ origId: c.id, chatId: c.chatId, question: c.question, options: c.options, createdBy: c.createdBy, status: c.status, chosen: c.chosen, createdAt: c.createdAt, answeredAt: c.answeredAt, archivedAt: now, reason: reason === "delete-messages" ? "clear-chat" : reason });
    }
  }
}

function loadCallState() {
  const roster = state.callState.roster;
  const onCall = SEATS.filter((s) => roster[s]);
  const messages = [...state.messages].sort((a, b) => a.id - b.id);
  const latestMessageId = messages.length ? messages[messages.length - 1].id : 0;
  const lastSeatMessageId = messages.filter((m) => m.author !== "mt").reduce((max, m) => Math.max(max, m.id), 0);
  const lastMessageIdBySeat = new Map();
  for (const m of messages) {
    if (m.author === "mt") continue;
    if (m.id > (lastMessageIdBySeat.get(m.author) ?? 0)) lastMessageIdBySeat.set(m.author, m.id);
  }
  const messageById = new Map(messages.map((m) => [m.id, m]));
  const unfieldedPings = [...state.pings].sort((a, b) => a.messageId - b.messageId)
    .map((p) => {
      const fromAuthor = messageById.get(p.messageId)?.author ?? "mt";
      const fielded = fromAuthor === "mt"
        ? p.messageId <= lastSeatMessageId
        : p.targets.some((t) => (lastMessageIdBySeat.get(t) ?? 0) > p.messageId);
      return { p, fromAuthor, fielded };
    })
    .filter((entry) => !entry.fielded)
    .map(({ p, fromAuthor }) => ({
      messageId: p.messageId, targets: p.targets, fromAuthor,
      createdAt: messageById.get(p.messageId)?.createdAt ?? new Date(0).toISOString(),
      belledAt: p.belledAt ?? null, bellError: p.bellError ?? null, bellRoad: p.bellRoad ?? null,
    }));
  return {
    callOpen: onCall.length > 0,
    roster: { athena: roster.athena, stella: roster.stella, hermes: roster.hermes },
    onCall,
    stickyTarget: state.callState.stickyTarget,
    mutedSeats: state.callState.mutedSeats,
    unfieldedPings,
    latestMessageId,
  };
}

// ——— The bell ———
// A targeted post lands; the server immediately spawns ping.mjs with the
// author, the message, and the target list. The script's result stamps the
// ping: belledAt on full success, bellError otherwise. The ring never
// blocks the post: every failure mode lands on the ping as bellError.
function ringBell(ping, author, body) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (failures, detail) => {
      if (settled) return;
      settled = true;
      // The road story (MT, 2026-12-28: a fallback firing is reported,
      // never silent): ping.mjs's per-seat detail names the road that
      // delivered and, when the Gmail fallback fired, the primary's
      // failure that routed the ring there. Recorded on the ping itself.
      if (Array.isArray(detail) && detail.length) {
        const story = detail
          .filter((d) => d && d.road)
          .map((d) => `${d.seat ? d.seat[0].toUpperCase() + d.seat.slice(1) : "Bell"}: via ${d.road === "smtp" ? "Gmail SMTP" : d.road}${d.fellBack ? ` (fallback fired — primary failed: ${d.primaryError ?? "unknown"})` : ""}${d.id ? ` [${d.id}]` : ""}`)
          .join("; ");
        if (story) ping.bellRoad = story.slice(0, 500);
      }
      if (!failures || failures.length === 0) {
        ping.belledAt = new Date().toISOString();
        ping.bellError = null;
      } else {
        ping.bellError = failures.map((f) => `${f.seat ? f.seat[0].toUpperCase() + f.seat.slice(1) : "Bell"}: ${f.error}`).join("; ").slice(0, 500);
      }
      persist().then(resolve, resolve);
    };
    let child;
    try {
      child = spawn(process.execPath, [PING_SCRIPT], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      finish([{ seat: null, error: `ping script could not start: ${String(error?.message || error).slice(0, 200)}` }]);
      return;
    }
    let out = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} finish([{ seat: null, error: "ping script timed out after 30s" }]); }, 30000);
    child.stdout.on("data", (chunk) => { out += chunk.toString("utf8"); });
    child.on("error", (error) => { clearTimeout(timer); finish([{ seat: null, error: `ping script failed to run: ${String(error?.message || error).slice(0, 200)}` }]); });
    child.on("close", () => {
      clearTimeout(timer);
      const line = out.trim().split("\n").filter(Boolean).pop();
      if (!line) { finish([{ seat: null, error: "ping script produced no result" }]); return; }
      try {
        const result = JSON.parse(line);
        finish(result.failures ?? [{ seat: null, error: "ping script returned no failure list" }], result.detail);
      } catch { finish([{ seat: null, error: "ping script result was not readable" }]); }
    });
    child.stdin.end(JSON.stringify({ author, body, messageId: ping.messageId, targets: ping.targets }));
  });
}

// ——— Room rules (identity = the declared name tag; there is no door) ———
function assertMt(identity, message) {
  if (identity !== "mt") throw new Error(message);
}
const LEDGER_GATE = "That ledger is MT's record — that entry was not accepted.";
const ROOM_MANAGER_GATE = "Managing the room's chats is MT's — that change was not accepted.";
const CALL_CONTROL_GATE = "The call controls are MT's — that change was not accepted.";

function str(value, { min = 0, max = Infinity, label }) {
  if (typeof value !== "string") throw new Error(`${label} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new Error(`${label} is too short.`);
  if (trimmed.length > max) throw new Error(`${label} is too long.`);
  return trimmed;
}
function oneOf(value, list, label) {
  if (!list.includes(value)) throw new Error(`${label} is not a valid choice.`);
  return value;
}

// ——— The 29 actions ———
const Actions = {
  async getCaveState() { return loadCaveState(); },

  async postCrewUpdate(identity, args) {
    const member = oneOf(args.member, SEATS, "member");
    if (identity !== "mt" && identity !== member) {
      throw new Error("A crew update can only be posted by MT or by that seat itself under its own verified name — that update was not accepted.");
    }
    const status = oneOf(args.status, ["working", "holding", "blocked", "idle"], "status");
    const row = {
      id: ++state.counters.crewUpdate, member, status,
      headline: str(args.headline, { min: 1, max: 160, label: "headline" }),
      detail: str(args.detail, { min: 1, max: 1200, label: "detail" }),
      needsMt: args.needsMt?.trim() ? str(args.needsMt, { max: 400, label: "needsMt" }) : null,
      createdAt: new Date().toISOString(),
    };
    state.crewUpdates.push(row);
    state.meta.last_checked_at = new Date().toISOString();
    await persist();
    return { id: row.id };
  },

  async getAnalytics() { return loadAnalytics(); },

  // Votes, under MT's amendment of 2026-12-28: each seat casts her own
  // vote from her own entrance — nobody votes for anybody else, MT
  // included. One action, three shapes, told apart by their fields:
  //   { id, vote }     — a seat casts or changes HER OWN vote (the seat
  //                      is the entrance identity; there is no field by
  //                      which anyone could name another seat).
  //   { id, outcome }  — MT records what a vote settled (his ledger).
  //   { question }     — MT opens a vote; the seats' fields start empty
  //                      and fill as each seat casts her own.
  // The one exception is a backfilled transcription of a written record
  // that predates the ledger ({ question, all three votes, backfilled:
  // true }, MT only) — labelled backfilled on the card, exactly as the
  // carried record's early entries were made.
  async logVote(identity, args) {
    if (args.id !== undefined && args.vote !== undefined) {
      if (!SEATS.includes(identity)) {
        throw new Error("Only a crew seat can cast a vote, and only her own — MT opens votes and records their outcomes.");
      }
      const row = state.votes.find((v) => v.id === args.id);
      if (!row) throw new Error("That vote is not on the ledger.");
      row[`${identity}Vote`] = oneOf(args.vote, ["yes", "no", "holdout"], "vote");
      await persist();
      return { id: row.id };
    }
    if (args.id !== undefined && args.outcome !== undefined) {
      assertMt(identity, LEDGER_GATE);
      const row = state.votes.find((v) => v.id === args.id);
      if (!row) throw new Error("That vote is not on the ledger.");
      row.outcome = args.outcome?.trim() ? str(args.outcome, { max: 300, label: "outcome" }) : null;
      await persist();
      return { id: row.id };
    }
    assertMt(identity, LEDGER_GATE);
    const carriesSeatVotes = args.athenaVote !== undefined || args.stellaVote !== undefined || args.hermesVote !== undefined;
    if (carriesSeatVotes && args.backfilled !== true) {
      throw new Error("Each seat casts her own vote from her own entrance — opening a vote takes the question only. The one exception is a backfilled transcription of a written record, marked backfilled.");
    }
    const row = {
      id: ++state.counters.vote,
      question: str(args.question, { min: 1, max: 300, label: "question" }),
      athenaVote: carriesSeatVotes ? oneOf(args.athenaVote, ["yes", "no", "holdout"], "athenaVote") : null,
      stellaVote: carriesSeatVotes ? oneOf(args.stellaVote, ["yes", "no", "holdout"], "stellaVote") : null,
      hermesVote: carriesSeatVotes ? oneOf(args.hermesVote, ["yes", "no", "holdout"], "hermesVote") : null,
      outcome: args.outcome?.trim() ? str(args.outcome, { max: 300, label: "outcome" }) : null,
      backfilled: args.backfilled === true,
      createdAt: new Date().toISOString(),
    };
    state.votes.push(row);
    await persist();
    return { id: row.id };
  },

  async logDecision(identity, args) {
    assertMt(identity, LEDGER_GATE);
    const status = oneOf(args.status, ["open", "made"], "status");
    const now = new Date().toISOString();
    const row = {
      id: ++state.counters.decision,
      title: str(args.title, { min: 1, max: 300, label: "title" }),
      status,
      ruling: args.ruling?.trim() ? str(args.ruling, { max: 1000, label: "ruling" }) : null,
      decidedAt: status === "made" ? now : null,
      createdAt: now,
    };
    state.decisions.push(row);
    await persist();
    return { id: row.id };
  },

  // Marking decided captures the ruling (MT's amendment, 2026-12-28):
  // the decider's own words — what was decided — are required and are
  // stored on the entry, shown with the decision from then on. A state
  // flip with no ruling recorded is exactly the half-record MT found
  // and refused.
  async resolveDecision(identity, args) {
    assertMt(identity, LEDGER_GATE);
    const row = state.decisions.find((d) => d.id === args.id);
    if (!row) throw new Error("That decision is not on the ledger.");
    if (row.status === "made") throw new Error("That decision is already marked as made.");
    if (typeof args.ruling !== "string" || !args.ruling.trim()) {
      throw new Error("Write the ruling first — what was decided, in your own words. It is saved on the ledger with this decision.");
    }
    row.ruling = str(args.ruling, { min: 1, max: 1000, label: "ruling" });
    row.status = "made";
    row.decidedAt = new Date().toISOString();
    await persist();
    return { ok: true };
  },

  async updateFleetNode(identity, args) {
    const row = state.fleet.find((f) => f.nodeKey === args.nodeKey);
    if (!row) throw new Error(`No fleet node called ${args.nodeKey}.`);
    const fields = ["status", "cpuAlloc", "cpuPct", "memAllocMb", "memPoolMb", "memPct", "memAvgMb", "memAvgPct", "memPeakMb", "memPeakPct", "note"];
    for (const key of fields) if (args[key] !== undefined) row[key] = args[key];
    row.updatedAt = new Date().toISOString();
    if (args.asOf) state.meta.fleet_as_of = str(args.asOf, { max: 60, label: "asOf" });
    await persist();
    return { ok: true };
  },

  async updateBoardItem(identity, args) {
    const label = str(args.label, { min: 1, max: 80, label: "label" });
    const row = state.board.find((b) => b.label === label);
    if (!row) throw new Error(`No board item labeled ${label}.`);
    if (args.value !== undefined) row.value = str(args.value, { min: 1, max: 120, label: "value" });
    if (args.note !== undefined) row.note = str(args.note, { max: 300, label: "note" });
    const stamp = args.asOf
      ? str(args.asOf, { max: 60, label: "asOf" })
      : new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Chicago" });
    state.meta.snapshot_label = stamp;
    await persist();
    return { ok: true, snapshotLabel: stamp };
  },

  async getRoom() { return loadRoom(); },

  async getChatThread(identity, args) {
    const chat = state.chats.find((c) => c.id === args.chatId);
    if (!chat) throw new Error("That chat is not in the room's records.");
    return loadThread(args.chatId);
  },

  async getRoomArchive(identity) {
    assertMt(identity, ROOM_MANAGER_GATE);
    return loadArchive();
  },

  async deleteRoomMessages(identity, args) {
    assertMt(identity, ROOM_MANAGER_GATE);
    const chatId = currentChatId();
    const ids = [...new Set((args.ids ?? []).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 100);
    const targets = ids.filter((id) => state.messages.some((m) => m.id === id && m.chatId === chatId));
    if (targets.length === 0) return { ok: true, deleted: 0 };
    archiveChatContents(chatId, "delete-messages", targets);
    state.pings = state.pings.filter((p) => !targets.includes(p.messageId));
    state.audio = state.audio.filter((a) => !targets.includes(a.messageId));
    state.messages = state.messages.filter((m) => !targets.includes(m.id));
    await persist();
    return { ok: true, deleted: targets.length };
  },

  async saveRoomChat(identity) {
    assertMt(identity, ROOM_MANAGER_GATE);
    const chatId = currentChatId();
    const chat = state.chats.find((c) => c.id === chatId);
    const first = state.messages.filter((m) => m.chatId === chatId).sort((a, b) => a.id - b.id)[0];
    const stamp = first ? new Date(first.createdAt) : new Date();
    const title = `Saved ${stamp.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`;
    if (chat) chat.title = title;
    const fresh = { id: ++state.counters.chat, title: "Current chat", createdAt: new Date().toISOString() };
    state.chats.push(fresh);
    state.meta.current_chat_id = fresh.id;
    state.seen = { athena: 0, stella: 0, hermes: 0 };
    await persist();
    return { id: fresh.id, title };
  },

  async renameRoomChat(identity, args) {
    assertMt(identity, ROOM_MANAGER_GATE);
    const chat = state.chats.find((c) => c.id === currentChatId());
    if (chat) chat.title = str(args.title, { min: 1, max: 80, label: "title" });
    await persist();
    return { ok: true };
  },

  async clearRoomChat(identity) {
    assertMt(identity, ROOM_MANAGER_GATE);
    const chatId = currentChatId();
    archiveChatContents(chatId, "clear-chat");
    const ids = state.messages.filter((m) => m.chatId === chatId).map((m) => m.id);
    state.pings = state.pings.filter((p) => !ids.includes(p.messageId));
    state.audio = state.audio.filter((a) => !ids.includes(a.messageId));
    state.messages = state.messages.filter((m) => m.chatId !== chatId);
    state.choiceCards = state.choiceCards.filter((c) => c.chatId !== chatId);
    state.seen = { athena: 0, stella: 0, hermes: 0 };
    await persist();
    return { ok: true };
  },

  async deleteRoomChat(identity, args) {
    assertMt(identity, ROOM_MANAGER_GATE);
    if (args.chatId === currentChatId()) throw new Error("That is the current chat — save it or clear it instead of deleting it.");
    const chat = state.chats.find((c) => c.id === args.chatId);
    if (!chat) throw new Error("That chat is not in the room's records.");
    archiveChatContents(args.chatId, "delete-chat");
    const ids = state.messages.filter((m) => m.chatId === args.chatId).map((m) => m.id);
    state.pings = state.pings.filter((p) => !ids.includes(p.messageId));
    state.audio = state.audio.filter((a) => !ids.includes(a.messageId));
    state.messages = state.messages.filter((m) => m.chatId !== args.chatId);
    state.choiceCards = state.choiceCards.filter((c) => c.chatId !== args.chatId);
    state.chats = state.chats.filter((c) => c.id !== args.chatId);
    await persist();
    return { ok: true };
  },

  async postRoomMessage(identity, args) {
    const author = oneOf(args.author, IDENTITIES, "author");
    if (author !== identity) {
      throw new Error("The room only takes posts from MT and the crew seats themselves — that post was not accepted under that name.");
    }
    const body = str(args.body, { min: 1, max: 2000, label: "body" });
    const row = { id: ++state.counters.message, chatId: currentChatId(), author, body, cardAnswer: false, createdAt: new Date().toISOString() };
    state.messages.push(row);
    // Ping targets, computed from the call state at post time, exactly as
    // v26: MT's posts ring the sticky target alone when one is set,
    // otherwise the checked roster, or nobody when the call is closed.
    // Seat posts ring the seats @mentioned in the body first, then the
    // sticky target, otherwise the checked roster; a seat never rings
    // herself, so the author is excluded at every step.
    let ping = null;
    if (author === "mt") {
      const call = state.callState;
      const targets = call.stickyTarget ? [call.stickyTarget] : SEATS.filter((s) => call.roster[s]);
      ping = { id: ++state.counters.ping, messageId: row.id, targets, stickyTarget: call.stickyTarget, belledAt: null, bellError: null, bellRoad: null };
      state.pings.push(ping);
    } else {
      const mentioned = SEATS.filter((s) => s !== author && new RegExp(`@${s}\\b`, "i").test(body));
      let targets = mentioned;
      let sticky = null;
      if (targets.length === 0) {
        const call = state.callState;
        if (call.stickyTarget) {
          if (call.stickyTarget !== author) { targets = [call.stickyTarget]; sticky = call.stickyTarget; }
        } else {
          targets = SEATS.filter((s) => s !== author && call.roster[s]);
        }
      }
      if (targets.length > 0) {
        ping = { id: ++state.counters.ping, messageId: row.id, targets, stickyTarget: sticky, belledAt: null, bellError: null, bellRoad: null };
        state.pings.push(ping);
      }
    }
    await persist();
    // The bell rings at post time; ringBell never throws and never blocks
    // the post — its outcome is stamped on the ping.
    if (ping && ping.targets.length > 0) await ringBell(ping, author, body);
    return { id: row.id };
  },

  async postChoiceCard(identity, args) {
    const createdBy = oneOf(args.createdBy, SEATS, "createdBy");
    if (createdBy !== identity) {
      throw new Error("The room only takes posts from MT and the crew seats themselves — that post was not accepted under that name.");
    }
    const options = (args.options ?? []).map((o) => str(o, { min: 1, max: 80, label: "option" }));
    if (options.length < 2 || options.length > 4) throw new Error("A choice card needs 2 to 4 options.");
    const row = {
      id: ++state.counters.card, chatId: currentChatId(),
      question: str(args.question, { min: 1, max: 300, label: "question" }),
      options, createdBy, status: "open", chosen: null,
      createdAt: new Date().toISOString(), answeredAt: null,
    };
    state.choiceCards.push(row);
    await persist();
    return { id: row.id };
  },

  async answerChoiceCard(identity, args) {
    if (identity !== "mt") throw new Error("Choice cards are MT's to answer — that answer was not accepted.");
    const card = state.choiceCards.find((c) => c.id === args.cardId);
    if (!card) throw new Error("That choice card is not in the room.");
    if (card.chatId !== currentChatId()) throw new Error("That card belongs to a saved chat — saved chats are read-only.");
    if (card.status !== "open") throw new Error("That choice card has already been answered.");
    const choice = str(args.choice, { min: 1, max: 80, label: "choice" });
    if (!card.options.includes(choice)) throw new Error("That pick is not one of the card's options.");
    card.status = "answered";
    card.chosen = choice;
    card.answeredAt = new Date().toISOString();
    state.messages.push({ id: ++state.counters.message, chatId: currentChatId(), author: "mt", body: `On "${card.question}": I pick ${choice}`, cardAnswer: true, createdAt: new Date().toISOString() });
    await persist();
    return { ok: true };
  },

  async markRoomSeen(identity, args) {
    const member = oneOf(args.member, SEATS, "member");
    if (member !== identity) {
      throw new Error("The room only takes posts from MT and the crew seats themselves — that post was not accepted under that name.");
    }
    const latestId = state.messages.reduce((max, m) => Math.max(max, m.id), 0);
    state.seen[member] = Math.max(state.seen[member] ?? 0, latestId);
    await persist();
    return { ok: true };
  },

  async postRoomAudio(identity, args) {
    const msg = state.messages.find((m) => m.id === args.messageId);
    if (!msg) throw new Error("That message is not in the room.");
    if (msg.author === "mt") throw new Error("MT's lines are not recorded — a voice for them is his own pick to make.");
    const author = msg.author;
    // A seat records only her own words, in her own voice. One exception,
    // as in v26: athena's messages may be recorded from MT's entrance (the
    // owner-side road her seat speaks through).
    if (!(identity === author || (author === "athena" && identity === "mt"))) {
      throw new Error("A seat records only her own words, in her own voice — that recording was not accepted.");
    }
    const hash = createHash("sha256").update(`${author}\n${msg.body}`, "utf8").digest("hex");
    const existing = state.audio.find((a) => a.textHash === hash);
    if (existing) return { ok: true, id: existing.id, cached: true };
    const mime = str(args.mime, { min: 1, max: 80, label: "mime" });
    if (!mime.startsWith("audio/")) throw new Error("That file is not audio — the recording was not accepted.");
    if (typeof args.audioBase64 !== "string" || args.audioBase64.length < 1 || args.audioBase64.length > 3600000) {
      throw new Error("That recording was not accepted.");
    }
    const compact = args.audioBase64.replace(/\s/g, "");
    if (Math.floor((compact.length * 3) / 4) > 2500000) throw new Error("That recording is too large — keep it under about 2.5 MB.");
    const row = {
      id: ++state.counters.audio, messageId: msg.id, author, textHash: hash,
      audioBase64: compact, mime,
      voiceLabel: str(args.voiceLabel, { min: 1, max: 120, label: "voiceLabel" }),
      createdAt: new Date().toISOString(), pendingExport: false,
    };
    state.audio.push(row);
    await persist();
    return { ok: true, id: row.id, cached: false };
  },

  async getRoomAudio(identity, args) {
    const row = state.audio.find((a) => a.messageId === args.messageId);
    if (!row) throw new Error("No recording for that message yet.");
    if (row.pendingExport || !row.audioBase64) {
      throw new Error("That recording's bytes have not been exported to Hostless yet — the flag carried over, the audio export is a separate step.");
    }
    return { audioDataUrl: `data:${row.mime};base64,${row.audioBase64}`, voiceLabel: row.voiceLabel, author: row.author };
  },

  async getCallState() { return loadCallState(); },

  async setCallRoster(identity, args) {
    assertMt(identity, CALL_CONTROL_GATE);
    const member = oneOf(args.member, SEATS, "member");
    state.callState.roster[member] = args.onCall === true;
    await persist();
    return { ok: true };
  },

  async setStickyTarget(identity, args) {
    assertMt(identity, CALL_CONTROL_GATE);
    const target = oneOf(args.target, SEATS, "target");
    state.callState.stickyTarget = target;
    state.callState.roster[target] = true;
    await persist();
    return { ok: true };
  },

  async clearStickyTarget(identity) {
    assertMt(identity, CALL_CONTROL_GATE);
    state.callState.stickyTarget = null;
    await persist();
    return { ok: true };
  },

  async closeCall(identity) {
    assertMt(identity, CALL_CONTROL_GATE);
    state.callState.roster = { athena: false, stella: false, hermes: false };
    state.callState.stickyTarget = null;
    await persist();
    return { ok: true };
  },

  async setSeatMute(identity, args) {
    assertMt(identity, CALL_CONTROL_GATE);
    const member = oneOf(args.member, SEATS, "member");
    const current = state.callState.mutedSeats;
    state.callState.mutedSeats = args.muted === true ? [...new Set([...current, member])] : current.filter((s) => s !== member);
    await persist();
    return { ok: true };
  },

  async refreshCrewPanels() {
    state.meta.last_checked_at = new Date().toISOString();
    await persist();
    return loadCaveState();
  },
};

// The client calls actions by their lowercased Space names (getroom,
// postroommessage, ...); accept both that form and the camelCase original.
const ACTION_LOOKUP = new Map();
for (const name of Object.keys(Actions)) ACTION_LOOKUP.set(name.toLowerCase(), Actions[name]);

// ——— HTTP ———
function json(response, status, value, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": String(body.byteLength), "cache-control": "no-store", ...extraHeaders });
  response.end(body);
}

function readBody(request, limit = 4_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error("Request body too large")); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

let pageHtml = null;
async function servePage(response) {
  if (pageHtml === null) pageHtml = await readFile(PAGE_PATH, "utf8");
  const body = Buffer.from(pageHtml);
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": String(body.byteLength), "cache-control": "no-store" });
  response.end(body);
}

export function createCaveServer() {
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://man-cave.local");
      const cors = corsHeaders(request);
      if (isPreflight(request) && ["/enter", "/actions", "/session", "/leave"].includes(url.pathname)) {
        response.writeHead(204, {
          ...cors,
          "access-control-allow-methods": "POST, GET, OPTIONS",
          "access-control-allow-headers": "content-type, authorization, x-request-id, x-cave-identity",
          "access-control-max-age": "600",
        });
        return response.end();
      }
      if (url.pathname === "/health/ready" && request.method === "GET") {
        return json(response, 200, { ok: true, service: "man-cave", messages: state ? state.messages.length : 0 });
      }
      if (url.pathname === "/" && request.method === "GET") return servePage(response);
      if (url.pathname === "/session" && request.method === "GET") {
        return json(response, 200, { identity: readIdentity(request) }, cors);
      }
      if (url.pathname === "/enter" && request.method === "POST") {
        const password = entrancePassword();
        if (!password) return json(response, 503, { error: "APOLLO_PREVIEW_PASSWORD is not configured on this node — the Cave entrance cannot run without it." }, cors);
        const parsed = JSON.parse(await readBody(request, 10000) || "{}");
        const supplied = Buffer.from(String(parsed.password ?? ""), "utf8");
        const expected = Buffer.from(password, "utf8");
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
          return json(response, 401, { error: "That entrance secret was not accepted." }, cors);
        }
        if (!IDENTITIES.includes(parsed.identity)) return json(response, 400, { error: "Pick who you are entering as." }, cors);
        const token = makeEntranceToken(parsed.identity);
        response.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "set-cookie": `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Max-Age=${30 * 24 * 3600}`,
          "cache-control": "no-store",
          ...cors,
        });
        return response.end(JSON.stringify({ ok: true, identity: parsed.identity, token }));
      }
      if (url.pathname === "/leave" && request.method === "POST") {
        response.writeHead(200, { "content-type": "application/json; charset=utf-8", "set-cookie": `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Max-Age=0`, "cache-control": "no-store", ...cors });
        return response.end(JSON.stringify({ ok: true }));
      }
      if (url.pathname === "/actions" && request.method === "POST") {
        const identity = readIdentity(request);
        const parsed = JSON.parse(await readBody(request) || "{}");
        const handler = ACTION_LOOKUP.get(String(parsed.action ?? "").toLowerCase());
        if (!handler) return json(response, 404, { error: `No such action: ${parsed.action}` }, cors);
        try {
          const data = await handler(identity, parsed.args ?? {});
          return json(response, 200, { ok: true, data }, cors);
        } catch (error) {
          return json(response, 400, { error: String(error?.message || error) }, cors);
        }
      }
      return json(response, 404, { error: "not_found" });
    } catch (error) {
      if (!response.headersSent) return json(response, 500, { error: String(error?.message || error) });
      response.destroy();
    }
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  state = normalizeState(await loadState());
  await persist();
  const server = createCaveServer();
  server.listen(PORT, "0.0.0.0", () => console.info(`[man-cave] listening on ${PORT}, ${state.messages.length} room messages carried`));
}
