import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { main, calls, registrations, stageBlob, studio, settings, opts, project, agents, fail, finish } from "./run-fixture.mjs";
import { leadChoices, deputyChoices } from "../src/shared/groups.ts";

const custom = [
  { id: "api", type: "openai", name: "自定义 API", enabled: true, openai: { model: "chat", baseUrl: "http://localhost" } },
  { id: "tool", type: "cli", name: "本地助手", enabled: true, cli: { exe: "assistant" } },
  { id: "deepseek", builtin: "deepseek", type: "builtin", name: "DeepSeek", enabled: true },
];
const ledBy = (lead) => ({ ...settings, groupPresets: [{ id: "team", name: "测试组", lead, members: [{ id: "codex" }] }] });

test("all enabled adapters can be leads or deputies", () => {
  const roster = [...agents, ...custom, { ...custom[0], id: "off", enabled: false }];
  assert.deepEqual(
    leadChoices(roster).map((a) => a.id),
    ["claude", "codex", "api", "tool", "deepseek"],
  );
  assert.deepEqual(
    deputyChoices(roster, "codex").map((a) => a.id),
    ["claude", "api", "tool", "deepseek"],
  );
});

test("a custom lead owns the run, keeps its conversation and reports its own usage", async () => {
  const app = studio(ledBy("api"), [...agents, ...custom]);
  const m = await app.start("第一条请求", project, "p", { ...opts, groupId: "team" });
  const call = calls[0];
  assert.equal(call.command, process.execPath);
  assert.equal(call.args.at(-1), "--lead");
  assert.match(call.input, /第一条请求/);
  assert.match(call.input, /Codex/);
  assert.equal(app.activity().api, 1);
  finish(call, { type: "answer", text: "第一条回复", tokens: 19 });
  assert.equal(app.meta(m.id).status, "done");
  assert.equal(app.meta(m.id).tokens.api, 19);
  assert.ok(app.events(m.id).some((e) => e.k === "text" && e.who === "api" && e.text === "第一条回复"));
  await app.send(m.id, "继续");
  assert.match(calls[1].input, /第一条请求[\s\S]+第一条回复[\s\S]+继续/);
  finish(calls[1], { type: "answer", text: "好了" });
});

test("a resumed Claude conversation receives current synced member ids instead of stale ids", async () => {
  const roster = [...agents, {id:"kimi-x5r5",name:"Kimi",type:"openai",enabled:true,canEdit:true,canRun:true,openai:{baseUrl:"https://api.example",model:"kimi"}}];
  const app = studio(settings, roster);
  const m = await app.start("检查项目",project,"p",opts);
  calls[0].line({type:"system",subtype:"init",session_id:"previous-lead-session"});
  finish(calls[0]);
  roster[1] = {...roster[1],id:"kimi-wopc"};
  await app.send(m.id,"继续审核");
  assert.ok(calls[1].args.includes("--resume"));
  assert.match(calls[1].input,/本轮工作组成员 ID.*kimi-wopc/);
  assert.doesNotMatch(calls[1].input,/kimi-x5r5/);
  finish(calls[1]);
});

test("Claude's customized presentation reaches other leads without changing its member id", async () => {
  const profile = { name:"Claude·审查",role:"复杂项目审查",color:"#8967dd" };
  const config = { ...settings,claudeProfile:profile,groupPresets:[{id:"team",name:"测试组",lead:"api",members:[{id:"claude"}],deputy:"claude"}] };
  const app = studio(config,[...agents,...custom]);
  await app.start("检查代码",project,"p",{...opts,groupId:"team"});
  assert.match(calls[0].input,/Claude·审查（agentId=claude）复杂项目审查/);
  finish(calls[0],{type:"answer",text:"完成"});
});

test("coordinator leads can use shared read-only tools in plan mode; a missing lead still fails", async () => {
  for (const lead of ["tool", "deepseek"]) {
    const app = studio(ledBy(lead), [...agents, ...custom]);
    const m = await app.start("计划", project, "p", { ...opts, groupId: "team", permission: "plan" });
    assert.equal(app.meta(m.id).turnLead,lead);
    assert.equal(calls.at(-1).args.at(-1),"--lead");
    assert.match(calls.at(-1).input,/只读/);
    finish(calls.at(-1),{type:"answer",text:"计划完成"});
    assert.equal(app.meta(m.id).status,"done");
  }
  const app=studio(ledBy("missing"),[...agents,...custom]);
  const m=await app.start("计划",project,"p",{...opts,groupId:"team",permission:"plan"});
  assert.equal(app.meta(m.id).status,"failed");
});

test("failed attachment validation never creates a phantom running conversation or changes an existing one", async () => {
  const app = studio();
  const [file] = (await stageBlob("file.txt", "text/plain", Buffer.from("message"))).files;
  fs.unlinkSync(file.path);
  const count = app.list().length;
  await assert.rejects(app.start("first", project, "p", opts, [file]), /附件/);
  assert.equal(app.list().length, count);
  const m = await app.start("second", project, "p", opts);
  finish(calls[0]);
  await assert.rejects(app.send(m.id, "follow-up", [file]), /附件/);
  assert.equal(app.meta(m.id).status, "done");
});

test("a failed Claude result cannot be marked done on process exit code zero", async () => {
  const app = studio();
  const m = await app.start("中文", project, "p", opts);
  finish(calls[0], fail);
  assert.equal(app.meta(m.id).status, "failed");
  await app.send(m.id, "请重试");
  finish(calls[1], { type: "result", subtype: "error_max_turns", result: "限制" });
  assert.equal(app.meta(m.id).status, "failed");
  await app.send(m.id, "再试一次");
  finish(calls[2]);
  assert.equal(app.meta(m.id).status, "done");
});

test("presence counts actual active leads when multiple groups run at the same time", async () => {
  const app = studio();
  await app.start("一", project, "p", { ...opts, groupId: "second" });
  await app.start("二", project, "p", opts);
  const active = app.activity();
  finish(calls[0], { type: "turn.completed" });
  finish(calls[1]);
  assert.equal(active.claude, 1);
  assert.equal(active.codex, 1);
  assert.equal(app.activity().claude, 0);
});

test("quota handoff preserves the end of a long user instruction", async () => {
  const app = studio();
  const m = await app.start("检查", project, "p", opts);
  finish(calls[0]);
  const long = "详细说明".repeat(1650) + "最后要求保留全部文档";
  await app.send(m.id, long);
  finish(calls[1], { ...fail, result: "usage limit reached" });
  assert.equal(calls[2]?.command, "fake-codex");
  calls[2].line({ type: "item.completed", item: { type: "agent_message", text: "已完成检查" } });
  finish(calls[2], { type: "turn.completed" });
  assert.equal(calls[2].input.includes(long), true);
  assert.equal(app.meta(m.id).status, "done");
});

test("a project error mentioning quota.json does not trigger another group", async () => {
  const app = studio();
  const m = await app.start("检查", project, "p", opts);
  finish(calls[0], { ...fail, result: "Cannot parse quota.json in this project" });
  assert.equal(calls.length, 1);
  assert.equal(app.meta(m.id).status, "failed");
});

test("handoff of a queued follow-up does not repeat the previous completed request", async () => {
  const app = studio();
  const m = await app.start("已完成的上一项工作", project, "p", opts);
  await app.steer(m.id, "只检查当前接口", [], "queue");
  finish(calls[0]);
  finish(calls[1], { ...fail, result: "quota exceeded" });
  assert.equal(calls[2]?.command, "fake-codex");
  finish(calls[2], { type: "turn.completed" });
  assert.ok(calls[2].input.includes("只检查当前接口"));
  assert.ok(!calls[2].input.includes("已完成的上一项工作"));
});

test("quota detection recognizes provider errors but ignores project filenames and status chatter", async () => {
  const { isUsageLimit } = await import(new URL("memberstatus.ts", main).href);
  for (const s of [
    "You've hit your 5-hour limit",
    "Usage limit reached",
    "You exceeded your current quota",
    "quota exceeded",
    "RESOURCE_EXHAUSTED",
    "insufficient_quota",
    "rate_limit_error",
    "额度已用尽",
    "余额不足",
  ]) {
    assert.equal(isUsageLimit(s), true, s);
  }
  for (const s of ["Cannot parse quota.json", "rate-limit.ts: failed tests", "额度设置读取失败", "invalid credit balance column"]) {
    assert.equal(isUsageLimit(s), false, s);
  }
});

const gemini = { id: "gemini", builtin: "gemini", name: "Gemini", type: "cli", enabled: true };
const agyGroup = { ...settings, groupPresets: [{ id: "g", name: "Gemini 组长", lead: "gemini", members: [] }] };
const agyOptions = { ...opts, groupId: "g" };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function claudeTurn(call) {
  const arg = name => call.args[call.args.indexOf(name) + 1];
  const settings = call.args.includes("--settings") ? JSON.parse(arg("--settings")) : {};
  const env = JSON.parse(fs.readFileSync(arg("--mcp-config"), "utf8")).mcpServers["mao-bridge"].env;
  return { env, settings, hooks: settings.hooks };
}

test("Claude edit feedback follows the available team on each turn and coexists with attribution and Mac checks", async () => {
  const config = structuredClone(settings);
  const unavailable = new Set();
  const app = studio(config, [...agents, gemini], id => ({ ok: !unavailable.has(id), note: "" }));
  const meta = await app.start("开发窗口工具", project, "p", { ...opts, permission: "full" });
  const first = claudeTurn(calls[0]);
  assert.equal(first.env.MAO_DEPUTY, "gemini");
  assert.equal(first.env.MAO_SMART_SPLIT, "1");
  assert.equal(first.settings.attribution.commit, "");
  const edit = first.hooks.PostToolUse[0].hooks[0];
  assert.equal(edit.type, "mcp_tool");
  assert.equal(edit.server, "mao-bridge");
  assert.deepEqual(edit.input, {event:"PostToolUse", value:"${tool_input.file_path}"});
  const claim = first.hooks.PreToolUse.filter(h => h.matcher === "Write|Edit");
  assert.deepEqual(claim.map(h => h.hooks[0].input), [{event:"PreToolUse", value:"${tool_input.file_path}", edit:"1"}]);
  calls[0].line({type:"system", subtype:"init", session_id:"lead-session"});
  finish(calls[0]);
  unavailable.add("gemini");
  await app.send(meta.id, "继续处理");
  const second = claudeTurn(calls[1]);
  assert.equal(second.env.MAO_DEPUTY, undefined);
  assert.equal(second.env.MAO_SMART_SPLIT, "1");
  finish(calls[1]);
  unavailable.add("codex");
  await app.send(meta.id, "仅剩组长");
  const third = claudeTurn(calls[2]);
  assert.equal(third.env.MAO_SMART_SPLIT, undefined);
  assert.equal(third.hooks?.PostToolUse, undefined);
  assert.ok(third.hooks.PreToolUse.some(h => h.matcher === "Write|Edit"), "claims do not depend on members");
  finish(calls[2]);
  unavailable.clear();
  config.smartSplit = false;
  config.hardRules = {noCoAuthor:false};
  await app.send(meta.id, "整体完成");
  const last = claudeTurn(calls[3]);
  assert.equal(last.env.MAO_SMART_SPLIT, undefined);
  assert.equal(last.hooks?.PostToolUse, undefined);
  assert.equal(last.settings.attribution, undefined);
  const bash = last.hooks.PreToolUse.filter(h => h.matcher === "Bash").map(h => h.hooks[0].input);
  if (process.platform === "darwin") {
    assert.equal(last.env.MAO_MAC_PERMISSIONS, "1");
    assert.deepEqual(bash, [{event:"PreToolUse", value:"${tool_input.command}"}]);
  } else assert.deepEqual(bash, []);
  finish(calls[3]);
});

test("plan mode never enables edit reminders or asks unavailable groups to discuss implementation", async () => {
  const app = studio(settings, [...agents, gemini]);
  await app.start("先分析", project, "p", { ...opts, permission:"plan" });
  const turn = claudeTurn(calls[0]);
  assert.equal(turn.env.MAO_SMART_SPLIT, undefined);
  assert.equal(turn.hooks?.PostToolUse, undefined);
  finish(calls[0]);
});

test("Codex and Gemini preflight results remain visible even when the CLI considers the MCP call successful", async () => {
  const result = {isError:true, content:[{type:"text", text:"辅助功能 未授权"}]};
  const app = studio(agyGroup, [gemini]);
  const meta = await app.start("核验权限", project, "p", agyOptions);
  await tick();
  registrations[0].finish(null);
  await tick();
  calls[0].line({step_update:{step_type:"tool", step_index:1, state:"DONE", tool_name:"call_mcp_tool", tool_info:{parameters:{ToolName:"check_mac_permissions"}, result}}});
  finish(calls[0], {event:"result", result:{status:"SUCCESS"}});
  const other = studio();
  const m = await other.start("检查输入", project, "p", {...opts,groupId:"second"});
  calls[1].line({type:"item.completed",item:{id:"mc1",type:"mcp_tool_call",tool:"check_mac_permissions",result}});
  finish(calls[1], {type:"turn.completed"});
  for (const events of [app.events(meta.id), other.events(m.id)]) {
    const output = events.find(e => e.k==="tool_result");
    assert.ok(output?.isError);
    assert.equal(output.preview, "辅助功能 未授权");
  }
});

test("Codex reports a tool as soon as it begins and records its completion without a duplicate call", async () => {
  const app = studio();
  const m = await app.start("检查工具进度", project, "p", {...opts,groupId:"second"});
  const command = {id:"cmd",type:"command_execution",command:"npm test",status:"in_progress",exit_code:null};
  calls[0].line({type:"item.started",item:command});
  const tools = () => app.events(m.id).filter(e => e.k === "tool" || e.k === "tool_result");
  assert.deepEqual(tools().map(e => [e.k,e.id,e.started,e.summary]), [["tool","cmd",true,"npm test"]]);
  calls[0].line({type:"item.started",item:command});
  calls[0].line({type:"item.completed",item:{...command,description:"运行测试验证改动",status:"completed",exit_code:0}});
  assert.deepEqual(tools().map(e => [e.k,e.id,e.isError]), [["tool","cmd",undefined],["tool_result","cmd",false]]);
  assert.equal(tools()[1].tool.description, "运行测试验证改动");
  calls[0].line({type:"item.completed",item:{id:"late",type:"command_execution",command:"git status",status:"failed",exit_code:1}});
  assert.deepEqual(tools().slice(2).map(e=>[e.k,e.id,e.started,e.isError]), [
    ["tool","late",undefined,undefined], ["tool_result","late",undefined,true],
  ]);
  calls[0].line({type:"item.started",item:{id:"edit",type:"file_change",changes:[],description:"修复应用入口",status:"in_progress"}});
  calls[0].line({type:"item.completed",item:{id:"edit",type:"file_change",changes:[{path:"src/app.ts"}],status:"completed"}});
  assert.equal(tools().at(-1).tool.summary,"src/app.ts");
  assert.equal(tools().at(-1).tool.description,"修复应用入口");
  finish(calls[0], {type:"turn.completed"});
});

test("leads only coordinate when another conversation runs, and the app claims what Codex and Gemini change", async () => {
  const roster = [...agents, gemini];
  const app = studio({ ...settings, groupPresets: [...settings.groupPresets, agyGroup.groupPresets[0]] }, roster);
  const file = path.join(project, "..", "data", "shared", "board.json");
  const board = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { conversations: {}, notes: [] };
  const claims = id => board().conversations[id]?.claims.map(c => c.path) ?? [];
  const until = async done => { for (let i = 0; i < 200 && !done(); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(done()); };
  const changed = (call, ...files) => call.line({type:"item.completed",item:{id:files[0],type:"file_change",status:"completed",changes:files.map(path=>({path}))}});

  const a = await app.start("整理入口", project, "shared", { ...opts, groupId: "second" });
  assert.match(calls[0].input, /没有其他对话在运行.*不用调用 project_status/);
  changed(calls[0], path.join(project, "src", "App.ts"), path.join(project, "..", "outside.txt"));
  await until(() => claims(a.id).length);
  assert.deepEqual(claims(a.id), ["src/app.ts"]);

  const b = await app.start("修改样式", project, "shared", { ...opts, groupId: "g" });
  await tick();
  registrations[0].finish(null);
  await tick();
  assert.match(calls[1].input, /正在运行的其他对话：「整理入口」.*project_status.*claim_files/);
  assert.doesNotMatch(calls[1].input, /没有其他对话在运行/);
  calls[1].line({step_update:{step_type:"tool",state:"DONE",step_index:1,tool_name:"edit_file",tool_info:{parameters:{Path:"src/app.ts"}}}});
  await until(() => board().notes.length === 2);
  assert.deepEqual(new Set(board().notes.map(n => n.to)), new Set([a.id, b.id]));
  assert.match(board().notes[0].text, /「修改样式」修改了「整理入口」占用的文件：src\/app\.ts/);

  const c = await app.start("第三个对话", project, "shared", opts);
  assert.match(calls[2].input, /正在运行的其他对话：/);
  const alone = await app.start("另一个项目", project, "elsewhere", opts);
  assert.doesNotMatch(calls[3].input, /同项目协作/, "Claude's system prompt already covers working alone");
  for (const call of calls.slice()) finish(call, call === calls[1] ? {event:"result",result:{status:"SUCCESS"}} : call === calls[0] ? {type:"turn.completed"} : undefined);
  await until(() => [a, b, c].every(m => !claims(m.id).length));
  assert.equal(app.meta(alone.id).status, "done");
});

test("Gemini reports ACTIVE tool steps before DONE, preserves results and ignores MCP schema reads", async () => {
  const app = studio(agyGroup, [gemini]);
  const m = await app.start("检查工具进度", project, "p", agyOptions);
  await tick();
  registrations[0].finish(null);
  await tick();
  const step = (state, step_index, tool_name, parameters) =>
    calls[0].line({step_update:{step_type:"tool",state,step_index,tool_name,tool_info:{parameters}}});
  step("ACTIVE",1,"read_file",{Path:"/home/example/antigravity-cli/mcp/schema"});
  step("DONE",1,"read_file",{Path:"/home/example/antigravity-cli/mcp/schema"});
  step("ACTIVE",2,"run_command",{CommandLine:"npm test",Description:"检查回归测试"});
  const tools = () => app.events(m.id).filter(e => e.k === "tool" || e.k === "tool_result");
  assert.deepEqual(tools().map(e=>[e.k,e.id,e.started,e.summary]), [["tool","agy-2",true,"npm test"]]);
  assert.equal(tools()[0].description, "检查回归测试");
  step("DONE",2,"run_command",{CommandLine:"npm test"});
  assert.deepEqual(tools().map(e=>[e.k,e.id,e.isError]), [["tool","agy-2",undefined],["tool_result","agy-2",false]]);
  step("ACTIVE",3,"edit_file",{Path:"app.ts"});
  step("ERROR",3,"edit_file",{Path:"app.ts"});
  assert.deepEqual(tools().slice(2).map(e=>[e.k,e.id,e.isError]), [["tool","agy-3",undefined],["tool_result","agy-3",true]]);
  finish(calls[0], {event:"result",result:{status:"SUCCESS"}});
});

test("Claude records even an empty successful tool result so live activity can settle", async () => {
  const app = studio();
  const m = await app.start("检查", project, "p", opts);
  calls[0].line({type:"assistant",message:{content:[{type:"tool_use",id:"read",name:"Read",input:{file_path:"README.md"}}]}});
  const tools = () => app.events(m.id).filter(e => e.k === "tool" || e.k === "tool_result");
  assert.equal(tools()[0].started,true);
  calls[0].line({type:"user",message:{content:[{type:"tool_result",tool_use_id:"read",content:""}]}});
  assert.deepEqual(tools().map(e=>[e.k,e.id,e.isError]), [["tool","read",undefined],["tool_result","read",false]]);
  calls[0].line({type:"assistant",message:{content:[{type:"tool_use",id:"cmd",name:"Bash",input:{command:"du -sh logs",description:"  检查日志目录\n占用空间  "}}]}});
  const command = tools().at(-1);
  assert.equal(command.description, "检查日志目录 占用空间");
  assert.equal(command.summary, "du -sh logs");
  finish(calls[0]);
});

test("parallel Gemini leads share async setup and removing the bridge cannot race the next turn", async () => {
  const app = studio(agyGroup, [gemini]);
  const a = await app.start("检查", project, "p", agyOptions);
  const b = await app.start("补充", project, "p", agyOptions);
  await tick();
  assert.equal(calls.length, 0, "the CLI must wait for MCP registration to succeed");
  assert.equal(app.isRunning(a.id), true);
  assert.equal(app.activity().gemini, 2);
  assert.deepEqual(
    registrations.map((x) => x.action),
    ["add"],
  );
  app.stop(a.id);
  registrations[0].finish(null);
  await tick();
  assert.equal(app.meta(a.id).status, "stopped");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].input.includes("补充"));
  finish(calls[0], { event: "result", result: { status: "SUCCESS", response: "已完成检查" } });
  await tick();
  assert.equal(app.meta(b.id).status, "done");
  await app.send(b.id, "再试一次");
  await tick();
  assert.deepEqual(
    registrations.map((x) => x.action),
    ["add", "remove"],
  );
  registrations[1].finish(null);
  await tick();
  assert.equal(registrations[2].action, "add");
  registrations[2].finish(new Error("registration failed"));
  await tick();
  assert.equal(app.meta(b.id).status, "failed");
  assert.equal(app.isRunning(b.id), false);
  assert.equal(calls.length, 1);
});

test("a disabled group lead cannot silently start Gemini or send it the task", async () => {
  const app = studio(agyGroup, [{ ...gemini, enabled: false }]);
  const m = await app.start("工作", project, "p", agyOptions);
  await tick();
  assert.equal(registrations.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(app.meta(m.id).status, "failed");
});

test("a relayed message queued during Gemini setup is delivered exactly once after the first turn", async () => {
  const app = studio(agyGroup, [gemini]);
  const a = await app.start("任务1", project, "p", agyOptions);
  await app.steer(a.id, "下一项2", [], "queue");
  await tick();
  registrations[0].finish(null);
  await tick();
  assert.ok(!calls[0].input.includes("下一项2"));
  finish(calls[0], { event: "result", result: { status: "SUCCESS", response: "已完成检查", conversation_id: "session-test" } });
  await tick();
  for (const reg of registrations.slice(1)) {
    reg.finish(null);
    await tick();
  }
  if (registrations.length === 3 && calls.length === 1) {
    registrations[2].finish(null);
    await tick();
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input.split("下一项2").length, 2);
  finish(calls[1], { event: "result", result: { status: "SUCCESS", response: "已完成检查" } });
  assert.equal(app.meta(a.id).status, "done");
});

test("a successful quota switch never notifies subscribers that the task has failed midway", async () => {
  const app = studio();
  const published = [];
  app.on("runs", (list) => published.push(list));
  const m = await app.start("开始", project, "p", opts);
  await tick();
  finish(calls[0], { ...fail, result: "usage limit reached" });
  await tick();
  calls[1].line({ type: "item.completed", item: { type: "agent_message", text: "已完成检查" } });
  finish(calls[1], { type: "turn.completed" });
  await tick();
  const states = published.map((list) => list.find((r) => r.id === m.id)?.status);
  assert.ok(!states.includes("failed"), states.join(", "));
  assert.equal(states.at(-1), "done");
  assert.ok(states.includes("running"));
});

test("a restarted conversation reads a split UTF-8 first message and resumes after the last complete record", async (t) => {
  const app = studio();
  const m = await app.start("检查", project, "p", opts);
  finish(calls[0]);
  const dir = app.runDir(m.id);
  const file = path.join(dir, "events.jsonl");
  const text = "长段落".repeat(11000) + "末尾";
  const first = JSON.stringify({ k: "user", seq: 1, text });
  const end = JSON.stringify({ k: "text", seq: 601, text });
  fs.writeFileSync(file, first + "\n" + end + '\n{"seq":602,"k":"text"');
  const next = studio();
  assert.equal(next.firstMessage(m.id), text);
  next.pushExternal(m.id, { k: "notice", text: "new" });
  assert.deepEqual(
    next.events(m.id).map((e) => e.seq),
    [1, 601, 602],
  );
});

test("title generation for a Codex-only group never forwards the first message outside that group", async () => {
  const app = studio();
  const m = await app.start("检查这份仅供本工作组使用的项目设计说明及测试记录", project, "p", { ...opts, groupId: "second" });
  finish(calls[0], { type: "turn.completed" });
  await tick();
  const sent = calls.map((call) => call.command);
  if (calls[1]) finish(calls[1], { result: "项目设计检查" });
  await tick();
  assert.deepEqual(sent, ["fake-codex"]);
  assert.equal(app.meta(m.id).titleBy, "auto");
});

test("a conversation that starts with files alone is called like the first one, also one from an older version", async () => {
  const { attachmentTitle } = await import(new URL("titles.ts", main).href);
  assert.deepEqual([["P01-海岛小镇.md"], ["截屏 2026-12-28 20.46.PNG"], ["Makefile"], [".env"], ["地图.v2.json", "b.md", "c.md"], ["长".repeat(70) + ".md"]].map(attachmentTitle),
    ["P01-海岛小镇", "图片：截屏 2026-12-28 20.46", "Makefile", ".env", "地图.v2 等 3 个文件", "长".repeat(60) + "…"]);
  const app = studio();
  const files = await Promise.all(["P01-海岛小镇.md", "地图、标注.txt"].map(async (name) => (await stageBlob(name, "text/plain", Buffer.from("x"))).files[0]));
  const m = await app.start("", project, "p", opts, files);
  assert.equal(m.title, "P01-海岛小镇 等 2 个文件");
  finish(calls[0]);
  const file = path.join(app.runDir(m.id), "meta.json");
  const reopened = (change) => {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...change }));
    return studio().meta(m.id).title;
  };
  assert.equal(reopened({ title: "附件：P01-海岛小镇.md、地图、标注.txt" }), "P01-海岛小镇 等 2 个文件");
  assert.equal(reopened({ title: "附件：我自己起的", titleBy: "user" }), "附件：我自己起的");
  const typed = await app.start("附件：第一版说明", project, "p", opts);
  finish(calls[1]);
  assert.deepEqual([typed.title, studio().meta(typed.id).title], ["附件：第一版说明", "附件：第一版说明"]);
});

test("long project requests start just one model and manual retitling still respects a concurrent rename", async () => {
  const app = studio();
  const m = await app.start("这是需要概括的长对话，请整理接口说明和使用方式", project, "p", opts);
  finish(calls[0]);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(app.meta(m.id).titleBy, "auto");
  assert.match(app.meta(m.id).title, /整理接口说明/);
  const pending = app.retitle(m.id);
  await tick();
  assert.equal(calls[1].command, "fake-claude");
  app.rename(m.id, "用户指定的名字");
  finish(calls[1], { result: "整理接口说明" });
  await pending;
  assert.equal(app.meta(m.id).title, "用户指定的名字");
  assert.equal(app.meta(m.id).titleBy, "user");
});

test("the default group's selected lead and exclusions reach both the relay and the model", async () => {
  for (const lead of ["api", "tool", "deepseek"]) {
    const config = { ...settings, defaultGroup: { lead, without: ["codex"] } };
    const app = studio(config, [...agents, ...custom]);
    await app.start("检查目录", project, "p", opts);
    const c = calls.at(-1);
    finish(c, { type: "answer", text: "完成" });
    const group = JSON.parse(c.env.MAO_GROUP || "null");
    assert.equal(group?.lead, lead);
    assert.ok(group.members.some((m) => m.id === "claude"));
    assert.ok(!group.members.some((m) => m.id === "codex" || m.id === lead));
    assert.doesNotMatch(c.input, /agentId=codex/);
  }
});

test("a resumed lead receives this turn's members, permission, hard rules and split preference", async () => {
  const config = structuredClone(settings);
  const app = studio(config);
  const options = { ...opts, groupId: "second" };
  const m = await app.start("列出问题", project, "p", options);
  calls[0].line({ type: "thread.started", thread_id: "test-session" });
  finish(calls[0], { type: "turn.completed" });
  config.groupPresets[0].members.push({ id: "claude", role: "组员" });
  config.hardRules = { custom: ["Use local test fixtures only."] };
  config.smartSplit = false;
  app.setOptions(m.id, { ...options, permission: "plan" });
  await app.send(m.id, "继续检查");
  finish(calls[1], { type: "turn.completed" });
  assert.ok(calls[1].args.includes("test-session"));
  const text = calls[1].input;
  assert.ok(text.includes("计划模式"));
  assert.ok(text.includes("Use local test fixtures only."));
  assert.ok(text.includes('agentId="claude"'));
  assert.ok(text.includes("整体"));
  config.groupPresets[0].members.length = 0;
  await app.send(m.id, "再继续");
  finish(calls[2], { type: "turn.completed" });
  assert.ok(calls[2].input.includes("没有可委派的组员"));
  assert.ok(!calls[2].input.includes('agentId="claude"'));
});

test("a fast delegation appears before the lead's summary even between log polls", async () => {
  const app = studio();
  const m = await app.start("检查任务顺序", project, "p", opts);
  const lead = calls[0];
  const config = lead.args[lead.args.indexOf("--mcp-config") + 1];
  const { env } = JSON.parse(fs.readFileSync(config, "utf8")).mcpServers["mao-bridge"];
  const file = path.join(env.MAO_LOG_DIR, "tasks-" + env.MAO_TURN_ID + ".jsonl");
  const task = { id: "d0000000000000001", who: "codex" };
  fs.writeFileSync(
    file,
    [
      { ...task, k: "delegate", task: "检查" },
      { ...task, k: "task_started" },
      { ...task, k: "delegate_result", ok: true, status: "completed", tokens: 10 },
    ]
      .map((e) => JSON.stringify(e) + "\n")
      .join(""),
  );
  lead.line({ type: "assistant", message: { content: [{ type: "text", text: "检查完成" }] } });
  finish(lead);
  const order = app.events(m.id).map((e) => e.k);
  assert.ok(order.indexOf("delegate_result") >= 0);
  assert.ok(order.indexOf("delegate_result") < order.indexOf("text"), order.join(","));
});

test("startup skips mismatched run ids and damaged metadata without modifying another run or its history", async (t) => {
  const app = studio();
  const good = await app.start("正常记录", project, "p", opts);
  finish(calls[0]);
  const target = app.runDir(good.id);
  const file = path.join(target, "meta.json");
  const before = fs.readFileSync(file, "utf8");
  const bogus = { ...JSON.parse(before), title: "不属于这个对话", status: "running" };
  for (const [i, meta] of [bogus, null, {}].entries()) {
    const other = app.runDir("broken-" + i);
    fs.mkdirSync(other);
    t.after(() => fs.rmSync(other, { recursive: true, force: true }));
    fs.writeFileSync(path.join(other, "meta.json"), JSON.stringify(meta));
    const next = studio();
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(next.meta("broken-" + i), null);
    assert.equal(next.events(good.id).filter((e) => e.k === "exit").length, 1);
  }
});

test("existing and new API agents share conversation permissions, legacy settings remain compatible", async (t) => {
  const { AgentStore, AGENTS_FILE } = await import(new URL("agents.ts", main));
  fs.mkdirSync(path.dirname(AGENTS_FILE), { recursive: true });
  const legacy = { ...custom[0], canEdit: false, canRun: false, role: "通过 API 接入的智谱 GLM模型，适合写代码片段、文档、方案和第二意见评审，无法直接访问项目文件。" };
  fs.writeFileSync(AGENTS_FILE, JSON.stringify([legacy, { ...legacy, id: "kimi", role: "我的自定义说明" }]));
  t.after(() => fs.unwatchFile(AGENTS_FILE));
  const store = new AgentStore();
  const glm = store.get("api");
  assert.ok(glm.canEdit && glm.canRun);
  assert.doesNotMatch(glm.role, /无法直接访问/);
  assert.equal(store.get("kimi").role, "我的自定义说明");
  const added = store.upsert({ ...custom[0], id: "new" });
  assert.ok(added.canEdit && added.canRun);
  for (const projectAccess of ["text", "read", "edit", "run"]) {
    const next = store.upsert({ ...glm, openai: { ...glm.openai, projectAccess } });
    assert.deepEqual([next.canEdit, next.canRun], [true, true]);
    assert.equal(JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8")).find(a => a.id === glm.id).openai.projectAccess, projectAccess);
  }
});

test("desktop access follows the live conversation and actual delegation scope for every role", async () => {
  const app = studio();
  const m = await app.start("检查桌面", project, "p", { ...opts, permission: "full" });
  const lead = calls[0];
  const { env } = claudeTurn(lead);
  assert.equal(env.MAO_COMPUTER_RUN_ID, m.id);
  const caller = { runId: m.id, turnId: env.MAO_TURN_ID, agentId: "claude" };
  const taskId = "d0000000000000001";
  const file = path.join(env.MAO_LOG_DIR, "tasks-" + env.MAO_TURN_ID + ".jsonl");
  const append = (task, events) => fs.appendFileSync(file, events.map(event => JSON.stringify({ ...task, ...event }) + "\n").join(""));
  assert.equal(app.computerScope(caller).readOnly, false);
  assert.equal(app.computerScope(caller).permission, "full");
  assert.equal(app.computerScope({ ...caller, turnId: "old" }), null);
  const worker = { ...caller, agentId: "codex", taskId };
  assert.equal(app.computerScope(worker), null);
  append({ id: taskId, who: "codex" }, [{ k: "delegate", mode: "discuss", accessMode: "workspace-write" }]);
  assert.equal(app.computerScope(worker), null);
  append({ id: taskId, who: "codex" }, [{ k: "task_started" }]);
  assert.equal(app.computerScope(worker).readOnly, false);
  assert.equal(app.computerScope({ ...worker, agentId: "claude" }), null);
  app.cancelTask(m.id, taskId);
  assert.equal(app.computerScope(worker), null);
  const readId = "d0000000000000002";
  append({ id: readId, who: "codex" }, [{ k: "delegate", mode: "read-only", accessMode: "read-only" }, { k: "task_started" }]);
  assert.equal(app.computerScope({ ...worker, taskId: readId }).readOnly, true);
  append({ id: readId, who: "codex" }, [{ k: "delegate_result", status: "completed", ok: true }]);
  assert.equal(app.computerScope({ ...worker, taskId: readId }), null);
  append({ id: taskId, who: "codex" }, [{ k: "delegate_result", status: "cancelled", ok: false }]);
  finish(lead);
  assert.equal(app.computerScope(caller), null);
});

test("a malformed agent entry is backed up without dropping valid members or breaking startup", async (t) => {
  const { AgentStore, AGENTS_FILE } = await import(new URL("agents.ts", main));
  const dir = path.dirname(AGENTS_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const original = JSON.stringify([null, { id: "custom", name: "local tool", type: "cli", cli: { exe: "local", args: "" }, enabled: true }]);
  fs.writeFileSync(AGENTS_FILE, original);
  t.after(() => fs.unwatchFile(AGENTS_FILE));
  const store = new AgentStore();
  assert.ok(store.get("custom"));
  assert.ok(store.get("codex"));
  assert.ok(
    fs
      .readdirSync(dir)
      .filter((n) => n.startsWith("agents.unreadable-"))
      .some((n) => fs.readFileSync(path.join(dir, n), "utf8") === original),
  );
});

test("paging keeps a live or pending-review delegation from beyond the page boundary", async () => {
  const app = studio();
  const m = await app.start("长任务", project, "p", opts);
  const lead = calls[0];
  const config = lead.args[lead.args.indexOf("--mcp-config") + 1];
  const { env } = JSON.parse(fs.readFileSync(config, "utf8")).mcpServers["mao-bridge"];
  const file = path.join(env.MAO_LOG_DIR, "tasks-" + env.MAO_TURN_ID + ".jsonl");
  const task = { id: "d0000000000000001", who: "codex" };
  const append = (events) => {
    fs.appendFileSync(file, events.map((e) => JSON.stringify({ ...task, ...e }) + "\n").join(""));
    lead.line({ type: "assistant", message: { content: [{ type: "text", text: "检查进度" }] } });
    for (let i = 0; i < 251; i++) app.pushExternal(m.id, { k: "text", text: "补充信息" });
  };
  append([{ k: "delegate", task: "检查", queued: true }, { k: "task_started" }]);
  const first = await app.historyPage(m.id);
  assert.ok(first.olderCursor);
  assert.deepEqual(
    first.events.slice(0, 2).map((e) => e.k),
    ["delegate", "task_started"],
  );
  assert.deepEqual((await app.workBefore(m.id, first.olderCursor)).map((e) => e.k), ["delegate", "task_started"]);
  append([{ k: "delegate_result", status: "completed", ok: true, reviewId: "r123" }]);
  const next = await app.historyPage(m.id);
  assert.equal(next.events[2].reviewId, "r123");
  append([{ k: "task_review", approved: true }]);
  assert.equal(
    (await app.historyPage(m.id)).events.some((e) => e.k === "delegate"),
    false,
  );
  finish(lead);
});

test("image streaming serializes a rapid live follow-up with the initial message", async () => {
  const app = studio();
  const data = Buffer.alloc(1024 * 1024 + 7, 31);
  const [image] = (await stageBlob("大图.png", "image/png", data)).files;
  const m = await app.start("首条消息", project, "p", opts, [image]);
  const child = calls[0];
  await app.steer(m.id, "引导消息", [], "steer");
  for (let i = 0; i < 150 && !child.input.includes("引导消息"); i++) await new Promise((r) => setTimeout(r, 10));
  const lines = child.input.trim().split("\n").map(JSON.parse);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].message.content[0].source.data, data.toString("base64"));
  assert.ok(lines[0].message.content[1].text.includes("首条消息"));
  assert.ok(lines[1].message.content[0].text.includes("引导消息"));
  const record = { ...lines[0], isReplay: true };
  child.line(record);
  child.line({ ...lines[1], isReplay: true });
  finish(child);
  assert.equal(app.events(m.id).filter((e) => e.k === "steer_ack").length, 1);
  assert.ok(fs.statSync(path.join(app.runDir(m.id), "claude.jsonl")).size < 20000);
});

test("while an attachment is copying the same conversation cannot start twice or lose newer settings", async () => {
  const app = studio();
  const m = await app.start("已完成", project, "p", opts);
  finish(calls[0]);
  const [doc] = (await stageBlob("大文档.txt", "text/plain", Buffer.from("text"))).files;
  const pending = app.send(m.id, "接着做", [doc]);
  await assert.rejects(app.send(m.id, "重复请求"), /附件|发送/);
  app.rename(m.id, "保留此名字");
  await pending;
  assert.equal(app.meta(m.id).title, "保留此名字");
  assert.equal(calls.length, 2);
  assert.ok(calls[1].input.includes("大文档.txt"));
  finish(calls[1]);
});

test("a turn finishing during an attachment copy delivers the new request once as a follow-up", async () => {
  const app = studio();
  const m = await app.start("已完成", project, "p", opts);
  const [doc] = (await stageBlob("继续.txt", "text/plain", Buffer.from("text"))).files;
  const pending = app.steer(m.id, "读取新文档", [doc], "steer");
  finish(calls[0]);
  await pending;
  assert.equal(calls.length, 2);
  assert.ok(calls[1].input.includes("读取新文档"));
  assert.ok(!calls[0].input.includes("读取新文档"));
  finish(calls[1]);
});

test("interrupted runs stream worker logs backwards and retain resumable session IDs without reopening finished work", async (t) => {
  const { resumeMessage } = await import(new URL("resume.ts", main).href);
  const app = studio();
  const m = await app.start("恢复记录", project, "p", opts);
  finish(calls[0]);
  const dir = app.runDir(m.id);
  const call = (agent, name) => ({ t: new Date().toISOString(), kind: "call", agent, task: name });
  const store = (file, events) => fs.writeFileSync(path.join(dir, file), events.map((e) => JSON.stringify(e)).join("\n") + "\n{");
  store("1_claude.jsonl", [
    call("claude", "恢复检查"),
    { kind: "event", ev: { session_id: "session-claude" } },
    { kind: "event", ev: { data: "中".repeat(55000) } },
  ]);
  store("2_codex.jsonl", [call("codex", "恢复编码"), { kind: "event", ev: { thread_id: "thread-1234" } }, { kind: "event", ev: { thread_id: "thread-child" } }]);
  store("3_gemini.jsonl", [call("gemini", "已经完成的检查"), { kind: "result" }]);
  store("4_gemini.jsonl", [call("gemini", "恢复界面"), { kind: "event", ev: { step_update: { conversation_id: "gemini-1234" } } }]);
  store("5_codex.jsonl", [
    { ...call("codex", "隔离任务"), isolated: true, cwd: project },
    { kind: "event", ev: { thread_id: "thread-hidden" } },
  ]);
  const original = fs.readFileSync;
  let fullReads = 0;
  const stub = t.mock.method(fs, "readFileSync", (...args) => {
    if (String(args[0]).endsWith(".jsonl")) fullReads++;
    return original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
  });
  const msg = resumeMessage(m, [{ k: "user", t: m.startedAt, text: "最新要求" }]);
  assert.match(msg, /session-claude/);
  assert.match(msg, /thread-1234/);
  assert.match(msg, /gemini-1234/);
  assert.match(msg, /隔离任务/);
  assert.doesNotMatch(msg, /已经完成的检查|thread-hidden|thread-child/);
  assert.equal(fullReads, 0);
});

test("启动前改派只授权实际成员，继承原任务只读限制，验收仅回写本轮有效编号", async () => {
  const app = studio();
  const m = await app.start("检查改派", project, "p", { ...opts, permission: "full" });
  const lead = calls[0];
  const { env } = claudeTurn(lead);
  const taskId = "d9823000000000001";
  const caller = { runId: m.id, turnId: env.MAO_TURN_ID, agentId: "codex", taskId };
  const file = path.join(env.MAO_LOG_DIR, "tasks-" + env.MAO_TURN_ID + ".jsonl");
  const event = (e) => fs.appendFileSync(file, JSON.stringify({ id: taskId, ...e }) + "\n");
  event({ k: "delegate", who: "codex", task: "检查", accessMode: "read-only" });
  event({ k: "task_started", who: "glm", selection: "启动前改派" });
  assert.equal(app.computerScope(caller), null);
  assert.equal(app.computerScope({ ...caller, agentId: "glm" }).readOnly, true);
  event({ k: "delegate_result", who: "glm", ok: true, answer: "ok", status: "completed", files: [] });
  lead.line({
    type: "assistant",
    message: { content: [{ type: "text", text: "审查结论：[" + taskId + "] 需返工 — 缺少验证\n审查结论：[d1234567890123456] 通过" }] },
  });
  finish(lead);
  await tick();
  const rows = JSON.parse(fs.readFileSync(path.join(env.MAO_PERFORMANCE_DIR, "dispatch-history.json"), "utf8"));
  assert.equal(rows.find((x) => x.id === taskId).verdict, false);
  assert.ok(!rows.find((x) => x.id === "d1234567890123456"));
  assert.ok(!JSON.stringify(rows).includes("缺少验证"));
});

test("stopping again while redirecting cancels the pending relaunch", async () => {
  const app = studio();
  const m = await app.start("首个任务", project, "p", opts);
  await app.steer(m.id, "换个方向", [], "redirect");
  app.stop(m.id);
  calls[0].close();
  assert.equal(app.meta(m.id).status, "stopped");
  assert.equal(calls.length, 1);
});

test("a redirect without a later stop still delivers the new request once", async () => {
  const app = studio();
  const m = await app.start("首个任务", project, "p", opts);
  await app.steer(m.id, "换个方向", [], "redirect");
  calls[0].close();
  assert.equal(calls.length, 2);
  assert.match(calls[1].input, /换个方向/);
  finish(calls[1]);
  assert.equal(app.meta(m.id).status, "done");
});

test("Codex lead reports only incremental tokens and cache after restart, including failed turns", async () => {
  const first = studio();
  const m = await first.start("第一题", project, "p", { ...opts, groupId: "second" });
  const emit = (child, input, cached, output, failed = false) => {
    child.line({ type: "thread.started", thread_id: "test-codex-cost" });
    if (!failed) child.line({ type: "item.completed", item: { type: "agent_message", text: "已回答" } });
    finish(child, { type: failed ? "turn.failed" : "turn.completed", usage: {
      input_tokens: input, cached_input_tokens: cached, output_tokens: output,
    } });
  };
  emit(calls[0], 23012, 7424, 5);
  const app = studio();
  await app.send(m.id, "第二题");
  assert.ok(calls[1].args.includes("test-codex-cost"));
  emit(calls[1], 46045, 30433, 10);
  await app.send(m.id, "第三题");
  emit(calls[2], 46065, 30438, 15, true);
  const results = app.events(m.id).filter(e => e.k === "result");
  assert.deepEqual(results.map(e => [e.tokens, e.cachedTokens]), [[23017, 7424], [23038, 23009], [25, 5]]);
  assert.equal(app.meta(m.id).tokens.codex, 46080);
  assert.equal(app.meta(m.id).cachedTokens.codex, 30438);
});

test("a running conversation reports its last real output, not the start of its turn", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const app = studio();
  const { id } = await app.start("长任务", project, "p", opts);
  const child = calls.at(-1);
  const started = app.meta(id).lastAt;
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(60_000);
    child.line({ type: "assistant", message: { content: [{ type: "text", text: "进度 " + i }] } });
  }
  assert.equal(app.meta(id).lastAt, started);
  assert.equal(app.lastOutput(id), Date.now());
  // Raw output without a message of its own is a sign of life too.
  t.mock.timers.tick(60_000);
  child.line({ type: "stream_event" });
  assert.equal(app.lastOutput(id), Date.now());
  t.mock.timers.tick(16 * 60_000);
  assert.equal(Date.now() - app.lastOutput(id), 16 * 60_000);
  finish(child);
  assert.equal(app.lastOutput("unknown"), 0);
});

test("a message to an archived module asks for its worktree before the turn starts", async () => {
  const app = studio();
  const { id } = await app.start("模块", project, "p", opts);
  finish(calls.at(-1));
  app.archive(id, true);
  const before = calls.length;
  const asked = [];
  app.coordination = { assertRun() {}, epoch() {}, resumeEpoch() {}, access() {}, brief: () => "", restoreTree: async (m) => {
    asked.push(m.id);
    assert.equal(calls.length, before);
  } };
  await app.send(id, "继续");
  assert.deepEqual(asked, [id]);
  assert.equal(calls.length, before + 1);
  assert.equal(app.meta(id).archivedAt, undefined);
  finish(calls.at(-1));
});
