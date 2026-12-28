import { assertAppModuleManifestV1, createAppCatalogRegistrationV1, type AppCatalogRegistrationV1, type AppModuleManifestV1 } from "@spmt/contracts";
export * from "./room-media-core.js";
export * from "./playback-sync.js";
export * from "./activity-contract.js";
export * from "./activity-room.js";
export * from "./activity-web.js";
export * from "./livekit-grants.js";
export { HearMeOutLiveKitSigner, verifyHearMeOutLiveKitToken, type HearMeOutLiveKitGrantV1 } from "./livekit-signer.js";
export * from "./discord-adapter.js";
export * from "./discord-interactions.js";
export * from "./discord-receive-audio.js";
export * from "./voice-bridge.js";
export * from "./voice-bridge-resilience.js";
export * from "./legacy-worker-adapter.js";
export * from "./spmt-rtc.js";
export * from "./spmt-rtc-relay.js";
export * from "./spmt-rtc-socket-adapter.js";
export * from "./spmt-rtc-canary-ticket.js";
export * from "./worker-media-cache.js";
export * from "./worker-music-catalog.js";
export * from "./watch-hls-policy.js";
export * from "./youtube-resolver.js";
export * from "./execution-worker.js";
export * from "./persona-room.js";
export * from "./persona-conversation.js";
export * from "./persona-audio.js";
export * from "./persona-talk-client.js";
export * from "./room-persona-routing.js";
export * from "./bot-action-adapter.js";
export * from "./suite-action-worker.js";
export * from "./suite-action-executor.js";
export * from "./web-server.js";

export const manifest=assertAppModuleManifestV1({schemaVersion:1,manifestVersion:"spmt.app-manifest/v1",id:"hearmeout",name:"HearMeOut",description:"Voice rooms, synchronized watch and music sessions, Discord Activity, and OBS media outputs.",capabilities:["voice-rooms","spmt-rtc","livekit","webrtc-fallback","wss-audio-relay","watch-parties","music-queue","youtube-resolution","multi-audio-hls","persona-room-audio","public-persona-gallery","explicit-persona-talk","persona-health-reconciliation","full-frame-tts-pcm","local-companion-wake-routing","suite-action-worker","bot-room-actions","discord-activity","discord-guilds","discord-channels","discord-messages","discord-embeds","discord-invites","discord-interactions","discord-voice-bridge","obs-now-playing","simulation-rooms"],surfaces:["shell","standalone","overlay","popout"],requiredScopes:["events:write","identity:read","devices:read","jobs:read","jobs:write","jobs:claim"],eventTypes:["hearmeout.room.changed.v1","hearmeout.media-session.changed.v1"],integration:{identity:"connected",events:"native",workspace:"connected",devices:"connected"},workers:[{id:"hmo-dj-worker",role:"media-resolution, cache, persona audio, Discord voice, and SPMT RTC execution; local Companion supplies wake events while cloud workers publish speech only",execution:"elastic",canonicalAuthority:false}]} satisfies AppModuleManifestV1);

export function hearMeOutCatalogRegistration(launchUrl:string):AppCatalogRegistrationV1{
  const canonical = new URL(launchUrl);
  if (canonical.searchParams.get("surface") === "workspace") canonical.searchParams.delete("surface");
  return createAppCatalogRegistrationV1(manifest,{version:"0.1.0-green",launchUrl:canonical.toString(),surfaces:["shell","standalone","overlay","popout"]});
}

export * from "./discord-http.js";

export * from './prepared-media.js';
export * from "./voice-translate-tts.js";
