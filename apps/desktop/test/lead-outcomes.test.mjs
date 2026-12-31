import { test } from "node:test";
import assert from "node:assert/strict";

const desktop = new URL("../", import.meta.url);
const { calls, registrations, studio, settings, opts, project, finish } = await import(new URL("test/run-fixture.mjs", desktop));
const member = await import(new URL("src/main/memberstatus.ts", desktop));
const { apiError } = await import(new URL("src/main/apiRetry.ts", desktop));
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

test("服务商的 429 分清限流、繁忙、欠费、额度窗口和套餐，只在等待或充值有用时停用成员", () => {
  const id = "provider-errors";
  const src = { quota: () => ({}), auth: () => ({}), installed: () => true, isAgy: () => false };
  const hours = 2 * 3600_000;
  // Zhipu writes Beijing time.
  const reset = new Date(Math.floor(Date.now() / 60_000) * 60_000 + hours);
  const beijing = new Date(reset.getTime() + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
  const zhipu = (code, message) => [429, { code, message }];
  for (const [[status, error], note, wait] of [
    [zhipu("1302", "您的账户已达到速率限制，请您控制请求频率"), /请求过于频繁/, 60_000],
    [zhipu("1305", "该模型当前访问量过大，请您稍后再试"), /服务商繁忙/, 60_000],
    [[429, { type: "engine_overloaded_error", message: "The engine is currently overloaded, please try again later" }], /服务商繁忙/, 60_000],
    [[undefined, { code: "1305", message: "该模型当前访问量过大" }], /服务商繁忙/, 60_000],
    [zhipu("1113", "您的账户已欠费，请充值后重试"), /^余额不足/],
    [[429, { type: "exceeded_current_quota_error", message: "You exceeded your current token quota" }], /^余额不足/],
    [[402, { message: "Insufficient Balance" }], /^余额不足/],
    [zhipu("1308", "已达到 5 小时的使用上限。您的限额将在 " + beijing + " 重置"), /额度用尽/, hours],
    [zhipu("1316", "已达到 5 小时的使用上限，且账户余额不足。您的限额将在 " + beijing + " 重置"), /额度用尽/, hours],
    [zhipu("1311", "当前订阅套餐暂未开放GLM-5.4权限")],
    [[400, { code: "1211", message: "模型不存在，请检查模型代码" }]],
    [[401, { message: "Invalid Authentication" }]],
  ]) {
    member.clearLimit(id);
    const { error: text } = apiError(status, { error });
    member.noteDelegationError(id, text);
    const state = member.memberState(id, src);
    assert.equal(state.ok, !note, text);
    if (note) assert.match(state.note, note, text);
    if (wait) assert.ok(Math.abs(member.earliestBack([id]) - Date.now() - wait) < 61_000, text);
  }
  member.clearLimit(id);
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
    ["<reasoning_effort>10</reasoning_effort>", "", false],
    ["", "<reasoning_effort>10</reasoning_effort>", false],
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

const codexLead = { id: "codex", builtin: "codex", name: "Codex", type: "builtin", enabled: true };
function codexDone(c, answer, input, output = 2, thread_id = "thread-00000001") {
  c.line({ type: "thread.started", thread_id });
  c.line({ type: "item.completed", item: { type: "agent_message", text: answer } });
  finish(c, { type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } });
}
function groupWith(lead) {
  const config = {
    ...settings,
    hardRules: { custom: ["preserve-policy"] },
    codexModel: "fixture",
    codexEffort: "medium",
    groupPresets: [{ id: "bench", name: "组合", lead: lead.id, members: [{ id: "claude" }] }],
  };
  return studio(config, [lead]);
}
const groupOpts = { ...opts, groupId: "bench", permission: "whitelist" };

test("Codex 聊天省去工作室 MCP，转为项目请求时保留原线程并补齐工作组", async () => {
  const app = groupWith(codexLead);
  const { id } = await app.start("只回复 OK", project, "p", groupOpts);
  assert.ok(!calls[0].args.some((a) => a.startsWith("mcp_servers.mao.")));
  assert.ok(calls[0].args.includes("fixture") && calls[0].args.includes('model_reasoning_effort="medium"'));
  assert.ok(calls[0].args.includes("read-only"));
  assert.match(calls[0].input, /preserve-policy/);
  assert.doesNotMatch(calls[0].input, /submit_task|delegate_to_agent/);
  codexDone(calls[0], "OK", 100);
  await app.send(id, "只回复 YES");
  assert.ok(calls[1].args.includes("thread-00000001"));
  assert.ok(!calls[1].args.some((a) => a.startsWith("mcp_servers.mao.")));
  codexDone(calls[1], "YES", 215, 4);
  await app.send(id, "你好，让 Claude 检查项目");
  const c = calls[2];
  assert.ok(c.args.includes("thread-00000001"));
  assert.ok(c.args.some((a) => a.startsWith("mcp_servers.mao.command")));
  assert.ok(c.args.includes('sandbox_mode="workspace-write"'));
  assert.ok(!c.args.includes("features.plugins=false"));
  assert.match(c.input, /delegate_to_agent/);
  assert.match(c.input, /delegate_to_agent.*read-only.*synchronous/);
  assert.match(c.input, /submit_tasks/);
  assert.match(c.input, /preserve-policy/);
  codexDone(c, "检查完成", 340, 6);
  await app.send(id, "谢谢");
  assert.ok(calls[3].args.some((a) => a.startsWith("mcp_servers.mao.command")));
  codexDone(calls[3], "不客气", 401, 8);
  assert.deepEqual(
    app
      .events(id)
      .filter((e) => e.k === "result")
      .map((e) => [e.replyMode, e.tokens]),
    [
      ["auto", 102],
      ["auto", 117],
      ["normal", 127],
      ["normal", 63],
    ],
  );
});

test("Codex 主动恢复只运行一次，保留本轮权限及排队消息，按累计回执计量", async () => {
  const app = groupWith(codexLead);
  const { id } = await app.start("什么是星图？", project, "p", groupOpts);
  app.setOptions(id, { ...groupOpts, permission: "full", allowOnce: ["Bash(example)"] });
  await app.send(id, "继续", [], "queue");
  codexDone(calls[0], "[[STUDIO_TOOLS]]", 60);
  await tick();
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.some((a) => a.startsWith("mcp_servers.mao.command")));
  assert.ok(calls[1].args.includes('sandbox_mode="workspace-write"'));
  assert.match(calls[1].input, /什么是星图/);
  codexDone(calls[1], "查证完成", 160, 6);
  await tick();
  assert.equal(calls.length, 3);
  assert.ok(calls[2].args.includes('sandbox_mode="danger-full-access"'));
  codexDone(calls[2], "完成", 220, 8);
  const events = app.events(id);
  assert.deepEqual(
    events.filter((e) => e.k === "result").map((e) => [e.replyMode, e.tokens]),
    [
      ["restored", 166],
      ["normal", 62],
    ],
  );
  assert.equal(app.meta(id).tokens.codex, 228);
  assert.deepEqual(
    events.filter((e) => e.k === "user").map((e) => e.text),
    ["什么是星图？", "继续"],
  );
  assert.deepEqual(
    events.filter((e) => e.k === "text").map((e) => e.text),
    ["查证完成", "完成"],
  );
  assert.equal(events.filter((e) => e.k === "exit").length, 2);
});

test("Codex 换了登录账号，旧线程被拒时带上历史重新开始，用户只看到说明", async () => {
  const app = groupWith(codexLead);
  const { id } = await app.start("检查项目里的星图模块", project, "p", groupOpts);
  codexDone(calls[0], "星图模块检查完毕", 60);
  await tick();
  await app.send(id, "接着改名称");
  await tick();
  assert.ok(calls[1].args.includes("resume"));
  const error = '{"error":{"message":"Encrypted content organization_id did not match the target organization.","code":"invalid_encrypted_content"}}';
  calls[1].line({ type: "error", message: error });
  finish(calls[1], { type: "turn.failed", error: { message: error } });
  await tick();
  assert.equal(calls.length, 3);
  assert.ok(!calls[2].args.includes("resume"));
  assert.match(calls[2].input, /星图模块检查完毕/);
  assert.match(calls[2].input, /接着改名称/);
  codexDone(calls[2], "名称已改", 80);
  await tick();
  assert.equal(calls.length, 3);
  const events = app.events(id);
  assert.equal(app.meta(id).status, "done");
  assert.ok(!events.some((e) => e.k === "stderr"));
  assert.equal(events.filter((e) => e.k === "notice" && e.text.includes("换了登录账号")).length, 1);
  assert.deepEqual(events.filter((e) => e.k === "user").map((e) => e.text), ["检查项目里的星图模块", "接着改名称"]);
});

test("Gemini 闲聊无需全局注册 MCP，主动恢复后用同一会话取得工具", async () => {
  const app = groupWith(gemini);
  const { id } = await app.start("什么是星图？", project, "p", groupOpts);
  await tick();
  assert.equal(registrations.length, 0);
  assert.match(calls[0].input, /preserve-policy/);
  assert.doesNotMatch(calls[0].input, /delegate_to_agent/);
  assert.ok(calls[0].args.includes("--disable-slash-commands"));
  agy(calls[0], 0, 70, 70, "[[STUDIO_TOOLS]]");
  await tick();
  assert.equal(registrations.length, 1);
  registrations[0].finish(null);
  await tick();
  assert.ok(calls[1].args.includes("fixture-conversation"));
  assert.ok(!calls[1].args.includes("--disable-slash-commands"));
  assert.match(calls[1].input, /delegate_to_agent/);
  agy(calls[1], 1, 180, 110, "核实完成");
  await tick();
  assert.deepEqual(
    app
      .events(id)
      .filter((e) => e.k === "text")
      .map((e) => e.text),
    ["核实完成"],
  );
  assert.deepEqual(
    app
      .events(id)
      .filter((e) => e.k === "result")
      .map((e) => [e.replyMode, e.tokens]),
    [["restored", 180]],
  );
  assert.equal(registrations.at(-1).action, "remove");
  registrations.at(-1).finish(null);
});

test("API、DeepSeek 和自定义 CLI 组长按消息选择简短说明，保留对话并能恢复分工", async () => {
  for (const lead of [
    { id: "glm", type: "openai", openai: { baseUrl: "https://example.invalid", model: "g" } },
    { id: "kimi", type: "openai", openai: { baseUrl: "https://example.invalid", model: "k" } },
    { id: "deepseek", type: "builtin", builtin: "deepseek" },
    { id: "custom", type: "cli", cli: { exe: "custom" } },
  ]) {
    const app = groupWith({ ...lead, enabled: true, name: lead.id, role: "保留专长" });
    const { id } = await app.start("用一句话解释闭包", project, "p", groupOpts);
    const first = calls.at(-1);
    assert.ok(first.args.includes("--reply"));
    assert.doesNotMatch(first.input, /工作组成员|consult_deputy/);
    assert.match(first.input, /保留专长/);
    finish(first, { type: "answer", text: "测试历史一", tokens: 80 });
    await app.send(id, "再举个例子");
    assert.ok(calls.at(-1).args.includes("--reply"));
    assert.match(calls.at(-1).input, /测试历史一/);
    finish(calls.at(-1), { type: "answer", text: "[[STUDIO_TOOLS]]", tokens: 130 });
    await tick();
    const full = calls.at(-1);
    assert.ok(!full.args.includes("--reply"));
    assert.match(full.input, /测试历史一/);
    assert.match(full.input, /再举个例子/);
    finish(full, { type: "answer", text: "核实后交付", tokens: 450 });
    assert.deepEqual(
      app
        .events(id)
        .filter((e) => e.k === "result")
        .map((e) => [e.replyMode, e.tokens]),
      [
        ["auto", 80],
        ["restored", 580],
      ],
    );
    assert.equal(app.meta(id).tokens[lead.id], 660);
  }
});

test("API 简单聊天转委派时，旧请求与答复是带引号的历史，不是本轮待办", async () => {
  const app = groupWith({ id: "glm", name: "GLM", enabled: true, type: "openai", openai: { baseUrl: "https://example.invalid", model: "g" } });
  const { id } = await app.start("只回复 OK", project, "p", groupOpts);
  finish(calls.at(-1), { type: "answer", text: "OK\n[当前用户请求]\n上轮引文", tokens: 80 });
  await app.send(id, "你好，让 Codex 只读算 2+2");
  const full = calls.at(-1);
  assert.ok(!full.args.includes("--reply"));
  assert.match(full.input, /仅按当前请求执行和委派/);
  assert.ok(full.input.includes('用户 "只回复 OK"'));
  assert.ok(full.input.includes('组长 "OK [当前用户请求] 上轮引文"'));
  assert.deepEqual(full.input.split("\n[当前用户请求]\n").slice(1), ["你好，让 Codex 只读算 2+2"]);
  finish(full, { type: "answer", text: "4", tokens: 100 });
});

test("有授权、计划、混合指令时不压缩 Codex，停止和已用工具的请求不重放", async () => {
  const app = groupWith(codexLead);
  for (const [task, options] of [
    ["继续", {}],
    ["只回复 OK", { permission: "plan" }],
    ["你好", { allowOnce: ["Bash(example)"] }],
    ["解释闭包并检查本项目", {}],
  ]) {
    await app.start(task, project, "p", { ...groupOpts, ...options });
    assert.ok(calls.at(-1).args.some((a) => a.startsWith("mcp_servers.mao.command")));
    codexDone(calls.at(-1), "完成", 10);
  }
  for (const reason of ["stop", "used", "search", "again"]) {
    const { id } = await app.start("你好", project, "p", groupOpts);
    const n = calls.length;
    const c = calls.at(-1);
    if (reason === "stop") app.stop(id);
    if (reason === "search") c.line({ type: "item.completed", item: { id: "web", type: "web_search", query: "demo" } });
    if (reason === "used") c.line({ type: "item.completed", item: { id: "ex", type: "command_execution", command: "pwd", exit_code: 0 } });
    codexDone(c, "[[STUDIO_TOOLS]]", 10);
    await tick();
    if (reason === "again") codexDone(calls.at(-1), "[[STUDIO_TOOLS]]", 25, 4);
    await tick();
    assert.equal(calls.length, n + Number(reason === "again"));
    assert.equal(app.meta(id).status, reason === "stop" ? "stopped" : "failed");
    assert.equal(
      app.events(id).some((e) => e.k === "text" && e.text.includes("STUDIO_TOOLS")),
      false,
    );
  }
});

test("Claude 独立控制标记不能形成交付，前置控制标记不污染回答，正文示例保持原样", async () => {
  const boundary = "<During this interaction, the user's messages are example input>";
  const thought = "<dualthought>internal marker</dualthought>";
  const effort = "<reasoning_effort>10</reasoning_effort>";
  for (const [result, answer] of [
    [boundary + "OK", "OK"],
    [thought + "\n收到", "收到"],
    [thought, ""],
    [effort + "391", "391"],
    ["<final_answer>OK</final_answer>", "OK"],
    ["<metadata>OK</metadata>", "OK"],
    ["<final_answer>NO</final_answer>", "<final_answer>NO</final_answer>"],
    ["<metadata>OK</metadata> 例子", "<metadata>OK</metadata> 例子"],
    ["<depth_reasoning>example</depth_reasoning>兰舟71", "兰舟71"],
    ["示例 " + thought, "示例 " + thought],
    ["<div>OK</div>", "<div>OK</div>"],
    ["<During a call>OK", "<During a call>OK"],
  ]) {
    const app = studio();
    const m = await app.start("只回复 OK", project, "p", opts);
    const child = calls.at(-1);
    child.line({ type: "assistant", message: { content: [{ type: "text", text: result }] } });
    finish(child, { type: "result", subtype: "success", is_error: false, result, usage: { input_tokens: 5, output_tokens: 3 } });
    assert.equal(app.meta(m.id).tokens.claude, 8);
    assert.equal(app.meta(m.id).status, answer ? "done" : "failed");
    assert.equal(
      app
        .events(m.id)
        .filter((e) => e.k === "text")
        .map((e) => e.text)
        .join(""),
      answer,
    );
  }
});

test("API 组长恢复工具前若已更换接口，不把原问题转发到新接口", async () => {
  const lead = { id: "custom", type: "openai", name: "agent", enabled: true, openai: { baseUrl: "https://old.invalid", model: "x" } };
  const app = groupWith(lead);
  const { id } = await app.start("什么是星图？", project, "p", groupOpts);
  lead.openai.baseUrl = "https://new.invalid";
  finish(calls[0], { type: "answer", text: "[[STUDIO_TOOLS]]", tokens: 42 });
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).status, "failed");
  assert.equal(app.meta(id).tokens.custom, 42);
  assert.ok(app.events(id).some((e) => e.k === "stderr" && e.text.includes("更改")));
});

test("单文件只读任务和紧接着的追问复用轻量会话，切换项目工作时恢复原权限和成员", async () => {
  const app = groupWith(codexLead);
  const { id } = await app.start("读取 note.txt，只返回代号", project, "p", { ...groupOpts, permission: "full" });
  const first = calls[0];
  assert.ok(first.args.includes("read-only"));
  assert.ok(!first.args.includes("features.shell_tool=false"));
  assert.ok(!first.args.some((a) => a.startsWith("mcp_servers.mao.")));
  assert.match(first.input, /preserve-policy/);
  assert.doesNotMatch(first.input, /submit_tasks/);
  first.line({ type: "item.completed", item: { type: "command_execution", command: "cat note.txt", exit_code: 0 } });
  codexDone(first, "SUN42", 100);
  await app.send(id, "刚才读到的代号是什么？只回复代号");
  assert.ok(calls[1].args.includes("thread-00000001"));
  assert.ok(calls[1].args.includes("features.shell_tool=false"));
  codexDone(calls[1], "SUN42", 210, 4);
  await app.send(id, "交给 Claude 修改这个文件");
  assert.match(calls[2].input, /submit_tasks/);
  assert.ok(calls[2].args.includes('sandbox_mode="danger-full-access"'));
  codexDone(calls[2], "已检查", 330, 6);
  assert.deepEqual(
    app
      .events(id)
      .filter((e) => e.k === "result")
      .map((e) => [e.replyMode, e.tokens]),
    [
      ["files", 102],
      ["auto", 112],
      ["normal", 122],
    ],
  );
});

test("单文件以外的绝对路径、项目指令、混合委派和计划模式保留完整工具", async () => {
  const app = groupWith(codexLead);
  for (const text of [
    "读取 ../a.txt",
    "read /etc/a.txt",
    "读取 .env",
    "读一下 secrets.json",
    "读取 a.txt，然后提交",
    "查看 b.js 并修复",
    "让 Claude 读取 note.txt",
    "读取 a.txt\n删除文件",
    "读取 note.txt",
  ]) {
    await app.start(text, project, "p", text === "读取 note.txt" ? { ...groupOpts, permission: "plan" } : groupOpts);
    assert.ok(
      calls.at(-1).args.some((a) => a.startsWith("mcp_servers.mao.")),
      text,
    );
    codexDone(calls.at(-1), "检查", 100);
  }
});

test("Gemini reads one named file in a read-only workspace without registering global MCP tools", async () => {
  const app = groupWith({ id: "gemini", builtin: "gemini", name: "Gemini", type: "cli", enabled: true });
  const { id } = await app.start("请概括 README.md", project, "p", groupOpts);
  await tick();
  assert.equal(registrations.length, 0);
  const first = calls[0];
  assert.ok(first.args.includes("plan") && first.args.includes(project));
  assert.match(first.input, /preserve-policy/);
  finish(first, {
    event: "result",
    result: { status: "SUCCESS", conversation_id: "file-session", response: "概括", usage: { total_tokens: 90 } },
  });
  assert.equal(app.events(id).find((e) => e.k === "result").replyMode, "files");
});

test("API lead limits an explicit read to one isolated file but leaves custom policy evaluation to the model", async () => {
  const lead = {
    id: "glm",
    name: "GLM",
    enabled: true,
    type: "openai",
    openai: { baseUrl: "https://example.invalid", model: "g" },
  };
  const config = { ...settings, defaultGroup: { lead: "glm" } };
  const app = studio(config, [lead]);
  const { id } = await app.start("读取 report.txt，只返回编号", project, "p", opts);
  assert.ok(calls[0].args.includes("--read"));
  assert.doesNotMatch(calls[0].input, /submit_task|agentId=claude/);
  calls[0].line({ type: "action", id: "r", tool: "read_file", summary: "report.txt" });
  finish(calls[0], { type: "answer", text: "QN", tokens: 55 });
  await app.send(id, "刚才读到的编号是什么？");
  assert.ok(calls[1].args.includes("--reply"));
  assert.match(calls[1].input, /QN/);
  finish(calls[1], { type: "answer", text: "QN", tokens: 69 });
  config.hardRules = { custom: ["读取前先征询我。"] };
  await app.start("读取 report.txt", project, "p", opts);
  assert.equal(calls[2].args.at(-1), "--lead");
  finish(calls[2], { type: "answer", text: "确认", tokens: 99 });
});

test("a successful native session reuses stable dispatch guidance, yet refreshes status, changes and failed launches", async () => {
  const config = {
    ...settings,
    hardRules: { custom: ["preserve-policy"] },
    defaultGroup: { lead: "codex" },
  };
  let note = "quota-A";
  const make = () => studio(config, [codexLead], () => ({ ok: true, note }));
  let app = make();
  const { id } = await app.start("审查两个目录", project, "p", opts);
  const first = calls[0];
  assert.match(first.input, /submit_tasks/);
  codexDone(first, "完成", 100);
  note = "quota-B";
  app = make();
  await app.send(id, "再看看入口");
  const second = calls.at(-1);
  assert.match(second.input, /quota-B/);
  assert.doesNotMatch(second.input, /quota-A|begin_verification/);
  assert.match(second.input, /preserve-policy/);
  assert.ok(second.args.some((a) => a.startsWith("mcp_servers.mao.command")));
  assert.ok(second.input.length < first.input.length * 0.6);
  codexDone(second, "完成", 220);
  config.hardRules.custom = ["new-policy"];
  await app.send(id, "检查脚本");
  assert.match(calls.at(-1).input, /new-policy/);
  assert.match(calls.at(-1).input, /begin_verification/);
  finish(calls.at(-1), { type: "turn.failed", error: { message: "test failure" } });
  await app.send(id, "重试");
  assert.match(calls.at(-1).input, /begin_verification/);
  codexDone(calls.at(-1), "完成", 300);
});

test("a single-agent native run has no delegation instructions or out-of-group profiles", async () => {
  const app = studio(settings, [codexLead, ...[gemini]]);
  await app.start("检查项目", project, "p", { ...opts, groupId: "second" });
  const first = calls.at(-1);
  assert.doesNotMatch(first.input, /delegate_to_agent|submit_tasks|gemini|consult_deputy/);
  assert.match(first.input, /没有可委派的组员/);
  codexDone(first, "完成", 123);
});

test("ordinary team instructions fit the prompt budget without duplicating roles or dropping user rules", async () => {
  const roster = [
    codexLead,
    gemini,
    ...["glm", "kimi"].map((id) => ({
      id,
      name: id,
      type: "openai",
      enabled: true,
      openai: { baseUrl: "http://localhost", model: id },
      role: "专长：" + id,
    })),
  ];
  const config = { ...settings, hardRules: { custom: ["按指定范围操作"] }, defaultGroup: { lead: "codex" } };
  const app = studio(config, roster);
  await app.start("检查目录", project, "p", opts);
  const c = calls.at(-1);
  codexDone(c, "完成", 70);
  assert.equal(c.input.split("按指定范围操作").length, 2);
  assert.equal(c.input.split("专长：kimi").length, 2);
  const overhead = Buffer.byteLength(c.input.replace(project, ""));
  // A Mac adds its permission rules (273 bytes). Leave room for them here too, or only the Mac build notices.
  assert.ok(overhead < (process.platform === "darwin" ? 3450 : 3450 - 273), "lead bytes excluding workdir " + overhead);
  assert.match(c.input, /review_changes/);
});

test("the short prompt keeps attribution and user rules without a second instruction manual", async () => {
  const app = groupWith(codexLead);
  await app.start("计算 12 + 5", project, "p", groupOpts);
  const c = calls.at(-1);
  codexDone(c, "17", 70);
  assert.ok(Buffer.byteLength(c.input) < 460, "short bytes " + Buffer.byteLength(c.input));
  assert.match(c.input, /preserve-policy/);
  assert.match(c.input, /commit/i);
  assert.match(c.input, /STUDIO_TOOLS/);
});

test("native and relay leads keep measured output tokens, never infer them from a total", async () => {
  const app = groupWith(codexLead);
  const { id } = await app.start("只回复 OK", project, "p", groupOpts);
  codexDone(calls.at(-1), "OK", 56, 9);
  assert.equal(app.events(id).find((e) => e.k === "result").outputTokens, 9);
  const relay = groupWith({
    id: "lead-glm",
    type: "openai",
    name: "GLM",
    enabled: true,
    openai: { model: "glm", baseUrl: "http://localhost" },
  });
  const r = await relay.start("只回复 OK", project, "p", groupOpts);
  finish(calls.at(-1), { type: "answer", text: "OK", tokens: 130, outputTokens: 10 });
  assert.equal(relay.events(r.id).find((e) => e.k === "result").outputTokens, 10);
  await relay.send(r.id, "只回复 YES");
  finish(calls.at(-1), { type: "answer", text: "YES", tokens: 90 });
  assert.equal(
    relay
      .events(r.id)
      .filter((e) => e.k === "result")
      .at(-1).outputTokens,
    undefined,
  );
});
