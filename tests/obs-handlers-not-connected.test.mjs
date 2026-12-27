import assert from "node:assert/strict";
import test from "node:test";
import { OBSHandlers } from "../apps/streamweaver/dist/automation/subactions/OBSHandlers.js";

// No Apollo host ever registers an OBS connection (setOBSConnection has no
// caller; OBS runs on the streamer's own computer), so these handlers must
// fail plainly instead of reporting success for a scene change, recording,
// or stream start that never happened, and the getters must not invent
// empty scene values.
test("unbound OBS handlers fail plainly, never fake success", async () => {
  const ctx = { tenantId: "tenant-a", userName: "chatter" };
  const none = { connectionId: "no-such-connection" };
  const cases = [
    [OBSHandlers.handleOBSSetScene({ ...none, sceneName: "Live" }, ctx), /OBS set scene is not connected/],
    [OBSHandlers.handleOBSGetCurrentScene({ ...none }, ctx), /OBS get current scene is not connected/],
    [OBSHandlers.handleOBSGetSceneList({ ...none }, ctx), /OBS get scene list is not connected/],
    [OBSHandlers.handleOBSSetSourceVisibility({ ...none, sceneName: "Live", sourceName: "Cam", state: 1 }, ctx), /OBS set source visibility is not connected/],
    [OBSHandlers.handleOBSStartRecording({ ...none }, ctx), /OBS start recording is not connected/],
    [OBSHandlers.handleOBSStartStreaming({ ...none }, ctx), /OBS start streaming is not connected/],
    [OBSHandlers.handleOBSSaveScreenshot({ ...none, sourceName: "Cam", filePath: "shot.png" }, ctx), /OBS save screenshot is not connected/],
  ];
  for (const [pending, pattern] of cases) {
    const result = await pending;
    assert.equal(result.success, false);
    assert.match(result.error, pattern);
  }
});

test("a bound OBS connection still runs and reports real success", async () => {
  const calls = [];
  OBSHandlers.setOBSConnection("test-obs", {
    call: async (requestType, requestData) => {
      calls.push([requestType, requestData]);
      if (requestType === "GetCurrentProgramScene") {
        return { currentProgramSceneName: "Live" };
      }
      return {};
    },
  });
  try {
    const ctx = { tenantId: "tenant-a", userName: "chatter" };
    const set = await OBSHandlers.handleOBSSetScene(
      { connectionId: "test-obs", sceneName: "Live" },
      ctx,
    );
    assert.equal(set.success, true);
    const get = await OBSHandlers.handleOBSGetCurrentScene(
      { connectionId: "test-obs" },
      ctx,
    );
    assert.equal(get.success, true);
    assert.equal(get.variables.obsCurrentScene, "Live");
    assert.deepEqual(calls[0], ["SetCurrentProgramScene", { sceneName: "Live" }]);
  } finally {
    OBSHandlers.setOBSConnection("test-obs", undefined);
  }
});
