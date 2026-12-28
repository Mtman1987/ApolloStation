/**
 * Discord provider role/permission workflows ported from the donor
 * DiscordStreamHub (`discord-server-permissions`, `discord-guild-access`,
 * `discord-member-access`). Pure functions over server-owned Discord
 * records only: never pass roles or privilege flags from an incoming
 * request into these helpers.
 */

export interface DshGuildAccessV1 { canManage: boolean; canInstall: boolean }

/** Donor `guildAccess`: owners and Administrator/Manage-Guild can install;
 *  kick/ban/manage-channels/manage-roles/moderate-members can manage. */
export function dshGuildAccess(guild: { owner?: boolean; permissions?: string }): DshGuildAccessV1 {
  const permissions = permissionBits(guild.permissions);
  const canInstall = guild.owner === true || (permissions & (8n | 32n)) !== 0n;
  const canManage = canInstall
    || (permissions & (2n | 4n | 8192n | 268435456n | 1099511627776n)) !== 0n;
  return { canManage, canInstall };
}

/**
 * Donor `botInstallUrl`, except Apollo deliberately keeps its scoped
 * permission set instead of the donor's Administrator grant. A guild id
 * preselects that exact server and locks the picker, as in the donor.
 */
export const DSH_BOT_INSTALL_PERMISSIONS = (93184n | (1n << 33n)).toString();
export function dshBotInstallUrl(clientId: string, guildId?: string, permissions = DSH_BOT_INSTALL_PERMISSIONS): string {
  if (!/^\d{5,30}$/.test(clientId)) throw new Error("A Discord application client id is required");
  if (guildId !== undefined && !/^\d{5,30}$/.test(guildId)) throw new Error("A Discord guild id is required");
  const url = new URL("https://discord.com/oauth2/authorize");
  url.search = new URLSearchParams({
    client_id: clientId, scope: "bot applications.commands", integration_type: "0", permissions,
  }).toString();
  if (guildId) { url.searchParams.set("guild_id", guildId); url.searchParams.set("disable_guild_select", "true"); }
  return url.toString();
}

type GuildLike = { id?: unknown; owner_id?: unknown; roles?: Array<{ id?: unknown; permissions?: unknown }> };
type MemberLike = { user?: { id?: unknown }; roles?: unknown };
type ChannelLike = { permission_overwrites?: Array<{ id?: unknown; type?: unknown; allow?: unknown; deny?: unknown }> };

/** Donor `memberPermissions`: @everyone plus held roles; owner short-circuits. */
export function dshMemberPermissions(guild: GuildLike, member: MemberLike): bigint {
  const userId = String(member.user?.id ?? "");
  if (userId && String(guild.owner_id ?? "") === userId) return 8n;
  const held = new Set([String(guild.id ?? ""), ...stringList(member.roles)]);
  let bits = 0n;
  for (const role of guild.roles ?? []) {
    if (held.has(String(role.id ?? ""))) bits |= permissionBits(role.permissions);
  }
  return bits;
}

/** Donor `channelPermissions`: @everyone overwrite, then role overwrites
 *  (deny/allow aggregated), then the member overwrite. Administrator wins. */
export function dshChannelPermissions(guild: GuildLike, member: MemberLike, channel: ChannelLike): bigint {
  let bits = dshMemberPermissions(guild, member);
  if ((bits & 8n) !== 0n) return bits;
  const guildId = String(guild.id ?? "");
  const overwrites = channel.permission_overwrites ?? [];
  const everyone = overwrites.find((item) => String(item.id ?? "") === guildId);
  if (everyone) bits = (bits & ~permissionBits(everyone.deny)) | permissionBits(everyone.allow);
  const held = new Set(stringList(member.roles));
  let deny = 0n, allow = 0n;
  for (const overwrite of overwrites) {
    if (Number(overwrite.type) === 0 && String(overwrite.id ?? "") !== guildId && held.has(String(overwrite.id ?? ""))) {
      deny |= permissionBits(overwrite.deny); allow |= permissionBits(overwrite.allow);
    }
  }
  bits = (bits & ~deny) | allow;
  const userId = String(member.user?.id ?? "");
  const personal = overwrites.find((item) => Number(item.type) === 1 && String(item.id ?? "") === userId);
  return personal ? (bits & ~permissionBits(personal.deny)) | permissionBits(personal.allow) : bits;
}

export interface DshDiscordMemberAccessV1 {
  isOwner: boolean; isAdmin: boolean; isMod: boolean;
  matchedBy: "discord-owner" | "discord-admin" | "discord-mod" | null;
  actorRole: "owner" | "admin" | "moderator" | "member";
}

/** Donor `getDiscordMemberAccess`: configured admin/mod role ids or names
 *  (case-insensitive) from the server-owned record, plus the bot-action
 *  actor role Apollo's adapter already speaks. */
export function dshDiscordMemberAccess(input: {
  userId: string; ownerDiscordId: string;
  server: Record<string, unknown>; member: Record<string, unknown>;
}): DshDiscordMemberAccessV1 {
  const { userId, ownerDiscordId, server, member } = input;
  const roles = [...stringList(member.roles), ...stringList(member.roleNames)].map((role) => role.toLowerCase());
  const configured = (value: unknown) => stringList(value).map((role) => role.toLowerCase());
  const isOwner = Boolean(userId && (userId === ownerDiscordId || userId === String(server.ownerId || "")));
  const isAdmin = isOwner || member.isAdmin === true || roles.some((role) => configured(server.adminRoles).includes(role));
  const isMod = isAdmin || member.isMod === true || roles.some((role) => configured(server.modRoles).includes(role));
  return {
    isOwner, isAdmin, isMod,
    matchedBy: isOwner ? "discord-owner" : isAdmin ? "discord-admin" : isMod ? "discord-mod" : null,
    actorRole: isOwner ? "owner" : isAdmin ? "admin" : isMod ? "moderator" : "member",
  };
}

/** Shared public-source check previously duplicated in forum forwarding and
 *  web controls: @everyone must retain View Channel and no overwrite may
 *  deny it. Semantics unchanged from both copies. */
export function isPublicDshForumSource(guild: any, channel: any): boolean {
  try {
    if (!guild?.id || channel?.guild_id !== guild.id || ![0, 2, 5, 13].includes(Number(channel.type))
      || !Array.isArray(guild.roles) || !Array.isArray(channel.permission_overwrites)) return false;
    const everyone = guild.roles.find((role: any) => role.id === guild.id);
    if (!everyone) return false;
    const view = 1024n;
    let permissions = BigInt(everyone.permissions);
    const own = channel.permission_overwrites.find((item: any) => item.id === guild.id && Number(item.type) === 0);
    if (own) permissions = (permissions & ~BigInt(own.deny)) | BigInt(own.allow);
    if ((permissions & view) === 0n) return false;
    return !channel.permission_overwrites.some((item: any) => item.id !== guild.id && (BigInt(item.deny) & view) !== 0n);
  } catch { return false; }
}

function permissionBits(value: unknown): bigint {
  try { return BigInt(String(value ?? "0")); } catch { return 0n; }
}
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : [];
}
