=== HEAD ===

> spmt-ecosystem-core@0.8.0 test:offline
> npm run build && node --import ./scripts/offline-network-guard.mjs --test tests/*.test.mjs


> spmt-ecosystem-core@0.8.0 build
> tsc -b packages/contracts packages/commlink-core packages/monetization packages/execution-core packages/provider-grants-core packages/app-foundation packages/embed packages/sdk packages/runtime packages/ui packages/authority-core packages/auth-core packages/control-core packages/outbox-core packages/platform-data-core packages/platform-data-sqlite packages/account-recovery-core packages/authority-sqlite packages/recovery-core packages/platform-ops packages/api-adapter packages/cli packages/mcp apps/reference-app apps/spmt-service apps/spacemountain apps/spacemountain-web apps/commlink apps/stellar-core apps/mission-control apps/nebula-arcade apps/chat-gateway apps/discord-stream-hub apps/streamweaver apps/hearmeout apps/mountainview apps/companion && node scripts/build-rtc-browser.mjs

apps/nebula-arcade/src/nebula-runtime-host-base.ts(121,379): error TS2322: Type 'SqliteQuackverseArtStore' is not assignable to type '{ list(tenant: string): readonly { cardId: number; variant: string; mime: string; url: string | null; updatedAt: string; }[]; prompt(cardId: number): { card: { id: number; name: string; type: string; }; prompt: string; negativePrompt: string; }; put(tenant: string, cardId: number, variant: string, bytes: Uint8Array<...'.
  The types returned by 'list(...)' are incompatible between these types.
    Type 'Record<string, SQLOutputValue>[]' is not assignable to type 'readonly { cardId: number; variant: string; mime: string; url: string | null; updatedAt: string; }[]'.
      Type 'Record<string, SQLOutputValue>' is missing the following properties from type '{ cardId: number; variant: string; mime: string; url: string | null; updatedAt: string; }': cardId, variant, mime, url, updatedAt
exit=2
=== TAIL ===

> spmt-ecosystem-core@0.8.0 test:offline
> npm run build && node --import ./scripts/offline-network-guard.mjs --test tests/*.test.mjs


> spmt-ecosystem-core@0.8.0 build
> tsc -b packages/contracts packages/commlink-core packages/monetization packages/execution-core packages/provider-grants-core packages/app-foundation packages/embed packages/sdk packages/runtime packages/ui packages/authority-core packages/auth-core packages/control-core packages/outbox-core packages/platform-data-core packages/platform-data-sqlite packages/account-recovery-core packages/authority-sqlite packages/recovery-core packages/platform-ops packages/api-adapter packages/cli packages/mcp apps/reference-app apps/spmt-service apps/spacemountain apps/spacemountain-web apps/commlink apps/stellar-core apps/mission-control apps/nebula-arcade apps/chat-gateway apps/discord-stream-hub apps/streamweaver apps/hearmeout apps/mountainview apps/companion && node scripts/build-rtc-browser.mjs

apps/nebula-arcade/src/nebula-runtime-host-base.ts(121,379): error TS2322: Type 'SqliteQuackverseArtStore' is not assignable to type '{ list(tenant: string): readonly { cardId: number; variant: string; mime: string; url: string | null; updatedAt: string; }[]; prompt(cardId: number): { card: { id: number; name: string; type: string; }; prompt: string; negativePrompt: string; }; put(tenant: string, cardId: number, variant: string, bytes: Uint8Array<...'.
  The types returned by 'list(...)' are incompatible between these types.
    Type 'Record<string, SQLOutputValue>[]' is not assignable to type 'readonly { cardId: number; variant: string; mime: string; url: string | null; updatedAt: string; }[]'.
      Type 'Record<string, SQLOutputValue>' is missing the following properties from type '{ cardId: number; variant: string; mime: string; url: string | null; updatedAt: string; }': cardId, variant, mime, url, updatedAt
exit=2
