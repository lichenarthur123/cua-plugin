import test from "node:test";
import assert from "node:assert/strict";

import { createAction } from "../src/action.js";

function fakeClient(handler) {
  return {
    calls: [],
    async callTool(name, args) {
      this.calls.push({ name, args });
      return handler(name, args);
    },
  };
}

test("action: a windowless app falls back to launch instead of failing", async () => {
  const client = fakeClient((name) => {
    if (name === "bring_to_front") {
      throw Object.assign(new Error("No eligible top-level windows found for pid 4185.\nNext: ..."), {
        code: "driver_error",
      });
    }
    if (name === "launch_app") return { windows: [] };
    throw new Error(`unexpected tool: ${name}`);
  });
  const action = createAction({ client });

  await action.bringToFront({ pid: 4185, name: "Google Chrome", bundleId: "com.google.Chrome" });

  assert.deepEqual(client.calls.map((call) => call.name), ["bring_to_front", "launch_app"]);
  assert.deepEqual(client.calls[1].args, { bundle_id: "com.google.Chrome" });
});

test("action: bring_to_front retries with the front window when the pid has several", async () => {
  const client = fakeClient((name, args) => {
    if (name === "bring_to_front" && args.window_id === undefined) {
      throw Object.assign(new Error("more than one eligible window for pid 1"), { code: "driver_error" });
    }
    if (name === "bring_to_front") return { ok: true };
    if (name === "list_windows") {
      return {
        windows: [
          { pid: 1, window_id: 10, z_index: 1, layer: 0 },
          { pid: 1, window_id: 11, z_index: 7, layer: 0 },
        ],
      };
    }
    throw new Error(`unexpected tool: ${name}`);
  });
  const action = createAction({ client });

  await action.bringToFront({ pid: 1, name: "App" });

  const sent = client.calls.filter((call) => call.name === "bring_to_front").at(-1);
  assert.equal(sent.args.window_id, 11);
});

test("action: scroll anchors the wheel on an element when an anchor is given", async () => {
  const client = fakeClient(() => ({ effect: "confirmed" }));
  const action = createAction({ client, deliveryMode: "foreground" });

  await action.scroll(
    { pid: 4242, windowId: 7001 },
    { direction: "down", amount: 12, element: { token: "s0000002a:11" } },
  );

  assert.deepEqual(client.calls[0], {
    name: "scroll",
    args: {
      target: { kind: "window", pid: 4242, window_id: 7001 },
      direction: "down",
      amount: 12,
      by: "line",
      delivery_mode: "foreground",
      element_token: "s0000002a:11",
    },
  });
});

test("action: scroll without an anchor keeps the keystroke form", async () => {
  const client = fakeClient(() => ({ effect: "confirmed" }));
  const action = createAction({ client });

  await action.scroll({ pid: 4242, windowId: 7001 }, { direction: "up", by: "page" });

  assert.equal("element_token" in client.calls[0].args, false);
  assert.equal(client.calls[0].args.amount, 1);
  assert.equal(client.calls[0].args.by, "page");
});
