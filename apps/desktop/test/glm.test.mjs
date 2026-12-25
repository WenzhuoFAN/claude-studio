import test from "node:test";
import assert from "node:assert/strict";
import { glmPackModel, glmEffort, glmEfforts, glmPackPriority, glmCatalog, glmRoutes, glmSpent, nextGlmChange, GLM_PACK_TTL, GLM_SPENT_TTL } from "../src/shared/glm.ts";

const now = Date.parse("2026-12-20T00:00:00Z");
const api = { baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "GLM-5.4", hasKey: true };
const flash = "glm-5.3-flash",
  flashx = "glm-5.3-flashx";
const pack = (scope, days = 1, remaining = 1_000_000) => ({ scope, unit: "tokens", remaining, expiresAt: now + days * 86400000 });
const packs = [
  pack("通用", 33),
  pack(flash, 30, 5_000_000),
  pack(flashx, 23, 3_000_000),
  pack(flash, 23, 14_971_124),
  { ...pack("搜索"), unit: "次" },
  { ...pack("基础模型"), unit: "次" },
];
const reading = { balances: [{ currency: "CNY", total: "0" }], at: now, packs };
const route = (list, changes = {}, settings = api, skip) => glmPackModel(settings, { ...reading, packs: list, ...changes }, now, skip);
test("GLM old model grants rank by numeric generation then expiry, independent of response order", () => {
  assert.equal(route(packs), flash);
  assert.equal(route([...packs].reverse()), flash);
  assert.equal(route([...packs, pack("glm-5.4", 1)]), flash);
  assert.equal(route([pack("glm-4.10"), pack("glm-4.6", 12)]), "glm-4.6");
  assert.equal(route([pack(flash, 2), pack(flashx, 1)]), flashx);
  assert.equal(route([pack(flash, 0), pack(flashx, 1)]), flashx);
  assert.equal(route([pack(flash, 1, 0), pack(flashx, 1)]), flashx);
  assert.equal(route([pack("GLM-5.3-FLASH", 2)]), flash);
  assert.equal(route([{ ...pack(flashx), expiresAt: undefined }, pack(flash, 2)]), flash);
  assert.equal(route(packs, { error: "HTTP 403", balances: [] }), flash);
});
test("GLM never promotes generic tokens, times, inactive, stale, unknown or unrelated products", () => {
  for (const list of [
    [],
    [pack("通用")],
    [pack(flash, 0)],
    [pack(flash, 1, -1)],
    [pack(flash, 1, NaN)],
    [{ ...pack(flash), unit: "次" }],
    [pack("glm-4-voice")],
    [pack("glm-5.3-flashx-legal")],
    [pack("glm-4.6v")],
    [pack("glm-5.3-embedding")],
    [pack("other")],
    [pack("glm-5.3,glm-5.4")],
  ]) {
    assert.equal(route(list), undefined);
  }
  assert.equal(route(packs, { packAt: now - GLM_PACK_TTL }), undefined);
  assert.equal(route(packs, { at: now - GLM_PACK_TTL, packAt: now }), flash);
  assert.equal(route(packs, { packError: "incomplete" }), undefined);
  for (const baseUrl of [
    "https://api.z.ai/api/paas/v4",
    api.baseUrl + "/other",
    "https://open.bigmodel.cn.example/api/paas/v4",
    "http://open.bigmodel.cn/api/paas/v4",
  ]) {
    assert.equal(route(packs, {}, { ...api, baseUrl }), undefined);
  }
  assert.equal(route(packs, {}, { ...api, model: "embedding-3" }), undefined);
  assert.equal(route(packs, {}, { ...api, autoGlmPacks: false }), undefined);
  assert.equal(glmPackPriority({ ...api, baseUrl: api.baseUrl + "/" }), true);
  assert.equal(glmPackModel(api, undefined, now), undefined);
});
test("every pack is used from old to new, whatever level the settings ask for", () => {
  const all = [...packs, pack("glm-5.2", 5), pack("glm-4.7", 40), pack("GLM-5.4", 1)];
  const order = [];
  for (let next; (next = route(all, {}, api, order)); ) order.push(next);
  assert.deepEqual(order, ["glm-4.7", "glm-5.2", flash, flashx, "glm-5.4"]);
  assert.equal(route(packs, { packCatalog: { models: ["GLM-5.3-FlashX"] } }), flashx);
  assert.equal(route(packs, { packCatalog: { models: ["glm-5.4"] } }), undefined);
});

test("the level is fitted to the model of the pack and never blocks the pack", () => {
  const fit = (model, wanted, catalog, baseUrl = api.baseUrl) => glmEffort(baseUrl, model, wanted, catalog);
  assert.deepEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"].map((l) => fit("GLM-5.2", l)), ["none", "none", "high", "high", "high", "max", "max"]);
  assert.deepEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"].map((l) => fit(flash, l)), ["low", "low", "low", "high", "high", "max", "max"]);
  assert.equal(fit("glm-4.7", "high"), "");
  assert.equal(fit("glm-5.4", ""), "");
  assert.equal(fit("glm-5.4", undefined), "");
  assert.equal(fit("glm-5.4", "ultra"), "");
  // A level of an unknown model or another provider is none of our business.
  assert.equal(fit("glm-6", "medium"), "medium");
  assert.equal(fit(flash, "medium", undefined, "https://api.example.com/v1"), "medium");
  assert.equal(fit(flash, "medium", undefined, "https://api.z.ai/api/paas/v4"), "high");
  // The live list can narrow the documented levels, not widen them.
  assert.equal(fit(flash, "low", { models: [], efforts: { "GLM-5.3-Flash": ["high", "xhigh"] } }), "high");
  assert.equal(fit("glm-5.5", "max", { models: [], efforts: { "glm-5.5": ["low", "high"] } }), "high");
  assert.deepEqual(glmEfforts(api.baseUrl, flash), ["low", "high", "max"]);
  assert.deepEqual(glmEfforts(api.baseUrl, "GLM-5.4"), ["low", "high", "max"]);
  assert.deepEqual(glmEfforts(api.baseUrl, "glm-4.7"), []);
  assert.equal(glmEfforts("https://api.example.com/v1", flash), undefined);
  const q = { apiBalances: { a: { ...reading, at: Date.now(), packs: [{ ...pack("glm-5.2"), expiresAt: undefined }] } } };
  const agent = { id: "a", enabled: true, type: "openai", openai: api, defaultEffort: "low" };
  assert.deepEqual({ ...glmRoutes([agent], q, {}, {}) }, { a: { model: "glm-5.2", effort: "high" } });
  assert.deepEqual({ ...glmRoutes([agent], q, {}, { a: "max" }) }, { a: { model: "glm-5.2", effort: "max" } });
  assert.deepEqual({ ...glmRoutes([agent], q, { a: "GLM-5.4" }, {}) }, {});
});

test("a refused model waits, its other packs do not bring it back, a new pack does", () => {
  const list = [pack(flash, 2, 4_000), pack(flash, 9, 1_000), pack("glm-5.4", 9)];
  const spent = glmSpent({ ...reading, packs: list }, "GLM-5.3-Flash", now);
  assert.deepEqual(spent, { [flash]: { at: now, left: 5_000 } });
  const later = (ms, packs = list) => glmPackModel(api, { ...reading, at: now + ms, packs, spent }, now + ms);
  assert.equal(later(1_000), "glm-5.4");
  assert.equal(later(GLM_SPENT_TTL - 1), "glm-5.4");
  assert.equal(later(GLM_SPENT_TTL), flash);
  assert.equal(later(1_000, [...list, pack(flash, 60)]), flash);
  assert.equal(later(1_000, [list[0]]), undefined);
  assert.equal(nextGlmChange({ ...reading, packs: list, spent }, now), now + GLM_SPENT_TTL);
  assert.equal(nextGlmChange({ ...reading, packs: list }, now), now + GLM_PACK_TTL);
});

test("an empty model directory permits documented IDs only, while a valid list restricts selection", () => {
  const offline = { packCatalog: glmCatalog({ models: [] }) };
  assert.equal(route(packs, offline), flash);
  for (const id of ["glm-1.2", "glm-5.3-air", "glm-4.923", "glm-5.4-turbo", "glm-5.3-plus", "glm-4.6-voice"]) {
    assert.equal(route([pack(id)], offline), undefined);
  }
  assert.equal(route(packs, { packCatalog: glmCatalog({ models: ["embedding-3"] }) }), undefined);
  const explicit = glmCatalog({ models: ["glm-5.5"], efforts: { "glm-5.5": ["low", "high", "unexpected"] } });
  assert.equal(route([pack("glm-5.5")], { packCatalog: explicit }), "glm-5.5");
  assert.deepEqual(explicit.efforts["glm-5.5"], ["low", "high"]);
});
