import { HearMeOutPlaybackSource } from './playback-source.js';
import { hearMeOutPlaybackSyncDecision, hearMeOutServerClockOffsetMs, hearMeOutSynchronizedPosition, type HearMeOutSyncMode } from './playback-sync.js';
import type { HearMeOutMediaSessionV1 } from './room-media-core.js';

type RoomMediaSession = HearMeOutMediaSessionV1 & {broadcast?:{playbackUrl:string;configured:boolean}};
type Lane = 'music' | 'movie';
type RoomView = { serverNow?: string; singleBroadcast?: boolean; room: { roomId: string }; member?: boolean; locked?: boolean; move?: { targetRoomId: string }; viewer: { userId: string; canManage: boolean }; music: RoomMediaSession; movie: RoomMediaSession };

export function hearMeOutPlaybackPosition(session: HearMeOutMediaSessionV1, now = Date.now(), serverOffsetMs = 0) {
  return hearMeOutSynchronizedPosition(session.playback, { nowMs: now, serverOffsetMs, durationSeconds: session.current?.item.durationSeconds });
}

/** One player per room lane. Moving a drawer never creates a second playback source. */
export class HearMeOutRoomMediaBrowser {
  private room: RoomView | undefined;
  private players = new Map<Lane, RoomPlayer>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private refreshing = false;
  private serverOffsetMs = 0;
  private generation = 0;
  private output = localStorage.getItem('hmo-output-device') || '';
  private volume = Number(localStorage.getItem('hmo-master-volume') || 100) / 100;
  private parking = document.createElement('div');

  constructor() { this.parking.hidden = true; this.parking.dataset.hmoMediaParking = '1'; document.body.append(this.parking); }
  bindRoom(room: RoomView) {
    if (room.singleBroadcast || !room.member || room.locked) { this.close(); return; }
    if (this.room?.room.roomId !== room.room.roomId) this.close();
    if (this.room) for (const lane of ['music', 'movie'] as const) {
      if (this.room[lane].revision > room[lane].revision) room = { ...room, [lane]: this.room[lane] };
    }
    this.room = room;
    for (const lane of ['movie', 'music'] as const) {
      let player = this.players.get(lane);
      if (!player) { player = new RoomPlayer(lane, (action, args) => this.control(lane, action, args)); this.players.set(lane, player); this.parking.append(player.root); }
      player.apply(room[lane], room.viewer, this.serverOffsetMs); player.volume(this.volume); void player.output(this.output);
    }
    if (!this.timer) this.timer = setInterval(() => void this.refresh(), 1500);
  }
  mount(host: HTMLElement, room: RoomView, lane: Lane) { this.bindRoom(room); const player = this.players.get(lane); if (player) host.append(player.root); }
  joinLive() { for (const player of this.players.values()) player.joinLive(); }
  /** Back from a background tab or a dropped connection: rejoin the room
   * timeline tightly instead of drifting at the steady-state tolerance. */
  resync() { for (const player of this.players.values()) player.markReconnect(); this.joinLive(); void this.refresh(); }
  park() { for (const player of this.players.values()) this.parking.append(player.root); }
  setVolume(value: number) { this.volume = Math.max(0, Math.min(1, value)); for (const player of this.players.values()) player.volume(this.volume); }
  async setOutput(value: string) { this.output = value; await Promise.all([...this.players.values()].map(player => player.output(value))); }
  async refresh() {
    if (!this.room || this.refreshing) return;
    this.refreshing = true; const generation = this.generation, roomId = this.room.room.roomId;
    try {
      const sentMs = Date.now();
      const response = await fetch('/api/hearmeout/rooms/' + encodeURIComponent(roomId), { credentials: 'same-origin', cache: 'no-store' });
      if (generation !== this.generation) return;
      if ([401, 403, 404].includes(response.status)) { this.close(); return; }
      if (!response.ok) throw Error('Playback update failed. Reconnecting…');
      const next = await response.json() as RoomView;
      // Clock-offset wiring: the room view stamps serverNow; a skewed device
      // clock would otherwise join minutes away from the room timeline.
      const offset = next.serverNow ? hearMeOutServerClockOffsetMs(next.serverNow, sentMs, Date.now()) : undefined;
      if (offset !== undefined) this.serverOffsetMs = offset;
      if (generation !== this.generation) return;
      if (!next.member || next.locked) { this.close(); if (next.move) window.dispatchEvent(new CustomEvent('hmo:room-moved', { detail: { roomId: next.move.targetRoomId } })); return; }
      this.bindRoom(next);
    } catch (error) { if (generation === this.generation) for (const player of this.players.values()) { player.markReconnect(); player.error(error); } }
    finally { if (generation === this.generation) this.refreshing = false; }
  }
  private async control(lane: Lane, action: string, args: Record<string, unknown> = {}) {
    const room = this.room; if (!room) return;
    const generation = this.generation;
    const response = await fetch('/api/hearmeout/rooms/' + encodeURIComponent(room.room.roomId) + '/media/' + lane + '/control', {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ action, ...args }),
    });
    const value = await response.json(); if (!response.ok) throw Error(value.message || value.error || 'Playback control failed');
    if (generation !== this.generation) return;
    room[lane] = {...value,...(room[lane].broadcast?{broadcast:room[lane].broadcast}:{})}; this.players.get(lane)?.apply(room[lane], room.viewer, this.serverOffsetMs); await this.refresh();
  }
  close() { this.generation++; this.refreshing = false; if (this.timer) clearInterval(this.timer); this.timer = undefined; for (const player of this.players.values()) player.close(); this.players.clear(); this.room = undefined; }
}

class RoomPlayer {
  readonly root = document.createElement('section');
  private media: HTMLMediaElement;
  private playbackSource: HearMeOutPlaybackSource;
  private audioLanguage = document.createElement('select');
  private title = document.createElement('strong');
  private status = document.createElement('p');
  private controls = document.createElement('div');
  private seek = document.createElement('input');
  private localVolume = document.createElement('input');
  private queue = document.createElement('div');
  private session?: RoomMediaSession;
  private viewer?: RoomView['viewer'];
  private requestId = '';
  private endedId = '';
  private master = 1;
  private level: number;
  private lastAudible = 85;
  private silence: HTMLButtonElement;
  private readonly volumeKey: string;
  private source = '';
  private resumeBlocked = false;
  private syncMode: HearMeOutSyncMode = 'late-join';
  private serverOffsetMs = 0;
  private outputDevice: string | undefined;

  constructor(lane: Lane, private send: (action: string, args?: Record<string, unknown>) => Promise<void>) {
    this.volumeKey = 'hmo-media-volume:' + lane;
    const saved = Number(localStorage.getItem(this.volumeKey) ?? 85); this.level = Number.isFinite(saved) ? Math.max(0, Math.min(100, saved)) : 85;
    if (this.level > 0) this.lastAudible = this.level;
    this.root.className = 'hmo-native-player'; this.root.dataset.hmoPlayer = lane;
    this.media = document.createElement(lane === 'music' ? 'audio' : 'video');
    this.playbackSource = new HearMeOutPlaybackSource(this.media, error => this.error(error), this.audioLanguage);
    this.media.preload = 'metadata'; this.media.setAttribute('playsinline', '');
    this.media.style.cssText = 'display:block;width:100%;max-height:48vh;background:#000';
    this.status.setAttribute('role', 'status'); this.controls.className = 'hmo-toolbar';
    const button = (label: string, action: () => void | Promise<void>) => { const node = document.createElement('button'); node.type = 'button'; node.className = 'hmo-button'; node.textContent = label; node.addEventListener('click', () => void Promise.resolve().then(action).catch(error => this.error(error))); return node; };
    this.controls.append(button('Play', () => this.send('play')), button('Pause', () => this.send('pause')),
      button('Next', () => this.advance()), button('Clear', () => this.send('clear', { expectedRequestId: this.requestId })));
    this.seek.type = 'range'; this.seek.min = '0'; this.seek.step = '.1'; this.seek.setAttribute('aria-label', lane + ' position');
    this.seek.addEventListener('change', () => void this.send('seek', { position: Number(this.seek.value) }).catch(error => this.error(error)));
    this.localVolume.type = 'range'; this.localVolume.min = '0'; this.localVolume.max = '100'; this.localVolume.setAttribute('aria-label', lane + ' volume on this device');
    this.localVolume.addEventListener('input', () => this.setLocalVolume(Number(this.localVolume.value)));
    this.silence = button('Mute locally', () => this.setLocalVolume(this.level > 0 ? 0 : this.lastAudible));
    const localControls = document.createElement('div'); localControls.className = 'hmo-toolbar'; localControls.append(this.localVolume, this.silence, this.audioLanguage);
    this.controls.append(this.seek);
    this.root.append(this.title, this.media, this.status, button('Enable sound / retry', async () => { this.resumeBlocked = false; if (!this.level) this.setLocalVolume(this.lastAudible); if (this.media.error || this.playbackSource.failed) { this.playbackSource.retry(); return; } await this.sync(); }), localControls, this.controls, this.queue);
    this.volume(this.master);
    this.media.addEventListener('loadedmetadata', () => void this.sync().catch(error => this.error(error)));
    this.media.addEventListener('canplay', () => void this.sync().catch(error => this.error(error)));
    this.media.addEventListener('error', () => this.error(Error('This media could not play. Retry or choose another source; the queue is preserved.')));
    this.media.addEventListener('ended', () => { if (!this.session?.broadcast && this.session?.playback.status === 'playing' && this.canAdvance() && this.endedId !== this.requestId) { this.endedId = this.requestId; void this.advance().catch(error => { this.endedId = ''; this.error(error); }); } });
    this.media.addEventListener('timeupdate', () => { if (document.activeElement !== this.seek) this.seek.value = String(this.session?.broadcast ? hearMeOutPlaybackPosition(this.session, Date.now(), this.serverOffsetMs) : this.media.currentTime); });
  }
  apply(session: RoomMediaSession, viewer: RoomView['viewer'], serverOffsetMs = 0) {
    this.session = session; this.viewer = viewer; this.serverOffsetMs = serverOffsetMs;
    this.controls.hidden = !viewer.canManage;
    this.title.textContent = session.current?.item.title || 'Nothing playing';
    const id = session.current?.requestId || '', url = session.current ? session.broadcast?.playbackUrl || session.current.item.playbackUrl : '';
    if (session.broadcast) this.requestId = id;
    if (id !== this.requestId || url !== this.source) {
      this.media.pause(); this.requestId = id; this.source = url; this.endedId = ''; this.resumeBlocked = false; this.syncMode = 'late-join';
      this.playbackSource.load(url, Boolean(session.broadcast) || session.current?.item.metadata?.mediaType === 'hls', Boolean(session.broadcast));
    }
    this.queue.replaceChildren(...session.queue.map((request, index) => {
      const row = document.createElement('div'); row.className = 'hmo-queue-row';
      const text = document.createElement('span'); text.textContent = request.item.title; row.append(text);
      if (viewer.canManage) { const jump = document.createElement('button'); jump.type = 'button'; jump.className = 'hmo-button'; jump.textContent = 'Play this'; jump.onclick = () => void this.send('jump', { targetIndex: index }).catch(error => this.error(error)); row.append(jump); }
      return row;
    }));
    void this.sync().catch(error => this.error(error));
  }
  private canAdvance() { return this.viewer?.canManage || this.session?.current?.requestedBy.userId === this.viewer?.userId; }
  private advance() { return this.send('next', { expectedRequestId: this.requestId }); }
  private async sync() {
    const session = this.session; if (!session?.current) { this.media.pause(); this.status.textContent = 'Queue is empty'; return; }
    this.volume(this.master);
    if (session.broadcast && !session.broadcast.configured) { this.status.textContent = 'The room broadcast worker is not connected yet.'; return; }
    if (this.media.readyState < 1) return;
    const duration = session.broadcast ? session.current.item.durationSeconds : Number.isFinite(this.media.duration) ? this.media.duration : session.current.item.durationSeconds;
    const target = hearMeOutPlaybackPosition(session, Date.now(), this.serverOffsetMs);
    this.seek.max = String(duration ?? Math.max(target, 1)); this.seek.disabled = !duration;
    if (!session.broadcast) {
      const decision = hearMeOutPlaybackSyncDecision({
        currentTime: this.media.currentTime, targetPosition: target, status: session.playback.status,
        readyState: this.media.readyState, seeking: this.media.seeking, mode: this.syncMode, durationSeconds: duration,
      });
      if (decision.seekTo !== undefined) {
        try { this.media.currentTime = decision.seekTo; } catch { /* A live seek range may not be available yet. */ }
      }
      // Converged (or corrected): ordinary jitter tolerance from here on.
      if (!this.media.seeking && (decision.seekTo !== undefined || Math.abs(decision.driftSeconds) <= 0.35)) this.syncMode = 'steady';
    }
    if (session.broadcast || session.playback.status === 'playing') {
      if (!this.resumeBlocked && this.media.paused) {
        try { await this.media.play(); } catch (error) { if ((error as Error).name === 'NotAllowedError') { this.resumeBlocked = true; this.status.textContent = 'Tap Enable sound to join playback.'; return; } if ((error as Error).name !== 'AbortError') { this.error(error); return; } }
      }
    } else this.media.pause();
    if (!this.resumeBlocked && !this.media.error && !this.playbackSource.failed) this.status.textContent = session.playback.status + ' · your volume ' + this.level + '%';
  }
  private setLocalVolume(value: number) { this.level = Math.max(0, Math.min(100, value)); if (this.level > 0) this.lastAudible = this.level; localStorage.setItem(this.volumeKey, String(this.level)); this.volume(this.master); this.resumeBlocked=false; void this.sync().catch(error=>this.error(error)); }
  volume(value: number) { this.master = value; this.media.volume = Math.max(0, Math.min(1, this.level / 100 * value)); this.localVolume.value = String(this.level); this.silence.textContent = this.level ? 'Mute locally' : 'Restore sound'; }
  async output(deviceId: string) { if (deviceId === this.outputDevice) return; try { if ('setSinkId' in this.media) await this.media.setSinkId(deviceId); this.outputDevice = deviceId; } catch { this.status.textContent = 'Selected audio output is unavailable. Choose an output in Audio settings.'; } }
  joinLive() { this.playbackSource.joinLive(); }
  markReconnect() { if (this.session?.current && this.syncMode === 'steady') this.syncMode = 'reconnect'; }
  error(error: unknown) { this.status.textContent = error instanceof Error ? error.message : String(error); }
  close() { this.playbackSource.clear(); this.root.remove(); }
}

if (typeof window !== 'undefined') {
  const media = new HearMeOutRoomMediaBrowser(); Object.assign(window, { HearMeOutMedia: media });
  window.addEventListener('pagehide', () => media.close());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) media.resync(); });
  window.addEventListener('online', () => media.resync());
}
