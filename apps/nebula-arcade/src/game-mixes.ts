import { DatabaseSync } from "node:sqlite";
import type { TursoHttpAdapter } from "@spmt/turso-http";
import { NEBULA_ARCADE_GAMES } from "./game-hub.js";
import { canonicalNebulaGameId, migrateLegacyNebulaArcadeStorage } from "./legacy-nebula-migration.js";
import type { NebulaOverlayLayerV1 } from "./overlay-scenes.js";

export type NebulaGameMixModeV1 = "simultaneous" | "activity" | "rotate" | "manual";
export type NebulaGameMixStyleV1 = "full" | "compact" | "minimal";

export interface NebulaGameMixLayerV1 {
  gameId: string;
  enabled: boolean;
  zIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  opacity: number;
  style: NebulaGameMixStyleV1;
}

export interface NebulaGameMixV1 {
  schemaVersion: 1;
  id: string;
  tenantId: string;
  name: string;
  mode: NebulaGameMixModeV1;
  rotationSeconds: number;
  activeGameId?: string;
  activityBox?: boolean;
  layers: NebulaGameMixLayerV1[];
  createdAt: string;
  updatedAt: string;
}

export interface SaveNebulaGameMixV1 {
  id: string;
  name: string;
  mode?: NebulaGameMixModeV1;
  rotationSeconds?: number;
  activeGameId?: string;
  activityBox?: boolean;
  layers: Array<Partial<Omit<NebulaGameMixLayerV1, "gameId">> & Pick<NebulaGameMixLayerV1, "gameId">>;
}

const GAME_IDS = new Set(NEBULA_ARCADE_GAMES.map((game) => game.id));
const MODES = new Set<NebulaGameMixModeV1>(["simultaneous", "activity", "rotate", "manual"]);
const STYLES = new Set<NebulaGameMixStyleV1>(["full", "compact", "minimal"]);

/**
 * A Nebula Game Mix is an app-owned source configuration edited from SpaceMountain Overlay Bay.
 * OBS/browser-source identity is deliberately based only on the mix id, so changing games,
 * layout, style, or switching behavior never requires replacing the browser-source URL.
 */
export function nebulaGameMixSourceWidgetId(mixId: string): string {
  requireId(mixId, "mixId");
  return `game-mix:${mixId}`;
}

export function parseNebulaGameMixSourceWidgetId(widgetId: string): string | undefined {
  if (!widgetId.startsWith("game-mix:")) return undefined;
  const mixId = widgetId.slice("game-mix:".length);
  try { requireId(mixId, "mixId"); return mixId; } catch { return undefined; }
}

export function nebulaGameMixToLegacyScene(input: NebulaGameMixV1): { id: string; name: string; layers: NebulaOverlayLayerV1[] } {
  return {
    id: input.id,
    name: input.name,
    layers: input.layers.map((layer) => ({ gameId: layer.gameId, enabled: layer.enabled, zIndex: layer.zIndex })),
  };
}

export class SqliteNebulaGameMixStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (!path) throw new Error("Nebula game mix database path is required");
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    migrateLegacyNebulaArcadeStorage(this.db);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nebula_game_mixes (
        tenant_id TEXT NOT NULL,
        mix_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mode TEXT NOT NULL,
        rotation_seconds INTEGER NOT NULL,
        active_game_id TEXT,
        layers TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, mix_id)
      );
    `);
    const columns=this.db.prepare("PRAGMA table_info(nebula_game_mixes)").all() as {name:string}[];
    if(!columns.some(column=>column.name==="activity_box"))this.db.exec("ALTER TABLE nebula_game_mixes ADD COLUMN activity_box INTEGER NOT NULL DEFAULT 0");
  }

  close(): void { this.db.close(); }

  health(): { ready: boolean } { return { ready: Number(this.db.prepare("SELECT 1 AS ready").get()?.ready) === 1 }; }

  list(tenantId: string): NebulaGameMixV1[] {
    requireId(tenantId, "tenantId");
    const rows = this.db.prepare(`
      SELECT tenant_id, mix_id, name, mode, rotation_seconds, active_game_id, layers, created_at, updated_at, activity_box
      FROM nebula_game_mixes
      WHERE tenant_id=?
      ORDER BY updated_at DESC, mix_id
    `).all(tenantId) as unknown as GameMixRow[];
    return rows.map(fromRow);
  }

  get(tenantId: string, mixId: string): NebulaGameMixV1 | undefined {
    requireId(tenantId, "tenantId");
    requireId(mixId, "mixId");
    const row = this.db.prepare(`
      SELECT tenant_id, mix_id, name, mode, rotation_seconds, active_game_id, layers, created_at, updated_at, activity_box
      FROM nebula_game_mixes
      WHERE tenant_id=? AND mix_id=?
    `).get(tenantId, mixId) as unknown as GameMixRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  save(tenantId: string, input: SaveNebulaGameMixV1, now = new Date().toISOString()): NebulaGameMixV1 {
    requireId(tenantId, "tenantId");
    requireId(input.id, "mixId");
    const name = input.name.trim();
    if (!name || name.length > 100) throw new Error("Nebula game mix name is invalid");
    if (!Number.isFinite(Date.parse(now))) throw new Error("Nebula game mix timestamp is invalid");

    if(input.activityBox!==undefined && typeof input.activityBox!=="boolean")throw new Error("Nebula activity box must be a boolean");
    const activityBox=input.activityBox??false;
    const mode = input.mode ?? "simultaneous";
    if (!MODES.has(mode)) throw new Error("Nebula game mix mode is invalid");
    const rotationSeconds = normalizeInteger(input.rotationSeconds ?? 20, 5, 300, "rotationSeconds");
    const layers = normalizeLayers(input.layers, false);
    const activeGameId = input.activeGameId?.trim() || undefined;
    if (activeGameId && !GAME_IDS.has(activeGameId)) throw new Error("Nebula game mix active game is invalid");
    if (mode === "manual" && activeGameId && !layers.some((layer) => layer.gameId === activeGameId && layer.enabled)) throw new Error("Nebula manual active game must be enabled in the mix");

    const prior = this.db.prepare("SELECT created_at FROM nebula_game_mixes WHERE tenant_id=? AND mix_id=?").get(tenantId, input.id) as unknown as { created_at: string } | undefined;
    const createdAt = prior?.created_at ?? now;
    this.db.prepare(`
      INSERT INTO nebula_game_mixes(tenant_id, mix_id, name, mode, rotation_seconds, active_game_id, layers, created_at, updated_at, activity_box)
      VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id, mix_id) DO UPDATE SET
        activity_box=excluded.activity_box,
        name=excluded.name,
        mode=excluded.mode,
        rotation_seconds=excluded.rotation_seconds,
        active_game_id=excluded.active_game_id,
        layers=excluded.layers,
        updated_at=excluded.updated_at
    `).run(tenantId, input.id, name, mode, rotationSeconds, activeGameId ?? null, JSON.stringify(layers), createdAt, now, activityBox?1:0);

    return { schemaVersion: 1, id: input.id, tenantId, name, mode, activityBox, rotationSeconds, ...(activeGameId ? { activeGameId } : {}), layers, createdAt, updatedAt: now };
  }

  delete(tenantId: string, mixId: string): boolean {
    requireId(tenantId, "tenantId");
    requireId(mixId, "mixId");
    return Number(this.db.prepare("DELETE FROM nebula_game_mixes WHERE tenant_id=? AND mix_id=?").run(tenantId, mixId).changes) > 0;
  }
}


/** Async facade over the existing local SQLite table for development and rollback. */
export class AsyncSqliteNebulaGameMixStore {
  private readonly store: SqliteNebulaGameMixStore;
  constructor(path: string) { this.store = new SqliteNebulaGameMixStore(path); }
  async initialize(): Promise<void> {}
  async health(): Promise<{ ready: boolean }> { return this.store.health(); }
  async list(tenantId: string): Promise<NebulaGameMixV1[]> { return this.store.list(tenantId); }
  async get(tenantId: string, mixId: string): Promise<NebulaGameMixV1 | undefined> { return this.store.get(tenantId, mixId); }
  async save(tenantId: string, input: SaveNebulaGameMixV1, now?: string): Promise<NebulaGameMixV1> { return this.store.save(tenantId, input, now); }
  async delete(tenantId: string, mixId: string): Promise<boolean> { return this.store.delete(tenantId, mixId); }
  close(): void { this.store.close(); }
}

/**
 * Async Turso implementation using the existing nebula_game_mixes schema.
 * The full Nebula SQLite database must be imported before enabling this backend;
 * this store deliberately does not silently copy or discard legacy local rows.
 */
export class TursoNebulaGameMixStore {
  initializeError: unknown = null;

  constructor(private readonly adapter: TursoHttpAdapter) {}

  async initialize(): Promise<void> {
    try {
      await this.initializeSchema();
      this.initializeError = null;
    } catch (error) {
      // Degrade, don't die: when Turso writes are blocked (quota), DDL fails
      // even though the table already exists and reads still work. Record
      // the failure and let reads proceed; writes surface their own error.
      // Throwing here exited Nebula at startup and crash-looped Node 2 via
      // the fail-fast supervisor (2026-12-12).
      this.initializeError = error;
    }
  }

  private async initializeSchema(): Promise<void> {
    await this.adapter.execute(`CREATE TABLE IF NOT EXISTS nebula_game_mixes (
      tenant_id TEXT NOT NULL,
      mix_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mode TEXT NOT NULL,
      rotation_seconds INTEGER NOT NULL,
      active_game_id TEXT,
      layers TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      activity_box INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, mix_id)
    )`);
    const info = await this.adapter.execute("PRAGMA table_info(nebula_game_mixes)", [], true);
    if (!info.rows.some((row) => String(row[1]) === "activity_box")) {
      await this.adapter.execute("ALTER TABLE nebula_game_mixes ADD COLUMN activity_box INTEGER NOT NULL DEFAULT 0");
    }
  }

  async health(): Promise<{ ready: boolean }> {
    const result = await this.adapter.execute("SELECT 1", [], true);
    return { ready: Number(result.rows[0]?.[0]) === 1 };
  }

  async list(tenantId: string): Promise<NebulaGameMixV1[]> {
    requireId(tenantId, "tenantId");
    const result = await this.adapter.execute(`
      SELECT tenant_id, mix_id, name, mode, rotation_seconds, active_game_id, layers, created_at, updated_at, activity_box
      FROM nebula_game_mixes WHERE tenant_id=? ORDER BY updated_at DESC, mix_id
    `, [tenantId], true);
    return result.rows.map((row) => fromValues(row));
  }

  async get(tenantId: string, mixId: string): Promise<NebulaGameMixV1 | undefined> {
    requireId(tenantId, "tenantId");
    requireId(mixId, "mixId");
    const result = await this.adapter.execute(`
      SELECT tenant_id, mix_id, name, mode, rotation_seconds, active_game_id, layers, created_at, updated_at, activity_box
      FROM nebula_game_mixes WHERE tenant_id=? AND mix_id=?
    `, [tenantId, mixId], true);
    return result.rows[0] ? fromValues(result.rows[0]) : undefined;
  }

  async save(tenantId: string, input: SaveNebulaGameMixV1, now = new Date().toISOString()): Promise<NebulaGameMixV1> {
    requireId(tenantId, "tenantId");
    requireId(input.id, "mixId");
    const name = input.name.trim();
    if (!name || name.length > 100) throw new Error("Nebula game mix name is invalid");
    if (!Number.isFinite(Date.parse(now))) throw new Error("Nebula game mix timestamp is invalid");
    if (input.activityBox !== undefined && typeof input.activityBox !== "boolean") throw new Error("Nebula activity box must be a boolean");
    const activityBox = input.activityBox ?? false;
    const mode = input.mode ?? "simultaneous";
    if (!MODES.has(mode)) throw new Error("Nebula game mix mode is invalid");
    const rotationSeconds = normalizeInteger(input.rotationSeconds ?? 20, 5, 300, "rotationSeconds");
    const layers = normalizeLayers(input.layers, false);
    const activeGameId = input.activeGameId?.trim() || undefined;
    if (activeGameId && !GAME_IDS.has(activeGameId)) throw new Error("Nebula game mix active game is invalid");
    if (mode === "manual" && activeGameId && !layers.some((layer) => layer.gameId === activeGameId && layer.enabled)) throw new Error("Nebula manual active game must be enabled in the mix");

    return this.adapter.transaction(async (tx) => {
      const prior = await tx.execute("SELECT created_at FROM nebula_game_mixes WHERE tenant_id=? AND mix_id=?", [tenantId, input.id], true);
      const createdAt = prior.rows[0]?.[0] ? String(prior.rows[0][0]) : now;
      const value: NebulaGameMixV1 = {
        schemaVersion: 1, id: input.id, tenantId, name, mode, activityBox, rotationSeconds,
        ...(activeGameId ? { activeGameId } : {}), layers, createdAt, updatedAt: now,
      };
      await tx.execute(`
        INSERT INTO nebula_game_mixes(tenant_id, mix_id, name, mode, rotation_seconds, active_game_id, layers, created_at, updated_at, activity_box)
        VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(tenant_id, mix_id) DO UPDATE SET
          activity_box=excluded.activity_box, name=excluded.name, mode=excluded.mode,
          rotation_seconds=excluded.rotation_seconds, active_game_id=excluded.active_game_id,
          layers=excluded.layers, updated_at=excluded.updated_at
      `, [tenantId, input.id, name, mode, rotationSeconds, activeGameId ?? null, JSON.stringify(layers), createdAt, now, activityBox ? 1 : 0]);
      return value;
    });
  }

  async delete(tenantId: string, mixId: string): Promise<boolean> {
    requireId(tenantId, "tenantId");
    requireId(mixId, "mixId");
    const result = await this.adapter.execute("DELETE FROM nebula_game_mixes WHERE tenant_id=? AND mix_id=?", [tenantId, mixId]);
    return result.affectedRows > 0;
  }

  close(): void {}
}

function fromValues(values: unknown[]): NebulaGameMixV1 {
  return fromRow({
    tenant_id: String(values[0]), mix_id: String(values[1]), name: String(values[2]), mode: String(values[3]),
    rotation_seconds: Number(values[4]), active_game_id: values[5] === null ? null : String(values[5]),
    layers: String(values[6]), created_at: String(values[7]), updated_at: String(values[8]), activity_box: Number(values[9] ?? 0),
  });
}

interface GameMixRow {
  tenant_id: string;
  mix_id: string;
  name: string;
  mode: string;
  rotation_seconds: number;
  active_game_id: string | null;
  activity_box: number;
  layers: string;
  created_at: string;
  updated_at: string;
}

function fromRow(row: GameMixRow): NebulaGameMixV1 {
  const mode = row.mode as NebulaGameMixModeV1;
  if (!MODES.has(mode)) throw new Error("Stored Nebula game mix mode is invalid");
  const layers = normalizeLayers(JSON.parse(row.layers) as SaveNebulaGameMixV1["layers"], true);
  const activeGameId = row.active_game_id ? canonicalNebulaGameId(row.active_game_id) : undefined;
  if (activeGameId && !GAME_IDS.has(activeGameId)) throw new Error("Stored Nebula active game is invalid");
  return {
    schemaVersion: 1,
    id: row.mix_id,
    tenantId: row.tenant_id,
    name: row.name,
    activityBox: Boolean(row.activity_box),
    mode,
    rotationSeconds: normalizeInteger(row.rotation_seconds, 5, 300, "rotationSeconds"),
    ...(activeGameId ? { activeGameId } : {}),
    layers,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeLayers(value: SaveNebulaGameMixV1["layers"], stored: boolean): NebulaGameMixLayerV1[] {
  if (!Array.isArray(value) || value.length > NEBULA_ARCADE_GAMES.length) throw new Error("Nebula game mix layers are invalid");
  const seen = new Set<string>();
  return value.map((layer, index) => {
    const gameId = stored ? canonicalNebulaGameId(layer?.gameId) : String(layer?.gameId ?? "").trim().toLowerCase();
    if (!layer || typeof layer !== "object" || !GAME_IDS.has(gameId) || seen.has(gameId)) throw new Error("Nebula game mix contains an invalid game layer");
    seen.add(gameId);
    const style = layer.style ?? "full";
    if (!STYLES.has(style)) throw new Error("Nebula game mix layer style is invalid");
    return {
      gameId,
      enabled: layer.enabled !== false,
      zIndex: Number.isSafeInteger(layer.zIndex) ? Number(layer.zIndex) : index,
      x: normalizeNumber(layer.x ?? 0, 0, 100, "x"),
      y: normalizeNumber(layer.y ?? 0, 0, 100, "y"),
      width: normalizeNumber(layer.width ?? 100, 1, 100, "width"),
      height: normalizeNumber(layer.height ?? 100, 1, 100, "height"),
      opacity: normalizeNumber(layer.opacity ?? 1, 0, 1, "opacity"),
      style,
    };
  }).sort((left, right) => left.zIndex - right.zIndex).map((layer, index) => ({ ...layer, zIndex: index }));
}

function normalizeNumber(value: number, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new Error(`Nebula game mix ${name} is invalid`);
  return value;
}

function normalizeInteger(value: number, min: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Nebula game mix ${name} is invalid`);
  return value;
}

function requireId(value: string, name: string): void {
  if (!value || value.length > 200 || !/^[A-Za-z0-9._:@/-]+$/.test(value)) throw new Error(`${name} is invalid`);
}
