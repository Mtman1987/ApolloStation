import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { superviseServices } from "../scripts/hostless/service-supervisor.mjs";

function harness() {
  const spawned = [];
  const timers = [];
  const signals = new Map();
  const fakeProcess = { execPath: "/node", env: {}, once: (name, fn) => signals.set(name, fn), exitCode: null, exit: code => { fakeProcess.exitCode = code; } };
  const spawnImpl = (...args) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.kills = [];
    child.kill = signal => child.kills.push(signal);
    spawned.push({ child, args });
    return child;
  };
  const setTimer = (fn, ms) => { const timer = { fn, ms, cleared: false, unref() {} }; timers.push(timer); return timer; };
  const clearTimer = timer => { timer.cleared = true; };
  const logger = { log() {}, error() {} };
  return { spawned, timers, signals, fakeProcess, spawnImpl, setTimer, clearTimer, logger };
}

test("Bulletin child failure restarts with bounded backoff and leaves core services running", () => {
  const h = harness();
  superviseServices({
    services: [["tools/apollo-bulletin/server.mjs", {}, { restartOnExit: true }], ["apps/spmt-service/server.mjs", {}]],
    root: "/app", common: {}, spawnImpl: h.spawnImpl, processImpl: h.fakeProcess,
    setTimer: h.setTimer, clearTimer: h.clearTimer, logger: h.logger,
    restartBaseMs: 1000, restartMaxMs: 4000,
  });
  h.spawned[0].child.emit("exit", 1);
  assert.equal(h.spawned.length, 2);
  assert.equal(h.spawned[1].child.kills.length, 0);
  assert.equal(h.timers[0].ms, 1000);
  h.timers[0].fn();
  assert.equal(h.spawned.length, 3);
  assert.equal(h.spawned[2].args[1][0], "/app/tools/apollo-bulletin/server.mjs");
  assert.equal(h.fakeProcess.exitCode, null);
});

test("non-restartable core service failure initiates node shutdown", () => {
  const h = harness();
  superviseServices({
    services: [["tools/apollo-bulletin/server.mjs", {}, { restartOnExit: true }], ["apps/spmt-service/server.mjs", {}]],
    root: "/app", common: {}, spawnImpl: h.spawnImpl, processImpl: h.fakeProcess,
    setTimer: h.setTimer, clearTimer: h.clearTimer, logger: h.logger,
  });
  h.spawned[1].child.emit("exit", 1);
  assert.deepEqual(h.spawned[0].child.kills, ["SIGTERM"]);
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 8000);
  h.timers[0].fn();
  assert.equal(h.fakeProcess.exitCode, 1);
});

test("shutdown cancels pending optional-service restarts", () => {
  const h = harness();
  const supervisor = superviseServices({
    services: [["tools/apollo-bulletin/server.mjs", {}, { restartOnExit: true }]],
    root: "/app", common: {}, spawnImpl: h.spawnImpl, processImpl: h.fakeProcess,
    setTimer: h.setTimer, clearTimer: h.clearTimer, logger: h.logger,
  });
  h.spawned[0].child.emit("exit", 1);
  supervisor.stop(0);
  assert.equal(h.timers[0].cleared, true);
  h.timers[0].fn();
  assert.equal(h.spawned.length, 1);
});

test("policy nodeArgs are passed before the service file (heap caps)", () => {
  const h = harness();
  superviseServices({
    services: [["apps/spmt-service/server.mjs", {}, { restartOnExit: true, nodeArgs: ["--max-old-space-size=384"] }]],
    root: "/app", common: {}, spawnImpl: h.spawnImpl, processImpl: h.fakeProcess,
    setTimer: h.setTimer, clearTimer: h.clearTimer, logger: h.logger,
  });
  assert.deepEqual(h.spawned[0].args[1], ["--max-old-space-size=384", "/app/apps/spmt-service/server.mjs"]);
});
