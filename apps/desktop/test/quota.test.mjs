// Use only local transcripts, stub processes and stub balance responses.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { calls, registrations } from "./fake-leads.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-quota-"));
const main = new URL("../src/main/", import.meta.url);
const fake = new URL("./fake-leads.mjs", import.meta.url).href;
const moduleText = (source) => "data:text/javascript," + encodeURIComponent(source);
const paths = moduleText("export const DATA=" + JSON.stringify(root));
const locate = moduleText('export {locateAgy,locateCodex} from "' + fake + '";export const deepseekKey=()=>process.env.TEST_STUDIO_KEY');
const hook = registerHooks({
  resolve(id, context, next) {
    if (context.parentURL?.startsWith(main.href)) {
      if (id === "./paths") return { url: paths, shortCircuit: true };
      if (id === "node:child_process") return { url: fake, shortCircuit: true };
      if (id.endsWith("bridge/src/locate")) return { url: locate, shortCircuit: true };
      if (id.startsWith(".")) return { url: new URL(id + ".ts", context.parentURL).href, shortCircuit: true };
    }
    return next(id, context);
  },
});
const { QuotaTracker, CODEX_FRESH_MS } = await import(new URL("quota.ts", main));
const { memberState } = await import(new URL("memberstatus.ts", main));
process.env.CODEX_HOME = root;
delete process.env.MAO_DEMO_MODE;
const cache = path.join(root, "quota.json");
const auth = path.join(root, "auth.json");
after(() => {
  hook.deregister();
  fs.rmSync(root, { recursive: true, force: true });
});
afterEach(() => {
  for (const f of [cache, auth]) fs.rmSync(f, { force: true });
  for (const c of calls) c.close();
  calls.length = 0;
  registrations.length = 0;
  delete process.env.TEST_STUDIO_KEY;
});

const info = (utilization) => ({ unifiedWindows: { five_hour: { utilization, resetsAt: Math.ceil(Date.now() / 1000) + 3600 } } });
const record = (n) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: info(n) });
function transcript(text) {
  const log = path.join(root, "claude.jsonl");
  fs.writeFileSync(log, text);
  fs.utimesSync(log, 1000, 1000);
  return log;
}

test("an old Claude limit keeps its original time on disk, on screen and after restart", async () => {
  const tracker = new QuotaTracker();
  let shown;
  tracker.on("changed", (q) => {
    shown = q.claude?.at;
  });
  await tracker.seedClaudeFromLogs([transcript(record(1))]);
  assert.equal(shown, 1000000);
  const restored = new QuotaTracker();
  assert.equal(restored.q.claude.at, 1000000);
  assert.ok(memberState("claude", { installed: () => true, auth: () => ({}), quota: () => restored.q }).ok);
});

test("restore the latest complete limit before a torn line, without replacing a newer live update", async () => {
  const tracker = new QuotaTracker();
  const file = transcript(record(0.2) + "\n" + "字".repeat(90000) + "\n" + record(0.7) + '\n{"type":"rate_limit_event",');
  await tracker.seedClaudeFromLogs([file]);
  assert.equal(tracker.q.claude?.short.usedPercent, 70);
  delete tracker.q.claude;
  const pending = tracker.seedClaudeFromLogs([file]);
  tracker.fromClaudeEvent(info(0.1));
  await pending;
  assert.equal(tracker.q.claude.short.usedPercent, 10);
});

test("Codex early close or broken input settles promptly and permits a retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tracker = new QuotaTracker();
  for (const event of ["close", "pipe"]) {
    let done = false;
    const pending = tracker.refreshCodex().then(() => {
      done = true;
    });
    const c = calls.at(-1);
    if (event === "close") c.close(1);
    else c.stdin.emit("error", new Error("EPIPE"));
    await Promise.resolve();
    assert.ok(done);
    await pending;
  }
  assert.equal(calls.length, 2);
});

test("a late Codex reading cannot be attributed to a different signed-in account", async () => {
  const tracker = new QuotaTracker();
  const pending = tracker.refreshCodex();
  fs.writeFileSync(auth, "{}");
  const result = { id: 2, result: { rateLimits: { primary: { usedPercent: 100 } } } };
  calls[0].line(result);
  await pending;
  assert.equal(tracker.q.codex, undefined);
  const fresh = tracker.refreshCodex();
  calls[1].line(result);
  await fresh;
  assert.equal(tracker.q.codex.short.usedPercent, 100);
  calls[0].line({ id: 2, error: {} });
  assert.equal(tracker.q.codex.short.usedPercent, 100);
});

test("turning background Gemini checks off invalidates an in-flight usage result", async () => {
  const tracker = new QuotaTracker();
  const pending = tracker.refreshGemini();
  tracker.forgetGemini();
  registrations[0].finish(
    null,
    JSON.stringify({ command: { data: { groups: [{ name: "Gemini Models", buckets: [{ window: "5h", remaining_fraction: 0.1 }] }] } } }),
  );
  await pending;
  assert.equal(tracker.q.gemini, undefined);
});

test("only the latest DeepSeek balance request counts and removing a key drops the balance", async (t) => {
  const tracker = new QuotaTracker();
  const pending = [];
  t.mock.method(globalThis, "fetch", (_url, opts) => new Promise((resolve) => pending.push({ resolve, opts })));
  process.env.TEST_STUDIO_KEY = "a";
  const first = tracker.refreshDeepseek();
  process.env.TEST_STUDIO_KEY = "b";
  const second = tracker.refreshDeepseek();
  const response = (ok) => ({ ok: true, json: async () => ({ is_available: ok }) });
  pending[1].resolve(response(true));
  await second;
  pending[0].resolve(response(false));
  await first;
  assert.equal(tracker.q.deepseek.available, true);
  assert.ok(pending[0].opts.signal?.aborted);
  const third = tracker.refreshDeepseek();
  delete process.env.TEST_STUDIO_KEY;
  await tracker.refreshDeepseek();
  pending[2].resolve(response(false));
  await third;
  assert.equal(tracker.q.deepseek, undefined);
  assert.equal(new QuotaTracker().q.deepseek, undefined);
});

test("a stale or failed DeepSeek balance check cannot black-list a member", () => {
  const q = { available: false, balances: [], at: Date.now() - CODEX_FRESH_MS - 1 };
  const src = { installed: () => true, hasKey: () => true, quota: () => ({ deepseek: q }) };
  assert.ok(memberState("deepseek", src).ok);
  q.at = Date.now();
  assert.ok(!memberState("deepseek", src).ok);
  q.error = "offline";
  assert.ok(memberState("deepseek", src).ok);
});

test("only an active Codex login is waitable, never sign-out, cancellation, missing tools or a known limit", async () => {
  const { delegationStatus } = await import(new URL("memberstatus.ts", main));
  let state = "logging_in";
  let installed = true;
  let quota = {};
  const status = () => delegationStatus(["codex"], { auth: () => ({ codex: { state } }), installed: () => installed, quota: () => quota });
  assert.equal(status().waitingForLogin?.codex, true);
  assert.ok(status().unavailable.codex);
  state = "simulated";
  assert.equal(status().waitingForLogin?.codex, true);
  installed = false;
  assert.ok(!status().waitingForLogin?.codex);
  installed = true;
  for (const s of ["signed_out", "cancelled", "timeout", "missing"]) {
    state = s;
    assert.ok(status().unavailable.codex);
    assert.ok(!status().waitingForLogin?.codex);
  }
  state = "logging_in";
  quota = { codex: { short: { usedPercent: 100, resetsAt: Date.now() + 100000 }, at: Date.now() } };
  assert.ok(!status().waitingForLogin?.codex);
});

test("corrupt quota cache entries cannot break startup or hide a valid member", () => {
  for (const data of [null, [], { claude: { at: "yesterday" }, deepseek: { at: 1, balances: [null] } }]) {
    fs.writeFileSync(cache, JSON.stringify(data));
    assert.deepEqual(new QuotaTracker().q, {});
  }
  const good = { at: Date.now(), shortLabel: "5 小时", short: { usedPercent: 15, resetsAt: Date.now() + 5000 } };
  fs.writeFileSync(cache, JSON.stringify({ gemini: good, deepseek: { at: 1 } }));
  assert.deepEqual(new QuotaTracker().q, { gemini: good });
});
