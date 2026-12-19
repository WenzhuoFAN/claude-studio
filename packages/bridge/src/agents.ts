import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { deepseekKey, locateCodex, locateDsh } from "./locate.js";
import { codexLoggedIn, ensureCodexLogin, looksLikeAuthError } from "./auth.js";
import { isolatedScope, LOG_DIR, runAgent, type AgentResult, type Parser, type Usage } from "./runner.js";
import { readAgents } from "./registry.js";
import { classifyCommand, formatCommands, type CmdRecord } from "./cmdpolicy.js";

export const DEFAULT_TIMEOUT_SEC = Number(process.env.MAO_DEFAULT_TIMEOUT_SEC ?? 900);

export function checkCwd(cwd: string): string {
  if (!path.isAbsolute(cwd)) throw new Error(`cwd must be an absolute path, got: ${cwd}`);
  const abs = path.resolve(cwd);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`cwd is not an existing directory: ${abs}`);
  return abs;
}

/** Paths the user attached to the conversation in place (MAO_PATH_GRANTS, set by the app). */
export interface PathGrant {
  path: string;
  kind: "dir" | "file";
  write: boolean;
}
export function pathGrants(): PathGrant[] {
  if (isolatedScope.getStore()) return [];
  try {
    const l = JSON.parse(process.env.MAO_PATH_GRANTS || "[]");
    return Array.isArray(l) ? l.filter((g) => g && typeof g.path === "string" && path.isAbsolute(g.path) && existsSync(g.path)) : [];
  } catch {
    return [];
  }
}
/** Inside %TEMP% / %TMP% (writable by default in Codex's workspace-write sandbox). */
function inTemp(p: string): boolean {
  const roots = [process.env.TEMP, process.env.TMP, os.tmpdir()].filter((x): x is string => !!x).map((x) => path.resolve(x).toLowerCase());
  const q = path.resolve(p).toLowerCase();
  return roots.some((r) => q === r || q.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
}
/** Folder to hand an agent for a grant (a file's own folder). */
export const grantDir = (g: PathGrant) => (g.kind === "dir" ? g.path : path.dirname(g.path));
/** Told to every file-capable worker. */
export function grantsNote(): string {
  const l = pathGrants();
  if (!l.length) return "";
  return (
    "[Extra paths] The user attached these paths to this task (outside the working directory):\n" +
    l.map((g) => `- ${g.path} (${g.kind === "dir" ? "folder" : "file"}, ${g.write ? "read-write" : "READ-ONLY: do not modify, delete or move anything there"})`).join("\n") +
    (l.some((g) => g.kind === "file") ? "\nFor a file entry only that file is in scope, not the rest of its folder." : "") +
    "\n\n"
  );
}

export function attachDir(): string | null {
  if (isolatedScope.getStore()) return null;
  const d = process.env.MAO_ATTACH_DIR;
  return d && path.isAbsolute(d) && existsSync(d) && statSync(d).isDirectory() ? path.resolve(d) : null;
}

/** An image/file handed to a worker must exist and live in the attachments folder or cwd. */
export function checkReadable(p: string, cwd: string): string {
  if (!path.isAbsolute(p)) throw new Error(`attachment path must be absolute, got: ${p}`);
  const abs = path.resolve(p);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`attachment not found: ${abs}`);
  const inside = (dir: string) => (abs + "").toLowerCase().startsWith(path.resolve(dir).toLowerCase() + path.sep);
  const att = attachDir();
  if (!inside(cwd) && !(att && inside(att))) throw new Error(`attachment must be inside the working directory or the conversation's attachments folder: ${abs}`);
  return abs;
}

// Workers may auto-load CLAUDE.md / AGENTS.md from parent dirs (dsh does), which describe the
// *lead's* job. Tell them plainly that they are the worker.
/** 铁律 from the app (Settings → 铁律), already formatted; "" when none. Comes first in every delegated task. */
export const hardRulesNote = () => (process.env.MAO_HARD_RULES ? process.env.MAO_HARD_RULES.trim() + "\n\n" : "");

const WORKER_PREAMBLE =
  "[Role] You are a worker engineer. A lead engineer delegated the subtask below to you. " +
  "Do it yourself, directly, in the current working directory. Do not delegate, do not plan for other agents, " +
  "and ignore any orchestration / division-of-labour instructions you may find in CLAUDE.md or AGENTS.md files. " +
  "Do not create or modify files outside the working directory. Follow the subtask’s requested output format exactly. " +
  "Otherwise give a short report of your work, changed files and verification.\n\n[Subtask]\n";

// ---------------------------------------------------------------- Claude (as a member)
/** How to run Claude Code as a member: written by the app per conversation (program, model, permission arguments). */
interface ClaudeMember {
  exe: string;
  model: string;
  name?: string;
  color?: string;
  role?: string;
  edit: string[];
  isolated?: string[];
  read: string[];
}
export function claudeMember(): ClaudeMember | undefined {
  try {
    return JSON.parse(readFileSync(process.env.MAO_CLAUDE_MEMBER ?? "", "utf8"));
  } catch {
    return undefined;
  }
}

// `claude -p --output-format stream-json`: system/init, assistant and user messages, then one result.
class ClaudeParser implements Parser {
  private last = "";
  private result?: any;
  private context?: number;
  private errs: string[] = [];
  onEvent(ev: any) {
    if (ev?.type === "assistant" && !ev.parent_tool_use_id) {
      const t = (ev.message?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n").trim();
      if (t) this.last = t;
      const u = ev.message?.usage;
      if (u) this.context = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
    } else if (ev?.type === "result") {
      this.result = ev;
      if (ev.is_error || ev.subtype !== "success") this.errs.push(String(ev.result || (ev.errors ?? []).join("; ") || ev.subtype || "error"));
      const denied = [...new Set((ev.permission_denials ?? []).map((d: any) => String(d?.tool_input?.command ?? d?.tool_name ?? "?").slice(0, 120)))];
      if (denied.length) this.errs.push(`被拒绝的操作（不在这个对话的权限里）：${denied.join("、")}`);
    }
  }
  finalAnswer() { return this.result && !this.result.is_error ? String(this.result.result || this.last) : this.last; }
  usage(): Usage | undefined {
    const u = this.result?.usage;
    if (!u) return undefined;
    const cached = u.cache_read_input_tokens ?? 0;
    const inputTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cached;
    return { inputTokens, cachedInputTokens: cached, outputTokens: u.output_tokens ?? 0, totalTokens: inputTokens + (u.output_tokens ?? 0) };
  }
  contextTokens() { return this.context; }
  errors() { return this.errs; }
  completed() { return !!this.result && !this.result.is_error && this.result.subtype === "success"; }
}

/** A subtask for Claude in a group led by someone else: Claude Code without the bridge (it cannot delegate further). */
export async function delegateToClaude(a: { task: string; cwd: string; readOnly: boolean; timeoutSec?: number; model?: string; resumeId?: string; autoResume?: boolean }): Promise<AgentResult> {
  const cwd = checkCwd(a.cwd);
  const c = claudeMember();
  if (!c) throw new Error("这个对话里没有 Claude 组员");
  const permissions = a.readOnly ? c.read : isolatedScope.getStore() ? c.isolated : c.edit;
  if (!permissions) throw new Error("缺少 Claude 的隔离任务配置，请更新桌面应用");
  if (a.model && !/^[\w.\-:\[\]]+$/.test(a.model)) throw new Error(`invalid Claude model name: ${a.model}`);
  if (a.resumeId && !/^[\w-]{8,80}$/.test(a.resumeId)) throw new Error(`invalid Claude session id: ${a.resumeId}`);
  // A model requested for this task overrides the desktop's choice without adding a second --model.
  const flags = [...permissions];
  if (a.model) {
    const i = flags.indexOf("--model");
    if (i < 0) flags.push("--model", a.model);
    else flags[i + 1] = a.model;
  }
  const env = { ...process.env };
  // ours (the bridge runs on Electron's Node), not for Claude and the programs it starts
  delete env.ELECTRON_RUN_AS_NODE;
  for (const k of Object.keys(env)) if (k.startsWith("MAO_")) delete env[k];
  const once = async (resume?: string) => {
    const r = await runAgent({
      agent: "claude",
      command: c.exe,
      args: ["-p", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--no-chrome", ...(resume ? ["--resume", resume] : []), ...flags],
      env,
      cwd,
      task: hardRulesNote() + (resume ? (a.autoResume ? "[继续同一会话：下面是新的子任务，之前的上下文仍可参考]\n[Subtask]\n" : "[继续之前被中断的工作] ") : grantsNote() + WORKER_PREAMBLE) + a.task,
      timeoutSec: a.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
      parser: new ClaudeParser(),
      meta: { mode: a.readOnly ? "read-only" : "workspace-write" },
    });
    return { ...r, model: a.model || c.model || "默认", sessionId: r.sessionId ?? resume, resumed: !!resume };
  };
  const r = await once(a.resumeId);
  const ch = r.filesChanged;
  if (a.resumeId && !r.ok && !ch.added.length && !ch.modified.length && !ch.deleted.length && /no conversation found|session id/i.test([...r.errors, r.stderrTail].join("\n"))) {
    const fresh = await once();
    return { ...fresh, errors: ["（原来的会话无法继续，已重新开始）", ...fresh.errors] };
  }
  return r;
}

// ---------------------------------------------------------------- Codex
// `codex exec --json` events: thread.started, turn.started, item.started/completed
// (item.type: agent_message | command_execution | file_change | reasoning | error ...),
// turn.completed { usage }, turn.failed { error }.
class CodexParser implements Parser {
  private last = "";
  private errs: string[] = [];
  private u: Usage = {};
  private hasUsage = false;
  private done = false;
  private failed = false;
  onEvent(ev: any) {
    if (ev?.type === "item.completed" && ev.item) {
      const it = ev.item;
      if (it.type === "agent_message" && typeof it.text === "string") this.last = it.text;
      if (it.type === "error" && typeof it.message === "string") {
        // Config warnings show up as error items but do not fail the run.
        if (!/unrecognized configuration setting/i.test(it.message)) this.errs.push(it.message);
      }
    } else if (ev?.type === "turn.completed") {
      this.done = true;
      const us = ev.usage ?? {};
      this.hasUsage = true;
      this.u.inputTokens = (this.u.inputTokens ?? 0) + (us.input_tokens ?? 0);
      this.u.cachedInputTokens = (this.u.cachedInputTokens ?? 0) + (us.cached_input_tokens ?? 0);
      this.u.outputTokens = (this.u.outputTokens ?? 0) + (us.output_tokens ?? 0);
      this.u.reasoningTokens = (this.u.reasoningTokens ?? 0) + (us.reasoning_output_tokens ?? 0);
      this.u.totalTokens = (this.u.inputTokens ?? 0) + (this.u.outputTokens ?? 0);
    } else if (ev?.type === "turn.failed" || ev?.type === "error") {
      this.failed = true;
      this.errs.push(String(ev.error?.message ?? ev.message ?? JSON.stringify(ev)));
    }
  }
  finalAnswer() { return this.last; }
  usage() { return this.hasUsage ? this.u : undefined; }
  errors() { return this.errs; }
  completed() { return this.done && !this.failed; }
}

const LOGIN_WAIT_SEC = Number(process.env.MAO_LOGIN_WAIT_SEC ?? 600);

/** Codex delegation with login recovery: wait for login before running, and retry once after an auth failure. */
export async function delegateToCodex(a: Parameters<typeof delegateToCodexOnce>[0]): Promise<AgentResult> {
  const started = Date.now();
  const notRun = (msg: string): AgentResult => ({
    agent: "codex",
    ok: false,
    status: "auth_required",
    finalAnswer: "",
    filesChanged: { added: [], modified: [], deleted: [] },
    durationSec: Math.round((Date.now() - started) / 100) / 10,
    exitCode: null,
    errors: [msg],
    stderrTail: "",
    logFile: "",
  });
  const pre = await ensureCodexLogin(LOGIN_WAIT_SEC);
  if (pre) return notRun(pre);
  let runArgs = a;
  let fallbackNote: string | undefined;
  let r = await delegateToCodexOnce(runArgs);
  if (a.resumeThreadId && !r.ok && r.status !== "timeout" && r.status !== "cancelled" && !r.filesChanged.modified.length && !r.filesChanged.added.length && !r.filesChanged.deleted.length && /session|thread|not found|no such|resume/i.test(r.errors.join("\n") + r.stderrTail)) {
    runArgs = { ...a, resumeThreadId: undefined };
    r = await delegateToCodexOnce(runArgs);
    fallbackNote = `（原来的 Codex 线程 ${a.resumeThreadId} 无法继续，已重新开始）`;
  }
  if (!r.ok && looksLikeAuthError(r.errors.join("\n") + "\n" + r.stderrTail) && !(await codexLoggedIn())) {
    const again = await ensureCodexLogin(LOGIN_WAIT_SEC);
    r = again ? { ...r, status: "auth_required", errors: [...r.errors, again] } : await delegateToCodexOnce(runArgs);
  }
  return fallbackNote ? { ...r, errors: [fallbackNote, ...r.errors] } : r;
}

async function delegateToCodexOnce(a: {
  task: string;
  cwd: string;
  mode: "read-only" | "workspace-write";
  allowNetwork?: boolean;
  timeoutSec?: number;
  model?: string;
  reasoningEffort?: string;
  images?: string[];
  /** Continue a previous delegation in its own Codex thread (codex exec resume). */
  resumeThreadId?: string;
  autoResume?: boolean;
}): Promise<AgentResult> {
  const cwd = checkCwd(a.cwd);
  const codex = locateCodex();
  if (a.resumeThreadId && !/^[\w-]{8,80}$/.test(a.resumeThreadId)) throw new Error(`invalid Codex thread id: ${a.resumeThreadId}`);
  const resume = !!a.resumeThreadId;
  const args = resume ? ["exec", "resume"] : ["exec"];
  // --image takes several values, so it goes first (the next "--json" ends the list).
  for (const img of a.images ?? []) args.push("--image", checkReadable(img, cwd));
  // 「完全权限」 conversation: an edit task runs without Codex's sandbox (network, files outside cwd)
  const perm = process.env.MAO_PERMISSION;
  // 「计划」 conversation: analysis only, so Codex never gets write access
  if (perm === "plan") a = { ...a, mode: "read-only", allowNetwork: false };
  const sandbox = a.mode === "workspace-write" && perm === "full" && !isolatedScope.getStore() ? "danger-full-access" : a.mode;
  // `exec resume` has no -s / -C / --add-dir: the sandbox goes in as config, the folder is the process cwd
  if (resume) args.push("--json", "--skip-git-repo-check", "-c", `sandbox_mode="${sandbox}"`);
  else args.push("--json", "--skip-git-repo-check", "-s", sandbox, "-C", cwd);
  const att = attachDir();
  if (!resume && att && a.mode === "workspace-write") args.push("--add-dir", att);
  // Writable user paths become extra writable roots; read-only ones need nothing (Codex can read them).
  if (!resume && a.mode === "workspace-write") for (const g of pathGrants()) if (g.write) args.push("--add-dir", grantDir(g));
  // workspace-write also makes %TEMP% writable: a read-only path inside it would be writable too, so drop that root then.
  if (a.mode === "workspace-write" && (isolatedScope.getStore() || pathGrants().some((g) => !g.write && inTemp(g.path))))
    args.push("-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "-c", "sandbox_workspace_write.exclude_slash_tmp=true");
  // Model / effort: explicit argument, else the defaults the launcher put in the env, else Codex's own config.
  const model = a.model || process.env.MAO_CODEX_MODEL;
  const effort = a.reasoningEffort || process.env.MAO_CODEX_EFFORT;
  if (model) {
    if (!/^[\w.\-:]+$/.test(model)) throw new Error(`invalid Codex model name: ${model}`);
    args.push("-m", model);
  }
  if (effort) {
    if (!/^[a-z]+$/.test(effort)) throw new Error(`invalid reasoning effort: ${effort}`);
    args.push("-c", `model_reasoning_effort="${effort}"`);
  }
  // The workspace-write sandbox has no network by default (so `npm install` fails inside Codex).
  const env = { ...process.env };
  // same reach as the lead: network on unless the lead turned it off for this task
  if ((a.allowNetwork ?? true) && a.mode === "workspace-write") {
    args.push("-c", "sandbox_workspace_write.network_access=true");
    // npm's default cache (%LOCALAPPDATA%\npm-cache) is outside the sandbox; keep it in cwd.
    env.npm_config_cache = path.join(cwd, ".npm-cache");
  }
  if (resume) args.push(a.resumeThreadId!);
  args.push("-");
  const prefix = resume
    ? a.autoResume ? "[继续同一会话：下面是新的子任务，之前的上下文仍可参考]\n[Subtask]\n" : "[继续之前被中断的工作] "
    : WORKER_PREAMBLE + grantsNote();
  const r = await runAgent({
    agent: "codex",
    command: codex,
    args,
    env,
    cwd,
    task: hardRulesNote() + prefix + a.task,
    timeoutSec: a.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
    parser: new CodexParser(),
    meta: { mode: a.mode, allowNetwork: !!a.allowNetwork, model: model ?? null, reasoningEffort: effort ?? null, ...(resume ? { resumeThreadId: a.resumeThreadId } : {}) },
  });
  const sessionId = r.sessionId ?? a.resumeThreadId;
  const ctx = sessionId ? codexContext(sessionId) : undefined;
  return { ...r, model: (model || "默认") + (effort ? ` · ${effort}` : ""), sessionId, resumed: resume, ...(ctx ? { contextTokens: ctx.tokens, contextWindow: ctx.window } : {}) };
}

/**
 * How long a Codex thread really is: the prompt size of its LAST model call and the model's context window, from
 * the token_count record Codex writes into its own session file (~/.codex/sessions/YYYY/MM/DD/rollout-…-<id>.jsonl).
 * `codex exec --json` only reports usage summed over every call of the run, which is many times larger.
 * Only the tail of that file is read, and only the token numbers are used.
 */
function codexContext(threadId: string): { tokens: number; window?: number } | undefined {
  if (!/^[\w-]{8,80}$/.test(threadId)) return undefined;
  const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
  const day = (d: Date) => path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  // a resumed thread keeps the file of the day it started: look back a few days
  for (let i = 0; i < 8; i++) {
    const dir = day(new Date(Date.now() - i * 86400_000));
    let name: string | undefined;
    try {
      name = readdirSync(dir).find((f) => f.endsWith(`${threadId}.jsonl`));
    } catch {
      continue;
    }
    if (!name) continue;
    try {
      const file = path.join(dir, name);
      const size = statSync(file).size;
      const len = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(len);
      const fd = openSync(file, "r");
      try {
        readSync(fd, buf, 0, len, size - len);
      } finally {
        closeSync(fd);
      }
      const lines = buf.toString("utf8").split("\n").filter((l) => l.includes('"token_count"'));
      for (let k = lines.length - 1; k >= 0; k--) {
        try {
          const info = JSON.parse(lines[k])?.payload?.info;
          const last = info?.last_token_usage?.input_tokens;
          if (typeof last === "number") return { tokens: last, window: typeof info.model_context_window === "number" ? info.model_context_window : undefined };
        } catch {
          /* a cut-off first line */
        }
      }
    } catch {
      /* unreadable: fall back */
    }
    return undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------- DeepSeek (dsh)
const DSH_COMMAND_RULES =
  "[Commands] You may run shell commands (build, test, lint, git status/diff, reading files) inside the working directory. " +
  "Every command is checked by a supervisor and reviewed by the lead. Do not modify the registry, services, scheduled tasks, permissions, " +
  "environment variables, credentials or anything outside the working directory; do not push or publish; do not download and run scripts; " +
  "do not install global tools. A blocked command ends your run immediately - never retry it another way. " +
  "Note: this sandbox does not allow child processes with an IPC channel (fork), so `node --test` fails with `spawn EPERM`: " +
  "run it as `node --test --experimental-test-isolation=none` instead; if another test runner fails with spawn EPERM, say so in your report (the lead will run it).\n\n";
const DSH_NO_COMMANDS = "[Commands] Do not run any shell commands in this task (the user turned command execution off); only read and edit files.\n\n";

// `dsh --profile headless --json` events: session, status{phase, usage}, thinking, text,
// tool_call, tool_result, final { reason: { kind }, text }.
class DshParser implements Parser {
  private cmds: CmdRecord[] = [];
  private pendingLog: Record<string, unknown>[] = [];
  private abortWhy: string | undefined;
  constructor(
    private cwd: string,
    private roots: string[],
    private commandsAllowed: boolean,
  ) {}
  private text = "";
  private final: string | undefined;
  private errs: string[] = [];
  private u: Usage = {};
  private hasUsage = false;
  private reason: string | undefined;
  onEvent(ev: any) {
    switch (ev?.type) {
      case "text":
        if (typeof ev.text === "string") this.text = ev.text;
        break;
      case "final":
        this.final = typeof ev.text === "string" ? ev.text : this.final;
        this.reason = ev.reason?.kind;
        if (this.reason && this.reason !== "completed") this.errs.push(`dsh finished with reason: ${JSON.stringify(ev.reason)}`);
        break;
      case "status":
        if (ev.phase === "step_end" && ev.usage) {
          const us = ev.usage;
          this.hasUsage = true;
          this.u.inputTokens = (this.u.inputTokens ?? 0) + (us.inputTokens ?? 0) + (us.cacheReadTokens ?? 0);
          this.u.cachedInputTokens = (this.u.cachedInputTokens ?? 0) + (us.cacheReadTokens ?? 0);
          this.u.outputTokens = (this.u.outputTokens ?? 0) + (us.outputTokens ?? 0);
          this.u.totalTokens = (this.u.totalTokens ?? 0) + (us.totalTokens ?? 0);
        }
        break;
      case "tool_call":
        if (/^(pwsh|powershell|bash|shell|sh|cmd|exec|run)$/i.test(String(ev.tool ?? "")) && ev.input?.command) {
          const c: CmdRecord = this.commandsAllowed
            ? classifyCommand(String(ev.input.command), ev.input.workdir ? String(ev.input.workdir) : this.cwd, [this.cwd, ...this.roots])
            : { command: String(ev.input.command), verdict: "block", reason: "用户已在设置里关闭「允许 DeepSeek 执行命令」" };
          // a workdir outside the workspace is itself unusual
          if (c.verdict === "allow" && ev.input.workdir && !this.inRoots(String(ev.input.workdir))) {
            c.verdict = "review";
            c.reason = `在工作目录以外运行：${ev.input.workdir}`;
          }
          this.cmds.push(c);
          this.pendingLog.push({ kind: "cmd_check", ...c });
          if (c.verdict === "block" && !this.abortWhy) this.abortWhy = `blocked command (${c.reason}): ${c.command.slice(0, 200)}`;
        }
        break;
      case "tool_result":
        if (ev.error?.code === "SANDBOX_PREPARATION_FAILED" && !this.abortWhy) {
          this.abortWhy = "DeepSeek 无法在隔离副本中准备沙箱，命令未执行。请检查临时目录，或由组长运行检查。";
          this.pendingLog.push({ kind: "sandbox_acl", cwd: this.cwd });
        }
        break;
      case "error":
        this.errs.push(String(ev.message ?? ev.error ?? JSON.stringify(ev)));
        break;
    }
  }
  private inRoots(p: string) {
    const a = path.resolve(p).toLowerCase();
    return [this.cwd, ...this.roots].some((r) => a === path.resolve(r).toLowerCase() || a.startsWith(path.resolve(r).toLowerCase() + path.sep));
  }
  drain() {
    const log = this.pendingLog;
    this.pendingLog = [];
    return { log, abort: this.abortWhy };
  }
  commands() {
    return this.cmds;
  }
  finalAnswer() { return this.final ?? this.text; }
  usage() { return this.hasUsage ? this.u : undefined; }
  errors() { return this.errs; }
  completed() { return this.reason === "completed"; }
}

/** DeepSeek's default model / thinking level from the registry (设置 → 各智能体默认模型). */
function deepseekDefaults(): { model?: string; effort?: string } {
  const d = readAgents().find((x) => x.builtin === "deepseek");
  return { model: d?.defaultModel?.trim() || undefined, effort: d?.defaultEffort?.trim() || undefined };
}

let dshRouteCache: { provider: string; model: string } | undefined;
/** The provider / model dsh is configured with (only those two values are read from its composed config). */
function dshRoute(dsh: string): { provider: string; model: string } {
  if (dshRouteCache) return dshRouteCache;
  let provider = "deepseek-official";
  let dmodel = "deepseek-flash";
  try {
    const isCmd = /\.(cmd|bat)$/i.test(dsh);
    const out = execFileSync(isCmd ? (process.env.ComSpec ?? "cmd.exe") : dsh, isCmd ? ["/d", "/s", "/c", `""${dsh}" --profile headless --dump-config"`] : ["--profile", "headless", "--dump-config"], {
      encoding: "utf8",
      windowsHide: true,
      windowsVerbatimArguments: isCmd,
      timeout: 30000,
      stdio: ["ignore", "pipe", "ignore"],
    } as Parameters<typeof execFileSync>[2] & { encoding: "utf8" }) as string;
    const block = out.split(/\r?\n(?=- id:)/).find((b) => /^- id: agent-default-model\b/.test(b.trim()));
    const m = block?.match(/^\s*provider:\s*['"]?([\w.-]+)/m);
    const mm = block?.match(/^\s*model:\s*['"]?([\w.:-]+)/m);
    if (m?.[1]) provider = m[1];
    if (mm?.[1]) dmodel = mm[1];
  } catch {
    /* defaults */
  }
  return (dshRouteCache = { provider, model: dmodel });
}

/** A --patch overlay that sets dsh's model / reasoning effort for this one run. */
function dshModelPatch(dsh: string, model: string | undefined, effort: string | undefined): string | null {
  if (!model && !effort) return null;
  if (model && !/^[\w.\-:]+$/.test(model)) throw new Error(`invalid DeepSeek model name: ${model}`);
  if (effort && !/^[a-z]+$/.test(effort)) throw new Error(`invalid reasoning effort: ${effort}`);
  const route = dshRoute(dsh);
  const provider = route.provider;
  // dsh requires provider + model together; without a chosen model keep the profile's default one.
  const useModel = model || route.model;
  const lines = ["- id: agent-default-model", "  config:", `    provider: ${provider}`, `    model: ${useModel}`];
  // Harness treats null as "use the provider default" (normally High). Only off disables thinking.
  if (effort) lines.push(`    reasoningEffort: ${effort}`);
  const dir = path.join(LOG_DIR, "dsh-patches");
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `model-${useModel}-${effort ?? "default"}.yml`);
  writeFileSync(f, lines.join("\n") + "\n");
  return f;
}

export async function delegateToDeepseek(a: { task: string; cwd: string; timeoutSec?: number; model?: string; asLead?: boolean }): Promise<AgentResult> {
  const cwd = checkCwd(a.cwd);
  if (process.env.MAO_PERMISSION === "plan") throw new Error("计划模式下 DeepSeek 不支持只读执行");
  const dsh = locateDsh();
  const def = deepseekDefaults();
  const model = a.model || def.model;
  // Older Studio versions offered medium. Official Harness routes reject it before sending
  // a request, so use DeepSeek's documented medium → high mapping, including in the run log.
  const effort = def.effort === "medium" && ["deepseek-official", "deepseek-account"].includes(dshRoute(dsh).provider) ? "high" : def.effort;
  const patchFile = dshModelPatch(dsh, model, effort);
  const key = deepseekKey();
  const env = { ...process.env };
  if (key) env.DEEPSEEK_API_KEY = key;
  // dsh's file tools may also write under os.tmpdir(): a read-only path inside %TEMP% would be writable,
  // so give it a temp folder of its own then.
  if (isolatedScope.getStore() || pathGrants().some((g) => !g.write && inTemp(g.path))) {
    const t = isolatedScope.getStore() ? path.join(cwd, ".cache", "tmp") : path.join(LOG_DIR, "dsh-tmp");
    mkdirSync(t, { recursive: true });
    env.TEMP = env.TMP = env.TMPDIR = t;
  }
  // The workspace of a headless dsh run is its cwd; `workspace-write` lets it edit only there.
  // (--add-dir is for *additional* dirs, so it is not needed for cwd itself.)
  const dshArgs = ["--profile", "headless", "--json", "--permission-mode", "workspace-write", "--approval-policy", "never"];
  // Let it read the conversation's attachments (the path is quoted for cmd: the app data folder has spaces).
  const att = attachDir();
  if (att) dshArgs.push("--add-dir", /\.(cmd|bat)$/i.test(dsh) ? `"${att}"` : att);
  // Writable user paths: extra writable dirs (its sandbox may need the same 「完全控制」 as the project folder).
  for (const g of pathGrants()) if (g.write) dshArgs.push("--add-dir", /\.(cmd|bat)$/i.test(dsh) ? `"${grantDir(g)}"` : grantDir(g));
  // The model override is a launcher flag: it goes before the profile's own args.
  if (patchFile) dshArgs.splice(2, 0, "--patch", /\.(cmd|bat)$/i.test(dsh) ? `"${patchFile}"` : patchFile);
  dshArgs.push("-");
  const isCmd = /\.(cmd|bat)$/i.test(dsh);
  return runAgent({
    agent: "deepseek",
    command: isCmd ? (process.env.ComSpec ?? "cmd.exe") : dsh,
    // cmd /s /c ""C:\path with spaces\dsh.cmd" args" — all args are fixed flags, the task goes via stdin.
    args: isCmd ? ["/d", "/s", "/c", `""${dsh}" ${dshArgs.join(" ")}"`] : dshArgs,
    windowsVerbatimArguments: isCmd,
    cwd,
    env,
    task: hardRulesNote() + (a.asLead ? "" : WORKER_PREAMBLE + grantsNote() + (process.env.MAO_DSH_COMMANDS !== "0" ? DSH_COMMAND_RULES : DSH_NO_COMMANDS)) + a.task,
    timeoutSec: a.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
    parser: new DshParser(cwd, [...(att ? [att] : []), ...pathGrants().filter((g) => g.write).map(grantDir)], !a.asLead && process.env.MAO_DSH_COMMANDS !== "0"),
    secrets: key ? [key] : [],
  }).then((r) => ({ ...r, model: (model || "默认") + (effort ? ` · ${effort}` : "") }));
}

const ANSWER_MAX = 12000;

/** Human/LLM-friendly text block for the MCP tool result. */
export function formatResult(r: AgentResult): string {
  const fc = r.filesChanged;
  const files = [
    ...fc.added.map((f) => `  + ${f}`),
    ...fc.modified.map((f) => `  ~ ${f}`),
    ...fc.deleted.map((f) => `  - ${f}`),
  ];
  const lines = [
    `agent: ${r.agent}   status: ${r.status}   duration: ${r.durationSec}s   exit: ${r.exitCode}`,
    r.usage ? `tokens: ${JSON.stringify(r.usage)}` : "tokens: (not reported)",
    r.model ? `model: ${r.model}` : "",
    r.sessionId ? (r.resumed ? `session: resumed ${r.sessionId}` : "session: new") : "",
    `files changed (${files.length}):`,
    ...(files.length ? files : ["  (none)"]),
    r.errors.length ? `errors:\n  ${r.errors.join("\n  ")}` : "",
    !r.ok && r.stderrTail ? `stderr (tail):\n${r.stderrTail.slice(-1500)}` : "",
    r.commands?.length ? formatCommands(r.commands) : "",
    `log: ${r.logFile}`,
    "",
    "----- final answer -----",
    // a member that pastes whole files would fill the lead's context: the full text stays in the log
    r.finalAnswer.length > ANSWER_MAX ? r.finalAnswer.slice(0, ANSWER_MAX) + `\n…(answer truncated at ${ANSWER_MAX} chars; full text in the log above — read the changed files instead)` : r.finalAnswer || "(empty)",
  ];
  return lines.filter((l) => l !== "").join("\n");
}
