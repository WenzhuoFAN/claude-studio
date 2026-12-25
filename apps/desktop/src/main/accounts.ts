import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, shell } from "electron";
import { ACCOUNT_NAME_MAX, LOGOUT_UNSYNCED, validAccountAvatar, type AccountConflict, type AccountDevice, type AccountIdentityPatch, type AccountStatus, type AccountUser, type SyncChoice } from "../shared/account";
import type { Settings } from "../shared/types";
import { DATA } from "./paths";
import { profileDirectory, selectProfile, writePrivateJson } from "./profileStorage";
import { decryptSecret, encryptSecret } from "./secretstore";
import { listenForGoogleProof } from "./googleLoopback";
import { BUILTINS } from "./agents";
import { DEFAULT_SETTINGS } from "./settings";
import {
  type AccountProfile, LEGACY_FILES, deviceSettings, emptyProfile, hasLegacyProfile,
  mergeLegacy, normalizeProfile, profileHash, readAccountProfile, writeAccountProfile,
} from "./accountProfile";
import { profileDiff } from "./profileDiff";

const SERVICE = "https://studio.usesynthos.com";
const PROFILE_ROOT = path.join(DATA, "account-profiles");
const STATE_FILE = path.join(DATA, "account-session.json");
const MARKER = path.join(DATA, "account-initialized.json");
const GUEST = path.join(PROFILE_ROOT, "guest");
const idPattern = /^[a-f0-9-]{36}$/i;
const validHash = /^[a-f0-9]{64}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const PROFILE_FORMAT = 2; // includes the optional Claude presentation setting
const isUser = (v: any): v is AccountUser => !!v && idPattern.test(v.id) && typeof v.email === "string" &&
  v.email.length <= 254 && typeof v.name === "string" && v.name.length <= 200 &&
  (v.avatar === undefined || validAccountAvatar(v.avatar));

interface Session {
  user: AccountUser;
  encryptedToken: string;
  generation: string;
  revision: number;
  profileFormat?: number;
  hash: string;
  lastSynced: number;
}
interface Login {
  user: AccountUser;
  token: string;
}
interface Remote {
  user: AccountUser;
  revision: number;
  profile: AccountProfile | null;
  unchanged?: boolean;
}
class AccountError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

function origin() {
  // Local account integration tests can use an isolated app data directory.
  const local = !app.isPackaged && process.env.MAO_DEMO_MODE === "1" && process.env.MAO_USER_DATA && process.env.MAO_ACCOUNT_TEST_ORIGIN;
  if (local && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(local)) return local;
  return SERVICE;
}

/** How this device appears in the account's list of devices. */
const deviceHeader = () => Buffer.from(JSON.stringify({
  name: os.hostname().replace(/\.(local|lan|home)$/i, "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) || "未命名设备",
  platform: process.platform, version: app.getVersion(),
})).toString("base64url");

function checkedDevices(value: any): AccountDevice[] {
  const time = (v: unknown) => Number.isSafeInteger(v) ? v as number : null;
  if (!Array.isArray(value?.devices)) throw new Error("账号服务返回的设备列表无效");
  return value.devices.filter((d: any) => /^[a-f0-9]{32}$/.test(d?.id)).slice(0, 200).map((d: any) => ({
    id: d.id, current: d.current === true, created: time(d.created), seen: time(d.seen),
    ...(typeof d.name === "string" ? { name: d.name.slice(0, 80) } : {}),
    ...(["darwin", "win32", "linux"].includes(d.platform) ? { platform: d.platform } : {}),
    ...(typeof d.version === "string" ? { version: d.version.slice(0, 30) } : {}),
  }));
}

function directory(session: Pick<Session, "user" | "generation">) {
  if (!idPattern.test(session.user.id) || !idPattern.test(session.generation)) throw new Error("账号目录无效");
  return path.join(PROFILE_ROOT, session.user.id, session.generation);
}

function storedSession(): Session | null {
  if (!existsSync(STATE_FILE)) return null;
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (!isUser(s.user) || typeof s.encryptedToken !== "string" || !idPattern.test(s.generation) ||
        !Number.isSafeInteger(s.revision) || s.revision < 0 || !validHash.test(s.hash) ||
        !existsSync(path.join(directory(s), "agents.json"))) return null;
    return s;
  } catch { return null; }
}

const delay = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new Error("已取消登录"));
  const onAbort = () => { clearTimeout(timer); reject(new Error("已取消登录")); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  signal.addEventListener("abort", onAbort, { once: true });
});

async function request(route: string, method: "GET" | "POST" | "PUT", body?: unknown, token?: string, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(30_000);
  let response: Response;
  try {
    response = await fetch(origin() + route, {
      method, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Accept: "application/json", "X-Studio-Device": deviceHeader(), ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: "Bearer " + token } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new AccountError(0, signal?.aborted ? "已取消登录" : "暂时无法连接账号服务器");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new AccountError(response.status, "账号服务返回空数据");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (;;) {
    const item = await reader.read();
    if (item.done) break;
    bytes += item.value.byteLength;
    if (bytes > 13 * 1024 * 1024) {
      await reader.cancel();
      throw new AccountError(413, "云端资料过大");
    }
    chunks.push(Buffer.from(item.value));
  }
  let result: any;
  try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new AccountError(response.status, "账号服务暂时不可用"); }
  if (!response.ok) throw new AccountError(response.status, typeof result?.error === "string" ? result.error.slice(0, 180) : response.status === 409 ? "另一台设备已更新设置" : "账号请求失败");
  return result;
}

function checkedLogin(value: any): Login {
  if (!isUser(value?.user) || !tokenPattern.test(value?.token)) throw new Error("服务端返回无效登录信息");
  return value;
}

async function remoteProfile(login: Login, revision?: number): Promise<Remote> {
  const data = await request("/v1/profile" + (revision === undefined ? "" : "?revision=" + revision), "GET", undefined, login.token);
  if (!isUser(data?.user) || data.user.id !== login.user.id || !Number.isSafeInteger(data.revision) || data.revision < 0)
    throw new Error("云端账号信息不一致");
  if (data.unchanged === true && revision !== undefined && data.revision === revision && revision > 0)
    return { user: data.user, revision: data.revision, profile: null, unchanged: true };
  if ((data.revision === 0) !== (data.profile === null) || (data.revision > 0 && !data.profile)) throw new Error("云端配置格式无效");
  return { user: data.user, revision: data.revision, profile: data.profile ? normalizeProfile(data.profile) : null };
}

async function upload(login: Login, profile: AccountProfile, baseRevision: number) {
  const result = await request("/v1/profile", "PUT", { baseRevision, profile, supportsClaudeProfile: true }, login.token);
  if (result?.revision !== baseRevision + 1) throw new Error("服务器未确认配置版本");
  return result.revision as number;
}

/** An older cache cannot have intentionally edited a field it did not understand. */
function inheritClaudeProfile(local: AccountProfile, cloud: AccountProfile, session: Session): AccountProfile {
  if (session.profileFormat !== PROFILE_FORMAT && !Object.hasOwn(local.settings, "claudeProfile") &&
      Object.hasOwn(cloud.settings, "claudeProfile")) {
    return { ...local, settings: { ...local.settings, claudeProfile: cloud.settings.claudeProfile } };
  }
  return local;
}

/** Account cache selection is atomic. Previous files are removed only after the
 * new generation and its session pointer are safely written. */
export class Accounts extends EventEmitter {
  private saved = storedSession();
  private token: string | null = null;
  private mode: AccountStatus["mode"];
  private syncState: AccountStatus["sync"] = "idle";
  private error?: string;
  private conflict?: AccountConflict;
  private epoch = 0;
  private working?: Promise<AccountStatus>;
  private loginAbort?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private poll?: ReturnType<typeof setInterval>;
  private switching = false;
  private idle = () => true;
  private applied = () => {};

  constructor() {
    super();
    mkdirSync(PROFILE_ROOT, { recursive: true, mode: 0o700 });
    if (this.saved) this.token = decryptSecret(this.saved.encryptedToken);
    if (this.saved && this.token && tokenPattern.test(this.token)) {
      this.mode = "account";
      selectProfile(directory(this.saved));
    } else {
      this.saved = null;
      this.token = null;
      this.mode = !existsSync(MARKER) && hasLegacyProfile(DATA) ? "legacy" : "guest";
      selectProfile(this.mode === "legacy" ? DATA : GUEST, this.mode === "guest");
    }
  }

  attach(idle: () => boolean, applied: () => void) {
    this.idle = idle;
    this.applied = applied;
    if (this.mode === "account") this.changedSoon();
    this.poll = setInterval(() => { if (this.mode === "account" && this.syncState !== "expired") void this.sync(); }, 20_000);
    this.poll.unref?.();
  }

  /** Device-local data survives a synchronized profile replacement, but never
   * enters the profile payload and is not shared with a different user. */
  get localDirectory() {
    return this.mode === "account" && this.saved ? path.dirname(directory(this.saved)) : profileDirectory();
  }

  get dispatchDirectory() {
    return path.join(this.localDirectory, "dispatch");
  }

  status(): AccountStatus {
    return { mode: this.mode, user: this.saved?.user, sync: this.syncState, legacyAvailable: hasLegacyProfile(DATA), profileEpoch: this.epoch, lastSynced: this.saved?.lastSynced, error: this.error,
      ...(this.syncState === "conflict" && this.conflict ? { conflict: this.conflict } : {}) };
  }

  private emitStatus() { this.emit("changed", this.status()); }
  private report(sync: AccountStatus["sync"], error?: string, conflict?: AccountConflict) {
    this.conflict = conflict;
    this.syncState = sync;
    this.error = error;
    this.emitStatus();
    return this.status();
  }

  requireWorkspace() {
    if (this.mode === "guest") throw new Error("请先登录工作室账号");
    if (this.switching) throw new Error("正在切换账号配置，请稍后重试");
  }

  changedSoon() {
    if (this.mode !== "account" || this.switching || this.syncState === "expired") return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.sync(); }, 700);
  }

  async requestEmail(email: string): Promise<string> {
    const result = await request("/v1/auth/email/start", "POST", { email });
    if (!tokenPattern.test(result?.challenge)) throw new Error("验证码请求无效");
    return result.challenge;
  }

  async loginEmail(challenge: string, code: string, importLegacy: boolean): Promise<AccountStatus> {
    return this.signIn(async signal => checkedLogin(await request("/v1/auth/email/finish", "POST", { challenge, code }, undefined, signal)), importLegacy);
  }

  async loginGoogle(importLegacy: boolean): Promise<AccountStatus> {
    return this.signIn(async signal => {
      const local = await listenForGoogleProof();
      try {
        const g = await request("/v1/auth/google/start", "POST", { port: local.port }, undefined, signal);
        if (!tokenPattern.test(g.challenge) || !tokenPattern.test(g.pollSecret) || g.url !== origin() + "/auth/google/start?challenge=" + g.challenge)
          throw new Error("Google 登录地址无效");
        local.expect(g.challenge);
        await shell.openExternal(g.url);
        const end = Date.now() + 10 * 60_000;
        while (Date.now() < end) {
          await delay(1800, signal);
          const proof = local.proof();
          const result = await request("/v1/auth/google/poll", "POST", { challenge: g.challenge, pollSecret: g.pollSecret, ...(proof ? { proof } : {}) }, undefined, signal);
          if (!result.pending) return checkedLogin(result);
        }
        throw new Error("Google 登录已超时，请重新登录");
      } finally {
        local.close();
      }
    }, importLegacy);
  }

  cancelLogin() { this.loginAbort?.abort(); }

  async updateIdentity(patch: AccountIdentityPatch): Promise<AccountStatus> {
    if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Object.keys(patch).length ||
        Object.keys(patch).some(key => key !== "name" && key !== "avatar")) throw new Error("请选择要修改的账号资料");
    const next: AccountIdentityPatch = {};
    if (Object.hasOwn(patch, "name")) {
      const name = typeof patch.name === "string" ? patch.name.trim() : "";
      if (!name || name.length > ACCOUNT_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("用户名须为 1 至 80 个字符");
      next.name = name;
    }
    if (Object.hasOwn(patch, "avatar")) {
      if (patch.avatar !== null && !validAccountAvatar(patch.avatar)) throw new Error("头像格式不对或文件过大");
      next.avatar = patch.avatar;
    }
    // Serialize account information changes with settings sync and logout. A
    // refresh started before the update must not overwrite the new identity.
    while (this.working) await this.working;
    if (this.mode !== "account" || !this.saved || !this.token || this.switching || this.syncState === "expired")
      throw new Error("请先登录工作室账号");
    const previous = this.saved;
    const operation = request("/v1/account", "PUT", next, this.token).then(result => {
      if (!isUser(result?.user) || result.user.id !== previous.user.id) throw new Error("云端账号信息不一致");
      const saved = { ...previous, user: result.user };
      writePrivateJson(STATE_FILE, saved);
      this.saved = saved;
      this.emitStatus();
      return this.status();
    }).catch(error => {
      if (error instanceof AccountError && error.code === 401) this.report("expired", error.message);
      throw error;
    });
    this.working = operation.catch(() => this.status()).finally(() => { this.working = undefined; });
    return operation;
  }

  private async signIn(auth: (signal: AbortSignal) => Promise<Login>, importLegacy: boolean) {
    if (this.switching || this.working) throw new Error("正在同步，请稍后登录");
    if (this.mode === "account" && this.syncState !== "expired") throw new Error("请先退出当前账号");
    if (!this.idle()) throw new Error("请等待当前任务结束后切换账号");
    this.switching = true;
    const abort = this.loginAbort = new AbortController();
    // Signing in again keeps the sign-in page, with the code the user is typing.
    this.report(this.mode === "account" ? "expired" : "syncing");
    let login: Login | undefined;
    try {
      login = await auth(abort.signal);
      if (abort.signal.aborted) throw new Error("已取消登录");
      await this.activate(login, importLegacy);
      if (!this.saved || this.saved.user.id !== login.user.id) throw new Error("账号切换未完成");
      return this.syncState === "conflict" ? this.status() : this.report("synced");
    } catch (e) {
      if (login && this.token !== login.token) await request("/v1/auth/logout", "POST", {}, login.token).catch(() => {});
      if (this.mode === "account") this.report("expired", (e as Error).message);
      else this.report("idle", (e as Error).message);
      throw e;
    } finally {
      this.switching = false;
      this.loginAbort = undefined;
      this.changedSoon();
    }
  }

  private async activate(login: Login, importLegacy: boolean) {
    let remote = await remoteProfile(login);
    let profile = remote.profile ?? normalizeProfile({ ...emptyProfile(), settings: DEFAULT_SETTINGS, agents: BUILTINS });
    let didImport = false;
    let localDevice: Partial<Settings> = {};
    const previous = this.saved;
    if (previous) {
      if (previous.user.id !== login.user.id) throw new Error(`这台设备上的设置属于 ${previous.user.email}，请用该账号登录，或先点「改用其他账号」`);
      const local = readAccountProfile(directory(previous));
      localDevice = deviceSettings(directory(previous));
      if (profileHash(local) !== previous.hash) {
        if (remote.revision !== previous.revision && profileHash(profile) !== profileHash(local)) {
          const next = { ...previous, encryptedToken: encryptSecret(login.token), user: login.user };
          writePrivateJson(STATE_FILE, next);
          this.saved = next;
          this.token = login.token;
          this.report("conflict", "本机和云端设置都有更改，请选择保留哪一份配置。", profileDiff(local, profile));
          return;
        }
        profile = inheritClaudeProfile(local, profile, previous);
      }
    }
    let legacyDigest: string | undefined;
    if (importLegacy && hasLegacyProfile(DATA)) {
      const legacy = readAccountProfile(DATA);
      legacyDigest = profileHash(legacy);
      profile = remote.profile ? mergeLegacy(profile, legacy) : legacy;
      localDevice = deviceSettings(DATA);
      didImport = true;
    }
    if (!remote.profile || profileHash(profile) !== profileHash(remote.profile)) {
      await upload(login, profile, remote.revision);
      remote = await remoteProfile(login);
      if (!remote.profile || profileHash(remote.profile) !== profileHash(profile)) throw new Error("云端配置回读校验失败，本机原数据仍保留");
    }
    if (!remote.profile || !this.idle()) throw new Error("请等待当前任务结束后继续");
    if (legacyDigest && profileHash(readAccountProfile(DATA)) !== legacyDigest) throw new Error("本机设置在同步期间发生变化，请重新导入");
    const cachedDevice = this.readDeviceSettings(login.user.id);
    this.install(login, remote, profile, { ...cachedDevice, ...localDevice });
    if (didImport) {
      // Migration is committed and verified on the server, and the active
      // cache has been switched. Only old configuration files are removed.
      for (const file of LEGACY_FILES) rmSync(path.join(DATA, file), { recursive: true, force: true });
    }
  }

  private readDeviceSettings(id: string): Partial<Settings> {
    try { return JSON.parse(readFileSync(path.join(PROFILE_ROOT, id, "device.json"), "utf8")); }
    catch { return {}; }
  }

  private install(login: Login, remote: Remote, profile: AccountProfile, local: Partial<Settings>) {
    const before = this.saved;
    const next: Session = {
      user: remote.user, encryptedToken: encryptSecret(login.token), generation: randomUUID(),
      revision: remote.revision, profileFormat: PROFILE_FORMAT, hash: profileHash(profile), lastSynced: Date.now(),
    };
    const dest = directory(next);
    try {
      writeAccountProfile(dest, profile, local);
      if (profileHash(readAccountProfile(dest)) !== next.hash) throw new Error("本机配置回读失败");
      writePrivateJson(STATE_FILE, next);
    } catch (e) {
      rmSync(dest, { recursive: true, force: true });
      throw e;
    }
    this.saved = next;
    this.token = login.token;
    this.mode = "account";
    selectProfile(dest);
    writePrivateJson(MARKER, { initialized: true });
    this.applied();
    this.epoch++;
    if (before && directory(before) !== dest) rmSync(directory(before), { recursive: true, force: true });
  }

  sync(choice?: SyncChoice): Promise<AccountStatus> {
    if (choice && choice !== "local" && choice !== "cloud") return Promise.reject(new Error("无效的同步操作"));
    if (this.working) return this.working;
    if (this.switching || !this.saved || !this.token || this.mode !== "account") return Promise.resolve(this.status());
    this.working = this.doSync(choice).finally(() => { this.working = undefined; });
    return this.working;
  }

  private async doSync(choice?: SyncChoice): Promise<AccountStatus> {
    const session = this.saved!;
    const login = { user: session.user, token: this.token! };
    try {
      const local = readAccountProfile(profileDirectory());
      const hash = profileHash(local);
      const dirty = hash !== session.hash;
      // A previous desktop may already have synced this revision while omitting
      // the new field. Read it in full once after the cache format is upgraded.
      const upgrading = session.profileFormat !== PROFILE_FORMAT;
      const remote = await remoteProfile(login, choice === "cloud" || upgrading ? undefined : session.revision);
      if (remote.revision < session.revision || (!remote.profile && !remote.unchanged)) throw new Error("云端配置版本异常，本机资料已保留");
      if (session.user.name !== remote.user.name || session.user.avatar !== remote.user.avatar || session.user.email !== remote.user.email) {
        const updated = { ...session, user: remote.user };
        writePrivateJson(STATE_FILE, updated);
        this.saved = updated;
      }
      const cloudHash = remote.unchanged ? session.hash : profileHash(remote.profile!);
      const cloudChanged = remote.revision !== session.revision || (upgrading && cloudHash !== session.hash);
      if (upgrading && dirty && !choice && remote.profile && remote.revision === session.revision) {
        const merged = inheritClaudeProfile(local, remote.profile, session);
        if (merged !== local) {
          const prior = { ...remote.profile, settings: { ...remote.profile.settings } };
          delete prior.settings.claudeProfile;
          if (profileHash(prior) === session.hash) {
            if (!this.idle() || profileHash(readAccountProfile(profileDirectory())) !== hash)
              return this.report("waiting", "等待本机任务或设置修改结束后同步 Claude 资料");
            const revision = await upload(login, merged, remote.revision);
            const confirmed = await remoteProfile(login);
            if (confirmed.revision !== revision || !confirmed.profile || profileHash(confirmed.profile) !== profileHash(merged))
              return this.report("conflict", "同步期间另一台设备更新了设置，本机资料已保留");
            if (!this.idle() || profileHash(readAccountProfile(profileDirectory())) !== hash)
              return this.report("waiting", "检测到新的本机修改，稍后继续同步");
            this.switching = true;
            try { this.install(login, confirmed, merged, deviceSettings(profileDirectory())); }
            finally { this.switching = false; }
            return this.report("synced");
          }
        }
      }
      if (cloudChanged && dirty && cloudHash !== hash && !choice)
        return this.report("conflict", "本机和另一台设备都有未合并的修改，请选择保留哪一份配置。", remote.profile ? profileDiff(local, remote.profile) : undefined);
      if (choice === "cloud" || (!dirty && cloudChanged && cloudHash !== hash)) {
        if (!this.idle()) return this.report("waiting", "等待本机任务结束后同步云端设置");
        // If local edits arrived during the network request, re-evaluate
        // instead of replacing the newly saved profile.
        if (profileHash(readAccountProfile(profileDirectory())) !== hash) return this.report("waiting", "检测到新的本机修改，稍后继续同步");
        this.switching = true;
        try { this.install(login, remote, remote.profile!, deviceSettings(profileDirectory())); }
        finally { this.switching = false; }
        return this.report("synced");
      }
      let revision = remote.revision;
      if (cloudHash !== hash && (dirty || choice === "local")) revision = await upload(login, local, remote.revision);
      const saved = { ...session, user: remote.user, revision, profileFormat: PROFILE_FORMAT, hash, lastSynced: Date.now() };
      writePrivateJson(STATE_FILE, saved);
      this.saved = saved;
      return this.report("synced");
    } catch (e) {
      const err = e as Error;
      return this.report(e instanceof AccountError && e.code === 401 ? "expired" : e instanceof AccountError && e.code === 409 ? "conflict" : "offline", err.message);
    }
  }

  private online() {
    if (this.mode !== "account" || !this.saved || !this.token || this.switching || this.syncState === "expired")
      throw new Error("请先登录工作室账号");
    return this.token;
  }

  /** The devices signed in to this account. null while the server is older than the app. */
  async devices(): Promise<AccountDevice[] | null> {
    try { return checkedDevices(await request("/v1/devices", "GET", undefined, this.online())); }
    catch (e) {
      if (e instanceof AccountError && e.code === 404) return null;
      throw e;
    }
  }

  async revokeDevices(id: string): Promise<AccountDevice[]> {
    return checkedDevices(await request("/v1/devices/revoke", "POST", id === "others" ? { others: true } : { id }, this.online()));
  }

  /** Deletes the account and its cloud copy, then everything of it on this device. */
  async deleteAccount(email: string): Promise<AccountStatus> {
    while (this.working) await this.working;
    const token = this.online();
    if (!this.idle()) throw new Error("请等待当前任务结束后删除账号");
    const saved = this.saved!;
    this.switching = true;
    try {
      await request("/v1/account/delete", "POST", { email }, token);
      const status = this.signedOut(saved);
      try { rmSync(path.join(PROFILE_ROOT, saved.user.id), { recursive: true, force: true }); }
      catch { /* a file still open on Windows: nothing reads this folder any more */ }
      return status;
    } finally {
      this.switching = false;
    }
  }

  async logout(discard = false): Promise<AccountStatus> {
    if (this.mode !== "account" || !this.saved || !this.token) return this.status();
    if (this.switching || !this.idle()) throw new Error("请等待当前任务结束后退出账号");
    if (discard) { while (this.working) await this.working; }
    else await this.sync();
    if (this.switching || this.mode !== "account" || !this.saved || !this.token || !this.idle()) throw new Error("账号正在切换或本机有任务在运行");
    const saved = this.saved;
    const root = profileDirectory();
    // An unreadable profile (a key the keychain no longer opens) must not hold the user here either.
    if (!discard && profileHash(readAccountProfile(root)) !== saved.hash) throw new Error(LOGOUT_UNSYNCED);
    this.switching = true;
    try {
      writePrivateJson(path.join(PROFILE_ROOT, saved.user.id, "device.json"), deviceSettings(root));
      await request("/v1/auth/logout", "POST", {}, this.token).catch(() => {});
      return this.signedOut(saved);
    } finally {
      this.switching = false;
    }
  }

  private signedOut(saved: Session): AccountStatus {
    rmSync(STATE_FILE, { force: true });
    this.saved = null;
    this.token = null;
    this.mode = "guest";
    selectProfile(GUEST, true);
    this.applied();
    this.epoch++;
    rmSync(directory(saved), { recursive: true, force: true });
    return this.report("idle");
  }
}
