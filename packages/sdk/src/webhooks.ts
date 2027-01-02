import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Receiver-side verification for signed SPMT developer webhooks.
 *
 * Node-only subpath (`@spmt/sdk/webhooks`) so browser bundles importing the
 * main SDK entry never pull in node:crypto. The signing value is the one
 * returned once by createWebhook; keep it server-side and verify against the
 * exact raw request body bytes, never a re-serialized object. Delivery is
 * at-least-once: deduplicate on the verified event id.
 */
export interface SpmtWebhookEventV1 {
  id: string;
  type: string;
  tenantId: string;
  payload: Record<string, unknown>;
}

export interface VerifySpmtWebhookInputV1 {
  signingSecret: string;
  /** Header names are matched case-insensitively; values may be arrays. */
  headers: Record<string, string | string[] | undefined>;
  /** Exact raw request body as received. */
  rawBody: string;
  /** Defaults to the current time; injectable for tests and clock review. */
  now?: string | Date;
  /** Maximum accepted clock distance from the delivery timestamp. Default 300. */
  toleranceSeconds?: number;
}

export interface VerifiedSpmtWebhookV1 {
  webhookId: string;
  eventId: string;
  timestamp: string;
  event: SpmtWebhookEventV1;
}

export class SpmtWebhookVerificationError extends Error {
  constructor(message: string) { super(message); this.name = "SpmtWebhookVerificationError"; }
}

function header(headers: VerifySpmtWebhookInputV1["headers"], name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

export function verifySpmtWebhook(input: VerifySpmtWebhookInputV1): VerifiedSpmtWebhookV1 {
  if (!input.signingSecret) throw new SpmtWebhookVerificationError("Missing webhook signing value");
  const webhookId = header(input.headers, "x-spmt-webhook-id");
  const eventId = header(input.headers, "x-spmt-event-id");
  const timestamp = header(input.headers, "x-spmt-timestamp");
  const signature = header(input.headers, "x-spmt-signature");
  if (!webhookId || !eventId || !timestamp || !signature) {
    throw new SpmtWebhookVerificationError("Missing SPMT webhook signature headers");
  }
  const deliveredAt = Date.parse(timestamp);
  if (!Number.isFinite(deliveredAt)) throw new SpmtWebhookVerificationError("Invalid SPMT webhook timestamp");
  const now = input.now === undefined ? Date.now() : new Date(input.now).getTime();
  const toleranceMs = (input.toleranceSeconds ?? 300) * 1000;
  if (!Number.isFinite(now) || Math.abs(now - deliveredAt) > toleranceMs) {
    throw new SpmtWebhookVerificationError("Stale SPMT webhook timestamp outside tolerance");
  }
  const expected = `sha256=${createHmac("sha256", input.signingSecret).update(`${timestamp}.${eventId}.${input.rawBody}`).digest("hex")}`;
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    throw new SpmtWebhookVerificationError("Invalid SPMT webhook signature");
  }
  let event: unknown;
  try { event = JSON.parse(input.rawBody); } catch { throw new SpmtWebhookVerificationError("SPMT webhook body is not valid JSON"); }
  if (!event || typeof event !== "object") throw new SpmtWebhookVerificationError("SPMT webhook body is not an event object");
  const record = event as Record<string, unknown>;
  if (record.id !== eventId || typeof record.type !== "string" || typeof record.tenantId !== "string"
    || !record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) {
    throw new SpmtWebhookVerificationError("SPMT webhook body does not match its signed event headers");
  }
  return {
    webhookId, eventId, timestamp,
    event: { id: eventId, type: record.type, tenantId: record.tenantId, payload: record.payload as Record<string, unknown> },
  };
}
