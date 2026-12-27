import { assertAppSurfaceManifestV1, type AppSurfaceManifestV1 } from "@spmt/contracts/surface";

export function appSurfaceBrowserJs(manifest: AppSurfaceManifestV1) {
  const value = JSON.stringify(assertAppSurfaceManifestV1(manifest)).replace(/</g, "\\u003c");
  return String.raw`;(()=>{const manifest=${value},body=document.body,html=document.documentElement;let hostOrigin='*';const style=document.createElement('style');style.dataset.spmtSurfaceClient='1';style.textContent='html,body{overscroll-behavior:none}.owned[data-surface="shell"]>.spmt-product-backdrop{display:block!important}.owned[data-surface="shell"] main{height:var(--spmt-shell-available-height,100dvh)!important;min-height:0!important;grid-template-columns:minmax(0,1fr)!important;grid-template-rows:minmax(0,1fr)!important;padding:clamp(8px,1.4vw,18px)!important;overflow:hidden!important}.owned[data-surface="shell"] .tabs{display:none!important}.owned[data-surface="shell"] .hero .mark{display:none!important}.owned[data-surface="shell"] .hero>footer{display:none!important}.owned[data-surface="shell"] .app-page>header{display:none!important}.owned .home{height:100%!important;min-height:0!important;overflow:hidden!important}.owned .hero{max-height:100%!important;overflow:hidden!important}.owned .app-page{height:100%!important;min-height:0!important;overflow:auto!important;overscroll-behavior:contain!important;scrollbar-gutter:stable}.owned *{scrollbar-width:thin;scrollbar-color:transparent transparent}.owned *:hover{scrollbar-color:color-mix(in srgb,var(--spmt-accent) 62%,transparent) transparent}.owned *::-webkit-scrollbar{width:4px;height:4px}.owned *::-webkit-scrollbar-track{background:transparent}.owned *::-webkit-scrollbar-thumb{border-radius:99px;background:transparent}.owned *:hover::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--spmt-accent) 62%,transparent)}.owned[data-surface="shell"] .hero h1{font-size:clamp(40px,8vw,92px)!important}.owned[data-surface="shell"] .hero{gap:clamp(10px,2vh,18px)!important}.owned[data-surface="shell"] .actions{margin:0!important}@media(max-width:560px){.owned[data-surface="shell"] main{padding:8px!important}.owned[data-surface="shell"] .hero{gap:10px!important}.owned[data-surface="shell"] .hero h1{font-size:clamp(38px,15vw,66px)!important}}';document.head.append(style);const pageSelector='.home[data-page],.app-page[data-page],[data-hmo-view-panel]';function setMode(mode){html.dataset.spmtSurfaceMode=mode}function send(message){if(window.parent!==window)window.parent.postMessage(message,hostOrigin)}function show(pageId){const views=[...document.querySelectorAll(pageSelector)],page=views.find(node=>(node.getAttribute('data-page')||node.getAttribute('data-hmo-view-panel'))===pageId);if(!page)return false;for(const node of views)node.hidden=node!==page;page.scrollTop=0;for(const button of document.querySelectorAll('[data-nav]'))button.setAttribute('aria-current',button.getAttribute('data-nav')===pageId?'page':'false');body.dataset.spmtPage=pageId;if(body.dataset.hmoView!==undefined)body.dataset.hmoView=pageId;send({protocol:'spmt.surface',version:1,type:'page.changed',appId:manifest.appId,pageId});return true}function publish(){send({protocol:'spmt.surface',version:1,type:'surface.manifest',manifest})}function addShortcuts(){const actions=document.querySelector('.actions');if(!actions||!Array.isArray(manifest.shortcuts))return;for(const shortcut of manifest.shortcuts){if(actions.querySelector('[data-spmt-surface-shortcut="'+CSS.escape(shortcut.id)+'"]'))continue;const button=document.createElement('button');button.type='button';button.className='button';button.dataset.spmtSurfaceShortcut=shortcut.id;button.textContent=shortcut.label;button.addEventListener('click',()=>show(shortcut.pageId));actions.append(button)}}window.addEventListener('message',event=>{const message=event.data;if(message?.protocol==='spmt.embed'&&message?.version===1&&message?.type==='host.hello'&&message.launch?.appId===manifest.appId){hostOrigin=event.origin||hostOrigin;setMode(message.launch.surfaceMode||'standalone');publish();return}if(!message||message.protocol!=='spmt.surface'||message.version!==1||message.appId!==manifest.appId)return;if(hostOrigin!=='*'&&event.origin!==hostOrigin)return;if(message.type==='page.open')show(message.pageId)});for(const button of document.querySelectorAll('[data-nav]'))button.addEventListener('click',()=>{const pageId=button.getAttribute('data-nav');if(pageId)send({protocol:'spmt.surface',version:1,type:'page.changed',appId:manifest.appId,pageId})});addShortcuts();publish()})();` + groupedNavBrowserJs(value);
}

/**
 * Grouped in-page navigation: a labelled subnav pill for the current group
 * (visible in shell mode too, where the app tabs are hidden) plus Cmd/Ctrl-K
 * search over page labels, groups and descriptions. Only mounts when the
 * manifest declares navigation groups, so ungrouped apps are untouched.
 * The pill floats in every mode: it must never be restyled into a bar pinned
 * to the bottom of the frame — the only footer in any app is the shell's
 * universal workspace bar (MT ruling, 2026-12-27; UI audit slice 8).
 */
function groupedNavBrowserJs(value: string) {
  return String.raw`;(()=>{const manifest=${value};const pages=manifest.pages.filter(page=>page.group);if(new Set(pages.map(page=>page.group)).size<2)return;const style=document.createElement('style');style.dataset.spmtGroupedNav='1';style.textContent='.spmt-subnav{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(76px + env(safe-area-inset-bottom));z-index:60;display:flex;align-items:center;gap:6px;max-width:min(96vw,860px);overflow-x:auto;padding:7px;border:1px solid var(--spmt-border,rgba(255,255,255,.16));border-radius:18px;background:rgba(8,9,14,.92);backdrop-filter:blur(18px);box-shadow:0 18px 50px rgba(0,0,0,.5);scrollbar-width:thin}.owned[data-surface="shell"] .spmt-subnav{bottom:calc(12px + env(safe-area-inset-bottom))}.spmt-subnav-group{flex:0 0 auto;padding:0 6px;font-size:11px;font-weight:900;letter-spacing:.1em;text-transform:uppercase;color:var(--spmt-accent-secondary,#ffc857)}.spmt-subnav button,.spmt-subnav a{flex:0 0 auto;min-height:44px;display:inline-flex;align-items:center;gap:7px;padding:8px 13px;border:1px solid transparent;border-radius:13px;background:transparent;color:#c9ccd8;font-size:13px;font-weight:800;text-decoration:none;cursor:pointer;white-space:nowrap}.spmt-subnav button:hover,.spmt-subnav a:hover{color:#fff}.spmt-subnav button[aria-current="page"]{color:#fff;border-color:color-mix(in srgb,var(--spmt-accent,#ff7a18) 45%,transparent);background:color-mix(in srgb,var(--spmt-accent,#ff7a18) 18%,transparent)}.spmt-subnav-search{position:fixed;inset:0;z-index:70;display:grid;place-items:start center;padding:12vh 14px 14px;background:rgba(3,4,8,.66)}.spmt-subnav-search[hidden]{display:none}.spmt-subnav-search-box{width:min(560px,96vw);display:grid;gap:8px;padding:14px;border:1px solid var(--spmt-border,rgba(255,255,255,.16));border-radius:20px;background:rgba(8,9,14,.97);box-shadow:0 24px 70px rgba(0,0,0,.6)}.spmt-subnav-search input{min-height:46px;padding:10px 13px;border:1px solid var(--spmt-border,rgba(255,255,255,.2));border-radius:13px;background:rgba(255,255,255,.05);color:#fff;font-size:15px}.spmt-subnav-results{display:grid;gap:4px;max-height:46vh;overflow:auto}.spmt-subnav-results button{min-height:44px;display:flex;justify-content:space-between;gap:12px;align-items:center;padding:9px 12px;border:1px solid transparent;border-radius:12px;background:transparent;color:#e7e9f2;font-size:14px;font-weight:750;text-align:left;cursor:pointer}.spmt-subnav-results button:hover,.spmt-subnav-results button:focus-visible{border-color:color-mix(in srgb,var(--spmt-accent,#ff7a18) 45%,transparent);background:color-mix(in srgb,var(--spmt-accent,#ff7a18) 14%,transparent)}.spmt-subnav-results small{color:#9aa0b4;font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase}';document.head.append(style);let current='home';const bar=document.createElement('nav');bar.className='spmt-subnav';bar.setAttribute('aria-label','Section navigation');document.body.append(bar);function openPage(pageId){const target=document.querySelector('[data-nav="'+CSS.escape(pageId)+'"]');if(target){target.click()}current=pageId;render()}function render(){const page=manifest.pages.find(item=>item.id===current)||manifest.pages[0];const group=page.group||'Home';bar.replaceChildren();const heading=document.createElement('span');heading.className='spmt-subnav-group';heading.textContent=group;bar.append(heading);for(const item of manifest.pages.filter(candidate=>(candidate.group||'Home')===group)){const button=document.createElement('button');button.type='button';button.textContent=item.label;button.setAttribute('aria-label',item.label);if(item.id===current)button.setAttribute('aria-current','page');button.addEventListener('click',()=>openPage(item.id));bar.append(button)}const search=document.createElement('button');search.type='button';search.textContent='⌕ Search';search.setAttribute('aria-label','Search pages (Control or Command K)');search.addEventListener('click',openSearch);bar.append(search)}const overlay=document.createElement('div');overlay.className='spmt-subnav-search';overlay.hidden=true;overlay.innerHTML='<div class="spmt-subnav-search-box" role="dialog" aria-modal="true" aria-label="Search pages"><input type="search" placeholder="Search pages…" aria-label="Search pages"><div class="spmt-subnav-results"></div></div>';document.body.append(overlay);const input=overlay.querySelector('input'),results=overlay.querySelector('.spmt-subnav-results');function renderResults(){const query=input.value.trim().toLowerCase();const matches=manifest.pages.filter(page=>!query||(page.label+' '+(page.group||'')+' '+(page.description||'')).toLowerCase().includes(query));results.replaceChildren();for(const page of matches){const button=document.createElement('button');button.type='button';const label=document.createElement('span');label.textContent=page.label;const group=document.createElement('small');group.textContent=page.group||'';button.append(label,group);button.addEventListener('click',()=>{closeSearch();openPage(page.id)});results.append(button)}}function openSearch(){overlay.hidden=false;input.value='';renderResults();input.focus()}function closeSearch(){overlay.hidden=true}input.addEventListener('input',renderResults);input.addEventListener('keydown',event=>{if(event.key==='Enter'){const first=results.querySelector('button');if(first)first.click()}if(event.key==='Escape')closeSearch()});overlay.addEventListener('click',event=>{if(event.target===overlay)closeSearch()});window.addEventListener('keydown',event=>{if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){event.preventDefault();overlay.hidden?openSearch():closeSearch()}});for(const button of document.querySelectorAll('[data-nav]'))button.addEventListener('click',()=>{const pageId=button.getAttribute('data-nav');if(pageId&&pageId!==current){current=pageId;render()}});new MutationObserver(()=>{const pageId=document.body.dataset.spmtPage;if(pageId&&pageId!==current){current=pageId;render()}}).observe(document.body,{attributes:true,attributeFilter:['data-spmt-page']});render()})();`;
}

export function productSurfaceManifest(input: {
  appId: string;
  sceneUrl: string;
  scenePosition?: string;
  sections: ReadonlyArray<{ id: string; label:string; body?: string; glyph?: string; navigationGroup?: string }>;
  shortcuts?: ReadonlyArray<{ id: string; label: string; pageId: string }>;
  /** Group the synthesized home page belongs to when sections are grouped.
   * Defaults to "Home"; an app whose consolidation map files its home page
   * under a named home (StreamWeaver: Dashboard) passes that home here. */
  homeGroup?: string;
}): AppSurfaceManifestV1 {
  const grouped = input.sections.some((section) => section.navigationGroup);
  // A descriptor that already declares its own home section keeps exactly
  // that one home page: the manifest never synthesizes a second Home on top
  // of it (the synthesized copy is what showed two Home entries for one app,
  // and a duplicate page id would fail manifest validation outright).
  const ownHome = input.sections.some((section) => section.id === "home");
  const pages: AppSurfaceManifestV1["pages"] = [
    ...(ownHome ? [] : [{ id: "home", label: "Home", description: "Application home", glyph: "⌂", home: true, ...(grouped ? { group: input.homeGroup ?? "Home" } : {}) }]),
    ...input.sections.map((section) => ({
      id: section.id,
      label: section.label,
      ...(section.body ? { description: section.body } : {}),
      ...(section.glyph ? { glyph: section.glyph } : {}),
      ...(section.navigationGroup ? { group: section.navigationGroup } : {}),
      ...(section.id === "home" ? { home: true, ...(grouped && !section.navigationGroup ? { group: input.homeGroup ?? "Home" } : {}) } : {}),
    })),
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
