import { DatabaseSync } from "node:sqlite";

/**
 * SQLite persistence for the restored donor automation engine.
 *
 * The donor kept each tenant's automation configuration (actions, commands,
 * triggers, groups) and its automation variables in runtime JSON files. In
 * Apollo the same data lives in the StreamWeaver runtime database, one row
 * per tenant, so a redeploy cannot erase a streamer's automations.
 */
export interface AutomationVariablesDataV1 {
  global: Record<string, unknown>;
  users: Record<string, Record<string, unknown>>;
  /** Twitch user groups (donor Streamer.bot parity): group name -> member
   * logins (lowercase). Optional so rows written before groups existed
   * read back unchanged. */
  groups?: Record<string, string[]>;
  /** Tenant-scoped virtual text files (donor Write/Read File parity):
   * normalized relative path -> text content. Optional so older rows
   * read back unchanged. Never a server filesystem path. */
  files?: Record<string, string>;
}

const EMPTY_VARIABLES: AutomationVariablesDataV1 = { global: {}, users: {} };

export class StreamWeaverAutomationStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sw_automation_config (
        tenant TEXT PRIMARY KEY,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sw_automation_variables (
        tenant TEXT PRIMARY KEY,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  /** The tenant's exported engine configuration JSON, or undefined when the
   * tenant has never saved an automation configuration. */
  getConfiguration(tenantId: string): string | undefined {
    const row = this.db
      .prepare("SELECT body FROM sw_automation_config WHERE tenant = ?")
      .get(tenantId) as { body?: unknown } | undefined;
    return typeof row?.body === "string" ? row.body : undefined;
  }

  setConfiguration(tenantId: string, configurationJson: string): void {
    this.db
      .prepare(
        "INSERT INTO sw_automation_config(tenant, body, updated_at) VALUES(?, ?, ?) " +
          "ON CONFLICT(tenant) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
      )
      .run(tenantId, configurationJson, new Date().toISOString());
  }

  listConfiguredTenants(): string[] {
    const rows = this.db
      .prepare("SELECT tenant FROM sw_automation_config ORDER BY tenant")
      .all() as Array<{ tenant?: unknown }>;
    return rows
      .map((row) => row.tenant)
      .filter((tenant): tenant is string => typeof tenant === "string" && tenant.length > 0);
  }

  getVariables(tenantId: string): AutomationVariablesDataV1 {
    const row = this.db
      .prepare("SELECT body FROM sw_automation_variables WHERE tenant = ?")
      .get(tenantId) as { body?: unknown } | undefined;
    if (typeof row?.body !== "string") return structuredClone(EMPTY_VARIABLES);
    try {
      const parsed = JSON.parse(row.body) as Partial<AutomationVariablesDataV1>;
      return {
        global:
          parsed.global && typeof parsed.global === "object" && !Array.isArray(parsed.global)
            ? (parsed.global as Record<string, unknown>)
            : {},
        users:
          parsed.users && typeof parsed.users === "object" && !Array.isArray(parsed.users)
            ? (parsed.users as Record<string, Record<string, unknown>>)
            : {},
        groups: sanitizeGroups(parsed.groups),
        files: sanitizeFiles(parsed.files),
      };
    } catch {
      return structuredClone(EMPTY_VARIABLES);
    }
  }

  setVariables(tenantId: string, data: AutomationVariablesDataV1): void {
    this.db
      .prepare(
        "INSERT INTO sw_automation_variables(tenant, body, updated_at) VALUES(?, ?, ?) " +
          "ON CONFLICT(tenant) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
      )
      .run(tenantId, JSON.stringify(data), new Date().toISOString());
  }

  close(): void {
    this.db.close();
  }
}

function sanitizeGroups(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const groups: Record<string, string[]> = {};
  for (const [name, members] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(members)) continue;
    groups[name] = members.filter(
      (member): member is string => typeof member === "string" && member.length > 0,
    );
  }
  return groups;
}

function sanitizeFiles(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const files: Record<string, string> = {};
  for (const [name, content] of Object.entries(value as Record<string, unknown>)) {
    if (typeof content !== "string" || !name) continue;
    files[name] = content.slice(0, MAX_AUTOMATION_FILE_CHARS);
  }
  return files;
}

export const MAX_AUTOMATION_FILE_CHARS = 262_144;
