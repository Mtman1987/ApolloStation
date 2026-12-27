import { buildDshSignalPresentation } from "./signal-presentation.js";

// The Lost Signal prize spend — MT's highlight-your-message reward, restored
// from donor StreamWeaver's handleDiscordSignalCommand
// (src/services/signal-system.ts). In the donor, a player who had stabilized
// the Lost Signal could post `!signal <message>` in Discord: the dispatcher
// checked the SPMT easter-egg entitlement (eggs.signal), deleted the raw
// command, and reposted the text as the highlighted "📡 SIGNAL" embed.
// Apollo already carries the presentation (signal-presentation.ts) and the
// internal transmit endpoint (web-controls.ts), but no chat-side caller —
// this is that caller, wired into the live worker's chat-gateway event loop
// beside the bare `!signal` hunt trigger it already runs. The entitlement
// source is Apollo's canonical egg record: the platform event
// ecosystem.easter-egg.signal.completed.v1, the same record the shell's
// egg-completion reconcile confirms against.

export const DSH_SIGNAL_EGG_EVENT_TYPE = "ecosystem.easter-egg.signal.completed.v1";
// The donor's SIGNAL_COMMUNITY_SPOTLIGHT_GIF_URL, also the transmit
// endpoint's default badge.
export const DSH_SIGNAL_BADGE_URL = "https://cdn.discordapp.com/emojis/1284931162896334929.gif";

export interface DshSignalPrizePortsV1 {
  listSignalCompletions(tenantId: string, userId: string): Promise<Array<Record<string, unknown>>>;
  resolveUserId(tenantId: string, providerUserId: string): Promise<string | undefined>;
  createMessage(tenantId: string, channelId: string, payload: Record<string, unknown>): Promise<string>;
  deleteMessage(tenantId: string, channelId: string, messageId: string): Promise<void>;
}

// The donor's command split: `!signal` followed by the message to highlight.
// A bare `!signal` is the hunt trigger, not a prize spend, and returns
// undefined here.
export function parseDshSignalPrizeText(text: string): string | undefined {
  const trimmed = String(text ?? "").trim();
  const match = /^!signal\b/i.exec(trimmed);
  if (!match) return undefined;
  const rest = trimmed.slice(match[0].length).trim();
  return rest ? rest : undefined;
}

export function isDshSignalCompletionEvent(event: Record<string, unknown>, userId: string): boolean {
  const payload = (event?.payload && typeof event.payload === "object" ? event.payload : {}) as Record<string, unknown>;
  return event?.type === DSH_SIGNAL_EGG_EVENT_TYPE
    && payload.egg === "signal"
    && payload.completed === true
    && payload.userId === userId;
}

export async function handleDshSignalPrize(
  ports: DshSignalPrizePortsV1,
  input: {
    tenantId: string;
    channelId: string;
    messageId: string;
    providerUserId: string;
    canonicalUserId?: string;
    username: string;
    displayName?: string;
    signalText: string;
  },
): Promise<{ handled: true; ok: boolean; messageId?: string }> {
  const userId = input.canonicalUserId
    ?? (await ports.resolveUserId(input.tenantId, input.providerUserId).catch(() => undefined));
  const completions = userId
    ? await ports.listSignalCompletions(input.tenantId, userId).catch(() => [] as Array<Record<string, unknown>>)
    : [];
  const entitled = Boolean(userId) && completions.some((event) => isDshSignalCompletionEvent(event, userId!));
  if (!entitled) {
    // The donor's refusal, word for word.
    await ports.createMessage(input.tenantId, input.channelId, { content: "NO CARRIER AUTHORIZATION.", allowed_mentions: { parse: [] } }).catch(() => undefined);
    return { handled: true, ok: false };
  }
  const presentation = buildDshSignalPresentation({
    displayName: input.displayName || input.username,
    username: input.username,
    signalText: input.signalText,
    signalBadgeUrl: DSH_SIGNAL_BADGE_URL,
  });
  // The transmit endpoint's embed construction: the presentation embed
  // carrying the sender as its author.
  const embed = { ...presentation.embeds[0], author: { name: presentation.webhookUsername, icon_url: presentation.webhookAvatarUrl } };
  const messageId = await ports.createMessage(input.tenantId, input.channelId, { content: "", embeds: [embed], allowed_mentions: { parse: [] } });
  if (messageId) {
    await ports.deleteMessage(input.tenantId, input.channelId, input.messageId).catch((error) => {
      console.warn("[Signal] replacement posted but source Discord command could not be deleted", error);
    });
  }
  return { handled: true, ok: true, messageId };
}
