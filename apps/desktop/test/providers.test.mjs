import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { PROVIDERS, PROVIDER_GROUPS, pickModel, providerFor, sameEndpoint } from "../src/shared/providers.ts";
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
