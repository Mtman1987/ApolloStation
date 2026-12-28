import type { StreamWeaverCommunityStore } from "./community-store.js";
import type { SqliteStreamWeaverEconomyStore } from "./economy.js";
import type { StreamWeaverDonorCommandInvocationV1 } from "./donor-command-runtime.js";
import type { StreamWeaverPokemonStore } from "./pokemon-store.js";
import { executePokemonCommand } from "./pokemon-commands.js";

/**
 * Donor workflow reconciliation: catalog commands that had a frozen donor
 * definition but no Apollo handler, so they silently did nothing in chat.
 * Behavior follows the donor services (raid-message.ts, leaderboard-commands.ts
 * and the chat-dispatcher !show handler), re-expressed on Apollo's existing
 * tenant stores instead of donor file paths:
 *  - !raidmessage / !raid: anyone posts the saved raid message; only the
 *    broadcaster may replace it (450 chars), persisted per tenant.
 *  - !cleader: card-count leaderboard with the donor @mention comparison.
 *  - !bitsleader: donor maps this to the points leaderboard; same here,
 *    using the tenant currency name when configured.
 *  - !show <card>: find an owned card by exact name, name fragment or
 *    setCode-number and point at the existing Pokédex surface.
 */
export const STREAMWEAVER_RAID_MESSAGE_MAX = 450;

export class StreamWeaverDonorWorkflowCommands {
  constructor(
    private readonly community: StreamWeaverCommunityStore,
    private readonly economy: SqliteStreamWeaverEconomyStore,
    private readonly pokemon: StreamWeaverPokemonStore,
  ) {}

  /** Returns reply text, or undefined when the trigger is not ours. */
  execute(invocation: StreamWeaverDonorCommandInvocationV1): string | undefined {
    switch (invocation.canonicalTrigger) {
      case "!raidmessage": return this.raidMessage(invocation);
      case "!cleader": return this.cardLeaderboard(invocation);
      case "!bitsleader": return this.bitsLeaderboard(invocation);
      case "!bleader": return this.badgeLeaderboard(invocation);
      case "!show": return this.showCard(invocation);
      case "!brb": return this.brb(invocation, true);
      case "!back": return this.brb(invocation, false);
      case "!accept": return this.accept(invocation);
      default: return undefined;
    }
  }

  /** Donor !brb/!back: mod or broadcaster starts/stops BRB clips. */
  private brb(invocation: StreamWeaverDonorCommandInvocationV1, start: boolean): string {
    if (!invocation.actor.isModerator && !invocation.actor.isBroadcaster) {
      return "Only a moderator or the broadcaster can control BRB clips.";
    }
    this.community.requestTask(invocation.tenantId, invocation.deliveryId, { action: start ? "brb-start" : "brb-stop", source: "chat-command" });
    return start ? "🎬 Checking BRB clips and the live Community Spotlight..." : "👋 Welcome back!";
  }

  /** Donor bare !accept: accept the pending Pokémon trade. */
  private accept(invocation: StreamWeaverDonorCommandInvocationV1): string {
    try {
      return executePokemonCommand(this.pokemon, { ...invocation, canonicalTrigger: "!pokemon", args: ["accept", ...invocation.args] });
    } catch (error) {
      return `@${invocation.actor.displayName}, ${error instanceof Error ? error.message : "nothing to accept right now."}`;
    }
  }

  private raidMessage(invocation: StreamWeaverDonorCommandInvocationV1): string {
    const text = invocation.args.join(" ").replace(/\s+/g, " ").trim();
    const saved = this.community.settings(invocation.tenantId).raidMessage?.trim() ?? "";
    if (!text) {
      return saved || "No raid message saved yet. The broadcaster can save one with !raid Your message here.";
    }
    if (!invocation.actor.isBroadcaster) {
      return "Only the broadcaster can change the raid message. Anyone can type !raid or !raidmessage to post it.";
    }
    if (text.length > STREAMWEAVER_RAID_MESSAGE_MAX) {
      return `That raid message is too long. Use ${STREAMWEAVER_RAID_MESSAGE_MAX} characters or fewer; your saved message has not changed.`;
    }
    this.community.saveSettings(invocation.tenantId, { raidMessage: text });
    if (this.community.settings(invocation.tenantId).raidMessage !== text) {
      throw new Error("Raid message save verification failed");
    }
    return "✅ Raid message saved. Type !raid or !raidmessage to post it. Add text to either command to change it.";
  }

  private cardLeaderboard(invocation: StreamWeaverDonorCommandInvocationV1): string {
    const actor = { id: invocation.actor.userId ?? "", displayName: invocation.actor.displayName, owner: invocation.actor.isBroadcaster };
    const entries = [...this.pokemon.snapshot(invocation.tenantId, actor).trainers]
      .sort((a, b) => b.cards - a.cards || a.displayName.localeCompare(b.displayName))
      .map((entry, index) => ({ ...entry, displayName: entry.id === invocation.actor.userId ? invocation.actor.displayName : entry.displayName, rank: index + 1 }));
    if (!entries.length) return "No cards have been collected yet.";
    const compare = this.compare(invocation, entries);
    if (compare) return compare;
    const top = entries.slice(0, 10).map((e) => `#${e.rank} ${e.displayName} ${e.cards}`).join(" | ");
    const mine = entries.find((e) => e.id === invocation.actor.userId);
    return mine && mine.rank > 10 ? `${top} | @${invocation.actor.displayName}, you're currently #${mine.rank} with ${mine.cards} cards!` : `🏆 Cards: ${top}`;
  }

  private bitsLeaderboard(invocation: StreamWeaverDonorCommandInvocationV1): string {
    const entries = this.economy.listLeaderboard(invocation.tenantId, 100)
      .map((e) => ({ id: e.userId, displayName: e.userId, value: e.balance, rank: e.rank }));
    if (!entries.length) return "No points have been recorded yet.";
    const compare = this.compare(invocation, entries.map((e) => ({ ...e, cards: e.value })));
    if (compare) return compare;
    const currency = this.economy.getSettings(invocation.tenantId)?.currencyName || "Points";
    const top = entries.slice(0, 10).map((e) => `#${e.rank} ${e.displayName} ${e.value}`).join(" | ");
    const mine = entries.find((e) => e.id === invocation.actor.userId);
    return mine && mine.rank > 10 ? `${top} | @${invocation.actor.displayName}, you're currently #${mine.rank} with ${mine.value} ${currency.toLowerCase()}!` : `🏆 ${currency}: ${top}`;
  }

  /** Donor !bleader (badgeleader): badge/card-count leaderboard. */
  private badgeLeaderboard(invocation: StreamWeaverDonorCommandInvocationV1): string {
    const actor = { id: invocation.actor.userId ?? "", displayName: invocation.actor.displayName, owner: invocation.actor.isBroadcaster };
    const entries = [...this.pokemon.snapshot(invocation.tenantId, actor).trainers]
      .sort((a, b) => b.cards - a.cards || a.displayName.localeCompare(b.displayName))
      .map((entry, index) => ({ ...entry, displayName: entry.id === invocation.actor.userId ? invocation.actor.displayName : entry.displayName, rank: index + 1 }));
    if (!entries.length) return "No badges have been earned yet.";
    const compare = this.compare(invocation, entries);
    if (compare) return compare;
    const top = entries.slice(0, 10).map((e) => `#${e.rank} ${e.displayName} ${e.cards}`).join(" | ");
    return `🏅 Badges: ${top}`;
  }

  /** Donor @mention comparison: "@you (#r - v) vs @them (#r - v) → …". */
  private compare(
    invocation: StreamWeaverDonorCommandInvocationV1,
    entries: Array<{ id: string; displayName: string; cards: number; rank: number }>,
  ): string | undefined {
    const mention = invocation.args.join(" ").match(/@([\w.-]+)/)?.[1];
    if (!mention && !invocation.target) return undefined;
    const wanted = (mention ?? invocation.target!.username).toLowerCase();
    const target = entries.find((e) => e.id === invocation.target?.userId)
      ?? entries.find((e) => e.displayName.toLowerCase() === wanted || e.id.toLowerCase() === wanted);
    if (!target) return `@${invocation.actor.displayName}, no ${wanted} on this leaderboard yet.`;
    const mine = entries.find((e) => e.id === invocation.actor.userId)
      ?? { displayName: invocation.actor.displayName, cards: 0, rank: entries.length + 1 };
    const ahead = mine.rank < target.rank;
    return `@${invocation.actor.displayName} (#${mine.rank} - ${mine.cards}) vs @${target.displayName} (#${target.rank} - ${target.cards}) → ${ahead ? "You're ahead!" : "They're ahead!"} ${ahead ? "🎯" : "💥"}`;
  }

  private showCard(invocation: StreamWeaverDonorCommandInvocationV1): string {
    const search = invocation.args.join(" ").trim();
    if (!search) return `@${invocation.actor.displayName}, usage: !show <card name>`;
    if (!invocation.actor.userId) return `@${invocation.actor.displayName}, link your account before using Pokémon.`;
    const actor = { id: invocation.actor.userId, displayName: invocation.actor.displayName, owner: invocation.actor.isBroadcaster };
    const owned = this.pokemon.snapshot(invocation.tenantId, actor).trainer.collection.cards;
    const normalized = search.toLowerCase();
    const card = owned.find((c) => c.name.toLowerCase() === normalized)
      ?? owned.find((c) => `${c.setCode}-${c.number}`.toLowerCase() === normalized)
      ?? owned.find((c) => c.name.toLowerCase().includes(normalized));
    if (!card) return `@${invocation.actor.displayName}, you don't own any card matching "${search}".`;
    return `@${invocation.actor.displayName}, open ${card.name} (${card.setCode}-${card.number}) in StreamWeaver → Games → Pokédex.`;
  }
}
