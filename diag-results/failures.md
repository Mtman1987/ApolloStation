TAP version 13
# (node:2753) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: a tenant creates one passwordless SPMT account immediately and remains idempotent
ok 1 - a tenant creates one passwordless SPMT account immediately and remains idempotent
  ---
  duration_ms: 161.870485
  type: 'test'
  ...
# Subtest: Discord invite then Twitch verification upgrades the same provisional account and allows login
ok 2 - Discord invite then Twitch verification upgrades the same provisional account and allows login
  ---
  duration_ms: 151.406227
  type: 'test'
  ...
# Subtest: existing members can receive a one-time Discord DM reset without a plaintext password
ok 3 - existing members can receive a one-time Discord DM reset without a plaintext password
  ---
  duration_ms: 245.769579
  type: 'test'
  ...
# Subtest: tenant ownership and pre-linked provider identity never silently merge different accounts
ok 4 - tenant ownership and pre-linked provider identity never silently merge different accounts
  ---
  duration_ms: 32.923058
  type: 'test'
  ...
# Subtest: linked provider recovery verifies the existing immutable link and consumes one ticket
ok 5 - linked provider recovery verifies the existing immutable link and consumes one ticket
  ---
  duration_ms: 200.457856
  type: 'test'
  ...
# Subtest: linked-provider recovery rechecks the immutable provider link before changing the password
ok 6 - linked-provider recovery rechecks the immutable provider link before changing the password
  ---
  duration_ms: 143.840735
  type: 'test'
  ...
# (node:2754) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: Discord and Twitch linked-provider recovery set a password and establish the normal Apollo browser session
ok 7 - Discord and Twitch linked-provider recovery set a password and establish the normal Apollo browser session
  ---
  duration_ms: 512.676206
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
  duration_ms: 117.253138
  type: 'test'
  ...
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
# Subtest: SpaceMountain proxy enforces same-origin password submission and forwards the new Apollo session
ok 9 - SpaceMountain proxy enforces same-origin password submission and forwards the new Apollo session
  ---
  duration_ms: 208.036283
  type: 'test'
  ...
# (node:2755) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: default platform-data IDs remain unique after a persistent store reopens
ok 10 - default platform-data IDs remain unique after a persistent store reopens
  ---
  duration_ms: 102.842874
  type: 'test'
  ...
# (node:2777) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: signed-in users can verify and link Twitch and Discord through the existing OAuth callback
ok 11 - signed-in users can verify and link Twitch and Discord through the existing OAuth callback
  ---
  duration_ms: 427.788718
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
  duration_ms: 434.341847
  type: 'test'
  ...
# Subtest: an OAuth callback with no flow cookie lands on the Account page link error, not first-time setup
ok 13 - an OAuth callback with no flow cookie lands on the Account page link error, not first-time setup
  ---
  duration_ms: 194.451317
  type: 'test'
  ...
# [spmt-service] owner sandbox tenant ready tenant=spacemountainlive owner=usr_owner_mtman1987 createdTenant=true discordLinked=true
# Subtest: the provider-link start re-anchors to the canonical host when the browser host differs
# [spmt] Turso sync is disabled: TURSO_DATABASE_URL / TURSO_AUTH_TOKEN (or NODE1_TURSO_AUTH_TOKEN fallback) not set; local SQLite only
ok 14 - the provider-link start re-anchors to the canonical host when the browser host differs
  ---
  duration_ms: 248.290405
  type: 'test'
  ...
# Subtest: password login heals a stale profile tenant list from ownership so the owner can link providers for their own tenant
not ok 15 - password login heals a stale profile tenant list from ownership so the owner can link providers for their own tenant
  ---
  duration_ms: 86.015119
  type: 'test'
  location: '/home/runner/work/ApolloStation/ApolloStation/tests/provider-account-linking.test.mjs:334:1'
  failureType: 'testCodeFailure'
  error: 'At least one ID is required'
  code: 'ERR_TEST_FAILURE'
  name: 'PlatformDataError'
  stack: |-
    uniqueIds (file:///home/runner/work/ApolloStation/ApolloStation/packages/platform-data-core/dist/index.js:161:11)
    file:///home/runner/work/ApolloStation/ApolloStation/packages/platform-data-core/dist/index.js:17:208
    SqlitePlatformDataStore.transaction (file:///home/runner/work/ApolloStation/ApolloStation/packages/platform-data-sqlite/dist/index.js:11:24)
    PlatformDataService.registerUser (file:///home/runner/work/ApolloStation/ApolloStation/packages/platform-data-core/dist/index.js:16:45)
    TestContext.<anonymous> (file:///home/runner/work/ApolloStation/ApolloStation/tests/provider-account-linking.test.mjs:360:18)
    process.processTicksAndRejections (node:internal/process/task_queues:103:5)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
# (node:2802) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
ok 16 - public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
  ---
  duration_ms: 225.48168
  type: 'test'
  ...
# Subtest: service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
ok 17 - service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
  ---
  duration_ms: 279.39677
  type: 'test'
  ...
# Subtest: Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
ok 18 - Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
  ---
  duration_ms: 156.664775
  type: 'test'
  ...
# (node:2818) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: SPMT service exposes lightweight live/readiness and rejects malformed JSON
ok 19 - SPMT service exposes lightweight live/readiness and rejects malformed JSON
  ---
  duration_ms: 120.193151
  type: 'test'
=== NOT OK ===
115:not ok 15 - password login heals a stale profile tenant list from ownership so the owner can link providers for their own tenant
116-  ---
117-  duration_ms: 86.015119
118-  type: 'test'
119-  location: '/home/runner/work/ApolloStation/ApolloStation/tests/provider-account-linking.test.mjs:334:1'
120-  failureType: 'testCodeFailure'
121-  error: 'At least one ID is required'
122-  code: 'ERR_TEST_FAILURE'
123-  name: 'PlatformDataError'
124-  stack: |-
125-    uniqueIds (file:///home/runner/work/ApolloStation/ApolloStation/packages/platform-data-core/dist/index.js:161:11)
126-    file:///home/runner/work/ApolloStation/ApolloStation/packages/platform-data-core/dist/index.js:17:208
127-    SqlitePlatformDataStore.transaction (file:///home/runner/work/ApolloStation/ApolloStation/packages/platform-data-sqlite/dist/index.js:11:24)
128-    PlatformDataService.registerUser (file:///home/runner/work/ApolloStation/ApolloStation/packages/platform-data-core/dist/index.js:16:45)
129-    TestContext.<anonymous> (file:///home/runner/work/ApolloStation/ApolloStation/tests/provider-account-linking.test.mjs:360:18)
130-    process.processTicksAndRejections (node:internal/process/task_queues:103:5)
131-    async Test.run (node:internal/test_runner/test:1054:7)
132-    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
133-  ...
134-# (node:2802) ExperimentalWarning: SQLite is an experimental feature and might change at any time
135-# (Use `node --trace-warnings ...` to show where the warning was created)
136-# Subtest: public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
137-ok 16 - public setup choices expose exactly the SpaceMountain invite and existing-member DM reset
138-  ---
139-  duration_ms: 225.48168
140-  type: 'test'
141-  ...
142-# Subtest: service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
143-ok 17 - service-scoped account provisioning creates app-owned identity and login routes it to first-time setup
144-  ---
145-  duration_ms: 279.39677
146-  type: 'test'
147-  ...
148-# Subtest: Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
149-ok 18 - Discord invite endpoint returns the exact welcome embed contract for SpaceMountain
150-  ---
151-  duration_ms: 156.664775
152-  type: 'test'
153-  ...
154-# (node:2818) ExperimentalWarning: SQLite is an experimental feature and might change at any time
155-# (Use `node --trace-warnings ...` to show where the warning was created)
156-# Subtest: SPMT service exposes lightweight live/readiness and rejects malformed JSON
157-ok 19 - SPMT service exposes lightweight live/readiness and rejects malformed JSON
158-  ---
159-  duration_ms: 120.193151
160-  type: 'test'
