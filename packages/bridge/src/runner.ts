// Generic "spawn an agent CLI, feed the task on stdin, parse JSONL events" runner.
import { spawn } from "node:child_process";
import { heartbeat, classifyActivity } from "./stall.js";
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Usage, UsageCheckpoint } from "./usage.js";
import type { CmdRecord } from "./cmdpolicy.js";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killTree } from "./locate.js";
import { diffSnapshots, snapshot, type FileChanges } from "./snapshot.js";
import { toolActivity } from "./reply.js";
import { redactLogImages } from "./computerProtocol.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// dist/ -> packages/bridge -> packages -> repo root
export const REPO_ROOT = path.resolve(here, "..", "..", "..");
export const LOG_DIR = process.env.MAO_LOG_DIR ?? path.join(REPO_ROOT, "logs");

// A separate stream per lead process avoids matching workers by prompt text or reading old logs.
export function reportTask(event: Record<string, unknown>) {
  reportTasks([event]);
}

export function reportTasks(events: Record<string, unknown>[]) {
  if (!process.env.MAO_TURN_ID || !/^[a-zA-Z0-9-]+$/.test(process.env.MAO_TURN_ID)) return;
  mkdirSync(LOG_DIR, { recursive: true });
  const at = Date.now();
  appendFileSync(path.join(LOG_DIR, "tasks-" + process.env.MAO_TURN_ID + ".jsonl"), events.map((event) => JSON.stringify({ ...event, at }) + "\n").join(""));
}

export type { Usage } from "./usage.js";

/** Use only with the same live native session. The ordinary task is still
 * self-contained in case the CLI has to restart without that session. */
export interface WorkerContinuation {
  delta: string;
  checkpoint?: UsageCheckpoint;
}

export interface AgentResult {
  agent: string;
  ok: boolean;
  status: "completed" | "failed" | "timeout" | "spawn_error" | "auth_required" | "cancelled";
  finalAnswer: string;
  /** Further function calls of the same answer, in order (API members). */
  moreCalls?: string[];
  filesChanged: FileChanges;
  durationSec: number;
  usage?: Usage;
  /** prompt size of the member's last model call (its session's real length), when known */
  contextTokens?: number;
  /** the model's context window, when known */
  contextWindow?: number;
  sessionId?: string;
  /** Last cumulative total, never a per-delegation charge. */
  sessionTotal?: number;
  usageCheckpoint?: UsageCheckpoint;
  resumed?: boolean;
  /** A compact reply must never replay an action already attempted by the native CLI. */
  usedTools?: boolean;
  exitCode: number | null;
  errors: string[];
  stderrTail: string;
  logFile: string;
  /** Commands the agent ran, with the supervisor's verdict (DeepSeek). */
  commands?: CmdRecord[];
  /** Model used ("默认" = the agent's own default). */
  model?: string;
}

export interface Parser {
  /** Called for every parsed JSON event on stdout. */
  onEvent(ev: any): void;
  /** Optional: called for stdout lines that are not JSON. */
  onRaw?(line: string): void;
  finalAnswer(): string;
  usage(): Usage | undefined;
  contextTokens?(): number | undefined;
  errors(): string[];
  /** true if the agent itself reported success */
  completed(): boolean;
  /** Optional: records to append to the call log, and a reason to stop the agent right now. */
  drain?(): { log: Record<string, unknown>[]; abort?: string };
  commands?(): CmdRecord[];
}

export interface RunSpec {
  agent: string;
  command: string;
  args: string[];
  cwd: string;
  task: string;
  timeoutSec: number;
  env?: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
  parser: Parser;
  /** strings to scrub from anything written to logs or returned */
  secrets?: string[];
  meta?: Record<string, unknown>;
}

/** Per-delegation scope shared by the scheduler and worker adapters. */
export const isolatedScope = new AsyncLocalStorage<boolean>();
// An isolated repair may never inherit the live conversation's desktop tools.
export const repairScope = new AsyncLocalStorage<boolean>();
export const delegationScope = new AsyncLocalStorage<string>();
/** Running agent processes by delegation id: cancel_delegation stops them. */
export const cancellers = new Map<string, (reason: string) => void>();
/** Cancelled before the agent process started (e.g. while waiting for a login). */
export const preCancelled = new Map<string, string>();


export async function runAgent(spec: RunSpec): Promise<AgentResult> {
  mkdirSync(LOG_DIR, { recursive: true });
  const started = new Date();
  const stamp = started.toISOString().replace(/[:.]/g, "-");
  const scope = delegationScope.getStore();
  const logFile = path.join(LOG_DIR, stamp + "-" + randomBytes(4).toString("hex") + "_" + spec.agent + ".jsonl");
  if (scope) reportTask({ k: "log", id: scope, who: spec.agent, file: path.basename(logFile) });
  const scrub = (s: string) => {
    let out = s;
    for (const sec of spec.secrets ?? []) if (sec && sec.length >= 8) out = out.split(sec).join("***");
    return out;
  };
  const log = (obj: Record<string, unknown>) => {
    try {
      appendFileSync(logFile, scrub(redactLogImages(JSON.stringify({ t: new Date().toISOString(), ...obj }))) + "\n");
    } catch {
      /* logging must never break a call */
    }
  };

  log({
    kind: "call",
    delegationId: scope,
    isolated: !!isolatedScope.getStore(),
    agent: spec.agent,
    cwd: spec.cwd,
    timeoutSec: spec.timeoutSec,
    command: spec.command,
    args: spec.args,
    task: spec.task,
    ...spec.meta,
  });

  // Isolated tasks already have their own complete manifest. A read-only worker
  // cannot claim a concurrent editor's writes as its own.
  const before = spec.meta?.mode === "read-only" || isolatedScope.getStore() ? undefined : await snapshot(spec.cwd);
  let stderr = "";
  let buf = "";
  let usedTools = false;
  let timedOut = false;
  let aborted = "";
  let cancelled = "";
  let sessionId: string | undefined;
  if (scope && preCancelled.has(scope)) cancelled = preCancelled.get(scope) || "cancelled";

  const exit = await new Promise<{ code: number | null; spawnError?: string }>((resolve) => {
    if (cancelled) {
      resolve({ code: null });
      return;
    }
    let child;
    try {
      const env = { ...(spec.env ?? process.env) };
      for (const k of Object.keys(env)) if (k.startsWith("MAO_")) delete env[k];
      if (isolatedScope.getStore()) {
        env.PWD = spec.cwd;
        delete env.OLDPWD;
        delete env.INIT_CWD;
      }
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e: any) {
      resolve({ code: null, spawnError: String(e?.message ?? e) });
      return;
    }
    heartbeat(scope, "output", child.pid, logFile);
    if (scope)
      cancellers.set(scope, (reason) => {
        if (cancelled) return;
        cancelled = reason || "cancelled";
        log({ kind: "cancelled", reason: cancelled });
        killTree(child.pid);
      });
    const timer = setTimeout(() => {
      timedOut = true;
      log({ kind: "timeout", afterSec: spec.timeoutSec });
      killTree(child.pid);
    }, spec.timeoutSec * 1000);

    const handleLine = (line: string) => {
      const l = line.trim();
      if (!l) return;
      try {
        const ev = JSON.parse(l);
        heartbeat(scope, classifyActivity(ev));
        log({ kind: "event", ev });
        if (sessionId === undefined) {
          const id = ev?.thread_id ?? ev?.conversation_id ?? ev?.init?.conversation_id ?? ev?.step_update?.conversation_id ?? ev?.result?.conversation_id ?? (spec.agent === "claude" ? ev?.session_id : undefined);
          if (typeof id === "string" && /^[\w-]{8,80}$/.test(id)) sessionId = id;
        }
        if (toolActivity(ev)) usedTools = true;
        spec.parser.onEvent(ev);
        const d = spec.parser.drain?.();
        if (d) {
          for (const rec of d.log) log(rec);
          if (d.abort && !aborted) {
            aborted = d.abort;
            log({ kind: "abort", reason: d.abort });
            killTree(child.pid);
          }
        }
      } catch {
        log({ kind: "stdout", line: l });
        spec.parser.onRaw?.(l);
      }
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      if (d.trim()) heartbeat(scope, "output");
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      if (d.trim()) heartbeat(scope, "output");
      stderr += d;
      if (stderr.length > 200_000) stderr = stderr.slice(-100_000);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: null, spawnError: String(e.message) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (scope) cancellers.delete(scope);
      if (buf) handleLine(buf);
      resolve({ code });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(spec.task, "utf8");
  });

  const after = before ? await snapshot(spec.cwd, undefined, false, undefined, before) : undefined;
  const durationSec = Math.round((Date.now() - started.getTime()) / 100) / 10;
  const errors = spec.parser.errors().map(scrub);
  if (exit.spawnError) errors.push(`spawn error: ${exit.spawnError}`);
  if (cancelled) errors.push(`cancelled: ${cancelled}`);
  if (aborted) errors.push(`stopped by supervisor: ${aborted}`);

  const status: AgentResult["status"] = cancelled
    ? "cancelled"
    : exit.spawnError
    ? "spawn_error"
    : timedOut
      ? "timeout"
      : !aborted && exit.code === 0 && spec.parser.completed()
        ? "completed"
        : "failed";

  const usage = spec.parser.usage();
  const result: AgentResult = {
    ...(usedTools ? { usedTools: true } : {}),
    agent: spec.agent,
    ok: status === "completed",
    status,
    finalAnswer: scrub(spec.parser.finalAnswer()),
    filesChanged: before && after ? diffSnapshots(before, after) : { added: [], modified: [], deleted: [] },
    durationSec,
    usage,
    // unknown unless the parser can tell the size of the last call (summed usage would overstate it many times)
    contextTokens: spec.parser.contextTokens?.(),
    sessionId,
    exitCode: exit.code,
    errors,
    stderrTail: scrub(stderr.slice(-4000)),
    logFile,
    ...(spec.parser.commands ? { commands: spec.parser.commands().map((c) => ({ ...c, command: scrub(c.command) })) } : {}),
  };
  log({ kind: "stderr", text: scrub(stderr) });
  log({ kind: "result", result });
  return result;
}
