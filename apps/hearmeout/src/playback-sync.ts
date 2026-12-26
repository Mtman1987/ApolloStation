// Synchronized playback clock for HearMeOut rooms.
//
// Functionality ported (not donor code): the donor room player kept every
// viewer on one shared timeline — a late joiner or a reconnected viewer
// lands at the room's current position, pause freezes that position for
// everyone, resume continues from the frozen position instead of jumping,
// and a seek moves the whole room while preserving play/pause state.
// Apollo already stores that timeline as {status, position, updatedAt} in
// room-media-core; this module is the single clean implementation of the
// clock math and drift decisions built on that existing shape, so the room
// browser, the Discord Activity surface, and future clients stop each
// re-deriving it with different thresholds. It is pure and DOM-free so it
// can be unit tested and reused on either side of the wire.

export type HearMeOutPlaybackStatus = "idle" | "paused" | "playing";

export interface HearMeOutPlaybackClockV1 {
  status: HearMeOutPlaybackStatus;
  /** Position in seconds at `updatedAt`. */
  position: number;
  /** ISO timestamp of the last play/pause/seek transition. */
  updatedAt: string;
}

export interface HearMeOutPositionOptions {
  /** Client clock, ms since epoch. Defaults to Date.now(). */
  nowMs?: number;
  /**
   * Estimated server-minus-client clock offset in ms (see
   * hearMeOutServerClockOffsetMs). A viewer whose device clock is minutes
   * off would otherwise join minutes away from the room.
   */
  serverOffsetMs?: number;
  /** Known media duration; the position never reports past the end. */
  durationSeconds?: number | undefined;
}

function finiteNonNegative(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function clampToDuration(position: number, durationSeconds?: number): number {
  const duration = Number(durationSeconds);
  return Number.isFinite(duration) && duration > 0 ? Math.min(position, duration) : position;
}

/**
 * The room's position right now. This is the late-join calculation: a
 * viewer arriving mid-song starts here, not at zero and not at the stale
 * position stored when playback last changed state. Paused and idle rooms
 * are frozen; a playing room advances from its anchor. Invalid anchors
 * degrade to the stored position instead of NaN, and a client clock behind
 * the anchor never moves the room backwards.
 */
export function hearMeOutSynchronizedPosition(
  playback: HearMeOutPlaybackClockV1,
  options: HearMeOutPositionOptions = {},
): number {
  const base = finiteNonNegative(playback?.position);
  if (playback?.status !== "playing") return clampToDuration(base, options.durationSeconds);
  const anchorMs = Date.parse(playback.updatedAt);
  if (!Number.isFinite(anchorMs)) return clampToDuration(base, options.durationSeconds);
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const offsetMs = Number.isFinite(options.serverOffsetMs) ? Number(options.serverOffsetMs) : 0;
  const elapsedSeconds = Math.max(0, nowMs + offsetMs - anchorMs) / 1_000;
  return clampToDuration(base + elapsedSeconds, options.durationSeconds);
}

/**
 * Estimate server-minus-client clock offset from one request round trip
 * (NTP midpoint): the server timestamp is assumed to have been taken half
 * way between sending and receiving. Returns undefined for impossible
 * samples (negative round trip, unparseable server time, or an offset so
 * large it must be a bad sample rather than a skewed device clock), so a
 * caller keeps its previous estimate instead of lurching.
 */
export function hearMeOutServerClockOffsetMs(
  serverNow: string | number,
  clientSentMs: number,
  clientReceivedMs: number,
  maximumOffsetMs = 10 * 60_000,
): number | undefined {
  const serverMs = typeof serverNow === "number" ? serverNow : Date.parse(serverNow);
  if (!Number.isFinite(serverMs) || !Number.isFinite(clientSentMs) || !Number.isFinite(clientReceivedMs)) return undefined;
  if (clientReceivedMs < clientSentMs) return undefined;
  const offset = serverMs - (clientSentMs + clientReceivedMs) / 2;
  return Math.abs(offset) <= maximumOffsetMs ? offset : undefined;
}

export type HearMeOutPlaybackAction = "play" | "pause" | "seek";

/**
 * Apply a room control to the shared clock. Pause freezes the effective
 * position (not the stale anchor), resume rebases the anchor to now at the
 * frozen position so nobody jumps, and seek moves the anchor while keeping
 * the current play/pause state. An explicit position (the controlling
 * viewer's own media clock) wins when supplied, matching room-media-core.
 * Seeks clamp inside the media when its duration is known.
 */
export function hearMeOutPlaybackTransition(
  playback: HearMeOutPlaybackClockV1,
  action: HearMeOutPlaybackAction,
  options: HearMeOutPositionOptions & { position?: number } = {},
): HearMeOutPlaybackClockV1 {
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const offsetMs = Number.isFinite(options.serverOffsetMs) ? Number(options.serverOffsetMs) : 0;
  const updatedAt = new Date(nowMs + offsetMs).toISOString();
  const effective = hearMeOutSynchronizedPosition(playback, options);
  if (action === "seek") {
    const target = Number.isFinite(options.position) ? finiteNonNegative(options.position) : effective;
    return { status: playback.status, position: clampToDuration(target, options.durationSeconds), updatedAt };
  }
  const position = Number.isFinite(options.position)
    ? clampToDuration(finiteNonNegative(options.position), options.durationSeconds)
    : effective;
  return { status: action === "play" ? "playing" : "paused", position, updatedAt };
}

export type HearMeOutSyncMode = "late-join" | "reconnect" | "steady";

export interface HearMeOutSyncDecisionInput {
  /** This viewer's media element position, seconds. */
  currentTime: number;
  /** The room's synchronized position, seconds. */
  targetPosition: number;
  status: HearMeOutPlaybackStatus;
  /** Media element readyState; below 1 there is nothing to seek yet. */
  readyState: number;
  /** True while a previous seek is still in flight. */
  seeking?: boolean;
  mode?: HearMeOutSyncMode;
  durationSeconds?: number | undefined;
  /** Steady-state drift tolerated before correcting. Default 1.5s. */
  steadyDriftSeconds?: number;
  /** Drift tolerated on late join / reconnect. Default 0.35s. */
  joinDriftSeconds?: number;
}

export interface HearMeOutSyncDecision {
  /** Position to seek to, when a correction is needed. */
  seekTo?: number;
  /** Whether the local element should be playing after correction. */
  shouldPlay: boolean;
  /** Signed drift (target - current) that produced this decision. */
  driftSeconds: number;
}

/**
 * Decide how one viewer converges on the room. Joining late or coming back
 * from a disconnect/background tab corrects tightly so the viewer actually
 * lands with the room; steady state tolerates ordinary jitter instead of
 * constantly seeking. Never seeks while a seek is in flight or before
 * metadata exists, and never seeks into the final instant of the media,
 * which would fire `ended` and advance the queue for everyone.
 */
export function hearMeOutPlaybackSyncDecision(input: HearMeOutSyncDecisionInput): HearMeOutSyncDecision {
  const shouldPlay = input.status === "playing";
  const current = finiteNonNegative(input.currentTime);
  const target = clampToDuration(finiteNonNegative(input.targetPosition), input.durationSeconds);
  const driftSeconds = target - current;
  if (!Number.isFinite(input.readyState) || input.readyState < 1 || input.seeking) {
    return { shouldPlay, driftSeconds };
  }
  const tolerance = input.mode === "steady" || input.mode === undefined
    ? finiteNonNegative(input.steadyDriftSeconds ?? 1.5)
    : finiteNonNegative(input.joinDriftSeconds ?? 0.35);
  if (Math.abs(driftSeconds) <= tolerance) return { shouldPlay, driftSeconds };
  const duration = Number(input.durationSeconds);
  const seekTo = Number.isFinite(duration) && duration > 0
    ? Math.min(target, Math.max(0, duration - 0.25))
    : target;
  // Already parked at the guarded end position: seeking again only loops.
  if (Math.abs(seekTo - current) <= tolerance) return { shouldPlay, driftSeconds };
  return { seekTo, shouldPlay, driftSeconds };
}

/**
 * Delay before the next reconnect/resync attempt: quick first retry for a
 * blip, then exponential backoff capped so a returning viewer resyncs
 * within seconds, not minutes. Deterministic (no jitter) so behaviour is
 * testable; callers polling on an interval can simply keep their cadence
 * and use this to schedule the resync attempt after a failure.
 */
export function hearMeOutReconnectDelayMs(attempt: number, baseMs = 500, maximumMs = 15_000): number {
  const step = Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 0;
  const base = finiteNonNegative(baseMs) || 500;
  const maximum = Math.max(base, finiteNonNegative(maximumMs) || 15_000);
  return Math.min(maximum, base * 2 ** Math.min(step, 10));
}
