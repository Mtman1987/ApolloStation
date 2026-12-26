import type { SpmtClient } from "./index.js";

export type SpmtProviderIdentityKindV1 = "discord" | "twitch" | "youtube";
export interface SpmtCommunityIdentityV1 { userId: string; username: string; displayName: string; providers: Array<{provider: "discord" | "twitch"; providerUserId: string}>; }
export function listCommunityIdentities(client: SpmtClient, tenantId: string, afterUserId = "") {
  return client.request<{schemaVersion: 1; tenantId: string; members: SpmtCommunityIdentityV1[]; nextAfterUserId: string | null}>(`/v1/identity/community-members?${new URLSearchParams({afterUserId, limit: "200"})}`, {tenantId});
}
export interface SpmtProviderIdentityProfileV1 {
  userId: string;
  username: string;
  displayName: string;
  tenantIds: string[];
  createdAt: string;
  updatedAt: string;
}
export interface SpmtProviderIdentityResultV1 {
  provider: SpmtProviderIdentityKindV1;
  providerUserId: string;
  userId: string;
  profile: SpmtProviderIdentityProfileV1;
  tenantRole?: "owner" | "member" | null;
  credentialState: "setup-required" | "password-set";
  createdUser: boolean;
  linkedProvider: boolean;
  recoveredRevokedLink: boolean;
}

export function resolveProviderIdentity(client: SpmtClient, tenantId: string, provider: SpmtProviderIdentityKindV1, providerUserId: string) {
  const params = new URLSearchParams({ provider, providerUserId });
  return client.request<SpmtProviderIdentityResultV1>(`/v1/identity/provider?${params}`, { tenantId });
}

export function grandfatherProviderIdentity(client: SpmtClient, tenantId: string, input: {
  provider: Exclude<SpmtProviderIdentityKindV1,"youtube">;
  providerUserId: string;
  providerUsername?: string;
  username?: string;
  displayName?: string;
}) {
  return client.request<SpmtProviderIdentityResultV1>("/v1/identity/provider/grandfather", {
    method: "POST",
    tenantId,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

// The Lounge keeper template sign-in card (owner design, MT 2026-12-26).
// The route's responses are projections only: state, the account email,
// the revision, and whether an authenticator secret is configured. Secret
// material is never returned, so nothing here can render it.
export interface SpmtRestreamLoginStateV1 {
  configured: boolean;
  provider: "restream";
  providerUserId?: string;
  state?: string;
  revision?: number;
  totpSecret?: "configured" | "absent";
}

export interface SpmtRestreamLoginSavedV1 {
  ok: true;
  provider: "restream";
  providerUserId: string;
  state: string;
  revision: number;
  totpSecret: "configured" | "absent";
}

export function getRestreamLogin(client: SpmtClient, tenantId: string) {
  return client.request<SpmtRestreamLoginStateV1>("/v1/identity/restream-login", { tenantId });
}

export function saveRestreamLogin(client: SpmtClient, tenantId: string, input: {
  email: string;
  password: string;
  totpSecret?: string;
}) {
  return client.request<SpmtRestreamLoginSavedV1>("/v1/identity/restream-login", {
    method: "POST",
    tenantId,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}
