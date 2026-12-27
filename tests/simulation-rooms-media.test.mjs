import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ui = readFileSync(new URL('../apps/spacemountain/src/simulation-rooms-ui.ts', import.meta.url), 'utf8');
const shell = readFileSync(new URL('../apps/spacemountain/src/shell-ui-base.ts', import.meta.url), 'utf8');

test('room TTS reads new stream responses through the browser speech road', () => {
  assert.match(ui, /data-media-speak/);
  assert.match(ui, /speechSynthesis/);
  assert.match(ui, /new SpeechSynthesisUtterance/);
  // Only responses arriving after the toggle are read (donor tts-listener pattern).
  assert.match(ui, /spokenEventIds = new Set\(this\.events\.map/);
  // Unsupported browsers get an honest note, never a dead button.
  assert.match(ui, /Text-to-speech is not available in this browser\./);
});

test('room STT follows the donor capture pattern with honest fallbacks', () => {
  assert.match(ui, /data-media-dictate/);
  assert.match(ui, /speechWindow\.SpeechRecognition \?\? speechWindow\.webkitSpeechRecognition/);
  assert.match(ui, /recognition\.continuous = false/);
  assert.match(ui, /recognition\.interimResults = true/);
  assert.match(ui, /recognition\.lang = "en-US"/);
  assert.match(ui, /Speech-to-text is not available in this browser\. Type your message instead\./);
  assert.match(ui, /Microphone permission is blocked\./);
  assert.match(ui, /No speech detected\./);
});

test('room watch and music share play in the room and post the share to history', () => {
  assert.match(ui, /data-media-watch/);
  assert.match(ui, /data-media-music/);
  assert.match(ui, /<video controls playsinline src=/);
  assert.match(ui, /<audio controls src=/);
  assert.match(ui, /Watch together: /);
  assert.match(ui, /Music share: /);
  // Shares go through the existing room input bridge, not a second pipeline.
  assert.match(ui, /void this\.send\(this\.mediaKind === "watch"/);
  // Only validated https addresses can be shared (the file's own safeUrl road).
  assert.match(ui, /const url = safeUrl\(form\.querySelector/);
});

test('room UI carries no stub markers and member text has breathing room', () => {
  assert.doesNotMatch(ui, /TODO|FIXME|not implemented|coming soon/i);
  assert.match(ui, /\.simulation-room-card small\{line-height:1\.5\}/);
  assert.match(ui, /\.simulation-message header small\{line-height:1\.4\}/);
});

test('personal overlay selector is not capped below the workspace panel width', () => {
  assert.doesNotMatch(shell, /\.spmt-overlay-selector select\{max-width:180px/);
  assert.match(shell, /\.spmt-overlay-selector\{display:flex;align-items:center;gap:6px;font-size:11px;white-space:normal/);
});
