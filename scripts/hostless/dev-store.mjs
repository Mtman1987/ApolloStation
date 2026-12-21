// Re-export of the canonical dev-store client (packages/async-json-store).
// Movie Night and Lounge persistence import from here; Nebula/StreamWeaver
// reach the same client through the async record-store factory.
export * from "../../packages/async-json-store/dev-store-client.mjs";
