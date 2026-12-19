import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createAccountServer } from "../server.mjs";

test("verified accounts, per-account encrypted profiles, optimistic updates, and revocation", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-account-test-"));
  const messages = new Map();
  const db = path.join(dir, "accounts.sqlite");
  const server = createAccountServer({ origin: "http://127.0.0.1", database: db, encryptionKey: randomBytes(32).toString("hex") }, {
    allowHttp: true, sendCode: async (email, code) => messages.set(email, code),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); rmSync(dir, { recursive: true, force: true }); });
  const host = "http://127.0.0.1:" + server.address().port;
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
  assert.notEqual(a.user.id, b.user.id);
  assert.equal((await req("GET", "/v1/profile")).status, 401);
  const profile = { schema: 1, settings: { appearance: "classic" }, agents: [{ id: "custom", name: "GLM", type: "openai", openai: { baseUrl: "https://api.example", model: "glm" } }], avatars: {}, keys: { custom: { baseUrl: "https://api.example", key: "fixture-secret-482"} }, builtinKeys: {} };
  assert.equal((await req("PUT", "/v1/profile", { baseRevision: 0, profile }, a.token)).body.revision, 1);
  assert.equal((await req("PUT", "/v1/profile", { baseRevision: 0, profile }, a.token)).status, 409);
  assert.deepEqual((await req("GET", "/v1/profile", undefined, a.token)).body.profile, profile);
  assert.equal((await req("GET", "/v1/profile", undefined, b.token)).body.profile, null);
  assert.equal((await req("PUT", "/v1/profile", { baseRevision: 0, profile: { ...profile, keys: { custom: { baseUrl: "https://other.example", key: "fixture" } } } }, b.token)).status, 400);
  const a2 = await login("a@example.com");
  assert.equal(a.user.id, a2.user.id);
  assert.deepEqual((await req("GET", "/v1/profile", undefined, a2.token)).body.profile, profile);
  assert.equal((await req("POST", "/v1/auth/logout", {}, a.token)).status, 200);
  assert.equal((await req("GET", "/v1/profile", undefined, a.token)).status, 401);
  for (const file of [db, db + "-wal"]) {
    const data = readFileSync(file);
    assert.equal(data.includes(Buffer.from("fixture-secret-482")), false);
    assert.equal(data.includes(Buffer.from(a2.token)), false);
  }
});

test("Google browser challenge requires cookie, random state and independent poll proof", async t => {
  const server = createAccountServer({ origin: "https://studio.example", database: ":memory:", encryptionKey: randomBytes(32).toString("hex"), googleClientId: "fixture", googleClientSecret: "fixture" });
  server.listen(0, "127.0.0.1");
  await once(server,"listening");
  t.after(async () => { server.close(); await once(server,"close"); });
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (url, body) => fetch(base+url, {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const challenge = await (await post("/v1/auth/google/start",{})).json();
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
