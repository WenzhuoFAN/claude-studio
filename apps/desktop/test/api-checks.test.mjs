import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApiChecks } from "../src/main/apiChecks.ts";

async function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "studio-api-checks-"));
  const requests = [];
  const response = { code: 200, data: ["glm-5.4"] };
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(response.code).end(JSON.stringify({ data: response.data }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); rmSync(root, { recursive: true, force: true }); });
  const file = path.join(root, "checks.json");
  const agent = { id: "glm-old", type: "openai", builtin: "glm", enabled: true,
    openai: { baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", model: "GLM-5.4", hasKey: true } };
  const key = "offline-fixture-only";
  const open = (name = file) => new ApiChecks(name);
  return { file, open, agent, key, response, requests };
}

test("automatic checks only read the catalog, share requests and force a fresh recheck", async t => {
  const { open, agent, key, response, requests } = await fixture(t);
  const checks = open();
  const results = await Promise.all([checks.check(agent, key), checks.check(agent, key)]);
  assert.equal(results[0].check.state, "listed");
  assert.deepEqual(results[1].models, ["glm-5.4"]);
  await checks.check(agent, key);
  assert.deepEqual(requests, [["GET", "/v1/models", "Bearer " + key]]);
  response.data = ["another-model"];
  assert.equal((await checks.check(agent, key, true)).check.state, "unknown");
  response.code = 401;
  assert.equal((await checks.check(agent, key, true)).check.state, "auth");
  response.code = 500;
  assert.equal((await checks.check(agent, key, true)).check.state, "offline");
  assert.equal(requests.length, 4);
});

test("manual verification survives reopening only for this account, agent and connection", async t => {
  const { file, open, agent, key, response } = await fixture(t);
  response.code = 404;
  assert.equal((await open().check(agent, key)).check.state, "unknown");
  open().record(agent, key, true);
  const result = await open().check(agent, key);
  assert.equal(result.check.state, "tested");
  assert.ok(result.check.lastSuccessAt > 0);
  const stored = readFileSync(file, "utf8");
  for (const text of [key, agent.openai.baseUrl, agent.openai.model]) assert.equal(stored.includes(text), false);
  for (const patch of [{ id: "other" }, { defaultEffort: "high" },
    { openai: { ...agent.openai, model: "next" } }, { openai: { ...agent.openai, baseUrl: agent.openai.baseUrl + "/other" } }]) {
    assert.equal((await open().check({ ...agent, ...patch }, key)).check.state, "unknown");
  }
  assert.equal((await open().check(agent, "changed-key")).check.state, "unknown");
  assert.equal((await open(file + ".other").check(agent, key)).check.state, "unknown");
  response.code = 403;
  assert.equal((await open().check(agent, key)).check.state, "auth");
  response.code = 200;
  open().record(agent, key, false);
  const failed = await open().check(agent, key);
  assert.equal(failed.check.state, "failed");
  assert.equal(failed.check.lastSuccessAt, result.check.lastSuccessAt);
});

test("custom local APIs need no key and an expired manual test cannot turn an empty list green", async t => {
  const { open, agent, requests, response } = await fixture(t);
  const local = { ...agent, builtin: undefined, openai: { ...agent.openai, hasKey: false } };
  response.data = [];
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now - 2 * 86400_000);
  open().record(local, null, true);
  clock.mock.restore();
  const result = await open().check(local, null);
  assert.equal(result.check.state, "unknown");
  assert.equal(result.check.lastSuccessAt, now - 2 * 86400_000);
  assert.deepEqual(requests, [["GET", "/v1/models", undefined]]);
});

test("a successful draft test follows only the connection saved from that draft", async t => {
  const { file, open, agent, key, response } = await fixture(t);
  response.code = 405;
  const checks = open();
  checks.record({ ...agent, id: "" }, key, true);
  checks.saved({ ...agent, id: "other" }, "different");
  assert.equal((await open().check({ ...agent, id: "other" }, "different")).check.state, "unknown");
  checks.saved(agent, key);
  assert.equal((await open().check(agent, key)).check.state, "tested");
  checks.saved({ ...agent, id: "another" }, key);
  assert.equal((await open().check({ ...agent, id: "another" }, key)).check.state, "unknown");
  assert.equal(readFileSync(file, "utf8").includes(key), false);
});

test("a successful test supersedes a cached catalog error and a new failed check supersedes it", async t => {
  const { open, agent, key, response } = await fixture(t);
  const checks = open();
  response.code = 500;
  assert.equal((await checks.check(agent, key)).check.state, "offline");
  response.code = 404;
  checks.record(agent, key, true);
  assert.equal((await checks.check(agent, key)).check.state, "tested");
  response.code = 401;
  assert.equal((await checks.check(agent, key, true)).check.state, "auth");
});
