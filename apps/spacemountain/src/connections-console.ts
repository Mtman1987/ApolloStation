// The connections page — MT's settled design (main chat, 2026-12-29
// 15:49–15:56 CST, "Agreed build it") in its ruled home (MT, 2026-12-29
// 16:03 CST, after a unanimous crew vote): the PERSONAL ACCOUNT SETTINGS,
// beside the account-level Discord/Twitch OAuths. It is fleet machinery —
// a user who runs 3 of the 7 apps and none of them StreamWeaver must not
// have to enter StreamWeaver just to OAuth a bot for another app. Apps
// that use the fleet show a read-only snapshot of this page's state; this
// page is the one editor, so no second copy exists to drift.
//
// The page has two layers. TOP: one small card per app IN USE — a card is
// born when the app first connects and is gone when its last connection is
// removed; not connected means not seen. A card carries the app's name,
// small platform emblems for what it is hooked to, and its color is the
// SCOPE VERDICT ONLY: green when the granted scopes cover the program's
// preset, red naming the missing piece in plain words when short. Color
// never means connected/not. BELOW: the platform boxes are accordions,
// folded shut by default, one standard for every platform. Inside: the
// add box (one line, two dropdowns) at the TOP of its list, then compact
// connection rows — re-authorize is a circular-arrows refresh icon
// button, disconnect is a red X icon button.
//
// State discipline (the PR #1153 lesson, in the shell's own idiom): the
// add box's in-progress state — chosen program, checked scopes, open
// panels — lives in this controller's fields, never only in the DOM. The
// shell re-renders its views from snapshots; the console's HTML is a
// projection of these fields, so a shell re-render re-projects the state
// instead of discarding it, and the fleet refresh repaints only when the
// serialized fleet payload actually changes.

export interface ConnectionsFleetProgram {
  id: string;
  label: string;
  roleId: string;
  presetScopes: string[];
  needsBot: boolean;
  broadcasterPresetScopes?: string[];
}

export interface ConnectionsFleetConnection {
  tenantId: string;
  broadcasterId: string;
  channel: string;
  botId: string;
  login: string;
  role: string;
  desired: boolean;
  state: string;
  scopes: string[];
}

export interface ConnectionsFleetBroadcaster {
  providerUserId: string;
  login: string;
  state: string;
  scopes: string[];
}

export interface ConnectionsFleet {
  configured: boolean;
  programs: ConnectionsFleetProgram[];
  twitchScopes: string[];
  broadcasters: ConnectionsFleetBroadcaster[];
  connections: ConnectionsFleetConnection[];
  authorizationOrigin?: string;
}

export interface ConnectionsProviderLink {
  provider: string;
  providerUserId: string;
  displayName?: string;
  username?: string;
  revokedAt?: string | null;
}

export interface ConnectionsAddState {
  program: string;
  checkedScopes: string[];
  scopesOpen: boolean;
}

export interface ConnectionsConsoleView {
  fleet: ConnectionsFleet | null;
  tenantId: string;
  links: ConnectionsProviderLink[];
  add: ConnectionsAddState;
  openPlatforms: string[];
  status: string;
}

export interface ProgramVerdict {
  inUse: boolean;
  missing: string[];
  covered: boolean;
}

function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] as string));
}

export function missingScopes(granted: string[] | undefined, preset: string[] | undefined): string[] {
  return (preset ?? []).filter((scope) => !(granted ?? []).includes(scope));
}

export function unionScopes(first: string[] | undefined, second: string[] | undefined): string[] {
  return [...new Set([...(first ?? []), ...(second ?? [])])];
}

function twitchLinks(links: ConnectionsProviderLink[]): ConnectionsProviderLink[] {
  return (links ?? []).filter((link) => link.provider === "twitch" && !link.revokedAt);
}

function broadcasterCredential(fleet: ConnectionsFleet, links: ConnectionsProviderLink[]): ConnectionsFleetBroadcaster | undefined {
  const creds = (fleet.broadcasters ?? []).filter((cred) => cred.state !== "revoked");
  const linked = twitchLinks(links);
  return creds.find((cred) => linked.some((link) => link.providerUserId === cred.providerUserId)) ?? creds[0];
}

// The broadcaster a bot authorization binds to, resolved exactly the
// way StreamWeaver's client has always resolved it: the stored
// credential that matches a live Twitch identity link first, then the
// sole link. Anything else resolves to nothing and the box asks for the
// broadcaster first — an unmatched credential is display state (the
// rows show it), never an authorize binding. (StreamWeaver's client
// additionally auto-saves the pick into its runtime settings; that save
// is StreamWeaver's own road and stays there.)
export function resolveConnectionsBroadcasterId(links: ConnectionsProviderLink[], fleet: ConnectionsFleet | null): string {
  const linked = twitchLinks(links);
  if (fleet) {
    const cred = (fleet.broadcasters ?? []).find((entry) => entry.state !== "revoked" && linked.some((link) => link.providerUserId === entry.providerUserId));
    if (cred) return cred.providerUserId;
  }
  if (linked.length === 1) return linked[0]!.providerUserId;
  return "";
}

// One verdict rule for every program (the uniformity doctrine): granted
// scopes covering the program's preset is covered; short is missing,
// naming the missing pieces. The broadcaster credential answers to the
// broadcaster preset of the one program that declares one; bot
// connections answer to their program's preset. A program is IN USE when
// it holds any live record — the broadcaster credential or link, or a
// non-revoked connection row for its role.
export function programVerdict(fleet: ConnectionsFleet, tenantId: string, links: ConnectionsProviderLink[], program: ConnectionsFleetProgram): ProgramVerdict {
  const missing: string[] = [];
  let inUse = false;
  if (program.broadcasterPresetScopes) {
    const cred = broadcasterCredential(fleet, links);
    const linked = twitchLinks(links);
    if (cred) {
      inUse = true;
      missing.push(...missingScopes(cred.scopes, program.broadcasterPresetScopes));
    } else if (linked.length) {
      // Linked, but no usable broadcaster credential is stored: none of
      // the preset is currently granted.
      inUse = true;
      missing.push(...program.broadcasterPresetScopes);
    }
  }
  const rows = (fleet.connections ?? []).filter((conn) => conn.tenantId === tenantId && conn.role === program.roleId && conn.state !== "revoked");
  if (rows.length) {
    inUse = true;
    const preset = program.presetScopes ?? [];
    if (preset.length) {
      const live = rows.filter((conn) => conn.desired && conn.state !== "unavailable" && conn.state !== "reauthorization-required");
      if (!live.some((conn) => missingScopes(conn.scopes, preset).length === 0)) {
        if (live.length) {
          const best = live.map((conn) => missingScopes(conn.scopes, preset)).sort((a, b) => a.length - b.length)[0]!;
          missing.push(...best.filter((scope) => !missing.includes(scope)));
        } else {
          missing.push(...preset.filter((scope) => !missing.includes(scope)));
        }
      }
    }
  }
  return { inUse, missing, covered: inUse && missing.length === 0 };
}

export function connectionsAppCardsHtml(fleet: ConnectionsFleet | null, tenantId: string, links: ConnectionsProviderLink[]): string {
  if (!fleet) return `<p class="spmt-conn-empty">Loading connection status…</p>`;
  const cards = (fleet.programs ?? [])
    .map((program) => ({ program, verdict: programVerdict(fleet, tenantId, links, program) }))
    .filter((entry) => entry.verdict.inUse)
    .map(({ program, verdict }) => {
      const state = verdict.covered ? "ok" : "missing";
      const line = verdict.covered ? "Scopes covered" : `Missing: ${verdict.missing.join(", ")}`;
      return `<article class="spmt-conn-card" data-connections-card="${esc(program.id)}" data-verdict="${state}"><div class="spmt-conn-card-head"><strong>${esc(program.label)}</strong><span class="spmt-conn-chips"><span class="spmt-conn-chip">Twitch</span></span></div><p class="spmt-conn-verdict" data-connections-verdict="${state}">${esc(line)}</p></article>`;
    })
    .join("");
  return cards || `<p class="spmt-conn-empty">No apps are connected yet. Add the first one below.</p>`;
}

export function connectionsAddBoxHtml(view: ConnectionsConsoleView, broadcasterId: string): string {
  const fleet = view.fleet;
  const programs = fleet?.programs ?? [];
  const scopesAll = fleet?.twitchScopes ?? [];
  const selected = programs.some((program) => program.roleId === view.add.program) ? view.add.program : (programs[0]?.roleId ?? "");
  const checked = new Set(view.add.checkedScopes);
  const authorizeDisabled = !fleet || !broadcasterId || checked.size === 0 || !fleet.configured;
  const link = twitchLinks(view.links).length > 0;
  const options = programs.map((program) => `<option value="${esc(program.roleId)}"${program.roleId === selected ? " selected" : ""}>${esc(program.label)}</option>`).join("");
  const presets = programs
    .filter((program) => (program.presetScopes ?? []).length)
    .map((program) => `<button type="button" class="spmt-conn-preset" data-connections-preset="${esc(program.roleId)}" data-scopes="${esc((program.presetScopes ?? []).join(","))}">${esc(program.label)} preset</button>`)
    .join("");
  const boxes = scopesAll.map((scope) => `<label class="spmt-conn-check"><input type="checkbox" data-connections-scope value="${esc(scope)}"${checked.has(scope) ? " checked" : ""}>${esc(scope)}</label>`).join("");
  return `<section class="spmt-conn-add" data-connections-add><div class="spmt-conn-add-row"><label>Program <select data-connections-program${fleet ? "" : " disabled"}>${options}</select></label><button type="button" class="primary" data-connections-authorize${authorizeDisabled ? " disabled" : ""}>Authorize</button></div><details data-connections-scopes${view.add.scopesOpen ? " open" : ""}><summary>Scopes</summary><div class="spmt-conn-presets"><strong>PRESETS</strong><div>${presets}</div></div><div class="spmt-conn-scopes"><strong>SCOPES</strong><div class="spmt-conn-scope-grid">${boxes}</div></div></details><p data-connections-add-note${link ? " hidden" : ""}>Connect the Broadcaster first.</p></section>`;
}

function verdictBadge(missing: string[]): string {
  return missing.length
    ? `<span class="spmt-conn-badge" data-connections-coverage="missing">Connected — missing: ${esc(missing.join(", "))}</span>`
    : `<span class="spmt-conn-badge" data-connections-coverage="ok">Connected</span>`;
}

function iconButton(kind: "start" | "disconnect", attrs: string, title: string, glyph: string, disabled: boolean): string {
  const danger = kind === "disconnect" ? " danger" : "";
  return `<button type="button" class="spmt-conn-icon${danger}" ${attrs} title="${esc(title)}" aria-label="${esc(title)}"${disabled ? " disabled" : ""}>${glyph}</button>`;
}

export function connectionsRowsHtml(view: ConnectionsConsoleView): string {
  const fleet = view.fleet;
  if (!fleet) return `<p class="spmt-conn-empty">Loading connections…</p>`;
  const tenantId = view.tenantId;
  const links = twitchLinks(view.links);
  const cred = broadcasterCredential(fleet, view.links);
  const saved = cred?.providerUserId ?? "";
  const link = links.find((item) => item.providerUserId === (cred?.providerUserId || saved)) ?? links[0];
  const startBase = `/v1/identity/providers/twitch/start?tenantId=${encodeURIComponent(tenantId)}`;
  const disabled = !fleet.configured;
  const programs = fleet.programs ?? [];
  const progFor = (roleId: string) => programs.find((program) => program.roleId === roleId);
  let rows = "";
  if (!link) {
    rows += `<div class="spmt-conn-row" data-connections-row="broadcaster"><div class="spmt-conn-row-main"><strong>Broadcaster</strong><small>Your main Twitch account — connected when you sign in</small></div><div class="spmt-conn-row-actions"><a class="spmt-conn-connect primary" target="_top" href="${esc(startBase)}">Connect</a></div></div>`;
  } else if (!cred || cred.state === "reauthorization-required") {
    rows += `<div class="spmt-conn-row" data-connections-row="broadcaster"><div class="spmt-conn-row-main"><strong>Broadcaster <span class="spmt-conn-handle">@${esc(cred?.login || link.displayName || link.username || "")}</span></strong><small>Your main Twitch account — connected when you sign in</small></div><div class="spmt-conn-row-actions"><a class="spmt-conn-icon" target="_top" href="${esc(startBase)}" title="Reconnect" aria-label="Reconnect">↻</a></div></div>`;
  } else {
    const broadcasterProgram = progFor("bot");
    const miss = broadcasterProgram ? missingScopes(cred.scopes, broadcasterProgram.broadcasterPresetScopes ?? []) : [];
    rows += `<div class="spmt-conn-row" data-connections-row="broadcaster"><div class="spmt-conn-row-main"><strong>Broadcaster <span class="spmt-conn-handle">@${esc(cred.login || link.displayName || link.username || "")}</span></strong><small>Your main Twitch account — connected when you sign in</small>${verdictBadge(miss)}</div><div class="spmt-conn-row-actions"><a class="spmt-conn-icon" target="_top" href="${esc(startBase)}" title="Re-authorize" aria-label="Re-authorize">↻</a>${iconButton("disconnect", `data-connections-disconnect="${esc(cred.providerUserId)}" data-connections-role="broadcaster"`, "Disconnect", "✕", disabled)}</div></div>`;
  }
  const conns = (fleet.connections ?? []).filter((conn) => conn.tenantId === tenantId);
  for (const conn of conns) {
    const program = progFor(conn.role);
    const label = program?.label ?? conn.role;
    const preset = program?.presetScopes ?? [];
    const granted = conn.scopes ?? [];
    const miss = missingScopes(granted, preset);
    const fix = unionScopes(preset, granted);
    const live = Boolean(conn.desired && conn.state !== "revoked" && conn.state !== "unavailable" && conn.state !== "reauthorization-required");
    const reauth = conn.state === "reauthorization-required";
    const description = conn.role === "bot" ? "Your dedicated chat bot account" : "Bot connection";
    const disconnect = iconButton("disconnect", `data-connections-disconnect="${esc(conn.broadcasterId)}"${conn.role === "bot" ? "" : ` data-connections-role="${esc(conn.role)}"`}`, "Disconnect", "✕", disabled);
    let actions = "";
    if (reauth) {
      actions = iconButton("start", `data-connections-start="${esc(conn.role)}" data-scopes="${esc(unionScopes(granted, preset).join(","))}"`, "Reconnect", "↻", disabled);
    } else if (live) {
      actions = iconButton("start", `data-connections-start="${esc(conn.role)}" data-scopes="${esc(fix.join(","))}"`, miss.length ? "Fix it — re-authorize with the missing scopes" : "Re-authorize", "↻", disabled) + disconnect;
    } else {
      actions = iconButton("start", `data-connections-start="${esc(conn.role)}" data-scopes="${esc(unionScopes(granted, preset).join(","))}"`, "Reconnect", "↻", disabled);
    }
    const badge = live ? verdictBadge(miss) : "";
    rows += `<div class="spmt-conn-row" data-connections-row="${esc(conn.role)}"><div class="spmt-conn-row-main"><strong>${esc(label)} <span class="spmt-conn-handle">@${esc(conn.login)}</span></strong><small>${esc(description)}</small>${badge}</div><div class="spmt-conn-row-actions">${actions}</div></div>`;
  }
  return rows;
}

export function connectionsConsoleHtml(view: ConnectionsConsoleView): string {
  const broadcasterId = resolveConnectionsBroadcasterId(view.links, view.fleet);
  const open = view.openPlatforms.includes("twitch") ? " open" : "";
  const pill = view.fleet && !view.fleet.configured ? `<span class="spmt-conn-pill">Missing Client ID</span>` : "";
  const status = view.status ? `<p class="spmt-conn-status" data-connections-status role="status">${esc(view.status)}</p>` : "";
  return `<div class="spmt-conn-cards">${connectionsAppCardsHtml(view.fleet, view.tenantId, view.links)}</div><details class="spmt-conn-platform" data-connections-platform="twitch"${open}><summary><span>Twitch</span>${pill}</summary><div class="spmt-conn-platform-body">${connectionsAddBoxHtml(view, broadcasterId)}<div class="spmt-conn-rows">${connectionsRowsHtml(view)}</div></div></details>${status}`;
}

// The one bot-authorize road, returning to this page: the start carries
// an allowlisted returnTo so the callback lands the owner back on the
// connections page instead of the road's historical StreamWeaver target.
export function buildBotStartUrl(origin: string, input: { tenantId: string; broadcasterId: string; role: string; scopes: string[] }): string {
  const url = new URL("/v1/identity/twitch-bots/start", origin);
  url.searchParams.set("tenantId", input.tenantId);
  url.searchParams.set("broadcasterId", input.broadcasterId);
  url.searchParams.set("role", input.role);
  if (input.scopes.length) url.searchParams.set("scopes", input.scopes.join(","));
  url.searchParams.set("returnTo", "account");
  return url.href;
}

export interface ConnectionsConsoleHost {
  tenantId: string;
  providerLinks: ConnectionsProviderLink[];
}

export interface ConnectionsConsoleEnv {
  fetchImpl?: (input: string, init?: { method?: string; credentials?: string; cache?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;
  navigate?: (url: string) => void;
  now?: () => number;
}

const FLEET_STALE_MS = 30_000;

export class ConnectionsConsoleController {
  private fleet: ConnectionsFleet | null = null;
  private fleetKey = "";
  private fleetTenant = "";
  private fetchedAt = 0;
  private add: ConnectionsAddState = { program: "", checkedScopes: [], scopesOpen: false };
  private openPlatforms = new Set<string>();
  private status = "";
  private mountNode: HTMLElement | null = null;
  private boundNode: HTMLElement | null = null;

  constructor(
    private readonly host: () => ConnectionsConsoleHost,
    private readonly env: ConnectionsConsoleEnv = {},
  ) {}

  private fetchImpl() {
    return this.env.fetchImpl ?? ((input: string, init?: object) => fetch(input, init as RequestInit));
  }

  private navigate(url: string) {
    if (this.env.navigate) this.env.navigate(url);
    else window.location.assign(url);
  }

  private now() {
    return this.env.now ? this.env.now() : Date.now();
  }

  // Called by the shell after every render: the account view's mount
  // point is rebuilt by each render, so mount rebinds to the fresh node
  // and repaints from controller state. A stale or missing fleet kicks a
  // refresh; the in-progress add-box state is never touched here.
  mount(root: ParentNode) {
    const node = root.querySelector<HTMLElement>("[data-connections-console]");
    if (!node) {
      this.mountNode = null;
      return;
    }
    this.mountNode = node;
    this.bind(node);
    this.paint();
    const tenantId = this.host().tenantId;
    if (!this.fleet || this.fleetTenant !== tenantId || this.now() - this.fetchedAt > FLEET_STALE_MS) void this.refresh();
  }

  private view(): ConnectionsConsoleView {
    const host = this.host();
    return {
      fleet: this.fleet,
      tenantId: host.tenantId,
      links: host.providerLinks,
      add: this.add,
      openPlatforms: [...this.openPlatforms],
      status: this.status,
    };
  }

  private paint() {
    if (!this.mountNode) return;
    this.mountNode.innerHTML = connectionsConsoleHtml(this.view());
  }

  private bind(node: HTMLElement) {
    if (this.boundNode === node) return;
    this.boundNode = node;
    node.addEventListener("click", (event) => this.onClick(event));
    node.addEventListener("change", (event) => this.onChange(event));
    node.addEventListener(
      "toggle",
      (event) => {
        const target = event.target as HTMLElement;
        if (target.matches("[data-connections-scopes]")) this.add.scopesOpen = (target as HTMLDetailsElement).open;
        if (target.matches("[data-connections-platform]")) {
          const platform = target.dataset.connectionsPlatform ?? "";
          if ((target as HTMLDetailsElement).open) this.openPlatforms.add(platform);
          else this.openPlatforms.delete(platform);
        }
      },
      true,
    );
  }

  private closest(event: Event, selector: string): HTMLElement | null {
    const target = event.target as HTMLElement | null;
    return target && typeof target.closest === "function" ? target.closest<HTMLElement>(selector) : null;
  }

  private onClick(event: Event) {
    const preset = this.closest(event, "[data-connections-preset]");
    if (preset) {
      this.applyPreset(preset.dataset.connectionsPreset ?? "", (preset.dataset.scopes ?? "").split(",").filter(Boolean));
      this.paint();
      return;
    }
    const authorize = this.closest(event, "[data-connections-authorize]");
    if (authorize) {
      if ((authorize as HTMLButtonElement).disabled) return;
      const url = this.authorizeUrl();
      if (url) this.navigate(url);
      return;
    }
    const start = this.closest(event, "[data-connections-start]");
    if (start) {
      if ((start as HTMLButtonElement).disabled) return;
      const url = this.startUrl(start.dataset.connectionsStart ?? "", (start.dataset.scopes ?? "").split(",").filter(Boolean));
      if (url) this.navigate(url);
      return;
    }
    const disconnect = this.closest(event, "[data-connections-disconnect]");
    if (disconnect) {
      if ((disconnect as HTMLButtonElement).disabled) return;
      void this.disconnect(disconnect.dataset.connectionsDisconnect ?? "", disconnect.dataset.connectionsRole || "bot", disconnect as HTMLButtonElement);
    }
  }

  private onChange(event: Event) {
    const target = event.target as HTMLElement;
    if (target.matches("[data-connections-program]")) {
      this.add.program = (target as HTMLSelectElement).value;
      this.syncAuthorize();
      return;
    }
    if (target.matches("[data-connections-scope]")) {
      const input = target as HTMLInputElement;
      this.setScope(input.value, input.checked);
      this.syncAuthorize();
    }
  }

  private syncAuthorize() {
    if (!this.mountNode) return;
    const button = this.mountNode.querySelector<HTMLButtonElement>("[data-connections-authorize]");
    if (!button) return;
    const broadcasterId = resolveConnectionsBroadcasterId(this.host().providerLinks, this.fleet);
    button.disabled = !this.fleet || !broadcasterId || this.add.checkedScopes.length === 0 || !this.fleet.configured;
  }

  // State transitions (DOM-free, so the mechanic is testable without a
  // browser): a preset pick selects that preset's program AND checks its
  // boxes — the two halves of the pick can never disagree.
  applyPreset(roleId: string, scopes: string[]) {
    if (roleId) this.add.program = roleId;
    this.add.checkedScopes = [...scopes];
  }

  setProgram(roleId: string) {
    this.add.program = roleId;
  }

  setScope(scope: string, on: boolean) {
    const next = new Set(this.add.checkedScopes);
    if (on) next.add(scope);
    else next.delete(scope);
    this.add.checkedScopes = [...next];
  }

  getAddState(): ConnectionsAddState {
    return { program: this.add.program, checkedScopes: [...this.add.checkedScopes], scopesOpen: this.add.scopesOpen };
  }

  checkedScopesInOrder(): string[] {
    const order = this.fleet?.twitchScopes ?? [];
    return order.length ? order.filter((scope) => this.add.checkedScopes.includes(scope)) : [...this.add.checkedScopes];
  }

  private selectedProgram(): string {
    const programs = this.fleet?.programs ?? [];
    return programs.some((program) => program.roleId === this.add.program) ? this.add.program : (programs[0]?.roleId ?? "");
  }

  authorizeUrl(): string {
    const broadcasterId = resolveConnectionsBroadcasterId(this.host().providerLinks, this.fleet);
    if (!this.fleet || !broadcasterId) {
      this.status = "Connect your broadcaster first.";
      this.paint();
      return "";
    }
    const scopes = this.checkedScopesInOrder();
    if (!scopes.length) return "";
    return buildBotStartUrl(this.fleet.authorizationOrigin || window.location.origin, {
      tenantId: this.host().tenantId,
      broadcasterId,
      role: this.selectedProgram(),
      scopes,
    });
  }

  startUrl(role: string, scopes: string[]): string {
    const broadcasterId = resolveConnectionsBroadcasterId(this.host().providerLinks, this.fleet);
    if (!this.fleet || !broadcasterId) {
      this.status = "Connect your broadcaster first.";
      this.paint();
      return "";
    }
    return buildBotStartUrl(this.fleet.authorizationOrigin || window.location.origin, {
      tenantId: this.host().tenantId,
      broadcasterId,
      role,
      scopes,
    });
  }

  async disconnect(broadcasterId: string, role: string, button?: HTMLButtonElement) {
    if (button) button.disabled = true;
    try {
      const tenantId = this.host().tenantId;
      const response = await this.fetchImpl()(`/v1/identity/twitch-bots?tenantId=${encodeURIComponent(tenantId)}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "disconnect", broadcasterId, role }),
      });
      const value = (await response.json().catch(() => ({}))) as { message?: string };
      if (!response.ok) throw new Error(value.message || "Disconnect failed");
      this.fetchedAt = 0;
      await this.refresh();
    } catch (error) {
      this.status = error instanceof Error ? error.message : "Disconnect failed";
      this.paint();
    } finally {
      if (button) button.disabled = false;
    }
  }

  async refresh() {
    const tenantId = this.host().tenantId;
    try {
      const response = await this.fetchImpl()(`/v1/identity/twitch-bots?tenantId=${encodeURIComponent(tenantId)}`, { credentials: "same-origin", cache: "no-store" });
      const value = (await response.json()) as ConnectionsFleet & { message?: string };
      if (!response.ok) throw new Error(value.message || "Bot status unavailable");
      const key = JSON.stringify(value);
      this.fleetTenant = tenantId;
      this.fetchedAt = this.now();
      if (key !== this.fleetKey) {
        this.fleetKey = key;
        this.fleet = value;
        if (!this.add.program && value.programs?.length) this.add.program = value.programs[0]!.roleId;
        this.paint();
      }
    } catch (error) {
      if (!this.fleet) {
        this.status = error instanceof Error ? error.message : "Bot status unavailable";
        this.paint();
      }
    }
  }
}

export const CONNECTIONS_CONSOLE_CSS = `.spmt-conn-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;margin-bottom:14px}.spmt-conn-card{border:1px solid var(--border);border-radius:var(--spmt-radius-2xl);background:var(--panel);padding:14px 16px;display:grid;gap:8px}.spmt-conn-card[data-verdict="ok"]{border-color:rgba(94,230,168,.45)}.spmt-conn-card[data-verdict="missing"]{border-color:rgba(255,107,107,.5)}.spmt-conn-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px}.spmt-conn-card-head strong{font-size:14px}.spmt-conn-chips{display:flex;gap:6px}.spmt-conn-chip{font-size:9px;font-weight:900;letter-spacing:.12em;text-transform:uppercase;border:1px solid var(--border);border-radius:var(--spmt-radius-pill);padding:3px 8px;color:#b7b9c4}.spmt-conn-verdict{margin:0;font-size:12px;line-height:1.5}.spmt-conn-verdict[data-connections-verdict="ok"]{color:#5ee6a8}.spmt-conn-verdict[data-connections-verdict="missing"]{color:#ff9b9b}.spmt-conn-empty{color:#858795;font-size:12px;margin:0 0 14px}.spmt-conn-platform{border:1px solid var(--border);border-radius:var(--spmt-radius-2xl);background:var(--panel);margin-bottom:12px}.spmt-conn-platform>summary{cursor:pointer;padding:14px 16px;font-weight:800;display:flex;align-items:center;gap:10px;list-style:none}.spmt-conn-platform>summary::-webkit-details-marker{display:none}.spmt-conn-pill{font-size:9px;font-weight:900;letter-spacing:.12em;text-transform:uppercase;border:1px solid rgba(255,200,87,.4);color:#ffd166;border-radius:var(--spmt-radius-pill);padding:3px 8px}.spmt-conn-platform-body{display:grid;gap:12px;padding:0 16px 16px}.spmt-conn-add{display:grid;gap:10px;border:1px solid var(--border);border-radius:var(--spmt-radius-xl);padding:12px;background:rgba(255,255,255,.03)}.spmt-conn-add-row{display:flex;gap:10px;align-items:end;flex-wrap:wrap}.spmt-conn-add-row label{display:grid;gap:5px;color:#b7b9c4;font-size:11px;flex:1;min-width:180px}.spmt-conn-add select{min-height:40px;padding:9px;border:1px solid var(--border);border-radius:var(--spmt-radius-sm);background:rgba(0,0,0,.22);color:inherit;width:100%}.spmt-conn-add [data-connections-authorize]{min-height:40px;padding:9px 16px;border:1px solid var(--border);border-radius:var(--spmt-radius-md);background:rgba(255,255,255,.05);color:white;font-weight:800;cursor:pointer}.spmt-conn-add [data-connections-authorize]:disabled{opacity:.45;cursor:default}.spmt-conn-add details{border:1px solid var(--border);border-radius:var(--spmt-radius-md);padding:8px 12px}.spmt-conn-add details>summary{cursor:pointer;font-weight:800;padding:4px 0}.spmt-conn-presets>strong,.spmt-conn-scopes>strong{font-size:9px;font-weight:900;letter-spacing:.15em;color:var(--accent2);display:block;margin:8px 0 6px}.spmt-conn-presets>div{display:flex;gap:8px;flex-wrap:wrap}.spmt-conn-preset{border:1px solid var(--border);border-radius:var(--spmt-radius-pill);background:rgba(255,255,255,.05);color:white;padding:7px 12px;font-weight:700;cursor:pointer}.spmt-conn-scope-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:6px}.spmt-conn-check{display:flex;align-items:center;gap:8px;font-size:12px;color:#b7b9c4}.spmt-conn-check input{width:auto}.spmt-conn-add [data-connections-add-note]{margin:0;color:#ffd166;font-size:12px}.spmt-conn-rows{display:grid;gap:8px}.spmt-conn-row{display:flex;align-items:center;justify-content:space-between;gap:12px;border:1px solid var(--border);border-radius:var(--spmt-radius-xl);padding:10px 12px;background:rgba(255,255,255,.02)}.spmt-conn-row-main{display:grid;gap:3px;min-width:0}.spmt-conn-row-main strong{font-size:13px}.spmt-conn-handle{color:#b7b9c4;font-weight:600}.spmt-conn-row-main small{color:#858795;font-size:11px}.spmt-conn-badge{width:max-content;padding:3px 8px;border-radius:var(--spmt-radius-pill);font-size:10px;font-weight:800}.spmt-conn-badge[data-connections-coverage="ok"]{background:#166534;color:#dcfce7}.spmt-conn-badge[data-connections-coverage="missing"]{background:#7f1d1d;color:#fecaca}.spmt-conn-row-actions{display:flex;gap:8px;flex:0 0 auto}.spmt-conn-icon{display:inline-grid;place-items:center;width:36px;height:36px;border:1px solid var(--border);border-radius:var(--spmt-radius-md);background:rgba(255,255,255,.05);color:white;font-size:16px;text-decoration:none;cursor:pointer}.spmt-conn-icon.danger{color:#fca5a5;border-color:rgba(255,107,107,.4)}.spmt-conn-icon:disabled{opacity:.45;cursor:default}.spmt-conn-connect{display:inline-flex;align-items:center;min-height:36px;padding:8px 14px;border-radius:var(--spmt-radius-md);font-weight:800;text-decoration:none}.spmt-conn-status{color:#ffd166;font-size:12px;margin:10px 0 0}`;
