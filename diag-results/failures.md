TAP version 13
# (node:2521) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: a tenant creates one passwordless SPMT account immediately and remains idempotent
ok 1 - a tenant creates one passwordless SPMT account immediately and remains idempotent
  ---
  duration_ms: 57.08301
  type: 'test'
  ...
# Subtest: Discord invite then Twitch verification upgrades the same provisional account and allows login
ok 2 - Discord invite then Twitch verification upgrades the same provisional account and allows login
  ---
  duration_ms: 183.681659
  type: 'test'
  ...
# Subtest: existing members can receive a one-time Discord DM reset without a plaintext password
ok 3 - existing members can receive a one-time Discord DM reset without a plaintext password
  ---
  duration_ms: 315.845745
  type: 'test'
  ...
# Subtest: tenant ownership and pre-linked provider identity never silently merge different accounts
ok 4 - tenant ownership and pre-linked provider identity never silently merge different accounts
  ---
  duration_ms: 38.535488
  type: 'test'
  ...
# Subtest: linked provider recovery verifies the existing immutable link and consumes one ticket
ok 5 - linked provider recovery verifies the existing immutable link and consumes one ticket
  ---
  duration_ms: 227.099349
  type: 'test'
  ...
# Subtest: linked-provider recovery rechecks the immutable provider link before changing the password
ok 6 - linked-provider recovery rechecks the immutable provider link before changing the password
  ---
  duration_ms: 142.586462
  type: 'test'
  ...
# (node:2522) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: Discord and Twitch linked-provider recovery set a password and establish the normal Apollo browser session
ok 7 - Discord and Twitch linked-provider recovery set a password and establish the normal Apollo browser session
  ---
  duration_ms: 607.596229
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
  duration_ms: 110.369482
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: SpaceMountain proxy enforces same-origin password submission and forwards the new Apollo session
ok 9 - SpaceMountain proxy enforces same-origin password submission and forwards the new Apollo session
  ---
  duration_ms: 214.742404
  type: 'test'
  ...
# (node:2528) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: default platform-data IDs remain unique after a persistent store reopens
ok 10 - default platform-data IDs remain unique after a persistent store reopens
  ---
  duration_ms: 45.295907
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
  duration_ms: 73.448324
  type: 'test'
  location: '/home/runner/work/ApolloStation/ApolloStation/tests/provider-account-linking.test.mjs:1:1'
  failureType: 'testCodeFailure'
  exitCode: 1
  signal: ~
  error: 'test failed'
  code: 'ERR_TEST_FAILURE'
  ...
# (node:2553) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
ok 12 - public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
  ---
  duration_ms: 111.150075
  type: 'test'
  ...
# Subtest: service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
ok 13 - service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
  ---
  duration_ms: 276.063818
  type: 'test'
  ...
# Subtest: Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
ok 14 - Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
  ---
  duration_ms: 220.109599
  type: 'test'
  ...
# (node:2577) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: SPMT service exposes lightweight live/readiness and rejects malformed JSON
ok 15 - SPMT service exposes lightweight live/readiness and rejects malformed JSON
  ---
  duration_ms: 133.353503
  type: 'test'
  ...
# Subtest: personal usage is derived from the signed-in user and cannot be queried for another member
ok 16 - personal usage is derived from the signed-in user and cannot be queried for another member
  ---
  duration_ms: 229.138735
  type: 'test'
  ...
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# (node:2585) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: Twitch bot consent binds owner, cookie, expected account and one-time state
ok 17 - Twitch bot consent binds owner, cookie, expected account and one-time state
  ---
  duration_ms: 296.648144
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: shared Account callback dispatches bot consent and returns to StreamWeaver without linking bot identity
ok 18 - shared Account callback dispatches bot consent and returns to StreamWeaver without linking bot identity
  ---
  duration_ms: 182.968552
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
=== NOT OK ===
96:not ok 4 - tests/provider-account-linking.test.mjs
97-  ---
98-  duration_ms: 73.448324
99-  type: 'test'
100-  location: '/home/runner/work/ApolloStation/ApolloStation/tests/provider-account-linking.test.mjs:1:1'
101-  failureType: 'testCodeFailure'
102-  exitCode: 1
103-  signal: ~
104-  error: 'test failed'
105-  code: 'ERR_TEST_FAILURE'
106-  ...
107-# (node:2553) ExperimentalWarning: SQLite is an experimental feature and might change at any time
108-# (Use `node --trace-warnings ...` to show where the warning was created)
109-# Subtest: public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
110-ok 12 - public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
111-  ---
112-  duration_ms: 111.150075
113-  type: 'test'
114-  ...
115-# Subtest: service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
116-ok 13 - service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
117-  ---
118-  duration_ms: 276.063818
119-  type: 'test'
120-  ...
121-# Subtest: Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
122-ok 14 - Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
123-  ---
124-  duration_ms: 220.109599
125-  type: 'test'
126-  ...
127-# (node:2577) ExperimentalWarning: SQLite is an experimental feature and might change at any time
128-# (Use `node --trace-warnings ...` to show where the warning was created)
129-# Subtest: SPMT service exposes lightweight live/readiness and rejects malformed JSON
130-ok 15 - SPMT service exposes lightweight live/readiness and rejects malformed JSON
131-  ---
132-  duration_ms: 133.353503
133-  type: 'test'
134-  ...
135-# Subtest: personal usage is derived from the signed-in user and cannot be queried for another member
136-ok 16 - personal usage is derived from the signed-in user and cannot be queried for another member
137-  ---
138-  duration_ms: 229.138735
139-  type: 'test'
140-  ...
141-# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
