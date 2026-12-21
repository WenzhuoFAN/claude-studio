import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { deepseekKey, locateCodex, locateDsh } from "./locate.js";
import { codexLoggedIn, ensureCodexLogin, looksLikeAuthError } from "./auth.js";
import { isolatedScope, LOG_DIR, runAgent, type AgentResult, type Parser, type Usage, type WorkerContinuation } from "./runner.js";
import { addUsage, claudeUsage, CodexUsage, normalizeUsage, type UsageCheckpoint } from "./usage.js";
import { codexContext } from "./codexContext.js";
import { claudeAnswer } from "./claudeOutput.js";
import { probeEnv } from "./cliOptions.js";
import type { WorkerProfile } from "./workerReply.js";
import { codexReplyArgs } from "./reply.js";
import { sessionUsage } from "./sessions.js";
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
  "[Worker] Do this yourself. Ignore delegation rules in CLAUDE.md/AGENTS.md. No subdelegation or writes outside cwd. " +
  "Read known paths directly. Batch independent reads, target relevant lines, avoid repeated dumps. Use the requested output format or report changes and checks.\n[Subtask]\n";

/** Compact requests already contain their role. When switching back, the
 * same CLI thread needs the full working rules, even on a continuation. */
function nativeWorkerTask(a: {
  task: string; profile?: WorkerProfile; refresh?: boolean;
  autoResume?: boolean; continuation?: WorkerContinuation;
}, resumed: boolean) {
  const rules = hardRulesNote();
  if (a.profile === "reply") return rules + a.task;
  const input = resumed && a.continuation ? a.continuation.delta : a.task;
  if (!resumed || a.refresh) return rules + grantsNote() + WORKER_PREAMBLE + input;
  if (a.continuation) return rules + input;
  return rules + (a.autoResume ? "[继续同一会话：下面是新的子任务，之前的上下文仍可参考]\n[Subtask]\n" : "[继续之前被中断的工作] ") + input;
}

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
      const blocks = ev.message?.content ?? [];
      const t = blocks.filter((c: any) => c?.type === "text").map((c: any) => claudeAnswer(c.text)).join("\n").trim();
      if (blocks.some((c: any) => c?.type === "tool_use")) this.last = "";
      else if (t) this.last = t;
      const u = ev.message?.usage;
      if (u) this.context = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
    } else if (ev?.type === "result") {
      this.result = ev;
      if (ev.is_error || ev.subtype !== "success") this.errs.push(String(ev.result || (ev.errors ?? []).join("; ") || ev.subtype || "error"));
      const denied = [...new Set((ev.permission_denials ?? []).map((d: any) => String(d?.tool_input?.command ?? d?.tool_name ?? "?").slice(0, 120)))];
      if (denied.length) this.errs.push(`被拒绝的操作（不在这个对话的权限里）：${denied.join("、")}`);
    }
  }
  finalAnswer() { return this.result && !this.result.is_error ? claudeAnswer(this.result.result) || this.last : this.last; }
  usage(): Usage | undefined {
    return claudeUsage(this.result?.usage);
  }
  contextTokens() { return this.context; }
  errors() { return this.errs; }
  completed() { return !!this.result && !this.result.is_error && this.result.subtype === "success"; }
}

/** A fresh attempt replaces the answer, never the previous call's usage. */
function afterRetry(first: AgentResult, latest: AgentResult): AgentResult {
  const usage: Usage = {};
  addUsage(usage, first.usage);
  addUsage(usage, latest.usage);
  return { ...latest, usage, durationSec: first.durationSec + latest.durationSec };
}

/** A subtask for Claude in a group led by someone else: Claude Code without the bridge (it cannot delegate further). */
export async function delegateToClaude(a: { task: string; cwd: string; readOnly: boolean; profile?: WorkerProfile; refresh?: boolean; timeoutSec?: number; model?: string; resumeId?: string; autoResume?: boolean; continuation?: WorkerContinuation }): Promise<AgentResult> {
  const cwd = checkCwd(a.cwd);
  const c = claudeMember();
  if (!c) throw new Error("这个对话里没有 Claude 组员");
  const permissions = a.readOnly ? c.read : isolatedScope.getStore() ? c.isolated : c.edit;
  if (!permissions) throw new Error("缺少 Claude 的隔离任务配置，请更新桌面应用");
  if (a.model && !/^[\w.\-:\[\]]+$/.test(a.model)) throw new Error(`invalid Claude model name: ${a.model}`);
  if (a.resumeId && !/^[\w-]{8,80}$/.test(a.resumeId)) throw new Error(`invalid Claude session id: ${a.resumeId}`);
  // A model requested for this task overrides the desktop's choice without adding a second --model.
  const flags = [...permissions];
  if (a.profile || a.refresh) flags.push("--system-prompt-snapshot", "off");
  if (a.profile) flags.push("--tools", a.profile === "files" ? "Read,Glob,Grep" : "");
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
      task: nativeWorkerTask(a, !!resume),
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
    return { ...afterRetry(r, fresh), errors: ["（原来的会话无法继续，已重新开始）", ...fresh.errors] };
  }
  return r;
}

// ---------------------------------------------------------------- Codex
// `codex exec --json` events: thread.started, turn.started, item.started/completed
// (item.type: agent_message | command_execution | file_change | reasoning | error ...),
// turn.completed { usage }, turn.failed { error }.
class CodexParser implements Parser {
  readonly meter: CodexUsage;
  private thread?: string;
  constructor(resumed?: string, previous?: UsageCheckpoint) {
    this.thread = resumed;
    this.meter = new CodexUsage(resumed, previous);
  }
  private last = "";
  private errs: string[] = [];
  private u: Usage = {};
  private hasUsage = false;
  private done = false;
  private failed = false;
  onEvent(ev: any) {
    if (ev?.type === "thread.started" && ev.thread_id) this.thread = ev.thread_id;
    if (ev?.type === "item.completed" && ev.item) {
      const it = ev.item;
      if (it.type === "agent_message" && typeof it.text === "string") this.last = it.text;
      if (it.type === "error" && typeof it.message === "string") {
        // Config warnings show up as error items but do not fail the run.
        if (!/unrecognized configuration setting/i.test(it.message)) this.errs.push(it.message);
      }
    } else if (ev?.type === "turn.completed") {
      this.done = true;
      this.hasUsage = true;
      addUsage(this.u, this.meter.finish(ev.usage, this.thread));
    } else if (ev?.type === "turn.failed" || ev?.type === "error") {
      if (ev.type === "turn.failed") {
        this.hasUsage = true;
        addUsage(this.u, this.meter.finish(ev.usage, this.thread));
      }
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
    r = afterRetry(r, await delegateToCodexOnce(runArgs));
    fallbackNote = `（原来的 Codex 线程 ${a.resumeThreadId} 无法继续，已重新开始）`;
  }
  if (!r.ok && looksLikeAuthError(r.errors.join("\n") + "\n" + r.stderrTail) && !(await codexLoggedIn())) {
    const again = await ensureCodexLogin(LOGIN_WAIT_SEC);
    r = again ? { ...r, status: "auth_required", errors: [...r.errors, again] } : afterRetry(r, await delegateToCodexOnce(runArgs));
  }
  return fallbackNote ? { ...r, errors: [fallbackNote, ...r.errors] } : r;
}

async function delegateToCodexOnce(a: {
  agentId?: string;
  task: string;
  cwd: string;
  mode: "read-only" | "workspace-write";
  allowNetwork?: boolean;
  timeoutSec?: number;
  model?: string;
  reasoningEffort?: string;
  images?: string[];
  profile?: WorkerProfile;
  refresh?: boolean;
  /** Continue a previous delegation in its own Codex thread (codex exec resume). */
  resumeThreadId?: string;
  continuation?: WorkerContinuation;
  autoResume?: boolean;
}): Promise<AgentResult> {
  const cwd = checkCwd(a.cwd);
  const codex = locateCodex();
  if (a.resumeThreadId && !/^[\w-]{8,80}$/.test(a.resumeThreadId)) throw new Error(`invalid Codex thread id: ${a.resumeThreadId}`);
  const resume = !!a.resumeThreadId;
  const previous = a.resumeThreadId
    ? a.continuation?.checkpoint ?? sessionUsage(a.agentId ?? "codex", a.resumeThreadId) ?? codexContext(a.resumeThreadId)?.checkpoint
    : undefined;
  const parser = new CodexParser(a.resumeThreadId, previous);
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
  if (a.profile) args.push(...codexReplyArgs(a.profile === "files"));
  if (resume) args.push(a.resumeThreadId!);
  args.push("-");
  const r = await runAgent({
    agent: "codex",
    command: codex,
    args,
    env,
    cwd,
    task: nativeWorkerTask(a, resume),
    timeoutSec: a.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
    parser,
    meta: { mode: a.mode, allowNetwork: !!a.allowNetwork, model: model ?? null, reasoningEffort: effort ?? null, ...(resume ? { resumeThreadId: a.resumeThreadId } : {}) },
  });
  const sessionId = r.sessionId ?? a.resumeThreadId;
  const ctx = sessionId ? codexContext(sessionId) : undefined;
  return { ...r, model: (model || "默认") + (effort ? ` · ${effort}` : ""), sessionId, resumed: resume, usageCheckpoint: parser.meter.checkpoint, ...(ctx ? { contextTokens: ctx.tokens, contextWindow: ctx.window } : {}) };
}

// ---------------------------------------------------------------- DeepSeek (dsh)
const DSH_COMMAND_RULES =
  "[Commands] You may run shell commands (build, test, lint, git status/diff, reading files) inside the working directory. " +
  "Every command is checked by a supervisor and reviewed by the lead. Do not modify the registry, services, scheduled tasks, permissions, " +
  "environment variables, credentials or anything outside the working directory; do not push or publish; do not download and run scripts; " +
  "do not install global tools. A blocked command ends your run immediately - never retry it another way. " +
  "Note: this sandbox does not allow child processes with an IPC channel (fork), so `node --test` fails with `spawn EPERM`: " +
  "run it as `node --test --experimental-test-isolation=none` instead; if another test runner fails with spawn EPERM, say so in your report (the lead will run it).\n\n";
const DSH_NO_COMMANDS = "[Read-only task] Read and analyze relevant files. Do not write files or run shell commands.\n\n";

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
        if (ev.phase === "step_end") {
          const us = ev.usage ?? {};
          this.hasUsage = true;
          addUsage(this.u, normalizeUsage({
            inputTokens: us.inputTokens === undefined ? undefined : us.inputTokens + (us.cacheReadTokens ?? 0),
            cachedInputTokens: us.cacheReadTokens, outputTokens: us.outputTokens, totalTokens: us.totalTokens,
          }));
        }
        break;
      case "tool_call":
        if (/^(pwsh|powershell|bash|shell|sh|cmd|exec|run)$/i.test(String(ev.tool ?? "")) && ev.input?.command) {
          const c: CmdRecord = this.commandsAllowed
            ? classifyCommand(String(ev.input.command), ev.input.workdir ? String(ev.input.workdir) : this.cwd, [this.cwd, ...this.roots])
            : { command: String(ev.input.command), verdict: "block", reason: "本次为只读任务" };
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

// Only omit built-in tool descriptions that are already outside this
// assignment's contract. Never change permission, policy or user plugins.
const DSH_DELEGATION = ["tool-agent-team", "tool-subagent-control", "tool-subagent", "tool-subagent-fork"];
const DSH_COMMANDS = [...DSH_DELEGATION, "tool-bash", "tool-pwsh"];
const DSH_NATIVE = [...DSH_COMMANDS, "tool-jobs", "tool-fs", "tool-fs-search", "tool-skill", "tool-workflow", "tool-todo", "tool-goal", "tool-web"];
interface DshRoute { provider: string; model: string; tools: Set<string> }
let dshRouteCache: DshRoute | undefined;
/** Retain only routing identifiers and known native tool IDs. Unknown profiles
 * keep their original tools. The temporary patch never touches user settings. */
function dshRoute(dsh: string): DshRoute {
  if (dshRouteCache) return dshRouteCache;
  let provider = "deepseek-official";
  let dmodel = "deepseek-flash";
  const tools = new Set<string>();
  let scratch: string | undefined;
  try {
    // Inspect the headless profile outside the project. Older launchers may
    // treat --dump-config as a normal invocation and create files.
    scratch = mkdtempSync(path.join(os.tmpdir(), "studio-dsh-probe-"));
    const isCmd = /\.(cmd|bat)$/i.test(dsh);
    const out = execFileSync(isCmd ? (process.env.ComSpec ?? "cmd.exe") : dsh, isCmd ? ["/d", "/s", "/c", `""${dsh}" --profile headless --dump-config"`] : ["--profile", "headless", "--dump-config"], {
      encoding: "utf8",
      cwd: scratch,
      env: probeEnv(scratch),
      windowsHide: true,
      windowsVerbatimArguments: isCmd,
      timeout: 10000,
      stdio: ["ignore", "pipe", "ignore"],
    } as Parameters<typeof execFileSync>[2] & { encoding: "utf8" }) as string;
    const blocks = out.split(/\r?\n(?=- id:)/);
    for (const entry of blocks) {
      const id = /^- id: (tool-[\w-]+)\s*$/m.exec(entry)?.[1];
      if (!id || !DSH_NATIVE.includes(id)) continue;
      const module = /^ +name: *['"]?([^'"\s]+)['"]? *\r?$/m.exec(entry)?.[1];
      if (module === "@deepseek-ai/dsh-" + (id === "tool-subagent-fork" ? "tool-subagent" : id)) tools.add(id);
    }
    const block = blocks.find((b) => /^- id: agent-default-model\b/.test(b.trim()));
    const m = block?.match(/^\s*provider:\s*['"]?([\w.-]+)/m);
    const mm = block?.match(/^\s*model:\s*['"]?([\w.:-]+)/m);
    if (m?.[1]) provider = m[1];
    if (mm?.[1]) dmodel = mm[1];
  } catch {
    /* defaults */
  } finally {
    if (scratch) try { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
  }
  return (dshRouteCache = { provider, model: dmodel, tools });
}

/** Model, effort and eligible headless tool overlays apply to one call only. */
function dshPatch(dsh: string, model: string | undefined, effort: string | undefined, scope: "reply" | "read" | "edit"): string | null {
  if (model && !/^[\w.\-:]+$/.test(model)) throw new Error(`invalid DeepSeek model name: ${model}`);
  if (effort && !/^[a-z]+$/.test(effort)) throw new Error(`invalid reasoning effort: ${effort}`);
  const route = dshRoute(dsh);
  const provider = route.provider;
  // dsh requires provider + model together; without a chosen model keep the profile's default one.
  const useModel = model || route.model;
  const lines = model || effort ? ["- id: agent-default-model", "  config:", `    provider: ${provider}`, `    model: ${useModel}`] : [];
  // Harness treats null as "use the provider default" (normally High). Only off disables thinking.
  if (effort) lines.push(`    reasoningEffort: ${effort}`);
  const omitted = scope === "reply" ? DSH_NATIVE : scope === "read" ? DSH_COMMANDS : DSH_DELEGATION;
  for (const id of omitted) if (route.tools.has(id)) lines.push("- id: " + id, "  disabled: true");
  if (!lines.length) return null;
  const dir = path.join(LOG_DIR, "dsh-patches");
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${scope}-${randomUUID()}.yml`);
  writeFileSync(f, lines.join("\n") + "\n");
  return f;
}

export async function delegateToDeepseek(a: { task: string; cwd: string; timeoutSec?: number; model?: string; asLead?: boolean; readOnly?: boolean; replyOnly?: boolean }): Promise<AgentResult> {
  const cwd = checkCwd(a.cwd);
  const readOnly = a.readOnly || process.env.MAO_PERMISSION === "plan";
  const dsh = locateDsh();
  const def = deepseekDefaults();
  const model = a.model || def.model;
  // Older Studio versions offered medium. Official Harness routes reject it before sending
  // a request, so use DeepSeek's documented medium → high mapping, including in the run log.
  const effort = def.effort === "medium" && ["deepseek-official", "deepseek-account"].includes(dshRoute(dsh).provider) ? "high" : def.effort;
  // A coordinator uses the bridge JSON protocol for all project actions and
  // delegation. Its native CLI runs in an empty directory, never the project.
  const textAdapter = a.asLead || a.replyOnly;
  const patchFile = dshPatch(dsh, model, effort, textAdapter ? "reply" : readOnly ? "read" : "edit");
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
  const dshArgs = ["--profile", "headless", "--json", "--permission-mode", readOnly ? "read-only" : "workspace-write", "--approval-policy", "never"];
  // Let it read the conversation's attachments (the path is quoted for cmd: the app data folder has spaces).
  const att = attachDir();
  if (att && !readOnly) dshArgs.push("--add-dir", /\.(cmd|bat)$/i.test(dsh) ? `"${att}"` : att);
  // Writable user paths: extra writable dirs (its sandbox may need the same 「完全控制」 as the project folder).
  for (const g of pathGrants()) if (g.write && !readOnly) dshArgs.push("--add-dir", /\.(cmd|bat)$/i.test(dsh) ? `"${grantDir(g)}"` : grantDir(g));
  // The model override is a launcher flag: it goes before the profile's own args.
  if (patchFile) dshArgs.splice(2, 0, "--patch", /\.(cmd|bat)$/i.test(dsh) ? `"${patchFile}"` : patchFile);
  dshArgs.push("-");
  const isCmd = /\.(cmd|bat)$/i.test(dsh);
  const instructions = a.asLead && !a.replyOnly
    ? "Text interface only. No native tools, XML or DSML. For operations reply with one studioTool JSON.\n"
    : a.replyOnly ? "Use no native tools.\n" : readOnly ? DSH_NO_COMMANDS : DSH_COMMAND_RULES;
  return runAgent({
    agent: "deepseek",
    command: isCmd ? (process.env.ComSpec ?? "cmd.exe") : dsh,
    // cmd /s /c ""C:\path with spaces\dsh.cmd" args" — all args are fixed flags, the task goes via stdin.
    args: isCmd ? ["/d", "/s", "/c", `""${dsh}" ${dshArgs.join(" ")}"`] : dshArgs,
    windowsVerbatimArguments: isCmd,
    cwd,
    env,
    task: hardRulesNote() + (textAdapter ? "" : WORKER_PREAMBLE + grantsNote()) + instructions + a.task,
    timeoutSec: a.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
    parser: new DshParser(cwd, [...(att ? [att] : []), ...pathGrants().filter((g) => g.write).map(grantDir)], !readOnly),
    secrets: key ? [key] : [],
  }).then((r) => ({ ...r, model: (model || "默认") + (effort ? ` · ${effort}` : "") }))
    .finally(() => {
      if (patchFile) try { rmSync(patchFile, { force: true }); } catch { /* best effort */ }
    });
}

const ANSWER_MAX = 12000;

/** Human/LLM-friendly text block for the MCP tool result. */
export function formatResult(r: AgentResult, full = false): string {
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
    !full && r.finalAnswer.length > ANSWER_MAX ? r.finalAnswer.slice(0, ANSWER_MAX) + `\n…(answer truncated at ${ANSWER_MAX} chars; full text in the log above — read the changed files instead)` : r.finalAnswer || "(empty)",
  ];
  return lines.filter((l) => l !== "").join("\n");
}
