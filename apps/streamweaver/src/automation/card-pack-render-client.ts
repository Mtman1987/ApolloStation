import type { CardPackOpenedEvent } from './card-pack-event.js';
import { buildCardPackRenderUrl } from './card-pack-event.js';

// Discord Stream Hub runs on Apollo Node 1; the donor Fly host is retired.
// DISCORD_STREAM_HUB_URL still overrides for a split deployment.
const DSH_URL = String(
  process.env.DISCORD_STREAM_HUB_URL
    || process.env.NEXT_PUBLIC_DISCORD_STREAM_HUB_URL
    || 'https://apollo-node-1.hostless.app',
).replace(/\/$/, '');

function secret() {
  return String(process.env.DSH_SERVICE_SECRET || process.env.DSH_CLIENT_SECRET || process.env.BOT_SECRET_KEY || '').trim();
}

async function request(path: string, init: RequestInit) {
  const token = secret();
  if (!token) throw new Error('DSH service credential is not configured');
  const response = await fetch(`${DSH_URL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`DSH card pack render failed ${response.status}: ${await response.text()}`);
  return response.json() as Promise<any>;
}

export async function queueCardPackGif(event: CardPackOpenedEvent, tenantId?: string) {
  const data = await request('/api/internal/card-pack/render', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventId: event.eventId,
      source: event.game,
      renderUrl: buildCardPackRenderUrl(event, tenantId),
      ...(tenantId ? { tenantId } : {}),
    }),
  });
  return data.job as { id: string; status: string; gifUrl?: string };
}

// Queue the render, wait for the finished GIF, and hand its URL to the
// caller exactly once. Returns null when the render fails or times out so
// pack-open chat never announces a dead link. Queueing alone (the old
// fire-and-forget call) left every finished GIF undelivered: nobody polled
// waitForCardPackGif, so the donor pack GIF never reached chat.
export async function deliverCardPackGif(
  event: CardPackOpenedEvent,
  tenantId: string | undefined,
  notify: (gifUrl: string) => Promise<void> | void,
  deps: {
    queue?: typeof queueCardPackGif;
    wait?: typeof waitForCardPackGif;
  } = {},
): Promise<string | null> {
  const queue = deps.queue || queueCardPackGif;
  const wait = deps.wait || waitForCardPackGif;
  const job = await queue(event, tenantId);
  const gifUrl = job?.status === 'ready' && /^https?:\/\//i.test(String(job.gifUrl || ''))
    ? String(job.gifUrl)
    : await wait(event.eventId);
  if (!gifUrl) return null;
  await notify(gifUrl);
  return gifUrl;
}

export async function waitForCardPackGif(eventId: string, timeoutMs = 120_000): Promise<string | null> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const data = await request(`/api/internal/card-pack/render?id=${encodeURIComponent(eventId)}`, { method: 'GET' });
    const job = data?.job;
    if (job?.status === 'ready' && /^https?:\/\//i.test(String(job.gifUrl || ''))) return String(job.gifUrl);
    if (job?.status === 'failed') return null;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return null;
}
