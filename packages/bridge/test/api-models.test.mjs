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
  const run = (name) => callOpenAi({ name, openai: { model: "local", baseUrl: "http://127.0.0.1:" + provider.address().port + "/" + name } }, null, "check", 1);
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
