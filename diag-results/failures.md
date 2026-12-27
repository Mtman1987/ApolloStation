TAP version 13
# (node:2953) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: a tenant creates one passwordless SPMT account immediately and remains idempotent
ok 1 - a tenant creates one passwordless SPMT account immediately and remains idempotent
  ---
  duration_ms: 61.458375
  type: 'test'
  ...
# Subtest: Discord invite then Twitch verification upgrades the same provisional account and allows login
ok 2 - Discord invite then Twitch verification upgrades the same provisional account and allows login
  ---
  duration_ms: 160.538634
  type: 'test'
  ...
# Subtest: existing members can receive a one-time Discord DM reset without a plaintext password
ok 3 - existing members can receive a one-time Discord DM reset without a plaintext password
  ---
  duration_ms: 265.597139
  type: 'test'
  ...
# Subtest: tenant ownership and pre-linked provider identity never silently merge different accounts
ok 4 - tenant ownership and pre-linked provider identity never silently merge different accounts
  ---
  duration_ms: 55.658341
  type: 'test'
  ...
# Subtest: linked provider recovery verifies the existing immutable link and consumes one ticket
ok 5 - linked provider recovery verifies the existing immutable link and consumes one ticket
  ---
  duration_ms: 208.913996
  type: 'test'
  ...
# Subtest: linked-provider recovery rechecks the immutable provider link before changing the password
ok 6 - linked-provider recovery rechecks the immutable provider link before changing the password
  ---
  duration_ms: 146.954985
  type: 'test'
  ...
# (node:2954) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: Discord and Twitch linked-provider recovery set a password and establish the normal Apollo browser session
ok 7 - Discord and Twitch linked-provider recovery set a password and establish the normal Apollo browser session
  ---
  duration_ms: 589.062048
  type: 'test'
  ...
# [spmt-account-recovery] failed {
#   provider: 'discord',
#   stage: 'linked_identity_match',
#   error: 'AccountSetupError'
# }
# [spmt-account-recovery] failed {
#   provider: 'discord',
#   stage: 'linked_identity_match',
#   error: 'AccountSetupError'
# }
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: unknown usernames, mismatched provider IDs, and invalid OAuth state fail closed without creating or relinking accounts
ok 8 - unknown usernames, mismatched provider IDs, and invalid OAuth state fail closed without creating or relinking accounts
  ---
  duration_ms: 143.301269
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: SpaceMountain proxy enforces same-origin password submission and forwards the new Apollo session
ok 9 - SpaceMountain proxy enforces same-origin password submission and forwards the new Apollo session
  ---
  duration_ms: 232.803196
  type: 'test'
  ...
# (node:2960) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: default platform-data IDs remain unique after a persistent store reopens
ok 10 - default platform-data IDs remain unique after a persistent store reopens
  ---
  duration_ms: 51.184289
  type: 'test'
  ...
# (node:2977) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: signed-in users can verify and link Twitch and Discord through the existing OAuth callback
ok 11 - signed-in users can verify and link Twitch and Discord through the existing OAuth callback
  ---
  duration_ms: 441.192406
  type: 'test'
  ...
# [spmt-account-recovery] failed {
#   provider: 'twitch',
#   stage: 'linked_identity_match',
#   error: 'AccountSetupError'
# }
# Subtest: signed-out provider recovery verifies the entered username, sets a password, and opens the normal Apollo session
ok 12 - signed-out provider recovery verifies the entered username, sets a password, and opens the normal Apollo session
  ---
  duration_ms: 508.822676
  type: 'test'
  ...
# Subtest: an OAuth callback with no flow cookie lands on the Account page link error, not first-time setup
ok 13 - an OAuth callback with no flow cookie lands on the Account page link error, not first-time setup
  ---
  duration_ms: 120.990613
  type: 'test'
  ...
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: the provider-link start re-anchors to the canonical host when the browser host differs
ok 14 - the provider-link start re-anchors to the canonical host when the browser host differs
  ---
  duration_ms: 186.373325
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: password login heals a stale profile tenant list from ownership so the owner can link providers for their own tenant
ok 15 - password login heals a stale profile tenant list from ownership so the owner can link providers for their own tenant
  ---
  duration_ms: 236.560561
  type: 'test'
  ...
# (node:3001) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
ok 16 - public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
  ---
  duration_ms: 134.689486
  type: 'test'
  ...
# Subtest: service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
ok 17 - service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
  ---
  duration_ms: 240.733129
  type: 'test'
  ...
# Subtest: Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
ok 18 - Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
  ---
  duration_ms: 209.624445
  type: 'test'
  ...
# (node:3017) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: SPMT service exposes lightweight live/readiness and rejects malformed JSON
ok 19 - SPMT service exposes lightweight live/readiness and rejects malformed JSON
  ---
  duration_ms: 152.369871
  type: 'test'
  ...
# Subtest: personal usage is derived from the signed-in user and cannot be queried for another member
ok 20 - personal usage is derived from the signed-in user and cannot be queried for another member
  ---
  duration_ms: 361.333618
  type: 'test'
  ...
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# (node:3033) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: Twitch bot consent binds owner, cookie, expected account and one-time state
ok 21 - Twitch bot consent binds owner, cookie, expected account and one-time state
=== NOT OK ===
