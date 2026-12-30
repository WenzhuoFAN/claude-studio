import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { OAuth2Client } from "google-auth-library";
import { createAccountServer } from "../server.mjs";
import { listenForGoogleProof } from "../../desktop/src/main/googleLoopback.ts";

async function deviceService(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-device-test-"));
  const db = path.join(dir, "accounts.sqlite");
  const server = createAccountServer({ origin: "http://127.0.0.1", database: db, encryptionKey: randomBytes(32).toString("hex") }, {
    allowHttp: true, sendCode: async () => {}, verificationCode: () => "31415926",
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); rmSync(dir, { recursive: true, force: true }); });
  const host = "http://127.0.0.1:" + server.address().port;
  const request = token => async (route, data, method = "POST", extraHeaders = {}) => {
    const res = await fetch(host + "/v1/" + route, { method, headers: { "Content-Type": "application/json", ...extraHeaders, ...(token ? { Authorization: "Bearer " + token } : {}) },
      ...(data ? { body: Buffer.isBuffer(data) ? data : JSON.stringify(data) } : {}) });
    if (res.status === 204) return { status: 204 };
    if (res.headers.get("content-type") === "application/octet-stream") return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
    return { status: res.status, ...await res.json() };
  };
  const guest = request();
  async function login(email) {
    const { challenge } = await guest("auth/email/start", { email });
    const result = await guest("auth/email/finish", { challenge, code: "31415926" });
    assert.equal(result.status, 200);
    return request(result.token);
  }
  return { db, guest, login };
}

const deviceProfile = appearance => ({ schema: 1, settings: { appearance }, agents: [], keys: {}, avatars: {}, builtinKeys: {} });
const device = name => ({ deviceId: randomUUID(), name });

test("signed-in rows bind to saved profiles, never to names, headers or the most recent copy", async t => {
  const { login } = await deviceService(t);
  const here = await login("rows@example.test"), there = await login("rows@example.test");
  const a = device("Mac"), b = device("Mac");
  const headers = { "X-Studio-Device": Buffer.from(JSON.stringify({
    name: "同名电脑", platform: "darwin", version: "2.5.3", profileId: a.deviceId,
  })).toString("base64url") };
  const list = async api => (await api("devices", null, "GET", headers)).devices;
  assert.equal((await list(there))[0].profileId, undefined);
  await here("devices/profile", { ...a, profile: deviceProfile("classic"), baseRevision: 0 }, "PUT");
  await there("devices/open", b);
  assert.equal((await list(there))[0].profileId, undefined, "no copy target before first successful save");
  await there("devices/profile", { ...b, profile: deviceProfile("glass"), baseRevision: 0 }, "PUT");
  const [local, peer] = await list(here);
  assert.equal(local.name, peer.name);
  assert.equal(local.profileId, a.deviceId);
  assert.equal(peer.profileId, b.deviceId);
  assert.notEqual(peer.id, peer.profileId);
  const copy = { peerSessionId: peer.id, sourceId: b.deviceId, sourceRevision: 1, targetId: a.deviceId, targetRevision: 1 };
  assert.equal((await here("devices/copy", copy)).revision, 2);
  assert.deepEqual((await here("devices/open", a)).profile, deviceProfile("glass"));
  await here("devices/profile", { ...a, profile: deviceProfile("classic"), baseRevision: 2 }, "PUT");
  assert.equal((await here("devices/copy", { peerSessionId: peer.id,
    sourceId: a.deviceId, sourceRevision: 3, targetId: b.deviceId, targetRevision: 1 })).revision, 2);
  assert.deepEqual((await there("devices/open", b)).profile, deviceProfile("classic"));
  assert.equal((await list(here))[0].profileId, a.deviceId);
  assert.equal((await list(there))[0].profileId, b.deviceId);
});

test("device-row copies stop when the indicated login expires, is revoked or changes its saved profile", async t => {
  const { login, db } = await deviceService(t);
  const here = await login("peer@example.test"), there = await login("peer@example.test");
  const other = await login("other@example.test");
  const [a, b, c] = [device("A"), device("B"), device("C")];
  const list = async api => (await api("devices", null, "GET")).devices;
  for (const [api, d] of [[here,a], [there,b], [other,b]])
    await api("devices/profile", { ...d, profile: deviceProfile("classic"), baseRevision: 0 }, "PUT");
  const [local, peer] = await list(here);
  const copy = { sourceId: a.deviceId, sourceRevision: 1, targetId: b.deviceId, targetRevision: 1 };
  for (const peerSessionId of [local.id, (await list(other))[0].id])
    assert.equal((await here("devices/copy", { ...copy, peerSessionId })).status, 409);
  assert.equal((await here("devices/copy", { ...copy, peerSessionId: "" })).status, 400);
  await there("devices/profile", { ...c, profile: deviceProfile("glass"), baseRevision: 0 }, "PUT");
  const row = { ...copy, peerSessionId: peer.id };
  assert.equal((await here("devices/copy", row)).status, 409);
  assert.equal((await there("devices/open", { ...b, revision: 1 })).unchanged, true);
  assert.equal((await list(here))[1].profileId, b.deviceId);
  const expiring = await login("peer@example.test");
  await expiring("devices/open", b);
  const expiredId = (await list(expiring))[0].id;
  const raw = new DatabaseSync(db);
  raw.exec("UPDATE sessions SET expires=1 WHERE rowid=(SELECT max(rowid) FROM sessions)");
  raw.close();
  assert.equal((await here("devices/copy", { ...copy, peerSessionId: expiredId })).status, 409);
  await here("devices/revoke", { id: peer.id });
  assert.equal((await here("devices/copy", row)).status, 409);
  assert.equal((await here("devices/copy", copy)).revision, 2, "the separate saved-profile picker still works");
});

test("devices save independently, copy a single snapshot and retain their own names and revision histories", async t => {
  const { login, db } = await deviceService(t);
  const one = await login("work@example.test"), two = await login("work@example.test");
  const mac = device("家用 Mac"), pc = device("办公室 Windows"), third = device("实验机");
  const a = { ...deviceProfile("glass"), builtinKeys: { deepseek: "test-device-secret-514" } };
  const b = deviceProfile("classic");
  const opened = await one("devices/open", mac);
  assert.equal(opened.status, 200);
  assert.equal(opened.revision, 0);
  assert.deepEqual(opened.devices, []);
  assert.equal((await one("devices/profile", { ...mac, baseRevision: 0, profile: a }, "PUT")).revision, 1);
  assert.equal((await two("devices/open", pc)).profile, null);
  assert.equal((await two("devices/profile", { ...pc, baseRevision: 0, profile: b }, "PUT")).revision, 1);
  assert.equal((await two("devices/profile", { ...third, baseRevision: 0, profile: b }, "PUT")).revision, 1);
  const meta = await one("devices/open", { ...mac, revision: 1 });
  assert.equal(meta.unchanged, true);
  assert.equal(meta.profile, undefined);
  assert.equal(meta.devices.length, 3);
  for (const d of meta.devices) {
    assert.deepEqual(Object.keys(d).sort(), ["id", "name", "revision", "updatedAt"]);
    assert.ok(d.updatedAt > 0);
    assert.equal(d.revision, 1);
  }
  const renamed = await two("devices/name", { ...pc, name: "  我的工作站  " }, "PUT");
  assert.equal(renamed.devices.find(d => d.id === pc.deviceId).name, "我的工作站");
  assert.deepEqual((await one("devices/open", mac)).profile, a);
  assert.deepEqual((await two("devices/open", pc)).profile, b);
  const copy = { sourceId: mac.deviceId, targetId: pc.deviceId, sourceRevision: 1, targetRevision: 1 };
  const result = await one("devices/copy", copy);
  assert.equal(result.status, 200);
  assert.equal(result.revision, 2);
  assert.equal(result.profile, undefined);
  const target = await two("devices/open", { ...pc, revision: 1 });
  assert.deepEqual(target.profile, a);
  assert.equal(target.devices.find(d => d.id === pc.deviceId).name, "我的工作站");
  assert.equal((await one("devices/open", mac)).revision, 1);
  assert.equal((await one("devices/copy", copy)).status, 409);
  assert.equal((await two("devices/profile", { ...pc, baseRevision: 1, profile: b }, "PUT")).status, 409);
  assert.equal((await one("devices/profile", { ...mac, baseRevision: 1, profile: b }, "PUT")).revision, 2);
  assert.equal((await one("devices/copy", { ...copy, targetRevision: 2 })).status, 409);
  assert.deepEqual((await two("devices/open", pc)).profile, a);
  assert.deepEqual((await two("devices/open", third)).profile, b);
  assert.equal((await two("profile", null, "GET")).profile, null);
  for (const file of [db, db + "-wal"]) {
    const data = readFileSync(file);
    for (const secret of [mac.name, "我的工作站", a.builtinKeys.deepseek]) assert.ok(!data.includes(Buffer.from(secret)));
  }
});

test("device access is scoped to the authenticated account, including copies, renames and stale sessions", async t => {
  const { guest, login } = await deviceService(t);
  const alice = await login("a@example.test"), bob = await login("b@example.test");
  const a = device("A"), b = device("B");
  const copy = { sourceId: a.deviceId, targetId: b.deviceId, sourceRevision: 1, targetRevision: 1 };
  assert.equal((await guest("devices/open", a)).status, 401);
  assert.equal((await guest("devices/copy", copy)).status, 401);
  assert.equal((await alice("devices/profile", { ...a, profile: deviceProfile("glass"), baseRevision: 0 }, "PUT")).status, 200);
  assert.equal((await bob("devices/profile", { ...b, profile: deviceProfile("classic"), baseRevision: 0 }, "PUT")).status, 200);
  assert.deepEqual((await bob("devices/open", a)).devices.map(d => d.id), [b.deviceId]);
  assert.equal((await bob("devices/open", a)).profile, null);
  assert.equal((await alice("devices/copy", copy)).status, 404);
  assert.equal((await bob("devices/copy", copy)).status, 404);
  assert.equal((await alice("devices/name", b, "PUT")).status, 404);
  assert.equal((await alice("devices/copy", { ...copy, targetId: a.deviceId })).status, 400);
  assert.equal((await alice("devices/copy", { ...copy, sourceRevision: 0 })).status, 400);
  assert.equal((await alice("devices/open", { ...a, deviceId: "../bad" })).status, 400);
  assert.equal((await alice("devices/name", { ...a, name: "  " }, "PUT")).status, 400);
  assert.equal((await alice("devices/profile", { ...a, profile: {}, baseRevision: 1 }, "PUT")).status, 400);
  assert.deepEqual((await bob("devices/open", b)).profile, deviceProfile("classic"));
  await alice("auth/logout", {});
  assert.equal((await alice("devices/open", a)).status, 401);
});

test("upgrading preserves the old shared revision once per device and later saves cannot cross the version boundary", async t => {
  const { login } = await deviceService(t);
  const api = await login("old@example.test");
  const a = device("Mac"), b = device("PC"), c = device("新电脑");
  const original = deviceProfile("classic"), next = deviceProfile("glass");
  for (const baseRevision of [0, 1]) assert.equal((await api("profile", { profile: original, baseRevision }, "PUT")).status, 200);
  const first = await api("devices/open", a);
  assert.equal(first.revision, 2);
  assert.deepEqual(first.profile, original);
  assert.equal((await api("devices/open", { ...b, migrate: true, revision: 2 })).unchanged, true);
  assert.equal((await api("devices/open", c)).profile, null);
  assert.equal((await api("profile", { baseRevision: 2, profile: next }, "PUT")).revision, 3);
  assert.deepEqual((await api("devices/open", { ...a, migrate: true })).profile, original);
  assert.equal((await api("devices/profile", { ...a, profile: next, baseRevision: 2 }, "PUT")).revision, 3);
  assert.deepEqual((await api("devices/open", b)).profile, original);
  assert.equal((await api("profile", null, "GET")).revision, 3);
});

test("concurrent copies cannot overwrite the same target revision twice", async t => {
  const { login } = await deviceService(t);
  const api = await login("race@example.test");
  const source = device("来源"), target = device("目标");
  for (const d of [source, target]) {
    const profile = deviceProfile(d === source ? "classic" : "glass");
    assert.equal((await api("devices/profile", { ...d, profile, baseRevision: 0 }, "PUT")).revision, 1);
  }
  const copy = { sourceId: source.deviceId, sourceRevision: 1, targetId: target.deviceId, targetRevision: 1 };
  const results = await Promise.all([api("devices/copy", copy), api("devices/copy", copy)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const after = await api("devices/open", target);
  assert.equal(after.revision, 2);
  assert.deepEqual(after.profile, deviceProfile("classic"));
});

test("verified accounts, per-account encrypted profiles, optimistic updates, and revocation", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-account-test-"));
  const messages = new Map();
  const db = path.join(dir, "accounts.sqlite");
  // Existing installations have only the old users table and display name.
  const legacy = new DatabaseSync(db);
  legacy.exec("CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, google_sub TEXT UNIQUE, email_login INTEGER NOT NULL)");
  const legacyId = randomUUID();
  legacy.prepare("INSERT INTO users(id,email,name,email_login) VALUES(?,?,?,1)").run(legacyId,"a@example.com","原用户名");
  legacy.close();
  const server = createAccountServer({ origin: "http://127.0.0.1", database: db, encryptionKey: randomBytes(32).toString("hex") }, {
    allowHttp: true, sendCode: async (email, code) => messages.set(email, code),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); rmSync(dir, { recursive: true, force: true }); });
  const host = "http://127.0.0.1:" + server.address().port;
  for (const route of ["/", "/privacy"]) {
    const html = await (await fetch(host + route)).text();
    assert.match(html, /Starweave Studio<\/title>/);
    assert.match(html, /<img src="\/icon.png"/);
    assert.doesNotMatch(html, /Claude 的工作室/);
    if (route === "/privacy") for (const word of ["项目名称", "架构", "加密分块", "24 小时", "7 天", "停止同步"])
      assert.ok(html.includes(word), word);
  }
  const icon = await fetch(host + "/icon.png");
  assert.equal(icon.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await icon.arrayBuffer()), readFileSync(new URL("../icon.png", import.meta.url)));
  async function req(method, route, body, token) {
    const r = await fetch(host + route, { method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() };
  }
  async function login(email) {
    const { body: { challenge } } = await req("POST", "/v1/auth/email/start", { email });
    assert.ok(challenge);
    assert.equal((await req("POST", "/v1/auth/email/finish", { challenge, code: "invalid!" })).status, 401);
    const data = await req("POST", "/v1/auth/email/finish", { challenge, code: messages.get(email) });
    assert.equal(data.status, 200);
    assert.equal((await req("POST", "/v1/auth/email/finish", { challenge, code: messages.get(email) })).status, 401);
    return data.body;
  }
  const a = await login("a@example.com");
  const b = await login("b@example.com");
  assert.equal(a.user.id, legacyId);
  assert.equal(a.user.name, "原用户名");
  assert.notEqual(a.user.id, b.user.id);
  assert.equal((await req("GET", "/v1/profile")).status, 401);
  const profile = { schema: 1, settings: { appearance: "classic" }, agents: [{ id: "custom", name: "GLM", type: "openai", openai: { baseUrl: "https://api.example", model: "glm" } }], avatars: {}, keys: { custom: { baseUrl: "https://api.example", key: "fixture-secret-482"} }, builtinKeys: {} };
  assert.equal((await req("PUT", "/v1/profile", { baseRevision: 0, profile }, a.token)).body.revision, 1);
  assert.equal((await req("PUT", "/v1/profile", { baseRevision: 0, profile }, a.token)).status, 409);
  assert.deepEqual((await req("GET", "/v1/profile", undefined, a.token)).body.profile, profile);
  assert.equal((await req("GET", "/v1/profile", undefined, b.token)).body.profile, null);
  assert.equal((await req("PUT", "/v1/profile", { baseRevision: 0, profile: { ...profile, keys: { custom: { baseUrl: "https://other.example", key: "fixture" } } } }, b.token)).status, 400);
  const avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aLMsAAAAASUVORK5CYII=";
  const nickname = "自定义昵称 fixture-913";
  assert.equal((await req("PUT", "/v1/account", {name:nickname})).status,401);
  assert.equal((await req("PUT", "/v1/account", {name:" "},a.token)).status,400);
  assert.equal((await req("PUT", "/v1/account", {email:"other@example.com"},a.token)).status,400);
  assert.equal((await req("PUT", "/v1/account", {avatar:"data:image/svg+xml,<svg/>"},a.token)).status,400);
  const edited = await req("PUT", "/v1/account", {name:nickname,avatar}, a.token);
  assert.equal(edited.status,200);
  assert.deepEqual(edited.body.user,{id:a.user.id,email:a.user.email,name:nickname,avatar});
  assert.equal((await req("GET", "/v1/profile",undefined,b.token)).body.user.avatar,undefined);
  assert.equal((await req("GET", "/v1/profile?revision=1",undefined,a.token)).body.unchanged,true);
  const a2 = await login("a@example.com");
  assert.equal(a.user.id, a2.user.id);
  assert.equal(a2.user.name,nickname);
  assert.equal(a2.user.avatar,avatar);
  const renamed = await req("PUT","/v1/account",{name:"跨端新昵称"},a2.token);
  assert.equal(renamed.body.user.avatar,avatar);
  const synced = await req("GET","/v1/profile?revision=1",undefined,a.token);
  assert.equal(synced.body.user.name,"跨端新昵称");
  assert.equal(synced.body.user.avatar,avatar);
  assert.equal((await req("PUT","/v1/account",{avatar:null},a.token)).body.user.avatar,undefined);
  assert.equal((await req("GET","/v1/profile?revision=1",undefined,a2.token)).body.user.avatar,undefined);
  assert.deepEqual((await req("GET", "/v1/profile", undefined, a2.token)).body.profile, profile);
  const claudeProfile = {name:"Claude·审查",color:"#8967dd",role:"复杂项目审查",avatar};
  const withClaude = { ...profile, settings: { ...profile.settings, claudeProfile } };
  assert.equal((await req("PUT", "/v1/profile", {
    baseRevision:1, profile:{ ...withClaude, settings:{ ...withClaude.settings, claudeProfile:{ ...claudeProfile, avatar:"data:image/svg+xml,<svg/>" } } }, supportsClaudeProfile:true,
  }, a.token)).status,400);
  assert.equal((await req("PUT", "/v1/profile", {baseRevision:1,profile:withClaude,supportsClaudeProfile:true},a.token)).body.revision,2);
  assert.deepEqual((await req("GET", "/v1/profile", undefined, a2.token)).body.profile.settings.claudeProfile,claudeProfile);
  // A 2.0.2 client saves unrelated preferences without the new field.
  assert.equal((await req("PUT", "/v1/profile", {baseRevision:2,profile:{ ...profile,settings:{appearance:"glass"} }},a2.token)).body.revision,3);
  assert.deepEqual((await req("GET", "/v1/profile", undefined, a.token)).body.profile.settings,{appearance:"glass",claudeProfile});
  assert.equal((await req("PUT", "/v1/profile", {baseRevision:3,profile:{ ...profile,settings:{appearance:"glass",claudeProfile:null} },supportsClaudeProfile:true},a.token)).body.revision,4);
  assert.equal((await req("GET", "/v1/profile", undefined, a2.token)).body.profile.settings.claudeProfile,null);
  assert.equal((await req("POST", "/v1/auth/logout", {}, a.token)).status, 200);
  assert.equal((await req("GET", "/v1/profile", undefined, a.token)).status, 401);
  for (const file of [db, db + "-wal"]) {
    const data = readFileSync(file);
    assert.equal(data.includes(Buffer.from("fixture-secret-482")), false);
    assert.equal(data.includes(Buffer.from(a2.token)), false);
    assert.equal(data.includes(Buffer.from(nickname)), false);
    assert.equal(data.includes(Buffer.from(avatar)), false);
  }
});

test("devices are listed and signed out per account, sessions renew, and an account can be deleted", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-devices-test-"));
  const db = path.join(dir, "accounts.sqlite");
  const codes = new Map();
  const server = createAccountServer({ origin: "http://127.0.0.1", database: db, encryptionKey: randomBytes(32).toString("hex") }, {
    allowHttp: true, sendCode: async (email, code) => codes.set(email, code),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const raw = new DatabaseSync(db);
  t.after(async () => { raw.close(); server.close(); await once(server, "close"); rmSync(dir, { recursive: true, force: true }); });
  const device = value => ({ "X-Studio-Device": Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url") });
  async function req(method, route, body, token, headers = {}) {
    const r = await fetch("http://127.0.0.1:" + server.address().port + route, { method,
      headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() };
  }
  async function login(email, headers) {
    const { body: { challenge } } = await req("POST", "/v1/auth/email/start", { email });
    const wrong = await req("POST", "/v1/auth/email/finish", { challenge, code: "x" });
    assert.match(wrong.body.error, /还可以再试 4 次/);
    return (await req("POST", "/v1/auth/email/finish", { challenge, code: codes.get(email) }, undefined, headers)).body;
  }
  const mac = { name: "书房的 Mac", platform: "darwin", version: "2.5.0" };
  const a = await login("a@example.com", device(mac));
  const old = await login("a@example.com"); // a version that does not name its device
  const third = await login("a@example.com", device({ ...mac, name: "x".repeat(81) }));
  const b = await login("b@example.com", device(mac));
  assert.equal((await req("POST", "/v1/auth/email/start", { email: "a@example.com" })).body.error.replace(/\d+/, "N").startsWith("操作过于频繁，请"), true);
  assert.equal((await req("GET", "/v1/devices")).status, 401);
  let list = (await req("GET", "/v1/devices", undefined, a.token)).body.devices;
  assert.equal(list.length, 3);
  assert.deepEqual({ name: list[0].name, platform: list[0].platform, version: list[0].version, current: list[0].current }, { ...mac, current: true });
  assert.ok(list.slice(1).every(d => !d.current && d.name === undefined && d.seen > 0));
  // An update of the app shows up at once. Nonsense never replaces what is known.
  await req("GET", "/v1/profile", undefined, a.token, device({ ...mac, version: "2.6.0" }));
  await req("GET", "/v1/profile", undefined, a.token, device("[]"));
  list = (await req("GET", "/v1/devices", undefined, b.token)).body.devices;
  assert.equal(list.length, 1);
  assert.equal((await req("GET", "/v1/devices", undefined, a.token)).body.devices[0].version, "2.6.0");
  // Another account's device cannot be signed out
  await req("POST", "/v1/devices/revoke", { id: list[0].id }, a.token);
  assert.equal((await req("GET", "/v1/profile", undefined, b.token)).status, 200);
  assert.equal((await req("POST", "/v1/devices/revoke", { id: "x" }, a.token)).status, 400);
  // Sessions from before the device list have no details and get them on the next use, with a later expiry.
  raw.exec("DELETE FROM session_info");
  raw.prepare("UPDATE sessions SET expires=?").run(Date.now() + 60_000);
  list = (await req("GET", "/v1/devices", undefined, a.token, device(mac))).body.devices;
  assert.equal(list[0].name, mac.name);
  assert.ok(list.slice(1).every(d => d.seen === null));
  const life = raw.prepare("SELECT max(expires) AS m, min(expires) AS n FROM sessions").get();
  assert.ok(life.m > Date.now() + 89 * 86_400_000 && life.n < Date.now() + 61_000);
  list = (await req("POST", "/v1/devices/revoke", { others: true }, a.token)).body.devices;
  assert.deepEqual(list.map(d => d.current), [true]);
  for (const gone of [old, third]) assert.equal((await req("GET", "/v1/profile", undefined, gone.token)).status, 401);
  assert.equal((await req("GET", "/v1/profile", undefined, b.token)).status, 200);
  // Revoking a session stops access to saved device settings as well.
  const savedDevice = { deviceId: randomUUID(), name: "Mac" };
  assert.equal((await req("POST", "/v1/devices/open", savedDevice, old.token)).status, 401);
  // Deleting
  const profile = { schema: 1, settings: {}, agents: [], avatars: {}, keys: {}, builtinKeys: {} };
  assert.equal((await req("PUT", "/v1/profile", { baseRevision: 0, profile }, a.token)).status, 200);
  assert.deepEqual((await req("POST", "/v1/devices/open", savedDevice, a.token)).body.profile, profile);
  assert.equal((await req("POST", "/v1/account/delete", { email: "b@example.com" }, a.token)).status, 400);
  assert.equal((await req("POST", "/v1/account/delete", { email: " A@example.com " }, a.token)).status, 200);
  assert.equal((await req("GET", "/v1/profile", undefined, a.token)).status, 401);
  for (const table of ["profiles", "device_profiles", "account_identity", "sessions"])
    assert.equal(raw.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id=?`).get(a.user.id).n, 0);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM session_info").get().n, 1);
  assert.equal((await req("GET", "/v1/profile", undefined, b.token)).status, 200);
  assert.equal(readFileSync(db).includes(Buffer.from(mac.name)), false);
});

test("Google browser challenge requires cookie, random state and independent poll proof", async t => {
  const server = createAccountServer({ origin: "https://studio.example", database: ":memory:", encryptionKey: randomBytes(32).toString("hex"), googleClientId: "fixture", googleClientSecret: "fixture" });
  server.listen(0, "127.0.0.1");
  await once(server,"listening");
  t.after(async () => { server.close(); await once(server,"close"); });
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (url, body) => fetch(base+url, {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  // Older desktops and anyone omitting the return address are refused.
  for (const port of [undefined, "4000", 80, 70000, 4000.5]) assert.equal((await post("/v1/auth/google/start",{port})).status,426);
  const challenge = await (await post("/v1/auth/google/start",{port:45678})).json();
  assert.equal(new URL(challenge.url).origin, "https://studio.example");
  const browser = await fetch(base + new URL(challenge.url).pathname + new URL(challenge.url).search, { redirect:"manual" });
  assert.equal(browser.status,302);
  const loc = new URL(browser.headers.get("location"));
  assert.equal(loc.origin,"https://accounts.google.com");
  assert.equal(loc.searchParams.get("code_challenge_method"),"S256");
  assert.equal(loc.searchParams.get("scope"),"openid email profile");
  assert.match(browser.headers.get("set-cookie"),/HttpOnly; SameSite=Lax/);
  assert.equal((await fetch(base + "/auth/google/callback?state=" + loc.searchParams.get("state"))).status,400);
  assert.equal((await post("/v1/auth/google/poll",{challenge:challenge.challenge,pollSecret:"wrong"})).status,401);
  assert.equal((await post("/v1/auth/google/poll",{challenge:challenge.challenge,pollSecret:challenge.pollSecret})).status,202);
});

test("a Google session needs the proof that only the device with the browser receives", async t => {
  let nonce;
  t.mock.method(OAuth2Client.prototype, "getToken", async () => ({ tokens: { id_token: "fixture" } }));
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
    getPayload: () => ({ sub: "victim", email: "victim@gmail.com", email_verified: true, name: "Victim", nonce }),
  }));
  const server = createAccountServer({ origin: "https://studio.example", database: ":memory:", encryptionKey: randomBytes(32).toString("hex"), googleClientId: "fixture", googleClientSecret: "fixture" });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const local = await listenForGoogleProof();
  t.after(async () => { local.close(); server.close(); await once(server, "close"); });
  const base = "http://127.0.0.1:" + server.address().port;
  const post = async (route, body) => {
    const r = await fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  // Complete the Google part in the browser, stop before following the return redirect.
  async function browserLogin(port) {
    const { body: g } = await post("/v1/auth/google/start", { port });
    const start = await fetch(base + "/auth/google/start?challenge=" + g.challenge, { redirect: "manual" });
    const google = new URL(start.headers.get("location"));
    nonce = google.searchParams.get("nonce");
    const back = await fetch(base + "/auth/google/callback?code=fixture&state=" + google.searchParams.get("state"), {
      redirect: "manual", headers: { Cookie: start.headers.get("set-cookie").split(";")[0] },
    });
    assert.equal(back.status, 302);
    return { poll: { challenge: g.challenge, pollSecret: g.pollSecret }, back: back.headers.get("location") };
  }

  // A stranger started this login and has the poll secret, but the victim's browser has the proof.
  const phished = await browserLogin(local.port);
  assert.equal((await post("/v1/auth/google/poll", phished.poll)).status, 202);
  for (const proof of ["x".repeat(43), "", null, 1]) {
    const guess = await post("/v1/auth/google/poll", { ...phished.poll, proof });
    assert.equal(guess.status, 401);
    assert.equal(guess.body.token, undefined);
  }
  // The victim's own app is waiting for another login and ignores this return.
  local.expect("a".repeat(43));
  assert.equal((await fetch(phished.back)).status, 404);
  assert.equal(local.proof(), "");

  const own = await browserLogin(local.port);
  local.expect(own.poll.challenge);
  assert.equal(new URL(own.back).hostname, "127.0.0.1");
  assert.equal((await fetch(own.back.replace(/proof=.*/, "proof=bad"))).status, 404);
  assert.equal((await fetch(own.back)).status, 200);
  const done = await post("/v1/auth/google/poll", { ...own.poll, proof: local.proof() });
  assert.equal(done.status, 200);
  assert.equal(done.body.user.email, "victim@gmail.com");
  assert.equal((await fetch(base + "/v1/profile", { headers: { Authorization: "Bearer " + done.body.token } })).status, 200);
  assert.equal((await post("/v1/auth/google/poll", { ...own.poll, proof: local.proof() })).status, 401);
});

test("login mail uses the studio name and keeps the configured sender address", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-login-mail-"));
  const server = createAccountServer({
    origin: "http://127.0.0.1", database: path.join(dir, "accounts.sqlite"),
    encryptionKey: randomBytes(32).toString("hex"), resendKey: "fixture",
    mailFrom: "Claude Studio <login@example.test>",
  }, { allowHttp: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); rmSync(dir, { recursive: true, force: true }); });
  const localFetch = globalThis.fetch;
  let mail;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    mail = JSON.parse(init.body);
    return Response.json({ id: "fake" });
  });
  const response = await localFetch("http://127.0.0.1:" + server.address().port + "/v1/auth/email/start", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "test@example.test" }),
  });
  assert.equal(response.status, 200);
  assert.equal(mail.from, "Starweave Studio <login@example.test>");
  assert.equal(mail.subject, "Starweave Studio · 邮箱登录验证码");
  assert.match(mail.text, /Starweave Studio$/);
});

async function transferDevices(t) {
  const { login, db, guest } = await deviceService(t);
  async function desktop(name, platform, arch, email = "desk@example.test") {
    const call = await login(email);
    const profile = device(name);
    const headers = { "X-Studio-Device": Buffer.from(JSON.stringify({
      name, platform, version: "2.8.0", arch, systemVersion: "15.5", handoff: 1,
    })).toString("base64url") };
    assert.equal((await call("devices/profile", { ...profile, profile: deviceProfile("glass"), baseRevision: 0 }, "PUT", headers)).status, 200);
    const api = (action, data = {}) => call("handoffs/" + action, data, "POST", headers);
    const state = () => api("state", { git: true });
    const push = (id, index, data) => call("handoffs/push", data, "PUT", {
      ...headers, "Content-Type": "application/octet-stream", "X-Studio-Transfer": id, "X-Studio-Index": String(index),
    });
    const result = await state();
    assert.equal(result.status, 200, result.error);
    const session = result.devices.find(d => d.current);
    assert.equal(session.online, true);
    assert.equal(session.profileId, profile.deviceId);
    return { api, id: session.id, profile: profile.deviceId, state, call, push };
  }
  const a = await desktop("家里", "darwin", "arm64");
  const b = await desktop("单位", "win32", "x64");
  const c = await desktop("备用", "linux", "x64");
  const stranger = await desktop("他人", "win32", "x64", "outsider@example.test");
  const name = "计划书-测试-9876";
  const projectId = randomUUID(), id = randomUUID();
  const share = { projectId, name, revision: 0, modified: 12345 };
  const offer = { id, projectId, revision: 1, target: b.id, platform: "win32", arch: "x64",
    sourceKey: randomBytes(32).toString("base64url"), sha256: randomBytes(32).toString("hex"), bytes: 70,
    summary: { withCode: true, runs: 3, attachments: 7, localBytes: 222, workBytes: 444,
      git: true, longestPath: 20, links: 0, omitted: 0, tools: ["node"] } };
  const accept = { id, targetKey: randomBytes(32).toString("base64url") };
  return { a, b, c, stranger, guest, db, share, offer, accept, id, projectId };
}

test("only opted-in metadata syncs, scoped to one account, with a bound online target and encrypted names", async t => {
  const { a, b, c, stranger, guest, db, share, offer, id, projectId } = await transferDevices(t);
  assert.equal((await guest("handoffs/state", {})).status, 401);
  const start = await a.state();
  assert.deepEqual(start.projects, []);
  const win = start.devices.find(d => d.id === b.id);
  assert.deepEqual([win.platform, win.arch, win.systemVersion, win.handoff, win.git], ["win32", "x64", "15.5", 1, true]);
  assert.equal((await a.api("share", { ...share, folder: "/private" })).status, 400);
  assert.equal((await a.api("share", share)).status, 200);
  const p = (await b.state()).projects[0];
  assert.equal(p.name, share.name);
  assert.equal(p.owner, a.profile);
  assert.equal(p.revision, 1);
  assert.equal(p.id, projectId);
  assert.deepEqual((await stranger.state()).projects, []);
  assert.equal((await b.api("share", { ...share, revision: 1 })).status, 409);
  assert.equal((await a.api("share", { ...share, revision: 1, name: "换名" })).status, 200);
  assert.equal((await b.state()).projects[0].name, "换名");
  for (const patch of [{ target: stranger.id }, { target: a.id }, { platform: "linux" }, { arch: "arm64" }, { revision: 2 }])
    assert.equal((await a.api("offer", { ...offer, ...patch })).status, 409);
  assert.equal((await a.api("offer", { ...offer, summary: { ...offer.summary, title: "私密标题" } })).status, 400);
  assert.equal((await a.api("offer", offer)).status, 200);
  assert.equal((await a.api("offer", offer)).status, 200, "lost responses may be retried");
  assert.equal((await a.api("offer", { ...offer, id: randomUUID() })).status, 409);
  assert.deepEqual((await c.state()).jobs, []);
  assert.equal((await a.api("forget", { projectId, revision: 1 })).status, 409);
  for (const file of [db, db + "-wal"]) {
    const bytes = readFileSync(file);
    for (const text of [share.name, "换名", offer.sourceKey, offer.sha256]) assert.equal(bytes.includes(Buffer.from(text)), false);
  }
  assert.equal((await b.api("cancel", { id })).status, 200);
  assert.equal((await a.state()).jobs[0].status, "cancelled");
  assert.equal((await a.api("forget", { projectId, revision: 1 })).status, 200);
  assert.deepEqual((await b.state()).projects, []);
});

test("authenticated relay resumes at the receiver's durable cursor, then switches owner exactly once on receipt", async t => {
  const { a, b, c, stranger, share, offer, accept, id, db } = await transferDevices(t);
  const chunk = 2 * 1024 ** 2;
  offer.bytes += chunk;
  await a.api("share", share);
  assert.equal((await a.api("offer", offer)).status, 200);
  assert.equal((await b.state()).jobs[0].status, "offered");
  const first = randomBytes(chunk + 28), last = randomBytes(70 + 28);
  assert.equal((await a.push(id, 0, first)).status, 409, "nothing before consent");
  for (const peer of [a, c, stranger]) assert.notEqual((await peer.api("accept", accept)).status, 200);
  assert.equal((await b.api("accept", accept)).status, 200);
  assert.equal((await b.api("accept", { ...accept, targetKey: offer.sourceKey })).status, 409);
  assert.equal((await a.state()).jobs[0].targetKey, accept.targetKey);
  for (const peer of [b, c, stranger]) assert.notEqual((await peer.push(id, 1, last)).status, 200);
  assert.equal((await b.api("pull", { id, index: 1 })).status, 409);
  assert.equal((await a.push(id, 0, last)).status, 400);
  assert.equal((await a.push(id, 0, first)).next, 1);
  for (const peer of [a, c, stranger]) assert.notEqual((await peer.api("pull", { id, index: 0 })).status, 200);
  for (let i = 0; i < 2; i++) assert.deepEqual((await b.api("pull", { id, index: 0 })).bytes, first);
  assert.equal((await b.api("install", { id })).status, 409);
  assert.equal((await a.push(id, 1, last)).status, 200);
  assert.deepEqual((await b.api("pull", { id, index: 1 })).bytes, last);
  assert.equal((await a.state()).jobs[0].cursor, 1);
  assert.equal((await b.api("finish", { id })).status, 409);
  assert.equal((await b.api("install", { id })).status, 200);
  assert.equal((await a.api("cancel", { id })).status, 409, "cannot race with import commit");
  assert.equal((await a.state()).projects[0].owner, a.profile);
  assert.equal((await a.api("finish", { id })).status, 409);
  for (let i = 0; i < 2; i++) assert.equal((await b.api("finish", { id })).status, 200);
  const final = await a.state();
  assert.equal(final.jobs[0].status, "done");
  assert.equal(final.projects[0].owner, b.profile);
  assert.equal(final.projects[0].revision, 2);
  assert.equal((await a.api("share", { ...share, revision: 1 })).status, 409);
  assert.equal((await b.api("share", { ...share, revision: 2 })).status, 200);
  for (const file of [db, db + "-wal"]) assert.equal(readFileSync(file).includes(last), false);
});

test("logout, expiry or revocation kills the relay and account deletion removes its metadata", async t => {
  const { a, b, c, db, share, offer, accept, id } = await transferDevices(t);
  await a.api("share", share);
  await a.api("offer", offer);
  await b.api("accept", accept);
  await a.push(id, 0, randomBytes(98));
  await a.call("devices/revoke", { id: b.id });
  assert.equal((await b.api("pull", { id, index: 0 })).status, 401);
  const current = await a.state();
  assert.equal(current.jobs[0].status, "expired");
  assert.equal(current.projects[0].owner, a.profile);
  const second = { ...offer, id: randomUUID(), target: c.id, platform: "linux" };
  assert.equal((await a.api("offer", second)).status, 200);
  const raw = new DatabaseSync(db);
  raw.exec("UPDATE handoffs SET updated=1 WHERE status='offered'");
  assert.equal((await c.api("accept", { ...accept, id: second.id })).status, 409);
  assert.equal((await a.call("account/delete", { email: "desk@example.test" })).status, 200);
  for (const table of ["handoffs","shared_projects"]) assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM " + table).get().n, 0);
  raw.close();
});

test("a partial handoff releases its project after a device is rebound or an installation is revoked", async t => {
  const { a, b, c, share, offer, accept, id } = await transferDevices(t);
  await a.api("share", share);
  await a.api("offer", offer);
  await b.api("accept", accept);
  await a.push(id, 0, randomBytes(98));
  await b.api("pull", { id, index: 0 });
  assert.equal((await b.api("install", { id })).status, 200);
  await c.call("devices/revoke", { id: a.id });
  assert.equal((await b.api("install", { id })).status, 409);
  assert.equal((await b.api("finish", { id })).status, 409);
  const state = await b.state();
  assert.equal(state.jobs[0].status, "expired");
  assert.equal(state.projects[0].owner, a.profile);
  assert.equal(state.projects[0].ownerName, "家里", "an offline owner keeps a recognizable name");
  assert.equal(state.projects[0].revision, 1);
});

test("offline and old clients cannot be selected, rebinding never leaks another session's offers", async t => {
  const { a, b, c, share, offer } = await transferDevices(t);
  const old = { "X-Studio-Device": Buffer.from(JSON.stringify({ name: "旧版本", version: "2.7.3", platform: "win32" })).toString("base64url") };
  await a.api("share", share);
  await b.call("devices", null, "GET", old);
  assert.equal((await a.api("offer", offer)).status, 409);
  await b.state();
  assert.equal((await a.api("offer", offer)).status, 200);
  await b.call("devices/open", { deviceId: c.profile, name: "另一个绑定" });
  const changed = await b.state();
  assert.deepEqual(changed.jobs, []);
  assert.equal((await a.state()).jobs[0].status, "expired");
});
