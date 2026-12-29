import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { OBSHandlers } from "../apps/streamweaver/dist/automation/subactions/OBSHandlers.js";
import { SubActionRegistry } from "../apps/streamweaver/dist/automation/subactions/SubActionRegistry.js";
import { SubActionType } from "../apps/streamweaver/dist/automation/types.js";

// Thirteen OBS handlers already made real OBS WebSocket calls (scene
// list, pause/resume recording, virtual camera, media play/pause/
// restart/stop, filter state, browser refresh, FreeType text,
// screenshot) but had no SubActionType, no executor route, and no
// registry entry, so no automation could ever reach them. They are
// now routed in the existing 3000 OBS block, fields matching what
// their handlers read.
const family = [
  [3002, "OBS_GET_SCENE_LIST", "handleOBSGetSceneList"],
  [3012, "OBS_PAUSE_RECORDING", "handleOBSPauseRecording"],
  [3013, "OBS_RESUME_RECORDING", "handleOBSResumeRecording"],
  [3022, "OBS_START_VIRTUAL_CAMERA", "handleOBSStartVirtualCamera"],
  [3023, "OBS_STOP_VIRTUAL_CAMERA", "handleOBSStopVirtualCamera"],
  [3030, "OBS_MEDIA_PLAY", "handleOBSMediaPlay"],
  [3031, "OBS_MEDIA_PAUSE", "handleOBSMediaPause"],
  [3032, "OBS_MEDIA_RESTART", "handleOBSMediaRestart"],
  [3033, "OBS_MEDIA_STOP", "handleOBSMediaStop"],
  [3040, "OBS_SET_FILTER_STATE", "handleOBSSetFilterState"],
  [3041, "OBS_REFRESH_BROWSER_SOURCE", "handleOBSRefreshBrowserSource"],
  [3042, "OBS_SET_FREETYPE_TEXT", "handleOBSSetFreeTypeText"],
  [3043, "OBS_SAVE_SCREENSHOT", "handleOBSSaveScreenshot"],
];

function subAction(type, extra = {}) {
  return { id: `obs-${type}`, type, enabled: true, weight: 1, index: 0, ...extra };
}

test("registry, type, and handler agree for all thirteen OBS extras", () => {
  SubActionRegistry.initialize();
  for (const [id, typeName, handler] of family) {
    assert.equal(SubActionType[typeName], id, typeName);
    const definition = SubActionRegistry.getDefinition(id);
    assert.ok(definition, `registry entry ${id}`);
    assert.equal(definition.handler, handler);
    assert.equal(typeof OBSHandlers[handler], "function", handler);
  }
});

test("unbound OBS extras fail plainly through the executor", async () => {
  const executor = new SubActionExecutor();
  for (const type of [3002, 3012, 3030, 3043]) {
    const ok = await executor.executeSubAction(
      subAction(type, { sourceName: "Media", filePath: "/tmp/shot.png", connectionId: "no-such-obs" }),
      { variables: {} },
    );
    assert.equal(ok, false, `type ${type} must not report success without OBS`);
  }
});

test("bound OBS extras reach the real OBS calls", async () => {
  const calls = [];
  OBSHandlers.setOBSConnection("test-obs", {
    async call(request, data) {
      calls.push([request, data]);
      if (request === "GetSceneList") return { scenes: [{ sceneName: "Live" }, { sceneName: "BRB" }] };
      return {};
    },
  });
  const executor = new SubActionExecutor();
  const context = { variables: {} };

  assert.equal(
    await executor.executeSubAction(subAction(3002, { connectionId: "test-obs" }), context),
    true,
  );
  assert.equal(context.variables.obsSceneCount, 2);
  assert.equal(context.variables.sceneList[0].sceneName, "Live");

  assert.equal(
    await executor.executeSubAction(
      subAction(3030, { sourceName: "Intro Video", connectionId: "test-obs" }),
      context,
    ),
    true,
  );
  assert.deepEqual(calls.at(-1), [
    "TriggerMediaInputAction",
    { inputName: "Intro Video", mediaAction: "OBS_WEBSOCKET_MEDIA_INPUT_ACTION_PLAY" },
  ]);

  assert.equal(
    await executor.executeSubAction(subAction(3012, { connectionId: "test-obs" }), context),
    true,
  );
  assert.deepEqual(calls.at(-1), ["PauseRecord", undefined]);
});
