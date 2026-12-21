import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Exercise the real desktop API relay without loading Electron, credentials or user settings.
async function desktopRelay() {
  const url = new URL("../../../apps/desktop/src/main/appserver.ts", import.meta.url);
  const stubs = new Map([
    ["./apikeys", "export const storedKeyEnv = () => ({})"],
    ["./settings", "export const loadSettings = () => ({})"],
    ["../shared/hardrules", 'export const hardRulesPrompt = () => ""'],
  ]);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url.href && stubs.has(specifier)) {
        return { url: "data:text/javascript," + encodeURIComponent(stubs.get(specifier)), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    return await import(url.href);
  } finally {
    hook.deregister();
  }
}

test("API member model and effort reach the provider through the bridge and desktop relay", async (t) => {
  const { startAppServer } = await desktopRelay();
  const requests = [];
  const provider = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());

  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "studio-api-models-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const overrides = { both: { model: "chosen", effort: "high" }, effort: { effort: "low" }, model: { model: "chosen" } };
  const definitions = ["both", "effort", "model", "defaults", "unset"].map((id) => ({
    id,
    name: id,
    enabled: true,
    type: "openai",
    openai: { model: "configured", baseUrl: "http://127.0.0.1:" + provider.address().port },
    defaultEffort: id === "unset" ? undefined : "medium",
  }));
  const registry = path.join(cwd, "agents.json");
  fs.writeFileSync(registry, JSON.stringify(definitions));
  const serverFactory = t.mock.method(http, "createServer");
  const app = await startAppServer({ get: (id) => definitions.find((a) => a.id === id), secret: () => null });
  const relay = serverFactory.mock.calls[0].result;
  t.after(() => relay.close());
  const client = new Client({ name: "api-test", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
      env: {
        MAO_APP_URL: app.url,
        MAO_APP_TOKEN: app.token,
        MAO_AGENTS_PATH: registry,
        MAO_AGENT_MODELS: JSON.stringify(overrides),
        MAO_PROJECT_DIR: cwd,
        MAO_LOG_DIR: path.join(cwd, "logs"),
      },
    }),
  );
  t.after(() => client.close());

  for (const [agentId, model, effort, explicit] of [
    ["defaults", "configured", "medium"],
    ["unset", "configured", undefined],
    ["both", "chosen", "high"],
    ["model", "chosen", "medium"],
    ["effort", "configured", "low"],
    ["both", "task-model", "high", "task-model"],
  ]) {
    await t.test(explicit ? "explicit task model" : agentId, async () => {
      const result = await client.callTool({
        name: "delegate_to_agent",
        arguments: { agentId, cwd, mode: "read-only", task: "hello", model: explicit },
      });
      assert.ok(!result.isError, result.content[0].text);
      const request = requests.shift();
      assert.deepEqual([request.model, request.reasoning_effort], [model, effort]);
      assert.equal("reasoning_effort" in request, !!effort);
      assert.match(result.content[0].text, new RegExp("model: " + model));
    });
  }

  await t.test("a caller without overrides still uses the original stored defaults", async () => {
    const response = await fetch(app.url + "/agent/run", {
      method: "POST",
      headers: { authorization: "Bearer " + app.token, "content-type": "application/json" },
      body: JSON.stringify({ agentId: "both", task: "hello" }),
    });
    assert.ok((await response.json()).ok);
    const request = requests.shift();
    assert.deepEqual([request.model, request.reasoning_effort], ["configured", "medium"]);
  });
});

test("the API relay preserves a Chinese task split in the middle of a UTF-8 character", async (t) => {
  const { startAppServer } = await desktopRelay();
  let received;
  const provider = http.createServer(async (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    for await (const part of req) body += part;
    received = JSON.parse(body).messages.at(-1).content;
    res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());
  const def = { id: "api", enabled: true, type: "openai", openai: { model: "x", baseUrl: "http://127.0.0.1:" + provider.address().port } };
  const factory = t.mock.method(http, "createServer");
  const relay = await startAppServer({ get: () => def, secret: () => null });
  t.after(() => factory.mock.calls[0].result.close());
  const task = "长文开头，保留结尾";
  const body = Buffer.from(JSON.stringify({ agentId: "api", task }));
  const cut = body.indexOf("长") + 1;
  const done = new Promise((resolve, reject) => {
    const req = http.request(relay.url + "/agent/run", { method: "POST", headers: { authorization: "Bearer " + relay.token } }, (res) => {
      res.on("end", resolve);
      res.resume();
    });
    req.on("error", reject);
    req.write(body.subarray(0, cut));
    setTimeout(() => req.end(body.subarray(cut)), 35);
  });
  await done;
  assert.equal(received, task);
});

test("streaming API requires a successful completion and consumes the final data line", async (t) => {
  const { callOpenAi } = await desktopRelay();
  const event = (data) => "data: " + JSON.stringify(data);
  const head = event({ choices: [{ delta: { content: "片段" } }] }) + "\r\n\r\n";
  const provider = http.createServer(async (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(head);
    if (req.url.includes("/error/")) return res.end(event({ error: { message: "余额不足" } }) + "\n\n");
    if (req.url.includes("/length/")) return res.end(event({ choices: [{ finish_reason: "length" }] }) + "\n\ndata: [DONE]\n\n");
    if (req.url.includes("/eof/")) return res.end();
    if (req.url.includes("/persistent/")) return res.write("data: [DONE]\n\n");
    res.end(event({ choices: [{ delta: { content: "结束" }, finish_reason: "stop" }], usage: { total_tokens: 42 } }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => {
    provider.close();
    provider.closeAllConnections();
  });
  const run = (name) =>
    callOpenAi({ name, openai: { model: "local", baseUrl: "http://127.0.0.1:" + provider.address().port + "/" + name } }, null, "check", 1);
  for (const name of ["error", "length", "eof"]) {
    await t.test(name, async () => {
      const r = await run(name);
      assert.equal(r.ok, false);
      assert.match(r.error, name === "error" ? /余额不足/ : /截断|结束|完整|上限/);
    });
  }
  await t.test("no trailing newline", async () => {
    const r = await run("last");
    assert.equal(r.text, "片段结束");
    assert.equal(r.ok, true);
    assert.equal(r.usage.totalTokens, 42);
  });
  await t.test("done before the provider closes the connection", async () => {
    const r = await run("persistent");
    assert.equal(r.ok, true);
    assert.equal(r.text, "片段");
  });
});

test("an API lead delegates through the real group, reviews staged edits and uses its selected model", async (t) => {
  const { execFile } = await import("node:child_process");
  const { startAppServer } = await desktopRelay();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-api-lead-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const edited = path.join(project, "output.txt");
  const prompts = [];
  const provider = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const p = JSON.parse(raw);
    prompts.push({ ...p, written: fs.existsSync(edited) });
    const prompt = p.messages.at(-1).content;
    const review = prompt.match(/审查编号 (r[\w-]+)/)?.[1];
    const submit = (agentId) => ({ studioTool: "submit_task", arguments: { agentId, task: "do it", mode: "workspace-write" } });
    const step = [submit("outsider"), submit("worker"), { studioTool: "review_changes", arguments: { id: review, decision: "approve" } }][
      prompts.length - 1
    ];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: step ? JSON.stringify(step) : "已审查并写入" } }], usage: { total_tokens: 3 } }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());
  const worker = path.join(dir, "worker.cjs");
  fs.writeFileSync(worker, 'process.stdin.resume();require("fs").writeFileSync("output.txt","proposal");console.log("done")');
  const defs = [
    {
      id: "my-api",
      name: "定制",
      enabled: true,
      type: "openai",
      openai: { model: "configured", baseUrl: "http://127.0.0.1:" + provider.address().port },
    },
    ...["worker", "outsider"].map((id) => ({
      id,
      name: id,
      enabled: true,
      type: "cli",
      canEdit: true,
      canRun: true,
      cli: { exe: process.execPath, args: JSON.stringify(worker), input: "stdin", output: "text" },
    })),
  ];
  const registry = path.join(dir, "agents.json");
  fs.writeFileSync(registry, JSON.stringify(defs));
  const factory = t.mock.method(http, "createServer");
  const relay = await startAppServer({ get: (id) => defs.find((a) => a.id === id), secret: () => null });
  t.after(() => factory.mock.calls[0].result.close());
  const result = await new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [fileURLToPath(new URL("../dist/index.js", import.meta.url)), "--lead"],
      {
        cwd: project,
        timeout: 8000,
        env: {
          ...process.env,
          MAO_APP_URL: relay.url,
          MAO_APP_TOKEN: relay.token,
          MAO_AGENTS_PATH: registry,
          MAO_AGENT_MODELS: JSON.stringify({ "my-api": { model: "chosen", effort: "high" } }),
          MAO_PROJECT_DIR: project,
          MAO_LOG_DIR: path.join(dir, "logs"),
          MAO_LEAD: "my-api",
          MAO_TURN_ID: "turn",
          MAO_GROUP: JSON.stringify({ lead: "my-api", members: [{ id: "worker" }] }),
        },
      },
      (error, out) => (error ? reject(error) : resolve(out)),
    );
    child.stdin.end("请帮忙修改文件");
  });
  assert.equal(prompts.length, 4, result);
  assert.match(prompts[0].messages[0].content, /组长/);
  assert.doesNotMatch(prompts[0].messages[0].content, /接受委派/);
  assert.equal(prompts[0].model, "chosen");
  assert.equal(prompts[0].reasoning_effort, "high");
  assert.match(prompts[1].messages.at(-1).content, /不在这个对话的工作组/);
  assert.match(prompts[2].messages.at(-1).content, /proposal/);
  assert.deepEqual(
    prompts.map((p) => p.written),
    [false, false, false, true],
  );
  assert.equal(fs.readFileSync(edited, "utf8"), "proposal");
  const final = JSON.parse(result.trim().split("\n").at(-1));
  assert.deepEqual(final, { type: "answer", text: "已审查并写入", tokens: 12 });
});

const tool = (studioTool, args = {}) => JSON.stringify({ studioTool, arguments: args });

async function apiProject(t, steps, options = {}) {
  const { startAppServer } = await desktopRelay();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-api-tools-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "math.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(project, ".env"), "forbidden-value");
  const prompts = [];
  const provider = http.createServer(async (req, res) => {
    if (req.url === "/sandbox-probe") return res.end("network reached");
    req.setEncoding("utf8");
    let raw = "";
    for await (const part of req) raw += part;
    const p = JSON.parse(raw);
    prompts.push(p.messages.at(-1).content);
    if (options.rejectImages && Array.isArray(p.messages.at(-1).content)) {
      res.writeHead(400, {"content-type":"application/json"});
      return res.end(JSON.stringify({error:{message:"image input is unsupported by this model"}}));
    }
    const content = steps.shift() ?? "done";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 3 } }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());
  const def = {
    id: "glm",
    name: "GLM",
    type: "openai",
    enabled: true,
    canEdit: false,
    canRun: false,
    openai: { model: "glm", baseUrl: "http://127.0.0.1:" + provider.address().port, projectAccess: options.access },
  };
  const reg = path.join(dir, "agents.json");
  fs.writeFileSync(reg, JSON.stringify([def]));
  const factory = t.mock.method(http, "createServer");
  const relay = await startAppServer({ get: () => def, secret: () => null }, undefined, options.review, options.computer);
  t.after(() => factory.mock.calls[0].result.close());
  const env = {
    MAO_APP_URL: relay.url,
    MAO_APP_TOKEN: relay.token,
    MAO_AGENTS_PATH: reg,
    MAO_PROJECT_DIR: project,
    MAO_LOG_DIR: path.join(dir, "logs"),
    MAO_PERMISSION: options.permission || "auto",
    ...(options.computer ? { MAO_COMPUTER_USE: "1", MAO_COMPUTER_RUN_ID: "fixture-run", MAO_TURN_ID: "fixture-turn" } : {}),
  };
  const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const runLead = async () => {
    const { execFile } = await import("node:child_process");
    return new Promise((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [entry, "--lead"],
        { cwd: project, timeout: 10000, env: { ...process.env, ...env, MAO_GROUP: JSON.stringify({ lead: "glm", members: [] }), MAO_LEAD: "glm" } },
        (err, out) => (err ? reject(new Error(out + err.message)) : resolve(JSON.parse(out.trim().split("\n").at(-1)))),
      );
      child.stdin.end("修复 math.js");
    });
  };
  const client = new Client({ name: "api-tools", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env }));
  t.after(() => client.close());
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;
  const member = async (mode = "workspace-write") => call("delegate_to_agent", { agentId: "glm", cwd: project, task: "检查并修复项目", mode });
  return {
    project,
    dir,
    prompts,
    call,
    member,
    runLead,
    port: provider.address().port,
    read: () => fs.readFileSync(path.join(project, "math.js"), "utf8"),
  };
}

const runTest = tool("run_command", { program: "node", args: ["--test"], cwd: "./" });
const fix = tool("edit_file", { path: "math.js", oldText: "= 1", newText: "= 2" });
const malformedWindows = String.raw`{"studioTool":"write_file","arguments":{"path":"_staging_no7\No9_ベータ検証ケース.md","content":"test"}}`;

for (const role of ["member","lead"])
  test(`Computer Use is offered to an API ${role} and passes screenshots through the model relay`,async t=>{
    const operations=[];
    const a=await apiProject(t,[tool("computer_use",{action:"observe"}),tool("computer_use",{action:"click",snapshotId:"fixture",x:12,y:34}),"操作完成"],{
      computer:async(caller,operation)=>{
        assert.equal(caller.agentId,"glm");
        assert.equal(!!caller.taskId,role==="member");
        operations.push(operation.action);
        return operation.action==="observe" ? {ok:true,text:"snapshotId=fixture 按钮 (12,34)",image:{mimeType:"image/jpeg",data:"/9j/2Q=="}} : {ok:true,text:"操作已发送"};
      },
    });
    const result=role==="member"?await a.member():JSON.stringify(await a.runLead());
    assert.match(result,/操作完成/);
    assert.match(a.prompts[0],/Computer Use/);
    assert.match(a.prompts[0], /"action":"observe"/);
    assert.doesNotMatch(a.prompts[0], /"action":"click"/);
    assert.match(a.prompts[1][0].text, /"action":"click"/);
    assert.equal(a.prompts[1][1].image_url.url,"data:image/jpeg;base64,/9j/2Q==");
    assert.deepEqual(operations,["observe","click","release"]);
  });

test("a text-only API continues with accessible desktop element data when the provider rejects images",async t=>{
  const a=await apiProject(t,[tool("computer_use",{action:"observe"}),"已读到按钮"],{
    rejectImages:true,
    computer:async(_caller,operation)=>operation.action==="observe"?{ok:true,text:"按钮 (12,34)",image:{mimeType:"image/jpeg",data:"/9j/2Q=="}}:{ok:true,text:"释放"},
  });
  const result=await a.member();
  assert.match(result,/已读到按钮/);
  assert.ok(Array.isArray(a.prompts[1]));
  assert.match(a.prompts[2],/按钮 \(12,34\)[\s\S]+模型只接受文本/);
});

test("API members retry invalid Windows-path JSON and complete the intended file through approval", async (t) => {
  const file = "_staging_no7/No9_ベータ検証ケース.md";
  const content = "# 検証ケース\n\"test\"\n";
  const a = await apiProject(t, [malformedWindows, "```json\n{\"studioTool\":\"write_file\",\"arguments\":", tool("write_file", {path:file,content}), "已生成検証ケース"]);
  const result = await a.member();
  assert.equal(a.prompts.length, 4);
  assert.match(a.prompts[1], /上一步工具调用未执行[\s\S]+Windows/);
  assert.match(a.prompts[2], /上一步工具调用未执行/);
  assert.doesNotMatch(a.prompts[3], /上一步工具调用未执行/);
  assert.match(result, /tokens: .*"totalTokens":12/);
  assert.match(result, /审查编号/);
  const target = path.join(a.project,file);
  assert.equal(fs.existsSync(target),false);
  const reviewId = result.match(/审查编号 (r\w+)/)[1];
  assert.equal(await a.call("read_change",{id:reviewId,file}),content);
  assert.match(await a.call("review_changes",{id:reviewId,decision:"approve"}),/已批准/);
  assert.equal(fs.readFileSync(target,"utf8"),content);
});

test("an API member with repeated malformed tool calls fails safely and reports consumed tokens", async (t) => {
  const a = await apiProject(t,[fix,malformedWindows,malformedWindows,malformedWindows]);
  const result = await a.member();
  assert.equal(a.prompts.length,4);
  assert.match(result,/status: failed/);
  assert.match(result,/tokens: .*"totalTokens":12/);
  assert.match(result,/工具调用不是完整的 JSON/);
  assert.doesNotMatch(result,/审查编号/);
  assert.equal(a.read(),"module.exports = 1;\n");
  assert.equal(fs.existsSync(path.join(a.project,"_staging_no7")),false);
});
test(
  "API member diagnoses a real failing test, fixes and retests only in the isolated copy",
  { skip: process.platform !== "darwin" && !fs.existsSync("/usr/bin/bwrap") },
  async (t) => {
    const a = await apiProject(t, [tool("list_files"), runTest, tool("read_file", { path: "math.js" }), fix, runTest, "修复完成"]);
    const outside = path.join(a.dir, "external.txt");
    fs.writeFileSync(outside, "outside");
    fs.writeFileSync(
      path.join(a.project, "math.test.js"),
      `
    const fs=require("node:fs"),assert=require("node:assert/strict");
    assert.equal(process.env.MAO_APP_TOKEN,undefined);
    assert.equal(fs.existsSync(".env"),false);
    assert.throws(()=>fs.readFileSync(${JSON.stringify(outside)}));
    assert.throws(()=>fs.writeFileSync(${JSON.stringify(outside)},"modified"));
    require("node:test")("offline", async () => {
      await assert.rejects(fetch("http://127.0.0.1:${a.port}/sandbox-probe"));
    });
    assert.equal(require("./math.js"),2,"wrong answer");
    console.log("verified-result");`,
    );
    const result = await a.member();
    assert.match(result, /审查编号/);
    assert.match(a.prompts[2], /退出码 1[\s\S]+wrong answer/);
    assert.match(a.prompts[3], /module.exports = 1/);
    assert.match(a.prompts[5], /退出码 0[\s\S]+verified-result/);
    assert.match(result, /node --test/);
    const logs = path.join(a.dir, "logs");
    const logged = fs.readdirSync(logs).filter((f) => f.endsWith("_glm.jsonl"));
    assert.equal(logged.length, 1);
    for (const file of logged) {
      assert.doesNotMatch(fs.readFileSync(path.join(logs, file), "utf8"), /module.exports|verified-result|forbidden-value/);
    }
    assert.equal(a.read(), "module.exports = 1;\n");
    assert.equal(fs.readFileSync(outside, "utf8"), "outside");
    const id = result.match(/审查编号 (r\w+)/)[1];
    assert.match(await a.call("review_changes", { id, decision: "approve" }), /已批准/);
    assert.equal(a.read(), "module.exports = 2;\n");
  },
);

test("API member rejects traversal, secrets, unsupported commands and preserves conflict checks", async (t) => {
  const a = await apiProject(t, [
    tool("read_file", { path: "../external" }),
    tool("read_file", { path: ".env" }),
    tool("run_command", { program: "sh", args: ["-c", "echo unsafe"] }),
    fix,
  ]);
  const sub = await a.call("submit_task", { agentId: "glm", cwd: a.project, mode: "workspace-write", task: "修复项目" });
  const id = sub.match(/delegation: (\w+)/)?.[1];
  assert.ok(id, sub);
  const out = await a.call("wait_all", { ids: [id] });
  assert.match(out, /审查编号/);
  assert.match(a.prompts[1], /拒绝/);
  assert.match(a.prompts[2], /敏感/);
  assert.match(a.prompts[3], /不允许/);
  assert.doesNotMatch(a.prompts.join(""), /forbidden-value/);
  fs.writeFileSync(path.join(a.project, "math.js"), "local change");
  const reviewId = out.match(/审查编号 (r\w+)/)[1];
  assert.match(await a.call("review_changes", { id: reviewId, decision: "approve" }), /冲突/);
  await a.call("review_changes", { id: reviewId, decision: "reject" });
  assert.equal(a.read(), "local change");
});

for (const mode of ["read-only", "plan", "read"])
  test("API project tools respect " + mode, async (t) => {
    const a = await apiProject(t, [tool("read_file", { path: "math.js" }), fix, runTest, "只读分析完成"], {
      permission: mode === "plan" ? "plan" : "auto",
      access: mode === "read" ? "read" : undefined,
    });
    const result = await a.member(mode === "plan" ? "workspace-write" : "read-only");
    assert.doesNotMatch(result, /审查编号/);
    assert.match(a.prompts[1], /module.exports = 1/);
    assert.match(a.prompts[2], /拒绝/);
    assert.match(a.prompts[3], /拒绝/);
    assert.equal(a.read(), "module.exports = 1;\n");
  });

for (const decision of [false, true])
  test("API leader alone requires user approval before applying its own work " + decision, async (t) => {
    let asked = false;
    const a = await apiProject(t, [malformedWindows, fix, "已在副本修复"], {
      review: async ({ detail }) => {
        asked = true;
        assert.match(detail, /math.js/);
        assert.equal(a.read(), "module.exports = 1;\n");
        return decision;
      },
    });
    const final = await a.runLead();
    assert.ok(asked);
    assert.match(a.prompts[1], /上一步工具调用未执行/);
    assert.doesNotMatch(a.prompts[2], /上一步工具调用未执行/);
    assert.match(final.text, decision ? /已批准/ : /拒绝/);
    assert.equal(a.read(), decision ? "module.exports = 2;\n" : "module.exports = 1;\n");
  });

test("legacy edit-only API members follow the current conversation permission and selective review", async (t) => {
  const a = await apiProject(
    t,
    [tool("write_file", { path: "src/new.js", content: "new" }), tool("delete_file", { path: "math.js" }), runTest, "已提交"],
    { access: "edit" },
  );
  const result = await a.member();
  assert.match(a.prompts[0], /run_command/);
  assert.doesNotMatch(a.prompts[3], /当前权限不允许 run_command/);
  assert.match(result, /审查编号/);
  assert.equal(fs.existsSync(path.join(a.project, "src/new.js")), false);
  assert.equal(a.read(), "module.exports = 1;\n");
  const id = result.match(/审查编号 (r\w+)/)[1];
  await a.call("review_changes", { id, decision: "approve", files: ["src/new.js"] });
  await a.call("review_changes", { id, decision: "reject" });
  assert.equal(fs.readFileSync(path.join(a.project, "src/new.js"), "utf8"), "new");
  assert.equal(a.read(), "module.exports = 1;\n");
});

test("legacy text-only API profiles use the conversation's read-only or edit permissions", async (t) => {
  const a = await apiProject(t, [fix,"只读完成",fix,"编辑完成"], { access: "text" });
  const result = await a.member("read-only");
  assert.equal(a.prompts.length, 2);
  assert.match(a.prompts[0], /项目工具/);
  assert.match(a.prompts[1], /拒绝/);
  assert.doesNotMatch(result, /审查编号/);
  const edited=await a.member();
  assert.match(edited,/审查编号/);
  assert.equal(a.read(), "module.exports = 1;\n");
  assert.match(await a.call("review_changes",{id:edited.match(/审查编号 (r\w+)/)[1],decision:"approve"}),/已批准/);
  assert.equal(a.read(),"module.exports = 2;\n");
});

test("an API lead never self-approves if the desktop approval handler is unavailable", async (t) => {
  const a = await apiProject(t, [fix, "提交修改"]);
  await assert.rejects(a.runLead(), /无法请求用户审批/);
  assert.equal(a.read(), "module.exports = 1;\n");
});

test("cancelling an API worker during a test discards all partial changes", { skip: process.platform !== "darwin" }, async (t) => {
  const a = await apiProject(t, [fix, tool("run_command", { program: "node", args: ["wait.js"] }), "完成"]);
  fs.writeFileSync(path.join(a.project, "wait.js"), "setTimeout(()=>{},15000)");
  const sub = await a.call("submit_task", { agentId: "glm", cwd: a.project, task: "检查项目", mode: "workspace-write" });
  const id = sub.match(/delegation: (\w+)/)[1];
  const limit = Date.now() + 3000;
  while (a.prompts.length < 2 && Date.now() < limit) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(a.prompts.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 125));
  await a.call("cancel_task", { id, reason: "停止测试" });
  const result = await a.call("wait_all", { ids: [id] });
  assert.match(result, /cancelled/);
  assert.doesNotMatch(result, /审查编号/);
  assert.equal(a.read(), "module.exports = 1;\n");
});

test("GLM pack choice reaches lead, deputy, queued and direct members, respects explicit models and stays fixed across tool calls", async (t) => {
  const { execFile } = await import("node:child_process");
  const { startAppServer, setStatusProvider } = await desktopRelay();
  const { glmRoutes } = await import("../../../apps/desktop/src/shared/glm.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-glm-route-"));
  const registry = path.join(root, "agents.json"),
    cwd = path.join(root, "workspace");
  fs.mkdirSync(cwd);
  const endpoint = "https://open.bigmodel.cn/api/paas/v4",
    flash = "glm-5.3-flash",
    x = "glm-5.3-flashx";
  const definitions = ["glm", "conversation", "effort", "manual"].map((id) => ({
    id,
    name: id,
    enabled: true,
    type: "openai",
    openai: { model: "GLM-5.4", baseUrl: endpoint, hasKey: true, ...(id === "manual" ? { autoGlmPacks: false } : {}) },
    defaultEffort: "low",
  }));
  fs.writeFileSync(registry, JSON.stringify(definitions));
  const overrides = { conversation: { model: "GLM-5.4", effort: "high" }, effort: { effort: "max" } };
  const requests = [],
    prepared = [];
  let remaining = flash,
    step = 0;
  const factory = t.mock.method(http, "createServer");
  const app = await startAppServer({ get: (id) => definitions.find((a) => a.id === id), secret: () => null });
  setStatusProvider(async (models, efforts, prepare) => {
    if (prepare?.length) prepared.push(prepare);
    const q = {
      apiBalances: Object.fromEntries(
        definitions.map((a) => [a.id, { at: Date.now(), balances: [], packs: [{ scope: remaining, remaining: 120000, unit: "tokens" }] }]),
      ),
    };
    return { unavailable: {}, waitingForLogin: {}, quotas: {}, routes: glmRoutes(definitions, q, models, efforts) };
  });
  t.after(() => {
    setStatusProvider(() => ({ unavailable: {}, waitingForLogin: {}, quotas: {} }));
    factory.mock.calls[0].result.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith(app.url + "/")) return nativeFetch(url, options);
    assert.equal(url, endpoint + "/chat/completions");
    const p = JSON.parse(options.body);
    requests.push([p.model, p.reasoning_effort]);
    if (++step === 1) remaining = x;
    const content = step === 1 ? JSON.stringify({ studioTool: "list_files", arguments: { path: "." } }) : "ok";
    return Response.json({
      choices: [{ message: { content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 60, completion_tokens: 4, total_tokens: 64 },
    });
  });
  const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const env = {
    MAO_APP_URL: app.url,
    MAO_APP_TOKEN: app.token,
    MAO_AGENTS_PATH: registry,
    MAO_AGENT_MODELS: JSON.stringify(overrides),
    MAO_PROJECT_DIR: cwd,
    MAO_LOG_DIR: path.join(root, "logs"),
    MAO_TURN_ID: "routing",
    MAO_DEPUTY: "glm",
    MAO_PERFORMANCE_DIR: path.join(root, "stats"),
  };
  const client = new Client({ name: "glm-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env }));
  t.after(() => client.close());
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, r.content[0].text);
    return r.content[0].text;
  };
  const job = (agentId, extra = {}) => ({ agentId, cwd, task: "check", mode: "read-only", ...extra });
  const first = await call("delegate_to_agent", job("glm"));
  assert.match(first, /model: glm-5\.3-flash\b/);
  assert.deepEqual(requests.splice(0), [
    [flash, "low"],
    [flash, "low"],
  ]);
  const queued = await call("submit_task", job("effort"));
  await call("wait_all", { ids: [queued.match(/delegation: (d\w+)/)[1]] });
  await call("consult_deputy", { cwd, topic: "look" });
  await call("delegate_to_agent", job("conversation"));
  await call("delegate_to_agent", job("glm", { model: "glm-5.4" }));
  await call("delegate_to_agent", job("manual"));
  assert.deepEqual(requests.splice(0), [
    [x, "max"],
    [x, "low"],
    ["GLM-5.4", "high"],
    ["glm-5.4", "low"],
    ["GLM-5.4", "low"],
  ]);
  const auto = await call("submit_task", job("glm", { alternatives: ["effort", "conversation", "manual"] }));
  await call("wait_all", { ids: [auto.match(/delegation: (d\w+)/)[1]] });
  assert.equal(requests.splice(0).length, 1);
  assert.ok(
    prepared.some((ids) => Array.isArray(ids) && ids.length === 2 && ids.includes("glm") && ids.includes("effort")),
    "prepare eligible automatic candidates together before scoring",
  );
  remaining = flash;
  await new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [entry, "--lead"],
      {
        cwd,
        timeout: 10000,
        env: {
          ...env,
          PATH: process.env.PATH,
          HOME: root,
          MAO_GROUP: JSON.stringify({ lead: "glm", members: [{ id: "manual" }] }),
          MAO_LEAD: "glm",
          MAO_TURN_ID: "lead",
        },
      },
      (error, out, err) => (error ? reject(new Error(out + err)) : resolve()),
    );
    child.stdin.end("[当前用户请求]\ncheck");
  });
  assert.deepEqual(requests, [[flash, "low"]]);
  assert.ok(prepared.some((ids) => ids.length === 1 && ids[0] === "glm") && prepared.some((ids) => ids.length === 1 && ids[0] === "effort"));
  const stats = fs.readFileSync(path.join(root, "stats", "dispatch-history.json"), "utf8");
  assert.match(stats, /glm-5\.3-flash · low/);
  assert.match(stats, /glm-5\.3-flashx · max/);
  assert.equal(JSON.parse(fs.readFileSync(registry, "utf8"))[0].openai.model, "GLM-5.4");
});

test("a tool response on the final call cannot trigger a desktop action or commit pending work", async (t) => {
  const actions = [];
  const a = await apiProject(
    t,
    [fix, ...Array.from({ length: 22 }, (_, i) => tool("read_file", { path: "math.js", offset: i })), tool("computer_use", { action: "observe" })],
    {
      computer: async (_, op) => {
        actions.push(op.action);
        return { ok: true, text: "observed" };
      },
    },
  );
  const result = await a.member();
  assert.equal(a.prompts.length, 24);
  assert.match(a.prompts.at(-1), /工作室收尾/);
  assert.equal(a.read(), "module.exports = 1;\n");
  assert.match(result, /status: failed/);
  assert.match(result, /tokens: .*"totalTokens":72/);
  assert.doesNotMatch(result, /审查编号/);
  assert.deepEqual(actions, []);
});
