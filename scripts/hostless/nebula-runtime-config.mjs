export function mergeNebulaRuntimeConfig(saved, discovered) {
  if (!saved || saved.schemaVersion !== 1 || !Array.isArray(saved.tenants)) {
    throw new Error("NEBULA_ARCADE_RUNTIME_CONFIG_JSON must be a version 1 tenant configuration.");
  }
  if (!discovered || discovered.schemaVersion !== 1 || !Array.isArray(discovered.tenants)) {
    throw new Error("Discovered Chat Gateway connections are not a version 1 tenant configuration.");
  }
  const tenants = new Map(saved.tenants.map((tenant) => [tenant.tenantId, {
    ...tenant,
    channels: Array.isArray(tenant.channels) ? [...tenant.channels] : [],
  }]));
  for (const incoming of discovered.tenants) {
    if (!incoming || typeof incoming.tenantId !== "string" || !Array.isArray(incoming.channels)) continue;
    let tenant = tenants.get(incoming.tenantId);
    if (!tenant) {
      tenant = { ...incoming, channels: [] };
      tenants.set(incoming.tenantId, tenant);
    }
    const byKey = new Map(tenant.channels.map((channel) =>
      [[channel.provider, channel.connectionId, channel.channelId].join("\\0"), channel]));
    for (const channel of incoming.channels) {
      const key = [channel.provider, channel.connectionId, channel.channelId].join("\\0");
      const existing = byKey.get(key);
      if (!existing) {
        tenant.channels.push(channel);
        byKey.set(key, channel);
      } else {
        // Fill only missing Discord-forward fields; saved settings still win.
        if (existing.guildWide === undefined && channel.guildWide !== undefined) existing.guildWide = channel.guildWide;
        if (existing.dashboardChannelId === undefined && channel.dashboardChannelId !== undefined) existing.dashboardChannelId = channel.dashboardChannelId;
      }
    }
  }
  return {
    schemaVersion: 1,
    revision: "hostless-chat-gateway-connection-registry-v3",
    tenants: [...tenants.values()],
  };
}


/**
 * Resolve the public Nebula front door before provider OAuth discovery finishes.
 * A live provider connection may be registered dynamically after Chat Gateway
 * starts; the web server still needs the existing system tenant/channel so the
 * UI and health route can come up immediately.
 */
export function resolveNebulaServerTarget(config, fallbackTenantId, fallbackChannelId) {
  if (!config || config.schemaVersion !== 1 || !Array.isArray(config.tenants)) {
    throw new Error("Nebula server target requires a version 1 tenant configuration.");
  }
  const tenant = config.tenants.find(item => item.tenantId === fallbackTenantId) ??
    config.tenants.find(item => Array.isArray(item.channels) &&
      item.channels.some(channel => channel.provider === "twitch" && channel.channelId === fallbackChannelId)) ??
    config.tenants.find(item => Array.isArray(item.channels) &&
      item.channels.some(channel => channel.provider === "twitch"));
  const channel = tenant?.channels?.find(item => item.provider === "twitch" && item.channelId === fallbackChannelId) ??
    tenant?.channels?.find(item => item.provider === "twitch");
  if (tenant && channel) return { tenantId: tenant.tenantId, channelId: channel.channelId };
  // Discord-forward: no Twitch connection needed. The public server keys
  // game state by stateChannelId, which the shared Discord channel shares
  // with Twitch when it joins, so Discord-only still serves the same state.
  const discordTenant = config.tenants.find(item => item.tenantId === fallbackTenantId &&
      Array.isArray(item.channels) && item.channels.some(channel => channel.provider === "discord")) ??
    config.tenants.find(item => Array.isArray(item.channels) &&
      item.channels.some(channel => channel.provider === "discord"));
  const discordChannel = discordTenant?.channels?.find(item => item.provider === "discord");
  if (discordTenant && discordChannel) {
    return { tenantId: discordTenant.tenantId, channelId: discordChannel.stateChannelId || discordChannel.channelId };
  }
  if (typeof fallbackTenantId === "string" && fallbackTenantId.trim() &&
      typeof fallbackChannelId === "string" && fallbackChannelId.trim()) {
    return { tenantId: fallbackTenantId, channelId: fallbackChannelId };
  }
  return undefined;
}
