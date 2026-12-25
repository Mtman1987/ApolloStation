import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("Hostless folder deploy waits for its exact deployment and probes Bulletin routes", async () => {
  const workflow = await readFile(new URL("../.github/workflows/hostless-folder-deploy.yml", import.meta.url), "utf8");
  assert.match(workflow, /deployment_id=.*value\.deployment\?\.id/);
  assert.match(workflow, /\/apps\/\$\{\{ matrix\.app \}\}\/deployments\/\$deployment_id/);
  assert.match(workflow, /DEPLOYMENT_SUCCESSFUL/);
  assert.match(workflow, /DEPLOYMENT_SUPERSEDED/);
  assert.match(workflow, /bulletin\/health\/ready/);
  assert.match(workflow, /bulletin\/api\/tasks/);
  assert.match(workflow, /bulletin\/api\/browser\/status/);
  assert.match(workflow, /bulletin\/api\/cron\/tick/);
});
