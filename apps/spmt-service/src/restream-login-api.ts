import type { IncomingMessage, ServerResponse } from "node:http";
import { AuthDeniedError, type AuthService } from "@spmt/auth-core";
import type { ControlService } from "@spmt/control-core";
import { ProviderGrantError, type ProviderCredentialWriteV1, type SqliteProviderCredentialAuthority } from "@spmt/provider-grants-core";

// The Lounge keeper template sign-in card (owner design, MT 2026-12-26).
//
// A signed-in tenant owner fills the card once; this route stores exactly
// the three values the keeper's login routine consumes (Restream email,
// password, optional authenticator secret) as one record in the provider
// credential authority, and the Node 3 keeper fetches them at start through
// POST /v1/provider-grants/keeper-login (apps/spmt-service/src/index.ts).
// Submitted values are never logged, never returned, and never included in
// an error message; responses carry the projection only.
//
// The record shape obeys the store's real contract
// (packages/provider-grants-core/src/credential-authority.ts):
// - the password rides the sealed accessToken slot — the one secret every
//   read path in the store can return;
// - the authenticator secret rides the sealed refreshToken slot — sealed at
//   rest, inert under refreshMode "replace-only" (no refresh adapter ever
//   runs for it), and readable only through resolveLoginSecrets, which the
//   keeper-login endpoint alone calls;
// - expiresAt is far-future on purpose: a password has no natural expiry,
//   and resolve() returns nothing for an expired replace-only record, so
//   re-filling the card is the renewal;
// - replacement passes the current revision as expectedRevision, because
//   the store denies an unfenced replace.

const ROOT = "/v1/identity/restream-login";
const PROVIDER = "restream" as const;
const SCOPES = ["restream:login"];
const ALLOWED_APP_IDS = ["restream-control"];
const ALLOWED_CAPABILITIES = ["restream-login"];
const EXPIRES_IN_MS = 10 * 365 * 24 * 60 * 60 * 1000;

// The store's own validators, mirrored so the card fails fast with bounded
// errors instead of surfacing store internals (identifier, credentialSecret).
const IDENTIFIER = /^[A-Za-z0-9._:@/-]{1,200}$/;
const BASE32_BODY = /^[A-Z2-7]+$/;

class CardSubmissionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "CardSubmissionError";
  }
}

function boundedSecret(value: unknown, field: string): string {
  // Mirrors credentialSecret(): a string of 8..8192 characters. The value
  // itself never appears in the error.
  if (typeof value !== "string" || value.length < 8 || value.length > 8192) {
    throw new CardSubmissionError(400, "invalid", `The ${field} does not meet the length requirements`);
  }
  return value;
}

function normalizeEmail(value: unknown): string {
  // loginConfigFromEnv trims the email; the store additionally requires the
  // identifier shape for providerUserId.
  const email = typeof value === "string" ? value.trim() : "";
  if (!email.includes("@") || !IDENTIFIER.test(email)) {
    throw new CardSubmissionError(400, "invalid", "The Restream account email is not a usable account identifier");
  }
  return email;
}

function normalizeTotpSecret(value: unknown): string | null {
  // Optional. totp.js base32Decode() uppercases and strips [\s=-] before
  // validating against the base32 alphabet, so the normalized form stored
  // here computes identical codes.
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const normalized = String(value).toUpperCase().replace(/[\s=-]+/g, "");
  if (!BASE32_BODY.test(normalized)) {
    throw new CardSubmissionError(400, "invalid", "The authenticator secret is not valid base32");
  }
  return boundedSecret(normalized, "authenticator secret");
}

function buildRestreamCredentialWrite(input: { tenantId: string; email: string; password: string; totpSecret: string | null; existingRevision?: number; now: Date }): ProviderCredentialWriteV1 {
  if (!IDENTIFIER.test(input.tenantId)) {
    throw new CardSubmissionError(400, "invalid", "The tenant identifier is invalid");
  }
  const write: ProviderCredentialWriteV1 = {
    schemaVersion: 1,
    tenantId: input.tenantId,
    provider: PROVIDER,
    providerUserId: input.email,
    accessToken: input.password,
    refreshMode: "replace-only",
    metadata: {
      credentialKind: "restream-login",
      // Plaintext projection metadata: a flag only, never the secret.
      totpSecret: input.totpSecret ? "configured" : "absent",
    },
    scopes: [...SCOPES],
    expiresAt: new Date(input.now.getTime() + EXPIRES_IN_MS).toISOString(),
    allowedAppIds: [...ALLOWED_APP_IDS],
    allowedCapabilities: [...ALLOWED_CAPABILITIES],
    ...(input.totpSecret ? { refreshToken: input.totpSecret } : {}),
    ...(input.existingRevision !== undefined ? { expectedRevision: input.existingRevision } : {}),
  };
  return write;
}

function json(res: ServerResponse, status: number, value: unknown): boolean {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
  return true;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > 64 * 1024) throw new CardSubmissionError(400, "invalid", "The card submission is too large");
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    throw new CardSubmissionError(400, "invalid", "The card submission is not valid JSON");
  }
}

export class RestreamLoginApi {
  constructor(private readonly options: {
    auth: AuthService;
    control: ControlService;
    credentials?: SqliteProviderCredentialAuthority;
    accessToken(req: IncomingMessage): string | undefined;
  }) {}

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== ROOT) return false;
    try {
      const token = this.options.accessToken(req);
      if (!token) return json(res, 401, { message: "Sign in to manage the Restream sign-in" });
      const tenant = String(req.headers["x-spmt-tenant"] ?? url.searchParams.get("tenantId") ?? "");
      if (!tenant) throw new CardSubmissionError(400, "invalid", "Choose a workspace");
      const principal = this.options.auth.authorize(token, req.method === "GET" ? "identity:read" : "identity:write", tenant);
      if (principal.actorType !== "user") throw new AuthDeniedError("Use your signed-in account");
      const workspace = this.options.control.getTenant(tenant);
      if (workspace.status !== "active" || workspace.ownerUserId !== principal.actorId) {
        throw new AuthDeniedError("Only the active workspace owner can manage its Restream sign-in");
      }
      const authority = this.options.credentials;
      if (!authority) return json(res, 503, { error: "provider_grants_unavailable", message: "The provider credential store is not configured on this node" });
      if (req.method === "GET") {
        const record = authority.list(tenant).find((entry) => entry.provider === PROVIDER);
        if (!record) return json(res, 200, { configured: false, provider: PROVIDER });
        return json(res, 200, {
          configured: record.state === "ready",
          provider: PROVIDER,
          providerUserId: record.providerUserId,
          state: record.state,
          revision: record.revision,
          totpSecret: record.metadata.totpSecret === "configured" ? "configured" : "absent",
        });
      }
      if (req.method !== "POST") return json(res, 405, { message: "Use GET or POST" });
      const body = await readJson(req);
      const email = normalizeEmail(body.email);
      // Verbatim: loginConfigFromEnv does not trim the password, and the
      // store's credentialSecret bound is the only shaping applied.
      const password = boundedSecret(body.password, "password");
      const totpSecret = normalizeTotpSecret(body.totpSecret);
      let existing;
      let projection;
      try {
        // get() validates the provider name too, so it belongs inside the
        // same bounded mapping as put().
        existing = authority.get(tenant, PROVIDER, email);
        const write = buildRestreamCredentialWrite({
          tenantId: tenant,
          email,
          password,
          totpSecret,
          ...(existing ? { existingRevision: existing.revision } : {}),
          now: new Date(),
        });
        projection = authority.put(write);
      } catch (error) {
        if (error instanceof CardSubmissionError) throw error;
        // ProviderGrantError carries a bounded code and a value-free
        // message; map it the way the grants routes do.
        const code = error instanceof ProviderGrantError ? error.code : "unavailable";
        const status = code === "denied" ? 409 : code === "invalid" ? 400 : 503;
        throw new CardSubmissionError(status, code, "The Restream sign-in could not be saved");
      }
      return json(res, existing ? 200 : 201, {
        ok: true,
        provider: PROVIDER,
        providerUserId: projection.providerUserId,
        state: projection.state,
        revision: projection.revision,
        totpSecret: totpSecret ? "configured" : "absent",
      });
    } catch (error) {
      if (error instanceof CardSubmissionError) return json(res, error.status, { error: error.code, message: error.message });
      if (error instanceof AuthDeniedError) return json(res, 403, { error: "forbidden", message: error.message });
      if (error instanceof ProviderGrantError) return json(res, error.code === "unavailable" ? 503 : error.code === "denied" ? 403 : 400, { error: error.code, message: error.message });
      return json(res, 403, { error: "forbidden" });
    }
  }
}
