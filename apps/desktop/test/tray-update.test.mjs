import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { EventEmitter } from "node:events";

const main = new URL("../src/main/tray.ts", import.meta.url);
const stub = import.meta.url;
const hook = registerHooks({
  resolve(id, context, next) {
    if (context.parentURL === main.href && ["electron", "./settings", "./paths"].includes(id)) return { url: stub, shortCircuit: true };
    return next(id, context);
  },
});
// The tray only needs a minimal image, menu, dialog and app in these tests.
export const APP_NAME = "test";
export const app = Object.assign(new EventEmitter(), { getAppPath: () => "." });
export const BrowserWindow = null,
  loadSettings = () => ({}),
  saveSettings = () => {};
export const nativeImage = {
  createFromBitmap() {
    return this;
  },
  createFromPath() {
    return this;
  },
  resize() {
    return this;
  },
  isEmpty: () => false,
  toBitmap: () => Buffer.alloc(36 * 36 * 4),
};
let confirm,
  menus = 0,
  notices = 0;
export const dialog = {
  showMessageBox: () =>
    new Promise((resolve) => {
      confirm = resolve;
    }),
};
export const Menu = {
  buildFromTemplate(items) {
    menus++;
    return { items };
  },
};
export class Tray extends EventEmitter {
  setImage() {}
  setToolTip() {}
  setContextMenu() {}
}
export class Notification extends EventEmitter {
  static isSupported = () => true;
  show() {
    notices++;
  }
}

// Defer import until this module has completed evaluating.
test("only the version shown to the user can restart the app, even across an open task confirmation", async () => {
  const tray = await import(main);
  hook.deregister();
  const installs = [];
  let status = { state: "ready", version: "1.3.51", current: "1.3.50" };
  tray.setupTray({ win: () => null, runs: () => [{ status: "running" }], update: () => status, installUpdate: () => installs.push(status.version) });
  const first = tray.requestUpdate("ready", "1.3.51");
  assert.ok(confirm);
  status = { ...status, version: "1.3.52" };
  confirm({ response: 0 });
  await first;
  assert.equal(tray.isQuitting(), false);
  confirm = null;
  await tray.requestUpdate("ready", "1.3.51");
  await tray.requestUpdate("available", "1.3.52");
  assert.equal(confirm, null, "stale menu actions should not ask to quit");
  assert.deepEqual(installs, []);

  const publish = (next) => {
    status = next;
    tray.updateTray(status);
  };
  publish(status);
  const ready = status;
  publish({ state: "checking" });
  publish({ ...ready, error: "offline" });
  assert.equal(notices, 1);
  publish({ state: "downloading", percent: 1 });
  const inProgress = menus;
  for (let percent = 2; percent <= 100; percent++) publish({ ...status, percent });
  assert.equal(menus, inProgress);
  publish({ ...ready, version: "1.3.53" });
  assert.equal(notices, 2);
  const next = tray.requestUpdate("ready", "1.3.53");
  confirm({ response: 0 });
  await next;
  assert.deepEqual(installs, ["1.3.53"]);

  let managed = false, activity = 0;
  tray.setupTray({
    win: () => null, runs: () => [{ status: "running" }], update: () => status, installUpdate: () => installs.push(status.version),
    idleUpdate: { protects: () => managed, holds: () => managed, activity: () => activity++ },
  });
  const accepted = tray.requestUpdate("ready", status.version);
  managed = true;
  confirm({ response: 0 });
  await accepted;
  confirm = null;
  await tray.requestUpdate("ready", status.version);
  assert.equal(confirm, null, "managed update must never offer to terminate tasks");
  assert.equal(activity, 1);
  assert.deepEqual(installs, ["1.3.53"]);
  assert.equal(tray.isQuitting(), false);

  // Kept from installing itself on quit, but no approval to wait for: the click counts.
  tray.setupTray({
    win: () => null, runs: () => [], update: () => status, installUpdate: () => installs.push("clicked"),
    idleUpdate: { protects: () => true, holds: () => false, activity: () => activity++ },
  });
  await tray.requestUpdate("ready", status.version);
  assert.deepEqual(installs, ["1.3.53", "clicked"]);
});
