// Real desktop packet streams and authenticated loopback relay. Interrupt both
// processes and the server after a durable checkpoint, including a torn tail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAccountServer } from "../server.mjs";
import { CHUNK, exchangeKey } from "../../desktop/src/main/handoffPackets.ts";
import { receiveParts, sendParts } from "../../desktop/src/main/handoffStream.ts";

async function digest(file) {
  const hash = createHash("sha256");
  for await (const b of createReadStream(file, { highWaterMark: CHUNK })) hash.update(b);
  return hash.digest("hex");
}

test("resume after relay restart and an interrupted disk write, verify every byte, then transfer back", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "studio-handoff-resume-"));
  const config = { origin: "http://127.0.0.1", database: path.join(root, "accounts.sqlite"), encryptionKey: randomBytes(32).toString("hex") };
  let server, base;
  async function start() {
    server = createAccountServer(config, { allowHttp: true, sendCode: async () => {}, verificationCode: () => "31415926" });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = config.origin + ":" + server.address().port + "/v1/";
  }
  async function stop() {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  t.after(async () => { if (server.listening) await stop(); await fs.rm(root, { recursive: true, force: true }); });
  await start();
  const src = path.join(root, "old"), dst = path.join(root, "new");
  const chunks = Math.max(4, Math.min(8192, Math.ceil((Number(process.env.STUDIO_HANDOFF_STRESS_MB) || 8) / 2)));
  const seed = randomBytes(CHUNK);
  const out = await fs.open(src, "wx", 0o600);
  for (let i = 0; i < chunks; i++) { seed.writeUInt32BE(i); await out.writeFile(seed); }
  await out.writeFile(Buffer.from("跨设备交接"));
  await out.close();
  const bytes = (await fs.stat(src)).size;
  const sha256 = await digest(src);
  async function session(platform, arch) {
    let token;
    const headers = { "X-Studio-Device": Buffer.from(JSON.stringify({ name: platform, version: "2.8.0", handoff: 1,
      platform, arch, systemVersion: "11.0" })).toString("base64url") };
    async function post(route, body, packet) {
      const response = await fetch(base + route, {
        method: packet || route === "devices/profile" ? "PUT" : "POST", headers: { ...headers, ...(token ? { Authorization: "Bearer " + token } : {}),
          ...(packet ? { "Content-Type": "application/octet-stream", "X-Studio-Transfer": packet.id, "X-Studio-Index": String(packet.index) } : { "Content-Type": "application/json" }) },
        body: packet ? packet.bytes : JSON.stringify(body),
      });
      if (!response.ok) throw new Error(route + " " + response.status + " " + await response.text());
      if (response.status === 204) return null;
      return route === "handoffs/pull" ? Buffer.from(await response.arrayBuffer()) : response.json();
    }
    const { challenge } = await post("auth/email/start", { email: "resume@example.test" });
    token = (await post("auth/email/finish", { challenge, code: "31415926" })).token;
    const deviceId = randomUUID();
    await post("devices/profile", { deviceId, name: platform, baseRevision: 0,
      profile: { schema: 1, settings: {}, agents: [], keys: {}, avatars: {}, builtinKeys: {} } });
    const call = (action, body, packet) => post("handoffs/" + action, body, packet);
    const state = () => call("state", { git: true });
    const id = (await state()).devices.find(d => d.current).id;
    return { call, id, state, deviceId, platform, arch };
  }
  const mac = await session("darwin", "arm64"), win = await session("win32", "x64");
  const projectId = randomUUID();
  await mac.call("share", { projectId, revision: 0, name: "测试", modified: 1 });
  const a = exchangeKey(), b = exchangeKey(), id = randomUUID();
  const offer = { id, projectId, target: win.id, revision: 1, platform: win.platform, arch: win.arch,
    bytes, sha256, sourceKey: a.publicKey,
    summary: { runs: 0, attachments: 0, links: 0, git: false, omitted: 0, tools: [], withCode: true, workBytes: bytes, localBytes: 0, longestPath: 5 } };
  await mac.call("offer", offer);
  await win.call("accept", { id, targetKey: b.publicKey });
  let job = (await mac.state()).jobs[0];
  // Stop with two full blocks acknowledged, the third durably on disk, and
  // some bytes of a partial fourth block. The server's queue is discarded.
  for (let attempt = 0; attempt <= 1; attempt++) {
    let pause = false;
    const uploaded = [];
    const time = Date.now();
    let last = -1;
    while (!pause) {
      const abort = new AbortController();
      const signal = abort.signal;
      const sent = sendParts({ job, file: src, secret: a.privateKey, signal, progress: () => {},
        call: (op, body, packet) => {
          if (packet) uploaded.push(packet.index);
          return mac.call(op, body, packet);
        } });
      try {
        const complete = await receiveParts({ job, file: dst, secret: b.privateKey, signal, progress: n => {
          if (chunks > 100 && n !== last && n % 10 === 0) {
            last = n;
            t.diagnostic("received " + n + "% in " + Math.round((Date.now() - time) / 1000) + "s");
          }
        }, call: async (op, data) => {
          if (!attempt && data.index === 3) { pause = true; throw new Error("interrupted"); }
          return win.call(op, data);
        } });
        pause = complete;
      } catch (e) { if (!pause || e.message !== "interrupted") throw e; }
      finally {
        abort.abort();
        await sent.catch(e => { if (e.name !== "AbortError") throw e; });
      }
      job = (await mac.state()).jobs[0];
    }
    if (!attempt) {
      assert.equal(job.cursor, 2);
      assert.equal((await fs.stat(dst)).size, 3 * CHUNK);
      await fs.appendFile(dst, seed.subarray(0, 499));
      await stop();
      await start();
      await win.state();
      job = (await mac.state()).jobs[0];
      assert.equal(job.cursor, 2);
    } else {
      assert.ok(uploaded.length && Math.min(...uploaded) >= 2, "never reupload durable bytes");
      assert.equal(job.cursor, chunks);
    }
  }
  assert.equal((await fs.stat(dst)).size, bytes);
  assert.equal(await digest(dst), sha256);
  await win.call("install", { id });
  await win.call("finish", { id });
  await mac.state();
  const back = { ...offer, id: randomUUID(), revision: 2, target: mac.id, platform: mac.platform, arch: mac.arch,
    sourceKey: exchangeKey().publicKey, bytes: 10 };
  await win.call("offer", back);
  assert.equal((await mac.state()).jobs[0].projectId, projectId);
  await mac.call("accept", { id: back.id, targetKey: exchangeKey().publicKey });
  await win.call("push", {}, { id: back.id, index: 0, bytes: randomBytes(38) });
  await mac.call("pull", { id: back.id, index: 0 });
  await mac.call("install", { id: back.id });
  await mac.call("finish", { id: back.id });
  const final = (await win.state()).projects[0];
  assert.equal(final.revision, 3);
  assert.equal(final.owner, mac.deviceId);
});
