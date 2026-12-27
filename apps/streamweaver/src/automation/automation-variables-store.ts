import { MAX_AUTOMATION_FILE_CHARS } from "./automation-store.js";
import type {
  AutomationVariablesDataV1,
  StreamWeaverAutomationStore,
} from "./automation-store.js";

/**
 * Donor automation variables store (`src/lib/automation-variables-store.ts`),
 * ported to Apollo. The donor persisted per-tenant JSON files; here the same
 * function surface is backed by the StreamWeaver automation SQLite store so
 * variables survive redeploys. When no store is bound (unit tests, tooling)
 * an in-memory map stands in, matching the donor's empty-file default.
 */

export type AutomationVariablesData = AutomationVariablesDataV1;

const DEFAULT_TENANT = "default";

let boundStore: StreamWeaverAutomationStore | undefined;
const memoryFallback = new Map<string, AutomationVariablesData>();

export function bindAutomationVariablesStore(
  store: StreamWeaverAutomationStore | undefined,
): void {
  boundStore = store;
}

function tenantKey(tenantId?: string): string {
  return tenantId && tenantId.trim() ? tenantId : DEFAULT_TENANT;
}

export async function readAutomationVariables(
  tenantId?: string,
): Promise<AutomationVariablesData> {
  const key = tenantKey(tenantId);
  if (boundStore) return boundStore.getVariables(key);
  return structuredClone(memoryFallback.get(key) ?? { global: {}, users: {} });
}

export async function replaceAutomationVariables(
  next: AutomationVariablesData,
  tenantId?: string,
): Promise<void> {
  const key = tenantKey(tenantId);
  const clean: AutomationVariablesData = {
    global: next?.global ?? {},
    users: next?.users ?? {},
    groups: next?.groups ?? {},
    files: next?.files ?? {},
  };
  if (boundStore) {
    boundStore.setVariables(key, clean);
    return;
  }
  memoryFallback.set(key, structuredClone(clean));
}

export async function listGlobalVariables(
  tenantId?: string,
): Promise<Record<string, unknown>> {
  const data = await readAutomationVariables(tenantId);
  return { ...data.global };
}

export async function replaceGlobalVariables(
  nextGlobal: Record<string, unknown>,
  tenantId?: string,
): Promise<void> {
  const data = await readAutomationVariables(tenantId);
  data.global = { ...nextGlobal };
  await replaceAutomationVariables(data, tenantId);
}

export async function setGlobalVariable(
  key: string,
  value: unknown,
  tenantId?: string,
): Promise<void> {
  const data = await readAutomationVariables(tenantId);
  data.global[key] = value;
  await replaceAutomationVariables(data, tenantId);
}

export async function deleteGlobalVariable(
  key: string,
  tenantId?: string,
): Promise<void> {
  const data = await readAutomationVariables(tenantId);
  delete data.global[key];
  await replaceAutomationVariables(data, tenantId);
}

export async function listUserVariables(
  user: string,
  tenantId?: string,
): Promise<Record<string, unknown>> {
  const data = await readAutomationVariables(tenantId);
  return { ...(data.users[user] ?? {}) };
}

export async function replaceUserVariables(
  user: string,
  nextUser: Record<string, unknown>,
  tenantId?: string,
): Promise<void> {
  const data = await readAutomationVariables(tenantId);
  data.users[user] = { ...nextUser };
  await replaceAutomationVariables(data, tenantId);
}

export async function setUserVariable(
  user: string,
  key: string,
  value: unknown,
  tenantId?: string,
): Promise<void> {
  const data = await readAutomationVariables(tenantId);
  data.users[user] = { ...(data.users[user] ?? {}), [key]: value };
  await replaceAutomationVariables(data, tenantId);
}

export async function deleteUserVariable(
  user: string,
  key: string,
  tenantId?: string,
): Promise<void> {
  const data = await readAutomationVariables(tenantId);
  if (data.users[user]) delete data.users[user][key];
  await replaceAutomationVariables(data, tenantId);
}

/**
 * Twitch user groups (donor Streamer.bot parity). Group names match
 * case-insensitively and keep the spelling first created with; member
 * logins are stored lowercase without a leading @, matching Twitch login
 * identity. Groups live in the same per-tenant variables row as global and
 * user variables, so they survive redeploys with the rest of the engine
 * state and need no new table.
 */
export function normalizeGroupUser(userName: string): string {
  return userName.trim().replace(/^@/, "").toLowerCase();
}

function findGroupKey(
  groups: Record<string, string[]>,
  groupName: string,
): string | undefined {
  const wanted = groupName.trim().toLowerCase();
  return Object.keys(groups).find((name) => name.toLowerCase() === wanted);
}

export async function listUserGroups(
  tenantId?: string,
): Promise<Record<string, string[]>> {
  const data = await readAutomationVariables(tenantId);
  return structuredClone(data.groups ?? {});
}

export async function addUserToGroup(
  userName: string,
  groupName: string,
  tenantId?: string,
): Promise<boolean> {
  const user = normalizeGroupUser(userName);
  const group = groupName.trim();
  if (!user || !group) return false;
  const data = await readAutomationVariables(tenantId);
  data.groups = data.groups ?? {};
  const key = findGroupKey(data.groups, group) ?? group;
  const members = data.groups[key] ?? [];
  if (members.includes(user)) return true;
  data.groups[key] = [...members, user];
  await replaceAutomationVariables(data, tenantId);
  return true;
}

export async function removeUserFromGroup(
  userName: string,
  groupName: string,
  tenantId?: string,
): Promise<boolean> {
  const user = normalizeGroupUser(userName);
  const group = groupName.trim();
  if (!user || !group) return false;
  const data = await readAutomationVariables(tenantId);
  data.groups = data.groups ?? {};
  const key = findGroupKey(data.groups, group);
  if (!key) return true;
  const members = (data.groups[key] ?? []).filter((member) => member !== user);
  if (members.length) data.groups[key] = members;
  else delete data.groups[key];
  await replaceAutomationVariables(data, tenantId);
  return true;
}

export async function userInGroup(
  userName: string,
  groupName: string,
  tenantId?: string,
): Promise<boolean> {
  const user = normalizeGroupUser(userName);
  const group = groupName.trim();
  if (!user || !group) return false;
  const groups = await listUserGroups(tenantId);
  const key = findGroupKey(groups, group);
  return key ? (groups[key] ?? []).includes(user) : false;
}

/**
 * Tenant-scoped virtual text files (donor Streamer.bot Write/Read File
 * parity). The donor wrote real files on the streamer's PC; Apollo is a
 * shared server, so a donor path like `C:\\logs\\deaths.txt` becomes a
 * normalized relative key inside the tenant's own variables row — never a
 * server filesystem path, never another tenant's data. Content survives
 * redeploys with the rest of the engine state and is capped per file.
 */
export function normalizeAutomationFilePath(filePath: string): string {
  const parts = filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^[a-zA-Z]:/, "")
    .split("/")
    .filter((part) => part && part !== "." && part !== "..");
  return parts.join("/");
}

export async function writeAutomationFile(
  filePath: string,
  text: string,
  append: boolean,
  tenantId?: string,
): Promise<boolean> {
  const key = normalizeAutomationFilePath(filePath);
  if (!key) return false;
  const data = await readAutomationVariables(tenantId);
  data.files = data.files ?? {};
  const existing = append ? (data.files[key] ?? "") : "";
  const separator = existing && !existing.endsWith("\n") ? "\n" : "";
  const next = existing + separator + text;
  if (next.length > MAX_AUTOMATION_FILE_CHARS) return false;
  data.files[key] = next;
  await replaceAutomationVariables(data, tenantId);
  return true;
}

export async function readAutomationFile(
  filePath: string,
  tenantId?: string,
): Promise<string | undefined> {
  const key = normalizeAutomationFilePath(filePath);
  if (!key) return undefined;
  const data = await readAutomationVariables(tenantId);
  return data.files?.[key];
}
