import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { claudeHelp } from "./fake-leads.mjs";
import { calls, finish, opts, project, settings, stageBlob, studio } from "./run-fixture.mjs";

const { deepseekApi } = await import("../../../packages/bridge/src/deepseek.ts");
const team = ["codex", "deepseek", "gemini"].map(id => ({ id, builtin: id, name: id, enabled: true }));
function request(child) {
  const arg = name => child.args[child.args.indexOf(name) + 1];
  const bridge = JSON.parse(fs.readFileSync(arg("--mcp-config"), "utf8")).mcpServers["mao-bridge"];
  return { system: arg("--append-system-prompt"), env: bridge.env, message: JSON.parse(child.input).message.content.at(-1).text };
}

test("Claude keeps a compact team prompt, dispatch and approval tools, and the configured policy", async () => {
  const config = { ...settings, hardRules: { custom: ["test-policy-42"] } };
  const app = studio(config, team, undefined, () => "own");
  await app.start("审查项目", project, "p", opts);
  const { system, message, env } = request(calls[0]);
  finish(calls[0]);
  // Count UTF-8 bytes, since CJK and ASCII have very different token density.
  // A Mac adds its permission rules (273 bytes).
  assert.ok(Buffer.byteLength(system) < (process.platform === "darwin" ? 6000 : 6000 - 273), "standard lead prompt bytes: " + Buffer.byteLength(system));
  assert.ok(calls[0].args.includes("--chrome"));
  assert.equal(calls[0].env.CLAUDE_CODE_DISABLE_CFC_PROMPT, "1", "the studio has its own browser rules");
  for (const name of ["Read", "Edit", "Bash(grep *)", "Bash(find *)", "mcp__claude-in-chrome"]) assert.ok(calls[0].args.includes(name), name);
  // Naming these on a Mac loads two tools that Claude Code no longer needs there.
  for (const name of ["Glob", "Grep"]) assert.equal(calls[0].args.includes(name), process.platform === "win32", name);
  for (const name of ["fresh", "retryOf", "dependsOn", "requireVerified", "审查结论", "tabs_context_mcp"]) assert.ok(system.includes(name), name);
  assert.equal(system.split("test-policy-42").length, 2);
  assert.match(env.MAO_HARD_RULES, /test-policy-42/);
  assert.equal(env.MAO_DEPUTY, "gemini");
  assert.equal(env.MAO_SMART_SPLIT, "1");
  for (const tool of ["submit_tasks", "wait_all", "consult_deputy", "review_changes", "begin_verification", "record_verification", "claim_files"]) {
    assert.ok(system.includes(tool), tool);
    assert.ok(calls[0].args.includes("mcp__mao-bridge__" + tool), tool);
  }
  assert.ok(message.includes("审查项目") && message.includes(project));
});

test("the bridge learns which engine DeepSeek has in this turn, and its Harness alone needs extra rules", async () => {
  for (const [who, own] of [[team[1], true], [deepseekApi({ ...team[1], type: "builtin" }), false]]) {
    const app = studio(settings, [team[0], { type: "builtin", ...who }]);
    await app.start("审查项目", project, "p", opts);
    const { system, env } = request(calls.at(-1));
    finish(calls.at(-1));
    assert.equal(env.MAO_DEEPSEEK_API, own ? undefined : "1");
    assert.equal(system.includes("DeepSeek 命令提醒"), own);
    assert.match(system, /delegate_to_deepseek/);
  }
});

const unused = ["ScheduleWakeup", "ReportFindings", "ListAgents"];
const denied = args => args.slice(args.indexOf("--disallowedTools") + 1);
test("tools that cannot work in the studio stay out of every request, in each permission mode", async () => {
  const app = studio(settings, team);
  for (const permission of ["whitelist", "auto", "full", "plan"]) {
    await app.start("检查项目", project, "p", { ...opts, permission });
    const { args, env } = calls.at(-1);
    for (const name of unused) assert.ok(denied(args).includes(name), permission + " " + name);
    assert.equal(env.CLAUDE_CODE_DISABLE_CRON, "1");
    finish(calls.at(-1));
  }
});

test("live availability updates reach Claude on resume without changing its cached system instructions", async () => {
  let alert = "余额充足";
  const app = studio(settings, team, id => ({ ok: true, note: id === "codex" ? alert : "" }));
  const m = await app.start("问题一", project, "p", opts);
  const first = request(calls[0]);
  calls[0].line({ type: "system", subtype: "init", session_id: "one" });
  finish(calls[0]);
  alert = "额度紧张";
  await app.send(m.id, "问题二");
  const next = request(calls[1]);
  finish(calls[1]);
  assert.ok(calls[1].args.includes("--resume"));
  assert.ok(first.message.includes("余额充足"));
  assert.match(next.message, /codex.*额度紧张/);
  assert.doesNotMatch(next.message, /余额充足/);
  assert.equal(first.system, next.system);
  assert.ok(!calls[1].args.includes("--system-prompt-snapshot"), "unchanged policy keeps a stable system prompt");
});

test("a solo Claude group omits inactive dispatch guidance, then picks up new members and permissions", async () => {
  const group = { id: "solo", name: "独立", lead: "claude", members: [] };
  const app = studio({ ...settings, groupPresets: [group] }, team);
  const m = await app.start("独自处理", project, "p", { ...opts, groupId: "solo" });
  const solo = request(calls[0]);
  calls[0].line({ type: "system", subtype: "init", session_id: "solo-session" });
  finish(calls[0]);
  assert.doesNotMatch(solo.system, /submit_tasks|consult_deputy|delegate_to_deepseek/);
  assert.equal(solo.env.MAO_SMART_SPLIT, undefined);
  assert.equal(JSON.parse(solo.env.MAO_GROUP).members.length, 0);
  group.members.push({ id: "codex" });
  app.setOptions(m.id, { ...opts, groupId: "solo", permission: "plan" });
  await app.send(m.id, "只做计划");
  const next = request(calls[1]);
  finish(calls[1]);
  assert.ok(calls[1].args.includes("plan"));
  assert.ok(calls[1].args.includes("--system-prompt-snapshot") && calls[1].args.includes("off"));
  assert.equal(next.env.MAO_PERMISSION, "plan");
  assert.match(next.system, /submit_tasks/);
  assert.match(next.message, /codex/);
  assert.doesNotMatch(next.system, /delegate_to_deepseek/);
});

test("new conversations share only stable rules while keeping their own board and attachment paths", async () => {
  const app = studio(settings, team);
  const trials = [];
  for (const task of ["独立对话一", "独立对话二"]) {
    const m = await app.start(task, project, "p", opts);
    const child = calls.at(-1);
    const { system, message, env } = request(child);
    finish(child);
    assert.equal(env.MAO_CONVERSATION_ID, m.id);
    assert.ok(child.args.includes(env.MAO_ATTACH_DIR));
    assert.ok(message.includes(m.id) && message.includes(env.MAO_ATTACH_DIR));
    trials.push({ system, message, id: m.id, path: env.MAO_ATTACH_DIR });
  }
  assert.notEqual(trials[0].path, trials[1].path);
  assert.ok(!trials[1].message.includes(trials[0].id));
  assert.equal(trials[0].system, trials[1].system);
});

test("separate the actual request from Studio status on both opening and resumed messages", async () => {
  const app = studio(settings, team, () => ({ ok: true, note: "可用" }));
  const m = await app.start("直接告诉我项目状态", project, "p", opts);
  const first = request(calls[0]);
  calls[0].line({ type: "system", subtype: "init", session_id: "one" });
  finish(calls[0]);
  await app.send(m.id, "第一行\n第二行");
  const next = request(calls[1]);
  finish(calls[1]);
  assert.ok(first.message.endsWith("\n\n[当前用户请求]\n直接告诉我项目状态"));
  assert.ok(next.message.endsWith("\n\n[当前用户请求]\n第一行\n第二行"));
});

test("short commands and mixed or ambiguous requests retain the complete team, permissions and browser", async () => {
  const app = studio(settings, team, undefined, () => "own");
  let rules;
  for (const task of [
    "继续", "提交", "发版", "改一下", "你有哪些工具？", "你好，查一下项目", "只回复项目状态", "不用工具吗？",
    "请解释‘不用工具’这个短语", "不分工，查状态", "仅回结果，委派Codex审查",
    "不用工具，交给组员查", "不用工具，除非出错", "不用工具，怎么分工", "不用工具，改为用浏览器",
  ]) {
    await app.start(task, project, "p", opts);
    const c = calls.at(-1);
    const { system, message } = request(c);
    finish(c);
    assert.ok(c.args.includes("--chrome") && c.args.includes("mcp__mao-bridge__delegate_to_codex"));
    assert.ok(!c.args.includes("--tools"));
    assert.equal(system, rules ??= system);
    assert.ok(message.endsWith(task));
  }
});

test("simple chat needs neither a manual directive nor a title model, even after restarting Studio", async () => {
  const cfg = { ...settings, hardRules: { custom: ["reply-policy-27"] }, claudeModel: "opus", claudeEffort: "high" };
  let app = studio(cfg, team, undefined, () => "own");
  const first = "请用通俗易懂的语言解释一下什么是闭包？";
  const { id } = await app.start(first, project, "p", opts);
  const messages = [first, "再举个例子", "直接告诉我1+1等于几？", "只回复 OK", "谢谢"];
  for (const [index, text] of messages.entries()) {
    if (index) {
      app = studio(cfg, team, undefined, () => "own");
      await app.send(id, text);
    }
    const child = calls[index];
    assert.ok(child.args.includes("--tools"), text);
    assert.equal(child.args[child.args.indexOf("--tools") + 1], "");
    assert.ok(!child.args.includes("--mcp-config") && !child.args.includes("--allowedTools"));
    assert.ok(child.args.includes("--no-chrome") && child.args.includes("--strict-mcp-config"));
    assert.ok(child.args.includes("--system-prompt-snapshot") && child.args.includes("off"));
    assert.ok(child.args.includes("opus") && child.args.includes("high"));
    assert.equal(child.args.includes("chat-session"), index > 0);
    const system = child.args[child.args.indexOf("--append-system-prompt") + 1];
    assert.match(system, /reply-policy-27/);
    assert.doesNotMatch(system, /按用户要求仅用文字/);
    assert.equal(JSON.parse(child.input).message.content.at(-1).text, text);
    child.line({ type: "system", subtype: "init", session_id: "chat-session" });
    finish(child);
  }
  assert.equal(app.meta(id).titleBy, "auto");
  assert.equal(studio(cfg, team).meta(id).titleBy, "auto");
  assert.equal(calls.length, messages.length);
  assert.deepEqual(app.events(id).filter(e => e.k === "user").map(e => e.text), messages);
  assert.deepEqual(app.events(id).filter(e => e.k === "result").map(e => e.claudeMode), messages.map(() => "auto"));
  await app.send(id, "继续");
  const work = calls.at(-1);
  const { system, message, env } = request(work);
  assert.ok(work.args.includes("--resume") && work.args.includes("chat-session") && work.args.includes("--chrome"));
  assert.ok(work.args.includes("mcp__mao-bridge__delegate_to_codex") && work.args.includes("mcp__mao-bridge__submit_tasks"));
  assert.equal(env.MAO_SMART_SPLIT, "1");
  assert.ok(message.includes(project) && message.includes(id) && message.includes("codex"));
  assert.match(system, /consult_deputy/);
  work.line({ type: "system", subtype: "init", session_id: "chat-session" });
  finish(work);
  assert.equal(app.events(id).filter(e => e.k === "result").at(-1).claudeMode, "normal");
  await app.send(id, "再举个例子");
  assert.ok(calls.at(-1).args.includes("--mcp-config"));
  finish(calls.at(-1));
});

test("local chat recognition requires a complete, self-contained intent", async () => {
  const { replyMode: claudeReplyMode } = await import("../../../packages/bridge/src/reply.ts");
  for (const text of [
    "你好", "您好！", "在吗？", "你好，在吗？", "早上好呀", "嗨👋", "谢谢你！", "晚安", "你是谁？", "聊聊天吧",
    "你好，你叫什么名字？", "你还在吗？", "嗨，你好呀", "你好，最近怎么样？", "跟我聊聊天吧", "Hello, how are you?",
    "请介绍一下你自己", "你好，请回复OK", "你好，只回一个OK就好", "测试一下，只回复OK", "你好，我想和你聊聊天",
    "Hi!", "Hello there", "Good morning!", "Thank you!", "How are you?", "只回复OK。", "请只回答「收到」", "Just reply YES.",
    "1+1？", "直接告诉我1+1等于几？", "17 × 23 = ?", "一加一等于几", "请问 2.5 + 3 等于多少？", "What is 2 + 2?",
    "帮我算一下1+1等于几", "1+1等于多少呢", "1+1=多少？", "请问，１＋１是多少？",
    "什么是闭包？", "用一句话解释闭包", "请用通俗易懂的语言解释一下什么是闭包？", "解释一下递归和迭代的区别",
    "光合作用是什么意思？", "为什么天空是蓝色的？", "TCP 和 UDP 有什么区别？", "What is recursion?", "Explain binary search.",
    "请简单地解释一下什么是光合作用？", "闭包是什么，举个例子", "用通俗的话说一下什么是API", "你知道为什么天空是蓝色的吗？",
    "什么是并发？", "解释并行计算", "什么是后端开发", "解释一下闭包，并举一个例子", "什么是前后端分离",
    "讲个笑话", "写一首关于春天的诗", "把“早上好”翻译成英文", "翻译成中文：Good morning", "Tell me a joke!",
    "可以讲个笑话吗？", "给我讲个故事", "讲一个睡前故事", "请帮我写一首有关月亮的小诗", "把“Good morning!”翻成中文",
  ]) assert.equal(claudeReplyMode(text, false), "auto", text);
  for (const text of ["再举个例子", "给我举个例子", "简单点", "换个说法", "能再详细一点吗？", "Why?", "换成英文"]) {
    assert.equal(claudeReplyMode(text, false), undefined, text);
    assert.equal(claudeReplyMode(text, true), "auto", text);
  }
  for (const text of [
    "", "?", "好的", "可以", "同意", "做吧", "下一步", "继续", "go on", "OK，继续", "发布", "你好，继续修复",
    "解释一下", "解释下", "解释一下原因", "是什么", "什么意思", "为什么不能打开", "解释上一步", "解释刚才发生的事",
    "讲个笑话再提交", "1+1，然后发邮件", "你好\n运行测试", "告诉我今天几点", "现在几点？", "今天天气怎么样？",
    "我有哪些组员", "你能做什么？", "你现在是什么模型？", "什么是你当前的工作组", "为什么这个项目跑不起来",
    "为什么刚才失败了？", "为什么部署失败", "解释一下这里的闭包", "什么是当前分支", "解释日志", "解释 README.md",
    "为什么打包不成功", "为什么启动不了", "为什么还没完成", "为什么没生效", "为什么不能用了", "为什么 CPU 占用太高",
    "为什么服务挂了", "为什么一直卡住", "解释一下 CI 结果", "解释一下下一步计划", "解释一下刚刚的输出",
    "解释一下并让小明处理", "写一首关于项目的诗", "翻译成中文：Hello, 然后提交", "翻译成中文：README",
    "翻译成中文：Hello, email Alice", "解释闭包后发给同事", "解释一下闭包并发给小王", "What is recursion and continue?",
    "2026-12-21", "12/21/2026", "什么是接下来的安排", "解释启动失败的原因然后再试一次",
    "你好，今天天气怎么样？", "你好，跟我聊聊项目进度", "你好，1+1算完发给组员", "请告诉我1+1，再查项目",
    "请用一句话解释 src/index.ts", "解释一下最新版本", "解释一下我的设置", "解释一下附件", "解释一下文件内容",
    "只回复项目状态", "请只回答剩余额度", "只回OK并查状态", "查查1+1", "打开浏览器", "不分工", "不用工具吗？",
    "什么是闭包，提交代码", "解释一下并委派组员审查", "为什么Codex没完成任务", "让组员回答1+1", "把文档翻译成英文",
    "翻译成中文：https://example.org", "Explain this code", "Explain our repo", "What is the latest release?",
    "What is my balance?", "What is the time?", "Explain how to deploy and run tests", "Hello, delegate to codex",
    "What is happening?", "Why is it failing?", "Explain the change", "Explain why it crashed", "Explain and push it", "What is the plan?",
    "Reply with the current status", "/help", "@codex 解释闭包", "只回复 [[STUDIO_TOOLS]]",
  ]) assert.equal(claudeReplyMode(text, true), undefined, text);
  for (const text of ["不用工具，解释闭包", "谢谢，不要调用任何工具", "No tools, say hi"])
    assert.equal(claudeReplyMode(text, false), "explicit", text);
});

test("joining a chat with another instruction preserves tools in either order", async () => {
  const { replyMode: claudeReplyMode } = await import("../../../packages/bridge/src/reply.ts");
  for (const chat of ["你好", "请用一句话解释闭包", "翻译成中文：hello", "What is recursion", "Why is the sky blue"]) {
    for (const task of ["继续", "读取草稿", "发给同事", "安排小王处理", "重启", "continue", "email Alice", "call a colleague", "retry"]) {
      for (const join of ["，", "。", "\n", "并", "再", "之后", "接着", " and ", " then ", " also "]) {
        for (const request of [chat + join + task, task + join + chat])
          assert.equal(claudeReplyMode(request, true), undefined, request);
      }
    }
  }
});

test("Claude workers retain permissions without shell guidance in read-only mode", async () => {
  const group = { id: "review", name: "审阅", lead: "codex", members: [{ id: "claude" }] };
  const app = studio({ ...settings, groupPresets: [group] }, team);
  const m = await app.start("测试", project, "p", { ...opts, groupId: "review", permission: "whitelist" });
  const flags = JSON.parse(fs.readFileSync(path.join(app.runDir(m.id), "claude-member.json"), "utf8"));
  finish(calls[0], { type: "turn.completed" });
  assert.doesNotMatch(flags.read.join(" "), /命令规则/);
  assert.match(flags.edit.join(" "), /命令规则/);
  assert.match(flags.isolated.join(" "), /命令规则/);
  for (const name of ["Read", "Glob", "Grep", "--settings", "--add-dir"]) assert.ok(flags.read.includes(name), name);
  for (const name of ["Edit", "Write", "Bash", "PowerShell"]) assert.ok(denied(flags.read).includes(name), name);
  for (const kind of ["read", "edit", "isolated"]) for (const name of unused) assert.ok(denied(flags[kind]).includes(name), kind + " " + name);
});

test("explicit tool-free turns keep model, rules and transcript and restore the entire team on normal follow-up", async () => {
  const cfg = { ...settings, hardRules: { custom: ["reply-policy-27"] }, claudeModel: "opus", claudeEffort: "high" };
  const app = studio(cfg, team, undefined, () => "own");
  const { id } = await app.start("不用工具，解释闭包", project, "p", opts);
  const reply = (child) => {
    assert.ok(child.args.includes("--tools") && child.args[child.args.indexOf("--tools")+1] === "");
    assert.ok(child.args.includes("--no-chrome") && child.args.includes("--strict-mcp-config"));
    assert.ok(child.args.includes("--system-prompt-snapshot") && child.args.includes("off"));
    assert.ok(!child.args.includes("--mcp-config") && !child.args.includes("--allowedTools"));
    assert.ok(child.args.includes("opus") && child.args.includes("high"));
    assert.match(child.args[child.args.indexOf("--append-system-prompt")+1], /reply-policy-27/);
    child.line({type:"system", subtype:"init", session_id:"text-session"});
    finish(child);
  };
  reply(calls[0]);
  assert.equal(app.events(id).find(e => e.k === "result").claudeMode, "explicit");
  await app.send(id,"再举个例子，不要调用任何工具。");
  reply(calls[1]);
  await app.send(id,"请拆分任务并检查项目");
  const normal = calls[2];
  const {system,message,env} = request(normal);
  finish(normal);
  assert.ok(normal.args.includes("text-session") && normal.args.includes("--resume") && normal.args.includes("--chrome"));
  assert.ok(normal.args.includes("mcp__mao-bridge__submit_tasks") && normal.args.includes("mcp__mao-bridge__review_changes"));
  assert.ok(system.includes("reply-policy-27") && system.includes("consult_deputy"));
  assert.equal(env.MAO_SMART_SPLIT,"1");
  assert.ok(message.includes(env.MAO_ATTACH_DIR) && message.includes(id));
});

test("older Claude Code without prompt refresh safely keeps full tools", async (t) => {
  claudeHelp.supported = false;
  t.after(() => { claudeHelp.supported = true; });
  const app = studio(settings, team);
  for (const text of ["不用工具，介绍闭包", "你好"]) {
    await app.start(text, project, "p", opts);
    assert.ok(calls.at(-1).args.includes("--mcp-config"));
    assert.ok(!calls.at(-1).args.includes("--system-prompt-snapshot"));
    finish(calls.at(-1));
  }
});

const toolsSignal = "[[STUDIO_TOOLS]]";
const signalResult = {
  type: "result", subtype: "success", is_error: false, result: toolsSignal, total_cost_usd: 0.25,
  usage: { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 80, output_tokens: 8 },
  num_turns: 1, duration_ms: 2000,
};
const assistant = text => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const session = { type: "system", subtype: "init", session_id: "auto-chat" };

test("Claude can request the full team once, with one user turn and both usage readings", async () => {
  const app = studio({ ...settings, claudeModel: "opus", claudeEffort: "high" }, team, undefined, () => "own");
  const { id } = await app.start("什么是星图？", project, "p", opts);
  const chat = calls[0];
  assert.ok(chat.args.includes("--tools"));
  assert.ok(chat.args[chat.args.indexOf("--append-system-prompt") + 1].includes(toolsSignal));
  chat.line(session);
  chat.line(assistant(toolsSignal));
  chat.line(signalResult);
  assert.equal(calls.length, 1, "wait for Claude to close before resuming its session");
  assert.equal(app.events(id).some(e => e.k === "result" || e.k === "exit" || e.k === "text"), false);
  chat.close();
  assert.equal(app.isRunning(id), true);
  assert.equal(app.meta(id).tokens.claude, 100);
  assert.equal(calls.length, 2);
  const full = calls[1];
  const { system, message, env } = request(full);
  assert.ok(full.args.includes("--resume") && full.args.includes("auto-chat") && full.args.includes("--chrome"));
  assert.ok(full.args.includes("opus") && full.args.includes("high"));
  assert.ok(full.args.includes("mcp__mao-bridge__delegate_to_codex") && full.args.includes("mcp__mao-bridge__review_changes"));
  assert.ok(!full.args.includes("--tools") && !system.includes(toolsSignal));
  assert.equal(env.MAO_SMART_SPLIT, "1");
  assert.equal(env.MAO_PERMISSION, "whitelist");
  assert.ok(message.includes(id) && message.includes(project) && message.includes("codex") && message.endsWith("什么是星图？"));
  full.line(session);
  full.line(assistant("已核实"));
  finish(full, { ...signalResult, total_cost_usd: 1, result: "已核实", num_turns: 2, duration_ms: 3000,
    usage: { input_tokens: 1, cache_creation_input_tokens: 50, cache_read_input_tokens: 140, output_tokens: 9 } });
  const events = app.events(id);
  assert.equal(calls.length, 2);
  assert.equal(app.meta(id).status, "done");
  assert.equal(app.meta(id).tokens.claude, 300);
  assert.equal(app.meta(id).cachedTokens.claude, 220);
  assert.equal(app.meta(id).costUsd, 1);
  assert.ok(!JSON.stringify(events).includes(toolsSignal));
  assert.deepEqual(events.filter(e => e.k === "user").map(e => e.text), ["什么是星图？"]);
  assert.deepEqual(events.filter(e => e.k === "text").map(e => e.text), ["已核实"]);
  assert.equal(events.filter(e => e.k === "exit").length, 1);
  const results = events.filter(e => e.k === "result");
  assert.equal(results.length, 1);
  assert.equal(results[0].claudeMode, "restored");
  const { tokens, cachedTokens, cacheCreationTokens, outputTokens, turns, durationSec, costUsd, ok } = results[0];
  assert.deepEqual([tokens, cachedTokens, cacheCreationTokens, outputTokens, turns, durationSec, costUsd, ok], [300, 220, 60, 17, 3, 5, 1, true]);
});

test("live messages survive a tool request and the original question is never dispatched twice", async () => {
  const app = studio();
  const { id } = await app.start("你好", project, "p", opts);
  const chat = calls[0];
  chat.line(session);
  await app.steer(id, "委派组员审查", [], "steer");
  assert.doesNotMatch(chat.input, /委派组员/);
  finish(chat, signalResult);
  const work = calls[1];
  assert.ok(request(work).message.endsWith("你好"));
  work.line(session);
  finish(work);
  assert.equal(calls.length, 3);
  assert.equal(request(calls[2]).message.split("委派组员审查").length, 2);
  finish(calls[2]);
  const events = app.events(id);
  assert.equal(events.filter(e => e.k === "steer_ack").length, 1);
  assert.equal(events.filter(e => e.k === "user").length, 2);
  assert.equal(events.filter(e => e.k === "result").length, 2);
});

test("restoration keeps this turn's model and access, leaving next-message permissions untouched", async () => {
  const app = studio();
  const { id } = await app.start("你好", project, "p", { ...opts, claudeModel: "opus", permission: "whitelist" });
  calls[0].line(session);
  app.setOptions(id, { ...opts, claudeModel: "sonnet", permission: "auto", allowOnce: ["Bash(example)"] });
  finish(calls[0], signalResult);
  const work = calls[1];
  assert.ok(work.args.includes("opus") && !work.args.includes("Bash(example)"));
  assert.equal(request(work).env.MAO_PERMISSION, "whitelist");
  assert.deepEqual(app.meta(id).options.allowOnce, ["Bash(example)"]);
  work.line(session);
  finish(work);
  await app.send(id, "继续");
  assert.ok(calls[2].args.includes("sonnet") && calls[2].args.includes("Bash(example)"));
  assert.equal(request(calls[2]).env.MAO_PERMISSION, "auto");
  assert.equal(app.meta(id).options.allowOnce, undefined);
  finish(calls[2]);
});

test("an intervening Claude quota limit prevents a second request and hands the original task off once", async () => {
  let blocked = false;
  const app = studio(settings, team, name => name === "claude" && blocked
    ? { ok: false, note: "quota exceeded" } : { ok: true, note: "" });
  const { id } = await app.start("什么是星图？", project, "p", opts);
  calls[0].line(session);
  blocked = true;
  finish(calls[0], signalResult);
  const next = calls[1];
  assert.equal(next.command, "fake-codex");
  assert.equal(next.input.split("什么是星图？").length, 2);
  assert.ok(!next.input.includes(toolsSignal));
  next.line({ type: "item.completed", item: { type: "agent_message", text: "已接手" } });
  finish(next, { type: "turn.completed" });
  assert.equal(app.meta(id).tokens.claude, 100);
  assert.equal(app.events(id).filter(e => e.k === "user").length, 1);
});

test("missing usage on one leg stays unknown and a late result does not re-add the first leg", async () => {
  const app = studio();
  const { id } = await app.start("你好", project, "p", opts);
  calls[0].line(session);
  calls[0].line(assistant(toolsSignal));
  finish(calls[0], { ...signalResult, result: "", usage: undefined });
  const work = calls[1];
  work.line(session);
  work.line({ ...signalResult, result: "已核实", total_cost_usd: 1 });
  finish(work, { ...signalResult, result: "收到补充", total_cost_usd: 1.5 });
  const receipts = app.events(id).filter(e => e.k === "result");
  assert.deepEqual(receipts.map(e => [e.claudeMode, e.tokens, e.costUsd, e.missingUsage]),
    [["restored", 100, 1, 1], ["normal", 100, 0.5, undefined]]);
  assert.equal(app.meta(id).tokens.claude, 200);
  assert.equal(app.meta(id).missingUsage.claude, 1);
  assert.equal(app.meta(id).costUsd, 1.5);
});

test("an interrupted tool-enabled process cannot make the chat-only reading look complete", async () => {
  const app = studio();
  const { id } = await app.start("你好", project, "p", opts);
  calls[0].line(session);
  finish(calls[0], signalResult);
  calls[1].line(session);
  calls[1].close(1);
  const receipts = app.events(id).filter(e => e.k === "result");
  assert.equal(calls.length, 2);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].ok, false);
  assert.equal(receipts[0].claudeMode, "restored");
  assert.equal(receipts[0].tokens, 100);
  assert.equal(receipts[0].missingUsage, 1);
  assert.equal(app.meta(id).missingUsage.claude, 1);
  assert.equal(app.meta(id).status, "failed");
});

test("a control message is neither a fallback loop nor permission to retry failures, stopped or explicit answers", async () => {
  for (const mode of ["stop", "crash", "error", "explicit", "example", "answered", "repeat"]) {
    const app = studio();
    const before = calls.length;
    const { id } = await app.start(mode === "explicit" ? "不用工具，解释闭包" : "你好", project, "p", opts);
    const c = calls.at(-1);
    c.line(session);
    if (mode === "answered") c.line(assistant("早上好！"));
    c.line({ ...signalResult, result: mode === "example" ? "示例 " + toolsSignal : toolsSignal, is_error: mode === "error" });
    if (mode === "stop") app.stop(id);
    c.close(mode === "crash" ? 1 : 0);
    if (mode === "repeat") {
      assert.equal(calls.length, before + 2);
      finish(calls.at(-1), signalResult);
    }
    assert.equal(calls.length - before, mode === "repeat" ? 2 : 1, mode);
    assert.equal(app.isRunning(id), false);
    assert.equal(app.meta(id).tokens.claude, mode === "repeat" ? 200 : 100);
    if (["crash", "error", "repeat"].includes(mode)) assert.equal(app.meta(id).status, "failed");
    if (mode === "stop") assert.equal(app.meta(id).status, "stopped");
    if (mode === "example") assert.equal(app.events(id).find(e => e.k === "text").text, "示例 " + toolsSignal);
    if (mode === "answered") assert.equal(app.events(id).find(e => e.k === "text").text, "早上好！");
  }
});

test("native argv preserves the empty Claude tools list, including on Windows", async () => {
  const app = studio(settings, team);
  await app.start("No tools, say hi", project, "p", opts);
  const { args } = calls[0];
  finish(calls[0]);
  const raw = execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...args],
    { encoding: "utf8", windowsHide: true });
  const received = JSON.parse(raw);
  assert.deepEqual(received, args);
  assert.ok(received.includes("--tools"));
  assert.equal(received[received.indexOf("--tools") + 1], "");
});

test("changed rules on resume override Claude's saved prompt, including after restarting Studio", async () => {
  const policy = { ...settings, hardRules: { custom: ["initial-policy"] } };
  const app = studio(policy, team);
  const m = await app.start("工作", project, "p", opts);
  calls[0].line({ type: "system", subtype: "init", session_id: "saved-prompt" });
  finish(calls[0]);
  const reopened = studio({ ...policy, hardRules: { custom: ["new-policy"] } }, team);
  for (const text of ["继续", "再继续"]) {
    await reopened.send(m.id, text);
    const child = calls.at(-1);
    const { system } = request(child);
    assert.ok(child.args.includes("saved-prompt"));
    assert.ok(child.args.includes("--system-prompt-snapshot") && child.args.includes("off"));
    assert.ok(system.includes("new-policy") && !system.includes("initial-policy"));
    child.line({ type: "system", subtype: "init", session_id: "saved-prompt" });
    finish(child);
  }
});

test("a live change of task during a tool-free answer reaches a capable process once", async () => {
  const app = studio(settings, team, undefined, () => "own");
  const {id} = await app.start("只回复收到，不用工具。", project, "p", opts);
  const first = calls[0];
  first.line({type:"system", subtype:"init", session_id:"first-reply"});
  await app.steer(id,"委派组员核对",[],"steer");
  await new Promise(r => setImmediate(r));
  assert.doesNotMatch(first.input,/委派组员核对/);
  finish(first);
  const next = calls[1];
  assert.ok(next.args.includes("--chrome") && next.args.includes("first-reply"));
  assert.equal(next.input.split("委派组员核对").length,2);
  finish(next);
  assert.equal(calls.length,2);
});

test("attachments, permission approvals and established workflows keep the normal tool set", async () => {
  const app = studio(settings, team);
  const q = "摘要，不用工具";
  for (const text of [q, "你好"]) {
    const attachments = (await stageBlob("test.txt","text/plain",Buffer.from("sample"))).files;
    await app.start(text, project, "p", opts, attachments);
    assert.ok(calls.at(-1).args.includes("--mcp-config"));
    finish(calls.at(-1));
    await app.start(text, project, "p", {...opts,allowOnce:["Bash(example)"]});
    assert.ok(calls.at(-1).args.includes("Bash(example)"));
    finish(calls.at(-1));
    for (const options of [{ permission: "plan" }, { paths: [{ path: project, write: false }] }]) {
      await app.start(text, project, "p", { ...opts, ...options });
      assert.ok(calls.at(-1).args.includes("--mcp-config"));
      finish(calls.at(-1));
    }
  }
  const m = await app.start("核查项目",project,"p",opts);
  calls.at(-1).line({type:"system",subtype:"init",session_id:"work-session"});
  finish(calls.at(-1));
  await app.send(m.id,q);
  assert.ok(calls.at(-1).args.includes("--mcp-config"));
  finish(calls.at(-1));
});

test("Claude uses only Read for a named document, preserves policy, then restores the complete team on the same session", async () => {
  const app = studio({ ...settings, hardRules: { custom: ["file-policy"] } }, team, undefined, () => "own");
  const { id } = await app.start("读取 note.txt，只返回代号", project, "p", opts);
  const first = calls[0];
  assert.equal(first.args[first.args.indexOf("--tools") + 1], "Read");
  assert.ok(first.args.includes("--no-chrome") && !first.args.includes("--mcp-config"));
  assert.match(first.args[first.args.indexOf("--append-system-prompt") + 1], /file-policy/);
  first.line(session);
  first.line({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "read", name: "Read", input: { file_path: "note.txt" } }] },
  });
  finish(first, { ...signalResult, result: "SUN42" });
  await app.send(id, "刚才读到的代号是什么？");
  assert.equal(calls[1].args[calls[1].args.indexOf("--tools") + 1], "");
  calls[1].line(session);
  finish(calls[1], { ...signalResult, result: "SUN42" });
  await app.send(id, "接下来改一下");
  assert.ok(calls[2].args.includes("auto-chat") && calls[2].args.includes("--chrome"));
  assert.ok(request(calls[2]).message.includes(project));
  finish(calls[2]);
  assert.deepEqual(
    app
      .events(id)
      .filter((e) => e.k === "result")
      .map((e) => e.claudeMode),
    ["files", "auto", "normal"],
  );
});

test("a failed file request does not authorize recalling an unconfirmed answer", async () => {
  const app = studio(settings, team);
  const { id } = await app.start("读取 note.txt，只返回代号", project, "p", opts);
  calls[0].line(session);
  finish(calls[0], { ...signalResult, result: "missing", is_error: true, subtype: "error_during_execution" });
  assert.equal(app.meta(id).status, "failed");
  await app.send(id, "刚才读到的代号是什么？");
  assert.ok(calls[1].args.includes("--mcp-config"));
  assert.ok(request(calls[1]).message.includes(project));
  finish(calls[1]);
});
