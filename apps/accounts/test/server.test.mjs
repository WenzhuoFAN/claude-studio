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
