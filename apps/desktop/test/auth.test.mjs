// No real CLI or browser. Control late status, login and process-error events.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { calls, registrations } from "./fake-leads.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-login-"));
const auth = new URL("../src/main/auth.ts", import.meta.url);
const fake = new URL("./fake-leads.mjs", import.meta.url).href;
const moduleText = (source) => "data:text/javascript," + encodeURIComponent(source);
const stubs = {
  "node:child_process": fake,
  electron: moduleText("export const shell={}"),
  "./paths": moduleText('export {locateClaude} from "' + fake + '";export const DATA=' + JSON.stringify(root)),
  "../../../../packages/bridge/src/locate": fake,
  "../../../../packages/bridge/src/auth": moduleText("export const codexLoggedIn=async()=>true, readAuth=()=>null, writeAuth=()=>{}"),
  "../../../../packages/bridge/src/registry": moduleText("export const cliHealthy=async()=>true, splitArgs=()=>[]"),
};
const hook = registerHooks({
  resolve(id, context, next) {
    if (context.parentURL === auth.href && stubs[id]) return { url: stubs[id], shortCircuit: true };
    return next(id, context);
  },
});
const { AuthManager } = await import(auth);
after(() => {
  hook.deregister();
  fs.rmSync(root, { recursive: true, force: true });
});
function manager(t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const a = new AuthManager();
  t.after(() => {
    a.stopAll();
    calls.length = registrations.length = 0;
  });
  return a;
}

test("an asynchronous login spawn failure settles the flow and permits retry", (t) => {
  const a = manager(t);
  a.startLogin("claude", "test");
  calls[0].emit("error", new Error("program unavailable"));
  assert.equal(a.info.claude.state, "timeout");
  assert.match(a.info.claude.reason, /program unavailable/);
  a.retry("claude");
  assert.equal(calls.length, 2);
});

test("a previous login's late URL and status cannot take over a retried flow", async (t) => {
  const a = manager(t);
  a.startLogin("claude", "test");
  const old = a.pollFlow("claude");
  a.cancel("claude");
  a.retry("claude");
  calls[0].stdout.write("https://example.invalid/old");
  assert.equal(a.info.claude.hasUrl, false);
  registrations[0].finish(null, JSON.stringify({ loggedIn: true }));
  await old;
  assert.equal(a.info.claude.state, "logging_in");
  assert.equal(a.flows.claude.proc, calls[1]);
});

test("a late startup check cannot undo a user's login cancellation", async (t) => {
  const a = manager(t);
  const old = a.checkOne("claude");
  a.cancel("claude");
  registrations[0].finish(null, JSON.stringify({ loggedIn: true }));
  await old;
  assert.equal(a.info.claude.state, "cancelled");
});

test("slow login polling never starts overlapping status commands", async (t) => {
  const a = manager(t);
  a.startLogin("claude", "test");
  const pending = a.pollFlow("claude");
  void a.pollFlow("claude");
  assert.equal(registrations.length, 1);
  registrations[0].finish(null, JSON.stringify({ loggedIn: false }));
  await pending;
  const next = a.pollFlow("claude");
  assert.equal(registrations.length, 2);
  registrations[1].finish(null, JSON.stringify({ loggedIn: true }));
  await next;
  assert.equal(a.info.claude.state, "ok");
});

test("signed-out workroom does not start provider authentication", async t => {
  const a = new AuthManager(() => false);
  t.after(() => a.stopAll());
  await a.checkAll();
  a.startLogin("claude", "unavailable until workroom login");
  assert.equal(registrations.length, 0);
  assert.equal(calls.length, 0);
});

test("switching the sign-in shows the other account's state and opens no browser", async (t) => {
  const a = manager(t);
  const checked = a.homeChanged("claude");
  assert.equal(a.info.claude.state, "cancelled", "The previous account must not count while the new one is checked");
  registrations[0].finish(null, JSON.stringify({ loggedIn: false }));
  await checked;
  assert.equal(a.info.claude.state, "cancelled");
  const back = a.homeChanged("claude");
  registrations[1].finish(null, JSON.stringify({ loggedIn: true }));
  await back;
  assert.equal(a.info.claude.state, "ok");
  assert.equal(calls.length, 0);
});
