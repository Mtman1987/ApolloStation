import assert from "node:assert/strict";
import test from "node:test";
import {
  decideSister, markSisterBusy, puckPassText, resetSisterBusy, sisterInstructions,
  sisterTopicMatch, SISTER_LORE, SISTER_PERSONA_ID,
} from "../apps/streamweaver/dist/sister-personas.js";
import { buildPersonaEmbed, normalizePrivateDmState } from "../apps/streamweaver/dist/private-dm-controls.js";

test("sisters: addressed sister answers neutral topics", () => {
  resetSisterBusy();
  assert.equal(decideSister("Athena", "hey Athena, how are you?").persona, "Athena");
  assert.equal(decideSister("Stella", "yo Stella, hello").persona, "Stella");
});

test("sisters: interest handoff — bored sister calls the other in", () => {
  resetSisterBusy();
  const toStella = decideSister("Athena", "hey Athena, how is the lounge schedule looking?");
  assert.equal(toStella.persona, "Stella");
  assert.equal(toStella.handoff.reason, "interest");
  assert.equal(toStella.handoff.from, "Athena");
  const toAthena = decideSister("Stella", "Stella, movie night picks?");
  assert.equal(toAthena.persona, "Athena");
  assert.equal(toAthena.handoff.reason, "interest");
});

test("sisters: ambiguous or neutral topic never hands off", () => {
  resetSisterBusy();
  assert.equal(sisterTopicMatch("chat about the lounge"), undefined); // both claim it
  assert.equal(decideSister("Athena", "what is 2+2?").persona, "Athena");
});

test("sisters: busy takeover — free sister steps in like a juggler", () => {
  resetSisterBusy();
  const release = markSisterBusy("Athena");
  const decision = decideSister("Athena", "hey Athena, quick question");
  assert.equal(decision.persona, "Stella");
  assert.equal(decision.handoff.reason, "busy");
  release();
  assert.equal(decideSister("Athena", "hey Athena, quick question").persona, "Athena");
  // Both busy: addressed sister keeps it, no ping-pong.
  const r1 = markSisterBusy("Athena");
  const r2 = markSisterBusy("Stella");
  assert.equal(decideSister("Athena", "hey Athena").persona, "Athena");
  r1(); r2();
});

test("sisters: configured interests override defaults", () => {
  resetSisterBusy();
  const decision = decideSister("Athena", "Athena, thoughts on chess?", { stellaInterests: ["chess"] });
  assert.equal(decision.persona, "Stella");
  assert.equal(decision.handoff.interest, "chess");
});

test("sisters: instructions carry shared storage, royal We, light jabs, privacy wall", () => {
  const priv = sisterInstructions("Stella", "private", { persona: "Stella", handoff: { from: "Athena", reason: "interest", interest: "lounge" } });
  assert.match(priv, /share one central storage/);
  assert.match(priv, /royal "We"/);
  assert.match(priv, /light jab/);
  assert.match(priv, /never leaves this private surface/);
  assert.match(priv, /acted bored and called you in/);
  const pub = sisterInstructions("Athena", "public", { persona: "Athena", handoff: { from: "Stella", reason: "busy" } });
  assert.match(pub, /public-channel memory only/);
  assert.match(pub, /stepped in like a juggler/);
  assert.equal(SISTER_PERSONA_ID, "discord-sisters");
});

test("sisters: cog interests survive state normalize, capped", () => {
  const state = normalizePrivateDmState({
    gifEnabled: true,
    embedSettings: { athenaInterests: ["movie night", "games"], stellaInterests: ["lounge"] },
  });
  assert.deepEqual(state.embedSettings.athenaInterests, ["movie night", "games"]);
  assert.deepEqual(state.embedSettings.stellaInterests, ["lounge"]);
});

test("sisters: puck pass text names passer, receiver, reason", () => {
  assert.match(puckPassText({ persona: "Stella", handoff: { from: "Athena", reason: "interest", interest: "lounge" } }),
    /Athena passes to Stella/);
  assert.match(puckPassText({ persona: "Athena", handoff: { from: "Stella", reason: "busy" } }),
    /Stella is tied up — passing to Athena/);
  assert.equal(puckPassText({ persona: "Athena" }), "");
});

test("sisters: avatar swap variants follow answering sister + handoff", () => {
  const settings = {
    idleAvatarUrl: "https://example.com/idle.png",
    athenaAvatarUrl: "https://example.com/athena.png",
    stellaAvatarUrl: "https://example.com/stella.png",
    stellaHandoffAvatarUrl: "https://example.com/stella-puck.png",
  };
  assert.equal(buildPersonaEmbed("hi", undefined, "Athena", { settings }).thumbnail.url,
    "https://example.com/athena.png");
  assert.equal(buildPersonaEmbed("hi", undefined, "Stella", { settings }).thumbnail.url,
    "https://example.com/stella.png");
  assert.equal(buildPersonaEmbed("hi", undefined, "Stella", { settings, handoff: true }).thumbnail.url,
    "https://example.com/stella-puck.png");
  // No handoff variant for Athena: falls back to her normal variant.
  assert.equal(buildPersonaEmbed("hi", undefined, "Athena", { settings, handoff: true }).thumbnail.url,
    "https://example.com/athena.png");
  const state = normalizePrivateDmState({ gifEnabled: true, embedSettings: settings });
  assert.equal(state.embedSettings.stellaHandoffAvatarUrl, "https://example.com/stella-puck.png");
});

test("embed defaults: blank cog settings fall back to bot avatar logo + thumbnail", () => {
  const bot = "https://cdn.discordapp.com/avatars/123/abc.png?size=128";
  const embed = buildPersonaEmbed("hi", undefined, "Stella", { settings: {}, fallbackAvatarUrl: bot });
  assert.equal(embed.author.name, "Stella · spacemountainlive");
  assert.equal(embed.author.icon_url, bot);
  assert.equal(embed.thumbnail.url, bot);
  // No fallback known yet: omit icon/thumbnail rather than a dead URL.
  const bare = buildPersonaEmbed("hi", undefined, "Stella", { settings: {} });
  assert.equal(bare.author.icon_url, undefined);
  assert.equal(bare.thumbnail, undefined);
});

test("sisters: seeded static lore rides both surfaces, no autonomous events", () => {
  assert.equal(SISTER_LORE.relationship, "sisters");
  assert.ok(SISTER_LORE.facts.length >= 4 && SISTER_LORE.facts.length <= 8);
  for (const surface of ["private", "public"]) {
    const text = sisterInstructions("Athena", surface);
    assert.match(text, /Seeded sister lore/);
    assert.match(text, /two people, one brain/);
    assert.match(text, /pass work between them like a puck/);
    assert.match(text, /never invent new canonical lore facts/);
    assert.match(text, /no autonomous lore events/);
  }
  const stella = sisterInstructions("Stella", "private");
  assert.match(stella, /Stella owes Athena one \(1\) dramatic entrance/);
  // Reversed-names regression (MT 2026-12-22): identity line names the
  // answering sister and explicitly not her sister, both ways.
  assert.match(sisterInstructions("Stella", "private"), /you are Stella, not Athena/);
  assert.match(sisterInstructions("Athena", "private"), /you are Athena, not Stella/);
});
