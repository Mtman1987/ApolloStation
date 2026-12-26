TAP version 13
# (node:2454) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: a tenant creates one passwordless SPMT account immediately and remains idempotent
ok 1 - a tenant creates one passwordless SPMT account immediately and remains idempotent
  ---
  duration_ms: 32.41284
  type: 'test'
  ...
# Subtest: Discord invite then Twitch verification upgrades the same provisional account and allows login
ok 2 - Discord invite then Twitch verification upgrades the same provisional account and allows login
  ---
  duration_ms: 99.918004
  type: 'test'
  ...
# Subtest: existing members can receive a one-time Discord DM reset without a plaintext password
ok 3 - existing members can receive a one-time Discord DM reset without a plaintext password
  ---
  duration_ms: 163.690995
  type: 'test'
  ...
# Subtest: tenant ownership and pre-linked provider identity never silently merge different accounts
ok 4 - tenant ownership and pre-linked provider identity never silently merge different accounts
  ---
  duration_ms: 45.441443
  type: 'test'
  ...
# Subtest: linked provider recovery verifies the existing immutable link and consumes one ticket
ok 5 - linked provider recovery verifies the existing immutable link and consumes one ticket
  ---
  duration_ms: 120.952809
  type: 'test'
  ...
# Subtest: linked-provider recovery rechecks the immutable provider link before changing the password
ok 6 - linked-provider recovery rechecks the immutable provider link before changing the password
  ---
  duration_ms: 114.652877
  type: 'test'
  ...
# (node:2455) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: Discord and Twitch linked-provider recovery set a password and establish the normal Apollo browser session
ok 7 - Discord and Twitch linked-provider recovery set a password and establish the normal Apollo browser session
  ---
  duration_ms: 353.709397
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
  duration_ms: 76.901275
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: SpaceMountain proxy enforces same-origin password submission and forwards the new Apollo session
ok 9 - SpaceMountain proxy enforces same-origin password submission and forwards the new Apollo session
  ---
  duration_ms: 154.97615
  type: 'test'
  ...
# (node:2457) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: default platform-data IDs remain unique after a persistent store reopens
ok 10 - default platform-data IDs remain unique after a persistent store reopens
  ---
  duration_ms: 22.613411
  type: 'test'
  ...
# file:///home/runner/work/ApolloStation/ApolloStation/tests/provider-account-linking.test.mjs:368
#     assert.match(sessionCookie, /^spmt_token=<redacted>
#                                 ^
# SyntaxError: Invalid regular expression: missing /
#     at compileSourceTextModule (node:internal/modules/esm/utils:346:16)
#     at ModuleLoader.moduleStrategy (node:internal/modules/esm/translators:110:18)
#     at \#translate (node:internal/modules/esm/loader:559:20)
#     at afterLoad (node:internal/modules/esm/loader:612:29)
#     at ModuleLoader.loadAndTranslate (node:internal/modules/esm/loader:617:12)
#     at \#createModuleJob (node:internal/modules/esm/loader:640:36)
#     at \#getJobFromResolveResult (node:internal/modules/esm/loader:353:34)
#     at ModuleLoader.getModuleJobForImport (node:internal/modules/esm/loader:321:41)
#     at async onImport.tracePromise.__proto__ (node:internal/modules/esm/loader:680:25)
# Node.js v22.24.0
# Subtest: tests/provider-account-linking.test.mjs
not ok 4 - tests/provider-account-linking.test.mjs
  ---
  duration_ms: 57.505717
  type: 'test'
  location: '/home/runner/work/ApolloStation/ApolloStation/tests/provider-account-linking.test.mjs:1:1'
  failureType: 'testCodeFailure'
  exitCode: 1
  signal: ~
  error: 'test failed'
  code: 'ERR_TEST_FAILURE'
  ...
# (node:2486) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
ok 12 - public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
  ---
  duration_ms: 120.911806
  type: 'test'
  ...
# Subtest: service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
ok 13 - service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
  ---
  duration_ms: 179.16347
  type: 'test'
  ...
# Subtest: Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
ok 14 - Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
  ---
  duration_ms: 146.027524
  type: 'test'
  ...
# (node:2510) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: SPMT service exposes lightweight live/readiness and rejects malformed JSON
ok 15 - SPMT service exposes lightweight live/readiness and rejects malformed JSON
  ---
  duration_ms: 74.30732
  type: 'test'
  ...
# Subtest: personal usage is derived from the signed-in user and cannot be queried for another member
ok 16 - personal usage is derived from the signed-in user and cannot be queried for another member
  ---
  duration_ms: 181.734038
  type: 'test'
  ...
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# (node:2526) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: Twitch bot consent binds owner, cookie, expected account and one-time state
ok 17 - Twitch bot consent binds owner, cookie, expected account and one-time state
  ---
  duration_ms: 221.394508
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: shared Account callback dispatches bot consent and returns to StreamWeaver without linking bot identity
ok 18 - shared Account callback dispatches bot consent and returns to StreamWeaver without linking bot identity
  ---
  duration_ms: 130.263118
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: reserved Count identity cannot be authorized or replaced through an ordinary role
ok 19 - reserved Count identity cannot be authorized or replaced through an ordinary role
  ---
  duration_ms: 135.864483
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: Twitch callback rejects wrong client, missing scope and revoked workspace access
ok 20 - Twitch callback rejects wrong client, missing scope and revoked workspace access
  ---
  duration_ms: 133.249635
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: gateway uses discovered bot, replaces its sender and stops after disconnect
ok 21 - gateway uses discovered bot, replaces its sender and stops after disconnect
  ---
  duration_ms: 202.599617
  type: 'test'
  ...
# Subtest: pinned bot deployment roles validate identities and uniqueness
ok 22 - pinned bot deployment roles validate identities and uniqueness
  ---
  duration_ms: 0.444538
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: broadcaster consent provides command grants without replacing its chat bot
ok 23 - broadcaster consent provides command grants without replacing its chat bot
  ---
  duration_ms: 170.024312
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: gateway discovers authorized provider connections during read-only live ingress
ok 24 - gateway discovers authorized provider connections during read-only live ingress
  ---
  duration_ms: 169.217429
  type: 'test'
  ...
1..24
# tests 24
# suites 0
# pass 23
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 3135.831915
