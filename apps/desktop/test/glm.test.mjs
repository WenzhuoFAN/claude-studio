import test from "node:test";
import assert from "node:assert/strict";
import { glmPackModel, glmEfforts, glmPackPriority, glmCatalog, GLM_PACK_TTL } from "../src/shared/glm.ts";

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
const route = (list, effort = "low", changes = {}, settings = api) => glmPackModel(settings, { ...reading, packs: list, ...changes }, effort, now);
test("GLM old model grants rank by numeric generation then expiry, independent of response order", () => {
  assert.equal(route(packs), flash);
  assert.equal(route([...packs].reverse()), flash);
  assert.equal(route([...packs, pack("glm-5.4", 1)]), flash);
  assert.equal(route([pack("glm-4.10"), pack("glm-4.6", 12)], ""), "glm-4.6");
  assert.equal(route([pack(flash, 2), pack(flashx, 1)]), flashx);
  assert.equal(route([pack(flash, 0), pack(flashx, 1)]), flashx);
  assert.equal(route([pack(flash, 1, 0), pack(flashx, 1)]), flashx);
  assert.equal(route([pack("GLM-5.3-FLASH", 2)]), flash);
  assert.equal(route([{ ...pack(flashx), expiresAt: undefined }, pack(flash, 2)]), flash);
  assert.equal(route(packs, "low", { error: "HTTP 403", balances: [] }), flash);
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
    assert.equal(route(list, ""), undefined);
  }
  assert.equal(route(packs, "low", { packAt: now - GLM_PACK_TTL }), undefined);
  assert.equal(route(packs, "low", { at: now - GLM_PACK_TTL, packAt: now }), flash);
  assert.equal(route(packs, "low", { packError: "incomplete" }), undefined);
  for (const baseUrl of [
    "https://api.z.ai/api/paas/v4",
    api.baseUrl + "/other",
    "https://open.bigmodel.cn.example/api/paas/v4",
    "http://open.bigmodel.cn/api/paas/v4",
  ]) {
    assert.equal(route(packs, "low", {}, { ...api, baseUrl }), undefined);
  }
  assert.equal(route(packs, "low", {}, { ...api, model: "embedding-3" }), undefined);
  assert.equal(route(packs, "low", {}, { ...api, autoGlmPacks: false }), undefined);
  assert.equal(glmPackPriority({ ...api, baseUrl: api.baseUrl + "/" }), true);
  assert.equal(glmPackModel(api, undefined, "high", now), undefined);
});
test("a live catalog can narrow eligibility, never silently drop or promote the requested effort", () => {
  const q = { packCatalog: { models: ["GLM-5.3-FlashX"], efforts: { "GLM-5.3-FlashX": ["high"] } } };
  assert.equal(route(packs, "low", q), undefined);
  assert.equal(route(packs, "high", q), flashx);
  assert.equal(route(packs, "max"), flash);
  assert.equal(route(packs, "medium"), undefined);
  assert.equal(route([pack("glm-4.7"), pack("glm-5.2"), ...packs], "low"), flash);
  assert.equal(route([pack("glm-4.7"), pack("glm-5.2"), ...packs], "high"), "glm-5.2");
  assert.equal(route([pack("glm-4.7"), ...packs], ""), "glm-4.7");
  assert.equal(route(packs, "low", { packCatalog: { models: ["glm-5.4"] } }), undefined);
  assert.deepEqual(glmEfforts(api.baseUrl, flash), ["low", "high", "max"]);
  assert.deepEqual(glmEfforts(api.baseUrl, "GLM-5.4"), ["low", "high", "max"]);
  assert.deepEqual(glmEfforts(api.baseUrl, "glm-4.7"), []);
  assert.equal(glmEfforts("https://api.example.com/v1", flash), undefined);
});

test("an empty model directory permits documented IDs only, while a valid list restricts selection", () => {
  const offline = { packCatalog: glmCatalog({ models: [] }) };
  assert.equal(route(packs, "low", offline), flash);
  for (const id of ["glm-1.2", "glm-5.3-air", "glm-4.923", "glm-5.4-turbo", "glm-5.3-plus", "glm-4.6-voice"]) {
    assert.equal(route([pack(id)], "", offline), undefined);
  }
  assert.equal(route(packs, "low", { packCatalog: glmCatalog({ models: ["embedding-3"] }) }), undefined);
  const explicit = glmCatalog({ models: ["glm-5.5"], efforts: { "glm-5.5": ["low", "high", "unexpected"] } });
  assert.equal(route([pack("glm-5.5")], "low", { packCatalog: explicit }), "glm-5.5");
  assert.deepEqual(explicit.efforts["glm-5.5"], ["low", "high"]);
});
