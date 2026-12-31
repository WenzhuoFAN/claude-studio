import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function setup(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-mcp-"));
  const cwd = path.join(dir, "project");
  fs.mkdirSync(cwd);
  const agent = path.join(dir, "member.mjs");
  fs.writeFileSync(
    agent,
    `
    import fs from "node:fs";
    for await(const data of process.stdin){
      const task=data.toString();
      if(task.includes("DELAY")) await new Promise(r=>setTimeout(r,500));
      if(task.includes("SYNTH")) {
        if(fs.readFileSync("CONTRACT.md","utf8")!=="local spec") process.exit(2);
        if(fs.existsSync("../../unrelated.txt")) process.exit(3);
        fs.writeFileSync("engine.js","implementation");
      }
      if(task.includes("WRITE")) fs.writeFileSync("worker.txt","proposal");
      if(task.includes("BAD_JSON")) fs.writeFileSync("broken.json","{");
      if(task.includes("PRINT_ROOT")) console.log(process.env.MAO_PROJECT_DIR??"isolated");
      if(task.includes("FAIL")) process.exit(1);
      if(task.includes("EMPTY")) process.exit(0);
      console.log("response "+task);
    }`,
  );
  const registry = path.join(dir, "agents.json");
  fs.writeFileSync(
    registry,
    JSON.stringify(
      ["alice", "bob", "eve"].map((id) => ({
        id,
        name: id,
        type: "cli",
        enabled: true,
        canEdit: true,
        canRun: true,
        cli: { exe: process.execPath, args: JSON.stringify(agent), input: "stdin", output: "text" },
      })),
    ),
  );
  const client = new Client({ name: "test", version: "1" });
  t.after(async () => {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const logs = path.join(dir, "logs");
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
      env: { MAO_AGENTS_PATH: registry, MAO_LOG_DIR: logs, MAO_TURN_ID: "turn1", MAO_PROJECT_DIR: cwd, TMPDIR: dir, TEMP: dir, TMP: dir, ...env },
    }),
  );
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
    return { text: result.content.map((x) => x.text).join("\n"), error: !!result.isError };
  };
  const submit = async (agentId, task, extra = {}) => {
    const r = await call("submit_task", { agentId, task, cwd, mode: "workspace-write", ...extra });
    assert.equal(r.error, false, r.text);
    const id = r.text.match(/delegation: (d[\w-]+)/)?.[1];
    assert.ok(id, r.text);
    return id;
  };
  return { call, submit, cwd, logs, client, registry };
}

test("a stale member id reports the synchronized registry without silently picking a different agent", async t => {
  const { call, submit, cwd, registry } = await setup(t);
  const list = JSON.parse(fs.readFileSync(registry,"utf8"));
  list[0] = { ...list[0], id:"kimi-wopc", name:"Kimi" };
  fs.writeFileSync(registry,"\uFEFF"+JSON.stringify(list));
  const stale = await call("submit_task",{agentId:"kimi-x5r5",task:"检查",cwd,mode:"workspace-write"});
  assert.equal(stale.error,true);
  assert.match(stale.text,/未知成员 kimi-x5r5/);
  assert.match(stale.text,/Kimi（kimi-wopc）.*list_agents/);
  assert.match((await call("list_agents")).text,/kimi-wopc/);
  assert.match((await call("wait_all",{ids:[await submit("kimi-wopc","检查")]})).text,/status: completed/);
  fs.unlinkSync(registry);
  const missing = await call("list_agents");
  assert.equal(missing.error,true);
  assert.match(missing.text,/无法读取本轮已同步的智能体配置/);
});

test("messages sent while the lead works come with its next tool result, once", async t => {
  const { call, logs } = await setup(t, { MAO_LEAD: "gemini" });
  const inbox = path.join(logs, "inbox-turn1.jsonl");
  assert.doesNotMatch((await call("list_agents")).text, /外置硬盘/);
  fs.mkdirSync(logs, { recursive: true });
  fs.appendFileSync(inbox, JSON.stringify({ sid: "s1", text: "装在外置硬盘" }) + "\n" + '{"sid":"s2","te');
  const first = await call("list_agents");
  assert.match(first.text, /alice[\s\S]*装在外置硬盘$/);
  assert.doesNotMatch((await call("list_agents")).text, /外置硬盘/);
  fs.appendFileSync(inbox, 'xt":"先回答我"}\n');
  assert.match((await call("list_agents")).text, /先回答我$/);
  const read = fs.readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8").trim().split("\n").map((x) => JSON.parse(x)).filter((e) => e.k === "steer_read");
  assert.deepEqual(read.map((e) => e.id), ["s1", "s2"]);
  // Codex takes messages in itself.
  const codex = await setup(t, { MAO_LEAD: "codex" });
  fs.mkdirSync(codex.logs, { recursive: true });
  fs.writeFileSync(path.join(codex.logs, "inbox-turn1.jsonl"), JSON.stringify({ sid: "s1", text: "装在外置硬盘" }) + "\n");
  assert.doesNotMatch((await codex.call("list_agents")).text, /外置硬盘/);
});

test("an empty worker response fails a task, but actual isolated changes remain reviewable", async t => {
  const { call,submit,cwd } = await setup(t);
  const blank = await call("wait_all",{ids:[await submit("alice","EMPTY")]});
  assert.match(blank.text,/status: failed/);
  assert.match(blank.text,/没有返回有效答复或文件改动/);
  const changes = await call("wait_all",{ids:[await submit("bob","WRITE EMPTY")]});
  assert.match(changes.text,/status: completed/);
  assert.match(changes.text,/提交了 1 项文件改动/);
  assert.match(changes.text,/审查编号/);
  assert.equal(fs.existsSync(path.join(cwd,"worker.txt")),false);
});

test("Antigravity read-only denial is a failure and completed streamed answers are recovered", {skip:process.platform==="win32"}, async t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"studio-agy-settings-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const settingsDir=path.join(home,".gemini","antigravity-cli");
  fs.mkdirSync(settingsDir,{recursive:true});
  const settingsFile=path.join(settingsDir,"settings.json");
  const savedSettings=JSON.stringify({permissions:{allow:["read_file(/fixture-approved)"],ask:["read_file(/fixture-ask)"],deny:["read_file(/fixture-denied)"]}});
  fs.writeFileSync(settingsFile,savedSettings);
  const {call,submit,registry}=await setup(t,{HOME:home});
  const exe=path.join(path.dirname(registry),"agy");
  fs.writeFileSync(exe,`#!/bin/sh
input=$(cat)
while [ "$#" -gt 0 ]; do
  case "$1" in --mode) mode="$2"; shift;; --add-dir) workspace="$2"; shift;; --settings) settings="$2"; shift;; --dangerously-skip-permissions) exit 3;; esac
  shift
done
if [ "$mode" != "plan" ] || [ "$(cd "$workspace" && pwd -P)" != "$(pwd -P)" ]; then exit 3; fi
case "$settings" in *"read_file($workspace)"*'read_file(/fixture-ask)'*'read_file(/fixture-denied)'*'write_file(*)'*'command(*)'*) ;; *) exit 4;; esac
case "$input" in
  *读取重试*READ_DENIED*)
    echo '{"event":"result","result":{"status":"SUCCESS","response":"读取重试通过","usage":{"total_tokens":4}}}';;
  *READ_DENIED*)
    echo '{"event":"result","result":{"status":"SUCCESS","response":"","denied_actions":[{"display_name":"ReadFile"}],"usage":{"total_tokens":3}}}';;
  *DENIED*)
    echo '{"step_update":{"step_type":"agent_response","step_index":1,"state":"DONE","text_delta":"准备审查"}}'
    echo '{"step_update":{"step_type":"tool","step_index":2,"state":"DONE"}}'
    echo '{"event":"result","result":{"status":"SUCCESS","response":"","denied_actions":[{"display_name":"终端命令"}]}}';;
  *)
    echo '{"step_update":{"step_type":"tool","step_index":1,"state":"DONE"}}'
    echo '{"step_update":{"step_type":"agent_response","step_index":2,"state":"ACTIVE","text_delta":"审查"} }'
    echo '{"step_update":{"step_type":"agent_response","step_index":2,"state":"DONE","text_delta":"通过"}}'
    echo '{"event":"result","result":{"status":"SUCCESS","response":""}}';;
esac
`,{mode:0o700});
  const list=JSON.parse(fs.readFileSync(registry,"utf8"));
  list.push({id:"gemini-check",name:"Gemini",type:"cli",enabled:true,canEdit:true,canRun:true,
    cli:{exe,args:"--mode auto",input:"stdin",output:"jsonl",answerField:"result.response"}});
  fs.writeFileSync(registry,JSON.stringify(list));
  const denied=await call("wait_all",{ids:[await submit("gemini-check","DENIED",{mode:"read-only"})]});
  assert.match(denied.text,/status: failed/);
  assert.match(denied.text,/无界面模式.*终端命令/);
  assert.match(denied.text,/未返回最终答复/);
  assert.doesNotMatch(denied.text,/answer:\s*准备审查/);
  const streamed=await call("wait_all",{ids:[await submit("gemini-check","STREAM",{mode:"read-only"})]});
  assert.match(streamed.text,/status: completed/);
  assert.match(streamed.text,/审查通过/);
  const retried=await call("wait_all",{ids:[await submit("gemini-check","READ_DENIED",{mode:"read-only"})]});
  assert.match(retried.text,/status: completed/);
  assert.match(retried.text,/读取重试通过/);
  assert.match(retried.text,/"totalTokens":7/);
  assert.equal(fs.readFileSync(settingsFile,"utf8"),savedSettings);
});

test("a native CLI member shares the desktop tool protocol and releases its lease",async t=>{
  const http=await import("node:http");
  const operations=[];
  const server=http.createServer(async(req,res)=>{
    if(req.url==="/computer/action"){
      let raw="";for await(const chunk of req)raw+=chunk;
      const input=JSON.parse(raw);
      assert.equal(input.agentId,"alice");assert.match(input.taskId,/^d[a-f0-9]{16}$/);
      operations.push(input.operation.action);
      res.end(JSON.stringify({ok:true,text:input.operation.action==="observe"?"fixture desktop result 123":"released"}));
    }else res.end("{}");
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  const {submit,call,registry}=await setup(t,{MAO_APP_URL:"http://127.0.0.1:"+server.address().port,MAO_APP_TOKEN:"fixture",MAO_COMPUTER_USE:"1",MAO_COMPUTER_RUN_ID:"fixture-run"});
  const agent=path.join(path.dirname(registry),"computer-member.mjs");
  fs.writeFileSync(agent,`let input="";for await(const chunk of process.stdin)input+=chunk;console.log(input.includes("fixture desktop result 123")?"桌面核查完成":JSON.stringify({studioTool:"computer_use",arguments:{action:"observe"}}));`);
  const list=JSON.parse(fs.readFileSync(registry));
  list[0].cli={exe:process.execPath,args:JSON.stringify(agent),input:"stdin",output:"text"};
  fs.writeFileSync(registry,JSON.stringify(list));
  const result=await call("wait_all",{ids:[await submit("alice","查看窗口")]});
  assert.match(result.text,/桌面核查完成/);
  assert.deepEqual(operations,["observe","release"]);
});

test("macOS preflight checks only the requested operation, refreshes and fails closed", async (t) => {
  const http = await import("node:http");
  let data = { screen: "granted", accessibility: "denied", postEvent: "denied" };
  let code = 200;
  const server = http.createServer((req, res) => {
    if (req.url !== "/mac-permissions") return res.end("{}");
    res.statusCode = req.headers.authorization === "Bearer fixture" ? code : 401;
    res.end(JSON.stringify({ ok: true, ...data }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const env = { MAO_APP_TOKEN: "fixture", MAO_APP_URL: "http://127.0.0.1:" + server.address().port };
  const { client } = await setup(t, env);
  assert.ok(!(await client.listTools()).tools.some((x) => x.name === "check_mac_permissions"));
  const { call } = await setup(t, { ...env, MAO_MAC_PERMISSIONS: "1" });
  const check = (operation) => call("check_mac_permissions", { operation });
  assert.equal((await check("screen")).error, false);
  const denied = await check("both");
  assert.equal(denied.error, true);
  assert.match(denied.text, /辅助功能.*未授权/);
  data.accessibility = "granted";
  assert.equal((await check("input")).error, true);
  data.postEvent = "granted";
  assert.equal((await check("both")).error, false);
  data.screen = "restricted";
  assert.equal((await check("input")).error, false);
  assert.equal((await check("screen")).error, true);
  data = { screen: "granted", accessibility: true, postEvent: "yes" };
  const malformed = await check("input");
  assert.equal(malformed.error, true);
  assert.match(malformed.text, /未知|未确认/);
  data = { screen: "granted", accessibility: "granted", postEvent: "granted" };
  code = 503;
  assert.equal((await check("both")).error, true);
});

test("Claude Mac hook denies recognized desktop actions before execution, without granting any command", async (t) => {
  const http = await import("node:http");
  let calls = 0;
  let data = { screen: "denied", accessibility: "granted", postEvent: "denied" };
  const server = http.createServer((req, res) => {
    if (req.url === "/mac-permissions") calls++;
    res.end(JSON.stringify({ ok: true, ...data }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { call } = await setup(t, {
    MAO_MAC_PERMISSIONS: "1", MAO_APP_TOKEN: "fixture", MAO_APP_URL: "http://127.0.0.1:" + server.address().port, MAO_LEAD:"claude",
  });
  const hook = async value => {
    const r = await call("studio_guard", { event: "PreToolUse", value });
    assert.equal(r.error, false, r.text);
    return JSON.parse(r.text).hookSpecificOutput;
  };
  for (const cmd of [
    "python devtool.py check", "python -m unittest discover -s tests", "npm test",
    "rg 'CGEventPost\\('", "echo screencapture", "open /tmp/shot.png",
    "python -c 'import Quartz; print(Quartz.CGPreflightPostEventAccess())'",
    "python -c 'from playwright.sync_api import sync_playwright; page.click(button)'",
    "python -c 'from playwright.sync_api import sync_playwright; page.mouse.click(5,6)'",
    "python -c 'import pyautogui; print(pyautogui.size())'",
    "python -c 'import Quartz; print(Quartz.CGPreflightScreenCaptureAccess())'",
    "python - <<'PY'\n# pyautogui.click(10, 20)\nprint('ok')\nPY",
    "cliclick -m test c:100,200",
    "screencapture --help",
    "cat <<'EOF'\npyautogui.click(100, 90)\nEOF",
    "cat <<'EOF' > run.sh\nscreencapture -x demo.png\npython devtool.py click 2 4\nEOF",
    "echo 'example; screencapture -x example.png'",
    "printf '%s' 'a && cliclick c:2,3'",
    "python -c 'import Quartz' && echo 'Quartz.CGEventPost(0, e)'",
    "python browser.py click selector",
    "python devtool.py click --help",
    "python -c 'print(\"pyautogui.click(2,5)\")'",
    "osascript -e 'tell application \"System Events\" to get name of every process' && echo click",
  ]) {
    assert.equal((await hook(cmd))?.permissionDecision, undefined, cmd);
  }
  assert.equal(calls, 0);
  for (const cmd of [
    "cd \"/tmp/a b\" && /usr/sbin/screencapture -xl 123 /tmp/window.png",
    ".venv/bin/python devtool.py shot after", "python3 -c 'import pyautogui; pyautogui.screenshot()'",
    "python3 -c 'import Quartz; Quartz.CGEventPost(0, e)'",
    "cd /tmp && .venv/bin/python - <<'PY'\nfrom bot import inputs\ninputs.click(x, y)\nPY",
    "cd /tmp && .venv/bin/python devtool.py click 23 45 after | grep -v hi",
    "osascript -e 'tell application \"System Events\" to keystroke \"v\"'",
    "cliclick c:10,10",
    'env LANG=zh_CN.UTF-8 "/bin/my tools/python3.12" -u "my tools/devtool.py" shot after',
    "osascript <<'OSA'\ntell application \"System Events\" to click button 1 of window 1\nOSA",
    "cat <<EOF\ntext\nEOF\n/usr/sbin/screencapture -x test.png",
    "python -c 'import pyautogui as p; p.click(10, 20)'",
    "python - <<'PY'\nfrom Quartz import CGEventPost\nCGEventPost(0, event)\nPY",
    "python3 -c 'from pyautogui import hotkey; hotkey(\"command\", \"s\")'",
    "python3 -c 'import pyautogui; pyautogui.typewrite(\"abc\")'",
    "osascript -l JavaScript -e 'ObjC.import(\"CoreGraphics\"); $.CGEventPost(0, e)'",
  ]) {
    const out = await hook(cmd);
    assert.equal(out?.permissionDecision, "deny", cmd);
    assert.match(out.permissionDecisionReason, /Mac 系统权限/);
    assert.ok(!out.permissionDecisionReason.includes(cmd));
  }
  data = { ...data, screen: "granted" };
  assert.equal((await hook("screencapture -x a.png"))?.permissionDecision, undefined);
  assert.equal((await hook("cliclick c:42,42")).permissionDecision, "deny");
  data = { ...data, postEvent: "granted" };
  assert.equal((await hook("cliclick c:42,42"))?.permissionDecision, undefined);
  data.screen = "denied";
  assert.equal((await hook("python devtool.py click 1 1")).permissionDecision, "deny");
  assert.equal((await hook("cliclick c:42,42"))?.permissionDecision, undefined);
  await new Promise(resolve => server.close(resolve));
  assert.equal((await hook("cliclick c:42,42")).permissionDecision, "deny");
});

test("multi-file edits nudge the lead once per turn, unless an assignment already exists", async (t) => {
  const env = { MAO_SMART_SPLIT: "1", MAO_DEPUTY: "bob", MAO_LEAD: "claude" };
  const hook = async (client, value) => {
    const r = await client.call("studio_guard", { event: "PostToolUse", value });
    assert.equal(r.error, false, r.text);
    return JSON.parse(r.text).hookSpecificOutput?.additionalContext;
  };
  const first = await setup(t, env);
  assert.equal(await hook(first, "main.py"), undefined);
  assert.equal(await hook(first, "./main.py"), undefined);
  const message = await hook(first, "timing.py");
  assert.match(message, /consult_deputy/);
  assert.match(message, /submit_task/);
  assert.equal(await hook(first, "tests.py"), undefined);
  const next = await setup(t, env);
  const id = await next.submit("alice", "inspect");
  await next.call("wait_all", { ids: [id] });
  assert.equal(await hook(next, "script.py"), undefined);
  assert.equal(await hook(next, "test.py"), undefined);
  const off = await setup(t, { MAO_LEAD:"claude" });
  assert.ok(!(await off.client.listTools()).tools.some(t => t.name === "studio_guard"));
  const plan = await setup(t, { ...env, MAO_PERMISSION:"plan", MAO_BOARD_PATH: sharedBoard(t), MAO_CONVERSATION_ID: "lead" });
  assert.ok(!(await plan.client.listTools()).tools.some(t => t.name === "studio_guard"));
});

test("discussion alone does not suppress the assignment reminder on a multi-file claim", async t => {
  const http = await import("node:http");
  const server = http.createServer((req, res) => res.end(req.url === "/agent/run" ? '{"ok":true,"text":"reviewed"}' : "{}"));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const board = sharedBoard(t);
  const registry = path.join(path.dirname(board), "agents.json");
  fs.writeFileSync(registry, JSON.stringify([{ id: "bob", name: "Bob", type: "openai", enabled: true, openai: { model: "fixture" } }]));
  const { call, cwd } = await setup(t, {
    MAO_APP_URL: "http://127.0.0.1:" + server.address().port, MAO_APP_TOKEN: "fixture",
    MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: "lead", MAO_AGENTS_PATH: registry,
    MAO_SMART_SPLIT: "1", MAO_DEPUTY: "bob", MAO_LEAD: "claude",
  });
  const discussion = await call("consult_deputy", { topic: "review plan", cwd });
  assert.equal(discussion.error, false, discussion.text);
  const claim = paths => call("claim_files", { paths, reason: "edit" });
  assert.doesNotMatch((await claim(["one"])).text, /工作室调度/);
  const reminder = await claim(["two", "three"]);
  assert.match(reminder.text, /submit_task/);
  assert.doesNotMatch(reminder.text, /consult_deputy/);
  assert.doesNotMatch((await claim(["four", "five"])).text, /工作室调度/);
});

test("file claims across calls and waiting for a folder nudge the lead before editing", async t => {
  for (const lead of ["codex", "gemini", "claude"]) {
    const { call, cwd } = await setup(t, {
      MAO_BOARD_PATH: sharedBoard(t), MAO_CONVERSATION_ID: "lead", MAO_SMART_SPLIT: "1", MAO_LEAD: lead,
    });
    const claim = paths => call("claim_files", { paths, reason: "edit" });
    assert.doesNotMatch((await claim(["main.ts"])).text, /工作室调度/);
    assert.doesNotMatch((await claim([path.join(cwd, "main.ts")])).text, /工作室调度/);
    assert.match((await claim(["tests.ts"])).text, /工作室调度/);
    assert.doesNotMatch((await claim(["src/**"])).text, /工作室调度/);
  }
  const { call } = await setup(t, {
    MAO_BOARD_PATH: sharedBoard(t), MAO_CONVERSATION_ID: "lead", MAO_SMART_SPLIT: "1", MAO_LEAD: "claude",
  });
  const waited = await call("wait_for_files", { paths: ["src/**"], reason: "edit", timeoutSec: 1 });
  assert.match(waited.text, /工作室调度/);
});

test("plan mode routes a generic CLI through its read-only project tools and cannot edit the real project", async (t) => {
  const { call, cwd } = await setup(t, { MAO_PERMISSION: "plan", DSH_PATH: path.join(os.tmpdir(), "no-dsh-here") });
  const r=await call("delegate_to_agent",{agentId:"alice",cwd,task:"WRITE"});
  assert.equal(r.error,false,r.text);
  assert.match(r.text,/只读/);
  assert.equal(fs.existsSync(path.join(cwd,"worker.txt")),false);
  const ds = await call("delegate_to_deepseek", { cwd, task: "WRITE" });
  assert.match(ds.text, /DSH_PATH|missing|dsh not found/);
});

test("async tasks finish out of order, share selected context and report exactly once", async (t) => {
  const { call, submit, logs } = await setup(t);
  await call("set_context", { key: "api", value: "v3-contract" });
  const slow = await submit("alice", "DELAY");
  const fast = await submit("bob", "quick", { contextKeys: ["api"] });
  const r = await call("wait_any", { ids: [slow, fast] });
  assert.match(r.text, new RegExp(fast));
  assert.match(r.text, /v3-contract/);
  const all = await call("wait_all", { ids: [slow, fast] });
  assert.match(all.text, new RegExp(slow));
  const events = fs.readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    events.filter((e) => e.k === "delegate_result").map((e) => e.id),
    [fast, slow],
  );
});

test("blocked dependencies wake only after approval and repeated waits cannot reapply changes", async (t) => {
  const { call, submit, cwd } = await setup(t);
  const a = await submit("alice", "WRITE");
  const b = await submit("bob", "read", { dependsOn: [a] });
  const r = await call("wait_all", { ids: [b] });
  assert.equal(fs.existsSync(path.join(cwd, "worker.txt")), false);
  const reviewId = r.text.match(/审查编号 (r[\w-]+)/)?.[1];
  assert.ok(reviewId, r.text);
  await call("review_changes", { id: reviewId, decision: "approve" });
  assert.equal(fs.readFileSync(path.join(cwd, "worker.txt"), "utf8"), "proposal");
  const out = await call("wait_all", { ids: [b] });
  assert.match(out.text, /status: completed/);
  fs.writeFileSync(path.join(cwd, "worker.txt"), "new");
  await call("wait_all", { ids: [a] });
  assert.equal(fs.readFileSync(path.join(cwd, "worker.txt"), "utf8"), "new");
});

test("queued and running cancellation propagate to dependents, never start blocked work", async (t) => {
  const { call, submit } = await setup(t);
  const id = await submit("alice", "DELAY");
  const child = await submit("bob", "WRITE", { dependsOn: [id] });
  const queued = await submit("alice", "WRITE");
  await call("cancel_task", { id: queued, reason: "obsolete" });
  await call("cancel_task", { id, reason: "obsolete" });
  for (const x of [queued, id, child]) {
    const r = await call("wait_all", { ids: [x] });
    assert.equal(r.error, true);
    assert.match(r.text, /cancelled|依赖/);
  }
});

test("failed or unknown prerequisites do not release dependent work", async (t) => {
  const { call, submit, cwd } = await setup(t);
  const missing = await call("submit_task", { agentId: "alice", task: "WRITE", cwd, dependsOn: ["unknown"] });
  assert.equal(missing.error, true);
  const id = await submit("alice", "FAIL");
  const child = await submit("bob", "WRITE", { dependsOn: [id] });
  const r = await call("wait_all", { ids: [child] });
  assert.equal(r.error, true);
  assert.match(r.text, /依赖/);
});

test("economy policy picks a high-quota qualified candidate, never an unrelated member", async (t) => {
  const { call, submit } = await setup(t, { MAO_STRATEGY: "economy", MAO_QUOTAS: JSON.stringify({ alice: "少", bob: "多", eve: "多" }) });
  const id = await submit("alice", "quick", { alternatives: ["bob"] });
  const r = await call("wait_all", { ids: [id] });
  assert.match(r.text, /agent: bob/);
});

test("parallel limit, priority and execution history are respected", async (t) => {
  const { call, submit, logs } = await setup(t, { MAO_PARALLEL: "1" });
  const first = await submit("alice", "DELAY");
  const last = await submit("bob", "ordinary");
  const second = await submit("eve", "important", { priority: 9 });
  await call("wait_all", { ids: [first, last, second] });
  const events = fs.readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    events.filter((e) => e.k === "task_started").map((e) => e.id),
    [first, second, last],
  );
  const stats = await call("task_stats");
  assert.equal(stats.error, false, stats.text);
  assert.equal(JSON.parse(stats.text).alice.completed, 1);
});

test("rejected review prevents dependent tasks from running", async (t) => {
  const { submit, call, cwd } = await setup(t);
  const id = await submit("alice", "WRITE");
  const next = await submit("bob", "DELAY", { dependsOn: [id] });
  const result = await call("wait_all", { ids: [id, next] });
  const reviewId = result.text.match(/审查编号 (r[\w-]+)/)?.[1];
  const page = await call("read_change", { id: reviewId, file: "worker.txt" });
  assert.equal(page.text, "proposal");
  await call("review_changes", { id: reviewId, decision: "reject" });
  const blocked = await call("wait_any", { ids: [next] });
  assert.equal(blocked.error, true);
  assert.match(blocked.text, /依赖/);
  assert.equal(fs.existsSync(path.join(cwd, "worker.txt")), false);
});

test("worker cancellations from desktop stop the selected job, leaving siblings alive", async (t) => {
  const { submit, call, logs } = await setup(t);
  const a = await submit("alice", "DELAY");
  const b = await submit("bob", "DELAY");
  fs.writeFileSync(path.join(logs, "cancel-" + a), "cancel");
  assert.match((await call("wait_delegation", { id: a })).text, /cancelled/);
  assert.match((await call("wait_delegation", { id: b })).text, /completed/);
});

test("project facts are explicitly namespaced and survive a separate conversation", async (t) => {
  const { call, logs } = await setup(t, {});
  const board = path.join(logs, "board.json");
  const a = await setup(t, { MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: "a" });
  const b = await setup(t, { MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: "b" });
  await a.call("set_context", { key: "project:api", value: "version 2" });
  await a.call("set_context", { key: "draft", value: "private" });
  assert.match((await b.call("get_context", { keys: ["project:api"] })).text, /version 2/);
  assert.equal((await b.call("get_context", { keys: ["draft"] })).error, true);
});

test("DeepSeek synchronous entry stages only its work and rejects without touching the source", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-dsh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsh = path.join(dir, "dsh");
  fs.writeFileSync(
    dsh,
    `#!/bin/sh
cat >/dev/null
printf 'private' > output.txt
printf '%s\\n' '{"type":"final","text":"done","reason":{"kind":"completed"}}'
`,
    { mode: 0o700 },
  );
  const { call, cwd } = await setup(t, { DSH_PATH: dsh });
  fs.writeFileSync(path.join(cwd, "output.txt"), "local");
  const r = await call("delegate_to_deepseek", { task: "working", cwd });
  assert.equal(r.error, false, r.text);
  assert.equal(fs.readFileSync(path.join(cwd, "output.txt"), "utf8"), "local");
  const reviewId = r.text.match(/审查编号 (r[\w-]+)/)?.[1];
  assert.ok(reviewId);
  const result = await call("review_changes", { id: reviewId, decision: "reject" });
  assert.equal(result.error, false);
  assert.equal(fs.readFileSync(path.join(cwd, "output.txt"), "utf8"), "local");
});

test("DeepSeek finishes with ordinary commands and its full time, a dangerous command ends it", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-dsh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsh = path.join(dir, "dsh");
  fs.writeFileSync(
    dsh,
    `#!/bin/sh
[ "$3" = --dump-config ] && exit 1
cat >/dev/null
cat "${dir}/events"
sleep 0.3
printf '%s\\n' '{"type":"final","text":"done","reason":{"kind":"completed"}}'
`,
    { mode: 0o700 },
  );
  const run = (...commands) => fs.writeFileSync(path.join(dir, "events"), commands.map((command) => JSON.stringify({ type: "tool_call", tool: "bash", input: { command, workdir: "sub" } }) + "\n").join(""));
  const { call, cwd, logs } = await setup(t, { DSH_PATH: dsh });
  fs.mkdirSync(path.join(cwd, "sub"));
  fs.writeFileSync(path.join(cwd, "sub", "a.txt"), "a");
  const limit = () => fs.readdirSync(logs).flatMap((f) => fs.readFileSync(path.join(logs, f), "utf8").split("\n")).filter((l) => l.includes('"kind":"call"')).map((l) => JSON.parse(l).timeoutSec);

  run("rm -rf tests/__pycache__ pkg/__pycache__ && find . -maxdepth 3 -type f | sort", "cat > docs.md <<'EOF'\n`launchctl load ~/Library/LaunchAgents/x.plist`\nEOF", "rm -rf ../build");
  const good = await call("delegate_to_deepseek", { task: "clean", cwd, timeoutSec: 60 });
  assert.match(good.text, /status: completed/);
  assert.match(good.text, /commands run \(3\)/);
  assert.doesNotMatch(good.text, /❓|⛔/);
  assert.deepEqual(limit(), [900]);

  run("npm test", "rm -rf ../..");
  const bad = await call("delegate_to_deepseek", { task: "clean", cwd, timeoutSec: 1200 });
  assert.match(bad.text, /status: (?!completed)/);
  assert.match(bad.text, /blocked command（?.*递归删除整个工作目录或上级目录/);
  assert.deepEqual(limit().sort(), [1200, 900]);
});

test("automatic file verification flags invalid JSON before merge, failed verification remains visible", async (t) => {
  const { call, cwd, logs, submit } = await setup(t);
  const id = await submit("alice", "BAD_JSON");
  const result = await call("wait_all", { ids: [id] });
  assert.match(result.text, /broken.json.*JSON.*失败/);
  assert.equal(fs.existsSync(path.join(cwd, "broken.json")), false);
  const testResult = await call("record_verification", { ids: [id], command: "node --test", passed: false, summary: "invalid config" });
  assert.equal(testResult.error, false);
  const events = fs.readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(events.some((e) => e.k === "verification" && e.id === id && !e.passed && e.summary === "invalid config"));
});

test("review conflicts are errors and remain retryable while downstream stays pending", async (t) => {
  const { call, cwd, submit } = await setup(t);
  const id = await submit("alice", "WRITE");
  const result = await call("wait_all", { ids: [id] });
  const reviewId = result.text.match(/审查编号 (r[\w-]+)/)?.[1];
  fs.writeFileSync(path.join(cwd, "worker.txt"), "editor");
  const conflicting = await call("review_changes", { id: reviewId, decision: "approve" });
  assert.equal(conflicting.error, true);
  assert.equal((await call("read_change", { id: reviewId, file: "worker.txt" })).text, "proposal");
  await call("review_changes", { id: reviewId, decision: "reject" });
  assert.equal(fs.readFileSync(path.join(cwd, "worker.txt"), "utf8"), "editor");
});

test("asynchronous execution does not leak the original project or app-control environment", async (t) => {
  const { call, submit, cwd } = await setup(t);
  const id = await submit("alice", "PRINT_ROOT");
  const r = await call("wait_all", { ids: [id] });
  assert.ok(!r.text.includes(cwd), r.text);
});

test("the registered group applies to scheduling and the alternatives list", async (t) => {
  const { call, cwd } = await setup(t, { MAO_GROUP: JSON.stringify({ members: [{ id: "alice", role: "dev" }] }) });
  const r = await call("submit_task", { agentId: "eve", alternatives: ["bob"], task: "WRITE", cwd, mode: "workspace-write" });
  assert.equal(r.error, true);
  assert.equal(JSON.parse((await call("list_tasks")).text).length, 0);
});

test("an outdated queued task cannot change a newer interface contract by accident", async (t) => {
  const { call, submit } = await setup(t);
  await call("set_context", { key: "api", value: "version-one" });
  await submit("alice", "DELAY");
  const second = await submit("alice", "quick", { contextKeys: ["api"] });
  await call("set_context", { key: "api", value: "version-two" });
  const r = await call("wait_any", { ids: [second] });
  assert.match(r.text, /version-one/);
  assert.doesNotMatch(r.text, /version-two/);
});

test("cancelling a member waiting for login frees its slot without waiting for login timeout", async (t) => {
  const auth = fs.mkdtempSync(path.join(os.tmpdir(), "studio-login-"));
  t.after(() => fs.rmSync(auth, { recursive: true, force: true }));
  const { submit, call } = await setup(t, { MAO_SIM_CODEX_LOGGED_OUT: auth, MAO_AUTH_DIR: auth, MAO_LOGIN_WAIT_SEC: "4", MAO_PARALLEL: "1" });
  const id = await submit("codex", "login");
  const next = await submit("bob", "next");
  for (let i = 0; i < 50 && !fs.existsSync(path.join(auth, "codex.json")); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(fs.existsSync(path.join(auth, "codex.json")));
  await call("cancel_task", { id, reason: "skip login" });
  const out = await Promise.race([call("wait_all", { ids: [next] }), new Promise((r) => setTimeout(() => r({ text: "still blocked" }), 1300).unref())]);
  assert.match(out.text, /status: completed/);
});

test("batch edits narrow an oversized subproject before launch and retain project-relative review paths", async (t) => {
  const { call, cwd, logs } = await setup(t);
  const dir = path.join(cwd, "tools", "synthos-desktop");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "CONTRACT.md"), "local spec");
  fs.writeFileSync(path.join(cwd, "unrelated.txt"), "not needed");
  const blob = path.join(dir, "model.bin");
  fs.writeFileSync(blob, "");
  fs.truncateSync(blob, 33 * 1024 ** 2);
  const tasks = ["alice", "bob"].map((agentId) => ({
    agentId, cwd, mode: "workspace-write",
    task: `Implement SYNTH in ${dir}. Read tools/synthos-desktop/CONTRACT.md first. Create engine.js.`,
  }));
  const queued = await call("submit_tasks", { tasks });
  const ids = [...queued.text.matchAll(/delegation: (d[\w-]+)/g)].map((m) => m[1]);
  assert.equal(ids.length, 2);
  for (const [i, id] of ids.entries()) {
    const result = await call("wait_all", { ids: [id] });
    assert.equal(result.error, false, result.text);
    assert.ok(!result.text.includes(cwd));
    assert.match(result.text, /已自动缩小范围重试/);
    const review = result.text.match(/审查编号 (r[\w-]+)/)?.[1];
    const file = "tools/synthos-desktop/engine.js";
    assert.ok(review, result.text);
    assert.equal((await call("read_change", { id: review, file })).text, "implementation");
    assert.equal(fs.existsSync(path.join(dir, "engine.js")), false);
    const done = await call("review_changes", { id: review, decision: i ? "approve" : "reject", files: [file] });
    assert.equal(done.error, false, done.text);
  }
  assert.equal(fs.readFileSync(path.join(dir, "engine.js"), "utf8"), "implementation");
  assert.equal(fs.existsSync(path.join(cwd, "engine.js")), false);
  assert.equal(fs.readdirSync(logs).filter((f) => /_(alice|bob)\.jsonl$/.test(f)).length, 2);
});

test("an isolated dsh sandbox failure never asks for project ACL access or adds the attachment directory", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-dsh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsh = path.join(dir, "dsh");
  fs.writeFileSync(
    dsh,
    `#!/bin/sh
cat > "${dir}/prompt"
echo "$@" > "${dir}/args"
echo '{"type":"tool_result","error":{"code":"SANDBOX_PREPARATION_FAILED"}}'
`,
    { mode: 0o700 },
  );
  const { call, cwd } = await setup(t, { DSH_PATH: dsh, MAO_ATTACH_DIR: dir });
  const r = await call("delegate_to_deepseek", { task: "check", cwd });
  assert.equal(r.error, true);
  assert.doesNotMatch(r.text, /授予|SANDBOX_ACL/);
  assert.match(r.text, /隔离副本/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "args"), "utf8"), /--add-dir/);
});

test("Claude receives isolated edit permissions instead of external grants or full access", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "claude");
  const config = path.join(dir, "config.json");
  fs.writeFileSync(
    exe,
    `#!/bin/sh
cat > "${dir}/prompt"
echo "$@" > "${dir}/args"
echo '{"type":"result","subtype":"success","result":"done"}'
`,
    { mode: 0o700 },
  );
  fs.writeFileSync(
    config,
    JSON.stringify({ exe, name:"Claude·审查",role:"复杂项目审查",color:"#8967dd",edit: ["--dangerously-skip-permissions", "--add-dir", dir], isolated: ["--permission-mode", "dontAsk"], read: [] }),
  );
  const { submit, call } = await setup(t, { MAO_CLAUDE_MEMBER: config, MAO_PERMISSION: "full" });
  const roster = await call("list_agents");
  assert.match(roster.text,/Claude·审查/);
  assert.match(roster.text,/复杂项目审查/);
  const id = await submit("claude", "check");
  const result = await call("wait_all", { ids: [id] });
  assert.equal(result.error, false, result.text);
  const args = fs.readFileSync(path.join(dir, "args"), "utf8");
  assert.match(args, /dontAsk/);
  assert.match(fs.readFileSync(path.join(dir, "prompt"), "utf8"), /requested output format/);
  assert.doesNotMatch(args, /--add-dir|skip-permissions/);
});

test("a deputy discusses a project that is too large for a copy", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-deputy-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Each fake client reports where it runs, its arguments and its task.
  const fake = (name, reply) => {
    const exe = path.join(dir, name);
    fs.writeFileSync(exe, `#!/bin/sh
if [ "$1" = login ]; then exit; fi
if [ "$1" = --help ]; then echo; exit; fi
{ pwd -P; echo "$*"; cat; } > "${dir}/${name}-call"
${reply}
`, { mode: 0o700 });
    return exe;
  };
  const claude = fake("claude", `echo '{"type":"result","subtype":"success","result":"agreed"}'`);
  const codex = fake("codex", `echo '{"type":"item.completed","item":{"type":"agent_message","text":"agreed"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'`);
  const agy = fake("agy", `echo '{"event":"result","result":{"status":"SUCCESS","response":"agreed"}}'`);
  const config = path.join(dir, "config.json");
  fs.writeFileSync(config, JSON.stringify({ exe: claude, read: ["--read-flags"], edit: ["--edit-flags"], isolated: ["--isolated-flags"] }));
  const topic = "目标是整理这个项目。\n计划先核对全部资料，再决定保留哪些内容。";
  const readOnly = { claude: /--read-flags/, codex: /-s read-only/, gemini: /--mode plan/ };
  for (const deputy of ["claude", "codex", "gemini", "alice"]) {
    const { call, cwd, registry } = await setup(t, {
      MAO_CLAUDE_MEMBER: config, CODEX_PATH: codex, CODEX_HOME: dir, MAO_LOGIN_WAIT_SEC: "0", MAO_PERMISSION: "full", MAO_LEAD: "lead", MAO_DEPUTY: deputy, HOME: dir,
    });
    const list = JSON.parse(fs.readFileSync(registry, "utf8"));
    list.push({ id: "gemini", name: "Gemini", type: "cli", enabled: true, canEdit: true, canRun: true, cli: { exe: agy, args: "--mode auto", input: "stdin", output: "jsonl", answerField: "result.response" } });
    fs.writeFileSync(registry, JSON.stringify(list));
    fs.writeFileSync(path.join(cwd, "notes.md"), "notes");
    const small = await call("consult_deputy", { topic, cwd });
    assert.match(small.text, /status: completed/, deputy);
    assert.doesNotMatch(small.text, /超过副本限制/);
    fs.writeFileSync(path.join(cwd, "movie.mov"), "");
    fs.truncateSync(path.join(cwd, "movie.mov"), 33 * 1024 ** 2);
    if (deputy === "alice") {
      // No enforced read-only mode: this member gets a copy without the large file.
      const r = await call("consult_deputy", { topic, cwd });
      assert.match(r.text, /status: completed/);
      assert.match(r.text, /副本未包含 movie\.mov/);
      assert.match(r.text, /\[隔离任务\]/);
      continue;
    }
    const before = fs.readFileSync(path.join(dir, (deputy === "gemini" ? "agy" : deputy) + "-call"), "utf8");
    assert.doesNotMatch(before, readOnly[deputy]);
    assert.notEqual(before.split("\n")[0], fs.realpathSync(cwd));
    const r = await call("consult_deputy", { topic, cwd });
    assert.equal(r.error, false, r.text);
    assert.match(r.text, /status: completed/);
    assert.match(r.text, /agreed/);
    assert.match(r.text, /直接只读查看了原项目/);
    const started = fs.readFileSync(path.join(dir, (deputy === "gemini" ? "agy" : deputy) + "-call"), "utf8");
    assert.equal(started.split("\n")[0], fs.realpathSync(cwd), deputy);
    assert.match(started, readOnly[deputy]);
    assert.doesNotMatch(started, /--edit-flags|--isolated-flags|danger/);
    assert.match(started, /只读讨论/);
    assert.match(started, /先核对全部资料/);
  }
});

test("a subdirectory proposal detects claims relative to the project and marks its logs as isolated", async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "studio-board-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const board = path.join(base, "board.json");
  fs.writeFileSync(
    board,
    JSON.stringify({ conversations: { other: { status: "running", title: "other", claims: [{ path: "src/worker.txt", reason: "reserved" }] } } }),
  );
  const { cwd, call, submit, logs } = await setup(t, { MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: "mine" });
  const sub = path.join(cwd, "src");
  fs.mkdirSync(sub);
  const id = await submit("alice", "WRITE", { cwd: sub });
  const result = await call("wait_all", { ids: [id] });
  assert.match(result.text, /CONFLICT.*\n.*src\/worker.txt/);
  const file = fs.readdirSync(logs).find((f) => f.endsWith("_alice.jsonl"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(logs, file), "utf8").split("\n")[0]).isolated, true);
});

function sharedBoard(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-board-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "board.json");
}

test("同项目请求严格校验身份和游标，禁止在参数里指定项目或提高权限", async () => {
  const { projectRequestSchema } = await import("../dist/projectConversations.js");
  const operation = { action: "read", id: "other", afterSeq: 0, waitSec: 1 };
  const req = { runId: "mine", agentId: "lead", turnId: "current", token: "a".repeat(48), operation };
  assert.deepEqual(projectRequestSchema.parse(req), req);
  for (const patch of [
    { runId: "../a" }, { agentId: "" }, { turnId: "t".repeat(81) }, { token: "?" }, { projectId: "x" },
    { operation: { ...operation, before: 30 } }, { operation: { ...operation, afterSeq: Number.MAX_SAFE_INTEGER + 1 } },
    { operation: { action: "list", offset: 100001 } }, { operation: { action: "send", id: "peer", text: "ok", permission: "full" } },
  ]) assert.equal(projectRequestSchema.safeParse({ ...req, ...patch }).success, false);
});

test("项目对话工具只使用组长当轮身份，单人组也可读取和发送，丢失回执不重发", async t => {
  const http = await import("node:http");
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === "/env") return res.end("{}");
    assert.equal(req.url, "/project/conversations");
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, "Bearer fixture");
    req.setEncoding("utf8");
    let body = "";
    for await (const chunk of req) body += chunk;
    const { operation, ...identity } = JSON.parse(body);
    assert.deepEqual(identity, { runId: "mine", agentId: "claude", turnId: "turn1", token: "a".repeat(48) });
    calls.push(operation);
    if (operation.id === "refused") {
      res.statusCode = 403;
      return res.end(JSON.stringify({ ok: false, text: "对话不存在或不可访问" }));
    }
    if (operation.id === "unknown") return req.socket.destroy();
    res.end(JSON.stringify({ ok: true, text: JSON.stringify(operation) }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const env = {
    MAO_GROUP: JSON.stringify({ lead: "claude", members: [] }), MAO_LEAD: "claude",
    MAO_BOARD_PATH: sharedBoard(t), MAO_CONVERSATION_ID: "mine", MAO_PROJECT_TOKEN: "a".repeat(48),
    MAO_APP_URL: "http://127.0.0.1:" + server.address().port, MAO_APP_TOKEN: "fixture",
  };
  const list = "list_project_conversations", read = "read_project_conversation", send = "send_project_instruction";
  const { call, client } = await setup(t, env);
  const tools = (await client.listTools()).tools;
  const allowed = JSON.parse(fs.readFileSync(new URL("../../../config/claude-allowed-tools.json", import.meta.url), "utf8"));
  for (const name of [list, read, send]) {
    assert.ok(allowed.includes("mcp__mao-bridge__" + name));
    assert.equal(tools.find(x => x.name === name).annotations.readOnlyHint, name !== send);
  }
  for (const [name, args] of [
    [list, { offset: -1 }], [read, { id: "../other" }], [read, { id: "x", waitSec: 2 }],
    [read, { id: "x", before: 1, afterSeq: 0 }], [read, { id: "x", afterSeq: 1, waitSec: 31 }],
    [send, { id: "x", text: " " }], [send, { id: "x", text: "x".repeat(4001) }],
    [send, { id: "x", text: "y", runId: "other" }], [read, { id: "x", action: "send", text: "y" }],
  ]) assert.equal((await call(name, args)).error, true, name);
  assert.equal(calls.length, 0);
  for (const [name, args, action] of [
    [list, {}, "list"], [list, { offset: 20 }, "list"],
    [read, { id: "peer", before: 80 }, "read"], [read, { id: "peer", afterSeq: 0, waitSec: 30 }, "read"],
    [send, { id: "peer", text: "推进第三步" }, "send"],
  ]) {
    const reply = await call(name, args);
    assert.equal(reply.error, false, reply.text);
    assert.deepEqual(JSON.parse(reply.text), { action, ...args });
  }
  assert.deepEqual(await call(read, { id: "refused" }), { error: true, text: "对话不存在或不可访问" });
  const uncertain = await call(send, { id: "unknown", text: "推进" });
  assert.equal(uncertain.error, true);
  assert.match(uncertain.text, /read_project_conversation/);
  assert.equal(calls.length, 7);
  assert.equal(tools.some(t => t.name === "coordinate_project"), false);
  const manager = await setup(t, { ...env, MAO_COORDINATOR: "1", MAO_BOARD_PATH: "" });
  assert.ok(!(await manager.client.listTools()).tools.some(x => ["project_status","post_note","read_notes"].includes(x.name)));
  const decision = {kind:"decide", id:"peer", choice:"defer", reason:"failed smoke test"};
  const done = await manager.call("coordinate_project", decision);
  assert.equal(done.error,false,done.text);
  assert.deepEqual(JSON.parse(done.text),{action:"coordinate",...decision});
  assert.equal((await manager.call("coordinate_project",{...decision,mode:"auto"})).error,true);
  const review = {kind:"assess", id:"peer", verdict:"passed", evidence:"tests ran", commit:"b".repeat(40), commits:["a".repeat(40)]};
  assert.deepEqual(JSON.parse((await manager.call("coordinate_project", review)).text),{action:"coordinate",...review});
  assert.equal((await manager.call("coordinate_project",{...review,commits:["HEAD~1"]})).error,true);
  for (const override of [{ MAO_PROJECT_TOKEN: "" }, { MAO_PERMISSION: "plan" }, { MAO_PROJECT_READ_ONLY: "1" }]) {
    const other = await setup(t, { ...env, ...override });
    const names = (await other.client.listTools()).tools.map(x => x.name);
    for (const name of [list, read]) assert.equal(names.includes(name), override.MAO_PROJECT_TOKEN !== "");
    assert.ok(!names.includes(send));
  }
});

test("MCP guidance does not require board calls on every independent read-only turn", async (t) => {
  const { client } = await setup(t, { MAO_BOARD_PATH: sharedBoard(t), MAO_CONVERSATION_ID: "lead" });
  const { tools } = await client.listTools();
  const guidance = Object.fromEntries(tools.map(({ name, description }) => [name, description]));
  for (const name of ["project_status", "release_files"]) {
    assert.doesNotMatch(guidance[name], /\balways\b|\b(?:every|each) (?:run|turn)\b/i, name);
  }
  assert.match(guidance.project_status, /read.only/i);
  const tool = name => tools.find(t => t.name === name).inputSchema.properties;
  for (const fields of [tool("submit_task"), tool("submit_tasks").tasks.items.properties]) {
    assert.match(fields.fresh.description, /unrelated/i);
    assert.match(fields.fresh.description, /follow-up/i);
  }
  assert.match(guidance.release_files, /\b(?:if|only|when)\b.*\bclaims?\b/i);
});

test("Claude's edits claim their files, a held file is refused once and notes arrive on the way", async t => {
  const board = sharedBoard(t);
  const lead = id => setup(t, { MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: id, MAO_LEAD: "claude" });
  const one = await lead("one");
  const two = await lead("two");
  const edit = async ({ call, cwd }, file) => {
    const r = await call("studio_guard", { event: "PreToolUse", edit: "1", value: path.resolve(cwd, file) });
    assert.equal(r.error, false, r.text);
    return JSON.parse(r.text).hookSpecificOutput;
  };
  const claims = id => JSON.parse(fs.readFileSync(board)).conversations[id]?.claims.map(c => c.path) ?? [];
  assert.equal(await edit(one, "src/Main.ts"), undefined);
  assert.equal(await edit(one, "src/Main.ts"), undefined);
  assert.equal(await edit(one, "../notes.txt"), undefined, "outside the project");
  assert.deepEqual(claims("one"), ["src/main.ts"]);

  const refused = await edit(two, "src/main.ts");
  assert.equal(refused.permissionDecision, "deny");
  assert.match(refused.permissionDecisionReason, /src\/main\.ts ← 对话 one[\s\S]*wait_for_files[\s\S]*重新提交/);
  assert.equal(await edit(two, "src/main.ts"), undefined, "the lead decided to go on");
  assert.equal((await edit(two, "src/util.ts")), undefined);
  assert.deepEqual(claims("two"), ["src/util.ts"], "never takes over a claim");

  await two.call("post_note", { to: "one", text: "请先保留登录页", kind: "note" });
  const told = await edit(one, "src/Main.ts");
  assert.equal(told.permissionDecision, undefined);
  assert.match(told.additionalContext, /请先保留登录页/);
  assert.equal(await edit(one, "src/Main.ts"), undefined, "delivered once");

  fs.writeFileSync(board, "{");
  assert.equal(await edit(two, "src/other.ts"), undefined, "a damaged board does not stop the work");
});

test("wait_for_files claims the full set immediately or times out without partial ownership", async (t) => {
  const board = sharedBoard(t);
  const one = await setup(t, { MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: "one" });
  const two = await setup(t, { MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: "two" });
  const request = { paths: ["src/main.ts", "test.ts"], reason: "implement", timeoutSec: 1 };
  const first = await one.call("wait_for_files", request);
  assert.equal(first.error, false, first.text);
  assert.equal(fs.existsSync(board), true);
  assert.equal(JSON.parse(fs.readFileSync(board)).conversations.one?.claims.length, 2);
  const other = await two.call("claim_files", { paths: ["src/util/../main.ts"], reason: "also edit" });
  assert.match(other.text, /冲突/);
  const fail = await two.call("wait_for_files", { ...request, paths: ["test.ts", "new.ts"] });
  assert.match(fail.text, /超时/);
  assert.equal(fail.error, true);
  const state = JSON.parse(fs.readFileSync(board));
  assert.equal(state.conversations.two.status, "running");
  assert.deepEqual(state.conversations.two.claims, []);
  assert.ok(!state.conversations.two.waitingFor);
  assert.doesNotMatch(state.conversations.two.planStep, /等待/);
});

test("two MCP processes competing for one file acquire it one at a time, then transfer the entire set", async (t) => {
  const board = sharedBoard(t);
  const clients = await Promise.all(["a", "b"].map((id) => setup(t, { MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: id })));
  const claims = clients.map(({ call }, idx) =>
    call("wait_for_files", { paths: [idx ? "src/./main.ts" : "src/main.ts", "test" + idx + ".ts"], reason: "implement", timeoutSec: 4 }).then((out) => ({
      idx,
      out,
    })),
  );
  const { idx, out } = await Promise.race(claims);
  assert.ok(!out.error, out.text);
  const winner = idx === 0 ? "a" : "b";
  const waiter = idx === 0 ? "b" : "a";
  const state = () => JSON.parse(fs.readFileSync(board)).conversations;
  const until = Date.now() + 2000;
  while (!state()[waiter]?.waitingFor && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
  const during = state();
  assert.equal(during[winner].claims.length, 2);
  assert.equal(during[waiter].waitingFor?.conversationId, winner);
  assert.deepEqual(during[waiter].claims, []);
  assert.equal((await clients[idx].call("release_files")).error, false);
  const second = (await claims[1 - idx]).out;
  assert.ok(!second.error, second.text);
  const after = state();
  assert.deepEqual(after[winner].claims, []);
  assert.equal(after[waiter].claims.length, 2);
  assert.equal(after[waiter].status, "running");
  assert.ok(!after[waiter].waitingFor);
});

test("board contention does not block cancellation, scheduling or task queries", async (t) => {
  const board = sharedBoard(t);
  const { call } = await setup(t, { MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: "a" });
  fs.writeFileSync(board + ".lock", "");
  const claim = call("claim_files", { paths: ["a"], reason: "test" });
  const first = await Promise.race([call("list_tasks").then(() => "tasks"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 600))]);
  fs.unlinkSync(board + ".lock");
  assert.equal((await claim).error, false);
  assert.equal(first, "tasks");
});

test("a read-only project_status does not rewrite an unchanged board or trigger refreshes", async (t) => {
  const board = sharedBoard(t);
  const { call } = await setup(t, { MAO_BOARD_PATH: board, MAO_CONVERSATION_ID: "a" });
  await call("claim_files", { paths: ["src"], reason: "test" });
  const at = new Date(1700000000000);
  fs.utimesSync(board, at, at);
  await call("project_status");
  await call("read_notes");
  assert.equal(fs.statSync(board).mtimeMs, at.getTime());
});

test("a failed verification blocks dependent jobs until a passing rerun, never revives a rejected proposal", async (t) => {
  const { call, submit } = await setup(t);
  const id = await submit("alice", "proposal WRITE");
  const result = await call("wait_all", { ids: [id] });
  const review = result.text.match(/审查编号 (r[\w-]+)/)?.[1];
  const child = await submit("bob", "must wait", { dependsOn: [id] });
  const verify = (parent, passed) => call("record_verification", { ids: [parent], command: "test", passed, summary: "check" });
  await verify(id, false);
  await call("review_changes", { id: review, decision: "approve" });
  const blocked = await call("wait_all", { ids: [child] });
  assert.equal(blocked.error, true, blocked.text);
  assert.match(blocked.text, /依赖/);
  assert.equal((await call("wait_any", { ids: [id] })).error, true);
  await verify(id, true);
  const retry = await submit("bob", "rerun", { dependsOn: [id], retryOf: child });
  assert.equal((await call("wait_all", { ids: [retry] })).error, false);
  const bad = await submit("alice", "FAIL");
  await call("wait_all", { ids: [bad] });
  await verify(bad, true);
  const invalid = await submit("bob", "not allowed", { dependsOn: [bad] });
  assert.equal((await call("wait_all", { ids: [invalid] })).error, true);
});

test("known preflight failure cannot release downstream work on approval alone", async (t) => {
  const { call, submit } = await setup(t);
  const id = await submit("alice", "BAD_JSON");
  const result = await call("wait_all", { ids: [id] });
  const review = result.text.match(/审查编号 (r[\w-]+)/)?.[1];
  await call("review_changes", { id: review, decision: "approve" });
  const child = await submit("bob", "quick", { dependsOn: [id] });
  assert.equal((await call("wait_all", { ids: [child] })).error, true);
});

test("a candidate list needs only one availability snapshot and one final check at launch", async (t) => {
  const http = await import("node:http");
  let statusReads = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/status") statusReads++;
    res.end(JSON.stringify({ unavailable: { alice: "busy", bob: "busy" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { call, submit } = await setup(t, { MAO_APP_TOKEN: "test", MAO_APP_URL: "http://127.0.0.1:" + server.address().port });
  const id = await submit("alice", "test", { alternatives: ["bob", "eve"] });
  const out = await call("wait_all", { ids: [id] });
  assert.match(out.text, /agent: eve/);
  assert.ok(statusReads <= 2, "status checks: " + statusReads);
});

test("a CLI without native file editing uses the common project tools and review", async (t) => {
  const { call, cwd } = await setup(t);
  const registry = path.join(path.dirname(cwd), "agents.json");
  const agents = JSON.parse(fs.readFileSync(registry));
  agents[0].canEdit = false;
  const script=path.join(path.dirname(cwd),"text-cli.mjs");
  fs.writeFileSync(script,`let task="";for await(const chunk of process.stdin)task+=chunk;console.log(task.includes("已在隔离副本中写入")?"完成":JSON.stringify({studioTool:"write_file",arguments:{path:"worker.txt",content:"proposal"}}));`);
  agents[0].cli={exe:process.execPath,args:JSON.stringify(script),input:"stdin",output:"text"};
  fs.writeFileSync(registry, JSON.stringify(agents));
  const r = await call("submit_task", { agentId: "alice", task: "WRITE", mode: "workspace-write", cwd });
  assert.equal(r.error,false,r.text);
  const id=r.text.match(/delegation: (d\w+)/)[1];
  const result=await call("wait_all",{ids:[id]});
  assert.match(result.text,/审查编号/);
  assert.equal(fs.existsSync(path.join(cwd,"worker.txt")),false);
  await call("review_changes",{id:result.text.match(/审查编号 (r\w+)/)[1],decision:"approve"});
  assert.equal(fs.readFileSync(path.join(cwd,"worker.txt"),"utf8"),"proposal");
});

test("CLI templates preserve literal task text, dollar sequences and brace placeholders in paths", async () => {
  const { fillArgs } = await import("../dist/registry.js");
  const task = "账单 $$ 和正则替换 $& 的说明";
  assert.deepEqual(fillArgs("-C {cwd} --task {task} --model {model}", { task, cwd: "a/{model}/", model: "v1", effort: "" }), [
    "-C",
    "a/{model}/",
    "--task",
    task,
    "--model",
    "v1",
  ]);
});

test("explicit Codex work may wait for an active login, alternatives skip it and cancellation stays final", async (t) => {
  const auth = fs.mkdtempSync(path.join(os.tmpdir(), "studio-wait-auth-"));
  t.after(() => fs.rmSync(auth, { recursive: true, force: true }));
  const file = path.join(auth, "codex.json");
  fs.writeFileSync(file, JSON.stringify({ state: "logging_in", at: Date.now() }));
  const http = await import("node:http");
  const server = http.createServer((_, res) => res.end(JSON.stringify({ unavailable: { codex: "未登录" }, waitingForLogin: { codex: true } })));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { submit, call } = await setup(t, {
    MAO_SIM_CODEX_LOGGED_OUT: auth,
    MAO_AUTH_DIR: auth,
    MAO_LOGIN_WAIT_SEC: "5",
    MAO_APP_TOKEN: "test",
    MAO_APP_URL: "http://127.0.0.1:" + server.address().port,
  });
  const chosen = await submit("codex", "test", { alternatives: ["bob"] });
  assert.match((await call("wait_all", { ids: [chosen] })).text, /agent: bob/);
  const id = await submit("codex", "login");
  await new Promise((resolve) => setTimeout(resolve, 180));
  const list = await call("list_tasks");
  assert.match(list.text, /running/);
  await call("cancel_task", { id, reason: "stop" });
  assert.equal((await call("wait_all", { ids: [id] })).error, true);
  fs.writeFileSync(file, JSON.stringify({ state: "cancelled", at: Date.now() }));
  const cancelled = await submit("codex", "cancelled");
  const blocked = await call("wait_all", { ids: [cancelled] });
  assert.equal(blocked.error, true);
  assert.match(blocked.text, /未登录/);
  assert.equal(JSON.parse(fs.readFileSync(file)).state, "cancelled");
});

test("one batch submits all IDs before scheduling, considers load, and respects per-member limits", async (t) => {
  const { call, cwd, logs } = await setup(t);
  const base = { agentId: "alice", cwd, mode: "workspace-write", task: "DELAY" };
  const tasks = [base, { ...base, alternatives: ["bob"] }, { ...base, task: "quick" }];
  const submitted = await call("submit_tasks", { tasks });
  assert.ok(!submitted.error, submitted.text);
  const ids = [...submitted.text.matchAll(/delegation: (d[0-9a-f]+)/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, 3);
  assert.equal((await call("wait_all", { ids })).error, false);
  const log = fs.readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    log.slice(0, 3).map((e) => [e.k, e.id]),
    ids.map((id) => ["delegate", id]),
  );
  assert.deepEqual(
    log.filter((e) => e.k === "task_started").map((e) => e.who),
    ["alice", "bob", "alice"],
  );
  assert.ok(log.findIndex((e) => e.k === "delegate_result" && e.id === ids[0]) < log.findIndex((e) => e.k === "task_started" && e.id === ids[2]));
});

test("a malformed, unauthorised or unresolved item in a batch prevents any launch", async (t) => {
  const { call, cwd } = await setup(t, { MAO_GROUP: JSON.stringify({ members: [{ id: "alice" }] }) });
  const base = { agentId: "alice", cwd, mode: "workspace-write", task: "WRITE" };
  for (const extra of [{ agentId: "eve" }, { dependsOn: ["missing"] }, { retryOf: "missing" }, { mode: "unsupported" }, { task: "" }]) {
    const r = await call("submit_tasks", { tasks: [base, { ...base, ...extra }] });
    assert.equal(r.error, true);
    assert.equal(JSON.parse((await call("list_tasks")).text).length, 0);
  }
});

test("priority applies from the first slot of a batch and proposal approval still gates later tasks", async (t) => {
  const { call, cwd, logs } = await setup(t, { MAO_PARALLEL: "1" });
  const base = { agentId: "alice", cwd, mode: "workspace-write", task: "ordinary" };
  const result = await call("submit_tasks", { tasks: [base, { ...base, agentId: "bob", priority: 9, task: "WRITE" }] });
  const ids = [...result.text.matchAll(/delegation: (d[0-9a-f]+)/g)].map((m) => m[1]);
  assert.equal(ids.length, 2);
  const review = await call("wait_all", { ids });
  const id = review.text.match(/审查编号 (r[\w-]+)/)?.[1];
  assert.ok(id);
  assert.equal(fs.existsSync(path.join(cwd, "worker.txt")), false);
  await call("review_changes", { id, decision: "reject" });
  const events = fs.readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(events.find((e) => e.k === "task_started").id, ids[1]);
});

test("cancelling and immediately reassigning an API-style job returns exactly one receipt for the stopped attempt", async (t) => {
  const { call, submit, logs } = await setup(t);
  const read = { mode: "read-only" };
  const id = await submit("alice", "DELAY", read);
  const queued = await submit("alice", "queued", read);
  const trace = () => fs.readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  for (let i = 0; i < 50 && !trace().some((e) => e.k === "task_started" && e.id === id); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(trace().some((e) => e.k === "task_started" && e.id === id));
  for (const [name, task] of [
    ["cancel_delegation", queued],
    ["cancel_task", id],
  ]) {
    const reply = await call(name, { id: task, reason: "slow" });
    assert.equal(reply.error, false);
    assert.match(reply.text, /status: cancelled/);
    assert.deepEqual(
      trace()
        .filter((e) => e.id === task && ["delegate_result", "task_collected"].includes(e.k))
        .map((e) => e.k),
      ["delegate_result", "task_collected"],
    );
  }
  const retry = await submit("alice", "retry", { ...read, retryOf: id });
  assert.match((await call("wait_all", { ids: [retry] })).text, /status: completed/);
  assert.equal(JSON.parse((await call("list_tasks")).text).filter((t) => !t.collected).length, 0);
  await call("wait_all", { ids: [id] });
  assert.equal(trace().filter((e) => e.id === id && e.k === "task_collected").length, 1);
});

test("a late cancel cannot consume an unseen completed result or approve its files", async (t) => {
  const { call, submit, cwd } = await setup(t);
  const id = await submit("alice", "WRITE");
  const task = async () => JSON.parse((await call("list_tasks")).text).find((row) => row.id === id);
  for (let i = 0; i < 80 && !(await task()).reviewId; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  const ready = await task();
  assert.ok(ready.reviewId);
  const late = await call("cancel_task", { id, reason: "too late" });
  assert.match(late.text, /已结束/);
  assert.equal((await task()).collected, false);
  assert.equal((await task()).reviewId, ready.reviewId);
  assert.equal(fs.existsSync(path.join(cwd, "worker.txt")), false);
  await call("wait_all", { ids: [id] });
  await call("review_changes", { id: ready.reviewId, decision: "reject" });
});

test("Codex member resumes its own thread without adding the prior usage twice", { skip: process.platform === "win32" }, async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "studio-codex-meter-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const exe = path.join(folder, "codex");
  fs.writeFileSync(exe, `#!/bin/sh
if [ "$1" = login ]; then exit 0; fi
cat >/dev/null
echo '{"type":"thread.started","thread_id":"mock-codex-thread"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}'
if [ "$2" = resume ]; then
  echo '{"type":"turn.completed","usage":{"input_tokens":46045,"cached_input_tokens":30433,"output_tokens":10}}'
else
  echo '{"type":"turn.completed","usage":{"input_tokens":23012,"cached_input_tokens":7424,"output_tokens":5}}'
fi
`, { mode: 0o700 });
  const { call, cwd } = await setup(t, { CODEX_PATH: exe, CODEX_HOME: folder, MAO_LOGIN_WAIT_SEC: "0" });
  const run = async () => (await call("delegate_to_codex", { task: "check", cwd, mode: "read-only" })).text;
  assert.match(await run(), /"totalTokens":23017/);
  const second = await run();
  assert.match(second, /"totalTokens":23038/);
  assert.match(second, /"cachedInputTokens":23009/);
});

test("Codex desktop member sends only new observations on resume and can recover the full task on session loss", {skip:process.platform==="win32"}, async t => {
  const http = await import("node:http");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-worker-followup-"));
  const ops = [];
  const server = http.createServer(async (req,res) => {
    if (req.url !== "/computer/action") return res.end("{}");
    let text = "";
    for await (const part of req) text += part;
    const action = JSON.parse(text).operation.action;
    ops.push(action);
    res.end(JSON.stringify({ok:true,text:"data-round-" + ops.length}));
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  t.after(() => {server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const exe = path.join(dir,"codex");
  fs.writeFileSync(exe,`#!/bin/sh
if [ "$1" = login ]; then exit 0; fi
n=1
while [ -f "$CODEX_HOME/stdin$n" ]; do n=$((n+1)); done
cat > "$CODEX_HOME/stdin$n"
if [ "$n" = 3 ] && [ "$2" = resume ]; then echo 'session not found' >&2; exit 1; fi
echo '{"type":"thread.started","thread_id":"fixture-computer-session"}'
if [ "$n" -lt 3 ]; then
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"studioTool\\":\\"computer_use\\",\\"arguments\\":{\\"action\\":\\"observe\\"}}"}}'
else
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'
fi
echo '{"type":"turn.completed","usage":{"input_tokens":'$((n*20))',"cached_input_tokens":'$((n*10))',"output_tokens":'$n'}}'
`,{mode:0o700});
  const {call,cwd} = await setup(t,{
    CODEX_PATH:exe,CODEX_HOME:dir,MAO_LOGIN_WAIT_SEC:"0",MAO_APP_URL:"http://127.0.0.1:"+server.address().port,
    MAO_APP_TOKEN:"fixture",MAO_COMPUTER_USE:"1",MAO_COMPUTER_RUN_ID:"local",MAO_HARD_RULES:"test-policy",
  });
  const answer = await call("delegate_to_codex",{cwd,task:"unique-original-task",mode:"read-only"});
  assert.equal(answer.error,false,answer.text);
  assert.deepEqual(ops,["observe","observe","release"]);
  const [first,second,third,fresh] = [1,2,3,4].map(n=>fs.readFileSync(path.join(dir,"stdin"+n),"utf8"));
  for(const msg of [first,second,third,fresh])assert.match(msg,/test-policy/);
  assert.match(first,/unique-original-task/);
  assert.match(first,/"action":"observe"/);
  assert.doesNotMatch(first,/"action":"click"/);
  assert.match(second,/data-round-1/);
  assert.match(second,/"action":"click"/);
  assert.doesNotMatch(second,/unique-original-task/);
  assert.match(third,/data-round-2/);
  assert.doesNotMatch(third,/data-round-1|unique-original-task/);
  assert.match(fresh,/unique-original-task[\s\S]*data-round-1[\s\S]*data-round-2/);
  assert.match(answer.text,/"totalTokens":126/); // 21 + 21 + 84 after restarting
});

for (const member of ["Claude", "Antigravity"]) {
  test(member + " desktop member sends only new data on native resume with the original permissions", { skip: process.platform === "win32" }, async t => {
    const http = await import("node:http");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-native-resume-"));
    const actions = [];
    const server = http.createServer(async (req, res) => {
      if (req.url !== "/computer/action") return res.end("{}");
      let data = "";
      for await (const chunk of req) data += chunk;
      actions.push(JSON.parse(data).operation.action);
      res.end(JSON.stringify({ ok: true, text: "synthetic-observation" }));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const claude = member === "Claude";
    const exe = path.join(dir, claude ? "claude" : "agy");
    const config = path.join(dir, "config.json");
    const event = (answer, total) => JSON.stringify(claude
      ? { type: "result", session_id: "test-session", subtype: "success", result: answer, usage: { input_tokens: total - 2, output_tokens: 2 } }
      : { event: "result", result: { conversation_id: "test-session", status: "SUCCESS", response: answer, usage: { total_tokens: total } } });
    const observe = JSON.stringify({ studioTool: "computer_use", arguments: { action: "observe" } });
    fs.writeFileSync(exe, `#!/bin/sh
case " $* " in
  *" ${claude ? "--resume" : "--conversation"} test-session "*)
    cat > "${dir}/second"
    printf '%s\\n' "$@" > "${dir}/flags"
    printf '%s\\n' '${event("success", claude ? 12 : 43)}' ;;
  *)
    cat > "${dir}/first"
    printf '%s\\n' '${event(observe, 31)}' ;;
esac
`, { mode: 0o700 });
    fs.writeFileSync(config, JSON.stringify({ exe, read: ["--permission-mode", "dontAsk", "--disallowedTools", "Edit"] }));
    const { call, registry, submit } = await setup(t, {
      HOME: dir, MAO_APP_TOKEN: "fixture", MAO_APP_URL: "http://127.0.0.1:" + server.address().port,
      MAO_COMPUTER_USE: "1", MAO_COMPUTER_RUN_ID: "test", MAO_CLAUDE_MEMBER: config, MAO_HARD_RULES: "test-hard-rule",
    });
    if (!claude) {
      const list = JSON.parse(fs.readFileSync(registry, "utf8"));
      list[0].cli = { exe, input: "stdin", output: "jsonl", answerField: "result.response" };
      fs.writeFileSync(registry, JSON.stringify(list));
    }
    const id = await submit(claude ? "claude" : "alice", "original-task", { mode: "read-only" });
    const result = await call("wait_all", { ids: [id] });
    assert.match(result.text, /"totalTokens":43/);
    assert.deepEqual(actions, ["observe", "release"]);
    const read = file => fs.readFileSync(path.join(dir, file), "utf8");
    assert.match(read("first"), /original-task/);
    assert.match(read("second"), /test-hard-rule[\s\S]*synthetic-observation/);
    assert.doesNotMatch(read("second"), /original-task/);
    assert.match(read("flags"), claude ? /--disallowedTools\nEdit/ : /--mode\nplan/);
  });
}

test("Claude budget-only frames do not count as a worker delivery", { skip: process.platform === "win32" }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-markers-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "claude");
  const config = path.join(dir, "config.json");
  fs.writeFileSync(config, JSON.stringify({ exe, read: [] }));
  const { call, submit } = await setup(t, { MAO_CLAUDE_MEMBER: config });
  const marker = "<budget:remaining_tokens>2900</budget:remaining_tokens>";
  for (const answer of ["", marker, "checked"]) {
    const frames = [
      { type: "assistant", message: { content: [{ type: "text", text: "准备核对" }, { type: "tool_use", name: "Read" }] } },
      { type: "assistant", message: { content: [{ type: "text", text: marker }] } },
      { type: "result", subtype: "success", is_error: false, result: answer, usage: { input_tokens: 30, output_tokens: 7 } },
    ];
    fs.writeFileSync(exe, "#!/bin/sh\ncat >/dev/null\ncat <<'EOF'\n" + frames.map(x => JSON.stringify(x)).join("\n") + "\nEOF\n", { mode: 0o700 });
    const id = await submit("claude", "check", { mode: "read-only", fresh: true });
    const res = await call("wait_all", { ids: [id] });
    assert.match(res.text, answer === "checked" ? /status: completed/ : /status: failed/);
    assert.match(res.text, /"totalTokens":37/);
    assert.doesNotMatch(res.text, /budget:remaining_tokens/);
  }
});

test("通用 CLI 只读短任务省去操作协议，混合指令、共享资料和编辑仍有完整操作能力", async (t) => {
  const { call, submit, cwd } = await setup(t, { MAO_HARD_RULES: "always-preserve" });
  const direct = async (task, extra = {}) =>
    (await call("wait_all", { ids: [await submit("alice", task, { mode: "read-only", ...extra })] })).text;
  for (const task of [
    "只回复 OK",
    "计算 2+2，只回复结果数字，不要读写任何文件。",
    "2+2 等于多少？只回复数字。",
    "请计算 2+2，只返回数字结果。",
    "只读计算 2+2 的值，并直接回复结果，不做任何文件改动。",
    "请只读计算 2 + 2，不要读取或修改任何文件。仅按“2 + 2 = 结果”的格式返回答案。",
    "请只读计算 2+2，并报告计算结果。不要修改、创建或删除任何文件，也不要运行有副作用的命令。",
    "只读心算 2+2，只返回结果数字。不要访问文件、运行命令或联网。",
    "只读任务，不要修改任何文件或运行修改命令。请计算 2+2，并直接输出计算结果。",
    "计算 2+2，只回复结果数字。不要读取或修改任何文件。",
    "只读计算 17 × 23，只返回数字。",
    "Calculate 17 * 23. Reply with just the number.",
    "用一句话解释闭包",
  ]) {
    const r = await direct(task);
    assert.match(r, /always-preserve/);
    assert.ok(r.includes(task));
    assert.doesNotMatch(r, /read_file|list_files/);
  }
  for (const task of [
    "解释一下本项目",
    "17+23，接着查看项目",
    "心算 2+2，仅读取文件。",
    "计算 2+2，仅按“运行命令”的格式返回答案。",
    "只读任务，不要修改文件，运行测试。请计算2+2。",
    "计算2+2，只返回数字。读取文件后验证。",
    "只读计算 17 * 23 并读文件，只返回数字。",
    "你好，继续",
    "只读计算 17 × 23，再让 Codex 审查",
  ]) {
    assert.match(await direct(task), /read_file/);
  }
  await call("set_context", { key: "evidence", value: "saved-evidence" });
  assert.match(await direct("只回复 OK", { contextKeys: ["evidence"] }), /read_file[\s\S]*saved-evidence/);
  assert.match(await direct("只回复 OK", { kind: "test" }), /read_file/);
  assert.match(await direct("只回复 OK", { mode: "workspace-write" }), /status: completed/);
  assert.equal(fs.readdirSync(cwd).length, 0);
});

test("Claude 组员支持短答后恢复，保留同一委派、工作区限制、模型选择与合计用量", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-reply-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "claude"),
    file = path.join(dir, "member.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      exe,
      model: "opus",
      read: ["--model", "opus", "--permission-mode", "dontAsk", "--allowedTools", "Read", "--disallowedTools", "Write", "Bash"],
    }),
  );
  fs.writeFileSync(
    exe,
    `#!/bin/sh
if [ "$1" = "--help" ]; then
  if [ -n "$MAO_HARD_RULES" ] || [ -n "$MAO_APP_TOKEN" ] || [ "$PWD" = "$MAO_PROJECT_DIR" ]; then exit 1; fi
  echo '--system-prompt-snapshot --tools'
  exit
fi
input=$(cat)
case "$*" in *"--tools "*) answer='[[STUDIO_TOOLS]]';; *) answer='proof-checked';; esac
case "$input" in *"只回复 OK") answer='<metadata>OK</metadata>';; esac
printf '%s\\n' "$*" >> "${dir}/args"
printf '%s\\n' "$input" >> "${dir}/inputs"
echo '{"type":"system","subtype":"init","session_id":"session-123456"}'
echo '{"type":"result","subtype":"success","result":"'$answer'","usage":{"input_tokens":30,"cache_read_input_tokens":12,"output_tokens":3}}'
`,
    { mode: 0o700 },
  );
  const { call, submit } = await setup(t, { MAO_CLAUDE_MEMBER: file, MAO_HARD_RULES: "preserve-rule" });
  const id = await submit("claude", "什么是星图？", { mode: "read-only", model: "other" });
  const r = await call("wait_all", { ids: [id] });
  assert.match(r.text, /proof-checked/);
  assert.doesNotMatch(r.text, /STUDIO_TOOLS/);
  assert.match(r.text, /"totalTokens":90/);
  assert.match(r.text, /"cachedInputTokens":24/);
  const args = fs.readFileSync(path.join(dir, "args"), "utf8").trim().split("\n");
  assert.equal(args.length, 2);
  assert.match(args[0], /--tools /);
  assert.doesNotMatch(args[1], /--tools /);
  for (const arg of args) assert.match(arg, /--model other.*--permission-mode dontAsk/);
  assert.match(args[1], /--disallowedTools Write Bash/);
  const inputs = fs.readFileSync(path.join(dir, "inputs"), "utf8").split("preserve-rule");
  assert.equal(inputs.length, 3);
  assert.match(inputs[1], /No subdelegation/);
  assert.doesNotMatch(inputs[1], /CLAUDE.md|AGENTS.md|report changes/);
  assert.match(inputs[2], /CLAUDE.md/);
  assert.match(inputs[2], /什么是星图/);
  const simple = await submit("claude", "只回复 OK", { mode: "read-only", fresh: true });
  const answer = await call("wait_all", { ids: [simple] });
  assert.match(answer.text, /OK/);
  assert.doesNotMatch(answer.text, /<metadata>/);
  assert.match(answer.text, /"totalTokens":45/);
});

test("DeepSeek 短答和只读任务只省去不可用的原生工具，模型和编辑权限按本次任务选择", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-deepseek-tools-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "dsh");
  fs.writeFileSync(
    exe,
    `#!/bin/sh
if [ "$3" = --dump-config ]; then
  if [ -n "$MAO_AGENTS_PATH" ] || [ -n "$MAO_APP_TOKEN" ]; then exit 1; fi
  printf '%s\\n' '- id: agent-default-model' '  config:' '    model: deepseek-flash' '    provider: deepseek-official'
  for id in tool-bash tool-pwsh tool-fs tool-subagent tool-web; do
    echo "- id: $id"
    echo "  name: '@deepseek-ai/dsh-$id'"
  done
  echo "- id: tool-skill"
  echo "  name: '@custom/always'"
  exit
fi
cat > "${dir}/prompt"
printf '%s\\n' "$@" > "${dir}/args"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --patch ]; then cp "$2" "${dir}/overlay"; fi
  shift
done
echo '{"type":"final","text":"完成","reason":{"kind":"completed"}}'
`,
    { mode: 0o700 },
  );
  const { call, cwd, registry } = await setup(t, { DSH_PATH: exe });
  fs.writeFileSync(registry, JSON.stringify([{id:"deepseek",type:"builtin",builtin:"deepseek",enabled:true}]));
  fs.writeFileSync(path.join(cwd, "report.txt"), "VALUE_218");
  for (const [task, mode, files, shell] of [
    ["只回复 OK", "read-only", false, false],
    ["读取 report.txt，只回复数字", "read-only", false, false],
    ["检查文件", "read-only", true, false],
    ["修改文件", "workspace-write", true, true],
  ]) {
    const r = await call("delegate_to_deepseek", { task, cwd, mode, model: "deepseek-v4-pro" });
    assert.match(r.text, /status: completed/);
    if (task.includes("report.txt")) {
      const prompt = fs.readFileSync(path.join(dir, "prompt"), "utf8");
      assert.match(prompt, /VALUE_218/);
      assert.doesNotMatch(prompt, /computer_use|write_file/);
    }
    const overlay = fs.readFileSync(path.join(dir, "overlay"), "utf8");
    assert.match(overlay, /model: deepseek-v4-pro/);
    assert.match(overlay, /id: tool-subagent\n\s*disabled: true/);
    assert.equal(overlay.includes("id: tool-fs"), !files);
    assert.equal(overlay.includes("id: tool-web"), !files);
    assert.equal(overlay.includes("id: tool-bash"), !shell);
    assert.doesNotMatch(overlay, /tool-skill/);
    assert.ok(fs.readFileSync(path.join(dir, "args"), "utf8").includes("--permission-mode\n" + mode + "\n--approval-policy\nnever"));
  }
});

test("原生组员只读取一个文件时保留读取工具，下一项综合任务恢复完整能力", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-file-scope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, "claude"),
    codex = path.join(dir, "codex"),
    file = path.join(dir, "member.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      exe,
      model: "opus",
      read: ["--model", "opus", "--permission-mode", "dontAsk", "--allowedTools", "Read", "Glob", "Grep", "--disallowedTools", "Write", "Bash"],
    }),
  );
  fs.writeFileSync(
    exe,
    `#!/bin/sh
if [ "$1" = --help ]; then echo '--system-prompt-snapshot --tools'; exit; fi
cat >/dev/null
echo "$*" >> "${dir}/claude-args"
echo '{"type":"system","subtype":"init","session_id":"session-123456"}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read"}]}}'
echo '{"type":"result","subtype":"success","result":"checked","usage":{"input_tokens":30,"output_tokens":3}}'
`,
    { mode: 0o700 },
  );
  fs.writeFileSync(
    codex,
    `#!/bin/sh
if [ "$1" = login ]; then exit; fi
cat >/dev/null
echo "$*" >> "${dir}/codex-args"
echo '{"type":"thread.started","thread_id":"mock-codex-thread"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"checked"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":30,"output_tokens":3}}'
`,
    { mode: 0o700 },
  );
  const { call, cwd } = await setup(t, { CODEX_PATH: codex, CODEX_HOME: dir, MAO_LOGIN_WAIT_SEC: "0", MAO_CLAUDE_MEMBER: file });
  fs.writeFileSync(path.join(cwd, "evidence.txt"), "checked");
  for (const agentId of ["claude", "codex"]) {
    for (const task of [
      "请读取 evidence.txt 的内容，只回复其中的代号。",
      "检查仓库，结合外部资料解释。",
      "读取 evidence.txt，运行测试。",
      "读取 ../outside.txt",
      "读取 evidence.txt，然后审查项目。",
    ]) {
      const r = await call("delegate_to_agent", { task, cwd, agentId, mode: "read-only", fresh: !task.startsWith("检查") });
      assert.match(r.text, /status: completed/);
    }
    const [first, ...rest] = fs
      .readFileSync(path.join(dir, agentId + "-args"), "utf8")
      .trim()
      .split("\n");
    if (agentId === "claude") {
      assert.match(first, /--tools Read(?: |$)/);
      assert.doesNotMatch(first, /--tools Read,/);
      assert.match(first, /--disallowedTools Write Bash/);
      assert.match(rest[0], /--resume session-123456/);
    } else {
      assert.match(first, /features.plugins=false/);
      assert.doesNotMatch(first, /features.shell_tool=false/);
      assert.match(rest[0], /resume.*mock-codex-thread/);
    }
    for (const args of rest) assert.doesNotMatch(args, /--tools |features.plugins=false/);
  }
});

test("Gemini 文件委派保留只读模式，续聊只扣增量和本轮缓存", { skip: process.platform === "win32" }, async (t) => {
  const { call, cwd, registry, logs } = await setup(t, { MAO_COMPUTER_USE: "1" });
  const exe = path.join(path.dirname(registry), "agy");
  fs.writeFileSync(
    exe,
    `#!/bin/sh
case "$*" in *--help*) echo --disable-slash-commands; exit;; esac
cat >> "${exe}.input"
echo "$*" >> "${exe}.args"
case "$*" in
  *--conversation*) input=150; cache=260; out=10; total=160;;
  *) input=100; cache=200; out=5; total=105;;
esac
echo '{"event":"result","result":{"conversation_id":"test-session","status":"SUCCESS","response":"V12","usage":{"input_tokens":'$input',"cache_read_tokens":'$cache',"output_tokens":'$out',"total_tokens":'$total'}}}'
`,
    { mode: 0o700 },
  );
  fs.writeFileSync(
    registry,
    JSON.stringify([
      {
        id: "agy-test",
        name: "Gemini",
        type: "cli",
        enabled: true,
        canEdit: true,
        canRun: true,
        cli: { exe, args: "--mode auto", input: "stdin", output: "jsonl", answerField: "result.response" },
      },
    ]),
  );
  fs.writeFileSync(path.join(cwd, "note.txt"), "V12");
  for (const task of ["读取 note.txt，只返回代号", "刚才读到的代号是什么？"]) {
    const r = await call("delegate_to_agent", { agentId: "agy-test", cwd, task, mode: "read-only" });
    assert.match(r.text, /status: completed/);
  }
  const events = fs
    .readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  const receipts = events.filter((e) => e.k === "delegate_result");
  assert.deepEqual(
    receipts.map((e) => [e.tokens, e.cachedTokens]),
    [
      [305, 200],
      [115, 60],
    ],
  );
  assert.match(fs.readFileSync(exe + ".args", "utf8"), /--conversation test-session.*--mode plan/);
  assert.doesNotMatch(fs.readFileSync(exe + ".input", "utf8"), /computer_use/);
});

test("单人组不公布派工接口，多人组只公布本组专用入口并保留真实专长", async (t) => {
  const create = (members) =>
    setup(t, {
      MAO_GROUP: JSON.stringify({ lead: "claude", members }),
      MAO_LEAD: "claude",
      MAO_BOARD_PATH: sharedBoard(t),
      MAO_CONVERSATION_ID: "lead",
    });
  const solo = await create([]);
  const soloNames = (await solo.client.listTools()).tools.map((x) => x.name);
  for (const name of ["project_status", "claim_files", "get_context"]) assert.ok(soloNames.includes(name), name);
  for (const name of [
    "submit_task",
    "submit_tasks",
    "delegate_to_codex",
    "delegate_to_deepseek",
    "delegate_to_agent",
    "wait_all",
    "wait_any",
    "cancel_task",
  ])
    assert.ok(!soloNames.includes(name), name);
  const team = await create([
    { id: "alice", role: "组员" },
    { id: "codex", role: "副组长" },
  ]);
  const defs = JSON.parse(fs.readFileSync(team.registry, "utf8"));
  defs[0].role = "专长-123";
  fs.writeFileSync(team.registry, JSON.stringify(defs));
  const names = (await team.client.listTools()).tools.map((x) => x.name);
  assert.ok(names.includes("delegate_to_codex") && !names.includes("delegate_to_deepseek"));
  for (const name of ["submit_tasks", "delegate_to_agent", "wait_all", "review_changes", "record_verification"])
    assert.ok(names.includes(name), name);
  assert.match((await team.call("list_agents")).text, /专长-123/);
});

test("委派工具说明保持紧凑并说明审批和工作目录", async (t) => {
  const { client } = await setup(t);
  const { tools } = await client.listTools();
  const selected = tools.filter((t) => /^(submit_task|delegate_to_)/.test(t.name));
  assert.equal(selected.length, 5);
  const bytes = Buffer.byteLength(JSON.stringify(selected));
  assert.ok(bytes < 8100, "MCP bytes " + bytes);
  for (const tool of selected) {
    assert.match(JSON.stringify(tool), /absolute/i);
    if (tool.name.startsWith("submit_task")) assert.match(tool.description, /review_changes/);
  }
});

test("large isolated proposals remain readable and selectively reviewable over MCP", async (t) => {
  const { call, submit, cwd, logs, registry } = await setup(t);
  fs.writeFileSync(path.join(cwd, "Widget.swift"), "let version = 1");
  fs.writeFileSync(
    path.join(path.dirname(registry), "member.mjs"),
    `
    import fs from "node:fs";
    for await (const chunk of process.stdin) {}
    fs.writeFileSync("Widget.swift", "let version = 2");
    fs.mkdirSync("assets");
    const bytes = Buffer.alloc(23 * 1024 ** 2, 0);
    for (const size of [21, 22, 23]) {
      bytes[0] = size;
      fs.writeFileSync("assets/" + size + ".bin", bytes.subarray(0, size * 1024 ** 2));
    }
    fs.mkdirSync(".check");
    fs.writeFileSync(".check/cache.o", bytes.subarray(0, 1024 ** 2));
    console.log("Updated the widget and assets.");`,
  );
  const task = await submit("alice", "Update the widget and assets");
  const result = await call("wait_all", { ids: [task] });
  assert.equal(result.error, false, result.text);
  assert.match(result.text, /status: completed/);
  assert.match(result.text, /64 MiB/);
  assert.match(result.text, /磁盘/);
  assert.match(result.text, /assets\/23\.bin/);
  assert.doesNotMatch(result.text, /预检未通过/);
  const id = result.text.match(/审查编号 (r[\w-]+)/)?.[1];
  assert.ok(id, result.text);
  const events = fs.readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const preflight = events.find((e) => e.k === "verification" && e.source === "preflight" && e.id === task);
  assert.equal(preflight?.passed, true);
  const card = events.find((e) => e.k === "delegate_result" && e.id === task);
  assert.match(card.answer, /磁盘.*assets\/23\.bin/);
  assert.match(card.answer, /assets\/（66/);
  const summary = async () => JSON.parse((await call("list_tasks")).text).find((e) => e.id === task).review;
  assert.equal((await summary()).pending, 4);
  assert.equal((await call("read_change", { id, file: ".check/cache.o" })).error, true);
  assert.equal((await call("read_change", { id, file: "Widget.swift" })).text, "let version = 2");
  assert.equal(fs.readFileSync(path.join(cwd, "Widget.swift"), "utf8"), "let version = 1");
  assert.equal(fs.existsSync(path.join(cwd, "assets")), false);

  const approved = await call("review_changes", { id, decision: "approve", files: ["Widget.swift", "assets/23.bin"] });
  assert.equal(approved.error, false, approved.text);
  assert.equal(fs.readFileSync(path.join(cwd, "Widget.swift"), "utf8"), "let version = 2");
  const asset = fs.readFileSync(path.join(cwd, "assets", "23.bin"));
  assert.equal(asset.length, 23 * 1024 ** 2);
  assert.equal(asset[0], 23);
  assert.equal((await summary()).pending, 2);
  const remaining = await call("read_change", { id, file: "assets/22.bin" });
  assert.equal(remaining.error, false, remaining.text);
  assert.match(remaining.text, /二进制文件/);
  assert.ok(remaining.text.includes(String(22 * 1024 ** 2)));
  const rejected = await call("review_changes", { id, decision: "reject" });
  assert.equal(rejected.error, false, rejected.text);
  assert.deepEqual(await summary(), { status: "partial", total: 4, written: 2, pending: 0, rejected: 2 });
  assert.deepEqual(fs.readdirSync(path.join(cwd, "assets")), ["23.bin"]);
  assert.equal(fs.existsSync(path.join(cwd, ".check")), false);
  assert.equal((await call("read_change", { id, file: "assets/22.bin" })).error, true);
});

test("an oversized output without other changes reports where to recover the file and retains the worker's result", async t => {
  const { call, submit, cwd, logs, registry } = await setup(t);
  const dir = path.dirname(registry);
  fs.writeFileSync(path.join(dir, "member.mjs"), `
    import fs from "node:fs";
    for await (const chunk of process.stdin) {}
    fs.writeFileSync("large.raw", "payload");
    fs.truncateSync("large.raw", 33 * 1024 ** 2);
    console.log("Generated large.raw.");`);
  const id = await submit("alice", "Generate one large asset");
  const result = await call("wait_all", { ids: [id] });
  assert.equal(result.error, true);
  assert.equal(fs.existsSync(path.join(cwd, "large.raw")), false);
  const recovery = fs.readdirSync(dir).find(name => name.startsWith("studio-recovery-"));
  assert.ok(recovery && result.text.includes(recovery), result.text);
  assert.equal(fs.statSync(path.join(dir, recovery, "large.raw")).size, 33 * 1024 ** 2);
  const events = fs.readFileSync(path.join(logs, "tasks-turn1.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const card = events.find(e => e.k === "delegate_result" && e.id === id);
  assert.match(card.answer, /Generated large\.raw/);
  assert.match(card.error, /32 MiB/);
  assert.ok(card.error.includes(recovery));
  assert.equal(card.reviewId, undefined);
});

test("an automatic repair gets a new isolated review and cannot write after rejection or unlock downstream work", async t => {
  const { call, submit, cwd, registry } = await setup(t, { MAO_MAX_AUTO_REWORK: "1" });
  fs.writeFileSync(path.join(path.dirname(registry), "member.mjs"), `
    import fs from "node:fs";
    let prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
    const fix = prompt.includes("自动返工 1/1");
    fs.writeFileSync("cart.ts", fix ? "second" : "first");
    console.log("proposal");`);
  const original = await submit("alice", "edit cart.ts", { writePaths: ["cart.ts"], maxAutoRework: 5 });
  const child = await submit("bob", "inspect", { mode: "read-only", dependsOn: [original], requireVerified: true });
  const tasks = async () => JSON.parse((await call("list_tasks")).text);
  await call("wait_all", { ids: [original] });
  const first = (await tasks()).find(t => t.id === original);
  const file = path.join(cwd, "cart.ts");
  assert.equal(fs.existsSync(file), false);
  assert.equal((await call("review_changes", { id: first.reviewId, decision: "approve" })).error, false);
  const token = (await call("begin_verification", { ids: [original] })).text;
  await call("record_verification", { ids: [original], command: "test", passed: false, summary: "FAIL cart", token });
  const fix = (await tasks()).find(t => t.rework);
  assert.equal(fix.rework.max, 1);
  await call("wait_all", { ids: [fix.id] });
  const review = (await tasks()).find(t => t.id === fix.id).reviewId;
  assert.ok(review && review !== first.reviewId);
  assert.equal((await call("read_change", { id: review, file: "cart.ts" })).text, "second");
  assert.equal(fs.readFileSync(file, "utf8"), "first");
  assert.equal((await call("begin_verification", { ids: [fix.id] })).error, true);
  assert.equal((await call("review_changes", { id: review, decision: "reject" })).error, false);
  assert.equal(fs.readFileSync(file, "utf8"), "first");
  const held = await tasks();
  assert.equal(held.find(t => t.id === fix.id).rework.state, "held");
  assert.equal(held.find(t => t.id === child).state, "queued");
  assert.match((await call("record_verification", { ids: [fix.id], command: "test", passed: true, summary: "no proof" })).text, /重新验证/);
  assert.equal((await tasks()).find(t => t.id === child).state, "queued");
});
