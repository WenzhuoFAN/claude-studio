import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { PROVIDERS, PROVIDER_GROUPS, pickModel, providerFor, retiredModel, sameEndpoint } from "../src/shared/providers.ts";
import { fetchApiModels } from "../src/main/modelCatalog.ts";

test("all provider presets can be selected and matched again after save", () => {
  assert.ok(PROVIDERS.length >= 23);
  assert.equal(new Set(PROVIDERS.map(p => p.key)).size, PROVIDERS.length);
  for (const p of PROVIDERS) {
    assert.ok(PROVIDER_GROUPS.some(g => g.group === p.group));
    assert.equal(providerFor(" " + p.baseUrl + "/ "), p);
    if (p.model) assert.equal(pickModel(p, ["other", p.model]), p.model);
    assert.equal(pickModel(p, ["another-account-only"]), "");
  }
  assert.equal(providerFor("https://example.test/v1"), undefined);
});

test("a model its provider retires is pointed out, and no preset offers one", () => {
  const kimi = "https://api.moonshot.cn/v1";
  for (const model of ["kimi-k2.6", "Kimi-K2.7-Code", "kimi-k2.7-code-highspeed"]) assert.match(retiredModel(kimi, model), /预计 2026 年 12 月底下线/);
  for (const model of ["kimi-k2.5", "kimi-k2-thinking", " kimi-k2-turbo "]) assert.match(retiredModel("https://api.moonshot.ai/v1/", model), /已下线/);
  for (const model of ["", "kimi-k3", "kimi-k3.1-pro", "kimi-k20", "moonshot-v1-8k"]) assert.equal(retiredModel(kimi, model), undefined);
  assert.equal(retiredModel("https://ark.cn-beijing.volces.com/api/v3", "kimi-k2-5-260127"), undefined);
  assert.equal(retiredModel(undefined, "kimi-k2.6"), undefined);
  for (const p of PROVIDERS) for (const model of [p.model, ...(p.models ?? [])]) if (model) assert.equal(retiredModel(p.baseUrl, model), undefined, model);
});

test("reuse of saved API credentials is limited to the saved endpoint", () => {
  const base = "https://example.test/Account-A/v1";
  assert.equal(sameEndpoint(base, " " + base + "/"), true);
  for (const other of [undefined, "", base.toLowerCase(), "https://different.test/Account-A/v1", base + "0"]) {
    assert.equal(sameEndpoint(base, other), false);
  }
});

test("model discovery uses the selected base URL and preserves manual fallback on an unsupported route", async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.url, req.headers.authorization]);
    if (req.url === "/v4/models") res.end(JSON.stringify({ data: [{ id: "beta", supported_reasoning_levels: ["low", "high"] }, "alpha", "beta"] }));
    else if (req.url === "/local/v1/models") res.end(JSON.stringify({ models: [{name:"local"}] }));
    else if (req.url === "/invalid/models") res.end("bad reply");
    else res.writeHead(req.url === "/login/models" ? 401 : 404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const remote = await fetchApiModels(url + "/v4/", "offline-fixture");
  assert.deepEqual(remote, { models: ["alpha", "beta"], efforts: { beta: ["low", "high"] } });
  assert.deepEqual((await fetchApiModels(url + "/local/v1", null)).models, ["local"]);
  assert.deepEqual(requests, [["/v4/models", "Bearer offline-fixture"], ["/local/v1/models", undefined]]);
  assert.match((await fetchApiModels(url + "/login")).error, /401/);
  assert.match((await fetchApiModels(url + "/missing")).error, /手动/);
  assert.match((await fetchApiModels(url + "/invalid")).error, /手动/);
});
