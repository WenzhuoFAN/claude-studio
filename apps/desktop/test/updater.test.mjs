import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setImmediate as tick } from "node:timers/promises";
import { app, autoUpdater, reset, state } from "./fake-updater.mjs";

const main = new URL("../src/main/updater.ts", import.meta.url);
const stub = new URL("./fake-updater.mjs", import.meta.url).href;
const hook = registerHooks({
  resolve(id, context, next) {
    if (context.parentURL?.startsWith(main.href) && ["electron", "electron-updater", "./macupdate", "./tray"].includes(id))
      return { url: stub, shortCircuit: true };
    return next(id, context);
  },
});
async function forPlatform(platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { value: platform });
    return (await import(main.href + "?" + platform)).Updater;
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}
const Mac = await forPlatform("darwin");
const Windows = await forPlatform("win32");
hook.deregister();

for (const [os, Updater] of [
  ["macOS", Mac],
  ["Windows", Windows],
]) {
  const withPending = async () => {
    reset();
    const updater = new Updater();
    await updater.check();
    await tick();
    assert.equal(updater.status.state, "ready");
    assert.equal(updater.status.version, "1.3.51");
    return updater;
  };

  test(os + " rechecks a staged update and installs the newest release directly", async () => {
    const updater = await withPending();
    state.latest = "1.3.52";
    const transitions = [];
    updater.on("changed", (status) => transitions.push(status.state));
    await updater.check();
    await tick();
    assert.equal(state.checks, 2, "button must reach the provider even when already ready");
    assert.deepEqual(state.downloads, ["1.3.51", "1.3.52"]);
    assert.equal(updater.status.version, "1.3.52");
    assert.equal(updater.status.state, "ready");
    assert.ok(transitions.includes("checking") && transitions.includes("downloading"));
    updater.install();
    assert.deepEqual(state.installs, ["1.3.52"]);
  });

  test(os + " compares numeric versions and never replaces a pending package with a stale response", async () => {
    const updater = await withPending();
    for (const version of ["1.3.51", "1.3.50", "1.3.100", "1.3.99", "1.3.100"]) {
      state.latest = version;
      await updater.check();
      await tick();
    }
    assert.equal(state.checks, 6);
    assert.deepEqual(state.downloads, ["1.3.51", "1.3.100"]);
    assert.equal(updater.status.state, "ready");
    assert.equal(updater.status.version, "1.3.100");
    assert.ok(updater.status.checkedAt);
  });

  test(os + " a failed recheck preserves the verified package, reports the error and allows retry", async () => {
    const updater = await withPending();
    state.failCheck = true;
    await updater.check();
    assert.equal(updater.status.state, "ready");
    assert.equal(updater.status.version, "1.3.51");
    assert.match(updater.status.error, /offline/);
    state.failCheck = false;
    state.latest = "1.3.52";
    await updater.check();
    assert.equal(updater.status.error, undefined);
    assert.equal(updater.status.version, "1.3.52");
  });

  test(os + " manual and timer checks share one operation through the download", async () => {
    reset();
    const updater = new Updater();
    let release;
    state.gate = new Promise((resolve) => {
      release = resolve;
    });
    const first = updater.check(),
      second = updater.check();
    await tick();
    assert.equal(updater.status.state, "downloading");
    const third = updater.check();
    updater.install();
    release();
    await Promise.all([first, second, third]);
    assert.deepEqual(state.installs, []);
    assert.equal(state.checks, 1);
    assert.deepEqual(state.downloads, ["1.3.51"]);
    assert.equal(updater.status.state, "ready");
    autoUpdater.emit("download-progress", { percent: 1 });
    assert.equal(updater.status.state, "ready", "late progress cannot reopen a finished download");
  });

  test(os + " a fresh 1.3.50 can skip 1.3.51, and only installed versions use the provider", async () => {
    reset();
    app.isPackaged = false;
    const updater = new Updater();
    await updater.check();
    assert.equal(state.checks, 0);
    assert.equal(updater.status.state, "error");
    app.isPackaged = true;
    state.latest = "1.3.52";
    await updater.check();
    await tick();
    assert.deepEqual(state.downloads, ["1.3.52"]);
    assert.equal(updater.status.version, "1.3.52");
    assert.equal(updater.status.error, undefined);
    if (os === "Windows") assert.equal(autoUpdater.autoInstallOnAppQuit, true);
    else {
      app.emit("will-quit");
      assert.deepEqual(state.installs, ["1.3.52"]);
    }
  });
}

test("macOS keeps the previous verified package when the next archive fails", async () => {
  reset();
  const updater = new Mac();
  await updater.check();
  state.latest = "1.3.52";
  state.failDownload = true;
  await updater.check();
  assert.equal(updater.status.state, "ready");
  assert.equal(updater.status.version, "1.3.51");
  assert.match(updater.status.error, /1\.3\.52/);
  updater.install();
  assert.deepEqual(state.installs, ["1.3.51"]);
});

test("macOS does not offer installation for an update with the wrong signing identity", async () => {
  reset();
  const updater = new Mac();
  state.wrongSignature = true;
  await updater.check();
  assert.equal(updater.status.state, "error");
  assert.match(updater.status.error, /签名身份/);
  updater.install();
  app.emit("will-quit");
  assert.deepEqual(state.installs, []);
  assert.equal(state.link, null);
});

test("Windows cannot install a superseded NSIS cache after a replacement download fails", async () => {
  reset();
  const updater = new Windows();
  await updater.check();
  state.latest = "1.3.52";
  state.failDownload = true;
  await updater.check();
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
  assert.equal(updater.status.state, "error");
  assert.match(updater.status.error, /1\.3\.52/);
  updater.install();
  assert.deepEqual(state.installs, []);
  state.failDownload = false;
  await updater.check();
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);
  updater.install();
  assert.deepEqual(state.installs, ["1.3.52"]);
});

test("macOS manual installation points to the newest release when replacement is unavailable", async () => {
  reset();
  state.manual = "read-only folder";
  const updater = new Mac();
  await updater.check();
  state.latest = "1.3.52";
  await updater.check();
  assert.equal(updater.status.state, "available");
  assert.equal(updater.status.reason, state.manual);
  updater.install();
  assert.ok(state.link.endsWith("/tag/v1.3.52"));
  assert.deepEqual(state.downloads, []);
});
