import { AGY_OLD_ROLE, AGY_ROLE, antigravityAgent, isAntigravity } from "./antigravity";
import { apiCapabilities } from "../../../../packages/bridge/src/apiAccess";
import { apiRole } from "../../../../packages/bridge/src/apiRole";
import { agyInstallPath, deepseekKey, locateAgy } from "../../../../packages/bridge/src/locate";
// Agent registry for the app: <userData>/data/agents.json (read by the bridge too),
// avatars in <userData>/data/avatars/<id>.png, API keys encrypted (see secretstore.ts)
// in <userData>/data/secrets.json. Keys are never written in plain text, sent to the renderer, or logged.
import { decryptSecret, encryptSecret } from "./secretstore";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { AgentDef } from "../../../../packages/bridge/src/registry";
import { DATA } from "./paths";
import { profileFile, profileIsGuest, writePrivateJson } from "./profileStorage";
import { PROVIDERS, balanceProvider, sameEndpoint, validProviderLogo } from "../shared/providers";
import { API_BUILTINS, DEEPSEEK_ROLE, isApiBuiltin, isApiBuiltinId, legacyApiBuiltin, needsApiKey } from "../shared/apiBuiltins";

export const AGENTS_FILE = path.join(DATA, "agents.json");
const secretsFile = () => profileFile("secrets.json");
export const AVATAR_DIR = path.join(DATA, "avatars");
const avatarDir = () => profileFile("avatars");

export const BUILTINS: AgentDef[] = [
  {
    id: "codex",
    // shown as ChatGPT (it runs the Codex CLI with the user's ChatGPT account); the id stays "codex"
    name: "ChatGPT",
    builtin: "codex",
    type: "builtin",
    color: "#19c37d",
    role: "边界清晰的实现、重构、需要严谨推理的核心逻辑",
    canEdit: true,
    canRun: true,
    enabled: true,
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    builtin: "deepseek",
    type: "builtin",
    color: "#5b7cff",
    role: DEEPSEEK_ROLE,
    canEdit: true,
    canRun: true,
    enabled: true,
  },
  geminiBuiltin(),
];

/**
 * Built-in Gemini: Antigravity CLI on the user's Google subscription. Stays type "cli" (the bridge runs it like
 * any CLI agent); its program is looked up again on every load and run (the app's copy first, then ~/.local/bin/agy).
 */
export function geminiBuiltin(): AgentDef {
  return { ...antigravityAgent(locateAgy() ?? agyInstallPath()), builtin: "gemini" };
}

const builtinOrder = [...BUILTINS, ...API_BUILTINS].map(b => b.id);
const rank = (a: AgentDef) => a.builtin ? builtinOrder.indexOf(a.builtin) : builtinOrder.length;

export class AgentStore extends EventEmitter {
  private list: AgentDef[] = [];

  private lastWrite = 0;
  // Applying current capabilities, roles and availability must not dirty a synced profile.
  private readonly storedApiFields = new WeakMap<AgentDef, Partial<Pick<AgentDef, "canEdit" | "canRun" | "role" | "enabled">>>();
  private readonly pendingApi = new WeakSet<AgentDef>();

  private watched?: string;
  get file() { return profileFile("agents.json"); }

  constructor() {
    super();
    this.loadProfile(false);
  }

  private readonly onFile = (cur: import("node:fs").Stats) => {
    if (!cur.mtimeMs || Math.abs(cur.mtimeMs - this.lastWrite) < 5) return;
    if (this.load()) this.emit("changed", this.all());
  };

  loadProfile(emit = true) {
    if (this.watched) unwatchFile(this.watched, this.onFile);
    this.list = [];
    mkdirSync(avatarDir(), { recursive: true, mode: 0o700 });
    this.load();
    this.save(emit);
    this.watched = this.file;
    watchFile(this.watched, { interval: 1500 }, this.onFile);
  }

  /** Read agents.json. A file that can't be parsed is kept as a backup instead of being overwritten. */
  private load(): boolean {
    if (profileIsGuest()) {
      this.list = [];
      return true;
    }
    let list: AgentDef[] = [];
    let damaged = false;
    try {
      const raw = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8").replace(/^\uFEFF/, "")) : [];
      if (Array.isArray(raw)) {
        list = raw.filter((a) => typeof a?.id === "string" && a.id && typeof a.name === "string" && (a.cli?.args == null || typeof a.cli.args === "string"));
        damaged = list.length !== raw.length;
      } else damaged = true;
    } catch {
      damaged = true;
    }
    if (damaged) {
      // Keep valid entries on initial load. Ignore an incomplete external
      // edit when a working list already exists in memory.
      try {
        copyFileSync(this.file, this.file.replace(/\.json$/, `.unreadable-${Date.now()}.json`));
      } catch {
        /* the following save may fail too */
      }
      if (this.list.length) return false;
    }
    // Built-ins always exist (editable, not deletable); keep the user's edits.
    // 1.3.35: Gemini is built in (Antigravity CLI only; the API-key Gemini CLI way is gone). A Gemini the user
    // added before (either way) becomes the built-in one, keeping its name, colour, avatar, description and on/off.
    const g = list.find((a) => a.id === "gemini");
    if (g && g.builtin !== "gemini") {
      const wasAgy = isAntigravity(g);
      const b = geminiBuiltin();
      Object.assign(g, {
        ...b,
        name: g.name || b.name,
        color: g.color || b.color,
        avatar: g.avatar,
        enabled: g.enabled !== false,
        role: wasAgy && g.role && g.role !== AGY_OLD_ROLE ? g.role : b.role,
        // Gemini CLI model names do not exist on Antigravity
        defaultModel: wasAgy ? g.defaultModel ?? "" : "",
        defaultEffort: wasAgy ? g.defaultEffort : undefined,
        openai: undefined,
      });
    }
    for (const b of profileIsGuest() ? [] : BUILTINS) if (!list.some((a) => a.id === b.id)) list.push({ ...b });
    for (const a of list) {
      if (a.type === "openai" && isApiBuiltinId(a.builtin)) {
        a.apiBuiltin = a.builtin;
        delete a.builtin;
      } else if (a.builtin && a.builtin !== "gemini") a.type = "builtin";
    }
    // built-in Gemini: fixed connection (program found again, args / parser from the app)
    for (const a of list)
      if (a.builtin === "gemini") {
        const b = geminiBuiltin();
        Object.assign(a, { type: "cli", cli: b.cli, canEdit: true, canRun: true });
      }
    // Legacy API entries retain their stored connection metadata for older
    // clients, while the current conversation governs tool authorization.
    for (const a of list) if (a.type === "openai" && a.openai && typeof a.openai === "object") {
      const role = apiRole(a.role);
      this.storedApiFields.set(a, {
        ...(a.openai.projectAccess && { canEdit: !!a.canEdit, canRun: !!a.canRun }),
        ...(role !== a.role && { role: a.role }),
      });
      a.openai.projectAccess ??= "run";
      Object.assign(a, apiCapabilities(a.openai.projectAccess));
      a.role = role;
      a.openai.hasKey = !!this.secret(a.id);
    }
    this.registerApiBuiltins(list);
    // 1.1.1: DeepSeek runs commands now (sandboxed, supervised). Update the old default description.
    const ds = list.find((a) => a.builtin === "deepseek");
    if (ds) {
      ds.canRun = true;
      if (ds.role === "更便宜：样板代码、单元测试、文档、第二意见代码评审（本机上不能运行命令）") ds.role = BUILTINS[1].role;
    }
    // 1.3.31: Gemini on Antigravity runs commands like the 组长 (agy --mode auto)
    for (const a of list)
      if (isAntigravity(a)) {
        a.canRun = true;
        if (a.role === AGY_OLD_ROLE) a.role = AGY_ROLE;
        if (a.cli?.args) a.cli.args = a.cli.args.replace("--mode accept-edits", "--mode auto");
      }
    // 1.1.3: a model hard-coded in a CLI agent's args ("-m gemini-3-flash-preview") becomes its default model,
    // so it can be changed in 设置 → 各智能体默认模型.
    for (const a of list) {
      if (a.type !== "cli" || !a.cli?.args || a.cli.args.includes("{model}") || a.defaultModel) continue;
      const m = a.cli.args.match(/(^|\s)(-m|--model)(\s+|=)("?)([\w.:\/-]+)\4(?=\s|$)/);
      if (m) {
        a.defaultModel = m[5];
        a.cli.args = a.cli.args.replace(m[0], `${m[1]}${m[2]} {model}`);
      }
    }
    // 1.1.4: Gemini CLI reads the paths attached to a conversation through --include-directories {dirs}.
    for (const a of list)
      if (a.type === "cli" && a.cli?.args && /gemini/i.test(a.cli.args) && !a.cli.args.includes("{dirs}") && !/--include-directories/.test(a.cli.args))
        a.cli.args += " --include-directories {dirs}";
    // 1.3.21: Codex is shown as ChatGPT; Gemini on Antigravity gets a reasoning level ({effort}).
    for (const a of list) {
      if (a.builtin === "codex" && a.name === "Codex") a.name = "ChatGPT";
      if (a.type === "cli" && a.cli?.args && /(^|[\\/])agy(\.exe)?$/i.test(a.cli.exe) && !a.cli.args.includes("{effort}"))
        a.cli.args = a.cli.args.replace(/(\s|^)-p=/, " --effort {effort} -p=").trim();
    }
    this.list = list;
    return true;
  }

  private registerApiBuiltins(list: AgentDef[]) {
    const taken = new Set([...list.map(a => a.id), ...Object.keys(this.secrets())]);
    for (const b of API_BUILTINS) {
      // Bind one account per service in place. Never merge IDs, credentials or group references.
      const existing = list.find(a => a.type === "openai" && a.openai && a.apiBuiltin === b.id)
        ?? list.find(a => a.apiBuiltin === undefined && legacyApiBuiltin(a) === b.id);
      if (existing) {
        existing.builtin = b.id;
        if (existing.enabled && needsApiKey(existing)) {
          this.storedApiFields.set(existing, { ...this.storedApiFields.get(existing), enabled: existing.enabled });
          existing.enabled = false;
        }
        continue;
      }
      const p = PROVIDERS.find(p => p.key === b.providers[0])!;
      let id: string = b.id;
      for (let i = 1; taken.has(id); ++i) id = b.id + "-" + i;
      taken.add(id);
      const a: AgentDef = {
        id, builtin: b.id, name: b.name, role: b.role, type: "openai", enabled: false, brand: p.key, color: p.color,
        ...apiCapabilities(), openai: { baseUrl: p.baseUrl, model: p.model!, projectAccess: "run", hasKey: false },
      };
      list.push(a);
      this.pendingApi.add(a);
    }
  }

  private materialize(a: AgentDef) {
    if (!isApiBuiltin(a)) return;
    a.apiBuiltin = a.builtin;
    this.pendingApi.delete(a);
  }

  private save(emit = true) {
    writePrivateJson(this.file, this.list.filter(a => !this.pendingApi.has(a)).map(a => {
      // Prior releases coerce non-Gemini builtin values to the wrong adapter on startup.
      if (a.type !== "openai") return a;
      // The bridge reads this file directly. Like hasKey, requiresKey is not synchronized.
      const openai = a.openai && { ...a.openai, requiresKey: isApiBuiltin(a) || undefined };
      return { ...a, builtin: undefined, openai, ...this.storedApiFields.get(a) };
    }));
    try {
      this.lastWrite = statSync(this.file).mtimeMs;
    } catch {
      /* ignore */
    }
    if (emit) this.emit("changed", this.all());
  }

  /** Antigravity CLI was installed / moved: point the built-in Gemini at the copy in use now. */
  refreshGemini() {
    const a = this.list.find((x) => x.builtin === "gemini");
    const b = geminiBuiltin();
    if (!a || a.cli?.exe === b.cli!.exe) return;
    a.cli = b.cli;
    this.save();
  }

  all(): AgentDef[] {
    // Order the cards, not the serialized array: array order is part of the account sync hash.
    return this.list.map((a) => ({ ...a })).sort((a, b) => rank(a) - rank(b));
  }

  get(id: string) {
    return this.list.find((a) => a.id === id);
  }

  upsert(def: AgentDef, apiKey?: string | null): AgentDef {
    const name = def.name?.trim();
    if (!name) throw new Error("名称不能为空");
    let id = def.id?.trim();
    if (!id) {
      id = (name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "agent") + "-" + Math.random().toString(36).slice(2, 6);
    }
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) throw new Error("id 只能用小写字母、数字和 -");
    if (id === "claude") throw new Error("claude 是组长的保留 id");
    const old = this.get(id);
    if (old?.builtin && !isApiBuiltin(old)) {
      // Native built-ins have a fixed connection.
      Object.assign(old, { name, color: def.color, role: def.role, enabled: def.enabled, avatar: def.avatar ?? old.avatar });
    } else {
      let enabled = def.enabled !== false;
      if (isApiBuiltin(old)) {
        if (def.type !== "openai") throw new Error("内置 API 智能体不能更换接入方式");
        if (apiKey !== undefined) {
          apiKey = apiKey?.trim() || null;
          if (!apiKey) enabled = false;
          else if (needsApiKey(old)) enabled = true;
        }
        if (enabled && !apiKey && needsApiKey(old)) throw new Error("请先保存 API Key 再启用");
      }
      if (def.type !== "cli" && def.type !== "openai") throw new Error("请选择接入方式（命令行 / OpenAI 兼容接口）");
      if (def.type === "cli" && !def.cli?.exe?.trim()) throw new Error("请填写可执行文件路径");
      if (def.type === "openai" && !def.openai?.baseUrl?.trim()) throw new Error("请填写接口地址（Base URL）");
      if (def.type === "openai" && !def.openai?.model?.trim()) throw new Error("请填写模型名");
      if (old?.openai && apiKey === undefined && (def.type !== "openai" || !sameEndpoint(old.openai.baseUrl, def.openai?.baseUrl)) &&
          (old.openai.hasKey || Object.hasOwn(this.secrets(), id))) {
        throw new Error("接口已变更，请填写新 Key 或确认删除原 Key");
      }
      const projectAccess = def.openai?.projectAccess ?? old?.openai?.projectAccess ?? "run";
      if (def.logo != null && !validProviderLogo(def.logo)) throw new Error("Logo 图片格式不正确或文件过大");
      const next: AgentDef = {
        id,
        name,
        type: def.type,
        color: def.color || "#9aa4b2",
        role: def.role ?? "",
        ...(def.type === "openai" ? apiCapabilities(projectAccess) : { canEdit: !!def.canEdit, canRun: !!def.canRun }),
        enabled,
        avatar: def.avatar ?? old?.avatar,
        brand: PROVIDERS.some(p => p.key === def.brand) ? def.brand : undefined,
        logo: def.logo,
        cli: def.type === "cli" ? def.cli : undefined,
        openai: def.type === "openai" ? { baseUrl: def.openai!.baseUrl.trim().replace(/\/+$/, ""), model: def.openai!.model.trim(), projectAccess } : undefined,
        defaultModel: def.type === "cli" ? def.defaultModel?.trim() || undefined : undefined,
        defaultEffort: def.defaultEffort?.trim() || undefined,
      };
      if (next.openai && balanceProvider(next.openai.baseUrl) === "zhipu" &&
          (def.openai?.autoGlmPacks ?? old?.openai?.autoGlmPacks) === false) next.openai.autoGlmPacks = false;
      // Save the new key before changing the endpoint in memory. If encryption fails,
      // the previous endpoint and its credential must remain together.
      if (apiKey !== undefined) this.setSecret(id, apiKey);
      if (next.openai) next.openai.hasKey = !!this.secret(id);
      if (!isApiBuiltin(old) && legacyApiBuiltin(next)) next.apiBuiltin = false;
      if (old) {
        const saved = this.storedApiFields.get(old);
        if (old.type !== def.type || old.openai?.projectAccess !== projectAccess) this.storedApiFields.delete(old);
        else if (saved) {
          delete saved.enabled;
          if (old.role !== next.role) delete saved.role;
        }
        Object.assign(old, next);
        this.materialize(old);
      } else this.list.push(next);
    }
    this.save();
    return { ...this.get(id)! };
  }

  /** 设置 → 各智能体默认模型. API agents keep their model in openai.model (it cannot be empty). */
  setDefaults(id: string, model?: string | null, effort?: string | null, autoGlmPacks?: boolean) {
    const a = this.get(id);
    if (!a) throw new Error("没有这个智能体");
    // undefined / null = keep the current value
    const m = model == null ? (a.type === "openai" ? (a.openai?.model ?? "") : (a.defaultModel ?? "")) : model.trim();
    const e = effort == null ? (a.defaultEffort ?? "") : effort.trim();
    if (a.builtin === "deepseek" && m && !/^[\w.\-:]+$/.test(m)) throw new Error("DeepSeek 模型名只能包含字母、数字和 . : - _");
    if (m && !/^[\w.:\/@-]{1,120}$/.test(m)) throw new Error("模型名只能包含字母、数字和 . : / @ - _");
    if (e && !/^[a-z]{1,20}$/.test(e)) throw new Error("思考等级无效");
    if (a.type === "openai") {
      if (!m) throw new Error("API 智能体必须填写模型名");
      a.openai!.model = m;
      if (typeof autoGlmPacks === "boolean" && balanceProvider(a.openai!.baseUrl) === "zhipu") {
        if (autoGlmPacks) delete a.openai!.autoGlmPacks;
        else a.openai!.autoGlmPacks = false;
      }
    } else {
      a.defaultModel = m || undefined;
    }
    a.defaultEffort = e || undefined;
    this.materialize(a);
    this.save();
    return { ...a };
  }

  remove(id: string) {
    const a = this.get(id);
    if (!a) return;
    if (a.builtin) throw new Error("内置智能体不能删除，可以停用");
    this.list = this.list.filter((x) => x.id !== id);
    this.setSecret(id, null);
    try {
      unlinkSync(path.join(avatarDir(), `${id}.png`));
    } catch {
      /* no avatar */
    }
    this.save();
  }

  /** Save a cropped avatar (PNG data URL from the renderer). */
  setAvatar(id: string, dataUrl: string) {
    const a = this.get(id);
    if (!a || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) throw new Error("没有这个智能体");
    const m = typeof dataUrl === "string" && dataUrl.length <= 900_000 && dataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
    if (!m) throw new Error("头像格式不对或文件过大");
    writeFileSync(path.join(avatarDir(), `${id}.png`), Buffer.from(m[1], "base64"), { mode: 0o600 });
    if (a) {
      a.avatar = `${id}.png`;
      this.materialize(a);
      this.save();
    }
  }

  avatarDataUrl(id: string): string | null {
    const a = this.get(id);
    if (!a?.avatar || a.avatar !== id + ".png" || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(id)) return null;
    try {
      return "data:image/png;base64," + readFileSync(path.join(avatarDir(), a.avatar)).toString("base64");
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------- secrets (encrypted)
  private secrets(): Record<string, string> {
    try {
      return JSON.parse(readFileSync(secretsFile(), "utf8"));
    } catch {
      return {};
    }
  }

  private setSecret(id: string, key: string | null) {
    const s = this.secrets();
    if (!key) delete s[id];
    else s[id] = encryptSecret(key);
    writePrivateJson(secretsFile(), s);
  }

  /** Drafts may still have the original agent ID after changing providers. */
  keyForEndpoint(id?: string, baseUrl?: string): string | null {
    return id && sameEndpoint(this.get(id)?.openai?.baseUrl, baseUrl) ? this.secret(id) : null;
  }

  /** Decrypted key, only for use inside the main process. */
  secret(id: string): string | null {
    if (this.get(id)?.builtin === "deepseek") return deepseekKey() ?? null;
    const v = this.secrets()[id];
    return v ? decryptSecret(v) : null;
  }
}
