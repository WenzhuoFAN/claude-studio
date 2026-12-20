import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const url = new URL("../../../apps/desktop/src/main/appserver.ts", import.meta.url).href;
const stubs = new Map([
  ["./apikeys", "export const storedKeyEnv=()=>({})"],
  ["./settings", "export const loadSettings=()=>({})"],
  ["../shared/hardrules", 'export const hardRulesPrompt=()=>""'],
]);
const hook = registerHooks({
  resolve(s, c, n) {
    if (c.parentURL === url && stubs.has(s)) return { url: "data:text/javascript," + encodeURIComponent(stubs.get(s)), shortCircuit: true };
    return n(s, c);
  },
});
const { startAppServer, callOpenAi } = await import(url);
hook.deregister();
const tool = (studioTool, args = {}) => JSON.stringify({ studioTool, arguments: args });
const job = (agentId, mode = "read-only") => ({ agentId, task: "请检查测试项目", mode, cwd: "." });
const usage = { prompt_tokens: 120, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 100 }, total_tokens: 130 };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function fixture(t, answer, env = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-coordination-audit-"));
  const cwd = path.join(tmp, "project"),
    logs = path.join(tmp, "log"),
    registry = path.join(tmp, "agents.json");
  fs.mkdirSync(cwd);
  const prompts = { a: [], b: [], c: [], head: [] };
  const trace = () => {
    try {
      return fs
        .readFileSync(path.join(logs, "tasks-probe.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
    } catch {
      return [];
    }
  };
  let fixtureError;
  const provider = http.createServer(async (req, res) => {
    try {
      req.setEncoding("utf8");
      let raw = "";
      for await (const c of req) raw += c;
      const p = JSON.parse(raw),
        id = p.model,
        body = p.messages.at(-1).content;
      const n = prompts[id].push(body);
      const response = await answer(id, n, body, trace, p);
      const data = typeof response === "string" ? { choices: [{ message: { content: response }, finish_reason: "stop" }], usage } : response;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err) {
      fixtureError = err;
      res.writeHead(500);
      res.end("{}");
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const defs = Object.keys(prompts).map((id) => ({
    id,
    name: id,
    type: "openai",
    openai: { model: id, baseUrl: "http://127.0.0.1:" + provider.address().port },
    enabled: true,
  }));
  fs.writeFileSync(registry, JSON.stringify(defs));
  const factory = t.mock.method(http, "createServer");
  const relay = await startAppServer({ get: (id) => defs.find((d) => d.id === id), secret: () => null }, undefined, async () => false);
  const app = factory.mock.calls[0].result;
  t.after(() => {
    provider.close();
    app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const run = async () =>
    new Promise((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [entry, "--lead"],
        {
          cwd,
          timeout: 12000,
          env: {
            HOME: tmp,
            PATH: process.env.PATH,
            TMPDIR: tmp,
            TEMP: tmp,
            TMP: tmp,
            MAO_TURN_ID: "probe",
            MAO_PROJECT_DIR: cwd,
            MAO_LOG_DIR: logs,
            MAO_APP_TOKEN: relay.token,
            MAO_APP_URL: relay.url,
            MAO_GROUP: JSON.stringify({ lead: "head", members: ["a", "b", "c"].map((id) => ({ id })) }),
            MAO_LEAD: "head",
            MAO_AGENTS_PATH: registry,
            ...env,
          },
        },
        (err, out, stderr) => {
          if (fixtureError) return reject(fixtureError);
          if (!out.trim()) return reject(new Error(stderr || err?.message));
          const events = out
            .trim()
            .split("\n")
            .map((s) => JSON.parse(s));
          resolve({ events, final: events.at(-1), trace: trace(), exit: err?.code || 0 });
        },
      );
      child.stdin.end("[当前用户请求]\n检查项目并总结。");
    });
  return { run, cwd, prompts, logs, def: defs[0] };
}

test("R1 快速待审任务提前返回，慢任务在审批前结束，组长应收到慢任务的结论", async (t) => {
  const deferred = Promise.withResolvers();
  const f = await fixture(t, async (id, n, body, trace) => {
    if (id === "a") return n === 1 ? tool("write_file", { path: "audit.txt", content: "ok" }) : "A_ACCEPTABLE";
    if (id === "b") {
      await deferred.promise;
      return "B_CRITICAL_FINDING";
    }
    if (n === 1) return tool("submit_tasks", { tasks: [job("a", "workspace-write"), job("b")] });
    if (n === 2) {
      deferred.resolve();
      const review = body.match(/审查编号 (r[0-9a-f]+)/)?.[1];
      assert.ok(review, "expected pending proposal");
      for (let j = 0; j < 200 && !trace().some((x) => x.k === "delegate_result" && x.who === "b"); j++) await delay(5);
      assert.ok(trace().some((x) => x.k === "delegate_result" && x.who === "b"));
      return tool("review_changes", { id: review, decision: "approve" });
    }
    return "最终总结";
  });
  const r = await f.run();
  const outcomes = r.trace.filter((e) => e.k === "delegate_result");
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes.find((e) => e.who === "b").answer, "B_CRITICAL_FINDING");
  assert.equal(r.exit, 0);
  assert.equal(fs.readFileSync(path.join(f.cwd, "audit.txt"), "utf8"), "ok");
  assert.deepEqual(
    r.events.filter((e) => e.type === "action").map((e) => e.id),
    r.events.filter((e) => e.type === "action_result").map((e) => e.id),
  );
  assert.deepEqual(
    r.trace
      .filter((e) => e.k === "task_collected")
      .map((e) => e.id)
      .sort(),
    outcomes.map((e) => e.id).sort(),
  );
  const saw = f.prompts.head.some((p) => p.includes("B_CRITICAL_FINDING"));

  assert.ok(saw, "An unseen worker result was silently accepted");
});
test("R2 批次总长度超过 32000 时，组长总结前应能看见所有结论的结尾", async (t) => {
  const f = await fixture(t, (id, n, body) => {
    if (id === "head") return n === 1 ? tool("submit_tasks", { tasks: [job("a"), job("b"), job("c")] }) : "完成";
    return id.repeat(11970) + "END_" + id;
  });
  const r = await f.run();
  const rows = r.trace.filter((e) => e.k === "delegate_result");
  const seen = rows.map((e) => [e.who, f.prompts.head.at(-1).includes("END_" + e.who)]);

  assert.equal(seen.length, 3);
  assert.ok(rows.every((e) => f.prompts.head.at(-1).includes(e.id) && f.prompts.head.at(-1).includes("END_" + e.who)));
});
test("R3 错误的成员 ID 调用应记录失败，成功的读工具应记录结束", async (t) => {
  const f = await fixture(t, (id, n) => [tool("submit_task", job("absent")), tool("read_file", { path: "a.txt" }), "总结"][n - 1]);
  fs.writeFileSync(path.join(f.cwd, "a.txt"), "example");
  const r = await f.run();
  assert.ok(f.prompts.head.some((x) => x.includes("未知成员")));

  assert.ok(r.events.some((e) => e.type === "action_result" && e.failed) && r.events.some((e) => e.type === "action_result" && !e.failed));
});
test("R4 缓存命中数保留到工作室的用量统计", async (t) => {
  const f = await fixture(t, () => "ok");
  const r = await callOpenAi(f.def, null, "test", 3);

  assert.equal(r.usage?.cachedInputTokens, 100);
});
test("R5 截断失败仍应保留服务端已返回的消耗", async (t) => {
  const f = await fixture(t, () => ({ choices: [{ message: { content: "truncated" }, finish_reason: "length" }], usage }));
  const r = await callOpenAi(f.def, null, "test", 3);

  assert.equal(r.ok, false);
  assert.equal(r.usage?.totalTokens, 130);
});
test("R6 相同文件连续读取的重复输入观测", async (t) => {
  const f = await fixture(t, (id, n) =>
    id === "head" ? (n === 1 ? tool("submit_task", job("a")) : "已完成") : n <= 6 ? tool("read_file", { path: "data.txt" }) : "done",
  );
  fs.writeFileSync(path.join(f.cwd, "data.txt"), "x".repeat(16000));
  const r = await f.run();
  const copies = f.prompts.a.map((p) => (p.match(/x{32,}/g) || []).reduce((n, x) => n + x.length, 0));
  assert.ok(
    copies.every((n) => n <= 16000),
    "repeated page must have one copy at most per request",
  );

  assert.equal(r.exit, 0);
});
test("R7 不同时返回总量与分项的 API 组合应逐次合计", async (t) => {
  const f = await fixture(t, (id, n) =>
    id === "head"
      ? n === 1
        ? tool("submit_task", job("a"))
        : "done"
      : {
          choices: [{ message: { content: n === 1 ? tool("list_files") : "ok" } }],
          usage: n === 1 ? { total_tokens: 90 } : { prompt_tokens: 30, completion_tokens: 10 },
        },
  );
  const r = await f.run();
  const out = r.trace.find((e) => e.k === "delegate_result");

  assert.equal(out.tokens, 130);
});
test("R8 不返回 usage 的请求不应作为零成本成功样本", async (t) => {
  const f = await fixture(t, (id, n) =>
    id === "head" ? (n === 1 ? tool("submit_task", job("a")) : "done") : { choices: [{ message: { content: "done" } }] },
  );
  const r = await f.run();
  const stat = JSON.parse(fs.readFileSync(path.join(f.logs, "metrics.json"), "utf8")).a;

  assert.equal(stat.measured, 0);
});
test("R9 同批前三个长结论不应遮住第四项失败", async (t) => {
  const f = await fixture(t, (id, n) => {
    if (id === "head") return n === 1 ? tool("submit_tasks", { tasks: [job("a"), job("b"), job("c"), { ...job("a"), task: "独立验收" }] }) : "完成";
    if (id === "a" && n === 2) return { error: { message: "LAST_TASK_FAILED" } };
    return id.repeat(11970) + "END_" + id;
  });
  const r = await f.run();
  const rows = r.trace.filter((e) => e.k === "delegate_result");
  const failed = rows.find((e) => !e.ok);
  assert.equal(rows.length, 4);
  assert.ok(failed?.error?.includes("LAST_TASK_FAILED"));
  const visible = f.prompts.head.some((p) => p.includes("LAST_TASK_FAILED") && p.includes(failed.id));

  assert.ok(visible, "Unseen worker failure in a long batch");
});
test("R10 组长主动要求记录实际验收结果时协议是否支持", async (t) => {
  const f = await fixture(t, (id, n, body) => {
    if (id !== "head") return "CHECK_COMPLETE";
    if (n === 1) return tool("submit_task", job("a"));
    if (n === 2) {
      const delegation = body.match(/delegation: (d[0-9a-f]+)/)?.[1];
      assert.ok(delegation);
      return tool("record_verification", { ids: [delegation], command: "fixture-check", passed: true, summary: "CHECK_COMPLETE" });
    }
    return "完成";
  });
  const r = await f.run();

  assert.equal(r.exit, 0);
});

test("流式回答长度截断后保留末帧缓存用量，禁止执行残缺 JSON", async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const part of [{ choices: [{ delta: { content: tool("write_file") }, finish_reason: "length" }] }, { choices: [], usage }])
      res.write("data: " + JSON.stringify(part) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const r = await callOpenAi({ openai: { baseUrl: "http://127.0.0.1:" + server.address().port } }, null, "test", 3);
  assert.equal(r.ok, false);
  assert.equal(r.text, "");
  assert.equal(r.usage.totalTokens, 130);
  assert.equal(r.usage.cachedInputTokens, 100);
});
test("API 组长与成员分别累计缓存和未上报用量", async (t) => {
  const f = await fixture(t, (id, n) => {
    if (id === "head") return n === 1 ? tool("submit_task", job("a")) : "ok";
    return n === 1 ? tool("list_files") : { choices: [{ message: { content: "finished" } }] };
  });
  const r = await f.run();
  const member = r.trace.find((e) => e.k === "delegate_result");
  assert.equal(r.final.tokens, 260);
  assert.equal(r.final.cachedTokens, 200);
  assert.equal(member.tokens, 130);
  assert.equal(member.cachedTokens, 100);
  assert.equal(member.missingUsage, 1);
});

test("遇到带 HTTP 日期的 429 时转为可用的等待秒数", async (t) => {
  const until = new Date(Date.now() + 90000).toUTCString();
  const server = http.createServer((req, res) => {
    res.writeHead(429, { "retry-after": until, "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "rate limit exceeded" }, usage }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const def = { type: "openai", openai: { baseUrl: "http://127.0.0.1:" + server.address().port, model: "demo" } };
  const result = await callOpenAi(def, null, "test", 3);
  assert.equal(result.ok, false);
  assert.match(result.error, /Retry-After: (8[5-9]|90)/);
  assert.equal(result.usage.totalTokens, 130);
});
