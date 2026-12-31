// Agent registry (agents.json, maintained by the desktop app) and generic adapters.
//   builtin  -> codex / deepseek (existing code paths); gemini is built in too but runs as a cli agent (Antigravity CLI)
//   cli      -> any command-line agent: args template with {task} {cwd} {model}, task via stdin or arg
//               (or stdin as one stream-json message, Antigravity CLI's --input-format stream-json),
//               output plain text or JSONL (answerField = dotted path of the final answer)
//   openai   -> OpenAI-compatible chat API. Run by the desktop app (it holds the encrypted key); the bridge
//               calls the app over 127.0.0.1 with a per-session token, so keys never reach this process.
import type { ApiChat } from "./apiChat.js";
import type { ApiTool } from "./apiTools.js";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { addUsage, AgyUsage, normalizeUsage } from "./usage.js";
import { sessionUsage } from "./sessions.js";
import { apiCapabilities } from "./apiAccess.js";
import { apiRole } from "./apiRole.js";
import { deepseekApi } from "./deepseek.js";
import { supportsAgyNoSlash } from "./cliOptions.js";
import { agyWorkspaceArgs } from "./agyPermissions.js";
import type { ComputerReply } from "./computer.js";
import { freshUserEnv, locateAgy } from "./locate.js";
import { heartbeat } from "./stall.js";
import { isolatedScope, delegationScope, LOG_DIR, cancellers, preCancelled, reportTask, runAgent, type AgentResult, type Parser, type Usage, type WorkerContinuation } from "./runner.js";
import { attachDir, claudeMember, grantDir, grantsNote, hardRulesNote, pathGrants } from "./agents.js";

export type ApiBuiltin = "glm" | "kimi";

export interface AgentDef {
  id: string;
  name: string;
  /** Built-in member (not deletable). Gemini uses the CLI adapter, GLM and Kimi use the API adapter. */
  builtin?: "codex" | "deepseek" | "gemini" | ApiBuiltin;
  /** Older clients treat any non-Gemini builtin as a CLI tool. Persist API identity separately.
   * false distinguishes an intentionally added, removable account from a pre-upgrade record. */
  apiBuiltin?: ApiBuiltin | false;
  type: "builtin" | "cli" | "openai";
  color: string;
  role: string;
  canEdit: boolean;
  canRun: boolean;
  enabled: boolean;
  avatar?: string;
  /** Provider logo override from the bundled brand catalog; inferred from the API endpoint by default. */
  brand?: string;
  /** Optional user-supplied PNG mark for a provider outside the bundled catalog. */
  logo?: string;
  cli?: {
    exe: string;
    args: string;
    /** "stream-json": stdin gets one {"event":"user","message":{"content":task}} line (Antigravity CLI) */
    input: "stdin" | "arg" | "stream-json";
    output: "text" | "jsonl";
    answerField?: string;
    healthCmd?: string;
    loginCmd?: string;
  };
  openai?: { baseUrl: string; model: string; hasKey?: boolean; requiresKey?: boolean; autoGlmPacks?: boolean; projectAccess?: "text" | "read" | "edit" | "run" };
  /** Default model when Claude does not pass one (DeepSeek, CLI agents via {model}). API agents use openai.model. */
  defaultModel?: string;
  /** Default reasoning / thinking level (DeepSeek, CLI agents via {effort}, API agents as reasoning_effort). */
  defaultEffort?: string;
}

/**
 * Fill {task} {cwd} {model} {effort} in an args template. A {model}/{effort} token that ends up empty is
 * dropped together with the flag right before it ("-m {model}" with no model → nothing).
 */
export function fillArgs(template: string, vars: { cwd: string; task: string; model: string; effort: string; dirs?: string }): string[] {
  const toks = splitArgs(template ?? "");
  const out: string[] = [];
  for (const tok of toks) {
    if ((tok === "{model}" && !vars.model) || (tok === "{effort}" && !vars.effort) || (tok === "{dirs}" && !vars.dirs)) {
      if (out.length && out[out.length - 1].startsWith("-")) out.pop();
      continue;
    }
    // Replace once. Task text may contain replacement patterns such as $&
    // and directory names may themselves contain a template placeholder.
    const v = tok.replace(/\{(cwd|model|effort|dirs|task)\}/g, (_, key: keyof typeof vars) => vars[key] ?? "");
    if (v !== "") out.push(v);
  }
  return out;
}

/** Claude as a member (a group led by someone else): not in agents.json, the app says when it is there. */
const CLAUDE: AgentDef = { id: "claude", name: "Claude", type: "builtin", color: "", role: "架构设计、复杂实现、疑难排查、代码审查", canEdit: true, canRun: true, enabled: true };

export function readAgents(): AgentDef[] {
  const list = readRegistry();
  if (!process.env.MAO_CLAUDE_MEMBER) return list;
  const profile = claudeMember();
  return [{
    ...CLAUDE,
    name: typeof profile?.name === "string" && profile.name.trim() ? profile.name : CLAUDE.name,
    role: typeof profile?.role === "string" ? profile.role : CLAUDE.role,
    color: typeof profile?.color === "string" ? profile.color : CLAUDE.color,
  }, ...list];
}

/** Retain explicit pins even when they equal the configured default. */
export function memberOverrides(): Record<string, { model?: string; effort?: string | null }> {
  try {
    const choice = JSON.parse(process.env.MAO_AGENT_MODELS || "{}");
    if (choice && typeof choice === "object" && !Array.isArray(choice)) return choice;
  } catch {
    // No valid overrides.
  }
  return {};
}

function readRegistry(): AgentDef[] {
  const f = process.env.MAO_AGENTS_PATH;
  if (!f) return []; // standalone bridge with the original built-in tools
  try {
    const list: AgentDef[] = JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    if (!Array.isArray(list) || list.some(a => !a || typeof a.id !== "string" || !a.id)) throw new Error("invalid registry");
    // this conversation's own choice (composer) wins over 设置's default
    const ov = memberOverrides();
    return list.map((stored) => {
      // The app says which engine DeepSeek has on this device.
      const a = process.env.MAO_DEEPSEEK_API === "1" ? deepseekApi(stored) : stored;
      if (typeof a.name !== "string" || !a.name) a.name = a.id;
      if (a.type === "openai" && a.openai) {
        Object.assign(a, apiCapabilities(a.openai.projectAccess));
        a.role = apiRole(a.role);
        // Local registry only: keep the synced enable switch intact when the credential is unavailable.
        if (a.openai.requiresKey && !a.openai.hasKey) a.enabled = false;
      }
      const choice = ov[a.id];
      if (!choice) return a;
      return {
        ...a,
        defaultModel: choice.model || a.defaultModel,
        // null explicitly suppresses an incompatible default for this model only.
        defaultEffort: choice.effort === null ? "" : choice.effort || a.defaultEffort,
        ...(a.openai && choice.model ? { openai: { ...a.openai, model: choice.model } } : {}),
      };
    });
  } catch {
    throw new Error("无法读取本轮已同步的智能体配置。请在工作室设置中检查账号同步状态，重新开始本轮后再委派。");
  }
}

/** Split a command line into tokens, honouring "double quotes". */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2]);
  return out;
}

function getPath(obj: any, dotted: string): unknown {
  return dotted.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

class GenericParser implements Parser {
  private lines: string[] = [];
  private answer = "";
  /** Streamed answer pieces (events with delta: true), joined per assistant turn. */
  private streamed = "";
  private use: Usage | undefined;
  private failed = false;
  private errs: string[] = [];
  private agyText = new Map<number, string>();
  private agyLast = { step: -1, text: "" };
  private agyToolStep = -1;
  private agyResponse?: string;
  private agyResult = false;
  constructor(private mode: "text" | "jsonl", private field?: string, readonly meter = new AgyUsage()) {}
  onRaw(line: string) {
    if (this.mode === "text") this.lines.push(line);
  }
  onEvent(ev: any) {
    if (this.mode === "text") {
      this.lines.push(JSON.stringify(ev));
      return;
    }
    const step = ev?.step_update;
    this.meter.step(step);
    if (step && Number.isSafeInteger(step.step_index)) {
      if (step.step_type === "agent_response") {
        if (typeof step.text_delta === "string")
          this.agyText.set(step.step_index, (this.agyText.get(step.step_index) ?? "") + step.text_delta);
        if (step.state === "DONE") {
          if (step.step_index >= this.agyLast.step) this.agyLast = { step: step.step_index, text: this.agyText.get(step.step_index) ?? "" };
          this.agyText.delete(step.step_index);
        }
      } else if (step.step_type === "tool") this.agyToolStep = Math.max(this.agyToolStep, step.step_index);
    }
    const v = this.field ? getPath(ev, this.field) : (ev?.text ?? ev?.message ?? ev?.content);
    if (ev?.role === "user") {
      // echo of the task, never the answer
    } else if (typeof v === "string" && v.trim() !== "") {
      if (ev?.delta === true) this.streamed += v;
      else this.answer = v;
    } else if (ev?.type === "tool_use" && this.streamed) {
      // Text before a tool call is commentary; keep only the last turn's text.
      this.answer = this.streamed;
      this.streamed = "";
    }
    this.use = normalizeUsage(ev?.stats ?? ev?.usage) ?? this.use;
    if (ev?.type === "result" && ev.status && ev.status !== "success") this.failed = true;
    if (ev?.type === "error" || ev?.error) this.errs.push(String(ev.error?.message ?? ev.error ?? ev.message ?? "error"));
    // Antigravity CLI: {"event":"result","result":{"status":"SUCCESS"|"ERROR","error":…,"denied_actions":[…]}}
    const r = ev?.event === "result" ? ev.result : undefined;
    if (r && typeof r === "object") {
      this.agyResult = true;
      this.use = this.meter.finish(r.usage, r.conversation_id);
      if (typeof r.response === "string") this.agyResponse = r.response.trim();
      if (r.status && String(r.status).toUpperCase() !== "SUCCESS") this.failed = true;
      if (r.error) this.errs.push(String(r.error.message ?? r.error));
      if (Array.isArray(r.denied_actions) && r.denied_actions.length) {
        this.errs.push(`被拒绝的操作（无界面模式不能弹窗确认）：${r.denied_actions.map((d: any) => d?.display_name ?? d?.action ?? "?").join("、")}`);
        if (!this.finalAnswer()) {
          this.failed = true;
          this.errs.push("智能体在权限要求处停止，未返回最终答复。只读任务请使用文件读取和搜索工具，需运行命令的任务请由有权限的成员执行。");
        }
      }
    }
  }
  finalAnswer() {
    if (this.mode === "text") return this.lines.join("\n").trim();
    if (this.agyResponse !== undefined || this.agyLast.step >= 0) {
      // Antigravity may omit result.response. Only a completed assistant
      // response after the last tool call is a final answer.
      return this.agyResponse || (this.agyLast.step > this.agyToolStep ? this.agyLast.text.trim() : "");
    }
    return (this.streamed || this.answer).trim();
  }
  usage() {
    return this.agyResult ? this.use : this.use ?? this.meter.finish(undefined);
  }
  errors() {
    return this.errs;
  }
  completed() {
    return !this.failed;
  }
}

/** The answer in a CLI agent's complete stdout, parsed the same way as a real delegation. */
export function extractAnswer(c: NonNullable<AgentDef["cli"]>, stdout: string): string {
  if (c.output !== "jsonl") return stdout.trim();
  const p = new GenericParser("jsonl", c.answerField || undefined);
  for (const line of stdout.split(/\r?\n/)) {
    try {
      p.onEvent(JSON.parse(line));
    } catch {
      /* not JSON */
    }
  }
  return p.finalAnswer() || stdout.trim();
}

export function isAgyAgent(def: AgentDef): boolean {
  return def.builtin === "gemini" || /(^|[\\/])agy(\.(exe|cmd|bat))?$/i.test(def.cli?.exe ?? "");
}

/** Run a registered CLI agent. Exit code 0 = success. */
export async function runCliAgent(def: AgentDef, task: string, cwd: string, timeoutSec: number, model?: string, resumeId?: string, readOnly = false, autoResume = false, continuation?: WorkerContinuation, replyOnly = false): Promise<AgentResult> {
  let c = def.cli!;
  // built-in Gemini: the app's own Antigravity CLI, else the user's (it may have been installed after agents.json was written)
  if (def.builtin === "gemini") {
    const exe = locateAgy();
    if (!exe) throw new Error("没有找到 Antigravity CLI：在 设置 → 智能体 → Gemini 里一键安装");
    c = { ...c, exe };
  }
  if (!c.exe) throw new Error(`智能体 ${def.name} 没有设置可执行文件`);
  const isScript = /\.(cmd|bat)$/i.test(c.exe);
  if (isScript && c.input === "arg") throw new Error(`${def.name}: .cmd/.bat 程序只支持通过 stdin 传任务（避免命令行注入）`);
  const useModel = model || def.defaultModel || "";
  // {dirs}: the folders of the paths the user attached (comma-separated, e.g. Gemini's --include-directories)
  const dirs = [...new Set(pathGrants().map(grantDir))].join(",");
  const agy = isAgyAgent(def);
  const plan = readOnly || process.env.MAO_PERMISSION === "plan";
  const started = Date.now();
  const remaining = () => Math.ceil((started + timeoutSec * 1000 - Date.now()) / 1000);
  const conversationId = agy && resumeId && /^[\w-]{8,80}$/.test(resumeId) ? resumeId : undefined;
  const quote = (a: string) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const run = async (conversation?: string, retryRead = false): Promise<AgentResult> => {
    const prefix = conversation && autoResume && !continuation ? "[继续同一会话：下面是新的子任务]\n" : "";
    const readOnlyNote = agy && plan && !replyOnly
      ? "[只读审查] 仅使用读取文件、列目录、搜索内容等专用工具。不要调用终端、执行命令或修改文件；遇到权限限制也要汇报已核查的文件和实际结论。\n"
      : "";
    const retry = retryRead ? "[读取重试] 上一次文件读取被拒绝。请在已授权的工作目录内使用相对路径和专用文件读取工具重新核查，需要其他路径时说明具体缺失项。\n" : "";
    const prompt = hardRulesNote() + grantsNote() + prefix + readOnlyNote + retry + (conversation && continuation ? continuation.delta : task);
    const args = fillArgs(c.args ?? "", { cwd, task: c.input === "arg" ? prompt : "", model: useModel, effort: def.defaultEffort || "", dirs });
    const stdin = c.input === "stdin" ? prompt : c.input === "stream-json" ? JSON.stringify({ event: "user", message: { content: prompt } }) + "\n" : "";
    if (c.input === "arg" && !(c.args ?? "").includes("{task}")) args.push(prompt);
    // Antigravity follows the conversation's permission like the lead: 计划 (or a read-only discussion) = plan,
    // otherwise auto (edits and commands, checked by agy's own safety review; headless accept-edits would deny commands)
    if (agy) {
      if (replyOnly && !args.some(arg => arg.startsWith("--disable-slash-commands")) && await supportsAgyNoSlash(c.exe))
        args.unshift("--disable-slash-commands");
      const full = !plan && process.env.MAO_PERMISSION === "full" && !isolatedScope.getStore();
      if (full) args.unshift("--dangerously-skip-permissions");
      if (conversation) args.unshift("--conversation", conversation);
      const mode = plan ? "plan" : "auto";
      const i = args.indexOf("--mode");
      if (i >= 0 && i + 1 < args.length) args[i + 1] = mode;
      else {
        const inlineMode = args.findIndex(arg => arg.startsWith("--mode="));
        if (inlineMode >= 0) args[inlineMode] = "--mode=" + mode;
        else args.unshift("--mode", mode);
      }
      if (plan) {
        for (let k = args.length - 1; k >= 0; k--) {
          if (/^--dangerously-skip-permissions(?:=|$)/.test(args[k])) args.splice(k, 1);
        }
      }
      // Keep any explicit custom session settings. Native built-in Gemini gets
      // the actual working directory and authorized extra paths every turn.
      const customSettings = args.some(arg => /^--settings(?:=|$)/.test(arg));
      const attachment = attachDir();
      const extraPaths = [...pathGrants().map(g => g.path), ...(attachment ? [attachment] : [])];
      args.unshift(...(full || customSettings || isScript ? ["--add-dir", cwd] : agyWorkspaceArgs(cwd, extraPaths, plan)));
    }
    const { env, secrets } = freshUserEnv();
    const parser = new GenericParser(c.output, c.answerField, new AgyUsage(conversation, conversation ? continuation?.checkpoint ?? sessionUsage(def.id, conversation) : undefined));
    const r = await runAgent({
      env,
      secrets,
      agent: def.id,
      command: isScript ? (process.env.ComSpec ?? "cmd.exe") : c.exe,
      args: isScript ? ["/d", "/s", "/c", `""${c.exe}" ${args.map(quote).join(" ")}"`] : args,
      windowsVerbatimArguments: isScript,
      cwd,
      task: stdin,
      meta: { mode: plan ? "read-only" : "workspace-write" },
      timeoutSec: Math.max(1, remaining()),
      parser,
    });
    return { ...r, model: (c.args ?? "").includes("{model}") ? useModel || "默认" : undefined, sessionId: r.sessionId ?? conversation, sessionTotal: parser.meter.checkpoint?.total, usageCheckpoint: parser.meter.checkpoint, resumed: !!conversation };
  };
  const r = await run(conversationId);
  const changes = r.filesChanged;
  const scope = delegationScope.getStore();
  const canRetry = !r.ok && r.status !== "timeout" && r.status !== "cancelled" && remaining() > 0 && (!scope || !preCancelled.has(scope)) && !changes.added.length && !changes.modified.length && !changes.deleted.length;
  if (agy && plan && canRetry && r.status === "failed" && /被拒绝的操作[^\n]*(?:ReadFile|read_file|view_file|读取文件)|permission[^\n]*read_file/i.test([...r.errors, r.stderrTail].join("\n"))) {
    const fresh = await run(undefined, true);
    const usage: Usage = {};
    addUsage(usage, r.usage);
    addUsage(usage, fresh.usage);
    return { ...fresh, usage, durationSec: (Date.now() - started) / 1000,
      errors: fresh.ok ? fresh.errors : ["已在本轮授权目录内自动重试文件读取，仍未完成。", ...fresh.errors] };
  }
  if (conversationId && canRetry && /conversation|not found|no such|resume|invalid/i.test([...r.errors, r.stderrTail].join("\n"))) {
    const fresh = await run();
    const usage: Usage = {};
    addUsage(usage, r.usage);
    addUsage(usage, fresh.usage);
    return { ...fresh, usage, durationSec: (Date.now() - started) / 1000, errors: ["（原来的会话无法继续，已重新开始）", ...fresh.errors] };
  }
  return r;
}

/** Health / login check of a CLI agent: exit code 0 = ok. No command configured = ok. */
export function cliHealthy(def: AgentDef): Promise<boolean> {
  const cmd = def.cli?.healthCmd?.trim();
  if (!cmd) return Promise.resolve(true);
  const [exe, ...args] = splitArgs(cmd);
  const { env } = freshUserEnv();
  return new Promise((resolve) => execFile(exe, args, { env, windowsHide: true, timeout: 20000, shell: /\.(cmd|bat)$/i.test(exe) }, (err) => resolve(!err)));
}

/** An account whose resource packs may choose the model, unless the conversation or the task names one. */
export const automaticGlm = (a: AgentDef) => a.openai?.autoGlmPacks !== false
  && a.openai?.baseUrl?.trim().replace(/\/+$/, "") === "https://open.bigmodel.cn/api/paas/v4";

/** Ask the desktop app to run an OpenAI-compatible agent (the app holds the key). */
export async function runOpenAiAgent(def: AgentDef, task: string | { brief: string; chat: ApiChat }, cwd: string, timeoutSec: number, model?: string, asLead = false, projectTools = false, image?: ComputerReply["image"], replyOnly = false, tools?: ApiTool[]): Promise<AgentResult> {
  const url = process.env.MAO_APP_URL;
  const token = process.env.MAO_APP_TOKEN;
  const started = Date.now();
  const auto = !model && !memberOverrides()[def.id]?.model && automaticGlm(def);
  const base: AgentResult = {
    agent: def.id,
    ok: false,
    status: "failed",
    finalAnswer: "",
    filesChanged: { added: [], modified: [], deleted: [] },
    durationSec: 0,
    exitCode: null,
    errors: [],
    stderrTail: "",
    logFile: "",
  };
  if (!url || !token) return { ...base, status: "spawn_error", errors: ["API 类智能体只能在桌面版里使用（需要应用保管的密钥）"] };
  const id = delegationScope.getStore();
  const abort = new AbortController();
  if (id && preCancelled.has(id)) return { ...base, status: "cancelled" };
  if (id) {
    cancellers.set(id, () => abort.abort());
    const file = id + "_" + def.id + ".jsonl";
    reportTask({ k: "log", id, who: def.id, file });
    // The desktop writes progress during long streams, including the first call.
    heartbeat(id, "output", undefined, path.join(LOG_DIR, file));
  }
  try {
    const res = await fetch(`${url}/agent/run`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      // readAgents has merged this conversation's overrides. The desktop relay
      // only knows the shared registry, so pass both resolved choices with the call.
      body: JSON.stringify({
        agentId: def.id,
        delegationId: id,
        ...(typeof task === "string" ? { task } : { task: task.brief, chat: task.chat }),
        cwd,
        timeoutSec,
        model: model || def.openai?.model,
        effort: def.defaultEffort,
        ...(auto ? { auto } : {}),
        ...(asLead || projectTools ? { asLead, projectTools, endpoint: def.openai?.baseUrl, access: def.openai?.projectAccess ?? "run" } : {}),
        ...(replyOnly ? { replyOnly: true } : {}),
        ...(image ? { image } : {}),
        ...(tools ? { tools } : {}),
        ...(projectTools && id ? { progressDir: process.env.MAO_LOG_DIR } : {}),
        logDir: asLead || projectTools ? undefined : process.env.MAO_LOG_DIR,
      }),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout((timeoutSec + 15) * 1000)]),
    });
    const j: any = await res.json();
    // A pack ran out and the next model took over. The following steps of this task start there.
    if (auto && j.ok && typeof j.model === "string" && j.model) def.openai!.model = j.model;
    return {
      ...base,
      ok: !!j.ok,
      status: j.ok ? "completed" : j.timeout ? "timeout" : "failed",
      finalAnswer: String(j.text ?? ""),
      ...(Array.isArray(j.more) && j.more.length ? { moreCalls: j.more.map(String) } : {}),
      durationSec: Math.round((Date.now() - started) / 100) / 10,
      usage: j.usage,
      contextTokens: j.usage?.inputTokens,
      model: String(j.model ?? model ?? def.openai?.model ?? ""),
      errors: j.error ? [String(j.error)] : [],
      logFile: String(j.logFile ?? ""),
    };
  } catch (e: any) {
    if (abort.signal.aborted) return { ...base, status: "cancelled" };
    return { ...base, durationSec: Math.round((Date.now() - started) / 100) / 10, errors: [String(e?.message ?? e)] };
  } finally {
    if (id) cancellers.delete(id);
  }
}

export const agentsFile = () => process.env.MAO_AGENTS_PATH ?? "";
export const dirOf = (f: string) => path.dirname(f);
