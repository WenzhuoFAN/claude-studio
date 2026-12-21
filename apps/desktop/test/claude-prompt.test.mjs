import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { claudeHelp } from "./fake-leads.mjs";
import { calls, finish, opts, project, settings, stageBlob, studio } from "./run-fixture.mjs";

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
  assert.ok(Buffer.byteLength(system) < 6000, "standard lead prompt bytes: " + Buffer.byteLength(system));
  assert.ok(calls[0].args.includes("--chrome"));
  for (const name of ["Glob", "Grep", "TodoWrite", "Edit", "mcp__claude-in-chrome"]) assert.ok(calls[0].args.includes(name));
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
  const m = await app.start("直接告诉我1+1等于几？", project, "p", opts);
  const first = request(calls[0]);
  calls[0].line({ type: "system", subtype: "init", session_id: "one" });
  finish(calls[0]);
  await app.send(m.id, "第一行\n第二行");
  const next = request(calls[1]);
  finish(calls[1]);
  assert.ok(first.message.endsWith("\n\n[当前用户请求]\n直接告诉我1+1等于几？"));
  assert.ok(next.message.endsWith("\n\n[当前用户请求]\n第一行\n第二行"));
});

test("ordinary short messages retain the complete team, permissions and browser, just like long tasks", async () => {
  const app = studio(settings, team, undefined, () => "own");
  let rules;
  for (const task of [
    "你好", "1+1？", "提交", "不用工具吗？", "请解释‘不用工具’这个短语", "不分工，查状态", "仅回结果，委派Codex审查",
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
  for (const name of ["Edit", "Write", "Bash", "PowerShell"]) assert.ok(flags.read.slice(flags.read.indexOf("--disallowedTools")+1).includes(name), name);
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
  await app.start("不用工具，介绍闭包", project, "p", opts);
  assert.ok(calls[0].args.includes("--mcp-config"));
  assert.ok(!calls[0].args.includes("--system-prompt-snapshot"));
  finish(calls[0]);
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
  const attachments = (await stageBlob("test.txt","text/plain",Buffer.from("sample"))).files;
  const q = "摘要，不用工具";
  await app.start(q, project, "p", opts, attachments);
  assert.ok(calls.at(-1).args.includes("--mcp-config"));
  finish(calls.at(-1));
  await app.start(q, project, "p", {...opts,allowOnce:["Bash(example)"]});
  assert.ok(calls.at(-1).args.includes("Bash(example)"));
  finish(calls.at(-1));
  const m = await app.start("核查项目",project,"p",opts);
  calls.at(-1).line({type:"system",subtype:"init",session_id:"work-session"});
  finish(calls.at(-1));
  await app.send(m.id,q);
  assert.ok(calls.at(-1).args.includes("--mcp-config"));
  finish(calls.at(-1));
});
