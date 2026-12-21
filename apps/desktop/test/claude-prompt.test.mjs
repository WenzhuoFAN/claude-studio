import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { calls, finish, opts, project, settings, studio } from "./run-fixture.mjs";

const team = ["codex", "deepseek", "gemini"].map(id => ({ id, builtin: id, name: id, enabled: true }));
function request(child) {
  const arg = name => child.args[child.args.indexOf(name) + 1];
  const bridge = JSON.parse(fs.readFileSync(arg("--mcp-config"), "utf8")).mcpServers["mao-bridge"];
  return { system: arg("--append-system-prompt"), env: bridge.env, message: JSON.parse(child.input).message.content.at(-1).text };
}

test("Claude keeps a compact team prompt, dispatch and approval tools, and the configured policy", async () => {
  const config = { ...settings, hardRules: { custom: ["test-policy-42"] } };
  const app = studio(config, team);
  await app.start("审查项目", project, "p", opts);
  const { system, message, env } = request(calls[0]);
  finish(calls[0]);
  // The standard three-person case used to inject >9k characters, before MCP tool schemas.
  assert.ok(system.length < 6000, "standard lead prompt: " + system.length);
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
