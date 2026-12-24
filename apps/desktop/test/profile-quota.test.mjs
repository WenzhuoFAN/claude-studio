import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { registerHooks } from "node:module";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-events-audit-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const main = new URL("../src/main/", import.meta.url);
const { WorkerTail } = await import(new URL("workers.ts", main));
test("E1 API 多轮同一个日志文件刷新时不应重放已经显示的操作", () => {
  const events = [];
  const w = new WorkerTail(tmp, (e) => events.push(e), "one");
  const id = "d0011223344556677",
    who = "glm",
    file = id + "_" + who + ".jsonl";
  const line = (name, x) => fs.appendFileSync(path.join(tmp, name), JSON.stringify(x) + "\n");
  for (let i = 0; i < 4; i++) {
    line("tasks-one.jsonl", { k: "log", who, id, file });
    w.flush();
    line(file, { kind: "stdout", line: "step-" + i });
    w.flush();
  }
  w.stop();
  const steps = events.map((e) => e.text);

  assert.deepEqual(steps, ["step-0", "step-1", "step-2", "step-3"]);
});
const fake = new URL("./fake-leads.mjs", import.meta.url).href;
const moduleText = (source) => "data:text/javascript," + encodeURIComponent(source);
const hook = registerHooks({
  resolve(id, c, n) {
    if (c.parentURL?.startsWith(main.href)) {
      if (id === "./paths") return { url: moduleText('export {locateClaude} from "' + fake + '";export const DATA=' + JSON.stringify(tmp)), shortCircuit: true };
      if (id === "node:child_process") return { url: fake, shortCircuit: true };
      if (id.endsWith("bridge/src/locate"))
        return { url: moduleText('export {locateAgy,locateCodex} from "' + fake + '";export const deepseekKey=()=>undefined'), shortCircuit: true };
      if (id.startsWith(".")) return { url: new URL(id.replace(/(\.ts)?$/, ".ts"), c.parentURL).href, shortCircuit: true };
    }
    return n(id, c);
  },
});
const { QuotaTracker } = await import(new URL("quota.ts", main));
const { selectProfile } = await import(new URL("profileStorage.ts", main));
hook.deregister();
delete process.env.MAO_DEMO_MODE;
process.env.CODEX_HOME = tmp;
test("E2 切到空访客配置后，之前账号未完成的 API 余额请求不应再落入当前缓存", async (t) => {
  selectProfile(path.join(tmp, "account"));
  let list = [{ id: "glm", enabled: true, type: "openai", openai: { baseUrl: "https://open.bigmodel.cn/api/paas/v4", hasKey: true } }];
  const tracker = new QuotaTracker({ all: () => list, keyForEndpoint: () => "simulated" });
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url) => {
    await gate.promise;
    return Response.json(url.includes("tokenAccounts") ? { code: 200, total: 0, rows: [] } : { success: true, data: { availableBalance: 12.34 } });
  });
  const pending = tracker.refreshApiBalances();
  selectProfile(path.join(tmp, "guest"), true);
  tracker.forgetDeepseek();
  list = [];
  await tracker.refreshApiBalances("changed");
  gate.resolve();
  await pending;

  assert.equal(tracker.q.apiBalances?.glm, undefined);
});
test("E3 从访客启动后登录，应启用 Codex 账号变更的专用定时监听", (t) => {
  selectProfile(path.join(tmp, "guest"), true);
  let timer,
    switched = false;
  t.mock.method(globalThis, "setInterval", (callback) => {
    timer = callback;
    return { unref() {} };
  });
  const tracker = new QuotaTracker();
  tracker.watchCodexAccount(() => {
    switched = true;
  });
  selectProfile(path.join(tmp, "login"));

  fs.writeFileSync(path.join(tmp, "auth.json"), "{}");
  t.mock.method(tracker, "refreshCodex", async () => {});
  timer?.();
  assert.ok(switched);
});

test("Claude delegated CLI limits update live from its stream and never become worker chatter", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "member-"));
  selectProfile(dir);
  const tracker = new QuotaTracker();
  const events = [];
  const tail = new WorkerTail(
    dir,
    (e) => events.push(e),
    "brief",
    (info, at) => tracker.fromClaudeEvent(info, at),
  );
  const now = Date.now();
  const record = (at, fraction) =>
    JSON.stringify({
      t: new Date(at).toISOString(),
      kind: "event",
      ev: {
        type: "rate_limit_event",
        rate_limit_info: { unifiedWindows: { five_hour: { utilization: fraction, resetsAt: Math.floor(now / 1000) + 5000 } } },
      },
    }) + "\n";
  const append = (file, s) => fs.appendFileSync(path.join(dir, file), s);
  for (const who of ["claude", "other"])
    append("tasks-brief.jsonl", JSON.stringify({ k: "log", id: "d0011223344556677", who, file: who + ".jsonl" }) + "\n");
  append("claude.jsonl", record(now - 300, 0.9));
  append("other.jsonl", record(now, 0.2));
  tail.flush();
  assert.equal(tracker.q.claude?.short?.usedPercent, 90);
  assert.equal(tracker.q.claude.at, now - 300);
  assert.equal(
    events.some((e) => e.who === "claude" && e.text.includes("rate_limit_event")),
    false,
  );
  tracker.fromClaudeEvent({ unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: Math.floor(now / 1000) + 5000 } } }, now);
  append("claude.jsonl", record(now - 100, 1));
  tail.stop();
  tracker.fromClaudeEvent({ status: "allowed" });
  assert.equal(tracker.q.claude.short.usedPercent, 40);
  assert.equal(tracker.q.claude.at, now);
});

test("API usage updates carry only cumulative token counts until the final result", () => {
  const dir = fs.mkdtempSync(path.join(tmp, "progress-"));
  const events = [];
  const tail = new WorkerTail(dir, (e) => events.push(e), "live");
  const id = "d0011223344556677";
  const lines = [300, -1, 1.25, "420", null, 880].map((tokens) => JSON.stringify({ k: "worker_tokens", id, tokens, text: "ignored" }));
  fs.writeFileSync(path.join(dir, "tasks-live.jsonl"), lines.join("\n") + "\n");
  tail.stop();
  assert.deepEqual(events, [
    { k: "worker_tokens", id, tokens: 300 },
    { k: "worker_tokens", id, tokens: 880 },
  ]);
});
