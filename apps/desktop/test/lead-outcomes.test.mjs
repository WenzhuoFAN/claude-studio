import { test } from "node:test";
import assert from "node:assert/strict";

const desktop = new URL("../", import.meta.url);
const { calls, registrations, studio, settings, opts, project, finish } = await import(new URL("test/run-fixture.mjs", desktop));
const member = await import(new URL("src/main/memberstatus.ts", desktop));
const gemini = { id: "gemini", builtin: "gemini", name: "Gemini", type: "cli", enabled: true };
const tick = () => new Promise((r) => setImmediate(r));
const group = { ...settings, groupPresets: [{ id: "g", name: "Gemini 组长", lead: "gemini", members: [] }] };
async function launch() {
  const app = studio(group, [gemini]);
  const m = await app.start("检查", project, "p", { ...opts, groupId: "g" });
  await tick();
  registrations.at(-1).finish(null);
  await tick();
  return { app, m };
}
function agy(call, i, total, tokens, response = "完成", denied = []) {
  const conversation_id = "fixture-conversation";
  call.line({ event: "init", conversation_id, init: {} });
  if (response)
    call.line({
      event: "step_update",
      step_update: {
        step_index: i,
        step_type: "agent_response",
        state: "DONE",
        conversation_id,
        text_delta: response,
        usage: { total_tokens: tokens },
      },
    });
  finish(call, {
    event: "result",
    result: { conversation_id, num_turns: i + 1, response, usage: { total_tokens: total }, denied_actions: denied, status: "SUCCESS" },
  });
}
test("D1 Gemini 续聊每轮只统计新增用量", async () => {
  const { app, m } = await launch();
  agy(calls[0], 0, 100, 100);
  await app.send(m.id, "继续");
  await tick();
  while (calls.length < 2 && registrations.length <= 3) {
    if (registrations.at(-1).handled) break;
    registrations.at(-1).handled = true;
    registrations.at(-1).finish(null);
    await tick();
  }
  assert.equal(calls.length, 2);
  assert.ok(calls.at(-1).args.includes("--conversation"));
  agy(calls[1], 1, 130, 30);
  const turns = app
    .events(m.id)
    .filter((e) => e.k === "result")
    .map((e) => e.tokens);

  assert.deepEqual(turns, [100, 30]);
});
test("D2 Gemini 当组长时，读取遭拒、没有最终答复不能显示完成", async () => {
  const { app, m } = await launch();
  agy(calls[0], 0, 31, 31, "", [{ display_name: "ReadFile" }]);
  assert.ok(app.events(m.id).some((e) => e.k === "stderr" && e.text.includes("ReadFile")));
  assert.equal(app.meta(m.id).status, "failed");
});
test("D3 Gemini 仅在 result.response 里给出最终答案时也能显示", async () => {
  const { app, m } = await launch();
  finish(calls[0], { event: "result", result: { status: "SUCCESS", response: "只在末帧的结论", usage: { total_tokens: 11 } } });
  const texts = app.events(m.id).filter((e) => e.k === "text");

  assert.ok(texts.some((e) => e.text.includes("只在末帧的结论")));
});
test("D4 额度检查对照，内置与自定义 API 返回相同的明确不可用信号", () => {
  const balance = { available: false, balances: [{ currency: "CNY", total: "0" }], at: Date.now() };
  const q = { deepseek: balance, apiBalances: { custom: balance } };
  const src = { installed: () => true, auth: () => ({}), hasKey: () => true, quota: () => q, isAgy: () => false };

  assert.equal(member.memberState("custom", src).ok, member.memberState("deepseek", src).ok);
});
test("D5 同一个人短期和周额度同时耗尽时，最早恢复时间须满足两个窗口", () => {
  const now = Date.now(),
    q = { codex: { at: now, short: { usedPercent: 100, resetsAt: now + 3600_000 }, weekly: { usedPercent: 100, resetsAt: now + 86400_000 } } };
  const back = member.earliestBack(["codex"], q);

  assert.equal(back, q.codex.weekly.resetsAt);
});
test("D6 观测组长启动时是否参考新鲜的额度状态", async () => {
  const app = studio(settings, [], (id) => ({ ok: id !== "claude", note: "本周额度已耗尽" }));
  const m = await app.start("执行", project, "p", opts);

  const count = calls.length;
  for (const c of calls) finish(c);
  assert.equal(count, 0);
});
test("D7 同一会话的两位可用成员，一个短期仅余 1%，另一个 80%", () => {
  const now = Date.now(),
    weekly = { usedPercent: 10, resetsAt: now + 86400_000 },
    sub = (usedPercent) => ({ at: now, short: { usedPercent, resetsAt: now + 3600_000 }, weekly });
  const src = { installed: () => true, auth: () => ({}), quota: () => ({ codex: sub(99), claude: sub(20) }), isAgy: () => false };

  assert.notEqual(member.quotaLeft("codex", src), member.quotaLeft("claude", src));
  assert.ok(member.memberState("codex", src).note && member.memberState("codex", src).ok);
});
test("D8 Codex 组长只结束回合，没有任何消息、工具或交付", async () => {
  const app = studio();
  const m = await app.start("请求一个答案", project, "p", { ...opts, groupId: "second" });
  finish(calls[0], { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 0 } });
  assert.ok(!app.events(m.id).some((e) => e.k === "text"));

  assert.equal(app.meta(m.id).status, "failed");
});
test("D9 短期限流与总额度用尽的处理差异观测", () => {
  const ref = "mock-rate";
  member.noteDelegationError(ref, "HTTP 429 rate limit exceeded");
  const t = member.earliestBack([ref]);
  const delta = (t - Date.now()) / 60000;

  member.clearLimit(ref);
  assert.ok(delta > 0 && delta <= 2);
});
test("D10 Gemini 组长既有完整答案又有受拒操作时保留答复和提示", async () => {
  const { app, m } = await launch();
  agy(calls[0], 0, 10, 10, "已通过其他步骤确认", [{ display_name: "ReadFile" }]);
  const events = app.events(m.id);
  assert.ok(events.some((e) => e.k === "text" && e.text === "已通过其他步骤确认"));
  assert.ok(events.some((e) => e.k === "stderr" && e.text.includes("ReadFile")));
  assert.equal(app.meta(m.id).status, "done");
});

test("只计算有效且适用当前模型的 GLM 资源包，余额为零或查询失败时不误拦", () => {
  const now = Date.now();
  const balance = {
    at: now,
    balances: [{ currency: "CNY", total: "0" }],
    packs: [
      { unit: "tokens", remaining: 500000, scope: "glm-5-flash", expiresAt: now + 60000 },
      { unit: "tokens", remaining: 800000, scope: "glm-5", expiresAt: now - 1 },
      { unit: "次", remaining: 300000, scope: "搜索" },
    ],
  };
  const src = { installed: () => true, auth: () => ({}), isAgy: () => false, quota: () => ({ apiBalances: { glm: balance } }) };
  assert.ok(member.memberState("glm", src).ok);
  assert.equal(member.quotaLeft("glm", src, "glm-5-flash"), "多");
  assert.notEqual(member.quotaLeft("glm", src, "glm-5"), "多");
  balance.packs.push({ unit: "tokens", remaining: 500000, scope: "通用" });
  assert.equal(member.quotaLeft("glm", src, "glm-5"), "多");
  balance.at = 0;
  assert.equal(member.quotaLeft("glm", src, "glm-5"), "");
  balance.packs = [];
  balance.error = "network";
  balance.at = now;
  balance.available = false;
  assert.ok(member.memberState("glm", src).ok);
});
test("多成员各自需等待所有阻塞窗口解除，再取最早可用时间", () => {
  const now = Date.now(),
    w = (ms) => ({ usedPercent: 100, resetsAt: now + ms });
  const q = { claude: { at: now, short: w(10000), weekly: w(80000) }, codex: { at: now, short: w(35000) } };
  assert.equal(member.earliestBack(["claude", "codex"], q), now + 35000);
});
test("限流时尊重服务端的精确等待秒数，普通错误不改变其他账号状态", () => {
  const before = Date.now();
  member.noteDelegationError("sample", "HTTP 429 rate limit exceeded, Retry-After: 15");
  const reset = member.earliestBack(["sample"]);
  assert.ok(reset >= before + 15000 && reset <= Date.now() + 15000);
  member.clearLimit("sample");
  assert.equal(member.earliestBack(["sample"]), undefined);
});

test("仅提到限流文件不触发冷却，查到余额也不能提前解除 HTTP 429", () => {
  member.noteDelegationError("fixture", "cannot find rate-limit.ts");
  assert.equal(member.earliestBack(["fixture"]), undefined);
  member.noteDelegationError("fixture", "HTTP 429");
  member.clearLimit("fixture", true);
  assert.ok(member.earliestBack(["fixture"]) > Date.now());
  member.clearLimit("fixture");
});
test("Gemini 工具前的进度文字不能代替最终结论", async () => {
  const { app, m } = await launch();
  const c = calls[0];
  c.line({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: "准备检查" } });
  c.line({ event: "step_update", step_update: { step_index: 2, step_type: "tool", state: "ERROR", tool_name: "read_file" } });
  finish(c, { event: "result", result: { status: "SUCCESS", response: "", denied_actions: [{ display_name: "ReadFile" }] } });
  assert.equal(app.meta(m.id).status, "failed");
});
test("Codex 实际交付文件时可无文字，缓存读取单列", async () => {
  const app = studio();
  const m = await app.start("改文件", project, "p", { ...opts, groupId: "second" });
  calls[0].line({ type: "item.completed", item: { id: "file", type: "file_change", status: "completed", changes: [{ path: "test.txt" }] } });
  finish(calls[0], { type: "turn.completed", usage: { input_tokens: 200, cached_input_tokens: 100, output_tokens: 20 } });
  assert.equal(app.meta(m.id).status, "done");
  assert.equal(app.meta(m.id).cachedTokens.codex, 100);
  assert.equal(app.meta(m.id).tokens.codex, 220);
});

test("原生组长退出时，已完成但没收取的异步任务必须提示", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  for (const received of [false, true]) {
    const app = studio();
    const m = await app.start("检查异步收尾", project, "p", opts);
    const lead = calls.at(-1);
    const config = lead.args[lead.args.indexOf("--mcp-config") + 1];
    const { env } = JSON.parse(fs.readFileSync(config, "utf8")).mcpServers["mao-bridge"];
    const id = "d0000000000000003";
    const rows = [
      { k: "delegate", id, who: "codex", task: "检查", expectsReceipt: true },
      { k: "task_started", id, who: "codex" },
      { k: "delegate_result", id, who: "codex", status: "failed", ok: false, error: "failure", answer: "", files: [] },
    ];
    if (received) rows.push({ k: "task_collected", id });
    fs.writeFileSync(path.join(env.MAO_LOG_DIR, "tasks-" + env.MAO_TURN_ID + ".jsonl"), rows.map((e) => JSON.stringify(e) + "\n").join(""));
    finish(lead);
    assert.equal(app.meta(m.id).status, received ? "done" : "failed");
    assert.equal(app.events(m.id).find((e) => e.k === "result").ok, received);
  }
});

test("Claude 仅在结果帧给出答案时也可见，空结果或未收齐不得在工具栏显示本轮完成", async () => {
  for (const answer of ["仅在结果帧", ""]) {
    const app = studio();
    const m = await app.start("检查答复", project, "p", opts);
    finish(calls.at(-1), { type: "result", subtype: "success", is_error: false, result: answer });
    const events = app.events(m.id);
    assert.equal(app.meta(m.id).status, answer ? "done" : "failed");
    assert.equal(
      events.some((e) => e.k === "text" && e.text === answer),
      !!answer,
    );
    assert.equal(events.find((e) => e.k === "result").ok, !!answer);
  }
});
test("Claude 成功写文件但无文字总结时保留交付，只有工具前说明且请求被拒时不算完成", async () => {
  for (const denied of [true, false]) {
    const app = studio();
    const m = await app.start("检查交付", project, "p", opts);
    const c = calls.at(-1);
    c.line({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "准备写入" },
          { type: "tool_use", name: "Write", id: "w", input: { file_path: "a.md" } },
        ],
      },
    });
    c.line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "w", is_error: denied, content: denied ? "denied" : "ok" }] } });
    finish(c, { type: "result", subtype: "success", is_error: false, result: "" });
    assert.equal(app.meta(m.id).status, denied ? "failed" : "done");
  }
});

test("Codex 失败帧上报的总量与缓存仍计入本轮，失败不可被判作完成", async () => {
  const app = studio();
  const m = await app.start("执行", project, "p", { ...opts, groupId: "second" });
  finish(calls[0], {
    type: "turn.failed",
    error: { message: "cancelled upstream" },
    usage: { input_tokens: 120, cached_input_tokens: 100, output_tokens: 10 },
  });
  assert.equal(app.meta(m.id).status, "failed");
  assert.equal(app.meta(m.id).tokens.codex, 130);
  assert.equal(app.meta(m.id).cachedTokens.codex, 100);
});
test("短暂限流支持毫秒与小数秒，服务端 Retry-After 优先", () => {
  const now = Date.now();
  assert.equal(member.resetFrom("try again in 550ms", now), now + 550);
  assert.equal(member.resetFrom("try again in 2.5 seconds", now), now + 2500);
  assert.equal(member.resetFrom("Retry-After: 45 try again in 1 minute", now), now + 45000);
});

test("新资源包立即参与分派，迟到的现金读数不能延长旧包或恢复短期限流", () => {
  const at = Date.now(),
    id = "auto-glm";
  const b = { at: 0, packAt: at, balances: [], packs: [{ scope: "glm-5.3-flash", remaining: 400000, unit: "tokens" }] };
  const src = {
    quota: () => ({ apiBalances: { [id]: b } }),
    auth: () => ({}),
    installed: () => true,
    isAgy: () => false,
    model: () => "glm-5.3-flash",
  };
  assert.equal(member.quotaLeft(id, src), "多");
  b.at = at;
  b.packAt = 0;
  assert.equal(member.quotaLeft(id, src), "");
  member.noteDelegationError(id, "余额不足");
  b.at = Date.now() - 5000;
  b.balances = [{ currency: "CNY", total: "11" }];
  member.clearRecoveredBalance(id, src);
  assert.equal(member.memberState(id, src).ok, false, "an old positive balance cannot clear a newer failure");
  b.balances = [];
  b.packAt = Date.now() - 5000;
  member.clearRecoveredBalance(id, src);
  assert.equal(member.memberState(id, src).ok, false);
  b.packAt = Date.now();
  member.clearRecoveredBalance(id, { ...src, model: () => "glm-5.4" });
  assert.equal(member.memberState(id, src).ok, false);
  member.clearRecoveredBalance(id, src);
  assert.equal(member.memberState(id, src).ok, true);
  member.noteDelegationError(id, "HTTP 429 Retry-After: 40");
  member.clearRecoveredBalance(id, src);
  assert.equal(member.memberState(id, src).ok, false);
  member.clearLimit(id);
});

test("Claude budget-only frames cannot complete an empty turn or hide its measured usage", async () => {
  const marker = "<budget:remaining_tokens>2900</budget:remaining_tokens>";
  const scenarios = [
    [marker, "", false],
    ["", marker, false],
    [marker, "有效答案", true],
    ["有效答案", marker, true],
    ["示例代码 " + marker, "", true],
  ];
  for (const [block, result, valid] of scenarios) {
    const app = studio();
    const m = await app.start("用一句话解释闭包", project, "p", opts);
    const child = calls.at(-1);
    child.line({ type: "assistant", message: { content: [{ type: "text", text: block }] } });
    child.line({ type: "assistant", message: { content: [{ type: "thinking" }] } });
    finish(child, { type: "result", subtype: "success", is_error: false, result,
      usage: { input_tokens: 2, cache_creation_input_tokens: 10371, cache_read_input_tokens: 18938, output_tokens: 90 } });
    const events = app.events(m.id);
    assert.equal(app.meta(m.id).status, valid ? "done" : "failed");
    assert.equal(events.find(e => e.k === "result").ok, valid);
    assert.equal(app.meta(m.id).tokens.claude, 29401);
    assert.equal(app.meta(m.id).cachedTokens.claude, 18938);
    assert.equal(events.some(e => e.k === "text" && e.text === marker), false);
    assert.equal(events.filter(e => e.k === "text").length, valid ? 1 : 0);
    if (!valid) assert.ok(events.some(e => e.k === "stderr" && e.text.includes("答复")));
    assert.equal(calls.at(-1), child);
  }
});
