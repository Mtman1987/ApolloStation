import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { assertBillingManifestV1, BILLING_PLAN_IDS, type BillingManifestV1, type BillingPlanIdV1 } from "@spmt/contracts";

/**
 * Shop/catalog surface, IMPROVE row: preserve product discovery, remove
 * fabricated order/capture behavior, accept only authenticated idempotent
 * provider events.
 *
 * The catalog is derived from the one canonical billing manifest; product
 * code must not duplicate prices. Checkout is available only where a real
 * external storefront URL has been configured for a paid plan. Without one
 * the catalog says so plainly instead of inventing an order flow.
 *
 * Entitlements change only from provider events whose HMAC signature over
 * the exact raw body verifies with the configured signing secret, whose
 * timestamp is fresh, whose amount and currency match the catalog, and
 * whose event id has not been processed with different bytes. This module
 * creates no credential and names no environment variable: which provider,
 * which storefront, and which signing-secret road are product decisions
 * that must be approved before a live route is wired.
 */

export interface ShopCatalogEntryV1 {
  planId: BillingPlanIdV1;
  name: string;
  monthlyPriceUsd: number;
  checkoutAvailable: boolean;
  checkoutUrl?: string;
  unavailableReason?: string;
}

export function shopCatalog(manifest: BillingManifestV1, checkoutUrls: Partial<Record<BillingPlanIdV1, string>> = {}): ShopCatalogEntryV1[] {
  const checked = assertBillingManifestV1(structuredClone(manifest));
  return checked.plans.map((plan) => {
    if (plan.monthlyPriceUsd === 0) {
      return { planId: plan.planId, name: plan.name, monthlyPriceUsd: 0, checkoutAvailable: false, unavailableReason: "Free plan needs no checkout" };
    }
    const url = checkoutUrls[plan.planId];
    if (!url) {
      return { planId: plan.planId, name: plan.name, monthlyPriceUsd: plan.monthlyPriceUsd, checkoutAvailable: false, unavailableReason: "No external storefront checkout is configured for this plan" };
    }
    return { planId: plan.planId, name: plan.name, monthlyPriceUsd: plan.monthlyPriceUsd, checkoutAvailable: true, checkoutUrl: storefrontUrl(url, plan.planId) };
  });
}

export type CheckoutEventTypeV1 = "checkout.completed" | "subscription.renewed" | "subscription.canceled" | "charge.refunded";

export interface CheckoutEventV1 {
  id: string;
  type: CheckoutEventTypeV1;
  created: string;
  data: {
    tenantId: string;
    planId: BillingPlanIdV1;
    amountMinor: number;
    currency: string;
    providerCustomerId?: string;
    subscriptionId?: string;
  };
}

export interface ProcessedCheckoutEventV1 {
  eventId: string;
  digest: string;
  tenantId: string;
  planId: BillingPlanIdV1;
  type: CheckoutEventTypeV1;
  processedAt: string;
}

export interface CheckoutEventStoreV1 {
  findProcessedCheckoutEvent(eventId: string): ProcessedCheckoutEventV1 | undefined;
  recordProcessedCheckoutEvent(record: ProcessedCheckoutEventV1): void;
}

export class MemoryCheckoutEventStore implements CheckoutEventStoreV1 {
  private readonly records = new Map<string, ProcessedCheckoutEventV1>();
  findProcessedCheckoutEvent(eventId: string) { const found = this.records.get(eventId); return found ? structuredClone(found) : undefined; }
  recordProcessedCheckoutEvent(record: ProcessedCheckoutEventV1) {
    const prior = this.records.get(record.eventId);
    if (prior && prior.digest !== record.digest) throw new CheckoutEventError("conflict", "Checkout event id was already processed with different bytes");
    this.records.set(record.eventId, structuredClone(record));
  }
}

export type CheckoutEventErrorCode = "unauthenticated" | "stale" | "invalid" | "conflict";
export class CheckoutEventError extends Error {
  constructor(readonly code: CheckoutEventErrorCode, message: string) { super(message); this.name = "CheckoutEventError"; }
}

export interface CheckoutEntitlementSinkV1 {
  /** Apply the plan entitlement for a tenant. Called at most once per event id. */
  applyPlanEntitlement(input: { tenantId: string; planId: BillingPlanIdV1; event: CheckoutEventV1 }): void;
}

export interface CheckoutEventResultV1 {
  eventId: string;
  type: CheckoutEventTypeV1;
  tenantId: string;
  planId: BillingPlanIdV1;
  duplicate: boolean;
}

export class CheckoutEventProcessor {
  private readonly manifest: BillingManifestV1;
  private readonly signingSecret: string;
  private readonly toleranceSeconds: number;
  constructor(private readonly options: {
    manifest: BillingManifestV1;
    signingSecret: string;
    store: CheckoutEventStoreV1;
    entitlements: CheckoutEntitlementSinkV1;
    now?: () => string;
    toleranceSeconds?: number;
  }) {
    this.manifest = structuredClone(assertBillingManifestV1(options.manifest));
    if (!options.signingSecret || options.signingSecret.length < 16) throw new Error("Checkout signing secret must be at least 16 characters");
    this.signingSecret = options.signingSecret;
    this.toleranceSeconds = options.toleranceSeconds ?? 300;
    if (!Number.isSafeInteger(this.toleranceSeconds) || this.toleranceSeconds < 1 || this.toleranceSeconds > 3600) throw new Error("Checkout signature tolerance is invalid");
  }

  /**
   * Verify and apply one provider event. `signatureHeader` is
   * `t=<unix seconds>,v1=<hex hmac-sha256 of "<t>.<rawBody>">`.
   * Nothing is applied, and nothing is recorded, unless the signature,
   * freshness, catalog amount, and currency all check out.
   */
  handle(rawBody: string | Buffer, signatureHeader: string | undefined): CheckoutEventResultV1 {
    const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
    this.verifySignature(raw, signatureHeader);
    const event = parseEvent(raw);
    const plan = this.manifest.plans.find((item) => item.planId === event.data.planId);
    if (!plan) throw new CheckoutEventError("invalid", "Checkout event names an unknown plan");
    if (event.data.currency !== this.manifest.currency) throw new CheckoutEventError("invalid", "Checkout event currency does not match the catalog");
    const granting = event.type === "checkout.completed" || event.type === "subscription.renewed";
    if (granting) {
      if (plan.monthlyPriceUsd === 0) throw new CheckoutEventError("invalid", "A checkout event cannot grant the free plan");
      if (event.data.amountMinor !== Math.round(plan.monthlyPriceUsd * 100)) throw new CheckoutEventError("invalid", "Checkout event amount does not match the catalog price");
    }
    const digest = createHash("sha256").update(raw).digest("hex");
    const prior = this.options.store.findProcessedCheckoutEvent(event.id);
    if (prior) {
      if (prior.digest !== digest) throw new CheckoutEventError("conflict", "Checkout event id was already processed with different bytes");
      return { eventId: event.id, type: event.type, tenantId: event.data.tenantId, planId: prior.planId, duplicate: true };
    }
    const appliedPlan: BillingPlanIdV1 = granting ? plan.planId : "free";
    this.options.entitlements.applyPlanEntitlement({ tenantId: event.data.tenantId, planId: appliedPlan, event });
    this.options.store.recordProcessedCheckoutEvent({
      eventId: event.id, digest, tenantId: event.data.tenantId, planId: appliedPlan, type: event.type,
      processedAt: (this.options.now ?? (() => new Date().toISOString()))(),
    });
    return { eventId: event.id, type: event.type, tenantId: event.data.tenantId, planId: appliedPlan, duplicate: false };
  }

  private verifySignature(raw: Buffer, header: string | undefined) {
    if (!header) throw new CheckoutEventError("unauthenticated", "Checkout event signature is missing");
    const fields = new Map<string, string>();
    for (const part of header.split(",")) {
      const at = part.indexOf("=");
      if (at > 0) fields.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
    }
    const timestamp = fields.get("t"), signature = fields.get("v1");
    if (!timestamp || !/^\d+$/.test(timestamp) || !signature || !/^[0-9a-f]{64}$/.test(signature)) {
      throw new CheckoutEventError("unauthenticated", "Checkout event signature is malformed");
    }
    const nowSeconds = Math.floor(Date.parse((this.options.now ?? (() => new Date().toISOString()))()) / 1000);
    if (!Number.isFinite(nowSeconds) || Math.abs(nowSeconds - Number(timestamp)) > this.toleranceSeconds) {
      throw new CheckoutEventError("stale", "Checkout event signature timestamp is outside the tolerance window");
    }
    const expected = createHmac("sha256", this.signingSecret).update(`${timestamp}.`).update(raw).digest();
    const given = Buffer.from(signature, "hex");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new CheckoutEventError("unauthenticated", "Checkout event signature does not verify");
    }
  }
}

function parseEvent(raw: Buffer): CheckoutEventV1 {
  let value: unknown;
  try { value = JSON.parse(raw.toString("utf8")); } catch { throw new CheckoutEventError("invalid", "Checkout event body is not JSON"); }
  const record = value as Record<string, unknown> | null;
  const data = record?.data as Record<string, unknown> | undefined;
  const types: CheckoutEventTypeV1[] = ["checkout.completed", "subscription.renewed", "subscription.canceled", "charge.refunded"];
  if (!record || typeof record.id !== "string" || !record.id || record.id.trim() !== record.id || record.id.length > 200
    || !types.includes(record.type as CheckoutEventTypeV1)
    || typeof record.created !== "string" || !Number.isFinite(Date.parse(record.created))
    || !data || typeof data.tenantId !== "string" || !data.tenantId || data.tenantId.trim() !== data.tenantId || data.tenantId.length > 200
    || !(BILLING_PLAN_IDS as readonly string[]).includes(String(data.planId))
    || !Number.isSafeInteger(data.amountMinor) || (data.amountMinor as number) < 0
    || typeof data.currency !== "string" || !data.currency) {
    throw new CheckoutEventError("invalid", "Checkout event shape is invalid");
  }
  for (const key of ["providerCustomerId", "subscriptionId"] as const) {
    if (data[key] !== undefined && (typeof data[key] !== "string" || !(data[key] as string) || (data[key] as string).length > 200)) {
      throw new CheckoutEventError("invalid", `Checkout event ${key} is invalid`);
    }
  }
  return value as CheckoutEventV1;
}

function storefrontUrl(value: string, planId: BillingPlanIdV1): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(`Checkout URL for ${planId} is invalid`); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error(`Checkout URL for ${planId} must be HTTPS`);
  if (url.username || url.password) throw new Error(`Checkout URL for ${planId} must not carry credentials`);
  return url.toString();
}
