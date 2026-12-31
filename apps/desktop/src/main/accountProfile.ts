import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentDef, Settings, WorkGroup } from "../shared/types";
import { validateModelOptions } from "../shared/models";
import { normalizeClaudeProfile } from "../shared/claudeProfile";
import { PROVIDERS, balanceProvider, sameEndpoint, validProviderLogo } from "../shared/providers";
import { isApiBuiltinId } from "../shared/apiBuiltins";
import { decryptSecret, encryptSecret } from "./secretstore";
import { writePrivateJson } from "./profileStorage";

export interface AccountProfile {
  schema: 1;
  settings: Partial<Settings>;
  agents: AgentDef[];
  avatars: Record<string, string>;
  keys: Record<string, { baseUrl: string; key: string }>;
  builtinKeys: Record<string, string>;
}
export const LEGACY_FILES = ["agents.json", "settings.json", "secrets.json", "apikeys.json", "avatars", "quota.json"];
export const hasLegacyProfile = (dir: string) => LEGACY_FILES.some(name => name !== "avatars" && name !== "quota.json" && existsSync(path.join(dir, name)));
export const emptyProfile = (): AccountProfile => ({ schema: 1, settings: {}, agents: [], avatars: {}, keys: {}, builtinKeys: {} });
const idPattern = /^[a-z0-9][a-z0-9-]{0,40}$/;
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const safeRecord = (v: unknown): v is Record<string, any> => v != null && typeof v === "object" && !Array.isArray(v);
const fail = () => { throw new Error("云端或本机配置格式不正确，原配置已保留"); };
function obj(v: unknown): Record<string, any> { return safeRecord(v) ? v : fail() as never; }
function str(v: unknown, max: number, fallback = ""): string {
  if (v == null) return fallback;
  if (typeof v !== "string" || v.length > max) return fail() as never;
  return v;
}
function read(dir: string, name: string, fallback: unknown) {
  const file = path.join(dir, name);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : fallback;
}

// Program paths, their automatic updates and the tray hint are device-specific. A synced profile never
// changes system paths, CLI logins, the local browser profile or project grants.
function portableSettings(v: unknown): Partial<Settings> {
  const s = obj(v);
  const out: Partial<Settings> = {};
  if (Object.hasOwn(s, "claudeProfile")) out.claudeProfile = normalizeClaudeProfile(s.claudeProfile);
  for (const key of ["claudeModel", "claudeEffort", "codexModel", "codexEffort"] as const) {
    if (s[key] != null) out[key] = str(s[key], 160);
  }
  validateModelOptions(out as Settings);
  for (const key of ["smartSplit", "dshCommands", "minimizeToTray", "keepAwake", "geminiBackground", "browserHeadless", "deliveryRanking"] as const)
    if (typeof s[key] === "boolean") out[key] = s[key];
  for (const [key, min, max] of [["maxAutoRework", 0, 5], ["parallelTasks", 1, 8], ["delegateTimeoutSec", 60, 3600], ["loginWaitSec", 30, 3600]] as const)
    if (Number.isFinite(s[key])) out[key] = Math.max(min, Math.min(max, Math.round(s[key])));
  if (["balanced", "speed", "economy"].includes(s.strategy)) out.strategy = s.strategy;
  if (["glass", "classic"].includes(s.appearance)) out.appearance = s.appearance;
  if (["own", "isolated"].includes(s.browserMode)) out.browserMode = s.browserMode;
  if (typeof s.defaultGroupId === "string" && idPattern.test(s.defaultGroupId)) out.defaultGroupId = s.defaultGroupId;
  if (Array.isArray(s.defaultMemberOrder)) out.defaultMemberOrder = s.defaultMemberOrder.filter((id: unknown) => typeof id === "string" && idPattern.test(id)).slice(0, 80);
  if (safeRecord(s.defaultGroup)) {
    const { index, name, lead, deputy, without, migratedId } = s.defaultGroup;
    const isId = (id: unknown): id is string => typeof id === "string" && idPattern.test(id);
    out.defaultGroup = {
      ...(isId(migratedId) ? { migratedId } : {}),
      ...(Number.isInteger(index) && index > 0 ? { index: Math.min(index, 100) } : {}),
      ...(typeof name === "string" && name ? { name: name.slice(0, 40) } : {}),
      ...(isId(lead) ? { lead } : {}),
      ...(deputy === "" || isId(deputy) ? { deputy } : {}),
      ...(Array.isArray(without) && without.length ? { without: without.filter(isId).slice(0, 80) } : {}),
    };
  }
  if (safeRecord(s.hardRules)) out.hardRules = {
    noCoAuthor: s.hardRules.noCoAuthor !== false,
    custom: Array.isArray(s.hardRules.custom) ? s.hardRules.custom.filter((r: unknown) => typeof r === "string").map((r: string) => r.slice(0, 2000)).slice(0, 30) : [],
  };
  // The former built-in group occupied a separate slot in full profiles.
  const groupLimit = out.defaultGroup?.migratedId ? 101 : 100;
  if (Array.isArray(s.groupPresets)) out.groupPresets = s.groupPresets.slice(0, groupLimit).map((item: unknown) => {
    const g = obj(item);
    const id = str(g.id, 41), lead = str(g.lead, 41);
    if (!idPattern.test(id) || !idPattern.test(lead) || !Array.isArray(g.members)) return fail() as never;
    const members = g.members.slice(0, 80).map((m: unknown) => {
      const a = obj(m);
      const id = str(a.id, 41);
      if (!idPattern.test(id)) return fail() as never;
      return { id, role: id === g.deputy ? "副组长" : "组员" };
    });
    return { id, name: str(g.name, 160), lead, ...(members.some((m: {id:string}) => m.id === g.deputy) ? { deputy: g.deputy } : {}), members } as WorkGroup;
  });
  return out;
}

function normalizeAgent(value: unknown): AgentDef {
  const a = obj(value);
  const id = str(a.id, 41);
  const name = str(a.name, 200);
  if (!idPattern.test(id) || id === "claude" || !name) return fail() as never;
  const builtin = ["codex", "deepseek", "gemini"].includes(a.builtin) && a.builtin === id ? a.builtin as AgentDef["builtin"] : undefined;
  const type = builtin ? (builtin === "gemini" ? "cli" : "builtin") : a.type;
  if (!["cli", "openai", "builtin"].includes(type) || (type === "builtin" && !builtin)) return fail() as never;
  const agent: AgentDef = {
    id, name, type, ...(builtin ? { builtin } : {}),
    color: /^#[0-9a-f]{6}$/i.test(a.color) ? a.color : "#9aa4b2", role: str(a.role, 10_000),
    enabled: a.enabled !== false, canEdit: !!a.canEdit, canRun: !!a.canRun,
  };
  if (PROVIDERS.some(p => p.key === a.brand)) agent.brand = a.brand;
  if (a.logo != null) {
    if (!validProviderLogo(a.logo)) return fail() as never;
    agent.logo = a.logo;
  }
  if (a.defaultModel) agent.defaultModel = str(a.defaultModel, 160);
  if (a.defaultEffort) agent.defaultEffort = str(a.defaultEffort, 30);
  if (type === "openai") {
    if (a.apiBuiltin === false || isApiBuiltinId(a.apiBuiltin)) agent.apiBuiltin = a.apiBuiltin;
    const api = obj(a.openai);
    const url = str(api.baseUrl, 2048).trim().replace(/\/+$/, "");
    let endpoint: URL;
    try { endpoint = new URL(url); } catch { return fail() as never; }
    if (!["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) return fail() as never;
    const model = str(api.model, 160);
    if (!model) return fail() as never;
    agent.openai = { baseUrl: url, model, projectAccess: ["text", "read", "edit", "run"].includes(api.projectAccess) ? api.projectAccess : "run" };
    // Absent means enabled. Avoid changing canonical hashes on existing accounts.
    if (api.autoGlmPacks === false && balanceProvider(url) === "zhipu") agent.openai.autoGlmPacks = false;
  }
  // Gemini is located afresh on every device by AgentStore.
  if (type === "cli" && builtin !== "gemini") {
    const cli = obj(a.cli);
    const exe = str(cli.exe, 4096);
    if (!exe) return fail() as never;
    agent.cli = {
      exe, args: str(cli.args, 16_000), input: ["stdin", "arg", "stream-json"].includes(cli.input) ? cli.input : "stdin",
      output: cli.output === "jsonl" ? "jsonl" : "text",
      answerField: str(cli.answerField, 256), healthCmd: str(cli.healthCmd, 4096), loginCmd: str(cli.loginCmd, 4096),
    };
  }
  return agent;
}

export function normalizeProfile(value: unknown): AccountProfile {
  const p = obj(value);
  if (p.schema !== 1 || !Array.isArray(p.agents) || p.agents.length > 80) return fail() as never;
  const agents = p.agents.map(normalizeAgent);
  const map = new Map(agents.map(a => [a.id, a]));
  if (map.size !== agents.length) return fail() as never;
  const avatars: AccountProfile["avatars"] = {};
  for (const [id, data] of Object.entries(obj(p.avatars))) {
    const a = map.get(id);
    if (!a || typeof data !== "string" || data.length > 900_000 || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(data)) return fail() as never;
    const png = Buffer.from(data.slice("data:image/png;base64,".length), "base64");
    if (!png.subarray(0, 8).equals(pngHeader)) return fail() as never;
    avatars[id] = data;
    a.avatar = id + ".png";
  }
  const keys: AccountProfile["keys"] = {};
  for (const [id, value] of Object.entries(obj(p.keys))) {
    const agent = map.get(id);
    const entry = obj(value);
    if (agent?.type !== "openai" || typeof entry.baseUrl !== "string" || !sameEndpoint(agent.openai?.baseUrl, entry.baseUrl) ||
        typeof entry.key !== "string" || !entry.key || entry.key.length > 8192 || /\s/.test(entry.key)) return fail() as never;
    keys[id] = { baseUrl: agent.openai!.baseUrl, key: entry.key };
  }
  const builtinKeys: Record<string, string> = {};
  const builtin = obj(p.builtinKeys);
  if (builtin.deepseek != null) {
    if (typeof builtin.deepseek !== "string" || !builtin.deepseek || builtin.deepseek.length > 8192 || /\s/.test(builtin.deepseek)) return fail() as never;
    builtinKeys.deepseek = builtin.deepseek;
  }
  return { schema: 1, settings: portableSettings(p.settings), agents, avatars, keys, builtinKeys };
}

function decrypted(value: unknown): string {
  if (typeof value !== "string" || !value) return fail() as never;
  const plain = decryptSecret(value);
  if (!plain) throw new Error("无法解密已有 API Key，请解锁系统钥匙串或重新保存该 Key 后再迁移");
  return plain;
}

/** Read only the known profile files. Keys are decrypted only inside the main process. */
export function readAccountProfile(dir: string): AccountProfile {
  const agents = read(dir, "agents.json", []);
  if (!Array.isArray(agents)) return fail() as never;
  const avatars: Record<string, string> = {};
  const keys: AccountProfile["keys"] = {};
  const secrets = obj(read(dir, "secrets.json", {}));
  for (const a of agents) {
    if (!idPattern.test(String(a?.id ?? ""))) return fail() as never;
    if (a.avatar) {
      if (a.avatar !== a.id + ".png") return fail() as never;
      const file = path.join(dir, "avatars", a.avatar);
      if (existsSync(file)) avatars[a.id] = "data:image/png;base64," + readFileSync(file).toString("base64");
    }
    if (a.type === "openai" && Object.hasOwn(secrets, a.id)) keys[a.id] = { baseUrl: a.openai?.baseUrl, key: decrypted(secrets[a.id]) };
  }
  const stored = obj(read(dir, "apikeys.json", {}));
  const builtinKeys = stored.deepseek ? { deepseek: decrypted(stored.deepseek) } : {};
  return normalizeProfile({ schema: 1, agents, settings: read(dir, "settings.json", {}), avatars, keys, builtinKeys });
}

export function deviceSettings(dir: string): Partial<Settings> {
  const s = obj(read(dir, "settings.json", {}));
  // Local workspace IDs cannot be resolved on another device.
  const budgets = safeRecord(s.projectTokenBudgets)
    ? Object.fromEntries(Object.entries(s.projectTokenBudgets).filter(([, n]) => Number.isSafeInteger(n) && n > 0))
    : undefined;
  return {
    ...(budgets ? { projectTokenBudgets: budgets } : {}),
    ...(safeRecord(s.agentPaths) ? { agentPaths: s.agentPaths } : {}),
    ...(s.trayHintShown ? { trayHintShown: true } : {}),
    ...(s.autoUpdateTools === false ? { autoUpdateTools: false } : {}),
    ...(safeRecord(s.ownLogins) ? { ownLogins: s.ownLogins } : {}),
    ...(typeof s.deepseekHarness === "boolean" ? { deepseekHarness: s.deepseekHarness } : {}),
  };
}

/** Write a complete staged profile. Secret encryption uses the host's stable keychain/DPAPI. */
export function writeAccountProfile(dir: string, value: AccountProfile, local: Partial<Settings> = {}) {
  const profile = normalizeProfile(value);
  mkdirSync(path.join(dir, "avatars"), { recursive: true, mode: 0o700 });
  writePrivateJson(path.join(dir, "settings.json"), { ...profile.settings, ...local });
  writePrivateJson(path.join(dir, "agents.json"), profile.agents);
  for (const [id, data] of Object.entries(profile.avatars))
    writeFileSync(path.join(dir, "avatars", id + ".png"), Buffer.from(data.slice("data:image/png;base64,".length), "base64"), { mode: 0o600 });
  writePrivateJson(path.join(dir, "secrets.json"), Object.fromEntries(Object.entries(profile.keys).map(([id, entry]) => [id, encryptSecret(entry.key)])));
  writePrivateJson(path.join(dir, "apikeys.json"), Object.fromEntries(Object.entries(profile.builtinKeys).map(([id, key]) => [id, encryptSecret(key)])));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!safeRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}
export const profileHash = (value: AccountProfile) => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");

/** Import legacy preferences deliberately. A key and its endpoint always travel together. */
export function mergeLegacy(cloud: AccountProfile, local: AccountProfile): AccountProfile {
  const agents = new Map(cloud.agents.map(a => [a.id, a]));
  const avatars = { ...cloud.avatars, ...local.avatars };
  const keys = { ...cloud.keys, ...local.keys };
  for (const a of local.agents) {
    agents.set(a.id, a);
    if (!local.avatars[a.id]) delete avatars[a.id];
    if (!local.keys[a.id]) delete keys[a.id];
  }
  return normalizeProfile({ schema: 1, settings: { ...cloud.settings, ...local.settings }, agents: [...agents.values()], avatars, keys, builtinKeys: { ...cloud.builtinKeys, ...local.builtinKeys } });
}
