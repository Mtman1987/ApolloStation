// Lounge parity Wave 2C — gap #8 Pokémon packs/collection/trades/battles (lean).
//
// Min-max: a trimmed 36-card static set lives in this file (the old 80 MB TCG
// dataset is NOT ported; StreamWeaver's owner-loaded Pokédex is untouched).
// Collection state rides the same dev-store ledger as lounge points
// (sandbox MT while Turso writes are quota-blocked), every mutating command
// is idempotent per provider message id upstream, and the featured card is
// forwarded to the Node 1 overlay rotation via the media-lane ingress.

export interface LoungePokemonCardV1 {
  id: string; name: string; type: string; hp: number;
  rarity: "common" | "uncommon" | "rare" | "holo"; power: number;
}

const card = (name: string, type: string, hp: number, rarity: LoungePokemonCardV1["rarity"], power: number): LoungePokemonCardV1 =>
  ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, hp, rarity, power });

/** Trimmed static set: 18 common / 9 uncommon / 6 rare / 3 holo. */
export const LOUNGE_POKEMON_SET: ReadonlyArray<LoungePokemonCardV1> = [
  card("Pikachu", "Electric", 60, "common", 42), card("Bulbasaur", "Grass", 70, "common", 40),
  card("Charmander", "Fire", 60, "common", 43), card("Squirtle", "Water", 70, "common", 41),
  card("Eevee", "Normal", 60, "common", 39), card("Jigglypuff", "Fairy", 90, "common", 38),
  card("Meowth", "Normal", 60, "common", 37), card("Psyduck", "Water", 70, "common", 40),
  card("Geodude", "Rock", 80, "common", 44), card("Magikarp", "Water", 30, "common", 12),
  card("Caterpie", "Bug", 50, "common", 30), card("Pidgey", "Flying", 50, "common", 34),
  card("Rattata", "Normal", 40, "common", 32), card("Zubat", "Poison", 50, "common", 35),
  card("Oddish", "Grass", 60, "common", 38), card("Diglett", "Ground", 40, "common", 36),
  card("Poliwag", "Water", 60, "common", 39), card("Abra", "Psychic", 50, "common", 41),
  card("Vulpix", "Fire", 60, "uncommon", 52), card("Growlithe", "Fire", 80, "uncommon", 55),
  card("Ponyta", "Fire", 70, "uncommon", 54), card("Slowpoke", "Water", 90, "uncommon", 50),
  card("Magnemite", "Electric", 50, "uncommon", 53), card("Doduo", "Flying", 60, "uncommon", 51),
  card("Seel", "Water", 80, "uncommon", 52), card("Grimer", "Poison", 80, "uncommon", 53),
  card("Shellder", "Water", 50, "uncommon", 50),
  card("Gengar", "Ghost", 110, "rare", 78), card("Alakazam", "Psychic", 100, "rare", 80),
  card("Machamp", "Fighting", 130, "rare", 79), card("Gyarados", "Water", 130, "rare", 82),
  card("Lapras", "Water", 130, "rare", 76), card("Snorlax", "Normal", 160, "rare", 77),
  card("Charizard", "Fire", 150, "holo", 96), card("Blastoise", "Water", 140, "holo", 92),
  card("Venusaur", "Grass", 140, "holo", 91),
];

const BY_ID = new Map(LOUNGE_POKEMON_SET.map((c) => [c.id, c]));
export const loungePokemonCard = (id: string) => BY_ID.get(id);
export function findLoungePokemonCard(query: string): LoungePokemonCardV1 | undefined {
  const q = query.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!q) return undefined;
  return BY_ID.get(q) ?? LOUNGE_POKEMON_SET.find((c) => c.id.startsWith(q));
}

export const LOUNGE_PACK_COST = 50;
export const LOUNGE_PACK_SIZE = 5;
export const LOUNGE_BATTLE_PRIZE = 15;
export const LOUNGE_BATTLE_COOLDOWN_MS = 2 * 60_000;
const TRADE_TTL_MS = 10 * 60_000;
const RARITY_WEIGHT: Array<[LoungePokemonCardV1["rarity"], number]> =
  [["common", 0.62], ["uncommon", 0.87], ["rare", 0.97], ["holo", 1]];

export interface LoungeTrainerV1 {
  name: string; cards: Record<string, number>; team: string[];
  wins: number; losses: number; packs: number; lastBattleAt: number;
}
export interface LoungeTradeV1 {
  id: string; fromKey: string; fromName: string; toKey: string; toName: string;
  giveId: string; wantId: string; expiresAt: number;
}
export interface LoungePokemonStateV1 {
  trainers: Record<string, LoungeTrainerV1>;
  trades: LoungeTradeV1[];
}
export const emptyLoungePokemonState = (): LoungePokemonStateV1 => ({ trainers: {}, trades: [] });

export interface LoungePokemonContextV1 {
  state: LoungePokemonStateV1;
  actorKey: string; actorName: string;
  targetKey?: string; targetName?: string;
  balance: number;
  /** Adjust lounge points; returns new balance. */
  adjustBalance(key: string, name: string, delta: number): number;
  random(): number; nowMs(): number;
  /** Fire-and-forget featured-card forward to the overlay rotation. */
  showcase?(card: LoungePokemonCardV1, ownerName: string): void;
}

const trainer = (ctx: LoungePokemonContextV1, key: string, name: string): LoungeTrainerV1 =>
  (ctx.state.trainers[key] ??= { name, cards: {}, team: [], wins: 0, losses: 0, packs: 0, lastBattleAt: 0 });

const owned = (t: LoungeTrainerV1) => Object.entries(t.cards).filter(([, n]) => n > 0);
const totalCards = (t: LoungeTrainerV1) => owned(t).reduce((sum, [, n]) => sum + n, 0);
const topCards = (t: LoungeTrainerV1, count: number) =>
  owned(t).map(([id]) => BY_ID.get(id)!).filter(Boolean).sort((a, b) => b.power - a.power).slice(0, count);
const label = (c: LoungePokemonCardV1) => `${c.name}${c.rarity === "holo" ? " ✨" : c.rarity === "rare" ? " ★" : ""}`;

function drawCard(random: () => number): LoungePokemonCardV1 {
  const roll = random();
  const rarity = RARITY_WEIGHT.find(([, ceiling]) => roll < ceiling)![0];
  const pool = LOUNGE_POKEMON_SET.filter((c) => c.rarity === rarity);
  return pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))]!;
}

/** Handles pack/collection/show/deck/trade/battle/pokemon. Undefined = not ours. */
export function handleLoungePokemonCommand(
  command: string, args: string[], ctx: LoungePokemonContextV1,
): string | undefined {
  const me = trainer(ctx, ctx.actorKey, ctx.actorName);
  me.name = ctx.actorName;
  ctx.state.trades = ctx.state.trades.filter((t) => t.expiresAt > ctx.nowMs());

  switch (command) {
    case "pokemon":
      return "Pokémon in the Lounge: !pack (first free, then 50 pts) · !collection · !show <card> · !deck [3 cards] · !trade @user <your card> for <their card> · !battle @user";
    case "pack": {
      const cost = me.packs === 0 ? 0 : LOUNGE_PACK_COST;
      if (ctx.balance < cost) return `@${ctx.actorName}, a pack costs ${LOUNGE_PACK_COST} lounge points — you have ${ctx.balance}. !checkin earns 100/day.`;
      const drawn = Array.from({ length: LOUNGE_PACK_SIZE }, () => drawCard(ctx.random));
      for (const c of drawn) me.cards[c.id] = (me.cards[c.id] ?? 0) + 1;
      me.packs += 1;
      const balance = cost ? ctx.adjustBalance(ctx.actorKey, ctx.actorName, -cost) : ctx.balance;
      const best = [...drawn].sort((a, b) => b.power - a.power)[0]!;
      ctx.showcase?.(best, ctx.actorName);
      return `@${ctx.actorName} opened a pack${cost ? ` (-${cost} pts, balance ${balance})` : " (first pack free!)"}: ${drawn.map(label).join(", ")}. Collection: ${totalCards(me)} cards, ${owned(me).length}/${LOUNGE_POKEMON_SET.length} unique.`;
    }
    case "collection": {
      if (!totalCards(me)) return `@${ctx.actorName} has no cards yet — !pack opens your first pack free.`;
      const top = topCards(me, 5).map((c) => `${label(c)} ×${me.cards[c.id]}`).join(", ");
      return `@${ctx.actorName}'s collection: ${totalCards(me)} cards, ${owned(me).length}/${LOUNGE_POKEMON_SET.length} unique, ${me.wins}W/${me.losses}L. Top: ${top}.`;
    }
    case "show": {
      const found = findLoungePokemonCard(args.join(" "));
      if (!found) return `Usage: !show <card name> — e.g. !show Pikachu.`;
      const count = me.cards[found.id] ?? 0;
      if (!count) return `@${ctx.actorName}, you don't own ${found.name} yet (${found.rarity} ${found.type}, ${found.hp} HP). !pack to hunt it.`;
      ctx.showcase?.(found, ctx.actorName);
      return `@${ctx.actorName} shows ${label(found)} — ${found.rarity} ${found.type}, ${found.hp} HP, power ${found.power}, owned ×${count}. It's on the Lounge screen!`;
    }
    case "deck": {
      if (!args.length) {
        const team = me.team.map((id) => BY_ID.get(id)).filter(Boolean) as LoungePokemonCardV1[];
        const shown = team.length ? team : topCards(me, 3);
        return shown.length
          ? `@${ctx.actorName}'s deck${team.length ? "" : " (auto top 3)"}: ${shown.map((c) => `${label(c)} (${c.power})`).join(", ")} — power ${shown.reduce((s, c) => s + c.power, 0)}. Set yours: !deck <card> <card> <card>`
          : `@${ctx.actorName} has no cards yet — !pack first.`;
      }
      const picks = args.map((a) => findLoungePokemonCard(a));
      if (picks.length !== 3 || picks.some((c) => !c)) return "Usage: !deck <card> <card> <card> (three card names you own).";
      const missing = picks.find((c) => !((me.cards[c!.id] ?? 0) > 0));
      if (missing) return `@${ctx.actorName}, you don't own ${missing.name}.`;
      me.team = picks.map((c) => c!.id);
      return `@${ctx.actorName}'s deck is set: ${picks.map((c) => label(c!)).join(", ")} — power ${picks.reduce((s, c) => s + c!.power, 0)}.`;
    }
    case "trade": {
      const sub = (args[0] ?? "").toLowerCase();
      const incoming = ctx.state.trades.find((t) => t.toKey === ctx.actorKey);
      if (sub === "accept" || sub === "decline") {
        if (!incoming) return `@${ctx.actorName}, no pending trade offer for you.`;
        ctx.state.trades = ctx.state.trades.filter((t) => t.id !== incoming.id);
        if (sub === "decline") return `@${ctx.actorName} declined ${incoming.fromName}'s trade.`;
        const from = trainer(ctx, incoming.fromKey, incoming.fromName);
        if (!((from.cards[incoming.giveId] ?? 0) > 0) || !((me.cards[incoming.wantId] ?? 0) > 0))
          return "Trade cancelled — one side no longer owns their card.";
        from.cards[incoming.giveId] = (from.cards[incoming.giveId] ?? 1) - 1; me.cards[incoming.giveId] = (me.cards[incoming.giveId] ?? 0) + 1;
        me.cards[incoming.wantId] = (me.cards[incoming.wantId] ?? 1) - 1; from.cards[incoming.wantId] = (from.cards[incoming.wantId] ?? 0) + 1;
        return `Trade complete! @${incoming.fromName} ↔ @${ctx.actorName}: ${BY_ID.get(incoming.giveId)!.name} for ${BY_ID.get(incoming.wantId)!.name}.`;
      }
      if (!ctx.targetKey || ctx.targetKey === ctx.actorKey)
        return incoming
          ? `@${ctx.actorName}, ${incoming.fromName} offers ${BY_ID.get(incoming.giveId)!.name} for your ${BY_ID.get(incoming.wantId)!.name} — !trade accept or !trade decline.`
          : "Usage: !trade @user <your card> for <their card>";
      const rest = args.filter((a) => !a.startsWith("@")).join(" ");
      const [giveRaw, wantRaw] = rest.split(/\s+for\s+/i);
      const give = giveRaw ? findLoungePokemonCard(giveRaw) : undefined;
      const want = wantRaw ? findLoungePokemonCard(wantRaw) : undefined;
      if (!give || !want) return "Usage: !trade @user <your card> for <their card>";
      if (!((me.cards[give.id] ?? 0) > 0)) return `@${ctx.actorName}, you don't own ${give.name}.`;
      const target = trainer(ctx, ctx.targetKey, (ctx.targetName ?? "").replace(/^@/, ""));
      if (!((target.cards[want.id] ?? 0) > 0)) return `${ctx.targetName} doesn't own ${want.name}.`;
      ctx.state.trades = ctx.state.trades.filter((t) => t.fromKey !== ctx.actorKey && t.toKey !== ctx.targetKey);
      ctx.state.trades.push({
        id: `${ctx.actorKey}:${ctx.nowMs()}`, fromKey: ctx.actorKey, fromName: ctx.actorName,
        toKey: ctx.targetKey, toName: (ctx.targetName ?? "").replace(/^@/, ""),
        giveId: give.id, wantId: want.id, expiresAt: ctx.nowMs() + TRADE_TTL_MS,
      });
      return `${ctx.targetName}, @${ctx.actorName} offers ${label(give)} for your ${label(want)} — reply !trade accept within 10 minutes.`;
    }
    case "battle": {
      if (!ctx.targetKey || ctx.targetKey === ctx.actorKey) return "Usage: !battle @user (both trainers need cards; winner +15 pts).";
      if (!totalCards(me)) return `@${ctx.actorName} has no cards yet — !pack first.`;
      const target = trainer(ctx, ctx.targetKey, (ctx.targetName ?? "").replace(/^@/, ""));
      if (!totalCards(target)) return `${ctx.targetName} has no cards yet — they need !pack first.`;
      const wait = LOUNGE_BATTLE_COOLDOWN_MS - (ctx.nowMs() - me.lastBattleAt);
      if (me.lastBattleAt && wait > 0) return `@${ctx.actorName}, battle cooldown — try again in ${Math.ceil(wait / 60_000)}m.`;
      me.lastBattleAt = ctx.nowMs();
      const side = (t: LoungeTrainerV1) => {
        const team = t.team.map((id) => BY_ID.get(id)).filter((c) => c && (t.cards[c.id] ?? 0) > 0) as LoungePokemonCardV1[];
        const picks = team.length ? team : topCards(t, 3);
        return { picks, score: picks.reduce((s, c) => s + c.power, 0) + Math.floor(ctx.random() * 60) };
      };
      const mine = side(me), theirs = side(target);
      const iWin = mine.score >= theirs.score;
      const winner = iWin ? me : target, loser = iWin ? target : me;
      winner.wins += 1; loser.losses += 1;
      const balance = ctx.adjustBalance(iWin ? ctx.actorKey : ctx.targetKey, winner.name, LOUNGE_BATTLE_PRIZE);
      const best = [...mine.picks, ...theirs.picks].sort((a, b) => b.power - a.power)[0]!;
      ctx.showcase?.(best, winner.name);
      return `Battle! @${ctx.actorName} (${mine.picks.map((c) => c.name).join("/")}, ${mine.score}) vs ${ctx.targetName} (${theirs.picks.map((c) => c.name).join("/")}, ${theirs.score}) — @${winner.name} wins +${LOUNGE_BATTLE_PRIZE} pts (balance ${balance})! Record ${winner.wins}W/${winner.losses}L.`;
    }
    default:
      return undefined;
  }
}

export const LOUNGE_POKEMON_COMMANDS = ["pokemon", "pack", "collection", "show", "deck", "trade", "battle"] as const;
export const LOUNGE_POKEMON_MUTATING = new Set(["pack", "deck", "trade", "battle"]);
