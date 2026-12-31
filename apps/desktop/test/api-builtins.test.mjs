import { test, after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { defaultGroup } from "../src/shared/groups.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-api-builtins-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const main = new URL("../src/main/", import.meta.url);
const fake = source => ({ url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true });
const hook = registerHooks({
  resolve(id, ctx, next) {
    if (ctx.parentURL?.startsWith(main.href)) {
      if (id === "./paths") return fake("export const DATA=" + JSON.stringify(root));
      if (id === "./secretstore") return fake('export const encryptSecret=s=>Buffer.from(s).toString("base64"),decryptSecret=s=>Buffer.from(s,"base64").toString()');
      if (id.endsWith("bridge/src/locate")) return fake('export const locateAgy=()=>"fake-agy",agyInstallPath=()=>"fake-agy",deepseekKey=()=>"fake-key"');
      if (id.startsWith(".")) return { url: new URL(id + ".ts", ctx.parentURL).href, shortCircuit: true };
    }
    return next(id, ctx);
  },
});
const { AgentStore, BUILTINS } = await import(new URL("agents.ts", main));
const { selectProfile } = await import(new URL("profileStorage.ts", main));
const { emptyProfile, normalizeProfile, readAccountProfile, writeAccountProfile, profileHash } = await import(new URL("accountProfile.ts", main));
hook.deregister();

const glm = "https://open.bigmodel.cn/api/paas/v4";
const kimi = "https://api.moonshot.cn/v1";
const api = (id, baseUrl, model, fields) => ({
  type: "openai", id, name: id, role: "我的审核员", color: "#5544bb", enabled: true, canEdit: false, canRun: false,
  openai: { baseUrl, model, projectAccess: "read" }, ...fields,
});
function open(t, agents = [], extra = {}) {
  const dir = fs.mkdtempSync(path.join(root, "profile-"));
  selectProfile(dir);
  const profile = normalizeProfile({ ...emptyProfile(), agents: [...BUILTINS, ...agents], ...extra });
  writeAccountProfile(dir, profile);
  const store = new AgentStore();
  const file = store.file;
  t.after(() => fs.unwatchFile(file));
  return { dir, store, profile, disk: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}

test("fresh profiles have two inactive API cards without changing cloud state or the default team", t => {
  const { store, profile, dir } = open(t);
  assert.deepEqual(store.all().map(a => a.builtin), ["codex", "deepseek", "gemini", "glm", "kimi"]);
  assert.deepEqual(defaultGroup(store.all()).members.map(m => m.id), ["codex", "deepseek", "gemini"]);
  for (const [id, url] of [["glm", glm], ["kimi", kimi]]) {
    const a = store.get(id);
    assert.equal(a.type, "openai");
    assert.equal(a.enabled, false);
    assert.equal(a.openai.baseUrl, url);
    assert.ok(a.openai.model);
    assert.throws(() => store.upsert({ ...a, enabled: true }), /Key/);
    assert.throws(() => store.remove(id), /内置/);
  }
  assert.equal(profileHash(readAccountProfile(dir)), profileHash(profile));
  selectProfile(dir, true);
  store.loadProfile();
  assert.deepEqual(store.all(), []);
});

test("DeepSeek keeps its stored entry and key, whatever engine runs it", async t => {
  const { deepseekApi } = await import("../../../packages/bridge/src/deepseek.ts");
  const { store, disk } = open(t);
  store.setDefaults("deepseek", "deepseek-v4-pro");
  const stored = store.get("deepseek");
  const api = deepseekApi(stored);
  assert.deepEqual([api.type, api.builtin, api.openai.baseUrl, api.openai.model], ["openai", "deepseek", "https://api.deepseek.com", "deepseek-v4-pro"]);
  assert.equal(deepseekApi(store.get("codex")), store.get("codex"));
  assert.equal(store.secret("deepseek"), "fake-key");
  store.setDefaults("deepseek", "", "off");
  const saved = disk().find(a => a.id === "deepseek");
  assert.deepEqual([saved.type, saved.openai, saved.defaultEffort], ["builtin", undefined, "off"]);
  assert.equal(deepseekApi(saved).openai.model, "deepseek-flash");
});

test("registration preserves old IDs, secrets, custom descriptions, groups and sync hash, including legacy Kimi copy", t => {
  const old = "通过 API 接入的Kimi（月之暗面）模型，适合写代码片段、文档、方案和第二意见评审，看不到项目文件，由组长落地。";
  const { store, dir, profile } = open(t, [
    api("reviewer", "https://openrouter.ai/api/v1", "moonshotai/kimi-k3.1-pro", { name: "Kimi" }),
    api("kimi-wopc", kimi, "kimi-k3.1-pro", { role: old, enabled: false }),
    api("glm-fncz", glm, "GLM-5.4", { name: "审稿", defaultEffort: "low" }),
    api("glm-other", glm, "glm-5.2"),
  ], {
    keys: { "glm-fncz": { baseUrl: glm, key: "fixture-glm" }, "kimi-wopc": { baseUrl: kimi, key: "fixture-kimi" } },
    avatars: { "glm-fncz": "data:image/png;base64,iVBORw0KGgo=" },
    settings: { groupPresets: [{ id: "work", name: "工作", lead: "glm-fncz", members: [{ id: "kimi-wopc" }] }] },
  });
  assert.deepEqual(store.all().map(a => a.id), ["codex", "deepseek", "gemini", "glm-fncz", "kimi-wopc", "reviewer", "glm-other"]);
  assert.equal(store.get("glm-fncz").builtin, "glm");
  assert.equal(store.get("glm-fncz").name, "审稿");
  assert.equal(store.get("glm-fncz").role, "我的审核员");
  assert.equal(store.get("glm-fncz").defaultEffort, "low");
  assert.equal(store.get("glm-fncz").openai.model, "GLM-5.4");
  assert.equal(store.get("glm-fncz").enabled, true);
  assert.equal(store.avatarDataUrl("glm-fncz"), profile.avatars["glm-fncz"]);
  assert.equal(store.keyForEndpoint("glm-fncz", glm), "fixture-glm");
  assert.equal(store.get("kimi-wopc").builtin, "kimi");
  assert.equal(store.get("kimi-wopc").enabled, false);
  assert.equal(store.get("kimi-wopc").openai.model, "kimi-k3.1-pro");
  assert.doesNotMatch(store.get("kimi-wopc").role, /看不到项目文件/);
  assert.equal(store.get("reviewer").builtin, undefined);
  assert.equal(store.get("glm-other").builtin, undefined);
  assert.equal(profileHash(readAccountProfile(dir)), profileHash(profile));
});

test("first key enables dispatch, changing endpoint needs a new key, clearing key removes dispatch and a reload keeps the API adapter", t => {
  const { store, disk, dir } = open(t);
  const a = store.get("glm");
  assert.ok(a);
  store.setDefaults(a.id, "glm-5.2", "high", false);
  assert.equal(store.get(a.id).enabled, false);
  const active = store.upsert(a, "demo-one");
  assert.ok(active.enabled && active.openai.hasKey);
  assert.ok(defaultGroup(store.all()).members.some(m => m.id === a.id));
  assert.throws(() => store.upsert({ ...active, type: "cli", cli: { exe: "foo" } }, null), /API/);
  const next = { ...active, brand: undefined, name: "测试", openai: { ...active.openai, baseUrl: "https://example.invalid/v1" } };
  assert.throws(() => store.upsert(next), /Key/);
  assert.equal(store.keyForEndpoint(a.id, next.openai.baseUrl), null);
  store.upsert(next, "demo-two");
  assert.equal(disk().find(x => x.id === a.id).builtin, undefined);
  assert.equal(disk().find(x => x.id === a.id).type, "openai");
  assert.ok(!JSON.stringify(disk()).includes("demo-two"));
  writeAccountProfile(dir, readAccountProfile(dir));
  store.loadProfile();
  assert.equal(store.get(a.id).builtin, "glm");
  assert.equal(store.get(a.id).openai.model, "glm-5.2");
  assert.equal(store.keyForEndpoint(a.id, next.openai.baseUrl), "demo-two");
  assert.equal(store.keyForEndpoint(a.id, glm), null);
  const off = store.upsert({ ...store.get(a.id), enabled: false });
  assert.equal(store.upsert(off, "demo-three").enabled, false);
  const cleared = store.upsert({ ...off, enabled: true }, null);
  assert.equal(cleared.enabled, false);
  assert.equal(cleared.openai.hasKey, false);
  assert.ok(!defaultGroup(store.all()).members.some(m => m.id === a.id));
  assert.equal(store.secret(a.id), null);
});

test("international endpoints and explicit brands migrate without merging other accounts or matching model names", t => {
  const { store, disk, dir, profile } = open(t, [
    api("glm", "https://example.invalid", "glm-5.4"),
    api("alt", "https://api.z.ai/api/paas/v4", "glm-5.4"),
    api("intl", "https://api.moonshot.ai/v1", "kimi-k2.6"),
    api("cn", kimi, "kimi-k2.6"),
  ]);
  assert.equal(store.get("glm").builtin, undefined);
  assert.equal(store.get("alt").builtin, "glm");
  assert.equal(store.get("intl").builtin, "kimi");
  assert.equal(store.get("cn").builtin, undefined);
  assert.equal(store.get("alt").enabled, false);
  assert.equal(disk().find(a => a.id === "alt").openai.requiresKey, true);
  assert.equal(disk().find(a => a.id === "glm").openai.requiresKey, undefined);
  assert.equal(profileHash(readAccountProfile(dir)), profileHash(profile));
  const second = open(t, [
    api("glm", "https://example.invalid", "glm-5.4"),
    api("local", "http://127.0.0.1:9001/v1", "chat", { brand: "moonshot" }),
    api("proxy", "https://proxy.invalid/foo", "chat", { brand: "moonshot" }),
  ], { keys: { proxy: { baseUrl: "https://proxy.invalid/foo", key: "fixture-proxy" } } }).store;
  assert.equal(second.get("local").builtin, undefined);
  assert.equal(second.get("local").enabled, true);
  assert.equal(second.get("proxy").builtin, "kimi");
  assert.equal(second.get("glm").builtin, undefined);
  assert.ok(second.all().some(a => a.builtin === "glm" && a.id !== "glm"));
});

test("an additional provider account created in the editor stays a separate removable agent after restart", t => {
  const { store } = open(t);
  store.upsert(api("extra", kimi, "kimi-k2.6", { brand: "moonshot" }), "demo-extra");
  store.loadProfile();
  assert.equal(store.get("extra").builtin, undefined);
  assert.equal(store.get("kimi")?.builtin, "kimi");
  store.remove("extra");
  assert.equal(store.get("extra"), undefined);
});
