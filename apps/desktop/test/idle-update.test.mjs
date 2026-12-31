import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

const main = new URL("../src/main/", import.meta.url);
const hook = registerHooks({
  resolve(id, ctx, next) {
    if (ctx.parentURL?.startsWith(main.href)) {
      if (id === "./paths") return { shortCircuit: true, url: "data:text/javascript,export const DATA='.'" };
      if (id === "./profileStorage") return { shortCircuit: true, url: new URL(id + ".ts", main).href };
    }
    return next(id, ctx);
  },
});
const { IdleUpdate } = await import(new URL("idleUpdate.ts", main));
hook.deregister();

const grant = { owner: "owner", projectId: "p", revision: 1, commit: "a".repeat(40), version: "2.0.2", sha512: Buffer.alloc(64, 1).toString("base64") };
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "idle-update-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const test = {
    file: path.join(dir, "idle.json"),
    now: 0, busy: false, valid: true, managed: false,
    current: "2.0.1", inventory: ["p:p", "r:a", "r:b"],
    changes: 0, installs: 0,
  };
  test.boot = () => {
    test.idle?.stop();
    const updater = test.updater = Object.assign(new EventEmitter(), {
      status: { state: "ready", current: test.current, version: grant.version },
      digest: grant.sha512,
      matches: (g) => updater.status.state === "ready" && updater.status.version === g.version && updater.digest === g.sha512,
      setInstallGuard: (guard, held) => { test.protects = guard; test.holds = held; },
      check: async () => updater.status,
      verify: async () => {},
      install: () => {
        assert.equal(test.idle.installing, true, "the task gate closes before handing off");
        test.installs++;
        return true;
      },
    });
    test.idle = new IdleUpdate({
      updater, file: test.file,
      now: () => test.now,
      busy: () => test.busy, valid: () => test.valid, managed: (version, click) => test.plan ? test.plan(version, click) : test.managed,
      changed: () => { test.changes++; },
      inventory: () => test.inventory,
    });
    test.idle.start();
    test.idle.ready();
  };
  test.pass = async (ms) => {
    test.now += ms;
    test.idle.activity();
    await tick();
  };
  test.status = () => test.idle.status(grant.projectId);
  test.boot();
  t.after(() => test.idle.stop());
  return test;
}

test("unmanaged updates keep their normal behavior, a short queued turn resets the 30s clock", async (t) => {
  const f = fixture(t);
  assert.equal(f.protects(grant.version), false);
  f.managed = true;
  assert.equal(f.protects(grant.version), true);
  f.idle.authorize(grant);
  await f.pass(29000);
  assert.equal(f.status().remainingSec, 1);
  const n = f.changes;
  for (let i = 0; i < 100; i++) f.idle.activity();
  assert.equal(f.changes, n);
  f.busy = true;
  f.idle.activity();
  f.busy = false;
  f.idle.activity();
  await f.pass(29999);
  assert.equal(f.installs, 0);
  await f.pass(1);
  assert.equal(f.installs, 1);
  assert.equal(f.status().state, "installing");
  f.current = grant.version;
  f.boot();
  assert.equal(f.status().state, "installed");
  assert.equal(f.idle.installing, false);
});

test("an approved update that also renames ClaudeStudio.app counts as installed, another copy does not", async (t) => {
  const real = [Object.getOwnPropertyDescriptor(process, "execPath"), Object.getOwnPropertyDescriptor(process, "platform")];
  const restore = () => ["execPath", "platform"].forEach((key, i) => Object.defineProperty(process, key, real[i]));
  t.after(restore);
  const at = (app) => Object.defineProperty(process, "execPath", { ...real[0], value: app + "/Contents/MacOS/Starweave Studio" });
  for (const [app, state] of [["/Applications/Starweave Studio.app", "installed"], ["/Users/me/Starweave Studio.app", "error"]]) {
    const f = fixture(t);
    f.managed = true;
    Object.defineProperty(process, "platform", { ...real[1], value: "darwin" });
    at("/Applications/ClaudeStudio.app");
    f.idle.authorize(grant);
    await f.pass(30000);
    assert.equal(f.status().state, "installing");
    at(app);
    f.current = grant.version;
    f.boot();
    assert.equal(f.status().state, state);
    restore();
  }
});

test("work arriving during async verification invalidates it, even if it ends before verification", async (t) => {
  const f = fixture(t);
  let finish;
  f.updater.verify = () => new Promise((resolve) => { finish = resolve; });
  f.idle.authorize(grant);
  await f.pass(30000);
  assert.equal(f.status().state, "verifying");
  f.busy = true;
  f.idle.activity();
  f.busy = false;
  f.idle.activity();
  finish();
  await f.pass(29999);
  assert.equal(f.installs, 0);
  f.updater.verify = async () => {};
  await f.pass(1);
  assert.equal(f.installs, 1);
});

test("the file picker and overlapping attachment copies defer installation, including failed copies", async (t) => {
  const f = fixture(t);
  f.idle.authorize(grant);
  await f.pass(29000);
  let release;
  const picking = f.idle.prepare(() => new Promise(resolve => { release = resolve; }));
  await assert.rejects(f.idle.prepare(async () => { throw new Error("read failed"); }), /read failed/);
  await f.pass(60000);
  assert.equal(f.installs, 0);
  release();
  await picking;
  await f.pass(29999);
  assert.equal(f.installs, 0);
  await f.pass(1);
  assert.equal(f.installs, 1);
  await assert.rejects(f.idle.prepare(async () => {}), /退出/);
});

for (const cause of ["cancel", "revoke", "quit", "replace", "tamper"]) {
  test("a final recheck prevents install after " + cause, async (t) => {
    const f = fixture(t);
    f.updater.verify = async () => {
      if (cause === "cancel") f.idle.cancel("p");
      if (cause === "revoke") f.valid = false;
      if (cause === "quit") f.updater.quitting = true;
      if (cause === "replace") f.updater.status.version = "2.0.3";
      if (cause === "tamper") f.updater.digest = "other";
    };
    f.idle.authorize(grant);
    await f.pass(30000);
    assert.equal(f.installs, 0);
    assert.equal(f.idle.installing, false);
    assert.equal(f.protects(f.updater.status.version), true);
    if (cause === "cancel" || cause === "revoke") {
      f.valid = true;
      f.boot();
      assert.equal(f.protects(grant.version), true);
      await f.pass(40000);
      assert.equal(f.status().state, "cancelled");
      assert.equal(f.installs, 0);
    }
  });
}

test("a newer approved version needs another quiet period and cannot be downgraded", async (t) => {
  const f = fixture(t);
  f.idle.authorize(grant);
  await f.pass(29000);
  const newer = { ...grant, revision: 2, version: "2.0.10", commit: "b".repeat(40) };
  f.updater.status.version = newer.version;
  f.idle.authorize(newer);
  assert.throws(() => f.idle.authorize(grant));
  await f.pass(1000);
  assert.equal(f.installs, 0);
  await f.pass(29000);
  assert.equal(f.installs, 1);
});

test("only the owning account can see or revoke a ticket, cancelled versions do not block later updates", async (t) => {
  const f = fixture(t);
  f.idle.authorize(grant);
  assert.equal(f.idle.status("p", "other"), undefined);
  f.idle.cancel("p", "other");
  assert.equal(f.status().state, "waiting");
  f.idle.cancel("p", "owner");
  f.boot();
  assert.equal(f.status().state, "cancelled");
  assert.equal(f.protects(grant.version), true);
  assert.equal(f.protects("2.0.3"), false);
});

test("a restart restarts the quiet period and an external upgrade retires an outdated approval", async (t) => {
  const f = fixture(t);
  f.idle.authorize(grant);
  await f.pass(29000);
  f.boot();
  await f.pass(2000);
  assert.equal(f.installs, 0);
  assert.equal(f.status().remainingSec, 28);
  f.current = "2.0.4";
  f.boot();
  await f.pass(30000);
  assert.equal(f.status().state, "cancelled");
  assert.equal(f.installs, 0);
  assert.equal(f.protects("2.0.5"), false);
});

test("an installer failure reopens task admission and a failed restart check cannot claim success", async (t) => {
  const f = fixture(t);
  f.idle.authorize(grant);
  f.updater.install = () => false;
  await f.pass(30000);
  assert.equal(f.status().state, "error");
  assert.equal(f.idle.installing, false);
  f.boot();
  f.idle.authorize(grant);
  await f.pass(30000);
  f.inventory.pop();
  f.current = grant.version;
  f.boot();
  assert.equal(f.status().state, "error");
  assert.match(f.status().message, /对话/);
});

test("unknown busy state must wait, malformed storage cannot authorize an install", async (t) => {
  const f = fixture(t);
  f.busy = undefined;
  f.idle.authorize(grant);
  await f.pass(60000);
  assert.equal(f.installs, 0);
  writeFileSync(f.file, "{");
  f.boot();
  assert.equal(f.protects(grant.version), true);
  await f.pass(60000);
  assert.equal(f.installs, 0);
});

test("the user's own click is only held back while an approval is really on offer", async (t) => {
  const f = fixture(t);
  assert.equal(f.holds(grant.version), false);
  f.plan = (version, click) => version === grant.version && !(click && f.paused);
  assert.equal(f.holds(grant.version), true);
  assert.equal(f.holds("2.0.3"), false, "a version released another way");
  f.paused = true;
  assert.equal(f.protects(grant.version), true, "still never by itself on quit");
  assert.equal(f.holds(grant.version), false);
  f.idle.authorize(grant);
  assert.equal(f.holds(grant.version), true);
  // A newer release replaces the approved one before it was installed.
  f.updater.status.version = "2.0.3";
  await f.pass(30000);
  assert.equal(f.status().state, "error");
  assert.equal(f.protects("2.0.3"), true);
  assert.equal(f.holds("2.0.3"), false);
  f.plan = () => { throw new Error("the plan cannot be read"); };
  assert.equal(f.protects("2.0.4"), true);
  assert.equal(f.holds("2.0.4"), false);
  f.plan = undefined;
  writeFileSync(f.file, "{");
  f.boot();
  assert.equal(f.protects("2.0.3"), true);
  assert.equal(f.holds("2.0.3"), false);
});
