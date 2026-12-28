TAP version 13
# (node:2239) ExperimentalWarning: SQLite is an experimental feature and might change at any time
# (Use `node --trace-warnings ...` to show where the warning was created)
# Subtest: DSH worker config separates public routing from secrets and fails closed in sandbox
ok 1 - DSH worker config separates public routing from secrets and fails closed in sandbox
  ---
  duration_ms: 2.929541
  type: 'test'
  ...
# Subtest: SPMT grants the DSH worker provider grants, Simulation Room events, jobs, and runtime reporting
ok 2 - SPMT grants the DSH worker provider grants, Simulation Room events, jobs, and runtime reporting
  ---
  duration_ms: 174.141018
  type: 'test'
  ...
# Subtest: the supervised DSH cycle authenticates, polls Twitch, publishes Discord, and replays safely after restart
not ok 3 - the supervised DSH cycle authenticates, polls Twitch, publishes Discord, and replays safely after restart
  ---
  duration_ms: 47.40104
  type: 'test'
  location: '/home/runner/work/ApolloStation/ApolloStation/tests/dsh-supervised-live-runtime.test.mjs:65:1'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected
    
      {
        configuredTenants: 1,
        egressMode: 'provider',
        liveIngressEnabled: false,
        operationMode: 'active',
        pollIntervalSeconds: 600,
        schemaVersion: 1,
    +   startup: {
    +     credentialGate: 'configured',
    +     message: 'Startup endpoint ready',
    +     orphanEmbedCleanup: 'not-run',
    +     startupServicesDisabled: false,
    +     startupWorkQueued: true,
    +     twitchWatcher: 'running'
    +   },
        workerId: 'dsh-test'
      }
    
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
    schemaVersion: 1
    workerId: 'dsh-test'
    operationMode: 'active'
    liveIngressEnabled: false
    egressMode: 'provider'
    configuredTenants: 1
    pollIntervalSeconds: 600
  actual:
    schemaVersion: 1
    workerId: 'dsh-test'
    operationMode: 'active'
    liveIngressEnabled: false
    egressMode: 'provider'
    configuredTenants: 1
    pollIntervalSeconds: 600
    startup:
      message: 'Startup endpoint ready'
      startupServicesDisabled: false
      credentialGate: 'configured'
      twitchWatcher: 'running'
      orphanEmbedCleanup: 'not-run'
      startupWorkQueued: true
  operator: 'deepStrictEqual'
  stack: |-
    TestContext.<anonymous> (file:///home/runner/work/ApolloStation/ApolloStation/tests/dsh-supervised-live-runtime.test.mjs:88:12)
    process.processTicksAndRejections (node:internal/process/task_queues:103:5)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
# Subtest: DSH shadow live ingress polls Twitch but sends every Discord mutation only to Simulation Rooms
not ok 4 - DSH shadow live ingress polls Twitch but sends every Discord mutation only to Simulation Rooms
  ---
  duration_ms: 39.86639
  type: 'test'
  location: '/home/runner/work/ApolloStation/ApolloStation/tests/dsh-supervised-live-runtime.test.mjs:114:1'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected
    
      {
        configuredTenants: 1,
        egressMode: 'shadow',
        liveIngressEnabled: true,
        operationMode: 'read-only',
        pollIntervalSeconds: 600,
        schemaVersion: 1,
    +   startup: {
    +     credentialGate: 'missing',
    +     message: 'Startup endpoint ready',
    +     orphanEmbedCleanup: 'not-run',
    +     startupServicesDisabled: false,
    +     startupWorkQueued: true,
    +     twitchWatcher: 'running'
    +   },
        workerId: 'dsh-shadow-test'
      }
    
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
    schemaVersion: 1
    workerId: 'dsh-shadow-test'
    operationMode: 'read-only'
    liveIngressEnabled: true
    egressMode: 'shadow'
    configuredTenants: 1
    pollIntervalSeconds: 600
  actual:
    schemaVersion: 1
    workerId: 'dsh-shadow-test'
    operationMode: 'read-only'
    liveIngressEnabled: true
    egressMode: 'shadow'
    configuredTenants: 1
    pollIntervalSeconds: 600
    startup:
      message: 'Startup endpoint ready'
      startupServicesDisabled: false
      credentialGate: 'missing'
      twitchWatcher: 'running'
      orphanEmbedCleanup: 'not-run'
      startupWorkQueued: true
  operator: 'deepStrictEqual'
  stack: |-
    TestContext.<anonymous> (file:///home/runner/work/ApolloStation/ApolloStation/tests/dsh-supervised-live-runtime.test.mjs:131:12)
    process.processTicksAndRejections (node:internal/process/task_queues:103:5)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
# Subtest: graceful shutdown waits for the active Discord mutation before closing durable state
ok 5 - graceful shutdown waits for the active Discord mutation before closing durable state
  ---
  duration_ms: 75.452247
  type: 'test'
  ...
# Subtest: shutdown closes both SQLite stores even when the captured active cycle rejects
ok 6 - shutdown closes both SQLite stores even when the captured active cycle rejects
  ---
  duration_ms: 52.661838
  type: 'test'
  ...
1..6
# tests 6
# suites 0
# pass 4
# fail 2
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1029.274873
exit=1
