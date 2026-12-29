import assert from "node:assert/strict";
import test from "node:test";
import { SubActionExecutor } from "../apps/streamweaver/dist/automation/SubActionExecutor.js";
import { bindAutomationHostServices } from "../apps/streamweaver/dist/automation/automation-host.js";
import { StreamWeaverCommunityStore } from "../apps/streamweaver/dist/community-store.js";

// Registry id 9002 (Toggle Welcome Wagon Mode) was advertised with no
// fields, but had no SubActionType, no handler, and no executor route,
// so automations using it did nothing. The mode now lives in the
// tenant's presentation settings (welcomeMode, default "overlay" —
// the pre-existing behavior), the welcome observer sends the welcome
// to chat in chat mode instead of enqueueing the overlay event, and
// the toggle is bound through the automation host.

test("welcome wagon toggle fails plainly when unbound, then flips chat/overlay", async () => {
  const executor = new SubActionExecutor();
  const unbound = { tenantId: "tenant-welcome-a", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "wagon", type: 9002, enabled: true },
      unbound,
    ),
    false,
  );
  assert.equal(unbound.variables.welcomeWagonMode, undefined);

  // Bind the same shape provider-runtime binds: toggle the tenant's
  // real presentation settings and return the new mode.
  const store = new StreamWeaverCommunityStore(":memory:");
  bindAutomationHostServices({
    welcomeWagonToggle: (tenantId) => {
      const next =
        store.settings(tenantId).welcomeMode === "chat" ? "overlay" : "chat";
      store.saveSettings(tenantId, { welcomeMode: next });
      return next;
    },
  });

  const ctx = { tenantId: "tenant-welcome-a", variables: {}, args: {} };
  assert.equal(
    await executor.executeSubAction(
      { id: "wagon", type: 9002, enabled: true },
      ctx,
    ),
    true,
  );
  assert.equal(ctx.variables.welcomeWagonMode, "chat");
  assert.equal(store.settings("tenant-welcome-a").welcomeMode, "chat");

  assert.equal(
    await executor.executeSubAction(
      { id: "wagon", type: 9002, enabled: true },
      ctx,
    ),
    true,
  );
  assert.equal(ctx.variables.welcomeWagonMode, "overlay");
  assert.equal(store.settings("tenant-welcome-a").welcomeMode, "overlay");
});

test("welcome delivery follows the mode: overlay event vs chat text only", async () => {
  const store = new StreamWeaverCommunityStore(":memory:");
  store.saveSettings("tenant-welcome-b", {
    welcomeEnabled: true,
    welcomeText: "Welcome {user}!",
  });
  // Default mode is overlay: the welcome enqueues the overlay event.
  assert.equal(store.settings("tenant-welcome-b").welcomeMode, "overlay");
  assert.equal(
    store.welcome("tenant-welcome-b", "twitch", "u1", "Misty", "misty"),
    "Welcome Misty!",
  );
  const published = [];
  await store.flush(async (tenant, type, payload) => {
    published.push({ tenant, type, payload });
  });
  assert.equal(published.length, 1);
  assert.equal(published[0].type, "streamweaver.welcome.v1");

  // Chat mode: welcome returns the text for the chat send and
  // enqueues no overlay event.
  store.saveSettings("tenant-welcome-b", { welcomeMode: "chat" });
  assert.equal(
    store.welcome("tenant-welcome-b", "twitch", "u2", "Brock", "brock"),
    "Welcome Brock!",
  );
  const publishedChat = [];
  await store.flush(async (tenant, type, payload) => {
    publishedChat.push({ tenant, type, payload });
  });
  assert.equal(publishedChat.length, 0);

  // An invalid mode is refused, never stored.
  assert.throws(
    () => store.saveSettings("tenant-welcome-b", { welcomeMode: "both" }),
    /welcome mode/i,
  );
  assert.equal(store.settings("tenant-welcome-b").welcomeMode, "chat");
});
