// The Mac updater gives ClaudeStudio.app its product name. The real helper script runs on folders in a temp directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";

const src = new URL("../src/main/macupdate.ts", import.meta.url).href;
const gone = spawnSync(process.execPath, ["-e", ""]).pid; // the helper waits for this process, it has already ended

async function fixture(t, name) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-rename-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const make = (dir, version) => {
    fs.mkdirSync(path.join(dir, "Contents", "MacOS"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Contents", "version"), version);
    return dir;
  };
  const bundle = make(path.join(root, name), "old");
  const calls = [];
  globalThis.renameCalls = calls;
  const mocks = {
    electron: `export const app = { getPath: key => key === "exe" ? ${JSON.stringify(path.join(bundle, "Contents", "MacOS", "Studio"))} : ${JSON.stringify(path.join(root, "data"))} };`,
    "node:child_process": `import * as real from "node:child_process"; export const execFile = real.execFile;
      export const spawn = (cmd, args) => (globalThis.renameCalls.push([cmd, args]), { pid: 1, once() {}, unref() {} });`,
  };
  const hook = registerHooks({
    resolve: (id, ctx, next) =>
      ctx.parentURL?.startsWith(src) && mocks[id] ? { url: "data:text/javascript," + encodeURIComponent(mocks[id]), shortCircuit: true } : next(id, ctx),
  });
  const mac = await import(src + "?" + path.basename(root));
  hook.deregister();
  const run = () => {
    const [cmd, args] = calls.pop();
    return execFileSync(cmd, args.map((a, i) => (i === 1 ? String(gone) : a)), { encoding: "utf8" });
  };
  const version = (app) => fs.readFileSync(path.join(root, app, "Contents", "version"), "utf8");
  return { root, bundle, make, mac, calls, run, version };
}

test("an update installs ClaudeStudio.app under the product name and keeps the former path working", async (t) => {
  const { root, bundle, make, mac, run, version } = await fixture(t, "ClaudeStudio.app");
  mac.spawnMacInstaller(make(path.join(root, "stage", "Starweave Studio.app"), "new"), false);
  assert.match(run(), /renamed/);
  assert.equal(version("Starweave Studio.app"), "new");
  assert.equal(fs.readlinkSync(bundle), "Starweave Studio.app");
  assert.equal(version("ClaudeStudio.app"), "new");
  // Started through the old path, the app still finds (and later replaces) the real bundle, not the link.
  assert.equal(mac.currentBundle(), path.join(root, "Starweave Studio.app"));
  assert.equal(mac.renameMacBundle(), false);
  mac.spawnMacInstaller(make(path.join(root, "stage", "Starweave Studio.app"), "newer"), false);
  run();
  assert.equal(version("Starweave Studio.app"), "newer");
  assert.ok(fs.lstatSync(bundle).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(root).filter((x) => x.endsWith(".app")).sort(), ["ClaudeStudio.app", "Starweave Studio.app"]);
});

test("quitting without an update renames the app, unless it was opened again", async (t) => {
  const { root, bundle, mac, run, version } = await fixture(t, "ClaudeStudio.app");
  const busy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", path.join(bundle, "Contents", "MacOS", "Studio")]);
  await once(busy, "spawn");
  assert.equal(mac.renameMacBundle(), true);
  assert.match(run(), /still in use/);
  assert.ok(fs.lstatSync(bundle).isDirectory());
  busy.kill();
  await once(busy, "exit");
  assert.equal(mac.renameMacBundle(), true);
  assert.match(run(), /renamed/);
  assert.equal(version("Starweave Studio.app"), "old");
  assert.equal(mac.currentBundle(), path.join(root, "Starweave Studio.app"));
});

test("a second copy or a name chosen by the user stays as it is", async (t) => {
  const two = await fixture(t, "ClaudeStudio.app");
  two.make(path.join(two.root, "Starweave Studio.app"), "other copy");
  assert.equal(two.mac.renameMacBundle(), false);
  two.mac.spawnMacInstaller(two.make(path.join(two.root, "stage", "Starweave Studio.app"), "new"), false);
  two.run();
  assert.equal(two.version("ClaudeStudio.app"), "new");
  assert.equal(two.version("Starweave Studio.app"), "other copy");

  const own = await fixture(t, "我的工作室.app");
  assert.equal(own.mac.renameMacBundle(), false);
  assert.equal(own.calls.length, 0);
});
