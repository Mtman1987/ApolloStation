import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createIdleIngress } from "../scripts/hostless/idle-ingress.mjs";
import { readProcessRssBytes, heapCapMb, processRssSnapshot } from "../scripts/hostless/process-rss.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

async function withServer(role, fn) {
  const server = createIdleIngress({ role });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("idle ingress serves readiness only and 404s product paths", async () => {
  for (const role of ["node4", "node5"]) {
    await withServer(role, async (base) => {
      const ready = await fetch(`${base}/health/ready`);
      assert.equal(ready.status, 200);
      const body = await ready.json();
      assert.equal(body.role, role);
      assert.equal(body.surface, "idle");
      assert.equal(body.movesApproved, true);
      for (const path of ["/", "/api/anything", "/restream", "/health/restream"]) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 404, `${role} ${path}`);
      }
    });
  }
  assert.throws(() => createIdleIngress({ role: "node1" }), /node4 or node5/);
});

test("process RSS snapshot reports names/numbers and nulls unknowns", () => {
  const fakeRead = (path) => {
    if (path === "/proc/42/status") return "Name:\tnode\nVmRSS:\t  102400 kB\n";
    throw new Error("gone");
  };
  assert.equal(readProcessRssBytes(42, fakeRead), 102400 * 1024);
  assert.equal(readProcessRssBytes(43, fakeRead), null);
  assert.equal(readProcessRssBytes(null, fakeRead), null);
  assert.equal(heapCapMb(["--max-old-space-size=64"]), 64);
  assert.equal(heapCapMb([]), null);
  const snap = processRssSnapshot({
    role: "node2",
    selfPid: 1,
    selfRssBytes: 1000,
    entries: [
      { file: "a.mjs", pid: 42, nodeArgs: ["--max-old-space-size=64"] },
      { file: "b.mjs", pid: 43, nodeArgs: [] },
    ],
    readFile: fakeRead,
  });
  assert.equal(snap.processes.length, 3);
  assert.equal(snap.processes[1].rssBytes, 102400 * 1024);
  assert.equal(snap.processes[2].rssBytes, null);
  assert.equal(snap.totalRssBytes, null);
  assert.equal(snap.unknownRssCount, 1);
});

test("node4/node5 plumbing is inert and sized inside the 512 MB bound", () => {
  const start = read("scripts/hostless/start-node.mjs");
  assert.match(start, /node4, node5, keeper/);
  assert.match(start, /idle-ingress\.mjs/);
  const build = read("scripts/hostless/build-node.mjs");
  assert.match(build, /node4: \["apps\/stellar-core"\]/);
  assert.match(build, /node5: \[\]/);
  const ensure = read("scripts/hostless/ensure-node-app.mjs");
  assert.match(ensure, /node4: \{ label:[^}]*app: "apollo-node-4" \}/);
  assert.match(ensure, /node5: \{ label:[^}]*app: "apollo-node-5" \}/);
  assert.match(ensure, /node4: \{ maxCpu: 0\.24, minMemory: 256, maxMemory: 256, hostlessFilePath: "hostless-node4\.yaml" \}/);
  assert.match(ensure, /node5: \{ maxCpu: 0\.24, minMemory: 256, maxMemory: 256, hostlessFilePath: "hostless-node5\.yaml" \}/);
  for (const n of [4, 5]) {
    const yaml = read(`hostless-node${n}.yaml`);
    assert.doesNotMatch(yaml, /^cron_jobs:/m);
    assert.match(yaml, /max_memory: 256/);
    assert.match(yaml, /max_cpu: 0\.24/);
    assert.match(read(`scripts/hostless/start-node${n}.mjs`), new RegExp(`APOLLO_NODE_ROLE = "node${n}"`));
  }
  const pkg = read("package.json");
  assert.match(pkg, /"hostless:node4": "node scripts\/hostless\/start-node4\.mjs"/);
  assert.match(pkg, /"hostless:node5": "node scripts\/hostless\/start-node5\.mjs"/);
  const folder = read(".github/workflows/hostless-folder-deploy.yml");
  assert.match(folder, /options: \[node2, node1, node3, node4, node5, keeper, both\]/);
  assert.match(folder, /secrets\.HOSTLESS_NODE4_TOKEN/);
  assert.match(folder, /secrets\.HOSTLESS_NODE5_TOKEN/);
  assert.match(folder, /cp "hostless-\$\{\{ matrix\.node \}\}\.yaml" hostless\.yaml/);
  const envSync = read(".github/workflows/hostless-env-sync.yml");
  assert.match(envSync, /secrets\.HOSTLESS_NODE4_TOKEN/);
  assert.match(envSync, /secrets\.HOSTLESS_NODE5_TOKEN/);
  assert.match(ensure, /sourceUpload: true/);
  assert.match(ensure, /uploadSource = nodeKey === "node4" \|\| nodeKey === "node5"/);
  const metrics = read("scripts/hostless/read-node-metrics.mjs");
  assert.match(metrics, /key: "node4", app: "apollo-node-4"/);
  assert.match(metrics, /key: "node5", app: "apollo-node-5"/);
});
