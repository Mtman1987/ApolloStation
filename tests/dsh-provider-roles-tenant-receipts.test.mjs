import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dshGuildAccess, dshBotInstallUrl, dshMemberPermissions, dshChannelPermissions,
  dshDiscordMemberAccess, isPublicDshForumSource,
} from "../apps/discord-stream-hub/dist/guild-roles.js";
import {
  resolveDshServerBranding, discoverDshDirectChildIds, resolveDshTenantBalance,
  listDshTenantDescriptors,
} from "../apps/discord-stream-hub/dist/tenant-migration.js";
import {
  DshBotActionAdapter, SqliteDshBotActionReceiptStore,
} from "../apps/discord-stream-hub/dist/bot-action-adapter.js";
import { DshPointsService } from "../apps/discord-stream-hub/dist/points.js";

test("guild access: owners/managers install, moderators manage, members neither", () => {
  assert.deepEqual(dshGuildAccess({ owner: true }), { canManage: true, canInstall: true });
  assert.deepEqual(dshGuildAccess({ permissions: "32" }), { canManage: true, canInstall: true });
  assert.deepEqual(dshGuildAccess({ permissions: "8192" }), { canManage: true, canInstall: false });
  assert.deepEqual(dshGuildAccess({ permissions: "1099511627776" }), { canManage: true, canInstall: false });
  assert.deepEqual(dshGuildAccess({ permissions: "1024" }), { canManage: false, canInstall: false });
  assert.deepEqual(dshGuildAccess({ permissions: "invalid" }), { canManage: false, canInstall: false });
});

test("bot install URL preselects the exact guild with scoped permissions", () => {
  const url = new URL(dshBotInstallUrl("1279582181768957963", "1136132698746921110"));
  assert.equal(url.searchParams.get("guild_id"), "1136132698746921110");
  assert.equal(url.searchParams.get("disable_guild_select"), "true");
  assert.equal(url.searchParams.get("scope"), "bot applications.commands");
  assert.equal(url.searchParams.get("integration_type"), "0");
  assert.notEqual(url.searchParams.get("permissions"), "8");
  assert.equal(new URL(dshBotInstallUrl("1279582181768957963")).searchParams.get("guild_id"), null);
});

test("member and channel permissions follow donor overwrite order", () => {
  const guild = { id: "100", owner_id: "999", roles: [
    { id: "100", permissions: "1024" }, { id: "200", permissions: "2048" }, { id: "300", permissions: "0" },
  ] };
  const member = { user: { id: "555" }, roles: ["200", "300"] };
  assert.equal(dshMemberPermissions(guild, member), 3072n);
  assert.equal(dshMemberPermissions(guild, { user: { id: "999" }, roles: [] }), 8n);
  const channel = { permission_overwrites: [
    { id: "100", type: 0, allow: "0", deny: "1024" },
    { id: "200", type: 0, allow: "1024", deny: "0" },
    { id: "555", type: 1, allow: "0", deny: "2048" },
  ] };
  assert.equal(dshChannelPermissions(guild, member, channel), 1024n);
  const adminGuild = { ...guild, roles: [{ id: "100", permissions: "8" }] };
  assert.equal(dshChannelPermissions(adminGuild, member, channel), 8n);
});

test("configured admin/mod roles map to bot-action actor roles", () => {
  const base = { userId: "222", ownerDiscordId: "111" };
  assert.equal(dshDiscordMemberAccess({ ...base, server: { ownerId: "222" }, member: {} }).actorRole, "owner");
  assert.equal(dshDiscordMemberAccess({ ...base, server: { adminRoles: ["Crew"] }, member: { roleNames: ["crew"] } }).actorRole, "admin");
  assert.equal(dshDiscordMemberAccess({ ...base, server: { modRoles: ["mod-role"] }, member: { roles: ["mod-role"] } }).actorRole, "moderator");
  assert.equal(dshDiscordMemberAccess({ ...base, server: { adminRoles: ["Crew"] }, member: {} }).actorRole, "member");
});

test("public forum source check is shared and unchanged", () => {
  const guild = { id: "100", roles: [{ id: "100", permissions: "1024" }] };
  assert.equal(isPublicDshForumSource(guild, { guild_id: "100", type: 0, permission_overwrites: [] }), true);
  assert.equal(isPublicDshForumSource(guild, { guild_id: "100", type: 0, permission_overwrites: [{ id: "200", type: 0, deny: "1024", allow: "0" }] }), false);
  assert.equal(isPublicDshForumSource(guild, { guild_id: "999", type: 0, permission_overwrites: [] }), false);
});

test("tenant migration: branding, nested discovery, canonical-over-legacy balance", async () => {
  assert.deepEqual(discoverDshDirectChildIds("servers", [
    "servers/root-tenant", "servers/points-only/leaderboard/user-1",
    "servers/activity-only/users/user-2", "other/ignored",
  ]), ["activity-only", "points-only", "root-tenant"]);
  assert.equal(resolveDshServerBranding("t1", { serverName: "Guild" }, { serverName: "Configured", communityMemberName: "Pilot" }).serverName, "Configured");
  assert.equal(resolveDshServerBranding("t2", { name: "Other Guild" }).serverName, "Other Guild");
  assert.equal(resolveDshServerBranding("t3").serverName, "t3");
  assert.equal(resolveDshServerBranding("primary", {}, {}, "Space Mountain").serverName, "Space Mountain");
  assert.deepEqual(resolveDshTenantBalance({ currentPoints: 75, lifetimePoints: 400, rank: 3 }, 250, 8),
    { currentPoints: 75, lifetimePoints: 400, rank: 3, source: "spmt" });
  assert.deepEqual(resolveDshTenantBalance(null, 250, 8),
    { currentPoints: 250, lifetimePoints: 250, rank: 8, source: "legacy" });
  const descriptors = await listDshTenantDescriptors(["b"], "a", (id) => resolveDshServerBranding(id, { name: `Guild ${id}` }));
  assert.deepEqual(descriptors.map((item) => [item.id, item.branding.serverName]), [["a", "Guild a"], ["b", "Guild b"]]);
});

test("tenant balances label tenants, restore legacy rows, and isolate failures", async () => {
  const wallets = {
    "tenant-a": { spendableXp: 25, currentXp: 25, lifetimeXp: 100, totalXp: 100, rank: 3, level: 2 },
    "tenant-b": { spendableXp: 60, currentXp: 60, lifetimeXp: 200, totalXp: 200, rank: 1, level: 4 },
  };
  const client = { async getXpWallet(tenantId) {
    if (!wallets[tenantId]) throw new Error("unknown tenant");
    return wallets[tenantId];
  } };
  const service = new DshPointsService(client, "tenant-a");
  const balances = await service.getTenantBalances(
    ["tenant-b", "tenant-legacy", "tenant-gone"], "user-a", "tenant-a",
    { descriptors: [{ id: "tenant-b", branding: resolveDshServerBranding("tenant-b", { name: "Bee Guild" }) }],
      legacy: { "tenant-legacy": { points: 40, rank: 7 }, "tenant-b": { points: 999, rank: 9 } } },
  );
  assert.deepEqual(balances.map((item) => item.tenantId), ["tenant-a", "tenant-b", "tenant-legacy"]);
  assert.equal(balances[1].tenantName, "Bee Guild");
  assert.equal(balances[1].lifetimeXp, 200);
  assert.equal(balances[1].source, "spmt");
  assert.deepEqual([balances[2].currentXp, balances[2].rank, balances[2].source], [40, 7, "legacy"]);
  await assert.rejects(() => new DshPointsService(client, "tenant-gone").getTenantBalances([], "user-a"), /unknown tenant/);
});

function fakeOperations(calls) {
  const op = (name) => async () => { calls.push(name); return { text: name, count: calls.length }; };
  return {
    readShoutouts: op("readShoutouts"), postShoutout: op("postShoutout"),
    readCalendar: op("readCalendar"), createCalendarEntry: op("createCalendarEntry"),
    deployCalendar: op("deployCalendar"), refreshCalendar: op("refreshCalendar"),
    readApplications: op("readApplications"), deployApplications: op("deployApplications"),
    decideApplication: op("decideApplication"), deleteMessage: op("deleteMessage"),
  };
}

test("bot-action receipts dedupe mutating retries durably, never reads", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "dsh-receipts-")), "dsh.sqlite");
  const calls = [];
  const request = { action: "dsh.message.delete", tenantId: "t1", actorUserId: "u1", actorRole: "admin",
    args: { channelId: "100", messageId: "200" }, idempotencyKey: "delete-1" };
  const first = new SqliteDshBotActionReceiptStore(path);
  const adapter = new DshBotActionAdapter(fakeOperations(calls), first);
  assert.deepEqual(await adapter.execute(request), { text: "deleteMessage", count: 1, duplicate: false });
  assert.deepEqual(await adapter.execute(request), { text: "deleteMessage", count: 1, duplicate: true });
  await assert.rejects(() => adapter.execute({ ...request, args: { channelId: "100", messageId: "201" } }),
    /receipt belongs to another request/);
  const read = { action: "dsh.calendar.read", tenantId: "t1", actorUserId: "u1", actorRole: "member", args: {}, idempotencyKey: "read-1" };
  await adapter.execute(read); await adapter.execute(read);
  assert.deepEqual(calls, ["deleteMessage", "readCalendar", "readCalendar"]);
  first.close();
  const reopened = new SqliteDshBotActionReceiptStore(path);
  assert.equal((await new DshBotActionAdapter(fakeOperations(calls), reopened).execute(request)).duplicate, true);
  assert.equal(calls.length, 3);
  reopened.close();
});

test("failed bot actions release their receipt so a retry can run", async () => {
  let attempts = 0;
  const operations = fakeOperations([]);
  operations.deployCalendar = async () => { attempts++; if (attempts === 1) throw new Error("Discord unavailable"); return { text: "deployed" }; };
  const adapter = new DshBotActionAdapter(operations);
  const request = { action: "dsh.calendar.deploy", tenantId: "t1", actorUserId: "u1", actorRole: "admin",
    args: { channelId: "100" }, idempotencyKey: "deploy-1" };
  await assert.rejects(() => adapter.execute(request), /Discord unavailable/);
  assert.deepEqual(await adapter.execute(request), { text: "deployed", duplicate: false });
  assert.equal((await adapter.execute(request)).duplicate, true);
  assert.equal(attempts, 2);
});
