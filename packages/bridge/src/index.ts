#!/usr/bin/env node
// Stdio MCP server: exposes delegate_to_codex / delegate_to_deepseek to Claude Code,
// plus project-coordination tools when launched by the desktop app (MAO_BOARD_PATH set).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DEFAULT_TIMEOUT_SEC, checkCwd, claudeMember, delegateToClaude, delegateToCodex, delegateToDeepseek } from "./agents.js";
import { runApiMember } from "./apiWork.js";
import { automaticGlm, cliHealthy, isAgyAgent, memberOverrides, readAgents, runCliAgent, runOpenAiAgent, type AgentDef } from "./registry.js";
import { ensureAgentLogin, readAuth } from "./auth.js";
import { claimFiles, collabEnabled, postNote, projectStatus, readNotes, releaseFiles, takeUnread, waitForFiles } from "./collab.js";
import { isolatedScope, delegationScope, preCancelled, type AgentResult, type WorkerContinuation } from "./runner.js";
import { markBusy, markIdle, pickSessionState, saveSession } from "./sessions.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { quietAgyUpdater, useManagedPath } from "./locate.js";
import { assign, deliveryKind, summarize, taskKind } from "./ranking.js";
import { activeWorkers } from "./capacity.js";
import { previousChoice, rankingContext, getContext, setContext, stats } from "./coordination.js";
import { registerDesktopGuard } from "./desktopGuard.js";
import { registerComputerUse } from "./computer.js";
import { registerProjectConversations } from "./projectConversations.js";
import { runWorkerReply, workerReplyMode, type WorkerProfile } from "./workerReply.js";
import { runComputerWorker } from "./computerWorker.js";
import { Scheduler, type Request, type Outcome } from "./tasks.js";
import { deliverWithResults } from "./steering.js";
import { discardStage, RecoveryError, review, reviewText, stageAfter, stageBefore, stageNote } from "./review.js";
import { SnapshotLimitError } from "./snapshot.js";
import path from "node:path";
import os from "node:os";

const server = new McpServer({ name: "mao-bridge", version: "0.3.0" });
if (process.argv[2] !== "--lead" && !["claude", "codex"].includes(process.env.MAO_LEAD ?? "claude")) deliverWithResults(server);

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });

const toolError = (e: unknown) => text(`bridge error: ${e instanceof Error ? e.message : String(e)}`, true);

/** 工作组 of this conversation (set by the desktop app): only its members may be delegated to. */
const GROUP: { name?: string; lead?: string; deputy?: string; members: { id: string; role: string }[] } | null = (() => {
  try {
    const g = JSON.parse(process.env.MAO_GROUP ?? "");
    return g && Array.isArray(g.members) ? g : null;
  } catch {
    return null;
  }
})();
/**
 * Ask the desktop app whether a member can take work now (logged in, key / balance, quota). An unavailable
 * one is refused at once — no process started, no tokens spent — with the members that are available.
 */
/** Members whose model comes from a resource pack, with the level that model really gets. */
type Routes = Record<string, { model: string; effort: string }>;

async function availability(
  registry: AgentDef[],
  assigned?: string,
  model?: string,
  prepare: string[] = [],
): Promise<{ unavailable: Record<string, string>; quotas?: Record<string, string>; routes?: Routes; quotaRetryAt?: Record<string, number> }> {
  const url = process.env.MAO_APP_URL;
  if (!url || !process.env.MAO_APP_TOKEN) return { unavailable: {} };
  try {
    const pins = memberOverrides();
    const api = registry.filter(a => a.enabled && a.type === "openai" && a.openai);
    const models = Object.fromEntries(api.map(a => [a.id, a.id === assigned && model ? model : pins[a.id]?.model]));
    const efforts = Object.fromEntries(api.map(a => [a.id, a.defaultEffort]));
    const encode = (values: object) => Buffer.from(JSON.stringify(values)).toString("base64url");
    const selected = encode(models), levels = encode(efforts);
    const targets = api.filter(a => prepare.includes(a.id) && !models[a.id] && automaticGlm(a)).map(a => a.id).join(",");
    const r = await fetch(url + "/status", {
      headers: {
        authorization: "Bearer " + process.env.MAO_APP_TOKEN,
        ...(selected.length < 8000 ? { "x-studio-models": selected } : {}),
        ...(levels.length < 6000 ? { "x-studio-efforts": levels } : {}),
        ...(targets && targets.length <= 2_000 ? { "x-studio-prepare": targets } : {}),
      },
      signal: AbortSignal.timeout(3000),
    });
    const j: any = await r.json();
    const unavailable = j?.unavailable ?? {};
    // Allow one already assigned job to join an active sign-in. Automatic
    // selection still skips it. A later cancel on disk wins over an old reply.
    if (assigned === "codex" && j?.waitingForLogin?.codex && process.env.MAO_AUTH_DIR && readAuth("codex")?.state === "logging_in") delete unavailable.codex;
    const routes: Routes = Object.create(null);
    for (const a of api) {
      const { model: route, effort } = j?.routes?.[a.id] ?? {};
      if (models[a.id] || !a.openai || !automaticGlm(a)) continue;
      if (typeof route === "string" && /^glm-[\w.-]{1,42}$/i.test(route)) {
        // This is the transient registry read for this one ranking or preflight.
        // Update it before scoring so execution and model history agree.
        routes[a.id] = { model: route, effort: String(effort ?? "") };
        a.openai.model = route;
      }
    }
    return { unavailable, quotas: j?.quotas, routes, quotaRetryAt: j?.quotaRetryAt };
  } catch {
    return { unavailable: {} }; // app not reachable: let the delegation try
  }
}
// The desktop uses the group role for the post. Preserve the actual
// expertise in list_agents and availability replies as well.
function groupRole(a: AgentDef) {
  const post = GROUP?.members.find(m => m.id === a.id)?.role;
  return !post || post === "组员" || post === a.role ? a.role : [post, a.role].filter(Boolean).join(" · ");
}

function unavailableReason(id: string, un: Record<string, string>) {
  if (!un[id]) return null;
  const ok = readAgents()
    .filter((a) => a.enabled && a.id !== id && !un[a.id] && inGroup(a.id))
    .map((a) => {
      const r = groupRole(a) || "";
      return `${a.id}（${r.length > 16 ? r.slice(0, 16) + "…" : r}）`;
    });
  return text(
    `bridge error: ${id} 现在不可用：${un[id]}。这次委派没有执行。${ok.length ? `可以改派给：${ok.join("、")}，或者自己做。` : "没有其他可用成员，自己做或告诉用户。"}`,
    true,
  );
}
const inGroup = (id: string) => !GROUP || GROUP.members.some((m) => m.id === id);
function currentMemberIds(registry: AgentDef[]) {
  return registry.filter(a => a.enabled && inGroup(a.id) && a.id !== GROUP?.lead && a.id !== process.env.MAO_LEAD)
    .map(a => `${a.name}（${a.id}）`).join("、") || "（没有）";
}

const guard = async (
  f: () => Promise<{ content: { type: "text"; text: string }[]; isError: boolean }> | { content: { type: "text"; text: string }[]; isError: boolean },
) => {
  try {
    return await f();
  } catch (e) {
    return toolError(e);
  }
};

const scheduler = new Scheduler(runMember, prepareMember);
const idsSchema = { ids: z.array(z.string()).min(1).max(40) };
const keySchema = z.string().trim().min(1).max(80);
const modeSchema = z.enum(["read-only", "workspace-write"]);
const isPlan = process.env.MAO_PERMISSION === "plan";

const noteFiles = registerDesktopGuard(server, scheduler);
registerComputerUse(server);

function validate(agentId: string, a: Request, registry = readAgents()) {
  const def = registry.find((x) => x.id === agentId);
  if (!def && !["codex", "deepseek"].includes(agentId))
    throw new Error(`未知成员 ${agentId}。该 ID 可能来自历史会话或另一台电脑的旧配置。当前工作组成员：${currentMemberIds(registry)}。请先调用 list_agents 确认当前 ID，再重新委派。`);
  if (!inGroup(agentId))
    throw new Error(`${agentId} 不在这个对话的工作组「${GROUP?.name ?? ""}」里。当前工作组成员：${currentMemberIds(registry)}。请调用 list_agents 后重新选择。`);
  if (def?.enabled === false) throw new Error("成员已停用 " + agentId);
  a.mode = isPlan || a.mode === "read-only" ? "read-only" : "workspace-write";
  a.cwd = checkCwd(a.cwd);
  if (process.env.MAO_PROJECT_DIR) {
    const rel = path.relative(realpathSync(process.env.MAO_PROJECT_DIR), realpathSync(a.cwd));
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error("委派工作目录必须在本项目内");
  }
}

async function wait(ids: string[], any = false, legacy = false) {
  const r = await scheduler.wait(ids, any, legacy);
  return text(r.text, r.isError);
}

function dispatch(agentId: string, a: Request, discuss = false) {
  return guard(async () => {
    validate(agentId, a);
    return wait([scheduler.submit(agentId, a, true, discuss)], false, true);
  });
}

const freshSession = z.boolean().optional().describe("True for unrelated work. Omit for follow-ups.");
const moreTime = z.number().int().positive().max(3600).optional().describe("Override timeout in seconds.");
const taskFields = {
  agentId: z.string(),
  alternatives: z.array(z.string()).max(8).optional().describe("Equally qualified, authorized substitutes."),
  task: z.string().min(1),
  cwd: z
    .string()
    .describe(
      "Smallest existing absolute workdir. Name relative input/output paths to scope copies.",
    ),
  mode: modeSchema,
  dependsOn: z.array(z.string()).max(20).optional(),
  requireVerified: z.boolean().optional().describe("Require approved dependencies with passing record_verification."),
  kind: z.enum(["read", "edit", "test", "desktop"]).optional().describe("Scoring only, no extra access."),
  maxAutoRework: z.number().int().min(0).max(5).optional().describe("Lower repair limit. 0 disables."),
  category: z.enum(["code", "test", "docs", "review", "desktop"]).optional(),
  writePaths: z
    .array(z.string().min(1).max(500))
    .max(32)
    .optional()
    .describe("Outputs relative to cwd. Serializes overlaps, no extra access."),
  priority: z.number().int().min(0).max(10).optional(),
  retryOf: z
    .string()
    .optional()
    .describe("Prior ID for same task this turn, even on reassignment. Prerequisites: dependsOn."),
  contextKeys: z.array(keySchema).max(6).optional(),
  timeoutSec: moreTime,
  model: z.string().optional(),
  allowNetwork: z.boolean().optional(),
  fresh: freshSession,
};
const submission = z.object(taskFields);
let recoveryError = "";
if (process.env.MAO_RECOVERY_ID) {
  const recoveryId = process.env.MAO_RECOVERY_ID;
  // Initialization can be retried by a lead. Only the Bridge that atomically
  // consumes this turn's user-approved handoff may start a new worker.
  server.server.oninitialized = () => {
    try {
      scheduler.redispatch(recoveryId, (who, args) => {
        submission.parse({ agentId: who, ...args });
        validate(who, args);
      });
    } catch (e) {
      recoveryError = "重新派发未启动，请勿重复派工。" + (e instanceof Error ? e.message : String(e));
    }
  };
}

function candidate(who: string, a: Request, registry: AgentDef[], routes?: Routes) {
  const def = registry.find((d) => d.id === who);
  const model =
    a.model || (who === "codex" ? process.env.MAO_CODEX_MODEL : who === "claude" ? claudeMember()?.model : def?.openai?.model || def?.defaultModel) || "默认";
  const effort = a.reasoningEffort || (who === "codex" ? process.env.MAO_CODEX_EFFORT : (routes?.[who]?.effort ?? def?.defaultEffort));
  return { who, kind: taskKind(a), category: deliveryKind(a), model: (model + (effort ? " · " + effort : "")).slice(0, 160), adapter: def?.type ?? "builtin" };
}

function explain(choice: ReturnType<typeof assign>[number], strategy: string, count: number) {
  if (count === 1) return "唯一可用候选";
  const mode = strategy === "speed" ? "速度优先" : strategy === "economy" ? "节省额度" : "均衡";
  const { samples: sample, measured } = choice.estimate;
  return (
    mode +
    " · " +
    count +
    " 位候选 · " +
    (choice.queue ? "预计排队 " + choice.queue + " 项" : "优先空闲时段") +
    " · " +
    (sample ? "同类验收样本约 " + sample + " 项" : "同类验收样本不足") +
    " · " +
    (measured ? "完整用量约 " + measured + " 项" : "用量样本不足")
  );
}

// Recheck only before the first execution. An unavailable or disabled candidate
// can be replaced solely by another member of the original, validated set.
async function prepareMember(who: string, args: Request, busy: string[], canWait: boolean) {
  const registry = readAgents();
  const pinned = !args.candidates?.length;
  const live = await availability(registry, pinned ? who : undefined, args.model, pinned ? [who] : args.candidates);
  // Only wait for a known reset within one ordinary wait window. Never turn a
  // sign-out, a balance error or a legacy blocking call into a long-running job.
  const retry = (ids: string[]) => {
    const now = Date.now();
    const windowMs = Math.max(1, Number(process.env.MAO_WAIT_SEC) || 45) * 1000;
    return canWait && ids.flatMap((agentId) => {
      const retryAt = live.quotaRetryAt?.[agentId];
      return live.unavailable[agentId] && retryAt && Number.isSafeInteger(retryAt) && retryAt > now && retryAt <= now + windowMs
        ? [{ kind: "quota" as const, agentId, retryAt }] : [];
    }).sort((a, b) => a.retryAt - b.retryAt)[0];
  };
  if (pinned) {
    validate(who, args, registry);
    const wait = retry([who]);
    if (wait) return wait;
    const blocked = unavailableReason(who, live.unavailable);
    if (blocked) throw new Error(blocked.content[0].text);
  } else {
    const eligible = args.candidates!.filter((id) => {
      if (live.unavailable[id]) return false;
      try {
        validate(id, { ...args }, registry);
        return true;
      } catch {
        return false;
      }
    });
    if (!eligible.length) {
      const wait = retry(args.candidates!);
      if (wait) return wait;
      throw new Error("候选成员均已不可用，任务未执行。请刷新额度或确认工作组。");
    }
    const active = activeWorkers();
    if (!eligible.includes(who) || (active.includes(who) && eligible.some((id) => !active.includes(id) && !busy.includes(id)))) {
      const env = rankingContext([...new Set([...busy, ...active])], live.quotas);
      const [choice] = assign([{ choices: eligible.map((id) => candidate(id, args, registry)) }], env);
      if (choice.who !== who)
        args.selection = "启动前改派 · " + who + (eligible.includes(who) ? " 已占用" : " 已不可用") + " · " + explain(choice, env.strategy, eligible.length);
      who = choice.who;
    }
    validate(who, args, registry);
  }
  const def = registry.find(a => a.id === who);
  args.apiRoute = def?.openai && live.routes?.[who]
    ? { baseUrl: def.openai.baseUrl, model: def.openai.model }
    : undefined;
  args.effectiveEffort = who === "codex" ? process.env.MAO_CODEX_EFFORT : (live.routes?.[who]?.effort ?? def?.defaultEffort);
  args.profile = candidate(who, args, registry, live.routes);
  return who;
}

async function enqueue(items: z.infer<typeof submission>[]) {
  const registry = readAgents();
  const pick = items.some((t) => t.alternatives?.length);
  const candidates = items.flatMap(t => t.alternatives?.length ? [t.agentId, ...t.alternatives] : []).filter(inGroup);
  const live = pick ? await availability(registry, undefined, undefined, candidates) : { unavailable: {} as Record<string, string> };
  const pending = scheduler.list().filter((t) => t.state === "queued" || t.state === "running");
  const local = pending.map((t) => t.agentId);
  const external = pick ? activeWorkers().filter((id) => !pending.some((t) => t.agentId === id && t.state === "running")) : [];
  const entries = items.map(({ agentId, alternatives, ...fields }) => {
    const args: Request = fields;
    const ids: string[] = [];
    if (alternatives?.length) {
      if (args.model) throw new Error("指定模型的任务不能启用自动改派");
      args.candidates = [];
      for (const id of new Set([agentId, ...alternatives])) {
        try {
          validate(id, { ...args }, registry);
        } catch {
          continue;
        }
        args.candidates.push(id);
        if (!live.unavailable[id]) ids.push(id);
      }
      if (!ids.length) throw new Error("候选成员中没有符合权限且可用的成员");
    } else ids.push(agentId);
    validate(ids[0], args, registry);
    return { who: ids[0], args, ids, choices: ids.map((id) => candidate(id, args, registry)) };
  });
  if (pick) {
    const previous = rankingContext(local);
    const env = { ...previous, queue: [...local, ...external], quota: { ...previous.quota, ...live.quotas } };
    const selected = assign(entries, env);
    entries.forEach((entry, i) => {
      const { args, ids } = entry;
      args.legacyChoice = previousChoice(ids, local, previous);
      local.push(args.legacyChoice);
      if (args.candidates) {
        entry.who = selected[i].who;
        args.selection = explain(selected[i], env.strategy, ids.length);
        validate(entry.who, args, registry);
      }
    });
  }
  const ids = scheduler.submitBatch(entries);
  return text(
    ids.map((id, i) => "delegation: " + id + " (" + entries[i].who + ")").join("\n") + "\n已提交。请用 wait_any / wait_all 收取结果，隔离改动须 review_changes。",
  );
}

// MCP clients may send every registered schema on every model call.
// Omit impossible dispatches at registration, and keep validating real
// calls at execution. Project coordination and existing reviews stay live.
const team = !GROUP || GROUP.members.length || process.env.MAO_RECOVERY_ID ? server : undefined;
const queueGuide =
  "Wait for approved dependencies. Edits use copies without .git, dependencies or grants. Collect all, review_changes, verify in original.";
team?.registerTool(
  "submit_task",
  { description: "Queue one task, return ID. Batch independent jobs via submit_tasks. " + queueGuide, inputSchema: taskFields },
  (item) => guard(() => enqueue([item])),
);
team?.registerTool(
  "submit_tasks",
  {
    description:
      "Queue 2–8 independent jobs atomically. IDs in order. dependsOn: earlier batches only. " +
      queueGuide,
    inputSchema: { tasks: z.array(submission).min(2).max(8) },
  },
  ({ tasks }) => guard(() => enqueue(tasks)),
);
team?.registerTool(
  "begin_verification",
  {
    description: "After merging, snapshot the delivered and declared paths just before running tests. Pass this one-time token to record_verification. Does not run commands.",
    inputSchema: idsSchema,
  },
  ({ ids }) => guard(() => text(scheduler.beginVerification(ids))),
);
team?.registerTool(
  "record_verification",
  {
    description:
      "Report actual tests after approval, using the token from begin_verification. Failures may enqueue an isolated repair. Collect its new ID using wait_all, review it, begin a NEW verification, rerun tests and record its result. Never duplicate a repair or retry a human hold. This tool does not run commands.",
    inputSchema: { ...idsSchema, command: z.string().min(1).max(500), passed: z.boolean(), summary: z.string().max(1500), token: z.string().min(1).optional() },
  },
  ({ ids, command, passed, summary, token }) => guard(() => text(scheduler.verify(ids, command, passed, summary, token))),
);
server.registerTool(
  "task_stats",
  {
    description: "Execution, review and token statistics by member. Use scheduling=true for aggregate local timing, coverage and acceptance metrics.",
    inputSchema: { scheduling: z.boolean().optional() },
  },
  ({ scheduling }) => guard(() => text(JSON.stringify(scheduling ? summarize(rankingContext([]).history) : Object.fromEntries(stats())))),
);
for (const name of ["wait_any", "wait_all"])
  team?.registerTool(
    name,
    {
      description:
        "Wait for " +
        (name === "wait_any" ? "one" : "all") +
        " of the supplied outstanding ids. Handle required approvals (including ancestors). On PENDING (timeout or steering), wait again with the same IDs. Remove IDs only after collecting their results.",
      inputSchema: idsSchema,
    },
    ({ ids }) => guard(() => wait(ids, name === "wait_any")),
  );
team?.registerTool(
  "read_task_result",
  {
    description: "Read an 8000-character page of a collected delegation result by ID.",
    inputSchema: { id: z.string(), offset: z.number().int().nonnegative().optional() },
  },
  ({ id, offset }) => guard(() => text(scheduler.page(id, offset))),
);
team?.registerTool("list_tasks", { description: "Current turn tasks, ids, dependencies and outstanding approvals.", inputSchema: {} }, () =>
  recoveryError && !scheduler.list().length ? text(recoveryError, true) : text(JSON.stringify(scheduler.list())),
);
team?.registerTool("wait_delegation", { description: "Continue waiting for a detached delegation.", inputSchema: { id: z.string() } }, ({ id }) =>
  guard(() => wait([id], false, true)),
);
for (const name of ["cancel_task", "cancel_delegation"])
  team?.registerTool(
    name,
    {
      description: "Cancel one queued or running task and collect the cancellation result. On PENDING wait_all before retrying. Collect and review already completed work separately.",
      inputSchema: { id: z.string(), reason: z.string().min(1) },
    },
    ({ id, reason }) => guard(async () => text(await scheduler.cancelForLead(id, reason))),
  );
server.registerTool(
  "set_context",
  {
    description:
      "Save a short team fact, interface contract, decision or validation result for this conversation. Use project: prefix ONLY for facts explicitly shared with all project conversations. Never save secrets. Empty value removes it.",
    inputSchema: { key: keySchema, value: z.string().max(3000) },
  },
  ({ key, value }) => guard(async () => text(await setContext(key, value))),
);
server.registerTool(
  "get_context",
  {
    description: "List conversation context keys, or get selected values. Use contextKeys in submit_task to share selected entries.",
    inputSchema: { keys: z.array(keySchema).max(6).optional() },
  },
  ({ keys }) => guard(() => text(getContext(keys))),
);
server.registerTool(
  "read_change",
  {
    description: "Read a page of an isolated file proposal by review id and exact project-relative file path.",
    inputSchema: { id: z.string(), file: z.string(), offset: z.number().int().nonnegative().optional() },
  },
  ({ id, file, offset }) => guard(() => text(reviewText(id, file, offset))),
);

if (inGroup("codex")) server.registerTool(
  "delegate_to_codex",
  {
    title: "Delegate to Codex",
    description: "Synchronous Codex task. Returns delivery, changes, time and tokens. Review edits.",
    inputSchema: {
      task: z.string().min(1).describe("Self-contained task"),
      cwd: z.string().describe("Absolute workdir"),
      mode: z.enum(["read-only", "workspace-write"]).describe("workspace-write permits edits in cwd"),
      allowNetwork: z
        .boolean()
        .optional()
        .describe(
          "workspace-write network. Default true, false for offline.",
        ),
      model: z.string().optional().describe("Omit for configured model"),
      reasoningEffort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]).optional().describe(
        "Omit for configured effort. Never guess.",
      ),
      timeoutSec: moreTime,
      fresh: freshSession,
      images: z
        .array(z.string())
        .max(10)
        .optional()
        .describe("Absolute image paths inside cwd or conversation attachments"),
      resumeThreadId: z
        .string()
        .optional()
        .describe(
          "Interrupted thread ID from [中断后继续]. Supply remaining task. Restarts if lost.",
        ),
    },
  },
  (args) => {
    // The desktop already resolved this model's effort from the user's choices.
    // Keep explicit overrides for other models and standalone bridge callers.
    const useConfigured = process.env.MAO_LEAD && process.env.MAO_CODEX_EFFORT &&
      (!args.model || args.model === process.env.MAO_CODEX_MODEL);
    return dispatch("codex", { ...args, reasoningEffort: useConfigured ? undefined : args.reasoningEffort, resumeId: args.resumeThreadId });
  },
);

if (inGroup("deepseek")) server.registerTool(
  "delegate_to_deepseek",
  {
    title: "Delegate to DeepSeek",
    description: "Synchronous DeepSeek task in a copy. Review proposals with review_changes.",
    inputSchema: {
      task: z.string().min(1).describe("Self-contained task"),
      cwd: z.string().describe("Absolute workdir"),
      mode: modeSchema.optional(),
      timeoutSec: moreTime,
      model: z.string().optional().describe("Omit for configured model"),
    },
  },
  (args) => dispatch("deepseek", { ...args, mode: args.mode ?? "workspace-write" }),
);

// ---------------------------------------------------------------- registry-driven agents
const agentSummary = (a: AgentDef) =>
  `- ${a.id}（${a.name}）${a.enabled ? "" : "【已停用】"}：${a.role || "（未填写擅长）"}；` +
  `${isPlan ? "当前只读" : "项目读写和命令遵循本轮权限"}`;

team?.registerTool(
  "list_agents",
  {
    title: "List agents",
    description:
      "Group IDs, strengths and permissions for delegation.",
    inputSchema: {},
  },
  () =>
    guard(() =>
      text(
        readAgents()
          .filter((a) => inGroup(a.id))
          .map((a) => agentSummary({ ...a, role: groupRole(a) }))
          .join("\n") || "（没有可委派的成员）",
      ),
    ),
);

async function runMember(agentId: string, a: Request, asyncTask: boolean, assignment: string): Promise<Outcome> {
  validate(agentId, a);
  const def = readAgents().find((x) => x.id === agentId);
  // Its own Harness. Without that, DeepSeek is an API member like GLM and Kimi.
  const deepseek = def?.type !== "openai" && (agentId === "deepseek" || def?.builtin === "deepseek");
  const cancelled = () => preCancelled.has(delegationScope.getStore()!);
  if (cancelled()) throw new Error("已取消");
  if (a.apiRoute) {
    if (def?.type !== "openai" || def.openai?.baseUrl !== a.apiRoute.baseUrl) throw new Error("智谱接入已更改，请重新提交任务。");
    def.openai.model = a.apiRoute.model;
  }
  // These models think for minutes without a word. A shorter limit from the lead only throws their work away.
  if ((deepseek || def?.type === "openai") && !a.discussion) a = { ...a, timeoutSec: Math.max(a.timeoutSec ?? 0, DEFAULT_TIMEOUT_SEC) };
  const isolate =
    deepseek ||
    a.discussion ||
    def?.type === "openai" ||
    (asyncTask && a.mode === "workspace-write") ||
    (def?.type === "cli" && !isAgyAgent(def) && (a.mode === "read-only" || !def.canEdit || !def.canRun));
  const codex = agentId === "codex" || def?.builtin === "codex";
  const claude = agentId === "claude";
  const key =
    !isolate && (codex || claude || (def?.type === "cli" && isAgyAgent(def)))
      ? {
          cwd: a.cwd,
          mode: a.mode ?? "workspace-write",
          model: a.model || (codex ? process.env.MAO_CODEX_MODEL : claude ? claudeMember()?.model : def?.defaultModel) || "",
        }
      : undefined;
  const previous = key && !a.resumeId && !a.fresh ? pickSessionState(agentId, key) : undefined;
  // Never shorten a running workflow. Preserve the native thread for both a
  // follow-up chat and the first request that actually needs project tools.
  const apiText = def?.type === "openai" && !!def.builtin;
  const mode = previous && !previous.compact ? undefined : workerReplyMode(a, !!key, previous?.compact, apiText);
  if (key) markBusy(agentId);
  try {
    const { outcome, compact } = await runWorkerReply(
      agentId,
      { ...a, resumeId: a.resumeId ?? previous?.id },
      mode,
      cancelled,
      async (request, profile, prior) => {
        if (profile && !key) {
          const question = profile === "reply" && !a.discussion ? a.task : undefined;
          return runTextMember(agentId, def, request, deepseek, question);
        }
        if (isolate) return runIsolatedMember(agentId, def, request, assignment, cancelled, deepseek);
        const resumeId = prior?.sessionId ?? request.resumeId;
        const invoke = (task: Request, resume: boolean, next?: WorkerContinuation) =>
          runOther(
            agentId,
            def,
            task,
            resume,
            next ??
              (prior && resumeId
                ? {
                    delta: "[已恢复本轮工具，按原任务执行一次]\n" + task.task,
                    checkpoint: prior.usageCheckpoint ?? (prior.sessionTotal === undefined ? undefined : { id: resumeId, total: prior.sessionTotal }),
                  }
                : undefined),
            profile,
            !next && !!(prior || previous?.compact),
          );
        const result = profile ? await invoke(request, !!previous) : await runComputerWorker(agentId, { ...request, resumeId }, !!(previous || prior), invoke);
        if (typeof result === "string") throw new Error(result);
        return { result };
      },
    );
    if (key) saveSession(agentId, key, outcome.result, compact);
    return outcome;
  } finally {
    if (key) markIdle(agentId);
  }
}

/** Text-only adapters and consultations need no project copy. Give the CLI
 * a private, empty directory until an ordinary project call is requested. */
async function runTextMember(agentId: string, def: AgentDef | undefined, a: Request, deepseek: boolean, question?: string): Promise<Outcome> {
  if (def?.type === "openai") {
    const task = question ? { brief: a.task, chat: { question, history: [] } } : a.task;
    const result = await runOpenAiAgent(def, task, a.cwd, a.timeoutSec ?? DEFAULT_TIMEOUT_SEC, a.model, false, true, undefined, true);
    return { result };
  }
  const cwd = mkdtempSync(path.join(os.tmpdir(), "studio-reply-"));
  try {
    const result = await isolatedScope.run(true, () =>
      deepseek
        ? delegateToDeepseek({ task: a.task, cwd, timeoutSec: a.timeoutSec, model: a.model, readOnly: true, replyOnly: true })
        : runOther(agentId, def, { ...a, cwd }, false, undefined, "reply"),
    );
    if (typeof result === "string") throw new Error(result);
    return { result };
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function readInPlace(agentId: string, def: AgentDef | undefined, a: Request): Promise<Outcome> {
  const task =
    "[只读讨论] 项目较大，未制作副本。当前目录就是原项目，只读取和搜索，不要修改文件或运行有副作用的命令。先看与问题有关的目录，不要遍历整个项目。\n" + a.task;
  const result = await runComputerWorker(agentId, { ...a, mode: "read-only", task, resumeId: undefined }, false, (request, resume, next) =>
    runOther(agentId, def, request, resume, next),
  );
  if (typeof result === "string") throw new Error(result);
  return { result, workspace: "项目超过副本限制，副组长直接只读查看了原项目，未做运行验证。" };
}

async function runIsolatedMember(
  agentId: string,
  def: AgentDef | undefined,
  a: Request,
  assignment: string,
  cancelled: () => boolean,
  deepseek: boolean,
): Promise<Outcome> {
  if (def?.type === "openai") return runApiMember(def, a, assignment, cancelled);
  // Generic command-line models without the needed native capabilities can
  // still use the same reviewed project tools as API models. Their process
  // starts in a scratch directory, without the original project or its grants.
  // A single explicit read can use the same isolated, checked reader as
  // the DeepSeek coordinator. All other Harness work retains its native tools.
  const fileOnly = deepseek && !process.env.MAO_CUSTOM_RULES && workerReplyMode(a, true) === "files";
  if (def && (fileOnly || (def.type === "cli" && !isAgyAgent(def) && (a.mode === "read-only" || !def.canEdit || !def.canRun)))) {
    const scratch = mkdtempSync(path.join(os.tmpdir(), "studio-text-member-"));
    try {
      return await runApiMember(def, a, assignment, cancelled, async (prompt, timeoutSec) => {
        const result = await isolatedScope.run(true, () =>
          fileOnly
            ? delegateToDeepseek({ task: prompt, cwd: scratch, model: a.model, timeoutSec, readOnly: true, replyOnly: true })
            : runOther(agentId, def, { ...a, cwd: scratch, task: prompt, timeoutSec, resumeId: undefined }, false),
        );
        if (typeof result === "string") throw new Error(result);
        return result;
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  // A discussion only needs to look at the project. These clients enforce
  // read-only themselves, so a project too large for a copy is read in place.
  const inPlace = !!a.discussion && (agentId === "claude" || agentId === "codex" || def?.builtin === "codex" || (!!def && isAgyAgent(def)));
  let stage: Awaited<ReturnType<typeof stageBefore>>;
  try {
    stage = await stageBefore(a.cwd, assignment, cancelled, undefined, !inPlace);
  } catch (err) {
    if (!inPlace || !(err instanceof SnapshotLimitError)) throw err;
    if (cancelled()) throw new Error("已取消");
    return readInPlace(agentId, def, a);
  }
  const cwd = path.join(stage.cwd, stage.focus);
  const scope = stage.focus ? `工作目录为 ${stage.focus}。` : "";
  const relative = stage.focus ? `任务中以 ${stage.focus}/ 开头的相对路径请去掉此前缀。` : "";
  const retry = stageNote(stage);
  let r: AgentResult | string;
  try {
    if (cancelled()) throw new Error("已取消");
    let body = a.task.replaceAll(a.cwd, () => stage.cwd);
    if (path.sep === "\\") body = body.replaceAll(a.cwd.replaceAll("\\", "/"), () => stage.cwd.replaceAll("\\", "/"));
    const task =
      `[隔离任务] ${scope}${relative}${retry}只操作当前副本，使用相对路径。副本可能只含任务相关文件，缺少必需资料时报告缺失路径。没有 .git 和已安装的依赖。不要访问原目录，最终集成测试由组长执行。\n` +
      body;
    r = await isolatedScope.run(true, () =>
      runComputerWorker(agentId, { ...a, cwd, task }, false, (request, autoResume, continuation) =>
        deepseek
          ? delegateToDeepseek({ task: request.task, cwd, timeoutSec: request.timeoutSec, model: request.model, readOnly: request.mode === "read-only" })
          : runOther(agentId, def, request, autoResume, continuation),
      ),
    );
    if (typeof r === "string") throw new Error(r);
  } catch (err) {
    await discardStage(stage);
    throw err;
  }
  if (!r.ok || cancelled()) {
    await discardStage(stage);
    return { result: r };
  }
  if (a.mode === "read-only") {
    await discardStage(stage);
    return { result: { ...r, filesChanged: { added: [], modified: [], deleted: [] } }, workspace: scope + retry };
  }
  let proposal;
  try {
    proposal = await stageAfter(stage, cancelled);
  } catch (error) {
    if (!(error instanceof RecoveryError)) throw error;
    return { result: { ...r, ok: false, status: "failed", errors: [...r.errors, error.message] }, workspace: scope + retry };
  }
  if (proposal && cancelled()) {
    await review(proposal.id, "reject");
    throw new Error("已取消");
  }
  if (proposal) r.filesChanged = proposal.files;
  return { result: r, reviewId: proposal?.id, checks: proposal?.checks, workspace: scope + retry };
}

async function runOther(
  agentId: string,
  def: AgentDef | undefined,
  a: Parameters<typeof runMember>[1],
  autoResume: boolean,
  continuation?: WorkerContinuation,
  profile?: WorkerProfile,
  refresh = false,
): Promise<AgentResult | string> {
  if (agentId === "codex" || def?.builtin === "codex")
    return delegateToCodex({
      agentId,
      task: a.task,
      cwd: a.cwd,
      mode: a.mode ?? "workspace-write",
      model: a.model,
      timeoutSec: a.timeoutSec,
      resumeThreadId: a.resumeId,
      profile,
      refresh,
      continuation,
      autoResume,
      images: a.images,
      allowNetwork: a.allowNetwork,
      reasoningEffort: a.reasoningEffort,
    });
  if (agentId === "claude" && claudeMember())
    return delegateToClaude({
      task: a.task,
      cwd: a.cwd,
      readOnly: a.mode === "read-only",
      profile,
      refresh,
      timeoutSec: a.timeoutSec,
      model: a.model,
      resumeId: a.resumeId,
      continuation,
      autoResume,
    });
  if (!def)
    return `没有 id 为 ${agentId} 的智能体。可用：${readAgents()
      .map((x) => x.id)
      .join(", ")}`;
  if (!def.enabled) return `智能体 ${def.name} 已被用户停用`;
  const dir = checkCwd(a.cwd);
  const t = a.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  if (def.type === "cli") {
    const wait = await ensureAgentLogin(def.id, def.name, () => cliHealthy(def), Number(process.env.MAO_LOGIN_WAIT_SEC ?? 600));
    if (wait) return wait;
    return runCliAgent(def, a.task, dir, t, a.model, a.resumeId, a.mode === "read-only", autoResume, continuation, profile === "reply");
  }
  return `不支持的智能体类型：${def.type}`;
}

team?.registerTool(
  "delegate_to_agent",
  {
    title: "Delegate to agent",
    description: "Synchronous task by ID from list_agents. Use review_changes for staged edits.",
    inputSchema: {
      agentId: z.string().describe("Agent id from list_agents"),
      task: z.string().min(1).describe("Self-contained task"),
      cwd: z.string().describe("Absolute workdir"),
      mode: z
        .enum(["read-only", "workspace-write"])
        .optional()
        .describe("workspace-write permits edits"),
      model: z.string().optional().describe("Optional model override"),
      timeoutSec: moreTime,
      fresh: freshSession,
      resumeId: z
        .string()
        .optional()
        .describe(
          "Interrupted Codex/Claude/Gemini session ID from [中断后继续]",
        ),
    },
  },
  ({ agentId, ...args }) => dispatch(agentId, args),
);

server.registerTool(
  "review_changes",
  {
    title: "Review isolated changes",
    description:
      "Approve or reject an isolated proposal by review id, optionally only selected files. Conflicts remain pending. The lead coordinates the final decision with the team.",
    inputSchema: {
      id: z.string().describe('Review id, e.g. "r1"'),
      decision: z.enum(["approve", "reject"]),
      files: z.array(z.string()).optional(),
      note: z.string().optional().describe("Short reason, shown to the user"),
    },
  },
  ({ id, decision, files }) =>
    guard(async () => {
      if (isPlan) throw new Error("计划模式不能写入项目");
      const r = await review(id, decision, files);
      if (r.complete) scheduler.reviewed(id, r.approved);
      return text(r.text, !!r.conflicts.length);
    }),
);

// 副组长: the group's deputy. The 组长 talks a non-trivial task over with it before splitting the work.
const DEPUTY = process.env.MAO_DEPUTY && process.env.MAO_DEPUTY !== (process.env.MAO_LEAD ?? "claude") ? process.env.MAO_DEPUTY : "";
if (DEPUTY && inGroup(DEPUTY)) {
  server.registerTool(
    "consult_deputy",
    {
      title: "Consult deputy",
      description:
        `Talk the plan over with the group's 副组长 (${DEPUTY}) before splitting a non-trivial task. It can inspect or verify work under the conversation's permissions and answers briefly. ` +
        "Give the goal, your plan and the questions you want its view on. Then decide together and say what you decided. Skip for trivial tasks. " +
        "For a review of staged changes, include the diff in the topic and ask whether to approve.",
      inputSchema: {
        topic: z.string().min(1).describe("Goal, your plan, open questions — self-contained"),
        cwd: z.string().describe("Absolute path of the project folder"),
      },
    },
    ({ topic, cwd }) => {
      const task =
        "[组长·副组长讨论] 你是这个工作组的副组长。组长想听听你的意见（分工前的方案讨论，或审查组员的改动）：请阅读需要的代码，然后用中文简短回答（300 字以内）：" +
        "方案讨论 → 你同意的部分、风险或遗漏、更好的做法、建议的分工；审查改动 → 能不能批准、要拒绝哪些文件和原因。遵循本轮对话权限，可读取资料、执行必要验证及现场检查。讨论以给出意见为目标，项目修改必须经过审查。\n\n" +
        topic;
      return dispatch(DEPUTY, { task, cwd, mode: isPlan ? "read-only" : "workspace-write", timeoutSec: 600, fresh: true, discussion: true, discussionTopic: topic }, true);
    },
  );
}

registerProjectConversations(server);
if (collabEnabled()) {
  server.registerTool(
    "project_status",
    {
      title: "Project status",
      description:
        "Check active conversations, progress, file claims, recent notes and decisions before coordinating, editing or delegating. Skip for standalone Q&A and independent read-only work.",
      inputSchema: {},
    },
    () => guard(async () => text(projectStatus() + (await takeUnread()))),
  );
  server.registerTool(
    "claim_files",
    {
      title: "Claim files",
      description:
        "Claim files (paths relative to the project folder, or absolute; globs like src/** allowed) before you or a delegate edit them. " +
        "Returns which claims were granted and which conflict with another conversation. On conflict YOU decide priority.",
      inputSchema: {
        paths: z.array(z.string()).min(1),
        reason: z.string().describe("What you will do with them, shown to the other conversations"),
      },
    },
    ({ paths, reason }) => guard(async () => text((await claimFiles(paths, reason)) + (await takeUnread()) + noteFiles(paths))),
  );
  server.registerTool(
    "release_files",
    {
      title: "Release files",
      description: "Release files when finished, only if this conversation holds claims. Omit paths to release all its claims.",
      inputSchema: { paths: z.array(z.string()).optional() },
    },
    ({ paths }) => guard(async () => text((await releaseFiles(paths)) + (await takeUnread()))),
  );
  server.registerTool(
    "wait_for_files",
    {
      title: "Wait for files",
      description:
        "Queue behind another conversation: blocks until none of these paths is claimed by another conversation (then claims them for you) or the timeout passes. The app shows this conversation as waiting.",
      inputSchema: {
        paths: z.array(z.string()).min(1),
        reason: z.string().describe("Why you are waiting / what you will do afterwards"),
        timeoutSec: z.number().int().positive().max(3000).optional().describe("Default 600"),
      },
    },
    ({ paths, reason, timeoutSec }) => guard(async () => text((await waitForFiles(paths, timeoutSec ?? 600, reason)) + (await takeUnread()) + noteFiles(paths))),
  );
  server.registerTool(
    "post_note",
    {
      title: "Post note",
      description:
        'Leave a message for another conversation (its id from project_status) or "all". Use kind "decision" to record a priority decision and its reason; the user sees it in the app.',
      inputSchema: {
        to: z.string().describe('Conversation id, or "all"'),
        text: z.string().min(1),
        kind: z.enum(["note", "decision"]).optional(),
      },
    },
    ({ to, text: t, kind }) => guard(async () => text((await postNote(to, t, kind ?? "note")) + (await takeUnread()))),
  );
  server.registerTool("read_notes", { title: "Read notes", description: "Read unread messages from other conversations in this project.", inputSchema: {} }, () =>
    guard(async () => text(await readNotes())),
  );
}

// Desktop app: API keys saved in Settings (DEEPSEEK_API_KEY / GEMINI_API_KEY) and the app-managed tools on PATH.
useManagedPath();
quietAgyUpdater(); // MCP launchers may filter the parent environment.
if (process.env.MAO_APP_URL && process.env.MAO_APP_TOKEN) {
  try {
    const r = await fetch(`${process.env.MAO_APP_URL}/env`, {
      headers: { authorization: `Bearer ${process.env.MAO_APP_TOKEN}` },
      signal: AbortSignal.timeout(5000),
    });
    const j: any = await r.json();
    for (const [k, v] of Object.entries(j?.env ?? {})) if (/^(DEEPSEEK|GEMINI)_API_KEY$/.test(k) && typeof v === "string" && v) process.env[k] = v;
  } catch {
    /* app not reachable: keep the inherited environment */
  }
}
if (process.argv[2] === "--lead") {
  if (!GROUP || GROUP.lead !== process.env.MAO_LEAD || inGroup(process.env.MAO_LEAD ?? "")) throw new Error("工作组组长配置无效");
  const { runLead } = await import("./lead.js");
  await runLead(server, scheduler, GROUP.members.length > 0, async lead => {
    if (!automaticGlm(lead)) return;
    const live = await availability([lead], lead.id, undefined, [lead.id]);
    if (live.unavailable[lead.id]) throw new Error(live.unavailable[lead.id]);
  });
} else {
  process.stdin.on("close", () => {
    scheduler.close(true);
    setTimeout(() => process.exit(0), 3000).unref();
  });
  await server.connect(new StdioServerTransport());
}
