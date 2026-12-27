// Personal overlay SHELVED by MT ruling 2026-12-27: this host renders NOTHING and runs no
// machinery (no session fetch, no outputs fetch, no refresh loop) until MT himself explains
// the overlay's purpose and turns it on. Do not revive or redesign it before then.
const frame = document.querySelector<HTMLIFrameElement>("[data-overlay-frame]");
if (frame) { frame.hidden = true; frame.removeAttribute("src"); }
export {};
