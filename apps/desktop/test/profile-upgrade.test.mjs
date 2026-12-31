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
      if (s.endsWith("bridge/src/locate")) return fake('export const locateAgy=()=>"fake-agy",agyInstallPath=()=>"fake-agy",deepseekKey=()=>"fake-key"');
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
    const caps = JSON.parse(Buffer.from(opt.headers["X-Studio-Device"], "base64url").toString());
    assert.equal(caps.handoff, 1);
    assert.ok(caps.arch && caps.systemVersion && caps.version && caps.platform);
    const { deviceId } = JSON.parse(opt.body ?? "{}");
    const revision = otherDeviceChanged ? 4 : 3;
    const devices = [{ id: deviceId, name: "Mac", revision, updatedAt: 1234 }];
    if (opt.method === "PUT") {
      writes++;
      return Response.json({ revision: JSON.parse(opt.body).baseRevision + 1, devices });
    }
    return Response.json(
      otherDeviceChanged
        ? { user, revision: 4, profile: { ...profile, settings: { appearance: "classic" } }, devices }
        : { user, revision: 3, unchanged: true, devices },
    );
  });
  const history = app.dispatchDirectory ?? path.join(path.dirname(store.file), "dispatch");
  if (checkHistory) {
    fs.mkdirSync(history, { recursive: true });
    fs.writeFileSync(path.join(history, "dispatch-history.json"), "[]");
  }
  const result = await app.sync();
  assert.ok(result.deviceId && result.devices?.some(d => d.id === result.deviceId), "An upgraded session must be bound to its own device");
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

function savedDevice() {
  const user = { id: randomUUID(), email: "device@example.invalid", name: "Fixture" };
  const deviceId = randomUUID(), generation = randomUUID();
  const folder = path.join(tmp, "account-profiles", user.id, generation);
  const profile = { ...emptyProfile(), settings: { parallelTasks: 2 } };
  writeAccountProfile(folder, profile, { agentPaths: { codex: "/local/codex" } });
  const session = { user, generation, deviceId, encryptedToken: "fixture", profileFormat: 2, revision: 3, hash: profileHash(profile) };
  fs.writeFileSync(path.join(tmp, "account-session.json"), JSON.stringify(session));
  const devices = [
    { id: deviceId, name: "Mac", revision: 3, updatedAt: 1000 },
    { id: randomUUID(), name: "Windows", revision: 4, updatedAt: 2000 },
  ];
  const receive = { sourceId: devices[1].id, sourceRevision: 4, targetId: deviceId, targetRevision: 3 };
  return { app: new Accounts(), user, profile, folder, devices, receive };
}

test("设备行按有效的配置标识匹配，并在复制时提交选中的登录标识", async t => {
  const { app, user, devices } = savedDevice();
  const peerSessionId = "b".repeat(32);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/devices/open")) return Response.json({ user, revision: 3, devices, unchanged: true });
    if (url.endsWith("/devices")) return Response.json({ devices: [
      { id: "a".repeat(32), current: true, profileId: devices[0].id },
      { id: peerSessionId, name: "同名", profileId: devices[1].id },
      { id: "c".repeat(32), name: "同名", profileId: "bad" },
    ] });
    calls.push(JSON.parse(options.body));
    return Response.json({ revision: 5, devices: [devices[0], { ...devices[1], revision: 5 }] });
  });
  await app.sync();
  const rows = await app.devices();
  assert.deepEqual(rows.map(d => d.profileId), [devices[0].id, devices[1].id, undefined]);
  const copy = { sourceId: devices[0].id, sourceRevision: 3, targetId: devices[1].id, targetRevision: 4, peerSessionId };
  await assert.rejects(app.copySettings({ ...copy, peerSessionId: "bad" }), /登录设备/);
  await app.copySettings(copy);
  assert.deepEqual(calls, [copy]);
});

test("本机任务进行时不能手动覆盖，其他设备发来的设置等本机空闲后再应用", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { app, user, profile, folder, devices, receive } = savedDevice();
  let idle = false, applied = 0, incoming = false;
  app.attach(() => idle, () => { applied++; });
  t.mock.method(globalThis, "fetch", async () => Response.json(incoming ? {
    user, revision: 4, devices: [{ ...devices[0], revision: 4 }, devices[1]], profile: { ...profile, settings: { parallelTasks: 7 } },
  } : { user, revision: 3, devices, unchanged: true }));
  assert.equal((await app.sync()).sync, "synced");
  await assert.rejects(app.copySettings(receive), /任务/);
  incoming = true;
  assert.equal((await app.sync()).sync, "waiting");
  assert.equal(applied, 0);
  assert.equal(readAccountProfile(folder).settings.parallelTasks, 2);
  idle = true;
  const result = await app.sync();
  assert.equal(result.sync, "synced");
  assert.equal(result.deviceId, devices[0].id);
  assert.equal(applied, 1);
  const current = JSON.parse(fs.readFileSync(path.join(tmp, "account-session.json"), "utf8"));
  const settings = JSON.parse(fs.readFileSync(path.join(app.localDirectory, current.generation, "settings.json"), "utf8"));
  assert.equal(settings.parallelTasks, 7);
  assert.deepEqual(settings.agentPaths, { codex: "/local/codex" });
});

test("本机刚保存且尚未上传时双向复制都不能丢弃修改，也不能发送旧资料", async t => {
  const { app, user, folder, devices, receive } = savedDevice();
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return Response.json({ user, revision: 3, devices, unchanged: true });
  });
  assert.equal((await app.sync()).sync, "synced");
  fs.writeFileSync(path.join(folder, "settings.json"), JSON.stringify({ parallelTasks: 5 }));
  await assert.rejects(app.copySettings(receive), /尚未同步/);
  await assert.rejects(app.copySettings({ sourceId: devices[0].id, sourceRevision: 3, targetId: devices[1].id, targetRevision: 4 }), /尚未同步/);
  assert.equal(requests, 1);
  assert.equal(readAccountProfile(folder).settings.parallelTasks, 5);
});

test("旧服务器缺少设备接口时保留本机缓存，不能回退到共享配置", async t => {
  const { app, folder } = savedDevice();
  fs.writeFileSync(path.join(folder, "settings.json"), JSON.stringify({ parallelTasks: 5 }));
  const routes = [];
  t.mock.method(globalThis, "fetch", async url => {
    routes.push(new URL(url).pathname);
    return Response.json({ error: "接口不存在" }, { status: 404 });
  });
  const result = await app.sync();
  assert.equal(result.sync, "offline");
  assert.match(result.error, /更新账号服务/);
  assert.deepEqual(routes, ["/v1/devices/open"]);
  assert.equal(readAccountProfile(folder).settings.parallelTasks, 5);
});

test("只恢复了有效会话和设置缓存时，退出再登录仍能找到原设备", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { app, user, profile, devices } = savedDevice();
  t.mock.method(globalThis, "fetch", async (url, opt) => {
    if (url.endsWith("/auth/logout")) return Response.json({ ok: true });
    if (url.endsWith("/auth/email/finish")) return Response.json({ user, token: "x".repeat(43) });
    if (url.endsWith("/devices/open") && JSON.parse(opt.body).deviceId === devices[0].id)
      return Response.json({ user, revision: 3, devices, profile });
    return Response.json({ error: "Unknown device" }, { status: 400 });
  });
  assert.equal((await app.logout()).mode, "guest");
  const restored = await app.loginEmail("fixture", "12345678", false);
  assert.equal(restored.deviceId, devices[0].id);
  assert.equal(restored.sync, "synced");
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
  const local = { agentPaths: { codex: "/opt/codex" }, trayHintShown: true, autoUpdateTools: false, ownLogins: { claude: true } };
  fs.mkdirSync(folder);
  fs.writeFileSync(settings, JSON.stringify({ ...local, claudeModel: "opus" }));
  assert.deepEqual(readAccountProfile(folder).settings, { claudeModel: "opus" }, "Uploaded with the profile");
  writeAccountProfile(folder, { ...emptyProfile(), settings: { claudeModel: "sonnet" } }, deviceSettings(folder));
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), { claudeModel: "sonnet", ...local });
});
