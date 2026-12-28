/**
 * Tenant migration/restore helpers ported from the donor DiscordStreamHub
 * (`tenant-utils`, `tenant-registry`). They let Apollo read donor-shaped
 * tenant records during migration without restoring a private DSH
 * authority: SPMT wallet values always win over legacy points.
 */

export interface DshServerBrandingV1 {
  serverName: string;
  communityMemberName: string;
  communityMemberNamePlural: string;
}

export const DSH_SPACE_MOUNTAIN_DEFAULTS: DshServerBrandingV1 = {
  serverName: "Space Mountain",
  communityMemberName: "Mountaineer",
  communityMemberNamePlural: "Mountaineers",
};

function textValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Donor `resolveServerBranding`: configured branding document first, then
 *  legacy root fields, then the primary-guild default, then the tenant id
 *  itself — never label every migrated tenant "Space Mountain". */
export function resolveDshServerBranding(
  serverId: string,
  serverData: Record<string, unknown> = {},
  brandingData: Record<string, unknown> = {},
  defaultServerName = "",
): DshServerBrandingV1 {
  const rootServerName = textValue(serverData.serverName)
    || textValue(serverData.name)
    || textValue(serverData.twitchChannel);
  return {
    serverName: textValue(brandingData.serverName)
      || rootServerName
      || textValue(defaultServerName)
      || textValue(serverId)
      || DSH_SPACE_MOUNTAIN_DEFAULTS.serverName,
    communityMemberName: textValue(brandingData.communityMemberName)
      || DSH_SPACE_MOUNTAIN_DEFAULTS.communityMemberName,
    communityMemberNamePlural: textValue(brandingData.communityMemberNamePlural)
      || DSH_SPACE_MOUNTAIN_DEFAULTS.communityMemberNamePlural,
  };
}

/** Donor `discoverDirectChildIds`: tenants that exist only as nested
 *  records (points/activity) still surface during migration discovery. */
export function discoverDshDirectChildIds(
  collectionPath: string,
  documentPaths: Iterable<string>,
): string[] {
  const normalizedCollection = collectionPath.split("/").filter(Boolean).join("/");
  const prefix = normalizedCollection ? `${normalizedCollection}/` : "";
  if (!prefix) return [];
  const ids = new Set<string>();
  for (const path of documentPaths) {
    const normalizedPath = String(path || "").split("/").filter(Boolean).join("/");
    if (!normalizedPath.startsWith(prefix)) continue;
    const childId = normalizedPath.slice(prefix.length).split("/")[0]?.trim();
    if (childId) ids.add(childId);
  }
  return [...ids].sort();
}

export interface DshResolvedTenantBalanceV1 {
  currentPoints: number; lifetimePoints: number; rank: number | null;
  source: "spmt" | "legacy";
}

/** Donor `resolveTenantBalance`: a canonical SPMT wallet overrides stale
 *  legacy points/rank; legacy values are only a restore fallback. */
export function resolveDshTenantBalance(
  canonical: { currentPoints: number; lifetimePoints: number; rank: number | null } | null,
  legacyPoints: number,
  legacyRank: number | null,
): DshResolvedTenantBalanceV1 {
  if (canonical) {
    return {
      currentPoints: Number(canonical.currentPoints || 0),
      lifetimePoints: Number(canonical.lifetimePoints || 0),
      rank: canonical.rank,
      source: "spmt",
    };
  }
  const points = Number(legacyPoints || 0);
  return { currentPoints: points, lifetimePoints: points, rank: legacyRank, source: "legacy" };
}

export interface DshTenantDescriptorV1 { id: string; branding: DshServerBrandingV1 }

/** Donor `listTenantDescriptors`, storage-agnostic: discovered ids plus the
 *  current tenant, sorted, each resolved through the caller's branding
 *  lookup (donor server/branding documents, Apollo tenant config, ...). */
export async function listDshTenantDescriptors(
  discoveredIds: Iterable<string>,
  currentServerId: string | undefined,
  brandingFor: (id: string) => Promise<DshServerBrandingV1> | DshServerBrandingV1,
): Promise<DshTenantDescriptorV1[]> {
  const ids = new Set([...discoveredIds].map((id) => String(id).trim()).filter(Boolean));
  const current = String(currentServerId || "").trim();
  if (current) ids.add(current);
  return Promise.all([...ids].sort().map(async (id) => ({ id, branding: await brandingFor(id) })));
}
