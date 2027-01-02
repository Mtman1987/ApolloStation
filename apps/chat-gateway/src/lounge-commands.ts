// Lounge parity Wave 1D — transport-agnostic chat command table core.
//
// Covers gap-list #17 (social/utility), #7 (points/XP economy), #9
// (gamble/raffle/tickets) and #21 (mod/admin controls, command-table core).
//
// One table, every transport: Discord guild messages run today through the
// Chat Gateway consumer below; Twitch plugs into the exact same table once
// the bot OAuth token exists (TWITCH_BOT_TOKEN is absent from Actions
// secrets as of 2026-12-16 — MT authorizes the bot accounts in StreamWeaver
// owner Integrations, then set LOUNGE_COMMANDS_ENABLED=all). Twitch stays
// gated off by default so this lane can never double-reply alongside the
// StreamWeaver donor/economy consumers before that single-owner switch.
//
import {
  LOUNGE_POKEMON_COMMANDS, LOUNGE_POKEMON_MUTATING, emptyLoungePokemonState,
  handleLoungePokemonCommand, type LoungePokemonCardV1, type LoungePokemonStateV1,
} from "./lounge-pokemon.js";

// Money rules (min-max + no double-count):
// - !points / !pleader readouts come from the live SPMT XP wallet /
//   leaderboard (read-only). XP itself is never spent or minted here.
// - Lounge points are a separate dev-store balance (Turso writes are
//   quota-blocked). Payouts (check-in, gamble, raffle, mod grants) settle
//   only in that store, sandbox = MT's dev-store DM file, one ledger key.
// - Every mutating command is idempotent per provider message id: a replay
//   returns the original reply and moves no points twice.

export interface LoungeCommandActorV1 {
  providerUserId: string;
  canonicalUserId?: string;
  username: string;
  displayName?: string;
  isBot?: boolean;
  roles?: Array<"broadcaster" | "moderator" | "member">;
}

export interface LoungeCommandMessageV1 {
  tenantId: string;
  provider: string;
  connectionId: string;
  channelId: string;
  guildId?: string;
  messageId: string;
  text: string;
  occurredAt: string;
  actor: LoungeCommandActorV1;
  mentions?: Array<{ token: string; providerUserId: string; canonicalUserId?: string; username: string }>;
}

export interface LoungeXpReaderV1 {
  getXpWallet(tenantId: string, userId: string): Promise<{ spendableXp?: number; lifetimeXp?: number; level?: number; rank?: number }>;
  getXpLeaderboard(tenantId: string, limit?: number): Promise<Array<{ userId: string; displayName?: string; lifetimeXp?: number; spendableXp?: number }>>;
}

export interface LoungePointsStoreV1 {
  load(): Promise<unknown>;
  save(state: unknown): void | Promise<void>;
  readonly persistent: boolean;
}

export interface LoungeCommandOptionsV1 {
  store: LoungePointsStoreV1;
  xp?: LoungeXpReaderV1;
  random?: () => number;
  nowMs?: () => number;
  /** Extra mod provider-user-ids (Discord user ids today, Twitch ids later). */
  modProviderIds?: string[];
  /** Lounge uptime anchor; defaults to process start of this module instance. */
  startedAtMs?: number;
  /** AI-backed commands stay "waiting" until a key probe proves real.
   *  Probe 2026-12-16 (lounge-ai-key-probe run 49881545561): Venice 200
   *  (real), OpenAI 401, Gemini 403 — so !t rides Venice text. !say/!img
   *  landed Wave 3 as Node 1 Stella lanes (browser TTS + Pollinations),
   *  forwarded like media commands; no provider key needed. */
  aiReady?: boolean;
  aiTranslate?: (text: string) => Promise<string>;
  /** Wave 2C (#19): forward media-lane commands (!sr/!votebump/!wr/…) and
   *  Pokémon showcase cards to the Node 1 media ingress. Returns the ingress
   *  reply, or undefined when unconfigured/unreachable (honest fallback). */
  forwardMedia?: (message: LoungeCommandMessageV1, text: string) => Promise<string | undefined>;
}

interface BalanceRow { name: string; balance: number; updatedAt: string }
interface LoungeStateV1 {
  schemaVersion: 1;
  balances: Record<string, BalanceRow>;
  processed: Record<string, string>;
  checkins: Record<string, string>;
  lurkers: Record<string, { name: string; since: string }>;
  raffle: { open: boolean; prize: number; entries: Record<string, { name: string; tickets: number }> };
  modes: Record<string, boolean>;
  lastGamble: Record<string, { amount: number; at: number }>;
  stealCooldown: Record<string, number>;
  pokemon: LoungePokemonStateV1;
}

const emptyState = (): LoungeStateV1 => ({
  schemaVersion: 1, balances: {}, processed: {}, checkins: {}, lurkers: {},
  raffle: { open: false, prize: 0, entries: {} }, modes: {}, lastGamble: {}, stealCooldown: {},
  pokemon: emptyLoungePokemonState(),
});

const CHECKIN_POINTS = 100;
const TICKET_COST = 10;
const MAX_WAGER = 100_000;
const STEAL_COOLDOWN_MS = 5 * 60_000;

const SOCIAL: Record<string, (actor: string, target?: string) => string> = {
  hug: (a, t) => t ? `${a} hugs ${t}!` : `${a} sends chat a hug!`,
  boop: (a, t) => t ? `${a} boops ${t}!` : `${a} sends a boop into chat!`,
  cuddle: (a, t) => t ? `${a} cuddles ${t}!` : `${a} is looking for a cuddle!`,
  headpat: (a, t) => t ? `${a} gives ${t} a headpat!` : `${a} offers headpats!`,
  highfive: (a, t) => t ? `${a} high-fives ${t}!` : `${a} throws up a high five!`,
  fistbump: (a, t) => t ? `${a} fist bumps ${t}!` : `${a} offers chat a fist bump!`,
  tickle: (a, t) => t ? `${a} tickles ${t}!` : `${a} unleashes tickles on chat!`,
  dance: (a, t) => t ? `${a} pulls ${t} onto the dance floor!` : `${a} starts dancing!`,
  love: (a, t) => t ? `${a} sends love to ${t}!` : `${a} sends love to chat!`,
};

export const LOUNGE_COMMAND_DIRECTORY: ReadonlyArray<{ category: string; commands: string[] }> = [
  { category: "1 Social", commands: Object.keys(SOCIAL).map((c) => `!${c} @user`) },
  { category: "2 Utility", commands: ["!commands [1-4,6-8]", "!uptime", "!lurk", "!unlurk", "!time", "!t <lang> <text>", "!say <text>", "!img <prompt>", "!stella"] },
  { category: "3 Points/XP", commands: ["!points", "!checkin", "!givepoints @user <amount>", "!stealpoints @user <amount>", "!pleader", "!xpleader"] },
  { category: "4 Gamble/Raffle", commands: ["!gamble <amount|all>", "!roll <amount>", "!double", "!coinflip [heads|tails] [amount]", "!tickets [count]", "!raffle"] },
  { category: "6 Pokémon", commands: ["!pack", "!collection", "!show <card>", "!deck [3 cards]", "!trade @user <card> for <card>", "!battle @user"] },
  { category: "7 Media/Discord", commands: ["!sr <YouTube link>", "!queue", "!skip", "!votebump <login>", "!wr <title>", "!online", "!raidpile join|leave|next", "!raidtrain", "!so <login>", "!partner/!crew/!mod check-in", "!say <text>", "!img <prompt>", "Stella, open a pack"] },
  { category: "8 Mod/Admin", commands: ["!layout <default|spotlight|music|chat|minimal>", "!vol [music|spotlight|stella] <0-100>", "!pause/!resume [music|spotlight|movie|all]", "!skip [music|spotlight|movie]", "!clear [music|spotlight|movie|all]", "!ignore/!unignore @user", "!bump <login|off>", "!addpoints @user <amount>", "!raffleopen [prize]", "!mode <name> <on|off>", "!brb", "!back"] },
];

const MOD_COMMANDS = new Set(["addpoints", "setpoints", "clearpoints", "raffleopen", "raffledraw", "raffleclose", "mode", "brb", "back"]);
const MUTATING = new Set(["checkin", "givepoints", "stealpoints", "gamble", "gambel", "roll", "double", "coinflip", "tickets", ...LOUNGE_POKEMON_MUTATING, ...MOD_COMMANDS]);
/** Media-lane commands owned by Node 1 DSH ingress; forwarded, never duplicated here. */
export const LOUNGE_MEDIA_COMMANDS = new Set(["sr", "songrequest", "queue", "nowplaying", "np", "skip", "next", "clearqueue", "clear", "layout", "vol", "volume", "pause", "resume", "unpause", "ignore", "unignore", "ignorelist", "votebump", "bump", "spotlight", "wr", "watchrequest", "moviequeue", "wrqueue", "wrskip", "wrclear", "say", "img", "hush", "stella", "raidpile", "raidtrain", "so", "shoutout", "partner", "crew", "mod"]);

export function parseLoungeCommand(text: string): { command: string; args: string[] } | undefined {
  const match = /^!([a-z][a-z0-9_]*)\b[ \t]*(.*)$/i.exec(text.trim());
  if (!match) return undefined;
  const rest = (match[2] ?? "").trim();
  return { command: match[1]!.toLowerCase(), args: rest ? rest.split(/\s+/) : [] };
}

/** Wave 2C (#19) Discord natural commands: addressed phrasing maps onto the
 *  same table ("Stella, open a pack", "spmt my points"). Mosaic phrasing is
 *  deliberately NOT claimed — the Nebula consumer owns `spmt mosaic …`. */
export function parseNaturalLoungeCommand(text: string): { command: string; args: string[] } | undefined {
  const addressed = /^(?:stella|spmt)[,:]?\s+(.+)$/i.exec(text.trim());
  if (!addressed) return undefined;
  const body = addressed[1]!.trim();
  if (/^(mosaic|pixelbattle|reveal)\b/i.test(body)) return undefined;
  const bang = parseLoungeCommand(body.startsWith("!") ? body : `!${body}`);
  const phrases: Array<[RegExp, string]> = [
    [/^(open (a |my )?pack|pack please)$/i, "pack"],
    [/^(show )?(my )?collection$/i, "collection"],
    [/^(my )?points( balance)?$/i, "points"],
    [/^check ?in$/i, "checkin"],
    [/^(who('s| is) (online|here|around)|online|presence)$/i, "online"],
    [/^(help|commands|what can you do)$/i, "commands"],
    [/^(uptime|how long.*(up|live))$/i, "uptime"],
  ];
  for (const [pattern, command] of phrases) if (pattern.test(body)) return { command, args: [] };
  const social = /^(hug|boop|cuddle|headpat|highfive|fistbump|tickle|dance|love)\b\s*(.*)$/i.exec(body);
  if (social) return { command: social[1]!.toLowerCase(), args: social[2] ? social[2].split(/\s+/) : [] };
  const battle = /^battle\b\s*(.*)$/i.exec(body);
  if (battle) return { command: "battle", args: battle[1] ? battle[1].split(/\s+/) : [] };
  const play = /^(play|request|queue)\s+(\S+.*)$/i.exec(body);
  if (play && /(youtube\.com|youtu\.be)/i.test(play[2]!)) return { command: "sr", args: [play[2]!.trim()] };
  return bang;
}

/** Mod check abstraction: Discord permission bits / Twitch badges both
 *  normalize to roles upstream; explicit provider ids cover either side. */
export function isLoungeMod(actor: LoungeCommandActorV1, modProviderIds: string[] = []): boolean {
  return Boolean(actor.roles?.includes("moderator") || actor.roles?.includes("broadcaster") || modProviderIds.includes(actor.providerUserId));
}

const actorKey = (m: LoungeCommandMessageV1) => m.actor.canonicalUserId ?? `${m.provider}:${m.actor.providerUserId}`;
const actorName = (m: LoungeCommandMessageV1) => m.actor.displayName ?? m.actor.username;
const fmt = (n: number) => Math.trunc(n).toLocaleString("en-US");

function parseAmount(raw: string | undefined, balance: number): number | undefined {
  if (!raw) return undefined;
  if (/^(all|max)$/i.test(raw)) return balance > 0 ? balance : undefined;
  const value = Number(raw.replace(/[,k]$/i, (s) => (s.toLowerCase() === "k" ? "000" : "")));
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_WAGER ? value : undefined;
}

function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60), mins = minutes % 60;
  return [days ? `${days}d` : "", hours ? `${hours}h` : "", `${mins}m`].filter(Boolean).join(" ");
}

export class LoungeCommandTable {
  private state?: LoungeStateV1;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly random: () => number;
  private readonly nowMs: () => number;
  private readonly startedAtMs: number;

  constructor(private readonly options: LoungeCommandOptionsV1) {
    this.random = options.random ?? Math.random;
    this.nowMs = options.nowMs ?? Date.now;
    this.startedAtMs = options.startedAtMs ?? this.nowMs();
  }

  /** Returns reply text, or undefined when the message is not ours. */
  handle(message: LoungeCommandMessageV1): Promise<string | undefined> {
    const run = this.queue.then(() => this.dispatch(message));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<LoungeStateV1> {
    if (!this.state) {
      const raw = await this.options.store.load().catch(() => null);
      const base = emptyState();
      this.state = raw && typeof raw === "object" ? { ...base, ...(raw as Partial<LoungeStateV1>), schemaVersion: 1 } : base;
    }
    return this.state;
  }

  private save(state: LoungeStateV1) {
    const keys = Object.keys(state.processed);
    if (keys.length > 500) for (const key of keys.slice(0, keys.length - 500)) delete state.processed[key];
    void Promise.resolve(this.options.store.save(state)).catch(() => undefined);
  }

  private balance(state: LoungeStateV1, key: string, name: string): BalanceRow {
    return (state.balances[key] ??= { name, balance: 0, updatedAt: new Date(this.nowMs()).toISOString() });
  }

  private async dispatch(message: LoungeCommandMessageV1): Promise<string | undefined> {
    if (message.actor.isBot) return undefined;
    const parsed = parseLoungeCommand(message.text) ?? parseNaturalLoungeCommand(message.text);
    if (!parsed) return undefined;
    const { command, args } = parsed;
    const known = command in SOCIAL || (LOUNGE_MEDIA_COMMANDS.has(command) && Boolean(this.options.forwardMedia)) || ["commands", "uptime", "lurk", "unlurk", "time", "img", "t", "say", "hush", "stella", "online",
      "points", "checkin", "givepoints", "stealpoints", "pleader", "xpleader", "gamble", "gambel", "roll",
      "double", "coinflip", "tickets", "raffle", ...LOUNGE_POKEMON_COMMANDS, ...MOD_COMMANDS].includes(command);
    if (!known) return undefined;

    const state = await this.load();
    const eventId = `${message.tenantId}:${message.provider}:${message.messageId}`;
    if (MUTATING.has(command) && state.processed[eventId]) return state.processed[eventId];

    const name = actorName(message);
    const key = actorKey(message);
    const mention = message.mentions?.[0];
    const targetArg = args.find((a) => a.startsWith("@"))?.slice(1);
    const targetName = mention ? `@${mention.username}` : targetArg ? `@${targetArg}` : undefined;
    const targetKey = mention ? (mention.canonicalUserId ?? `${message.provider}:${mention.providerUserId}`)
      : targetArg ? `${message.provider}:name:${targetArg.toLowerCase()}` : undefined;
    const amountArg = args.find((a) => /^(all|max|\d[\d,]*k?)$/i.test(a));
    const me = this.balance(state, key, name);
    me.name = name;

    let reply: string;
    if (LOUNGE_MEDIA_COMMANDS.has(command)) {
      // Node 1 owns media state; forward the normalized command text only.
      const forwardArgs = (command === "ignore" || command === "unignore") && mention ? [mention.providerUserId] : args;
      const forwarded = this.options.forwardMedia
        ? await this.options.forwardMedia(message, `!${command}${forwardArgs.length ? ` ${forwardArgs.join(" ")}` : ""}`).catch(() => undefined)
        : undefined;
      reply = forwarded ?? (command === "say"
        ? `@${name}, !say is waiting on its TTS lane (Node 1 Stella lane unreachable) — !commands lists what works now.`
        : command === "img"
          ? `@${name}, !img is waiting on its image lane (Node 1 Stella lane unreachable) — !commands lists what works now.`
          : `@${name}, the Lounge media lane (!${command}) is waiting on its Node 1 command credential — !commands lists what works now.`);
    } else if ((LOUNGE_POKEMON_COMMANDS as ReadonlyArray<string>).includes(command)) {
      state.pokemon ??= emptyLoungePokemonState();
      reply = handleLoungePokemonCommand(command, args, {
        state: state.pokemon, actorKey: key, actorName: name,
        ...(targetKey && targetName ? { targetKey, targetName } : {}),
        balance: me.balance,
        adjustBalance: (k, n, delta) => { const row = this.balance(state, k, n); row.balance += delta; return row.balance; },
        random: this.random, nowMs: this.nowMs,
        showcase: (card: LoungePokemonCardV1, owner: string) => {
          if (this.options.forwardMedia) {
            void this.options.forwardMedia(message, `!showcase ${card.id}|${card.name}|${card.rarity}|${owner}`).catch(() => undefined);
            // Stella reacts on stream (Wave 3); internal event lane, reply ignored.
            void this.options.forwardMedia(message, `!stellaevent ${command === "pack" ? "pack" : "showcase"}|${owner}|${card.name}`).catch(() => undefined);
          }
        },
      }) ?? `@${name}, !pokemon lists the Pokémon commands.`;
    } else if (command === "online") {
      const lurking = Object.values(state.lurkers).map((l) => l.name);
      reply = lurking.length
        ? `Hanging out in the Lounge: ${lurking.slice(0, 10).join(", ")}${lurking.length > 10 ? ` +${lurking.length - 10} more` : ""} (lurkers who checked in with !lurk; full Discord presence rides the presence feed).`
        : "Nobody has !lurk-ed in yet — say !lurk to show on the Lounge presence list.";
    } else if (MOD_COMMANDS.has(command) && !isLoungeMod(message.actor, this.options.modProviderIds)) {
      reply = `@${name}, only mods can use !${command}.`;
    } else if (command in SOCIAL) {
      reply = SOCIAL[command]!(`@${name}`, targetName);
    } else switch (command) {
      case "commands": {
        const pick = Number(args[0]);
        // Category numbers are displayed to users and skip 5, so look up the
        // displayed number instead of using it as an array index. With no
        // valid pick, return the category index rather than truncating the
        // full directory before its later categories.
        const row = Number.isSafeInteger(pick)
          ? LOUNGE_COMMAND_DIRECTORY.find((candidate) => Number(candidate.category.split(" ")[0]) === pick)
          : undefined;
        reply = (row
          ? `${row.category}: ${row.commands.join(", ")}`
          : `Lounge command categories: ${LOUNGE_COMMAND_DIRECTORY.map((candidate) => candidate.category).join(" | ")}. Use !commands <number> for that category.`).slice(0, 480);
        break;
      }
      case "uptime":
        reply = `The Lounge command lane has been up ${formatDuration(this.nowMs() - this.startedAtMs)} (24/7 stream on twitch.tv/spacemountainlive).`;
        break;
      case "time":
        reply = `Lounge time: ${new Date(this.nowMs()).toISOString().slice(11, 16)} UTC.`;
        break;
      case "lurk":
        state.lurkers[key] = { name, since: new Date(this.nowMs()).toISOString() };
        reply = `@${name} is lurking. Thanks for hanging out!`;
        break;
      case "unlurk": {
        const since = state.lurkers[key]?.since;
        delete state.lurkers[key];
        reply = since ? `@${name} is back after lurking ${formatDuration(this.nowMs() - Date.parse(since))}!` : `@${name} is back!`;
        break;
      }
      case "t": {
        const text = args.join(" ").trim();
        if (!text) reply = "Usage: !t <lang> <text>  (e.g. !t es hello chat)";
        else if (!this.options.aiTranslate) reply = `@${name}, !t is waiting on a verified AI key — everything else in !commands works now.`;
        else {
          try { reply = `@${name}: ${(await this.options.aiTranslate(text)).slice(0, 400)}`; }
          catch { reply = `@${name}, translation is temporarily unavailable.`; }
        }
        break;
      }
      case "points": {
        let xpText = "";
        if (this.options.xp && message.actor.canonicalUserId) {
          try {
            const wallet = await this.options.xp.getXpWallet(message.tenantId, message.actor.canonicalUserId);
            xpText = ` SPMT XP: ${fmt(wallet.lifetimeXp ?? 0)} lifetime, ${fmt(wallet.spendableXp ?? 0)} spendable, level ${wallet.level ?? 1}${wallet.rank ? `, rank #${wallet.rank}` : ""}.`;
          } catch { xpText = " SPMT XP readout is temporarily unavailable."; }
        } else if (!message.actor.canonicalUserId) {
          xpText = " Link your SPMT account to see live XP here.";
        }
        reply = `@${name} has ${fmt(me.balance)} lounge points.${xpText}`;
        break;
      }
      case "checkin": {
        const day = new Date(this.nowMs()).toISOString().slice(0, 10);
        if (state.checkins[key] === day) reply = `@${name}, already checked in today — ${fmt(me.balance)} lounge points.`;
        else {
          state.checkins[key] = day;
          me.balance += CHECKIN_POINTS;
          reply = `@${name} checked in! +${CHECKIN_POINTS} lounge points (balance ${fmt(me.balance)}).`;
          // Stella welcomes them on stream (Wave 3); fire-and-forget.
          if (this.options.forwardMedia) void this.options.forwardMedia(message, `!stellaevent checkin|${name}`).catch(() => undefined);
        }
        break;
      }
      case "givepoints": {
        const amount = parseAmount(amountArg, me.balance);
        if (!targetKey || !amount) reply = `Usage: !givepoints @user <amount>`;
        else if (targetKey === key) reply = `@${name}, you can't give points to yourself.`;
        else if (amount > me.balance) reply = `@${name}, you only have ${fmt(me.balance)} lounge points.`;
        else {
          me.balance -= amount;
          const target = this.balance(state, targetKey, targetName!.slice(1));
          target.balance += amount;
          reply = `@${name} gave ${fmt(amount)} lounge points to ${targetName}.`;
        }
        break;
      }
      case "stealpoints": {
        const amount = parseAmount(amountArg, me.balance);
        const last = state.stealCooldown[key] ?? 0;
        if (!targetKey || !amount) reply = `Usage: !stealpoints @user <amount>`;
        else if (targetKey === key) reply = `@${name}, you can't steal from yourself.`;
        else if (this.nowMs() - last < STEAL_COOLDOWN_MS) reply = `@${name}, steal cooldown — try again in ${Math.ceil((STEAL_COOLDOWN_MS - (this.nowMs() - last)) / 60_000)}m.`;
        else {
          const target = this.balance(state, targetKey, targetName!.slice(1));
          if (amount > me.balance) reply = `@${name}, you can only risk points you have (${fmt(me.balance)}).`;
          else if (amount > target.balance) reply = `@${name}, ${targetName} only has ${fmt(target.balance)} lounge points.`;
          else {
            state.stealCooldown[key] = this.nowMs();
            const roll = this.random();
            if (roll < 0.4) { target.balance -= amount; me.balance += amount; reply = `@${name} stole ${fmt(amount)} lounge points from ${targetName}! Balance ${fmt(me.balance)}.`; }
            else if (roll < 0.7) { const half = Math.floor(amount / 2); target.balance -= half; me.balance += half; reply = `@${name} got away with ${fmt(half)} lounge points from ${targetName}. Balance ${fmt(me.balance)}.`; }
            else { me.balance -= amount; reply = `@${name} got caught stealing from ${targetName} and paid ${fmt(amount)} in fines. Balance ${fmt(me.balance)}.`; }
          }
        }
        break;
      }
      case "pleader": {
        const rows = Object.values(state.balances).filter((r) => r.balance > 0).sort((a, b) => b.balance - a.balance).slice(0, 5);
        reply = rows.length ? `Lounge points leaders: ${rows.map((r, i) => `${i + 1}. ${r.name} ${fmt(r.balance)}`).join(" | ")}` : "No lounge points on the board yet — !checkin to start.";
        break;
      }
      case "xpleader": {
        if (!this.options.xp) { reply = "SPMT XP leaderboard is temporarily unavailable."; break; }
        try {
          const rows = await this.options.xp.getXpLeaderboard(message.tenantId, 5);
          reply = rows.length ? `SPMT XP leaders: ${rows.map((r, i) => `${i + 1}. ${r.displayName ?? r.userId} ${fmt(r.lifetimeXp ?? 0)}`).join(" | ")}` : "SPMT XP leaderboard is empty.";
        } catch { reply = "SPMT XP leaderboard is temporarily unavailable."; }
        break;
      }
      case "gamble": case "gambel": case "roll": case "double": {
        const wager = command === "double" ? (state.lastGamble[key]?.amount ?? 0) * 2 : parseAmount(amountArg, me.balance);
        if (!wager) reply = command === "double" ? `@${name}, nothing to double yet — !gamble <amount> first.` : `Usage: !${command} <amount|all>`;
        else if (wager > me.balance) reply = `@${name}, you only have ${fmt(me.balance)} lounge points.`;
        else {
          let change: number, detail: string;
          if (command === "roll") {
            const die = Math.floor(this.random() * 6) + 1;
            change = die >= 5 ? wager : die === 4 ? Math.floor(wager / 2) : -wager;
            detail = `rolled a ${die}`;
          } else {
            const roll = Math.floor(this.random() * 100) + 1;
            change = roll <= 5 ? wager * 2 : roll <= 45 ? Math.floor(wager * 0.75) : -wager;
            detail = `rolled ${roll}/100${roll <= 5 ? " — JACKPOT" : ""}`;
          }
          me.balance += change;
          state.lastGamble[key] = { amount: wager, at: this.nowMs() };
          reply = `@${name} ${detail} and ${change >= 0 ? `won ${fmt(change)}` : `lost ${fmt(-change)}`} lounge points. Balance ${fmt(me.balance)}.`;
        }
        break;
      }
      case "coinflip": {
        const pick = /^(heads|tails)$/i.test(args[0] ?? "") ? args[0]!.toLowerCase() : undefined;
        const wager = parseAmount(pick ? args[1] : args[0], me.balance) ?? 0;
        const side = this.random() < 0.5 ? "heads" : "tails";
        if (wager > me.balance) reply = `@${name}, you only have ${fmt(me.balance)} lounge points.`;
        else if (pick && wager > 0) {
          const won = pick === side;
          me.balance += won ? wager : -wager;
          reply = `Coin landed ${side} — @${name} ${won ? `won ${fmt(wager)}` : `lost ${fmt(wager)}`} lounge points. Balance ${fmt(me.balance)}.`;
        } else reply = `Coin landed ${side}!`;
        break;
      }
      case "tickets": {
        const count = parseAmount(amountArg, Number.MAX_SAFE_INTEGER) ?? 1;
        const cost = count * TICKET_COST;
        if (!state.raffle.open) reply = `@${name}, no raffle is open right now. Your tickets: ${state.raffle.entries[key]?.tickets ?? 0}.`;
        else if (cost > me.balance) reply = `@${name}, ${count} ticket(s) cost ${fmt(cost)} lounge points; you have ${fmt(me.balance)}.`;
        else {
          me.balance -= cost;
          const entry = (state.raffle.entries[key] ??= { name, tickets: 0 });
          entry.name = name; entry.tickets += count;
          reply = `@${name} bought ${count} raffle ticket(s) for ${fmt(cost)} lounge points. Total tickets: ${entry.tickets}.`;
        }
        break;
      }
      case "raffle": {
        const total = Object.values(state.raffle.entries).reduce((sum, e) => sum + e.tickets, 0);
        reply = state.raffle.open
          ? `Raffle open! Prize ${fmt(state.raffle.prize)} lounge points, ${total} ticket(s) in. !tickets <count> (${TICKET_COST} pts each). You hold ${state.raffle.entries[key]?.tickets ?? 0}.`
          : "No raffle is open right now. Mods: !raffleopen [prize].";
        break;
      }
      case "addpoints": case "setpoints": case "clearpoints": {
        const amount = command === "clearpoints" ? 0 : parseAmount(amountArg, Number.MAX_SAFE_INTEGER);
        if (!targetKey || amount === undefined) reply = `Usage: !${command} @user <amount>`;
        else {
          const target = this.balance(state, targetKey, targetName!.slice(1));
          target.balance = command === "addpoints" ? target.balance + amount : amount;
          reply = `${targetName} now has ${fmt(target.balance)} lounge points.`;
        }
        break;
      }
      case "raffleopen": {
        const prize = parseAmount(amountArg, Number.MAX_SAFE_INTEGER) ?? 500;
        state.raffle = { open: true, prize, entries: {} };
        reply = `Raffle open! Prize ${fmt(prize)} lounge points. !tickets <count> to enter (${TICKET_COST} pts each).`;
        break;
      }
      case "raffleclose":
        state.raffle.open = false;
        reply = "Raffle closed. Mods: !raffledraw to pick a winner.";
        break;
      case "raffledraw": {
        const entries = Object.entries(state.raffle.entries).filter(([, e]) => e.tickets > 0);
        const total = entries.reduce((sum, [, e]) => sum + e.tickets, 0);
        if (!total) reply = "No raffle tickets to draw from.";
        else {
          let pick = Math.floor(this.random() * total);
          let winnerKey = entries[0]![0];
          for (const [entryKey, entry] of entries) { if (pick < entry.tickets) { winnerKey = entryKey; break; } pick -= entry.tickets; }
          const winner = this.balance(state, winnerKey, state.raffle.entries[winnerKey]!.name);
          winner.balance += state.raffle.prize;
          reply = `Raffle winner: @${winner.name} takes ${fmt(state.raffle.prize)} lounge points! Balance ${fmt(winner.balance)}.`;
          state.raffle = { open: false, prize: 0, entries: {} };
        }
        break;
      }
      case "mode": {
        const mode = (args[0] ?? "").toLowerCase(), on = /^(on|true|1)$/i.test(args[1] ?? "");
        if (!/^[a-z][a-z0-9-]{0,24}$/.test(mode) || !/^(on|off|true|false|1|0)$/i.test(args[1] ?? "")) reply = "Usage: !mode <greeting|welcome|clip|chat|gamble|poke> <on|off>";
        else { state.modes[mode] = on; reply = `Lounge mode ${mode} is now ${on ? "ON" : "OFF"}.`; }
        break;
      }
      case "brb":
        state.modes.brb = true;
        reply = "The Lounge is on a quick break — back soon!";
        break;
      case "back":
        state.modes.brb = false;
        reply = "We're back! The Lounge rolls on.";
        break;
      default:
        return undefined;
    }

    if (MUTATING.has(command) || command === "lurk" || command === "unlurk") {
      if (MUTATING.has(command)) state.processed[eventId] = reply;
      me.updatedAt = new Date(this.nowMs()).toISOString();
      this.save(state);
    }
    return reply;
  }
}

/** Chat Gateway consumer: Discord today, Twitch after bot OAuth + gate flip. */
export function createLoungeCommandConsumer(options: LoungeCommandOptionsV1 & {
  send(message: { tenantId: string; provider: string; connectionId: string; channelId: string; text: string; idempotencyKey: string }): Promise<unknown>;
  enabledProviders?: string[];
}) {
  const table = new LoungeCommandTable(options);
  const enabled = new Set(options.enabledProviders ?? ["discord"]);
  return {
    id: "lounge.commands",
    accepts(message: LoungeCommandMessageV1 & { actor: LoungeCommandActorV1 }) {
      return enabled.has(message.provider) && !message.actor.isBot && Boolean(parseLoungeCommand(message.text) ?? parseNaturalLoungeCommand(message.text));
    },
    async deliver(delivery: { deliveryId: string; message: LoungeCommandMessageV1 }) {
      const reply = await table.handle(delivery.message);
      if (!reply) return;
      await options.send({
        tenantId: delivery.message.tenantId, provider: delivery.message.provider,
        connectionId: delivery.message.connectionId, channelId: delivery.message.channelId,
        text: reply.slice(0, 480), idempotencyKey: `lounge-commands:${delivery.deliveryId}`,
      });
    },
  };
}
