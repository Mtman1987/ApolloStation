import assert from "node:assert/strict";
import test from "node:test";
import {
  bindAutomationHostServices,
  getBroadcastUser,
  runWithAutomationContext,
} from "../apps/streamweaver/dist/automation/automation-host.js";
import { TwitchHandlers } from "../apps/streamweaver/dist/automation/subactions/TwitchHandlers.js";

const CHANNELS = { "tenant-a": "#AlphaChannel", "tenant-b": "@beta_channel" };

function bind() {
  bindAutomationHostServices({
    broadcastUser: (tenantId) => CHANNELS[tenantId],
  });
}
function unbind() {
  bindAutomationHostServices({ broadcastUser: undefined });
}

async function sendAs(tenantId, message) {
  const sent = [];
  const result = await runWithAutomationContext(
    {
      tenantId,
      platform: "twitch",
      username: "chatter",
      sendChat: async (text) => {
        sent.push(text);
        return true;
      },
    },
    () =>
      TwitchHandlers.handleTwitchSendMessage(
        { message },
        { tenantId, userName: "chatter" },
      ),
  );
  assert.equal(result.success, true);
  return sent;
}

test("%broadcastUser% resolves to each tenant's own Twitch channel", async () => {
  bind();
  try {
    assert.deepEqual(
      await sendAs("tenant-a", "welcome to %broadcastUser% (%broadcastUserName%)"),
      ["welcome to AlphaChannel (AlphaChannel)"],
    );
    assert.deepEqual(
      await sendAs("tenant-b", "welcome to %broadcastUser%"),
      ["welcome to beta_channel"],
    );
  } finally {
    unbind();
  }
});

test("an unconfigured tenant gets no broadcast name, never a hardcoded one", async () => {
  bind();
  try {
    assert.equal(getBroadcastUser("tenant-unknown"), "");
    assert.deepEqual(
      await sendAs("tenant-unknown", "channel:[%broadcastUser%]"),
      ["channel:[]"],
    );
  } finally {
    unbind();
  }
  assert.equal(getBroadcastUser("tenant-a"), "");
});
