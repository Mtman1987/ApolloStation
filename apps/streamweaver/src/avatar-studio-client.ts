/**
 * Avatar Studio's in-page surface. The studio itself is the existing
 * standalone page served at /avatar-studio (and /apps/streamweaver/avatar-studio
 * when mounted); this client fills the Avatar Studio section's live slot with
 * that same page embedded, plus the open-in-a-new-tab road the Bot & Persona
 * page and the grouped subnav have always offered. No studio code moves here.
 */
export function streamWeaverAvatarStudioBrowserJs(): string {
  return String.raw`
;(() => {
  const timer = setInterval(() => {
    const slot = document.querySelector('[data-spmt-live-slot="avatar-studio"]');
    if (!slot || slot.dataset.swAvatarStudio === '1') return;
    slot.dataset.swAvatarStudio = '1';
    clearInterval(timer);
    const studioUrl = location.pathname.startsWith('/apps/streamweaver') ? '/apps/streamweaver/avatar-studio' : '/avatar-studio';
    slot.innerHTML = '<div class="sw-shell"><article class="sw-card"><h3>Avatar Studio</h3><p>Preview GLB models in the 3D room, tune model fit and skin, generate a 3D face from a photo, and rig and activate the avatar your bot wears on stream.</p><p><a class="button" href="' + studioUrl + '" target="_blank" rel="noopener">Open Avatar Studio in a new tab</a></p><iframe title="Avatar Studio" src="' + studioUrl + '" style="display:block;width:100%;height:min(78vh,820px);border:1px solid var(--spmt-border,rgba(255,255,255,.16));border-radius:14px;background:transparent"></iframe></article></div>';
  }, 1500);
})();
`;
}
