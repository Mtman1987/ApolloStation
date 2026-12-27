import Hls from 'hls.js';

/** One local playback source per element; room state still owns the queue. */
export class HearMeOutPlaybackSource {
  private hls: Hls | undefined;
  private nativeChanged: (() => void) | undefined;
  private source = '';
  private broadcast = false;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private networkRecoveryAttempts = 0;
  private mediaRecoveryAttempts = 0;
  failed = false;
  constructor(private readonly media: HTMLMediaElement, private readonly report: (error: Error) => void, private readonly audio?: HTMLSelectElement) {
    if (audio) { audio.hidden = true; audio.setAttribute('aria-label', 'Audio language'); audio.addEventListener('change', () => this.selectAudio(Number(audio.value))); }
  }
  load(value: string, isHls = false, broadcast = false) {
    this.clear(); this.source = value; this.broadcast = broadcast; this.failed = false;
    if (!value) return;
    const url = new URL(value, location.href);
    const source = /^\/v1\/media\/public\/[A-Za-z0-9_-]{43}$/.test(url.pathname) ? url.pathname : url.href;
    const playlist = isHls || /\.m3u8$/i.test(url.pathname);
    const plan = hearMeOutDecodingPlan({ pathname: url.pathname, isHls: playlist, hlsJsSupported: Hls.isSupported(), canPlayType: mime => this.media.canPlayType(mime) });
    if (plan === 'unsupported') {
      this.failed = true;
      this.report(Error(playlist
        ? 'This browser cannot play HLS streams. Open this room in a browser with media streaming support.'
        : 'This browser cannot decode this media format. Retry or choose another source; the queue is preserved.'));
      return;
    }
    if (plan === 'hls-js') {
      const hls = this.hls = new Hls({
        enableWorker: true, backBufferLength: 60, maxBufferLength: 90, maxMaxBufferLength: 120,
        manifestLoadPolicy: { default: { maxTimeToFirstByteMs: 15000, maxLoadTimeMs: 20000,
          timeoutRetry: { maxNumRetry: 2, retryDelayMs: 1000, maxRetryDelayMs: 4000 },
          errorRetry: { maxNumRetry: 8, retryDelayMs: 1000, maxRetryDelayMs: 4000 } } },
        // Shared playout crosses one or more proxies before reaching viewers.
        // Stay well behind the encoder so ordinary network jitter cannot drain
        // the buffer and freeze the room every few seconds.
        ...(broadcast ? { startPosition: -1, lowLatencyMode: false, initialLiveManifestSize: 8, liveSyncDurationCount: 10, liveMaxLatencyDurationCount: 30, maxLiveSyncPlaybackRate: 1 } : {}),
      });
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => this.tracks(hls.audioTracks.map((track, index) => ({ index, name: track.name || track.lang || `Audio ${index + 1}` })), hls.audioTrack));
      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => { if (this.audio) this.audio.value = String(data.id); });
      hls.on(Hls.Events.MANIFEST_PARSED, () => { this.resetRecoveryAttempts(); });
      hls.on(Hls.Events.FRAG_LOADED, () => { this.resetRecoveryAttempts(); });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal || this.hls !== hls) return;
        const attempts = data.type === Hls.ErrorTypes.NETWORK_ERROR ? this.networkRecoveryAttempts++ : data.type === Hls.ErrorTypes.MEDIA_ERROR ? this.mediaRecoveryAttempts++ : 0;
        const action = hearMeOutHlsRecoveryAction(data.type, attempts);
        if (action === 'retry-network') {
          clearTimeout(this.recoveryTimer);
          this.recoveryTimer = setTimeout(() => { if (this.hls === hls) hls.startLoad(-1); }, Math.min(8_000, 500 * 2 ** Math.min(this.networkRecoveryAttempts, 4)));
          return;
        }
        if (action === 'recover-media') { hls.recoverMediaError(); return; }
        this.failed = true;
        this.report(Error('This window lost the stream after automatic recovery. The broadcast and queue are still running; use Reset player to try again.'));
      });
      hls.loadSource(source); hls.attachMedia(this.media);
    } else {
      this.media.src = source;
      const tracks = (this.media as HTMLMediaElement & { audioTracks?: NativeTracks }).audioTracks;
      if (tracks) { this.nativeChanged = () => this.tracks(Array.from({ length: tracks.length }, (_, index) => ({ index, name: tracks[index]!.label || tracks[index]!.language || `Audio ${index + 1}` })), Array.from({ length: tracks.length }, (_, i) => i).find(i => tracks[i]!.enabled) ?? 0); tracks.addEventListener('addtrack', this.nativeChanged); tracks.addEventListener('change', this.nativeChanged); this.nativeChanged(); }
      this.media.load();
    }
  }
  retry() { this.load(this.source, Boolean(this.hls), this.broadcast); }
  joinLive() { if (!this.broadcast) return; const position=this.hls?.liveSyncPosition ?? (this.media.seekable.length ? Math.max(this.media.seekable.start(0),this.media.seekable.end(this.media.seekable.length-1)-20) : undefined); if (position !== undefined && Number.isFinite(position)) this.media.currentTime=position; }
  syncLive(maximumDriftSeconds = 30) {
    if (!this.broadcast || this.media.readyState < 2 || this.media.seeking || this.media.paused) return false;
    const live = this.hls?.liveSyncPosition ?? (this.media.seekable.length ? Math.max(this.media.seekable.start(0), this.media.seekable.end(this.media.seekable.length - 1) - 20) : undefined);
    const target = hearMeOutLiveSyncTarget(this.media.currentTime, live, maximumDriftSeconds);
    if (target === undefined) return false;
    // A late playlist is not a reason to throw away playable media. Correct a
    // large forward drift only after the destination has actually buffered.
    let buffered = false;
    for (let index = 0; index < this.media.buffered.length; index++) {
      if (target >= this.media.buffered.start(index) && target + 2 <= this.media.buffered.end(index)) buffered = true;
    }
    if (!buffered) return false;
    this.media.currentTime = target; return true;
  }
  clear() {
    clearTimeout(this.recoveryTimer); this.recoveryTimer = undefined; this.resetRecoveryAttempts();
    this.hls?.destroy(); this.hls = undefined;
    const tracks = (this.media as HTMLMediaElement & { audioTracks?: NativeTracks }).audioTracks;
    if (tracks && this.nativeChanged) { tracks.removeEventListener('addtrack', this.nativeChanged); tracks.removeEventListener('change', this.nativeChanged); }
    this.nativeChanged = undefined; this.media.pause(); this.media.removeAttribute('src'); this.media.load();
    if (this.audio) { this.audio.replaceChildren(); this.audio.hidden = true; }
  }
  private tracks(tracks: Array<{ index: number; name: string }>, selected: number) {
    if (!this.audio) return;
    this.audio.replaceChildren(...tracks.map(track => { const option = document.createElement('option'); option.value = String(track.index); option.textContent = track.name; return option; }));
    this.audio.value = String(selected); this.audio.hidden = tracks.length < 2;
  }
  private selectAudio(index: number) {
    if (!Number.isInteger(index) || index < 0) return;
    if (this.hls) { if (index < this.hls.audioTracks.length) this.hls.audioTrack = index; return; }
    const tracks = (this.media as HTMLMediaElement & { audioTracks?: NativeTracks }).audioTracks;
    if (tracks && index < tracks.length) for (let i = 0; i < tracks.length; i++) tracks[i]!.enabled = i === index;
  }
  private resetRecoveryAttempts() { this.networkRecoveryAttempts = 0; this.mediaRecoveryAttempts = 0; }
}
export type HearMeOutDecodingPlan = 'hls-js' | 'native-hls' | 'native-file' | 'unsupported';

const hearMeOutContainerTypes: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', ts: 'video/mp2t',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav',
  flac: 'audio/flac', aac: 'audio/aac',
};

/**
 * How this browser can decode a configured-provider source. HLS prefers
 * hls.js (MSE) and falls back to native HLS (Safari); a direct file whose
 * container the browser flatly cannot decode is reported up front instead
 * of failing silently in the element. Extensionless provider URLs are
 * still attempted natively, as before, since only the element can judge
 * what the provider actually serves.
 */
export function hearMeOutDecodingPlan(input: {
  pathname: string;
  isHls?: boolean;
  hlsJsSupported: boolean;
  canPlayType: (mime: string) => string;
}): HearMeOutDecodingPlan {
  if (input.isHls || /\.m3u8$/i.test(input.pathname)) {
    if (input.hlsJsSupported) return 'hls-js';
    return input.canPlayType('application/vnd.apple.mpegurl') || input.canPlayType('application/x-mpegURL')
      ? 'native-hls' : 'unsupported';
  }
  const extension = /\.([A-Za-z0-9]{2,5})$/.exec(input.pathname)?.[1]?.toLowerCase();
  const mime = extension ? hearMeOutContainerTypes[extension] : undefined;
  if (mime && !input.canPlayType(mime)) return 'unsupported';
  return 'native-file';
}
export function hearMeOutHlsRecoveryAction(type: string, attempts: number): 'retry-network' | 'recover-media' | 'stop' {
  if (type === Hls.ErrorTypes.NETWORK_ERROR && attempts < 6) return 'retry-network';
  if (type === Hls.ErrorTypes.MEDIA_ERROR && attempts < 3) return 'recover-media';
  return 'stop';
}
export function hearMeOutLiveSyncTarget(current: number, live: number | undefined, maximumDriftSeconds = 12): number | undefined {
  if (!Number.isFinite(current) || live === undefined || !Number.isFinite(live) || !Number.isFinite(maximumDriftSeconds) || maximumDriftSeconds <= 0) return undefined;
  return live - current > maximumDriftSeconds ? live : undefined;
}
interface NativeTracks extends EventTarget { length: number; [index: number]: { enabled: boolean; label: string; language: string }; }
if (typeof window !== 'undefined') Object.assign(window, { HearMeOutPlaybackSource });