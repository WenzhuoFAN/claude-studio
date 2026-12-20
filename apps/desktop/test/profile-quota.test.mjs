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
      if (id === "./paths") return { url: moduleText("export const DATA=" + JSON.stringify(tmp)), shortCircuit: true };
      if (id === "node:child_process") return { url: fake, shortCircuit: true };
      if (id.endsWith("bridge/src/locate"))
        return { url: moduleText('export {locateAgy,locateCodex} from "' + fake + '";export const deepseekKey=()=>undefined'), shortCircuit: true };
      if (id.startsWith(".")) return { url: new URL(id + ".ts", c.parentURL).href, shortCircuit: true };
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
