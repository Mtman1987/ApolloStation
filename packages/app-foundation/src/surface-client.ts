import { assertAppSurfaceManifestV1, type AppSurfaceManifestV1 } from "@spmt/contracts/surface";

export function appSurfaceBrowserJs(manifest: AppSurfaceManifestV1) {
  const value = JSON.stringify(assertAppSurfaceManifestV1(manifest)).replace(/</g, "\\u003c");
  return String.raw`;(()=>{const manifest=${value},body=document.body,html=document.documentElement;let hostOrigin='*';const style=document.createElement('style');style.dataset.spmtSurfaceClient='1';style.textContent='html,body{overscroll-behavior:none}html[data-spmt-surface-mode="shell"],html[data-spmt-surface-mode="shell"] body,.owned[data-surface="shell"]{background:transparent!important;background-color:transparent!important;background-image:none!important;color-scheme:normal!important}.owned[data-surface="shell"]>.spmt-product-backdrop{display:none!important}.owned[data-surface="shell"] main{height:var(--spmt-shell-available-height,100dvh)!important;min-height:0!important;grid-template-columns:minmax(0,1fr)!important;grid-template-rows:minmax(0,1fr)!important;padding:clamp(8px,1.4vw,18px)!important;overflow:hidden!important}.owned[data-surface="shell"] .tabs{display:none!important}.owned[data-surface="shell"] .hero .mark{display:none!important}.owned[data-surface="shell"] .hero>footer{display:none!important}.owned[data-surface="shell"] .app-page>header{display:none!important}.owned .home{height:100%!important;min-height:0!important;overflow:hidden!important}.owned .hero{max-height:100%!important;overflow:hidden!important}.owned .app-page{height:100%!important;min-height:0!important;overflow:auto!important;overscroll-behavior:contain!important;scrollbar-gutter:stable}.owned *{scrollbar-width:thin;scrollbar-color:transparent transparent}.owned *:hover{scrollbar-color:color-mix(in srgb,var(--spmt-accent) 62%,transparent) transparent}.owned *::-webkit-scrollbar{width:4px;height:4px}.owned *::-webkit-scrollbar-track{background:transparent}.owned *::-webkit-scrollbar-thumb{border-radius:99px;background:transparent}.owned *:hover::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--spmt-accent) 62%,transparent)}.owned[data-surface="shell"] .hero h1{font-size:clamp(40px,8vw,92px)!important}.owned[data-surface="shell"] .hero{gap:clamp(10px,2vh,18px)!important}.owned[data-surface="shell"] .actions{margin:0!important}@media(max-width:560px){.owned[data-surface="shell"] main{padding:8px!important}.owned[data-surface="shell"] .hero{gap:10px!important}.owned[data-surface="shell"] .hero h1{font-size:clamp(38px,15vw,66px)!important}}';document.head.append(style);const pageSelector='.home[data-page],.app-page[data-page],[data-hmo-view-panel]';function setMode(mode){html.dataset.spmtSurfaceMode=mode;if(mode==='shell'){html.style.setProperty('background','transparent','important');html.style.setProperty('background-color','transparent','important');html.style.setProperty('color-scheme','normal','important');body.style.setProperty('background','transparent','important');body.style.setProperty('background-color','transparent','important');body.style.setProperty('color-scheme','normal','important')}}function send(message){if(window.parent!==window)window.parent.postMessage(message,hostOrigin)}const sectionPage={};for(const entry of manifest.pages)if(Array.isArray(entry.sections))for(const sectionId of entry.sections)sectionPage[sectionId]=entry.id;function show(pageId){const target=sectionPage[pageId]||pageId,views=[...document.querySelectorAll(pageSelector)],page=views.find(node=>(node.getAttribute('data-page')||node.getAttribute('data-hmo-view-panel'))===target);if(!page)return false;for(const node of views)node.hidden=node!==page;page.scrollTop=0;for(const button of document.querySelectorAll('[data-nav]'))button.setAttribute('aria-current',button.getAttribute('data-nav')===target?'page':'false');body.dataset.spmtPage=target;if(body.dataset.hmoView!==undefined)body.dataset.hmoView=target;send({protocol:'spmt.surface',version:1,type:'page.changed',appId:manifest.appId,pageId:target});if(target!==pageId){const section=page.querySelector('[data-section="'+CSS.escape(pageId)+'"]');if(section)requestAnimationFrame(()=>section.scrollIntoView({block:'start'}))}return true}function publish(){send({protocol:'spmt.surface',version:1,type:'surface.manifest',manifest})}function addShortcuts(){const actions=document.querySelector('.actions');if(!actions||!Array.isArray(manifest.shortcuts))return;for(const shortcut of manifest.shortcuts){if(actions.querySelector('[data-spmt-surface-shortcut="'+CSS.escape(shortcut.id)+'"]'))continue;const button=document.createElement('button');button.type='button';button.className='button';button.dataset.spmtSurfaceShortcut=shortcut.id;button.textContent=shortcut.label;button.addEventListener('click',()=>show(shortcut.sectionId||shortcut.pageId));actions.append(button)}}window.addEventListener('message',event=>{const message=event.data;if(message?.protocol==='spmt.embed'&&message?.version===1&&message?.type==='host.hello'&&message.launch?.appId===manifest.appId){hostOrigin=event.origin||hostOrigin;setMode(message.launch.surfaceMode||'standalone');publish();return}if(!message||message.protocol!=='spmt.surface'||message.version!==1||message.appId!==manifest.appId)return;if(hostOrigin!=='*'&&event.origin!==hostOrigin)return;if(message.type==='page.open')show(message.pageId)});for(const button of document.querySelectorAll('[data-nav]'))button.addEventListener('click',()=>{const pageId=button.getAttribute('data-nav');if(pageId)send({protocol:'spmt.surface',version:1,type:'page.changed',appId:manifest.appId,pageId})});addShortcuts();publish()})();` + pageSearchBrowserJs(value);
}

/**
 * Page search: Cmd/Ctrl-K over page labels, groups and descriptions, for
 * manifests that declare navigation groups. This is the search half of the
 * former grouped subnav, kept when MT's ruling (2026-12-27, UI audit
 * slice 12) removed the subnav pill itself: any app-level bottom navigation
 * bar counts as a second footer beside the shell's universal workspace bar,
 * and section navigation belongs to the shell's sidebar/dock alone, which
 * renders the same manifest groups and pages. The search overlay is not
 * navigation chrome — it renders only while invoked — so it stays, on
 * the same keyboard road and with the same mount condition as before, so
 * ungrouped apps are untouched. Since slice 16 the index also carries the
 * member sections of condensed pages (labelled from the rendered section
 * blocks), so a section stays findable by its own name and its result
 * opens the condensed page scrolled to that section.
 */
function pageSearchBrowserJs(value: string) {
  return String.raw`;(()=>{const manifest=${value};const pages=manifest.pages.filter(page=>page.group);if(new Set(pages.map(page=>page.group)).size<2)return;const style=document.createElement('style');style.dataset.spmtPageSearch='1';style.textContent='.spmt-page-search{position:fixed;inset:0;z-index:70;display:grid;place-items:start center;padding:12vh 14px 14px;background:rgba(3,4,8,.66)}.spmt-page-search[hidden]{display:none}.spmt-page-search-box{width:min(560px,96vw);display:grid;gap:8px;padding:14px;border:1px solid var(--spmt-border,rgba(255,255,255,.16));border-radius:20px;background:rgba(8,9,14,.97);box-shadow:0 24px 70px rgba(0,0,0,.6)}.spmt-page-search input{min-height:46px;padding:10px 13px;border:1px solid var(--spmt-border,rgba(255,255,255,.2));border-radius:13px;background:rgba(255,255,255,.05);color:#fff;font-size:15px}.spmt-page-search-results{display:grid;gap:4px;max-height:46vh;overflow:auto}.spmt-page-search-results button{min-height:44px;display:flex;justify-content:space-between;gap:12px;align-items:center;padding:9px 12px;border:1px solid transparent;border-radius:12px;background:transparent;color:#e7e9f2;font-size:14px;font-weight:750;text-align:left;cursor:pointer}.spmt-page-search-results button:hover,.spmt-page-search-results button:focus-visible{border-color:color-mix(in srgb,var(--spmt-accent,#ff7a18) 45%,transparent);background:color-mix(in srgb,var(--spmt-accent,#ff7a18) 14%,transparent)}.spmt-page-search-results small{color:#9aa0b4;font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase}';document.head.append(style);function openPage(pageId){const target=document.querySelector('[data-nav="'+CSS.escape(pageId)+'"]');if(target){target.click()}}function openSection(pageId,sectionId){openPage(pageId);const el=document.querySelector('[data-section="'+CSS.escape(sectionId)+'"]');if(el)requestAnimationFrame(()=>el.scrollIntoView({block:'start'}))}const entries=[];for(const page of pages){entries.push({label:page.label,note:page.group||'',search:(page.label+' '+(page.group||'')+' '+(page.description||'')).toLowerCase(),pageId:page.id});if(Array.isArray(page.sections))for(const sectionId of page.sections){const el=document.querySelector('[data-section="'+CSS.escape(sectionId)+'"]'),sectionLabel=(el&&el.getAttribute('data-section-label'))||sectionId;entries.push({label:sectionLabel,note:page.label,search:(sectionLabel+' '+page.label+' '+(page.group||'')).toLowerCase(),pageId:page.id,sectionId})}}const overlay=document.createElement('div');overlay.className='spmt-page-search';overlay.hidden=true;overlay.innerHTML='<div class="spmt-page-search-box" role="dialog" aria-modal="true" aria-label="Search pages"><input type="search" placeholder="Search pages…" aria-label="Search pages"><div class="spmt-page-search-results"></div></div>';document.body.append(overlay);const input=overlay.querySelector('input'),results=overlay.querySelector('.spmt-page-search-results');function renderResults(){const query=input.value.trim().toLowerCase();const matches=entries.filter(entry=>!query||entry.search.includes(query));results.replaceChildren();for(const entry of matches){const button=document.createElement('button');button.type='button';const label=document.createElement('span');label.textContent=entry.label;const group=document.createElement('small');group.textContent=entry.note;button.append(label,group);button.addEventListener('click',()=>{closeSearch();if(entry.sectionId)openSection(entry.pageId,entry.sectionId);else openPage(entry.pageId)});results.append(button)}}function openSearch(){overlay.hidden=false;input.value='';renderResults();input.focus()}function closeSearch(){overlay.hidden=true}input.addEventListener('input',renderResults);input.addEventListener('keydown',event=>{if(event.key==='Enter'){const first=results.querySelector('button');if(first)first.click()}if(event.key==='Escape')closeSearch()});overlay.addEventListener('click',event=>{if(event.target===overlay)closeSearch()});window.addEventListener('keydown',event=>{if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){event.preventDefault();overlay.hidden?openSearch():closeSearch()}})})();`;
}

export function productSurfaceManifest(input: {
  appId: string;
  sceneUrl: string;
  scenePosition?: string;
  sections: ReadonlyArray<{ id: string; label:string; body?: string; glyph?: string; navigationGroup?: string }>;
  shortcuts?: ReadonlyArray<{ id: string; label: string; pageId: string; sectionId?: string }>;
  /** Group the synthesized home page belongs to when sections are grouped.
   * Defaults to "Home"; an app whose consolidation map files its home page
   * under a named home (StreamWeaver: Dashboard) passes that home here. */
  homeGroup?: string;
  /** Condensed pages (UI audit slice 16): several descriptor sections
   * presented as ONE scrolling page. A declared page replaces its member
   * sections' individual manifest pages with a single page carrying the
   * member ids in `sections`; guests resolve a member id to the page and
   * scroll to the section, so old per-section addresses keep landing.
   * The page's label/glyph/group default to its first member section's. */
  pages?: ReadonlyArray<{ id: string; label: string; glyph?: string; group?: string; sectionIds: readonly string[] }>;
}): AppSurfaceManifestV1 {
  const sectionById = new Map(input.sections.map((section) => [section.id, section]));
  const declBySection = new Map<string, NonNullable<typeof input.pages>[number]>();
  const declIds = new Set<string>();
  for (const decl of input.pages ?? []) {
    if (declIds.has(decl.id) || decl.id === "home") throw new Error(`Product surface page id is invalid or duplicated: ${decl.id}`);
    declIds.add(decl.id);
    if (!decl.sectionIds.length) throw new Error(`Product surface page ${decl.id} declares no sections`);
    if (sectionById.has(decl.id) && !decl.sectionIds.includes(decl.id)) throw new Error(`Product surface page ${decl.id} collides with a section outside the page`);
    for (const sectionId of decl.sectionIds) {
      if (sectionId === "home" || !sectionById.has(sectionId)) throw new Error(`Product surface page ${decl.id} references unknown section ${sectionId}`);
      if (declBySection.has(sectionId)) throw new Error(`Product surface section ${sectionId} belongs to two pages`);
      declBySection.set(sectionId, decl);
    }
  }
  const grouped = input.sections.some((section) => section.navigationGroup)
    || [...declBySection.values()].some((decl) => decl.group ?? sectionById.get(decl.sectionIds[0]!)?.navigationGroup);
  // A descriptor that already declares its own home section keeps exactly
  // that one home page: the manifest never synthesizes a second Home on top
  // of it (the synthesized copy is what showed two Home entries for one app,
  // and a duplicate page id would fail manifest validation outright).
  const ownHome = input.sections.some((section) => section.id === "home");
  const emittedPages = new Set<string>();
  const pages: AppSurfaceManifestV1["pages"] = [
    ...(ownHome ? [] : [{ id: "home", label: "Home", description: "Application home", glyph: "⌂", home: true, ...(grouped ? { group: input.homeGroup ?? "Home" } : {}) }]),
    ...input.sections.flatMap((section) => {
      const decl = declBySection.get(section.id);
      if (!decl) return [{
        id: section.id,
        label: section.label,
        ...(section.body ? { description: section.body } : {}),
        ...(section.glyph ? { glyph: section.glyph } : {}),
        ...(section.navigationGroup ? { group: section.navigationGroup } : {}),
        ...(section.id === "home" ? { home: true as const, ...(grouped && !section.navigationGroup ? { group: input.homeGroup ?? "Home" } : {}) } : {}),
      }];
      if (emittedPages.has(decl.id)) return [];
      emittedPages.add(decl.id);
      const lead = sectionById.get(decl.sectionIds[0]!)!;
      const glyph = decl.glyph ?? lead.glyph;
      const group = decl.group ?? lead.navigationGroup;
      return [{
        id: decl.id,
        label: decl.label,
        ...(lead.body ? { description: lead.body } : {}),
        ...(glyph ? { glyph } : {}),
        ...(group ? { group } : {}),
        sections: [...decl.sectionIds],
      }];
    }),
  ];
  // A shortcut whose label is its target page's own label restated with the
  // app's name in front of it — Discord Stream Hub's "Discord Settings"
  // pointing at its Settings page — renders as a second entry for a page
  // that already has one, so it is dropped here at the shared road instead
  // of in any one app's descriptor. A shortcut carrying the page's exact
  // label is the descriptor's own deliberate home action (MountainView and
  // Companion declare one per section) and is kept, as are shortcuts that
  // name an action ("Open Calendar", "Post Application Embed").
  const appNameWords = new Set(input.appId.split(/[-_\s]+/).map((word) => word.toLowerCase()).filter(Boolean));
  const pageLabels = new Map(pages.map((page) => [page.id, page.label.trim().toLowerCase()]));
  const shortcuts = (input.shortcuts ?? []).filter((shortcut) => {
    const target = pageLabels.get(shortcut.pageId);
    if (!target) return true;
    const words = shortcut.label.trim().split(/\s+/);
    let prefixed = 0;
    while (words.length > 1 && appNameWords.has(words[0]!.toLowerCase())) { words.shift(); prefixed++; }
    return !(prefixed > 0 && words.join(" ").toLowerCase() === target);
  });
  return assertAppSurfaceManifestV1({
    schemaVersion: 1,
    appId: input.appId,
    scene: { imageUrl: input.sceneUrl, ...(input.scenePosition ? { imagePosition: input.scenePosition } : {}) },
    pages,
    ...(shortcuts.length ? { shortcuts: shortcuts.map((shortcut) => ({ ...shortcut })) } : {}),
  });
}
