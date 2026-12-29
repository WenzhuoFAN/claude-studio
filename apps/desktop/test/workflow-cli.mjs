// Executed only by workflow.mjs under a temporary CLI name.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";

const program = path.basename(process.argv[1]);
const verb = process.argv[2];
if (program === "dsh" && process.argv.includes("--dump-config")) console.log("- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: test");
else if (program === "coordinator" || (program === "dsh" && process.argv.includes("--json"))) {
  const text = fs.readFileSync(0, "utf8");
  assert.match(text, /工作室组长协议/);
  assert.doesNotMatch(text, /You are a worker engineer/);
  assert.ok(!process.env.MAO_APP_TOKEN && !process.env.MAO_PROJECT_DIR);
  assert.match(process.cwd(), /studio-lead-/);
  const id = text.match(/审查编号 (r[\w-]+)/)?.[1];
  const result = text.includes("已批准写入") || text.includes("已批准 1 个文件")
    ? "已验收组员提交"
    : JSON.stringify(id
      ? {studioTool:"review_changes", arguments:{id,decision:"approve"}}
      : {studioTool:"submit_task", arguments:{agentId:"codex",mode:"workspace-write",task:"构建本地样例"}});
  console.log(program === "dsh" ? JSON.stringify({type:"final",text:result,reason:{kind:"completed"}}) : result);
}
else if (program === "claude" && verb === "auth") console.log('{"loggedIn":true}');
else if (program === "claude" && verb === "--help") console.log("  --system-prompt-snapshot <on|off>");
else if ((program === "codex" && verb === "debug" && process.argv[3] === "models") || (program === "agy" && verb === "models")) {
  const marker = path.join(process.env.HOME, program + "-catalog");
  const version = fs.existsSync(marker) ? "new" : "old";
  fs.writeFileSync(marker, "read");
  console.log(program === "agy" ? "gemini-" + version + "-high" : JSON.stringify([{slug:"codex-" + version,visibility:"list"}]));
}
else if (program === "codex" && (verb === "login" || verb === "app-server")) process.exitCode = 0;
else if (program === "codex" && verb === "exec") {
  const args = process.argv;
  assert.ok(args.includes("model-test") && args.includes('model_reasoning_effort="medium"'));
  const message = fs.readFileSync(0, "utf8");
  if (args.includes("workspace-write")) {
    assert.ok(message.includes("构建本地样例"));
    fs.writeFileSync("fixture.json", JSON.stringify({ result: "回归测试" }));
  } else {
    if (message.includes("重新检查样例中的空值")) {
      assert.ok(args.includes("resume") && args.includes("fake-thread"));
      assert.ok(args.includes('sandbox_mode="read-only"'));
    } else assert.ok(args.includes("read-only"));
    assert.equal(JSON.parse(fs.readFileSync("fixture.json", "utf8")).result, "回归测试");
  }
  console.log(JSON.stringify({ type: "thread.started", thread_id: args.includes("workspace-write") ? "write-thread" : "fake-thread" }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "组员执行成功" } }));
  // Like codex exec resume, include the first read in the retry's thread counters.
  const n = args.includes("resume") ? 2 : 1;
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: n * 60, cached_input_tokens: n * 40, output_tokens: n * 20 } }));
} else if (program === "claude" && verb === "-p" && process.argv.includes("--no-session-persistence") && process.argv.includes("--input-format")) {
  const requests = fs.readFileSync(0, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(requests.map(r => [r.type, r.request.subtype]), [["control_request", "initialize"], ["control_request", "get_settings"]]);
  const models = [{ value: "sonnet", resolvedModel: "claude-sonnet-5-6" }];
  for (const { request_id, request } of requests) {
    // Disabling the CLI's model configuration can hide the account's actual default.
    const model = process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || process.env.DISABLE_TELEMETRY ? "claude-opus-5-6" : "claude-opus-5-5";
    const response = request.subtype === "initialize" ? { models } : { applied: { model } };
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, response } }));
  }
} else if (program === "claude" && verb === "-p" && process.argv.includes("--tools")) {
  const request = JSON.parse(await new Promise(r => createInterface({ input: process.stdin }).once("line", r)));
  const system = process.argv[process.argv.indexOf("--append-system-prompt") + 1];
  assert.equal(request.message.content.at(-1).text, "什么是星图？");
  assert.equal(process.argv[process.argv.indexOf("--tools") + 1], "");
  assert.ok(!process.argv.includes("--mcp-config"));
  assert.ok(system.includes("回答前需委派验证") && system.includes("[[STUDIO_TOOLS]]"));
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "chat-session" }));
  console.log(JSON.stringify({ ...request, isReplay: true }));
  console.log(JSON.stringify({ type: "result", subtype: "success", result: "[[STUDIO_TOOLS]]", usage: { input_tokens: 15, output_tokens: 5 } }));
} else if (program === "claude" && verb === "-p") await runClaude();
else process.exitCode = 1;

async function runClaude() {
  const require = createRequire(new URL("../../../packages/bridge/package.json", import.meta.url));
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "offline-check", version: "1" });
  const line = (ev) => console.log(JSON.stringify(ev));
  const cwd = process.cwd();
  try {
    const messages = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    const receive = async () => {
      const request = JSON.parse((await messages.next()).value);
      line({ ...request, isReplay: true });
      return request.message.content.at(-1).text;
    };
    const prompt = await receive();
    const args = process.argv;
    if (prompt.endsWith("什么是星图？")) {
      assert.equal(args[args.indexOf("--resume") + 1], "chat-session");
      line({ type: "system", subtype: "init", session_id: "chat-session" });
    }
    const mcp = JSON.parse(fs.readFileSync(args[args.indexOf("--mcp-config") + 1], "utf8")).mcpServers["mao-bridge"];
    if (prompt.endsWith("乙组推进到第二步") || args.includes("finished-session")) {
      const live = !args.includes("finished-session");
      const name = live ? "乙组" : "甲组";
      if (live) line({ type: "assistant", message: { content: [{ type: "text", text: name + "完成第二步" }] } });
      const timer = setTimeout(() => process.stdin.destroy(), 12000);
      const instruction = live ? await receive() : prompt;
      clearTimeout(timer);
      assert.ok(instruction.includes("[同项目指令]") && instruction.includes(name + "请推进到第三步"), instruction);
      return line({ type: "result", subtype: "success", result: name + "完成第三步" });
    }
    await client.connect(new StdioClientTransport(mcp));
    const call = async (name, params) => {
      const r = await client.callTool({ name, arguments: params }, undefined, { timeout: 8000 });
      const t = r.content.map((x) => x.text).join("\n");
      assert.ok(!r.isError, t);
      return t;
    };
    if (prompt.endsWith("统筹离线验收")) {
      const coordinate = args => call("coordinate_project",args);
      const plan=JSON.parse(await coordinate({kind:"status"}));
      assert.deepEqual(plan.modules.map(m=>m.id),["included"]);
      assert.equal(mcp.env.MAO_COORDINATOR,"1");
      assert.ok(!mcp.env.MAO_BOARD_PATH);
      assert.match(await call("read_project_conversation",{id:"included"}),/included-status/);
      assert.ok((await client.callTool({name:"read_project_conversation",arguments:{id:"private"}})).isError);
      await coordinate({kind:"decide",id:"included",choice:"include",reason:"目标一致"});
      await coordinate({kind:"assess",id:"included",verdict:"passed",evidence:"已检查实际回复"});
      return line({type:"result",subtype:"success",result:"项目统筹验收完成"});
    }
    if (prompt.endsWith("监督另外两个窗口的任务，并推进到第三步后汇总")) {
      await supervise(client, call);
      return line({ type: "result", subtype: "success", result: "甲乙两组均已完成第三步" });
    }
    assert.ok(args.includes("sonnet") && args.includes("high"));
    assert.ok(args.find((a) => a.includes("[按需拆分]")));
    assert.ok(args.some(a => a.includes("retryOf") && a.includes("上一次委派") && a.includes("dependsOn")));
    const tools = (await client.listTools()).tools;
    const submitSchema = tools.find(t => t.name === "submit_task").inputSchema;
    assert.match(submitSchema.properties.retryOf.description, /same task/i);
    if (process.platform === "darwin") {
      assert.ok(tools.some((tool) => tool.name === "check_mac_permissions"), "missing native permission check");
      assert.ok(args.includes("mcp__mao-bridge__check_mac_permissions"), "preflight is inaccessible in whitelist mode");
      const url = mcp.env.MAO_APP_URL + "/mac-permissions";
      assert.equal((await fetch(url)).status, 401);
      const preflight = await client.callTool({ name: "check_mac_permissions", arguments: { operation: "both" } });
      const summary = preflight.content[0].text;
      assert.match(summary, /屏幕录制.*辅助功能.*模拟输入/);
      assert.equal(!!preflight.isError, (summary.match(/已授权/g) || []).length !== 3);
    }
    const submit = async (task, mode, dependsOn = [], retryOf) =>
      (await call("submit_task", { agentId: "codex", task, cwd, mode, dependsOn, retryOf, allowNetwork: false })).match(/delegation: (d[\w-]+)/)[1];
    await call("post_note", { to: "all", text: "开始本轮检查", kind: "decision" });
    const first = await submit("构建本地样例", "workspace-write");
    const second = await submit("检查样例", "read-only", [first]);
    const review = (await call("wait_all", { ids: [second] })).match(/审查编号 (r[\w-]+)/)[1];
    assert.ok(!fs.existsSync("fixture.json"));
    await call("review_changes", { id: review, decision: "approve" });
    assert.equal(JSON.parse(fs.readFileSync("fixture.json", "utf8")).result, "回归测试");
    const done = await call("wait_all", { ids: [second] });
    assert.ok(done.includes("组员执行成功"));
    await call("record_verification", { ids: [first, second], command: "JSON.parse", passed: true, summary: "字段正确" });
    const redo = await submit("重新检查样例中的空值", "read-only", [first], second);
    assert.ok((await call("wait_all", { ids: [redo] })).includes("组员执行成功"));
    // A new project's first decision must be visible in its conversation as well.
    const history = path.join(mcp.env.MAO_LOG_DIR, "events.jsonl");
    const deadline = Date.now() + 3000;
    while (!fs.readFileSync(history, "utf8").includes("开始本轮检查") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    line({ type: "assistant", message: { content: [{ type: "text", text: "隔离提案与依赖任务均已验证" }] } });
    line({ type: "result", subtype: "success", is_error: false, result: "验收完成", usage: { input_tokens: 80, output_tokens: 10 } });
  } catch (error) {
    console.error(error.message);
    line({ type: "result", subtype: "error_during_execution", is_error: true, result: error.message });
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}

async function supervise(client, call) {
  const list = "list_project_conversations", read = "read_project_conversation", send = "send_project_instruction";
  for (const tool of [list, read, send]) assert.ok(process.argv.includes("mcp__mao-bridge__" + tool));
  const { conversations } = JSON.parse(await call(list, {}));
  assert.deepEqual(conversations.map(c => c.title).sort(), ["乙组推进到第二步", "甲组"]);
  for (const name of [read, send]) {
    const result = await client.callTool({ name, arguments: { id: "outside", ...(name === send ? { text: "禁止跨项目" } : {}) } });
    assert.ok(result.isError, name);
  }
  // A live read can wake on the input acknowledgement before the answer.
  const readUntil = async (id, text, afterSeq) => {
    for (let i = 0; i < 5; i++) {
      const page = JSON.parse(await call(read, afterSeq === undefined ? { id } : { id, afterSeq, waitSec: 3 }));
      if (page.messages.some(m => m.text === text)) return page.lastSeq;
      if (page.lastSeq === afterSeq) break;
      afterSeq = page.lastSeq;
    }
    assert.fail("未读到进度：" + text);
  };
  for (const [name, status, delivery] of [["甲组", "done", "started"], ["乙组", "running", "live"]]) {
    const peer = conversations.find(c => c.title.startsWith(name));
    assert.equal(peer.status, status);
    const id = peer.id;
    const before = await readUntil(id, name + "完成第二步");
    const receipt = JSON.parse(await call(send, { id, text: name + "请推进到第三步" }));
    assert.equal(receipt.delivery, delivery);
    assert.ok(receipt.seq > before);
    await readUntil(id, name + "完成第三步", receipt.seq);
  }
}
