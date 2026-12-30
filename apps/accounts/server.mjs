import { createHandoffs } from "./handoffs.mjs";
import { createServer } from "node:http";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { OAuth2Client } from "google-auth-library";

const APP_NAME = "Starweave Studio";
const icon = readFileSync(new URL("./icon.png", import.meta.url));
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SESSION_LIFE = 90 * DAY; // since the last use, not since the login
const MAX_PROFILE = 12 * 1024 * 1024;
const MAX_DEVICES = 64;
const token = () => randomBytes(32).toString("base64url");
const digest = value => createHash("sha256").update(value).digest("hex");
function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const cleanEmail = value => {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/.test(email)) throw new HttpError(400, "请输入有效的邮箱地址");
  // Gmail delivers dotted names and + aliases to the same account.
  const [name, host] = email.split("@");
  return host === "gmail.com" || host === "googlemail.com" ? name.split("+")[0].replaceAll(".", "") + "@gmail.com" : email;
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function jsonBody(req, limit = 64 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "需要 JSON 请求");
  if (Number(req.headers["content-length"]) > limit) throw new HttpError(413, "请求过大");
  let size = 0;
  const buffers = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "请求过大");
    buffers.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(buffers).toString("utf8"));
    if (!isRecord(value)) throw new Error();
    return value;
  } catch {
    throw new HttpError(400, "请求格式错误");
  }
}

function openDb(filename) {
  if (filename !== ":memory:") mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  if (filename !== ":memory:") chmodSync(filename, 0o600);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, google_sub TEXT UNIQUE, email_login INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS email_identity ON users(email) WHERE email_login=1;
    CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS profiles (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, revision INTEGER NOT NULL, cipher TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS device_profiles (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, device_id TEXT NOT NULL,
      label TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, cipher TEXT NOT NULL,
      PRIMARY KEY(user_id, device_id)
    );
    CREATE TABLE IF NOT EXISTS account_identity (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, cipher TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_info (
      hash TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE, cipher TEXT NOT NULL, created INTEGER, seen INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rates (
      key TEXT NOT NULL, bucket INTEGER NOT NULL, hits INTEGER NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(key,bucket)
    );
  `);
  return db;
}

function crypt(key, user, revision, profile) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(user + ":" + revision));
  const body = Buffer.concat([cipher.update(JSON.stringify(profile)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

function decrypt(key, user, revision, value) {
  const bytes = Buffer.from(value, "base64");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(Buffer.from(user + ":" + revision));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8"));
}

function validateProfile(profile) {
  if (!isRecord(profile) || profile.schema !== 1 || !Array.isArray(profile.agents) || profile.agents.length > 80 ||
      !isRecord(profile.settings) || !isRecord(profile.avatars) || !isRecord(profile.keys) ||
      !isRecord(profile.builtinKeys)) throw new HttpError(400, "同步配置格式无效");
  const claude = profile.settings.claudeProfile;
  if (claude != null && (!isRecord(claude) || typeof claude.name !== "string" || !claude.name.trim() || claude.name.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(claude.name) || typeof claude.role !== "string" || claude.role.length > 10_000 ||
      typeof claude.color !== "string" || !/^#[0-9a-f]{6}$/i.test(claude.color) ||
      (claude.avatar != null && !validIdentityAvatar(claude.avatar)))) throw new HttpError(400, "Claude 资料格式无效");
  const ids = new Set();
  for (const a of profile.agents) {
    if (!isRecord(a) || typeof a.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(a.id) ||
        a.id === "claude" || ids.has(a.id) || typeof a.name !== "string" || a.name.length > 200 ||
        !["builtin", "openai", "cli"].includes(a.type)) throw new HttpError(400, "智能体格式无效");
    if (a.logo != null && (typeof a.logo !== "string" || a.logo.length > 180_000 ||
        !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(a.logo))) throw new HttpError(400, "Logo 格式无效");
    ids.add(a.id);
  }
  for (const [id, value] of Object.entries(profile.avatars)) {
    if (!ids.has(id) || typeof value !== "string" || value.length > 900_000 ||
        !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value)) throw new HttpError(400, "头像格式无效");
  }
  for (const [id, entry] of Object.entries(profile.keys)) {
    if (!ids.has(id) || !isRecord(entry) || typeof entry.baseUrl !== "string" ||
        typeof entry.key !== "string" || entry.key.length > 8192 || !entry.key || /\s/.test(entry.key) ||
        !profile.agents.some(a => a.id === id && a.type === "openai" && a.openai?.baseUrl === entry.baseUrl))
      throw new HttpError(400, "API Key 与智能体接口不匹配");
  }
  for (const [id, value] of Object.entries(profile.builtinKeys)) {
    if (id !== "deepseek" || typeof value !== "string" || !value || value.length > 8192 || /\s/.test(value))
      throw new HttpError(400, "内置智能体 Key 格式无效");
  }
  if (Buffer.byteLength(JSON.stringify(profile)) > MAX_PROFILE) throw new HttpError(413, "同步资料过大");
}

/** What a desktop says about itself, for the list of signed-in devices. Older versions send nothing. */
function deviceOf(req) {
  const header = req.headers["x-studio-device"];
  if (typeof header !== "string" || header.length > 800 || !/^[A-Za-z0-9_-]+$/.test(header)) return null;
  try {
    const { name, platform, version, systemVersion, arch, handoff } = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
    if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name) ||
        !["darwin", "win32", "linux"].includes(platform) || typeof version !== "string" || !/^[\w.+-]{1,30}$/.test(version)) return null;
    return { name: name.trim(), platform, version,
      ...(["arm64", "x64", "ia32", "arm"].includes(arch) ? { arch } : {}),
      ...(typeof systemVersion === "string" && /^[a-zA-Z0-9.+_-]{1,64}$/.test(systemVersion) ? { systemVersion } : {}),
      ...(handoff === 1 ? { handoff: 1 } : {}),
    };
  } catch { return null; }
}

const validIdentityAvatar = value => {
  if (typeof value !== "string" || value.length > 900_000 || !/^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(value)) return false;
  const bytes = Buffer.from(value.slice("data:image/png;base64,".length), "base64");
  return bytes.length >= 24 && bytes.toString("ascii", 12, 16) === "IHDR" &&
    bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(16) <= 512 &&
    bytes.readUInt32BE(20) > 0 && bytes.readUInt32BE(20) <= 512;
};
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const deviceRoutes = new Set(["POST /v1/devices/open", "PUT /v1/devices/profile", "PUT /v1/devices/name", "POST /v1/devices/copy"]);
function checkDeviceId(id) {
  if (typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new HttpError(400, "设备标识无效");
}
function deviceName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 48 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name)) throw new HttpError(400, "设备名称须为 1 至 48 个字符");
  return name;
}

function html(title, content) {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · ${APP_NAME}</title><link rel="icon" href="/icon.png">
<style>body{font:16px/1.7 system-ui,sans-serif;background:#111318;color:#e7e8ee;max-width:680px;padding:48px 24px;margin:auto}
header{display:flex;gap:8px;align-items:center;font-weight:600}h1{font-size:26px}a{color:#a9c3ff}
main{padding:26px;background:#20232a;border:1px solid #383c46;border-radius:16px}p{overflow-wrap:anywhere}</style>
<main><header><img src="/icon.png" width="32" height="32" alt="">${APP_NAME}</header><h1>${escapeHtml(title)}</h1>${content}</main></html>`;
}

async function resendCode(config, email, code) {
  if (!config.resendKey || !config.mailFrom) throw new HttpError(503, "邮件服务暂不可用，请稍后重试或使用 Google 登录");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { Authorization: "Bearer " + config.resendKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: config.mailFrom.replace(/^"?(?:Claude Studio|Claude 的工作室)"?(?=\s*<)/, APP_NAME),
      to: [email], subject: `${APP_NAME} · 邮箱登录验证码`,
      text: `你的登录验证码为 ${code}，10 分钟内有效。请在工作室应用内输入。若非本人操作，请忽略此邮件。\n${APP_NAME}`,
    }),
  });
  if (!response.ok) throw new HttpError(503, "验证码发送失败，请稍后重试");
}

export function createAccountServer(config, test = {}) {
  if (!/^[a-f0-9]{64}$/i.test(config.encryptionKey)) throw new Error("A 32 byte encryption key is required");
  const origin = new URL(config.origin);
  if (origin.protocol !== "https:" && !test.allowHttp) throw new Error("HTTPS public origin required");
  if (origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password) throw new Error("Invalid public origin");
  const key = Buffer.from(config.encryptionKey, "hex");
  const db = openDb(config.database);
  const google = config.googleClientId && config.googleClientSecret
    ? new OAuth2Client(config.googleClientId, config.googleClientSecret, origin.origin + "/auth/google/callback") : null;
  const sendCode = test.sendCode ?? ((email, code) => resendCode(config, email, code));
  const emailChallenges = new Map();
  const googleChallenges = new Map();

  function rate(name, identity, period, max) {
    const time = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM rates WHERE expires < ?").run(time);
      const k = digest(name + ":" + identity);
      const bucket = Math.floor(time / period);
      const row = db.prepare("SELECT hits FROM rates WHERE key=? AND bucket=?").get(k, bucket);
      if ((row?.hits ?? 0) >= max) {
        const minutes = Math.ceil(((bucket + 1) * period - time) / MINUTE);
        throw new HttpError(429, `操作过于频繁，请${minutes > 90 ? "明天" : minutes > 1 ? ` ${minutes} 分钟后` : "一分钟后"}再试`);
      }
      db.prepare("INSERT INTO rates(key,bucket,hits,expires) VALUES(?,?,1,?) ON CONFLICT(key,bucket) DO UPDATE SET hits=hits+1")
        .run(k, bucket, (bucket + 1) * period);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function prune(map) {
    for (const [id, challenge] of map) if (challenge.expires <= Date.now()) map.delete(id);
    if (map.size >= 10_000) throw new HttpError(503, "登录请求过多，请稍后重试");
  }

  const byId = id => db.prepare("SELECT * FROM users WHERE id=?").get(id);
  const byEmail = email => db.prepare("SELECT * FROM users WHERE email=? AND email_login=1").get(email);
  function identity(user) {
    const row = db.prepare("SELECT cipher FROM account_identity WHERE user_id=?").get(user.id);
    return row ? decrypt(key, user.id, "identity", row.cipher) : { name: user.name };
  }
  function publicUser(user) {
    const { name, avatar } = identity(user);
    return { id: user.id, email: user.email, name, ...(avatar ? { avatar } : {}) };
  }
  function updateIdentity(user, patch) {
    const rename = Object.hasOwn(patch, "name"), changeAvatar = Object.hasOwn(patch, "avatar");
    if ((!rename && !changeAvatar) || Object.keys(patch).some(k => k !== "name" && k !== "avatar"))
      throw new HttpError(400, "请选择要修改的账号资料");
    const name = rename && typeof patch.name === "string" ? patch.name.trim() : "";
    if (rename && (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name))) throw new HttpError(400, "用户名须为 1 至 80 个字符");
    if (changeAvatar && patch.avatar !== null && !validIdentityAvatar(patch.avatar)) throw new HttpError(400, "头像必须为有效的 PNG 图片");
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = identity(byId(user.id));
      const next = { name: rename ? name : current.name, avatar: changeAvatar ? patch.avatar : current.avatar };
      db.prepare("INSERT INTO account_identity(user_id,cipher) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET cipher=excluded.cipher")
        .run(user.id, crypt(key, user.id, "identity", next));
      db.exec("COMMIT");
      return { id: user.id, email: user.email, name: next.name, ...(next.avatar ? { avatar: next.avatar } : {}) };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function emailUser(email) {
    const existing = byEmail(email);
    if (existing) return existing;
    const id = randomUUID();
    db.prepare("INSERT INTO users(id,email,name,email_login) VALUES(?,?,?,1)").run(id, email, email.split("@")[0]);
    return byId(id);
  }

  function googleUser(claims) {
    if (!claims?.sub || claims.email_verified !== true || !claims.email) throw new HttpError(401, "Google 未验证账号邮箱");
    const email = cleanEmail(claims.email);
    const existing = db.prepare("SELECT * FROM users WHERE google_sub=?").get(claims.sub);
    if (existing) return existing;
    // Only link an email identity when Google is the authoritative mailbox provider.
    const authoritative = email.endsWith("@gmail.com");
    const account = authoritative ? byEmail(email) : undefined;
    if (account?.google_sub) throw new HttpError(409, "该邮箱已绑定其他 Google 账号");
    if (account) {
      db.prepare("UPDATE users SET google_sub=?,name=? WHERE id=?").run(claims.sub, String(claims.name || account.name).slice(0, 200), account.id);
      return byId(account.id);
    }
    const id = randomUUID();
    db.prepare("INSERT INTO users(id,email,name,google_sub,email_login) VALUES(?,?,?,?,?)")
      .run(id, email, String(claims.name || email.split("@")[0]).slice(0, 200), claims.sub, Number(authoritative));
    return byId(id);
  }

  const sessionContext = hash => "session:" + hash;
  function newSession(user, req) {
    const secret = token(), hash = digest(secret), now = Date.now();
    db.prepare("DELETE FROM sessions WHERE expires < ?").run(now);
    db.prepare("INSERT INTO sessions(hash,user_id,expires) VALUES(?,?,?)").run(hash, user.id, now + SESSION_LIFE);
    db.prepare("INSERT INTO session_info(hash,cipher,created,seen) VALUES(?,?,?,?)")
      .run(hash, crypt(key, user.id, sessionContext(hash), deviceOf(req)), now, now);
    return { user: publicUser(user), token: secret };
  }

  /** A device in use stays signed in: every use, noted at most once in five minutes, moves the expiry. */
  function touch(user, hash, req, binding) {
    const now = Date.now();
    const row = db.prepare("SELECT cipher,seen FROM session_info WHERE hash=?").get(hash);
    const saved = row ? decrypt(key, user.id, sessionContext(hash), row.cipher) : null;
    // The session ID changes on login. Only a successful open/save can link
    // it to a durable profile. Host names and client headers are not unique.
    const info = deviceOf(req) ?? saved;
    const profileId = binding === undefined ? saved?.profileId : binding;
    const device = info || profileId ? { ...info, profileId: profileId ?? undefined } : null;
    if (row && now - row.seen < 5 * MINUTE && JSON.stringify(device) === JSON.stringify(saved)) return;
    db.prepare("INSERT INTO session_info(hash,cipher,created,seen) VALUES(?,?,NULL,?) ON CONFLICT(hash) DO UPDATE SET cipher=excluded.cipher,seen=excluded.seen")
      .run(hash, crypt(key, user.id, sessionContext(hash), device), now);
    db.prepare("UPDATE sessions SET expires=? WHERE hash=?").run(now + SESSION_LIFE, hash);
  }

  function authenticate(req) {
    const secret = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    const session = secret && db.prepare("SELECT user_id FROM sessions WHERE hash=? AND expires > ?").get(digest(secret), Date.now());
    if (!session) throw new HttpError(401, "登录已失效，请重新登录");
    return { user: byId(session.user_id), hash: digest(secret) };
  }

  const deviceId = hash => digest("device:" + hash).slice(0, 32);
  function devices(user, current) {
    return db.prepare(`SELECT s.hash,i.cipher,i.created,i.seen FROM sessions s LEFT JOIN session_info i ON i.hash=s.hash
      WHERE s.user_id=? AND s.expires>? ORDER BY s.hash=? DESC, i.seen DESC`).all(user.id, Date.now(), current).map(row => ({
      id: deviceId(row.hash), current: row.hash === current, created: row.created ?? null, seen: row.seen ?? null,
      ...(row.cipher ? decrypt(key, user.id, sessionContext(row.hash), row.cipher) : null),
    }));
  }

  function readProfile(user) {
    const row = db.prepare("SELECT revision,cipher FROM profiles WHERE user_id=?").get(user.id);
    return row ? { revision: row.revision, profile: decrypt(key, user.id, row.revision, row.cipher) } : { revision: 0, profile: null };
  }

  // Device labels are encrypted separately so polling can list the devices
  // without reading any of the other devices' settings or credentials.
  function profileDevices(userId) {
    return db.prepare("SELECT device_id,label,revision,updated_at FROM device_profiles WHERE user_id=? ORDER BY updated_at DESC,device_id")
      .all(userId).map(row => ({
        id: row.device_id, name: decrypt(key, userId + ":" + row.device_id, "name", row.label),
        revision: row.revision, updatedAt: row.updated_at,
      }));
  }

  function deviceRequest(user, hash, route, body) {
    const owner = user.id;
    const revisionOf = id => db.prepare("SELECT revision FROM device_profiles WHERE user_id=? AND device_id=?").get(owner, id)?.revision ?? 0;
    const label = id => crypt(key, owner + ":" + id, "name", deviceName(body.name));
    function read(id, revision) {
      const { cipher } = db.prepare("SELECT cipher FROM device_profiles WHERE user_id=? AND device_id=?").get(owner, id);
      return decrypt(key, owner + ":" + id, revision, cipher);
    }
    function save(id, revision, profile, create) {
      const cipher = crypt(key, owner + ":" + id, revision, profile);
      if (create) {
        if (db.prepare("SELECT COUNT(*) AS count FROM device_profiles WHERE user_id=?").get(owner).count >= MAX_DEVICES)
          throw new HttpError(422, "此账号保存的设备已达上限，请联系管理员");
        db.prepare("INSERT INTO device_profiles(user_id,device_id,label,revision,updated_at,cipher) VALUES(?,?,?,?,?,?)")
          .run(owner, id, label(id), revision, Date.now(), cipher);
      } else {
        db.prepare("UPDATE device_profiles SET revision=?,updated_at=?,cipher=? WHERE user_id=? AND device_id=?")
          .run(revision, Date.now(), cipher, owner, id);
      }
    }
    if (route === "POST /v1/devices/copy") {
      const { sourceId, targetId, sourceRevision, targetRevision, peerSessionId } = body;
      checkDeviceId(sourceId);
      checkDeviceId(targetId);
      if (sourceId === targetId || ![sourceRevision, targetRevision].every(n => Number.isSafeInteger(n) && n > 0))
        throw new HttpError(400, "请选择两台不同的设备和有效的配置版本");
      // Row shortcuts refer to a particular sign-in. The general picker
      // intentionally also supports saved profiles that are signed out.
      if (peerSessionId !== undefined) {
        if (typeof peerSessionId !== "string" || !/^[a-f0-9]{32}$/.test(peerSessionId))
          throw new HttpError(400, "请选择已登录的设备");
        const sessions = devices(user, hash);
        const local = sessions.find(d => d.current)?.profileId;
        const peer = sessions.find(d => !d.current && d.id === peerSessionId)?.profileId;
        if (!((sourceId === local && targetId === peer) || (sourceId === peer && targetId === local)))
          throw new HttpError(409, "登录设备已变化，请刷新设备列表后重新确认");
      }
      const source = revisionOf(sourceId), target = revisionOf(targetId);
      if (!source || !target) throw new HttpError(404, "找不到所选设备");
      if (source !== sourceRevision || target !== targetRevision)
        throw new HttpError(409, "设备设置已更新，请刷新后重新确认同步方向");
      // Re-encrypt under the destination's own identity and next revision.
      save(targetId, target + 1, read(sourceId, source), false);
      return { revision: target + 1 };
    }
    const { deviceId: id, baseRevision, profile } = body;
    checkDeviceId(id);
    let current = revisionOf(id);
    if (route === "POST /v1/devices/open") {
      // Keep the old /v1/profile untouched for older clients. Upgrading a
      // cached session must preserve its revision to detect offline edits.
      if (!current && (body.migrate === true || !db.prepare("SELECT 1 FROM device_profiles WHERE user_id=? LIMIT 1").get(owner))) {
        const legacy = readProfile(user);
        if (legacy.profile) {
          current = legacy.revision;
          save(id, current, legacy.profile, true);
        }
      }
      const data = current && body.revision === current ? { unchanged: true } : { profile: current ? read(id, current) : null };
      return { user: publicUser(user), revision: current, ...data };
    }
    if (route === "PUT /v1/devices/name") {
      if (!current) throw new HttpError(404, "找不到所选设备");
      db.prepare("UPDATE device_profiles SET label=? WHERE user_id=? AND device_id=?").run(label(id), owner, id);
      return {};
    }
    if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) throw new HttpError(400, "版本号无效");
    if (baseRevision !== current) throw new HttpError(409, "本机的云端设置已更新，请重新同步");
    validateProfile(profile);
    save(id, current + 1, profile, !current);
    return { revision: current + 1 };
  }

  function respond(res, status, value) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(value));
  }

  function page(res, status, title, content) {
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html(title, content));
  }

  const handoffs = createHandoffs({
    db, authenticate, devices, profileDevices, deviceId, touch, respond, jsonBody, HttpError,
    seal: (uid, label, data) => crypt(key, uid, label, data),
    unseal: (uid, label, cipher) => decrypt(key, uid, label, cipher),
  });
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    try {
      const url = new URL(req.url, origin.origin);
      const route = req.method + " " + url.pathname;
      if (route === "GET /icon.png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        return res.end(icon);
      }
      const ip = String(req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "").slice(0, 100);
      // The service is bound to loopback and exposed only through its dedicated tunnel.
      if (route === "GET /health" || route === "GET /v1/status")
        return respond(res, 200, { ok: true, google: !!google, email: !!(config.resendKey && config.mailFrom) || !!test.sendCode });
      if (route === "GET /") return page(res, 200, "账号与同步", '<p>每台设备可单独保存智能体、API 接入信息和工作组设置，也可以从另一台设备复制设置。你可以选择同步项目基本信息，在两台在线设备之间加密交接项目。请从桌面应用登录。</p><p><a href="https://github.com/WenzhuoFAN/claude-studio/releases">下载工作室</a> · <a href="/privacy">隐私政策</a></p>');
      if (route === "GET /privacy") return page(res, 200, "隐私政策",
        '<p>工作室账号服务使用你的邮箱或 Google 账号标识完成登录。Google 登录只请求基本身份、邮箱和个人资料。</p><p>你登录并同步后，服务器保存账号昵称和头像，按设备保存智能体、头像、工作组、应用偏好和已保存的 API Key。新版应用使用随机生成的设备标识。服务器还记录设备设置的名称、版本和更新时间，以及已登录设备的名称、操作系统及版本、处理器架构、工作室版本、交接格式、登录时间和最近使用时间。交接时还会确认设备在线状态和 Git 可用性。手动复制设置也会复制已保存的 API Key。</p><p>同步使用 HTTPS 传输。自定义昵称、头像、设备名称和配置在服务端加密存储，仅通过你自己的已认证账号读取。服务由工作室维护者的 Mac 运行。Cloudflare 提供 HTTPS 转接，Resend 投递邮箱验证码。</p><p>在「控制中心 → 项目文件夹」勾选「在我的设备上显示」或发起转移后，账号会记录项目标识、项目名称、工作设备、交接版本和更新时间。项目名称加密保存。可随时在项目列表停止同步，清除这项记录。工作区路径保存在本机。</p><p>发起转移时，服务会记录双方设备、进度、时间和交接编号，并加密保存交接摘要，包括对话和附件数量、大小、所需工具类别、校验值和临时公钥。接收端确认后，桌面应用才会在两台设备间传送项目文件、对话和附件。服务在内存中短暂中转加密分块，不保存完整交接包或设备私钥。设备上的交接包和对话可能包含私人信息、旧路径和凭据，请先核对接收设备及文件范围。连续 24 小时无进展时转移过期，服务在交接结束约 7 天后清除交接记录。项目及本机副本不会随记录一起删除。</p><p>CLI 登录凭据及系统权限由各设备管理。退出登录会保留云端设置和已开启同步的项目基本信息。可在应用的「设置 → 账号与同步」退出登录、让其他设备退出，或删除账号。删除后服务器上的账号和云端资料会立即移除，每日备份中的加密副本随备份更替清除。咨询隐私相关问题，请联系 <a href="mailto:' + escapeHtml(config.supportEmail ?? "") + '">' + escapeHtml(config.supportEmail ?? "") + '</a>。</p>');
      if (route === "POST /v1/auth/email/start") {
        const { email: address } = await jsonBody(req);
        const email = cleanEmail(address);
        rate("email-ip", ip, 10 * MINUTE, 6);
        rate("email-address", email, 10 * MINUTE, 3);
        rate("email-day", "global", DAY, 80);
        prune(emailChallenges);
        const id = token();
        const code = test.verificationCode?.() ?? String(randomInt(0, 100_000_000)).padStart(8, "0");
        await sendCode(email, code);
        emailChallenges.set(id, { email, digest: createHmac("sha256", key).update(id + code).digest("hex"), expires: Date.now() + 10 * MINUTE, attempts: 0 });
        return respond(res, 200, { challenge: id, expiresIn: 600 });
      }
      if (route === "POST /v1/auth/email/finish") {
        const { challenge, code } = await jsonBody(req);
        rate("verify-ip", ip, 10 * MINUTE, 40);
        const pending = emailChallenges.get(challenge);
        if (!pending || pending.expires <= Date.now()) {
          emailChallenges.delete(challenge);
          throw new HttpError(401, "验证码已失效，请重新发送");
        }
        pending.attempts++;
        const left = 5 - pending.attempts;
        if (left <= 0) emailChallenges.delete(challenge);
        if (typeof code !== "string" || !/^\d{8}$/.test(code) ||
            !same(pending.digest, createHmac("sha256", key).update(challenge + code).digest("hex")))
          throw new HttpError(401, left > 0 ? `验证码不正确，还可以再试 ${left} 次` : "验证码多次输错，请重新发送");
        emailChallenges.delete(challenge);
        return respond(res, 200, newSession(emailUser(pending.email), req));
      }
      if (route === "POST /v1/auth/google/start") {
        if (!google) throw new HttpError(503, "Google 登录未配置");
        // The browser must hand its proof to the device that started the login.
        // Without a loopback port a stranger could start one and collect the victim's session.
        const { port } = await jsonBody(req);
        if (!Number.isInteger(port) || port < 1024 || port > 65535)
          throw new HttpError(426, "请先在「设置 → 关于与更新」更新工作室，或使用邮箱验证码登录");
        rate("google-ip", ip, 10 * MINUTE, 20);
        prune(googleChallenges);
        const id = token(), pollSecret = token();
        googleChallenges.set(id, { port, pollHash: digest(pollSecret), state: token(), nonce: token(), verifier: token(), expires: Date.now() + 10 * MINUTE, status: "pending" });
        return respond(res, 200, { challenge: id, pollSecret, url: origin.origin + "/auth/google/start?challenge=" + id });
      }
      if (route === "GET /auth/google/start") {
        const id = url.searchParams.get("challenge");
        const pending = googleChallenges.get(id);
        if (!pending || pending.expires <= Date.now() || pending.status !== "pending" || !google)
          return page(res, 400, "登录已失效", "<p>请回到工作室重新发起登录。</p>");
        const browser = token();
        pending.browserHash = digest(browser);
        res.setHeader("Set-Cookie", "studio_oauth=" + browser + "; Secure; HttpOnly; SameSite=Lax; Path=/auth/google/callback; Max-Age=600");
        const location = google.generateAuthUrl({
          scope: ["openid", "email", "profile"], access_type: "online", prompt: "select_account",
          state: id + "." + pending.state, nonce: pending.nonce,
          code_challenge: createHash("sha256").update(pending.verifier).digest("base64url"), code_challenge_method: "S256",
        });
        res.writeHead(302, { Location: location });
        return res.end();
      }
      if (route === "GET /auth/google/callback") {
        const [id, state] = (url.searchParams.get("state") ?? "").split(".");
        const pending = googleChallenges.get(id);
        const browser = /(?:^|;\s*)studio_oauth=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || "")?.[1];
        if (!google || !pending || pending.expires <= Date.now() || pending.status !== "pending" ||
            !same(pending.state, state) || !browser || !same(pending.browserHash, digest(browser)))
          return page(res, 400, "登录请求已失效", "<p>请回到工作室重新发起登录。</p>");
        pending.status = "verifying";
        res.setHeader("Set-Cookie", "studio_oauth=; Secure; HttpOnly; SameSite=Lax; Path=/auth/google/callback; Max-Age=0");
        try {
          const code = url.searchParams.get("code");
          if (!code || url.searchParams.has("error")) throw new Error("OAuth refused");
          const { tokens } = await google.getToken({ code, codeVerifier: pending.verifier, redirect_uri: origin.origin + "/auth/google/callback" });
          const ticket = await google.verifyIdToken({ idToken: tokens.id_token, audience: config.googleClientId });
          const claims = ticket.getPayload();
          if (!same(claims?.nonce, pending.nonce)) throw new Error("Invalid nonce");
          pending.userId = googleUser(claims).id;
          const proof = token();
          pending.proofHash = digest(proof);
          pending.status = "done";
          res.writeHead(302, { Location: `http://127.0.0.1:${pending.port}/google?` + new URLSearchParams({ challenge: id, proof }) });
          return res.end();
        } catch {
          pending.status = "error";
          return page(res, 400, "Google 登录未完成", "<p>请回到工作室重试。</p>");
        }
      }
      if (route === "POST /v1/auth/google/poll") {
        const { challenge, pollSecret, proof } = await jsonBody(req);
        const pending = googleChallenges.get(challenge);
        if (!pending || pending.expires <= Date.now() || typeof pollSecret !== "string" || !same(pending.pollHash, digest(pollSecret)))
          throw new HttpError(401, "登录请求已失效，请重新登录");
        if (pending.status === "error") {
          googleChallenges.delete(challenge);
          throw new HttpError(401, "Google 登录未完成");
        }
        if (pending.status !== "done" || proof === undefined) return respond(res, 202, { pending: true });
        if (typeof proof !== "string" || !same(pending.proofHash, digest(proof))) throw new HttpError(401, "登录凭证无效，请重新登录");
        googleChallenges.delete(challenge);
        return respond(res, 200, newSession(byId(pending.userId), req));
      }
      if (url.pathname.startsWith("/v1/handoffs/"))
        return await handoffs.handle(req, res, url.pathname.slice("/v1/handoffs/".length));
      const allowed = ["GET /v1/profile", "PUT /v1/profile", "PUT /v1/account", "POST /v1/auth/logout",
        "GET /v1/devices", "POST /v1/devices/revoke", "POST /v1/account/delete"];
      if (!allowed.includes(route) && !deviceRoutes.has(route)) throw new HttpError(404, "接口不存在");
      const { user, hash } = authenticate(req);
      if (route === "POST /v1/auth/logout") {
        db.prepare("DELETE FROM sessions WHERE hash=?").run(hash);
        return respond(res, 200, { ok: true });
      }
      rate("profile", user.id, MINUTE, 120);
      if (!deviceRoutes.has(route)) touch(user, hash, req);
      if (route === "GET /v1/devices") return respond(res, 200, { devices: devices(user, hash) });
      if (route === "POST /v1/devices/revoke") {
        const { id, others } = await jsonBody(req);
        if (others !== true && (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id))) throw new HttpError(400, "请选择要退出的设备");
        authenticate(req);
        for (const row of db.prepare("SELECT hash FROM sessions WHERE user_id=?").all(user.id))
          if (row.hash !== hash && (others === true || deviceId(row.hash) === id)) db.prepare("DELETE FROM sessions WHERE hash=?").run(row.hash);
        return respond(res, 200, { devices: devices(user, hash) });
      }
      if (route === "POST /v1/account/delete") {
        rate("delete", user.id, 10 * MINUTE, 10);
        const { email } = await jsonBody(req);
        if (cleanEmail(email) !== user.email) throw new HttpError(400, "输入的邮箱与当前账号不一致");
        authenticate(req);
        // Sessions, identity and synced settings go with the user (ON DELETE CASCADE).
        db.prepare("DELETE FROM users WHERE id=?").run(user.id);
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        return respond(res, 200, { ok: true });
      }
      if (deviceRoutes.has(route)) {
        const body = await jsonBody(req, route === "PUT /v1/devices/profile" ? MAX_PROFILE + 4096 : 4096);
        // Authenticate again after receiving a potentially large upload.
        const active = authenticate(req).user;
        db.exec("BEGIN IMMEDIATE");
        let result;
        try {
          result = { ...deviceRequest(active, hash, route, body), devices: profileDevices(active.id) };
          const ownProfile = route === "POST /v1/devices/open" || route === "PUT /v1/devices/profile";
          touch(active, hash, req, ownProfile ? (result.revision ? body.deviceId : null) : undefined);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        return respond(res, 200, result);
      }
      if (route === "PUT /v1/account") {
        rate("identity", user.id, MINUTE, 30);
        const patch = await jsonBody(req, 920_000);
        return respond(res, 200, { user: updateIdentity(authenticate(req).user, patch) });
      }
      if (route === "GET /v1/profile") {
        const revision = db.prepare("SELECT revision FROM profiles WHERE user_id=?").get(user.id)?.revision ?? 0;
        if (revision > 0 && url.searchParams.get("revision") === String(revision))
          return respond(res, 200, { user: publicUser(user), revision, unchanged: true });
        return respond(res, 200, { user: publicUser(user), ...readProfile(user) });
      }
      const { baseRevision, profile, supportsClaudeProfile } = await jsonBody(req, MAX_PROFILE + 4096);
      if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) throw new HttpError(400, "版本号无效");
      validateProfile(profile);
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare("SELECT revision,cipher FROM profiles WHERE user_id=?").get(user.id);
        const current = row?.revision ?? 0;
        if (current !== baseRevision) {
          db.exec("ROLLBACK");
          return respond(res, 409, { conflict: true, revision: current });
        }
        // Older desktop versions ignore the new optional setting. Preserve it
        // when those clients save unrelated settings, while allowing newer
        // clients to explicitly restore defaults or choose their local copy.
        if (row && supportsClaudeProfile !== true && !Object.hasOwn(profile.settings, "claudeProfile")) {
          const saved = decrypt(key, user.id, current, row.cipher);
          if (Object.hasOwn(saved.settings, "claudeProfile")) {
            profile.settings.claudeProfile = saved.settings.claudeProfile;
            validateProfile(profile);
          }
        }
        const revision = current + 1;
        db.prepare("INSERT INTO profiles VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET revision=excluded.revision,cipher=excluded.cipher")
          .run(user.id, revision, crypt(key, user.id, revision, profile));
        db.exec("COMMIT");
        return respond(res, 200, { revision });
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      if (!res.headersSent) respond(res, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : "账号服务暂时出错" });
      else res.end();
      if (!(error instanceof HttpError)) console.error("[accounts] request failed", error?.name ?? "Error");
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 40;
  server.on("close", () => { handoffs.close(); db.close(); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.umask(0o077);
  const file = process.argv[2] || process.env.STUDIO_ACCOUNT_CONFIG;
  if (!file) throw new Error("Pass the private server config path");
  const config = JSON.parse(readFileSync(file, "utf8"));
  createAccountServer(config).listen(config.port || 18766, "127.0.0.1", () => console.log("[accounts] listening on loopback"));
}
