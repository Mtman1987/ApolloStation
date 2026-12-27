import type { StreamWeaverPersonaConfigV1 } from "./chat-gateway-consumer.js";
import { STREAMWEAVER_FLOW_PACKAGE_KIND, type StreamWeaverFlowPackageStore, type StreamWeaverFlowPackageV1 } from "./flow-packages.js";
import type { StreamWeaverPersonaSettingsStore } from "./persona-settings.js";

/**
 * MT's permanent StreamWeaver test seed (MT 2026-12-27).
 *
 * MT asked for a few settings set permanently for him so he can test
 * the Twitch listener while general persistence is fragile (the
 * StreamWeaver tenant database was wiped by Node 2 redeploys until
 * PR #986, and Turso writes stay blocked until the expected reset
 * around 2027-01-01). "Permanent" here means the settings are seeded
 * from code at runtime boot whenever they are absent, so they exist
 * for his tenant even if the StreamWeaver database is wiped entirely.
 * Seeding never overwrites: once MT edits the persona or the test
 * flow in StreamWeaver, his saved version is what stays (the persona
 * import is a no-op at revision > 0, and the flow is only created
 * when missing). Scoped to MT's tenant only — no other tenant is
 * touched.
 *
 * The tenant is "spacemountainlive": MT's own tenant, the one every
 * Node 2 lane defaults to and the tenant his Twitch bot connections
 * (mtman1987 with the Athena bot, and the Lounge pair
 * spacemountainlive/stellabot87) are discovered under.
 */
export const MT_PERMANENT_SEED_TENANT_ID = "spacemountainlive";

/** The codebase's canonical owner ID for MT (the same fallback the
 *  SPMT owner-sandbox ensure uses for the spacemountainlive tenant).
 *  Home-channel name triggering does not depend on this value; it
 *  governs owner recognition for summons and owner-only surfaces. */
export const MT_PERMANENT_SEED_OWNER_ID = "usr_owner_mtman1987";

/** MT's own donor trigger design, quoted verbatim (MT 2026-12-27):
 *  "(?i).*@?athena.*" — case-insensitive, optional @ before the name,
 *  the name anywhere in the message, no word boundaries, so people
 *  talking to the bot can keep their language natural and it still
 *  triggers a response. The persona consumer's home-channel matcher
 *  implements exactly this shape for the configured name/alias. */
export const MT_PERMANENT_ATHENA_TRIGGER_PATTERN = "(?i).*@?athena.*";

export const MT_PERMANENT_TEST_PACKAGE_ID = "mtman1987.permanent-test-hello";
export const MT_PERMANENT_TEST_TRIGGER = "!hello";
/** Marker carried in the test reply so a live proof names this seed. */
export const MT_PERMANENT_TEST_MARKER = "permanent-test-hello";

/**
 * The Athena persona for MT's tenant, in the exact legacy-import
 * shape StreamWeaverPersonaSettingsStore consumes (the same shape
 * the Bot & Persona surface saves). Home channels are the Twitch
 * channel logins his bot connections join, which is the channelId
 * Twitch deliveries carry: in a home channel the persona consumer
 * matches MT's donor pattern "(?i).*@?athena.*" — the name anywhere,
 * in any case, with or without an @, and no word boundaries — so
 * "athena hello" with no !command invokes Athena. Replies run
 * through Stellar Core's strict-free provider chain
 * (gemini/groq/openrouter/cloudflare failover) — the ecosystem's
 * free AI lane, never a paid provider.
 */
export const MT_PERMANENT_PERSONA: StreamWeaverPersonaConfigV1 = {
  schemaVersion: 1,
  tenantId: MT_PERMANENT_SEED_TENANT_ID,
  personaId: "persona-athena",
  displayName: "Athena",
  aliases: ["athena"],
  botAccountNames: [],
  ownerCanonicalUserId: MT_PERMANENT_SEED_OWNER_ID,
  homeChannelIds: ["spacemountainlive", "mtman1987"],
  summonWindowMs: 10 * 60 * 1000,
  instructions: "You are Athena, MT's assistant and the Space Mountain community bot, answering live in Twitch chat. Be warm, accurate, helpful, and concise: keep replies short enough for chat, use plain language, and never invent facts you cannot verify — say plainly when you cannot verify something.",
  memoryPolicy: "conversation",
  interests: [],
};

/** One plain test command so MT can prove the command path separately
 *  from the AI persona path. A single send-chat step, in the installed
 *  flow package shape StreamWeaverInstalledFlowConsumer reads live
 *  per message. Clearly a test command; MT can edit or delete it. */
export const MT_PERMANENT_TEST_PACKAGE: StreamWeaverFlowPackageV1 = {
  schemaVersion: 1,
  kind: STREAMWEAVER_FLOW_PACKAGE_KIND,
  packageId: MT_PERMANENT_TEST_PACKAGE_ID,
  packageKind: "command_flow",
  installUnit: "flow",
  name: "Permanent test: !hello",
  description: "Crew-seeded permanent test command for MT (2026-12-27): proves the StreamWeaver command path fires and survives a wiped database. Safe to edit or delete in StreamWeaver.",
  author: { id: "mtman1987", displayName: "mtman1987" },
  visibility: "private",
  collection: "Permanent test",
  tags: ["permanent-test", "crew-seeded"],
  commands: [{
    id: "command.permanent-test-hello",
    trigger: MT_PERMANENT_TEST_TRIGGER,
    aliases: [],
    role: "primary",
    required: true,
    actionIds: ["action.permanent-test-hello"],
    family: "custom",
    cooldownSeconds: 5,
    matcher: "command",
    runtime: "flow",
    enabled: true,
  }],
  actions: [{
    id: "action.permanent-test-hello",
    type: "send-chat",
    enabled: true,
    config: { text: `Hello {{tags.display-name}} — Athena here. The permanent test command works: StreamWeaver heard you and the command path fired. [${MT_PERMANENT_TEST_MARKER}]` },
  }],
  createdAt: "2026-12-27T17:00:00.000Z",
  updatedAt: "2026-12-27T17:00:00.000Z",
};

export interface StreamWeaverPermanentSeedReportV1 {
  tenantId: string;
  persona: "imported" | "already-configured";
  flow: "installed" | "re-enabled" | "already-installed";
}

/** Seed MT's permanent persona + test command when absent. Idempotent
 *  and non-destructive: existing tenant configuration always wins. */
export function ensureStreamWeaverPermanentSeed(personas: StreamWeaverPersonaSettingsStore, flows: StreamWeaverFlowPackageStore): StreamWeaverPermanentSeedReportV1 {
  const [persona] = personas.importLegacy([MT_PERMANENT_PERSONA]);
  if (!flows.get(MT_PERMANENT_SEED_TENANT_ID, MT_PERMANENT_TEST_PACKAGE_ID)) {
    flows.saveDraft(MT_PERMANENT_SEED_TENANT_ID, MT_PERMANENT_TEST_PACKAGE, { id: MT_PERMANENT_TEST_PACKAGE.author.id, displayName: MT_PERMANENT_TEST_PACKAGE.author.displayName });
  }
  const install = flows.listInstalls(MT_PERMANENT_SEED_TENANT_ID).find((row) => row.packageId === MT_PERMANENT_TEST_PACKAGE_ID);
  let flow: StreamWeaverPermanentSeedReportV1["flow"];
  if (!install) { flows.install(MT_PERMANENT_SEED_TENANT_ID, MT_PERMANENT_TEST_PACKAGE_ID); flow = "installed"; }
  else if (install.enabled === false) { flows.setInstallEnabled(MT_PERMANENT_SEED_TENANT_ID, MT_PERMANENT_TEST_PACKAGE_ID, true); flow = "re-enabled"; }
  else flow = "already-installed";
  return { tenantId: MT_PERMANENT_SEED_TENANT_ID, persona: persona!.status, flow };
}
