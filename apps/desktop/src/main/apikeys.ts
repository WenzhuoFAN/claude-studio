// API keys entered in Settings → 智能体 (DeepSeek): encrypted with Electron safeStorage in
// <userData>/data/apikeys.json and put into this process's environment as DEEPSEEK_API_KEY,
// so Claude, the bridge and every agent it starts inherit them. A stored key wins; without one the
// environment's own variable (system / ~/.zshrc) still works. Values are never logged or sent to the renderer.
import { safeStorage } from "electron";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DATA } from "./paths";

export type KeyId = "deepseek";
export const KEY_ENV: Record<KeyId, string> = { deepseek: "DEEPSEEK_API_KEY" };
const FILE = path.join(DATA, "apikeys.json");

/** The environment's own values, taken before the first stored key is applied. */
let original: Record<string, string | undefined> | null = null;

function read(): Record<string, string> {
  try {
    return existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
  } catch {
    return {};
  }
}

function stored(id: KeyId): string | null {
  const v = read()[id];
  if (!v) return null;
  try {
    return safeStorage.decryptString(Buffer.from(v, "base64"));
  } catch {
    return null;
  }
}

/**
 * 1.3.35: Gemini runs on Antigravity only, so a Gemini API key stored by an older version is removed
 * (the entry is deleted unread; the value is never decrypted or shown).
 */
function dropRetiredKeys(): void {
  const all = read();
  if (!("gemini" in all)) return;
  delete all.gemini;
  writeFileSync(FILE, JSON.stringify(all, null, 2));
}

/** Put the stored keys (or the environment's own) into process.env. */
export function applyKeys(): void {
  if (!original) dropRetiredKeys();
  if (!original) original = Object.fromEntries(Object.values(KEY_ENV).map((k) => [k, process.env[k]]));
  for (const id of Object.keys(KEY_ENV) as KeyId[]) {
    const k = KEY_ENV[id];
    const v = stored(id) || original[k];
    if (v) process.env[k] = v;
    else delete process.env[k];
  }
}

/** Save (or with "" remove) a key, then apply. */
export function setKey(id: KeyId, key: string): void {
  if (!(id in KEY_ENV)) throw new Error("未知的 Key");
  const clean = key.trim();
  if (/\s/.test(clean)) throw new Error("Key 里不能有空格或换行");
  const all = read();
  if (!clean) delete all[id];
  else {
    if (!safeStorage.isEncryptionAvailable()) throw new Error("系统加密不可用，无法安全保存 Key");
    all[id] = safeStorage.encryptString(clean).toString("base64");
  }
  writeFileSync(FILE, JSON.stringify(all, null, 2));
  applyKeys();
}

/** Only yes/no facts ever leave this module. */
export function keyInfo(id: KeyId): { stored: boolean; env: boolean } {
  if (!original) applyKeys();
  return { stored: !!stored(id), env: !!original![KEY_ENV[id]] };
}

/** Stored keys for the bridge (local endpoint with a bearer token; see appserver.ts). */
export function storedKeyEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of Object.keys(KEY_ENV) as KeyId[]) {
    const v = stored(id);
    if (v) out[KEY_ENV[id]] = v;
  }
  return out;
}
