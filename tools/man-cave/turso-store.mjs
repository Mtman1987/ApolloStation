import { TursoHttpAdapter } from "../../packages/turso-http/index.mjs";

const STATE_KEY = "man-cave:state:v1";

// Durable road for the Man Cave's whole state, modeled on the Apollo
// Bulletin store: one row, one JSON document. Hostless local disk is
// ephemeral, so this is the copy that survives a node restart; the local
// state file is the working copy and the seed is the first-boot fallback.
export class TursoCaveStore {
  constructor({ url, authToken, adapter = new TursoHttpAdapter({ url, authToken }) }) {
    this.adapter = adapter;
    this.ready = false;
    this.initializeError = null;
  }

  async initialize() {
    if (this.ready) return;
    try {
      await this.adapter.execute(
        "CREATE TABLE IF NOT EXISTS cave_state (state_key TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at INTEGER NOT NULL)",
      );
      this.ready = true;
      this.initializeError = null;
    } catch (error) {
      // Degrade, don't die: when Turso writes are blocked (quota), this DDL
      // fails even though the table may already exist and reads still work.
      this.initializeError = error;
    }
  }

  async loadState() {
    await this.initialize();
    const result = await this.adapter.execute(
      "SELECT state_json FROM cave_state WHERE state_key = ? LIMIT 1",
      [STATE_KEY],
      true,
    );
    if (!result.rows.length) return null;
    try { return JSON.parse(String(result.rows[0][0])); }
    catch { throw new Error("Stored Man Cave state is invalid JSON; refusing to reset it"); }
  }

  async saveState(state) {
    await this.initialize();
    await this.adapter.execute(
      "INSERT INTO cave_state (state_key, state_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(state_key) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at",
      [STATE_KEY, JSON.stringify(state), Date.now()],
    );
  }
}

export function createTursoCaveStoreFromEnvironment(environment = process.env) {
  const url = environment.TURSO_DATABASE_URL || environment.SHARED_TURSO_DATABASE_URL;
  const authToken = environment.NODE1_TURSO_AUTH_TOKEN || environment.TURSO_AUTH_TOKEN;
  if (!url || !authToken) return null;
  return new TursoCaveStore({ url, authToken });
}
