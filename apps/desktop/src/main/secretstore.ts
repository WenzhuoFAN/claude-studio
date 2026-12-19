// Encryption of the API keys the user saves (data/apikeys.json, data/secrets.json).
//
// Windows: Electron safeStorage (DPAPI).
// macOS: AES-256-GCM with a random key of our own, kept in the login keychain through /usr/bin/security.
// safeStorage is not used there any more: macOS ties a keychain item to the app's Apple developer team, and an app
// without one (ours is self-signed) to the hash of each single build. So every update asked for the keychain
// password again, whatever the user answered before. An item made by Apple's own `security` tool belongs to that
// tool, which never changes. The trade-off: other programs of the same user can ask that tool for it too (the same
// as the sign-ins that command-line tools keep there); the files alone are still useless without the keychain.
import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { app, safeStorage } from "electron";
import { DATA, USER_DIR } from "./paths";

const MAC = process.platform === "darwin";
const PREFIX = "k1:";
const FILES = ["apikeys.json", "secrets.json"].map((f) => path.join(DATA, f));
/** Written after the one attempt to take over keys saved by 1.3.48 and older (so a refusal is not asked about again). */
const MARK = path.join(DATA, "keys-migrated.json");
const ACCOUNT = "claude-studio";
// a separate data folder (tests, demos) gets its own item
const SERVICE = "Claude Studio API Keys" + (process.env.MAO_USER_DATA ? ` (${createHash("sha256").update(USER_DIR).digest("hex").slice(0, 8)})` : "");

const readFile = (f: string): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(f, "utf8")) ?? {};
  } catch {
    return {};
  }
};
const isOld = (v: unknown) => typeof v === "string" && !!v && !v.startsWith(PREFIX);
const oldKeysPending = () => !existsSync(MARK) && FILES.some((f) => Object.values(readFile(f)).some(isOld));

// Nothing left to take over: keep Chromium itself away from its old keychain item, so it can never ask.
// (Evaluated before the app is ready, as the switch requires.)
const takeOver = MAC && oldKeysPending();
if (MAC && !takeOver) app.commandLine.appendSwitch("use-mock-keychain");

let master: Buffer | undefined;
/** Our key from the keychain; `create` makes one when there is none yet. */
function masterKey(create: boolean): Buffer | undefined {
  if (master) return master;
  // Only isolated development workflow fixtures can use an in-process key.
  // Installed builds always use the stable login keychain identity.
  const fixtureKey = process.env.MAO_ACCOUNT_TEST_KEY;
  if (!app.isPackaged && process.env.MAO_DEMO_MODE === "1" && process.env.MAO_USER_DATA &&
      path.resolve(USER_DIR).startsWith(path.resolve(os.tmpdir()) + path.sep + "studio-account-flow-") &&
      /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.MAO_ACCOUNT_TEST_ORIGIN ?? "") &&
      fixtureKey && /^[a-f0-9]{64}$/.test(fixtureKey)) return master = Buffer.from(fixtureKey, "hex");
  const find = () => {
    try {
      const hex = execFileSync("/usr/bin/security", ["find-generic-password", "-a", ACCOUNT, "-s", SERVICE, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim();
      return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex") : undefined;
    } catch (e: any) {
      if (e?.status === 44) return undefined; // no such item
      throw new Error("读不到 Mac 钥匙串（可能被锁住了），无法使用保存的 Key");
    }
  };
  master = find();
  if (!master && create) {
    // through stdin, so the value never shows up in the process list
    execFileSync("/usr/bin/security", ["-i"], { input: `add-generic-password -a ${ACCOUNT} -s "${SERVICE}" -w ${randomBytes(32).toString("hex")}\n`, stdio: ["pipe", "ignore", "ignore"], timeout: 60_000 });
    master = find(); // what is really stored
    if (!master) throw new Error("没能把加密密钥存进 Mac 钥匙串，Key 没有保存");
  }
  return master;
}

/** Encrypt a key for storing (throws when the system cannot keep it safe). */
export function encryptSecret(text: string): string {
  if (!MAC) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("系统加密不可用，无法安全保存 Key");
    return safeStorage.encryptString(text).toString("base64");
  }
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", masterKey(true)!, iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

/** Decrypt a stored key; null when it cannot be read. */
export function decryptSecret(v: string): string | null {
  try {
    if (!MAC) return safeStorage.decryptString(Buffer.from(v, "base64"));
    if (isOld(v)) return null; // could not be taken over: the user enters it again
    const b = Buffer.from(v.slice(PREFIX.length), "base64");
    const k = masterKey(false);
    if (!k) return null;
    const d = createDecipheriv("aes-256-gcm", k, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Once after updating from 1.3.48 or older (macOS): keys encrypted with safeStorage are encrypted again with our
 * own key. Reading them asks for the keychain one last time. Call when the app is ready, before keys are used.
 */
export function takeOverOldKeys(): void {
  if (!takeOver) return;
  let failed = 0;
  for (const f of FILES) {
    const all = readFile(f);
    let changed = false;
    for (const [id, v] of Object.entries(all)) {
      if (!isOld(v)) continue;
      let plain: string;
      try {
        plain = safeStorage.decryptString(Buffer.from(v, "base64"));
      } catch {
        failed++; // refused or unreadable: the old value stays in the file, unused
        continue;
      }
      try {
        all[id] = encryptSecret(plain);
        changed = true;
      } catch {
        return; // our own key could not be stored: try again at the next start
      }
    }
    if (changed) writeFileSync(f, JSON.stringify(all, null, 2), { mode: 0o600 });
  }
  writeFileSync(MARK, JSON.stringify({ at: new Date().toISOString(), failed }));
}
