import type { IncomingMessage, ServerResponse } from 'node:http';

// Donor-to-live: Apollo HearMeOut now serves the Lounge media session the
// donor bridge used to read from the retired Fly host
// (GET/POST /api/internal/lounge/media). The session source is the Apollo
// broadcast program's public Lounge session on Hostless Node 2; this module
// only maps it to the bridge's wire shape and enforces service authorization
// supplied by the caller.
export interface LoungeMediaRouteDeps {
  authorize(request: IncomingMessage): Promise<void>;
  read(): any;
  control(action: string, expectedRequestId?: string): any;
}

export function loungeMediaSession(session: any) {
  const mapRequest = (request: any) => request ? {
    requestId: String(request.requestId),
    requestedBy: request.requestedBy ?? null,
    addedAt: request.addedAt ?? null,
    item: request.item ? {
      id: String(request.item.itemId ?? request.item.id ?? request.requestId),
      type: request.item.type ?? 'movie',
      title: String(request.item.title ?? 'Untitled media'),
      source: String(request.item.source ?? 'HearMeOut'),
      playbackUrl: String(request.item.playbackUrl ?? ''),
      ...(request.item.posterUrl ? { poster: String(request.item.posterUrl) } : {}),
      ...(request.item.metadata ? { metadata: request.item.metadata } : {}),
    } : null,
  } : null;
  return {
    id: String(session?.roomId ?? session?.sessionId ?? 'system-spacemountainlive-lounge'),
    queue: Array.isArray(session?.queue) ? session.queue.map(mapRequest) : [],
    current: mapRequest(session?.current ?? null),
    playback: {
      status: ['idle', 'paused', 'playing'].includes(session?.playback?.status) ? session.playback.status : 'idle',
      position: Math.max(0, Number(session?.playback?.position || 0)),
      updatedAt: Date.parse(session?.playback?.updatedAt) || Date.now(),
      muted: Boolean(session?.playback?.muted),
      volume: Number(session?.playback?.volume ?? 100),
    },
  };
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(text);
}

export async function handleLoungeMediaRoute(request: IncomingMessage, response: ServerResponse, deps: LoungeMediaRouteDeps): Promise<void> {
  try {
    await deps.authorize(request);
    if (request.method === 'GET') return sendJson(response, 200, { session: loungeMediaSession(deps.read()) });
    if (request.method !== 'POST') return sendJson(response, 405, { error: 'method_not_allowed' });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > 16 * 1024) return sendJson(response, 413, { error: 'body_too_large' });
      chunks.push(chunk as Buffer);
    }
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return sendJson(response, 400, { error: 'invalid_json' }); }
    const action = String(body.action ?? '');
    if (!['skip', 'clear', 'play', 'pause'].includes(action)) return sendJson(response, 400, { error: 'unknown_action' });
    // The Apollo broadcast program cannot pause or stop playback; say so
    // plainly instead of pretending the donor control landed.
    if (action === 'play' || action === 'pause') return sendJson(response, 409, { error: 'playback_control_unsupported', message: 'Apollo Lounge playback cannot be paused or resumed from the media bridge' });
    const expectedRequestId = typeof body.expectedRequestId === 'string' && body.expectedRequestId ? body.expectedRequestId : undefined;
    return sendJson(response, 200, { session: loungeMediaSession(deps.control(action, expectedRequestId)) });
  } catch (error: any) {
    return sendJson(response, Number(error?.status) || 500, { error: 'lounge_media_failed', message: String(error?.message || error) });
  }
}
