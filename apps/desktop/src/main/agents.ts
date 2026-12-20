import { AGY_OLD_ROLE, AGY_ROLE, antigravityAgent, isAntigravity } from "./antigravity";
import { apiCapabilities } from "../../../../packages/bridge/src/apiAccess";
import { agyInstallPath, locateAgy } from "../../../../packages/bridge/src/locate";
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
    role: "更便宜：样板代码、单元测试、文档、第二意见代码评审；能在沙箱里跑构建/测试命令（受 Claude 监管）",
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


export class AgentStore extends EventEmitter {
  private list: AgentDef[] = [];

  private lastWrite = 0;
  // Runtime capabilities follow the turn. Keep the original compatibility flags
  // on disk so merely starting a newer client cannot dirty a synced profile.
  private readonly storedApiFlags = new WeakMap<AgentDef, Pick<AgentDef, "canEdit" | "canRun">>();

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
    for (const a of list) if (a.builtin && a.builtin !== "gemini") a.type = "builtin";
    // built-in Gemini: fixed connection (program found again, args / parser from the app)
    for (const a of list)
      if (a.builtin === "gemini") {
        const b = geminiBuiltin();
        Object.assign(a, { type: "cli", cli: b.cli, canEdit: true, canRun: true });
      }
    // Legacy API entries retain their stored connection metadata for older
    // clients, while the current conversation governs tool authorization.
    for (const a of list) if (a.type === "openai" && a.openai && typeof a.openai === "object") {
      if (a.openai.projectAccess) this.storedApiFlags.set(a, { canEdit: !!a.canEdit, canRun: !!a.canRun });
      a.openai.projectAccess ??= "run";
      Object.assign(a, apiCapabilities(a.openai.projectAccess));
      if (typeof a.role === "string")
        a.role = a.role.replace(/^(通过 API 接入的.+模型)，适合写代码片段、文档、方案和第二意见评审，无法直接访问项目文件。$/, "$1，适合编程、测试、故障排查和代码审查。");
      if (a.role === "本机运行的免费模型（DeepSeek V4.1-Flash 量化版，通过 OpenAI 兼容接口）：适合写文档、注释、简单函数和第二意见评审；速度较慢，不能直接改文件，由 Claude 落地。")
        a.role = "本机运行的免费模型，适合写文档、注释、简单函数和第二意见评审。";
    }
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
    // Built-ins first (ChatGPT, DeepSeek, Gemini), then the user's agents in the order they were added.
    const rank = (a: AgentDef) => (a.builtin ? BUILTINS.findIndex((b) => b.id === a.id) : 100);
    this.list = list.map((a, i) => ({ a, i })).sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i).map((x) => x.a);
    return true;
  }

  private save(emit = true) {
    for (const a of this.list) if (a.type === "openai" && a.openai) a.openai.hasKey = !!this.secret(a.id);
    writePrivateJson(this.file, this.list.map(a => {
      const flags = this.storedApiFlags.get(a);
      return flags && a.type === "openai" ? { ...a, ...flags } : a;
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
    return this.list.map((a) => ({ ...a }));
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
    if (old?.builtin) {
      // Built-ins: only presentation / description / enable can change.
      Object.assign(old, { name, color: def.color, role: def.role, enabled: def.enabled, avatar: def.avatar ?? old.avatar });
    } else {
      if (def.type !== "cli" && def.type !== "openai") throw new Error("请选择接入方式（命令行 / OpenAI 兼容接口）");
      if (def.type === "cli" && !def.cli?.exe?.trim()) throw new Error("请填写可执行文件路径");
      if (def.type === "openai" && !def.openai?.baseUrl?.trim()) throw new Error("请填写接口地址（Base URL）");
      if (def.type === "openai" && !def.openai?.model?.trim()) throw new Error("请填写模型名");
      if (old?.openai?.hasKey && apiKey === undefined && (def.type !== "openai" || !sameEndpoint(old.openai.baseUrl, def.openai?.baseUrl))) {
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
        enabled: def.enabled !== false,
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
      if (old && (old.type !== def.type || old.openai?.projectAccess !== projectAccess)) this.storedApiFlags.delete(old);
      if (old) Object.assign(old, next);
      else this.list.push(next);
    }
    if (apiKey !== undefined) this.setSecret(id, apiKey);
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
    const v = this.secrets()[id];
    return v ? decryptSecret(v) : null;
  }
}
