import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hearMeOutPlaybackSyncDecision,
  hearMeOutPlaybackTransition,
  hearMeOutReconnectDelayMs,
  hearMeOutServerClockOffsetMs,
  hearMeOutSynchronizedPosition,
} from '../apps/hearmeout/dist/playback-sync.js';
import { hearMeOutDecodingPlan } from '../apps/hearmeout/dist/playback-source.js';

const anchor = '2026-12-26T12:00:00.000Z';
const anchorMs = Date.parse(anchor);

test('late joiner lands at the room position, not the stored anchor', () => {
  const playback = { status: 'playing', position: 30, updatedAt: anchor };
  assert.equal(hearMeOutSynchronizedPosition(playback, { nowMs: anchorMs + 45_000 }), 75);
  // Paused and idle rooms are frozen for everyone.
  assert.equal(hearMeOutSynchronizedPosition({ ...playback, status: 'paused' }, { nowMs: anchorMs + 45_000 }), 30);
  assert.equal(hearMeOutSynchronizedPosition({ ...playback, status: 'idle' }, { nowMs: anchorMs + 45_000 }), 30);
});

test('synchronized position survives skewed clocks, bad anchors, and track end', () => {
  const playback = { status: 'playing', position: 30, updatedAt: anchor };
  // Device clock 60s behind the server: offset restores the true position.
  assert.equal(hearMeOutSynchronizedPosition(playback, { nowMs: anchorMs - 15_000, serverOffsetMs: 60_000 }), 75);
  // Clock behind the anchor never rewinds the room.
  assert.equal(hearMeOutSynchronizedPosition(playback, { nowMs: anchorMs - 15_000 }), 30);
  // Unparseable anchor degrades to the stored position, never NaN.
  assert.equal(hearMeOutSynchronizedPosition({ ...playback, updatedAt: 'nope' }, { nowMs: anchorMs }), 30);
  // Position never reports past the end of the media.
  assert.equal(hearMeOutSynchronizedPosition(playback, { nowMs: anchorMs + 600_000, durationSeconds: 180 }), 180);
});

test('server clock offset uses the round-trip midpoint and rejects bad samples', () => {
  // Sent at 1000, received at 1200, server stamped 6100: offset is +5000.
  assert.equal(hearMeOutServerClockOffsetMs(6100, 1000, 1200), 5000);
  assert.equal(hearMeOutServerClockOffsetMs(new Date(6100).toISOString(), 1000, 1200), 5000);
  assert.equal(hearMeOutServerClockOffsetMs(6100, 1200, 1000), undefined);
  assert.equal(hearMeOutServerClockOffsetMs('nope', 1000, 1200), undefined);
  assert.equal(hearMeOutServerClockOffsetMs(10_000_000, 1000, 1200), undefined);
});

test('pause freezes the effective position and resume does not jump', () => {
  const playing = { status: 'playing', position: 30, updatedAt: anchor };
  const paused = hearMeOutPlaybackTransition(playing, 'pause', { nowMs: anchorMs + 20_000 });
  assert.deepEqual(paused, { status: 'paused', position: 50, updatedAt: new Date(anchorMs + 20_000).toISOString() });
  // Ten minutes paused, then resume: still at 50, anchor rebased to now.
  const resumed = hearMeOutPlaybackTransition(paused, 'play', { nowMs: anchorMs + 620_000 });
  assert.equal(resumed.status, 'playing');
  assert.equal(resumed.position, 50);
  assert.equal(hearMeOutSynchronizedPosition(resumed, { nowMs: anchorMs + 630_000 }), 60);
});

test('seek moves the room, preserves play state, and clamps to the media', () => {
  const paused = { status: 'paused', position: 50, updatedAt: anchor };
  assert.deepEqual(
    hearMeOutPlaybackTransition(paused, 'seek', { nowMs: anchorMs, position: 90 }),
    { status: 'paused', position: 90, updatedAt: anchor },
  );
  const playing = { status: 'playing', position: 50, updatedAt: anchor };
  const seeked = hearMeOutPlaybackTransition(playing, 'seek', { nowMs: anchorMs, position: 999, durationSeconds: 180 });
  assert.equal(seeked.status, 'playing');
  assert.equal(seeked.position, 180);
  assert.equal(hearMeOutPlaybackTransition(playing, 'seek', { nowMs: anchorMs, position: -5 }).position, 0);
});

test('late join and reconnect correct tightly, steady state tolerates jitter', () => {
  const base = { currentTime: 70, targetPosition: 71, status: 'playing', readyState: 4 };
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, mode: 'late-join' }).seekTo, 71);
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, mode: 'reconnect' }).seekTo, 71);
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, mode: 'steady' }).seekTo, undefined);
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, targetPosition: 72, mode: 'steady' }).seekTo, 72);
  // Behind and ahead both correct on join; small drift is left alone.
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, currentTime: 71.2, mode: 'late-join' }).seekTo, undefined);
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, currentTime: 72, mode: 'reconnect' }).seekTo, 71);
});

test('sync decision never seeks blind, mid-seek, or into the final instant', () => {
  const base = { currentTime: 10, targetPosition: 100, status: 'playing', readyState: 4, mode: 'late-join' };
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, readyState: 0 }).seekTo, undefined);
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, seeking: true }).seekTo, undefined);
  // Target at/past the end seeks to just before it, so `ended` cannot
  // advance the queue out from under the room.
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, targetPosition: 180, durationSeconds: 180 }).seekTo, 179.75);
  assert.equal(hearMeOutPlaybackSyncDecision({ ...base, currentTime: 179.75, targetPosition: 180, durationSeconds: 180 }).seekTo, undefined);
  // Paused rooms tell the element to stay paused even while correcting.
  const paused = hearMeOutPlaybackSyncDecision({ ...base, status: 'paused' });
  assert.equal(paused.seekTo, 100);
  assert.equal(paused.shouldPlay, false);
});

test('reconnect delay backs off quickly then caps', () => {
  assert.equal(hearMeOutReconnectDelayMs(0), 500);
  assert.equal(hearMeOutReconnectDelayMs(1), 1000);
  assert.equal(hearMeOutReconnectDelayMs(3), 4000);
  assert.equal(hearMeOutReconnectDelayMs(20), 15_000);
  assert.equal(hearMeOutReconnectDelayMs(-1), 500);
});

test('browser decoding plan picks hls.js, native HLS, native file, or unsupported', () => {
  const can = types => mime => (types.includes(mime) ? 'maybe' : '');
  // Configured-provider HLS: MSE/hls.js first, Safari native HLS second.
  assert.equal(hearMeOutDecodingPlan({ pathname: '/live/index.m3u8', hlsJsSupported: true, canPlayType: can([]) }), 'hls-js');
  assert.equal(hearMeOutDecodingPlan({ pathname: '/live/index.m3u8', hlsJsSupported: false, canPlayType: can(['application/vnd.apple.mpegurl']) }), 'native-hls');
  assert.equal(hearMeOutDecodingPlan({ pathname: '/live/index.m3u8', hlsJsSupported: false, canPlayType: can([]) }), 'unsupported');
  assert.equal(hearMeOutDecodingPlan({ pathname: '/stream', isHls: true, hlsJsSupported: true, canPlayType: can([]) }), 'hls-js');
  // Direct files: known container the browser cannot decode is refused up
  // front; decodable and extensionless provider URLs are attempted.
  assert.equal(hearMeOutDecodingPlan({ pathname: '/movie.mkv', hlsJsSupported: true, canPlayType: can(['video/mp4']) }), 'unsupported');
  assert.equal(hearMeOutDecodingPlan({ pathname: '/movie.mp4', hlsJsSupported: true, canPlayType: can(['video/mp4']) }), 'native-file');
  assert.equal(hearMeOutDecodingPlan({ pathname: '/provider/stream/12345', hlsJsSupported: true, canPlayType: can([]) }), 'native-file');
});
