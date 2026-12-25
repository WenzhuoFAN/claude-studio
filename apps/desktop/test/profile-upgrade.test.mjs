import { test, after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import os from "node:os";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-profile-audit-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const dir = new URL("../", import.meta.url);
const { transformWithOxc } = await import(new URL("node_modules/vite/dist/node/index.js", dir));
const main = new URL("src/main/", dir);
const accounts = new URL("accounts.ts", main);
const compiled = await transformWithOxc(fs.readFileSync(accounts, "utf8"), "accounts.ts", { target: "es2022" });
const fake = (source) => ({ url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true });
const hook = registerHooks({
  resolve(s, c, n) {
    if (c.parentURL?.startsWith(main.href)) {
      if (s === "electron") return fake("export const app={isPackaged:false,getVersion:()=>'0.0.0'},shell={}");
      if (s === "./paths") return fake("export const DATA=" + JSON.stringify(tmp));
      if (s === "./settings") return fake("export const DEFAULT_SETTINGS={}");
      if (s === "./secretstore") return fake('export const decryptSecret=()=>"x".repeat(43),encryptSecret=()=>"mock"');
      if (s.endsWith("bridge/src/locate")) return fake('export const locateAgy=()=>"fake-agy",agyInstallPath=()=>"fake-agy"');
      if (s.startsWith(".")) return { url: new URL(s + ".ts", c.parentURL).href, shortCircuit: true };
    }
    return n(s, c);
  },
  load(u, c, n) {
    if (u === accounts.href) return { shortCircuit: true, format: "module", source: compiled.code };
    return n(u, c);
  },
});
const { Accounts } = await import(accounts);
const { AgentStore, BUILTINS } = await import(new URL("agents.ts", main));
const { deviceSettings, emptyProfile, normalizeProfile, readAccountProfile, writeAccountProfile, profileHash } = await import(new URL("accountProfile.ts", main));
hook.deregister();
async function open(t, legacy, otherDeviceChanged, checkHistory = false) {
  const generation = randomUUID(),
    user = { id: randomUUID(), email: "local@example.invalid", name: "test" };
  const folder = path.join(tmp, "account-profiles", user.id, generation);
  const api = {
    type: "openai",
    id: "test-agent",
    color: "#5b7cff",
    name: "test",
    role: "test",
    enabled: true,
    canEdit: !legacy,
    canRun: !legacy,
    openai: { baseUrl: "https://api.example.invalid", model: "model", projectAccess: legacy ? "read" : "run" },
  };
  const profile = normalizeProfile({ ...emptyProfile(), agents: [...BUILTINS, api] });
  writeAccountProfile(folder, profile);
  fs.writeFileSync(
    path.join(tmp, "account-session.json"),
    JSON.stringify({ user, generation, encryptedToken: "local-placeholder", profileFormat: 2, revision: 3, hash: profileHash(profile) }),
  );
  const app = new Accounts();
  assert.equal(app.status().mode, "account");
  const store = new AgentStore();
  const watchedFile = store.file;
  t.after(() => fs.unwatchFile(watchedFile));
  const loaded = readAccountProfile(folder);
  const changes = Object.keys(api).filter((k) => JSON.stringify(loaded.agents.at(-1)[k]) !== JSON.stringify(profile.agents.at(-1)[k]));
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (url, opt) => {
    if (opt.method === "PUT") {
      writes++;
      return Response.json({ revision: JSON.parse(opt.body).baseRevision + 1 });
    }
    return Response.json(
      otherDeviceChanged
        ? { user, revision: 4, profile: { ...profile, settings: { appearance: "classic" } } }
        : { user, revision: 3, unchanged: true },
    );
  });
  const history = app.dispatchDirectory ?? path.join(path.dirname(store.file), "dispatch");
  if (checkHistory) {
    fs.mkdirSync(history, { recursive: true });
    fs.writeFileSync(path.join(history, "dispatch-history.json"), "[]");
  }
  const result = await app.sync();
  if (checkHistory) {
    const current = app.dispatchDirectory ?? path.join(path.dirname(store.file), "dispatch");
    assert.equal(current, history);
    assert.ok(fs.existsSync(path.join(current, "dispatch-history.json")));
    assert.equal(path.dirname(current), path.join(tmp, "account-profiles", user.id));
  }

  return { changes, writes, sync: result.sync };
}
test("E4 旧版只读 API 配置升级，仅加载应用不应触发云端回写", async (t) => {
  const r = await open(t, true, false);
  assert.equal(r.sync, "synced");
  assert.equal(r.writes, 0);
});
test("E5 同一旧配置升级时另一设备只改主题，本机未操作不应发生双端修改冲突", async (t) => {
  const r = await open(t, true, true);
  assert.equal(r.sync, "synced");
});
test("E6 默认运行权限的既有 API 记录升级，另一设备只改主题可以正常同步", async (t) => {
  const r = await open(t, false, true);
  assert.equal(r.sync, "synced");
  assert.equal(r.writes, 0);
});

test("同一账号接收云端设置后保留本机调度记录，不进入云端配置", async (t) => {
  const r = await open(t, false, true, true);
  assert.equal(r.writes, 0);
  assert.equal(r.sync, "synced");
});

test("GLM opt-out survives editing and profile sync, old profiles keep the same canonical fields", () => {
  const agent = {
    id: "glm",
    type: "openai",
    name: "GLM",
    color: "#5b7cff",
    role: "test",
    enabled: true,
    canEdit: true,
    canRun: true,
    defaultEffort: "low",
    openai: { baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "GLM-5.4", projectAccess: "run" },
  };
  const normalized = (a) => normalizeProfile({ ...emptyProfile(), agents: [...BUILTINS, a] }).agents.find((x) => x.id === "glm");
  assert.equal(Object.hasOwn(normalized(agent).openai, "autoGlmPacks"), false);
  const edited = normalized({ ...agent, openai: { ...agent.openai, autoGlmPacks: false } });
  assert.equal(edited.openai.autoGlmPacks, false);
  assert.equal(normalized(edited).openai.autoGlmPacks, false);
  assert.equal(normalized(edited).defaultEffort, "low");
  assert.equal(normalized({ ...agent, openai: { ...agent.openai, autoGlmPacks: true } }).openai.autoGlmPacks, undefined);
});

test("choices made for this computer stay here when a synced profile is applied", () => {
  const folder = path.join(tmp, "device"), settings = path.join(folder, "settings.json");
  const local = { agentPaths: { codex: "/opt/codex" }, trayHintShown: true, autoUpdateTools: false };
  fs.mkdirSync(folder);
  fs.writeFileSync(settings, JSON.stringify({ ...local, claudeModel: "opus" }));
  assert.deepEqual(readAccountProfile(folder).settings, { claudeModel: "opus" }, "Uploaded with the profile");
  writeAccountProfile(folder, { ...emptyProfile(), settings: { claudeModel: "sonnet" } }, deviceSettings(folder));
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), { claudeModel: "sonnet", ...local });
});
