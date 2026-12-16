# Lounge → OverlayBay single-URL composition (gap #22, Wave 2B prep)

Status: **prepared, not switched.** The live Restream browser source still
points at the DSH Lounge overlay directly:

```
https://apollo-node-1.hostless.app/apps/discord-stream-hub/overlay/lounge?tenant=spacemountainlive
```

Nothing about the live stream changes until MT does the signed-in steps
below. Grant issuance is owner-authenticated by design
(`overlay:outputs:write`, tenant owner only), so it cannot be done
headlessly — and should not be: the issued URL is shown once.

## What Wave 2B prepared

- `createLoungeOverlayScene(origin, tenantId)` in
  `apps/spacemountain/src/overlay-scenes.ts`: a 1920×1080 scene whose
  base source is the fullscreen Lounge widget
  (`appId: discord-stream-hub`, `widgetId: lounge`,
  `rendererUrl: <origin>/apps/discord-stream-hub/overlay/lounge?tenant=spacemountainlive`)
  under the neon broadcast frame. Extra community sources layer on top
  in the editor as usual.
- OverlayBay editor buttons: **Lounge scene** (header) /
  **Create Lounge scene** (first-run panel). One click creates the
  scene; **Save** persists it to the workspace.
- The output gateway already proxies widget sources same-origin
  (`/t/<tenant>/public/source/<id>` and `/o/<grant>/source/<id>`), so
  inside the composed scene the Lounge page's state polling, YouTube
  music embed, and Twitch Spotlight embed (`parent=<Node 1 hostname>`)
  keep working unchanged.

## MT's exact clicks (when composition is wanted)

1. Sign in to Apollo as owner → open **Overlay Bay**.
2. Click **Lounge scene** (or **Create Lounge scene**), layer any extra
   sources, click **Save**. Make sure the **Public** output tab is the
   one being edited — Public is the OBS/browser-source program.
3. Click **Copy Public URL** — that is the canonical single URL:
   `https://apollo-node-1.hostless.app/t/<tenantId>/public`
   (no grant token needed; the public tenant output renders the saved
   Public scene). Optionally, under **Overlay URLs → Temporary
   app/widget grants**, issue a revocable opaque grant instead
   (`POST /v1/overlay/scenes/register` then `POST /v1/overlay/outputs`
   with `{appId:"overlay-bay", widgetId:"scene:<sceneId>"}` — the UI's
   issue flow does both; the `browserSourceUrl` is shown once).
4. Eyeball the composed URL in a browser first: Lounge card, Stella
   avatar, status strip, marquee all present; music/Spotlight embeds
   load.
5. Only then, in Restream Studio: Widgets → Browser Source "Lounge" →
   replace the URL with the copied Public (or grant) URL → save. The
   stream blips once while the source reloads; do it when a brief
   reload is acceptable. Rollback is pasting the direct Lounge overlay
   URL above back in.

## Why not switch automatically

The direct overlay URL is proven live 24/7. The composed URL adds the
scene layer (extra sources, frame) but is one more hop; switching is a
product call plus a visible reload, so it stays MT's click. Until then
the Lounge scene preset is ready in the editor and the grant path above
is the whole remaining staircase.

## Update 2026-12-16 evening — pipeline aligned to OverlayBay frontend

MT correction: the 24/7 Channel OverlayBay scene is the canonical
frontend; the Lounge overlay must not duplicate it. Now:

- The Lounge page serves each region as an OverlayBay widget panel:
  `…/overlay/lounge?tenant=spacemountainlive&panel=main|now|music|chat|creator0|creator1|tag|athena`.
- **24/7 channel** and **Lounge scene** presets both create the populated
  scene: starfield + neon frame + panel widgets fitted to the broadcast
  slots + Athena avatar overlapping the main stage. No blank panels.
- Direct overlay URL (current Restream source) keeps serving the same
  panels composed fullscreen, so the stream never breaks; switching
  Restream to the Public scene URL (steps above) makes the editable
  OverlayBay scene literally what's live — future users edit the same
  scene composition.
- On-screen avatar is Athena (stand-in clips, chroma-keyed green→alpha);
  Stella GIFs don't exist yet.
