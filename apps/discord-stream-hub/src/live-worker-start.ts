import { SupervisedDshLiveService, validateDshLiveWorkerEnvironment } from "./live-worker.js";

const checked = validateDshLiveWorkerEnvironment(process.env);
const service = new SupervisedDshLiveService(checked);
const controller = new AbortController();
let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  controller.abort();
  await service.close();
}

process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
const ready = await service.ready();
process.stdout.write(`Discord Stream Hub worker ${ready.workerId} started with ${ready.configuredTenants} configured tenant(s) on a ${ready.pollIntervalSeconds}-second cycle\n`);
try {
  const lanes: Array<[string, Promise<unknown>]> = [["live", service.run(controller.signal)], ["suite-actions", service.runSuiteActions(controller.signal)], ["calendar", service.runCalendar(controller.signal)], ["nebula-media", service.runNebulaMedia(controller.signal)]];
  const results = await Promise.allSettled(lanes.map(([name, lane]) => lane.catch((error) => { console.warn(`DSH ${name} lane deferred:`, error instanceof Error ? error.message : String(error)); throw error; })));
  results.forEach((result, index) => { if (result.status === "rejected") console.warn(`DSH ${lanes[index]![0]} lane deferred:`, result.reason instanceof Error ? result.reason.message : String(result.reason)); });
}
finally { await shutdown(); }
