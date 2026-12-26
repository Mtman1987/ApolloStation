// Donor prepared-media wire shape, hosted on Apollo Node 2 loopback.
//
// The retired hmo-dj-worker Fly app served these exact routes; Apollo's
// prepared-media adapter (apps/hearmeout/src/prepared-media.ts) still
// speaks them:
//   GET  /watch/youtube/browser/:videoId          -> {audio,video,hls}
//   POST /watch/youtube/browser/:videoId/prepare  -> {hls,preparing}
//   POST /watch/youtube/browser/:videoId/:track   -> {ok,bytes} (raw upload)
//   GET  /watch/youtube/hls/:videoId/:file        -> HLS manifest/segments
// This module reuses the donor browser-media cache verbatim and the donor
// ffmpeg packaging args (stream copy for cached video+audio, AAC ladder
// for cached audio). Cold acquisition (Playwright capture / yt-dlp) is NOT
// in this lean service: with no cached browser media it answers the donor
// 409 "Browser media must be uploaded before playback" instead of
// inventing a capture path. Auth is the caller's existing worker
// credential check; this handler never sees room control.
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const HLS_FILE_RE = /^[A-Za-z0-9_-]+\.(?:m3u8|ts)$/;
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

export function createPreparedMediaHandler({
  cacheDir,
  hlsDir,
  legacySrc,
  ffmpegBinary = process.env.HEARMEOUT_FFMPEG_BINARY || "ffmpeg",
  segmentSeconds = 6,
  prepareWaitMs = 45_000,
} = {}) {
  if (!cacheDir || !hlsDir || !legacySrc) throw new Error("prepared-media handler needs cacheDir, hlsDir, legacySrc");
  const require = createRequire(import.meta.url);
  const { createBrowserMediaCache } = require(join(legacySrc, "browser-media-cache.js"));
  const legacyAudio = (id) => {
    for (const ext of [".m4a", ".mp3"]) {
      const file = join(cacheDir, `${id}${ext}`);
      if (existsSync(file) && statSync(file).size) return file;
    }
    return null;
  };
  const cache = createBrowserMediaCache(cacheDir, legacyAudio);
  const jobs = new Map();
  const failures = new Map();

  const paths = (videoId) => {
    const dir = join(hlsDir, `yt-${videoId}`);
    return { dir, indexPath: join(dir, "index.m3u8") };
  };
  function usableIndex(dir, indexPath) {
    if (!existsSync(indexPath) || !statSync(indexPath).size) return false;
    const manifest = readFileSync(indexPath, "utf8");
    if (!manifest.startsWith("#EXTM3U")) return false;
    if (Number(manifest.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/)?.[1] || 0) > 0) return false;
    const refs = manifest.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    return refs.length > 0 && refs.every((ref) => {
      const file = join(dir, ref.replace(/[^a-zA-Z0-9_.-]/g, ""));
      return existsSync(file) && statSync(file).size > 0;
    });
  }
  function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(ffmpegBinary, args, { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr?.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-4000); });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(stderr || `ffmpeg exited with ${code}`)));
    });
  }
  const hlsArgs = (dir, indexPath) => [
    "-f", "hls", "-hls_time", String(segmentSeconds),
    "-hls_list_size", "0", "-hls_playlist_type", "event",
    "-hls_flags", "independent_segments+temp_file",
    "-hls_segment_filename", join(dir, "seg_%05d.ts"), indexPath,
  ];
  function ensureHls(videoId) {
    const { dir, indexPath } = paths(videoId);
    if (usableIndex(dir, indexPath)) return Promise.resolve(true);
    if (jobs.has(videoId)) return jobs.get(videoId);
    const audio = cache.file(videoId, "audio");
    const video = cache.file(videoId, "video");
    if (!audio) return Promise.resolve(false);
    failures.delete(videoId);
    mkdirSync(dir, { recursive: true });
    const args = video
      ? ["-hide_banner", "-loglevel", "warning", "-threads", "2", "-y",
         "-i", video, "-i", audio, "-map", "0:v:0", "-map", "1:a:0",
         "-c:v", "copy", "-c:a", "copy", "-shortest", ...hlsArgs(dir, indexPath)]
      : ["-hide_banner", "-loglevel", "warning", "-threads", "2", "-y",
         "-i", audio, "-vn", "-map", "0:a:0", "-c:a", "aac", "-b:a", "160k",
         "-ac", "2", ...hlsArgs(dir, indexPath)];
    const job = runFfmpeg(args)
      .then(() => usableIndex(dir, indexPath))
      .catch((error) => {
        failures.set(videoId, { at: Date.now(), message: String(error?.message || error).slice(0, 300) });
        try { rmSync(dir, { recursive: true, force: true }); } catch {}
        return false;
      })
      .finally(() => jobs.delete(videoId));
    jobs.set(videoId, job);
    return job;
  }
  async function waitReady(videoId) {
    const { dir, indexPath } = paths(videoId);
    const started = Date.now();
    for (;;) {
      if (usableIndex(dir, indexPath)) return true;
      if (failures.has(videoId) || Date.now() - started >= prepareWaitMs) return false;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  const sendJson = (response, status, payload) => {
    const body = JSON.stringify(payload);
    response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    response.end(body);
    return true;
  };

  // Returns true when the route was handled. Caller enforces auth first.
  return async function handlePreparedMedia(request, response, url) {
    const browser = /^\/watch\/youtube\/browser\/([^/]+)(?:\/(audio|video|prepare))?$/.exec(url.pathname);
    const hls = /^\/watch\/youtube\/hls\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!browser && !hls) return false;
    const videoId = (browser ?? hls)[1];
    if (!VIDEO_ID_RE.test(videoId)) return sendJson(response, 400, { error: "Invalid YouTube video id" });

    if (browser && request.method === "GET" && !browser[2]) {
      const { dir, indexPath } = paths(videoId);
      return sendJson(response, 200, { ...cache.status(videoId), hls: usableIndex(dir, indexPath) });
    }
    if (browser && request.method === "POST" && browser[2] === "prepare") {
      if (!cache.file(videoId, "audio") && !usableIndex(...Object.values(paths(videoId)))) {
        return sendJson(response, 409, { error: "Browser media must be uploaded before playback" });
      }
      void ensureHls(videoId);
      const ready = await waitReady(videoId);
      const failure = failures.get(videoId);
      if (!ready && failure) return sendJson(response, 502, { error: failure.message });
      return sendJson(response, ready ? 200 : 202, { hls: ready, preparing: !ready });
    }
    if (browser && request.method === "POST" && (browser[2] === "audio" || browser[2] === "video")) {
      const chunks = [];
      let total = 0;
      for await (const chunk of request) {
        total += chunk.length;
        if (total > MAX_UPLOAD_BYTES) return sendJson(response, 413, { error: "Could not store browser media" });
        chunks.push(chunk);
      }
      try {
        const bytes = cache.write(videoId, browser[2], Buffer.concat(chunks));
        failures.delete(videoId);
        return sendJson(response, 200, { ok: true, bytes });
      } catch {
        return sendJson(response, 400, { error: "Could not store browser media" });
      }
    }
    if (hls && request.method === "GET") {
      const file = hls[2];
      if (!HLS_FILE_RE.test(file)) return sendJson(response, 400, { error: "Invalid HLS file" });
      const { dir, indexPath } = paths(videoId);
      if (file === "index.m3u8") {
        if (!cache.file(videoId, "audio") && !usableIndex(dir, indexPath) && !jobs.has(videoId)) {
          return sendJson(response, 409, { error: "Browser media must be uploaded before playback" });
        }
        void ensureHls(videoId);
        const ready = await waitReady(videoId);
        const failure = failures.get(videoId);
        if (!ready && failure) return sendJson(response, 502, { error: failure.message });
        if (!ready) return sendJson(response, 202, { error: "YouTube HLS stream is still preparing. Try again in a few seconds." });
      }
      const filePath = join(dir, file);
      if (!existsSync(filePath)) return sendJson(response, 404, { error: "HLS file not found" });
      const stats = statSync(filePath);
      const type = file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t";
      const range = /^bytes=(\d+)-(\d*)$/i.exec(String(request.headers.range ?? ""));
      if (range && file.endsWith(".ts")) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), stats.size - 1) : stats.size - 1;
        if (start >= stats.size || end < start) {
          response.writeHead(416, { "content-range": `bytes */${stats.size}` });
          response.end();
          return true;
        }
        response.writeHead(206, {
          "content-type": type, "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${stats.size}`,
          "content-length": String(end - start + 1), "cache-control": "public, max-age=3600",
        });
        createReadStream(filePath, { start, end }).pipe(response);
        return true;
      }
      response.writeHead(200, {
        "content-type": type, "content-length": String(stats.size),
        "cache-control": file.endsWith(".m3u8") ? "no-store" : "public, max-age=3600",
      });
      createReadStream(filePath).pipe(response);
      return true;
    }
    return sendJson(response, 405, { error: "method not allowed" });
  };
}
