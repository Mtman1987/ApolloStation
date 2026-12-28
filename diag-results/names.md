typecheck errors:
(no error lines above means the typecheck is clean)
TAP version 13
# (node:2289) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: Break stops later steps; per-user variables persist per user
ok 1 - Break stops later steps; per-user variables persist per user
  ---
  duration_ms: 15.84791
  type: 'test'
  ...
# Subtest: HTTP execute saves response and refuses private/credential headers
ok 2 - HTTP execute saves response and refuses private/credential headers
  ---
  duration_ms: 6.955614
  type: 'test'
  ...
# Subtest: Twitch moderation nodes execute for moderators only
ok 3 - Twitch moderation nodes execute for moderators only
  ---
  duration_ms: 5.633194
  type: 'test'
  ...
# Subtest: file write/read and OBS nodes import onto existing types
not ok 4 - file write/read and OBS nodes import onto existing types
  ---
  duration_ms: 1.471422
  type: 'test'
  location: '/home/runner/work/ApolloStation/ApolloStation/tests/functionality-port-7-streamweaver-nodes.test.mjs:51:1'
  failureType: 'testCodeFailure'
  error: 'Choose an authorized device action'
  code: 'ERR_TEST_FAILURE'
  stack: |-
    assertStreamWeaverFlowRunnable (file:///home/runner/work/ApolloStation/ApolloStation/apps/streamweaver/dist/flow-packages.js:29:23)
    StreamWeaverFlowPackageStore.approveAndInstall (file:///home/runner/work/ApolloStation/ApolloStation/apps/streamweaver/dist/flow-packages.js:267:9)
    run (file:///home/runner/work/ApolloStation/ApolloStation/tests/functionality-port-7-streamweaver-nodes.test.mjs:11:48)
    TestContext.<anonymous> (file:///home/runner/work/ApolloStation/ApolloStation/tests/functionality-port-7-streamweaver-nodes.test.mjs:53:17)
    Test.runInAsyncScope (node:async_hooks:214:14)
    Test.run (node:internal/test_runner/test:1047:25)
    Test.processPendingSubtests (node:internal/test_runner/test:744:18)
    Test.postRun (node:internal/test_runner/test:1173:19)
    Test.run (node:internal/test_runner/test:1101:12)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
# (node:2290) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: new StreamWeaver tenants are blank while the curated library contains complete mtman1987 flow bundles
not ok 5 - new StreamWeaver tenants are blank while the curated library contains complete mtman1987 flow bundles
  ---
  duration_ms: 3.114088
  type: 'test'
  location: '/home/runner/work/ApolloStation/ApolloStation/tests/streamweaver-flow-packages.test.mjs:25:1'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal:
    
    54 !== 53
    
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 53
  actual: 54
  operator: 'strictEqual'
  stack: |-
    TestContext.<anonymous> (file:///home/runner/work/ApolloStation/ApolloStation/tests/streamweaver-flow-packages.test.mjs:31:12)
    Test.runInAsyncScope (node:async_hooks:214:14)
    Test.run (node:internal/test_runner/test:1047:25)
    Test.start (node:internal/test_runner/test:944:17)
    startSubtestAfterBootstrap (node:internal/test_runner/harness:296:17)
  ...
# Subtest: installing one library JSON atomically installs its commands, actions, and wiring
ok 6 - installing one library JSON atomically installs its commands, actions, and wiring
  ---
  duration_ms: 2.335844
  type: 'test'
  ...
# Subtest: import, approval, publishing, and collision remapping preserve one portable flow boundary
ok 7 - import, approval, publishing, and collision remapping preserve one portable flow boundary
  ---
  duration_ms: 10.038906
  type: 'test'
  ...
# Subtest: every runnable package boundary rejects malformed Flow Code
ok 8 - every runnable package boundary rejects malformed Flow Code
  ---
  duration_ms: 1.5644
  type: 'test'
  ...
1..8
# tests 8
# suites 0
# pass 6
# fail 2
# cancelled 0
# skipped 0
# todo 0
# duration_ms 720.958689
