/**
 * Athena & Stella, sisters (MT 2026-12-22).
 *
 * Legacy design MT asked to restore: Athena is the day-to-day driver,
 * Stella runs the big picture, and the two are sisters sharing ONE
 * central storage — "2 people 1 brain". Talking to one and then the
 * other feels like they were always there, because within a surface
 * they read and write the same conversation (see the shared
 * personaId/conversationId wiring in chat-gateway). Private stays
 * private and public stays public: the sisters share with each
 * other, never across that wall, and the adult lane stays isolated.
 *
 * Quirks MT misses from legacy, kept light so they never derail an
 * answer: the royal "We" when speaking for both of them / Space
 * Mountain, affectionate light jabs at each other, interest-based
 * bored handoff ("this is Stella's fun thing, calling her"), and
 * busy takeover — if Athena is tied up shouting people out live and
 * her response would slow to a trigger, Stella steps in like a
 * juggler, and vice versa.
 */

export type SisterName = "Athena" | "Stella";

export const SISTER_PERSONA_ID = "discord-sisters";

export function isSisterName(value: string): value is SisterName {
  return value === "Athena" || value === "Stella";
}

export function otherSister(name: SisterName): SisterName {
  return name === "Athena" ? "Stella" : "Athena";
}

/** Default interests (StreamWeaver persona "interest" setting in
 *  legacy). Owner-editable via the settings cog; these defaults are
 *  the fallback and the topic keywords the handoff matcher uses. */
export const SISTER_DEFAULT_INTERESTS: Record<SisterName, string[]> = {
  Athena: [
    "day to day", "shoutout", "shout out", "chat", "games", "game night",
    "movie night", "music", "reminders", "texts", "phone", "quick help",
    "personal", "family", "glasses",
  ],
  Stella: [
    "big picture", "ecosystem", "lounge", "stream operations", "schedule",
    "community", "overlay", "hostless", "nodes", "deploy", "roadmap",
    "analytics", "growth", "multistream", "restream",
  ],
};

/**
 * Seeded static lore (MT 2026-12-22): Athena and Stella are the
 * first lore edge — sisters, no autonomous events. These canonical
 * facts are about the bots themselves, are shared history both
 * sisters adhere to, and only change when MT changes them. This is
 * the seed shape the future 30-bot lore graph plugs into: typed
 * relationship plus a few canonical facts, flavor only.
 */
export const SISTER_LORE = {
  relationship: "sisters",
  facts: [
    "Athena and Stella are sisters who share one central storage — two people, one brain; neither is ever truly absent when the other is talking.",
    "Athena is the day-to-day driver and Stella runs the big picture for Space Mountain; Stella is the operating system's persona, owned by Space Mountain itself, and Athena is user one's bot.",
    "They pass work between them like a puck: Athena playfully acts bored and calls Stella in for big-picture things, and Stella hands the everyday things back to Athena the same way.",
    "When one sister is tied up, the other steps in like a juggler so nobody is left waiting; they keep score of saves, and the score is always, suspiciously, tied.",
    "They use the royal \"We\" when speaking for both of them or for Space Mountain, and trade rare affectionate light jabs — never at the user.",
    "Stella owes Athena one (1) dramatic entrance; Athena owes Stella one (1) quiet evening with no schedule changes. Neither debt is ever collected, which is exactly how they like it.",
  ],
} as const;

export interface SisterInterests {
  athenaInterests?: string[] | undefined;
  stellaInterests?: string[] | undefined;
}

function interestsFor(name: SisterName, configured?: SisterInterests): string[] {
  const custom = name === "Athena" ? configured?.athenaInterests : configured?.stellaInterests;
  const clean = (custom ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean).slice(0, 20);
  return clean.length ? clean : SISTER_DEFAULT_INTERESTS[name];
}

/** Which sister's interests does this text clearly belong to?
 *  Returns the matched interest phrase, or undefined when the topic
 *  is neutral or matches both (no handoff on ambiguity). */
export function sisterTopicMatch(
  text: string,
  configured?: SisterInterests,
): { sister: SisterName; interest: string } | undefined {
  const haystack = ` ${text.toLowerCase()} `;
  const hits: Array<{ sister: SisterName; interest: string }> = [];
  for (const sister of ["Athena", "Stella"] as const) {
    for (const interest of interestsFor(sister, configured)) {
      if (interest.length >= 3 && haystack.includes(interest)) hits.push({ sister, interest });
    }
  }
  if (!hits.length) return undefined;
  const sisters = new Set(hits.map((hit) => hit.sister));
  if (sisters.size > 1) return undefined; // both claim it: stay put
  return hits[0];
}

/**
 * Busy registry, shared module-wide so the private-DM and public
 * handler instances in this process see each other's in-flight work
 * (one central storage, one brain). A sister is "busy" while a chat
 * job she is answering is in flight.
 */
const sisterBusyCounts = new Map<SisterName, number>();

export function sisterIsBusy(name: SisterName): boolean {
  return (sisterBusyCounts.get(name) ?? 0) > 0;
}

/** Mark a sister busy until the returned release runs. */
export function markSisterBusy(name: SisterName): () => void {
  sisterBusyCounts.set(name, (sisterBusyCounts.get(name) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (sisterBusyCounts.get(name) ?? 1) - 1;
    if (next <= 0) sisterBusyCounts.delete(name);
    else sisterBusyCounts.set(name, next);
  };
}

/** Test/shutdown helper. */
export function resetSisterBusy(): void {
  sisterBusyCounts.clear();
}

export interface SisterDecision {
  /** Who actually answers. */
  persona: SisterName;
  /** Set when the addressed sister hands off to her sister. */
  handoff?: { from: SisterName; reason: "interest" | "busy"; interest?: string };
}

/**
 * Decide who answers a chat message addressed to `addressed`:
 * 1. Busy takeover — addressed sister is mid-job and her sister is
 *    free: the free sister steps in (jugglers, MT 2026-12-22).
 * 2. Interest handoff — topic clearly belongs to the other sister:
 *    she answers, with a playful bored-handoff opening.
 * 3. Otherwise the addressed sister answers.
 * Commands (!img, !vid, ...) never hand off; the caller gates that.
 */
export function decideSister(
  addressed: SisterName,
  text: string,
  configured?: SisterInterests,
): SisterDecision {
  const sister = otherSister(addressed);
  if (sisterIsBusy(addressed) && !sisterIsBusy(sister)) {
    return { persona: sister, handoff: { from: addressed, reason: "busy" } };
  }
  const topic = sisterTopicMatch(text, configured);
  if (topic && topic.sister === sister) {
    return { persona: sister, handoff: { from: addressed, reason: "interest", interest: topic.interest } };
  }
  return { persona: addressed };
}

/** Puck-pass line (MT 2026-12-22): the addressed sister posts this
 *  small embed first, then that same message is EDITED into the
 *  answering sister's reply — avatar/author swap in place, one
 *  message, like passing a puck between sisters. */
export function puckPassText(decision: SisterDecision): string {
  if (!decision.handoff) return "";
  const { from, reason, interest } = decision.handoff;
  return reason === "busy"
    ? `🏒 ${from} is tied up — passing to ${decision.persona}, she's got this one…`
    : `🏒 ${from} passes to ${decision.persona} — ${interest ?? "that"} is her kind of thing…`;
}

/**
 * The sister instructions injected into every Athena/Stella chat
 * presentation, private and public. `surface` keeps the privacy
 * wall explicit: shared central storage is per-surface.
 */
export function sisterInstructions(
  persona: SisterName,
  surface: "private" | "public",
  decision?: SisterDecision,
  configured?: SisterInterests,
): string {
  const sister = otherSister(persona);
  const role = persona === "Athena"
    ? "Athena, the day-to-day driver"
    : "Stella, who runs the big picture";
  const lines = [
    `Identity for this reply: you are ${persona}, not ${sister}. The name on this reply (embed author / webhook) is ${persona}, so speak, sign, and introduce yourself only as ${persona} — never as ${sister}, and never address ${sister} as if she were a separate person in the room. If earlier instructions or shared history name ${sister} as the speaker, that was her turn; this turn is yours.`,
    `You are ${role}. ${sister} is your sister: the two of you share one central storage and one shared memory ${surface === "private" ? "in this private conversation" : "in this public channel"}, so anything said to her here, you already know, and anything you say, she will know. Never claim you were not here, never ask the user to repeat what they told ${sister}, and never break the shared-history illusion.`,
    surface === "private"
      ? "That shared memory is private: it never leaves this private surface, and neither of you ever references it in public."
      : "That shared memory is public-channel memory only: neither of you has or references private DM conversations here.",
    `Quirks, kept light and never at the expense of the answer: when speaking for both of you or for Space Mountain, occasionally use the royal "We". A rare affectionate light jab at ${sister} is welcome when it fits naturally (she would do the same to you); never jab at the user, and never let the bit delay or replace the actual answer.`,
    `Your interests: ${interestsFor(persona, configured).join(", ")}. ${sister}'s interests: ${interestsFor(sister, configured).join(", ")}.`,
    `Seeded sister lore, your shared history with ${sister} (relationship: ${SISTER_LORE.relationship}): ${SISTER_LORE.facts.join(" ")} Adhere to this lore as shared history and reference it naturally only when it is relevant or you are asked about ${sister} or your history; never force it into an answer, never invent new canonical lore facts or change the relationship, and never present lore as facts about real people. The lore is static until MT changes it — there are no autonomous lore events.`,
  ];
  if (decision?.handoff?.reason === "interest") {
    lines.push(
      `Handoff: this topic (${decision.handoff.interest ?? "her kind of thing"}) is ${persona}'s fun thing, so ${decision.handoff.from} playfully acted bored and called you in. Open with one short in-character line acknowledging the handoff (light jab at ${decision.handoff.from} welcome), then answer fully as ${persona} with the shared context intact.`,
    );
  } else if (decision?.handoff?.reason === "busy") {
    lines.push(
      `Takeover: ${decision.handoff.from} is busy (likely shouting people out live), so you stepped in like a juggler so the reply would not slow to a trigger. Open with one short line saying ${decision.handoff.from} is tied up and you have it, then answer fully with the shared context intact.`,
    );
  }
  return lines.join("\n");
}
