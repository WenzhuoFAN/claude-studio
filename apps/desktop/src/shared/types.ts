// Types shared by main, preload and renderer.
import type { DevicePreview, HandoffState, ReceivePlan } from "./handoff";
import type { AccountDevice, AccountIdentityPatch, AccountStatus, DeviceCopy, SyncChoice } from "./account";
import type { ClaudeProfile } from "./claudeProfile";
import type { Board } from "../../../../packages/bridge/src/board";
import type { UsageCheckpoint } from "../../../../packages/bridge/src/usage";
import type { DuplicateConflict, FileReview, VerificationRecord, WaitReason } from "../../../../packages/bridge/src/delivery";
import type { ActionItem, ActionCommand, ActionResult, ActionView } from "./actions";
export type { FileReview, WaitReason } from "../../../../packages/bridge/src/delivery";
export type { Board, ConvState, Note, Claim } from "../../../../packages/bridge/src/board";

/** Agent id: "codex", "deepseek" or any id from the agent registry. */
export type Worker = string;
export type { AgentDef } from "../../../../packages/bridge/src/registry";
import type { AgentDef } from "../../../../packages/bridge/src/registry";

export interface Settings {
  deliveryRanking?: boolean;
  projectTokenBudgets?: Record<string, number>;
  maxAutoRework?: number;
  /** Editable presentation of the built-in Claude member, synchronized with the account. */
  claudeProfile?: ClaudeProfile | null;
  claudeModel: string;
  claudeEffort: string;
  codexModel: string;
  codexEffort: string;
  parallelTasks?: number;
  strategy?: "balanced" | "speed" | "economy";
  /** Global, read on every turn. Delegate independent parts of complex work early. */
  smartSplit: boolean;
  /** Let DeepSeek run commands in its sandbox, supervised (default on). */
  dshCommands: boolean;
  delegateTimeoutSec: number;
  loginWaitSec: number;
  /** The window's X hides the app to the system tray (default on). */
  minimizeToTray: boolean;
  /** 外观: liquid glass (translucent, rounded, system materials) or classic (opaque). Default glass. Takes effect after restart. */
  appearance?: "glass" | "classic";
  /** The one-time 「已最小化到托盘」 notification was shown. */
  trayHintShown?: boolean;
  /** 「程序路径」: executable overrides; empty = find it automatically. */
  agentPaths?: Partial<Record<AgentPathId, string>>;
  /** DeepSeek works in the DeepSeek Harness (dsh) installed on this device instead of through its API. Not synced.
   * Unset: decided once, see chooseEngine. */
  deepseekHarness?: boolean;
  /** Browser tools run without a visible window (default: a window you can watch). */
  browserHeadless?: boolean;
  /** own = the user's Chrome via Claude in Chrome (claude --chrome); isolated = the app's own browser. Unset: own when the extension is found */
  browserMode?: "own" | "isolated";
  /** User-created 工作组预设 shared by all projects */
  groupPresets?: WorkGroup[];
  /** Optional, explicit preference for new conversations. Empty = ask before starting. */
  defaultGroupId?: string;
  /** Member display order on historical conversations only */
  defaultMemberOrder?: string[];
  /** what the user changed about the built-in 默认 group */
  defaultGroup?: DefaultGroup;
  /** 铁律: rules for every agent. noCoAuthor (default on): no AI / other-account attribution in commits and PRs; custom: the user's own rules. */
  hardRules?: { noCoAuthor?: boolean; custom?: string[] };
  /** Keep the computer from sleeping while tasks run (default on). */
  keepAwake?: boolean;
  /**
   * Read Gemini's usage and sign-in state with Antigravity CLI in the background (startup, timers, after delegations).
   * Default: on. When off, agy only runs when the user asks (刷新, 重新检测, the model list, signing in) or for Gemini's
   * own work, and the last numbers stay until their window is reset.
   */
  geminiBackground?: boolean;
  /** Keep the Claude Code and Codex the app installed up to date by itself (default on). Not synced: it depends on this computer's connection. */
  autoUpdateTools?: boolean;
  /** 「独立登录」: the app signs in to these with an account of its own (default: shares the computer's sign-in). Not synced. */
  ownLogins?: Partial<Record<LoginId, boolean>>;
}

/** Programs with a subscription sign-in the app can keep apart. */
export type LoginId = "claude" | "codex";

export type AgentPathId = "claude" | "codex" | "dsh";

export interface AgentPathTest {
  ok: boolean;
  /** first line of --version */
  text: string;
  error?: string;
  /** the program that was tested */
  path?: string;
  durationSec?: number;
}

export type MacPrivacyPane = "screen" | "accessibility";
export type MacAccess = "granted" | "denied" | "not-determined" | "restricted" | "unknown";
export type MacPermissions = Record<MacPrivacyPane | "postEvent", MacAccess>;

export interface AppInfo {
  version: string;
  packaged: boolean;
  macBundle?: string;
  userDir: string;
  dataDir: string;
  runsDir: string;
  resDir: string;
  electron: string;
  /** for display-only redaction of user-name paths (shared/redact.ts) */
  home: string;
  user: string;
}

export interface AgentTestResult {
  ok: boolean;
  text: string;
  error?: string;
  durationSec: number;
}

/** Normalized events. The main process parses claude's stream-json into these. */
export type RunEventBody =
  /** Imported records before this boundary are history only. */
  | { k: "transfer" }
  /** steer: sent while Claude was working (live = straight into the running turn, queued = after the turn, redirect = turn interrupted for it) */
  | { k: "user"; text: string; attachments?: Attachment[]; steer?: "live" | "queued" | "redirect"; sid?: string;
      /** Same-project instructions use the input queue but carry no user approval. */
      projectFrom?: { id: string; title: string; epoch?: number } }
  /** Claude has received the steering message sid. */
  | { k: "steer_ack"; sid: string }
  /** A delegation was moved to the background so Claude could read a steering message (bridge id bg). */
  | { k: "delegate_detached"; id: string; bg: string }
  | { k: "init"; model: string; mcp: string; sessionId: string }
  /** who: the lead that wrote it, omitted for Claude */
  /** suggestions: replies the lead proposes for the user (shared/suggestions.ts) */
  | { k: "text"; text: string; who?: string; suggestions?: string[] }
  | { k: "tool"; id: string; name: string; summary: string; /** short purpose supplied by the agent */ description?: string; /** full command (Bash / PowerShell) */ cmd?: string; /** This record was received at the start of the call. Older records may describe completed calls. */ started?: boolean }
  | { k: "tool_result"; id: string; isError: boolean; preview: string; /** Display fields if they changed after the start event. */ tool?: { name: string; summary: string; cmd?: string; description?: string } }
  | { k: "delegate"; id: string; who: Worker; task: string; mode?: string; accessMode?: "read-only" | "workspace-write"; queued?:boolean;expectsReceipt?:boolean;selection?:string;blocking?:boolean; dependsOn?:string[]; requireVerified?:boolean; parentId?:string; recoveryOf?: string }
  | { k: "task_wait"; id: string; waitReason: WaitReason }
  | { k: "task_responsive"; id: string }
  | { k: "task_suspended"; id: string; cause: string }
  | { k: "rework"; id: string; who: Worker; rework: import("../../../../packages/bridge/src/rework").Rework }
  | { k: "task_interrupted"; id: string; who: Worker; task: string; reason: string; at: number; waitReason?: WaitReason; fileReviews?: FileReview[] }
  | { k: "attention"; id: string; title?: string; open: boolean }
  | { k: "action_resolved"; key: string; decision?: ActionCommand }
  | {k:"task_started";id:string;who:Worker;selection?:string}
  | ({ k: "verification"; id: string; command: string; passed: boolean; summary: string; fileReviews?: FileReview[];
        source?: "preflight" | VerificationRecord["source"] } & Partial<Pick<VerificationRecord, "status" | "digests" | "revision">>)
  | { k: "task_review_progress"; id: string; fileReviews: FileReview[] }
  | { k: "task_review"; id: string; approved: boolean; fileReviews?: FileReview[] }
  | {
      k: "delegate_result";
      conflict?: DuplicateConflict;
      reviewId?:string;
      fileReviews?: FileReview[];
      id: string;
      who: Worker;
      status: string; // completed | failed | timeout | spawn_error | error | cancelled
      ok: boolean;
      durationSec?: number;
      tokens?: number;
      cachedTokens?: number;
      outputTokens?: number;
      missingUsage?: number;
      files: string[];
      error?: string;
      answer: string;
      /** model the agent used ("默认" = its own default) */
      model?: string;
      /** true when the member continued its previous session in this conversation */
      resumed?: boolean;
    }
  | { k: "verdict"; id?:string; pass: boolean; text: string }
  /** A note / priority decision from another conversation of the same project. */
  | { k: "note"; from: string; fromTitle: string; to: string; kind: "note" | "decision"; text: string; mine: boolean }
  /** Live activity of a worker, tailed from the bridge's per-call log. */
  | { k: "worker"; id: string; who: Worker; kind: "cmd" | "tool" | "say" | "file" | "error"; text: string }
  /** Running token total of a worker (DeepSeek reports per step; Codex only at the end). */
  | { k: "worker_tokens"; id: string; tokens: number }
  | { k: "stderr"; text: string }
  /** Something the app did by itself (e.g. switched the work group because the lead ran out of quota). */
  | { k: "notice"; text: string; warn?: boolean; quotaHandoff?: boolean; projectSid?: string }
  /** Claude costUsd is the increase since its previous known reading. Legacy events may contain session totals. */
  | { k: "result"; who?: string; ok: boolean; costUsd?: number; durationSec?: number; turns?: number; text: string;
      /** Lead reply in this turn. Null means no reply (a successful file delivery is still possible). Older logs omit it. */
      answerSeq?: number | null;
      replyMode?: "auto" | "explicit" | "files" | "normal" | "restored";
      claudeMode?: "auto" | "explicit" | "files" | "normal" | "restored";
      outputTokens?: number; tokens?: number; cachedTokens?: number; cacheCreationTokens?: number; missingUsage?: number }
  | { k: "exit"; code: number | null; stopped: boolean; /** stopped for 打断并改向 (the conversation continues) */ redirect?: boolean };

export type RunEvent = RunEventBody & { seq: number; t: number /* epoch ms */ };

export type RunStatus = "running" | "done" | "failed" | "stopped" | "interrupted" | "waiting";

export interface QuotaPause {
  id: string;
  owner: string;
  state: "saving" | "scheduled" | "attention";
  since: number;
  detail: string;
  waitReason?: Extract<WaitReason, { kind: "quota_resume" }>;
  groupId?: string;
  files?: number;
  pending: number;
}

export interface RunOptions {
  /** Codex model slug; empty follows Settings, then the CLI. */
  codexModel: string;
  /** Codex reasoning effort; empty follows Settings, then the CLI. */
  codexEffort: string;
  /** Claude (lead) model alias or id; empty = Settings default, then Claude Code's own. */
  claudeModel?: string;
  /** Claude reasoning effort; empty = Settings default. */
  claudeEffort?: string;
  /** Files / folders attached in place (「+」→「添加文件路径」): every agent may access them. */
  paths?: PathGrant[];
  /**
   * Claude's permissions. "whitelist" (default): dontAsk + the command whitelist. "full": every tool and
   * command without asking (Claude Code's bypassPermissions), Codex without sandbox, Antigravity may run commands.
   */
  permission?: Permission;
  /** 「允许一次」 rules for the next message only (cleared once it starts). */
  allowOnce?: string[];
  /** User-selected preset id ("default" and absent ids belong to legacy histories) */
  groupId?: string;
  /** per-conversation model / thinking level for other members (Gemini, DeepSeek …); empty = 设置 default */
  agentModels?: Record<string, { model?: string; effort?: string }>;
}

/**
 * 工作组: who leads a conversation and which members it may delegate to, with their roles.
 * lead: "claude" or an enabled agent's registry ID.
 */
export interface WorkGroup {
  id: string;
  name: string;
  /** 组长 */
  lead: string;
  /** 副组长 (optional): the 组长 talks plans over with it, before splitting the work */
  deputy?: string;
  /** everyone else is a 组员; the role text is kept only for old saved groups */
  members: { id: string; role: string }[];
}

/** Changes to the built-in 默认 group. What is not set here follows the agents that are switched on. */
export interface DefaultGroup {
  /** The editable roster was copied to this preset once. */
  migratedId?: string;
  /** its place in the list of presets (0 = first) */
  index?: number;
  name?: string;
  lead?: string;
  /** "" = no deputy */
  deputy?: string;
  /** agents left out; every other one joins as soon as it is switched on */
  without?: string[];
}

export type GroupPresets = Pick<Settings, "groupPresets" | "defaultGroupId" | "defaultMemberOrder" | "defaultGroup">;

/**
 * whitelist: dontAsk + whitelist (+ the project's 「总是允许」 rules); a denied command offers 允许一次 / 总是允许.
 * auto: Claude Code's auto mode (a safety check approves ordinary commands, risky ones are denied).
 * plan: plan only — read and analyse, no edits (Codex read-only).
 * full: bypassPermissions, like the Claude desktop app's highest mode.
 */
export type Permission = "whitelist" | "auto" | "plan" | "full";
export const PERMISSIONS: Permission[] = ["whitelist", "auto", "plan", "full"];

export interface PathGrant {
  path: string;
  kind: "dir" | "file";
  /** false = read-only (default) */
  write: boolean;
}

export interface PathCheck {
  path: string;
  kind: "dir" | "file";
  /** allowed, but very broad: ask the user first */
  warn?: string;
  /** refused */
  error?: string;
}

/** A file the user pasted / dropped / picked; copied into the app's attachments folder. */
export interface Attachment {
  name: string;
  /** absolute path of the copy in the app data folder */
  path: string;
  size: number;
  mime: string;
  image: boolean;
}

/** A continuation ID is valid only for the next chunk of the same file. */
export interface BlobPart {
  total: number;
  offset: number;
  upload?: string;
}
/** Completed files, individual errors or a continuation for an incomplete paste. */
export interface StageResult {
  upload?: string;
  files: Attachment[];
  errors: string[];
}

export interface CodexModel {
  slug: string;
  name: string;
  description: string;
  defaultEffort: string;
  efforts?: string[];
  /** The CLI's own model when Studio leaves the model field blank. */
  configured?: boolean;
}

export interface AgentModelList {
  models: string[];
  defaultModel?: string;
  notice?: string;
  /** A missing key means unknown. An empty list means the model has a fixed budget. */
  efforts?: Record<string, string[]>;
  error?: string;
  issue?: "auth" | "unsupported" | "offline";
  /** Reading the catalog is distinct from a model actually answering a test prompt. */
  check?: {
    state: "listed" | "tested" | "unknown" | "auth" | "offline" | "failed";
    lastSuccessAt?: number;
  };
}

export interface Project {
  id: string;
  name: string;
  /** All conversations of the project run in this folder. */
  folder: string;
  createdAt: number;
  /** Hidden from the list (files and logs are kept). */
  removed?: boolean;
  /** Permission for new conversations in this project (each conversation can still change its own). */
  permission?: Permission;
  /** 「本项目总是允许」 command rules, e.g. Bash(docker:*), added to the whitelist of every conversation here. */
  allowRules?: string[];
  /** old per-project work groups (moved into Settings.groupPresets in 1.3.38) */
  groups?: WorkGroup[];
  /** Old per-project preference (for historical data only) */
  groupId?: string;
  /** old per-project member order of the 默认 group (replaced by Settings.defaultMemberOrder) */
  memberOrder?: string[];
  /** Created automatically to hold conversations from before projects existed. */
  legacy?: boolean;
}

export interface RunMeta {
  /** Local-only, bounded summary built during import. Consumed on successful delivery. */
  transfer?: {
    pending: boolean;
    /** Same computer, only the project folder is another one. */
    moved?: boolean;
    from: string;
    git?: { branch: string; commit: string; changes: string[] };
    planStep?: string;
    digest: { goal: string; recent: string[]; step: string; unfinished: string[] };
  };
  coordinator?: boolean;
  managedLead?: string;
  isolatedModule?: boolean;
  id: string;
  title: string;
  /** draft = legacy provisional title; auto = generated locally or explicitly regenerated; user = renamed by hand (never changed by the app). Unset: from before 1.3.50 */
  titleBy?: "draft" | "auto" | "user";
  /** Folder this conversation runs in (its project's folder; older runs keep their own). */
  workdir: string;
  projectId?: string;
  options?: RunOptions;
  startedAt: number;
  endedAt?: number;
  /** last activity (a message from the user, or a turn ending): the sidebar sorts by it */
  lastAt?: number;
  status: RunStatus;
  /** Current or most recent actual lead. The group selection may already refer to the next turn. */
  turnLead?: string;
  /** Known Claude lead API-equivalent estimates, including any legacy entries. Does not measure subscription charges. */
  costUsd?: number;
  /** Last raw total_cost_usd for differencing, scoped to the Claude lead session. */
  claudeCost?: { sessionId: string; totalUsd?: number };
  /** tokens used in this conversation, per agent */
  tokens?: Record<string, number>;
  cachedTokens?: Record<string, number>;
  /** Calls without reported usage, excluded from the known totals. */
  missingUsage?: Record<string, number>;
  usageVersion?: 2;
  /** Old and reconciled totals for unmodified 2.0.4 history rows, keyed by sequence. */
  usageCorrections?: Record<string, [number, number]>;
  /** Last native cumulative usage for each lead session, across process restarts. */
  leadUsage?: Record<string, UsageCheckpoint | undefined>;
  /** delegations in this conversation that continued a member's earlier session (from sessions.json) */
  sessionResumed?: number;
  sessionId?: string;
  /** Only lightweight chat or single-file reads so far, no team brief yet. */
  claudeTextOnly?: boolean;
  /** Non-Claude lead that has only received brief replies in this conversation. */
  replyLead?: string;
  /** Fingerprint of the original Studio rules recorded by Claude Code. */
  claudePromptHash?: string;
  /** Last successful Codex or Gemini session that received the full dispatch instructions. */
  nativeBrief?: { lead: string; session: string; hash: string };
  /** sessions of non-Claude leads (Codex thread id / Antigravity conversation id), by lead */
  leadSessions?: Record<string, string>;
  /** per lead: the last event seq it has seen (what came after is handed over when it leads again) */
  leadSeen?: Record<string, number>;
  /** 归档: when it was archived (hidden from the project's list until restored or continued) */
  archivedAt?: number;
  /** work groups whose lead ran out of quota during the current task (each is tried once; cleared by the next message) */
  triedGroups?: string[];
  /** Start of the current user task, shared across automatic lead handoffs. */
  taskFromSeq?: number;
  quotaPause?: QuotaPause;
  /** Once consumed, a further quota error cannot arm another timer. */
  resumedTicket?: string;
}

export interface QuotaWindow {
  usedPercent: number;
  /** epoch ms */
  resetsAt: number;
  windowMins?: number;
  status?: string;
}

export interface SubQuota {
  short?: QuotaWindow;
  weekly?: QuotaWindow;
  shortLabel: string;
  plan?: string;
  /** when this was read (epoch ms), 0 if it never was */
  at: number;
  /** The last try gave no numbers. Any above are from the reading before: what to show without them, and why. */
  failed?: { label: string; reason: string };
  /** Codex: mtime of ~/.codex/auth.json when read — a different value means another account signed in */
  acct?: number;
}

export interface GlmPack {
  scope: string;
  remaining: number;
  unit: "tokens" | "次";
  expiresAt?: number;
}

export interface ApiBalance {
  available?: boolean;
  balances: { currency: string; total: string }[];
  /** Account-level GLM packs are independent of the monetary balance. [] means a successful empty query. */
  packs?: GlmPack[];
  packAt?: number;
  packCatalog?: AgentModelList;
  /** GLM models the provider refused for lack of a usable pack, with the tokens their packs showed then */
  spent?: Record<string, { at: number; left: number }>;
  packError?: string;
  error?: string;
  at: number;
}

export interface Quota {
  /** In-memory source IDs for independent progress indicators. */
  refreshing?: string[];
  claude?: SubQuota;
  codex?: SubQuota;
  /** Gemini on Antigravity (`agy usage --json`, the "Gemini Models" group) */
  gemini?: SubQuota;
  deepseek?: ApiBalance;
  /** Keyed by registry ID, never shared with the built-in DeepSeek account. */
  apiBalances?: Record<string, ApiBalance>;
}

export interface AuthStatus {
  /** missing = the program is not installed (no login is started); signed_out = the user clicked 退出登录 */
  state: "ok" | "needed" | "logging_in" | "timeout" | "cancelled" | "simulated" | "missing" | "signed_out";
  reason?: string;
  at: number;
  /** the CLI printed a login URL that can be reopened */
  hasUrl?: boolean;
}

export interface AuthInfo {
  codex: AuthStatus;
  claude: AuthStatus;
  [agentId: string]: AuthStatus;
}

/** How many runs / delegations each agent is busy with right now. */
export type Activity = Record<string, number>;

export interface EnvStatus {
  /** availability of registry agents (non built-in): id -> reason when unavailable, "" when ok */
  agents?: Record<string, string>;
  claude: string | null;
  codex: string | null;
  dsh: string | null;
  /** DeepSeek uses that program (Settings.deepseekHarness) */
  deepseekHarness: boolean;
  deepseekKey: boolean;
  bridgeBuilt: boolean;
  root: string;
}

/** Settings → 智能体 → 安装与登录 */
export type ToolId = "claude" | "codex" | "dsh" | "gemini" | "agy" | "browser" | "node";

export interface InstallJob {
  tool: ToolId;
  running: boolean;
  /** what is happening now, for the card */
  step: string;
  /** download progress 0-100, when known */
  percent?: number;
  /** last lines of installer output (never contains keys) */
  log: string[];
  ok?: boolean;
  error?: string;
  at: number;
}

export interface SetupTool {
  id: Exclude<ToolId, "node" | "agy">;
  /** program in use, null = not installed / not found */
  path: string | null;
  /** it is the copy the app installed into its tools folder */
  managed: boolean;
  /** login state (claude / codex) */
  auth?: AuthStatus;
  /** 「独立登录」: that login belongs to the app alone (claude / codex) */
  ownLogin?: boolean;
  /** API key (deepseek): stored in the app / found in the environment */
  key?: { stored: boolean; env: boolean };
  /** dsh: the program does DeepSeek's work. Otherwise its API does, and nothing has to be installed. */
  inUse?: boolean;
  /** gemini (Antigravity CLI): Google sign-in state */
  agy?: { loggedIn?: boolean; loggingIn: boolean };
  /** --version, when known */
  version?: string;
  /** claude: the newer published version, whose models the one in use does not offer yet */
  update?: string;
  /** browser: the user's Chrome with the Claude extension (for 「我的 Chrome」), and the mode in effect */
  chrome?: { host: boolean; extension: boolean; mode: "own" | "isolated" };
}

export interface SetupInfo {
  tools: SetupTool[];
  jobs: Partial<Record<ToolId, InstallJob>>;
  toolsDir: string;
  /** managed Node.js version (e.g. v24.11.0), null = not installed */
  node: string | null;
}

export interface TransferProgress { label: string; percent?: number }
export interface TransferPreview {
  name: string;
  runs: number;
  attachmentBytes: number;
  codeBytes: number;
  optional: { path: string; size: number; secret: boolean }[];
  excluded: string[];
  warnings: string[];
  codeError?: string;
}
export interface TransferImport {
  name: string;
  runs: number;
  withCode: boolean;
  bytes: number;
  missingGroups: number;
  groups: { id: string; name: string }[];
  warnings: string[];
}

/** One way to give a project another folder. copy: bring the present files along, the old folder stays. */
export interface FolderChoice { folder: string; copy: boolean }

export interface MaoApi {
  /** Which project folders are still there, by project id. */
  projectFolders(): Promise<Record<string, boolean>>;
  /** What can be done with a folder that the user picked, the most likely wish first. */
  folderChoices(projectId: string, folder: string): Promise<FolderChoice[]>;
  relocateProject(projectId: string, choice: FolderChoice): Promise<Project>;
  cancelTransfer(): Promise<void>;
  onTransferProgress(cb: (progress: TransferProgress) => void): () => void;
  getHandoffs(refresh?: boolean): Promise<HandoffState>;
  onHandoffs(cb: (state: HandoffState) => void): () => void;
  shareProject(localId: string): Promise<void>;
  forgetProject(projectId: string, revision: number): Promise<void>;
  previewHandoff(localId: string, target: string): Promise<DevicePreview>;
  sendHandoff(localId: string, target: string, withCode: boolean, selected: string[]): Promise<void>;
  planHandoff(id: string, folder?: string): Promise<ReceivePlan>;
  acceptHandoff(id: string, folder: string, groupId?: string): Promise<void>;
  cancelHandoff(id?: string): Promise<void>;
  getAccount(): Promise<AccountStatus>;
  onAccountChanged(cb: (status: AccountStatus) => void): () => void;
  requestAccountEmail(email: string): Promise<string>;
  loginAccountEmail(challenge: string, code: string, importLegacy: boolean): Promise<AccountStatus>;
  loginAccountGoogle(importLegacy: boolean): Promise<AccountStatus>;
  cancelAccountLogin(): Promise<void>;
  syncAccount(choice?: SyncChoice): Promise<AccountStatus>;
  renameAccountDevice(name: string): Promise<AccountStatus>;
  copyAccountSettings(copy: DeviceCopy): Promise<AccountStatus>;
  updateAccountIdentity(patch: AccountIdentityPatch): Promise<AccountStatus>;
  /** discard: also when changes on this device were not synced. They are lost. */
  logoutAccount(discard?: boolean): Promise<AccountStatus>;
  /** null: the account server does not know this yet */
  accountDevices(): Promise<AccountDevice[] | null>;
  /** One other device by its id, or all of them. */
  revokeAccountDevices(id: string | "others"): Promise<AccountDevice[]>;
  deleteAccount(email: string): Promise<AccountStatus>;
  /** 安装与登录 cards */
  /** ask: the user pressed 重新检测 (runs agy even when background agy runs are off) */
  setupInfo(versions?: boolean, ask?: boolean): Promise<SetupInfo>;
  onSetup(cb: (s: SetupInfo) => void): () => void;
  installTool(id: ToolId): Promise<boolean>;
  cancelInstall(id: ToolId): Promise<void>;
  /** "login" | "relogin" | "logout" for claude / codex */
  loginAction(id: LoginId, action: "login" | "relogin" | "logout"): Promise<void>;
  setOwnLogin(id: LoginId, on: boolean): Promise<void>;
  /** store (or with "" remove) an API key; the value never comes back */
  setApiKey(id: "deepseek", key: string): Promise<void>;
  /** open agy in a terminal window for the Google sign-in (the page shows a code to paste there) */
  agyLogin(): Promise<void>;
  openExternal(url: string): Promise<void>;
  /** a link in a message: http(s) / mailto in the system browser / mail app */
  openLink(url: string): Promise<void>;
  /** a local file in a message, relative to the conversation's folder. Resolves to a note for the user, "" when it opened */
  openFileLink(runId: string, target: string): Promise<string>;

  /** fresh: look for the programs again instead of using what was found before */
  status(fresh?: boolean): Promise<EnvStatus>;
  efficiency(filter: import("../../../../packages/bridge/src/ranking").DeliveryFilter):
    Promise<import("../../../../packages/bridge/src/ranking").DeliveryReport>;
  setProjectBudget(projectId: string, tokens: number): Promise<void>;
  quotaAction(runId: string, ticket: string, command: "cancel" | "resume"): Promise<void>;
  defaultWorkdir(): Promise<string>;
  setDefaultWorkdir(folder: string): Promise<string>;
  pickDir(current?: string): Promise<string | null>;
  listRuns(): Promise<RunMeta[]>;
  listActions(view?: ActionView): Promise<ActionItem[]>;
  handleAction(runId: string, key: string, command: ActionCommand, ticket?: string): Promise<ActionResult>;
  onActionsChanged(cb: () => void): () => void;
  getRun(id: string, before?: number): Promise<{ meta: RunMeta; events: RunEvent[]; olderCursor?: number } | null>;
  /** every record of delegated work from before that page: the dispatch panel covers the whole conversation */
  getWork(id: string, before: number): Promise<RunEvent[]>;
  listCoordination(): Promise<Record<string, import("./coordination").Coordination>>;
  coordinate(projectId: string, command: import("./coordination").CoordinationCommand): Promise<import("./coordination").Coordination>;
  onCoordinationChanged(fn: () => void): () => void;
  listProjects(): Promise<Project[]>;
  createProject(name: string, folder?: string): Promise<Project>;
  renameProject(id: string, name: string): Promise<void>;
  removeProject(id: string): Promise<void>;
  onProjectsChanged(cb: (projects: Project[]) => void): () => void;
  getBoard(projectId: string): Promise<Board>;
  getActivity(): Promise<Activity>;
  getQuota(): Promise<Quota>;
  getAuth(): Promise<AuthInfo>;
  onAuth(cb: (a: AuthInfo) => void): () => void;
  /** the 「程序路径」 setting changed: check the environment again */
  onEnvChanged(cb: () => void): () => void;
  authAction(agent: string, action: "reopen" | "cancel" | "retry"): Promise<void>;
  listAgents(): Promise<AgentDef[]>;
  agentAvatars(): Promise<Record<string, string>>;
  getUpdate(): Promise<UpdateStatus>;
  checkUpdate(): Promise<UpdateStatus>;
  installUpdate(state: UpdateStatus["state"], version?: string): Promise<void>;
  onUpdate(cb: (s: UpdateStatus) => void): () => void;
  /** Tray menu 「新对话」. */
  onTrayNew(cb: () => void): () => void;
  saveAgent(def: AgentDef, apiKey?: string | null): Promise<AgentDef>;
  /** Ready-made agents for「从模板添加」; def is null when the tool isn't installed (note says why). */
  agentPresets(): Promise<{ key: string; label: string; note: string; def: AgentDef | null }[]>;
  removeAgent(id: string): Promise<void>;
  setAgentAvatar(id: string, pngDataUrl: string): Promise<void>;
  testAgent(def: AgentDef, apiKey?: string | null): Promise<AgentTestResult>;
  /** 设置 → 各智能体默认模型 */
  setAgentDefaults(id: string, model: string | null, effort: string | null, autoGlmPacks?: boolean): Promise<AgentDef>;
  agentModels(id: string, fresh?: boolean): Promise<AgentModelList>;
  /** GET {baseUrl}/models for the add/edit dialog. apiKey: typed key, null = no key, undefined = the saved key of agent id. */
  probeModels(baseUrl: string, apiKey?: string | null, id?: string): Promise<AgentModelList>;
  onAgentsChanged(cb: (agents: AgentDef[]) => void): () => void;
  pickImage(purpose?: "logo"): Promise<string | null>;
  pickExecutable(): Promise<string | null>;
  /** 「自动检测」: where the app finds the program with no override */
  detectAgentPath(id: AgentPathId): Promise<string | null>;
  /** 「测试」: run <path> --version (empty path = the program in use) */
  testAgentPath(id: AgentPathId, path: string): Promise<AgentPathTest>;
  /** 「复制诊断信息」: copies the report to the clipboard and returns it */
  copyDiagnostics(): Promise<string>;
  getSettings(): Promise<Settings>;
  saveSettings(s: Partial<Settings>): Promise<Settings>;
  appInfo(): Promise<AppInfo>;
  macPermissions(): Promise<MacPermissions>;
  openMacPrivacy(pane: MacPrivacyPane): Promise<void>;
  refreshBalance(): Promise<void>;
  refreshQuota(ids: string[]): Promise<void>;
  /** read Gemini's usage once (runs agy; user-initiated) */
  refreshGemini(): Promise<void>;
  onQuota(cb: (q: Quota) => void): () => void;
  onActivity(cb: (a: Activity) => void): () => void;
  onBoardChanged(cb: (projectId: string, board: Board) => void): () => void;
  startRun(task: string, projectId: string, options: RunOptions, attachments?: Attachment[]): Promise<RunMeta>;
  sendMessage(runId: string, text: string, attachments?: Attachment[]): Promise<void>;
  /** Message while Claude is working: steer = into the running turn, redirect = stop the turn and resume with it. */
  cancelTask(runId: string, taskId: string): Promise<void>;
  steerRun(runId: string, text: string, attachments: Attachment[] | undefined, mode: "steer" | "redirect" | "queue"): Promise<void>;
  /** Change a conversation's model / effort options; used from its next message on. */
  setRunOptions(runId: string, options: RunOptions): Promise<void>;
  /** rename a conversation */
  renameRun(runId: string, title: string): Promise<void>;
  /** 重新生成标题: sum up the first message again */
  retitleRun(runId: string): Promise<void>;
  /** 归档 / 取消归档 a conversation (its records stay) */
  archiveRun(runId: string, on: boolean): Promise<void>;
  /** 「继续上次的任务」: continue an interrupted conversation with a checkpoint message */
  resumeRun(runId: string): Promise<void>;
  /** default permission for new conversations in a project */
  setProjectPermission(projectId: string, permission: Permission): Promise<void>;
  /** add (on) / remove 「本项目总是允许」 command rules */
  setProjectRules(projectId: string, rules: string[], on: boolean): Promise<void>;
  /** 「我的 Chrome」: how many Chrome windows Claude in Chrome reaches now (null = could not tell) */
  chromeCheck(): Promise<number | null>;
  /** the models / efforts the CLIs use when the app sets none (e.g. ~/.codex/config.toml) */
  toolDefaults(): Promise<{ codex?: { model?: string; effort?: string }; deepseek?: { model?: string } }>;
  /** 工作组预设 (shared by all projects) */
  getGroupPresets(): Promise<GroupPresets>;
  onGroupPresets(cb: (p: GroupPresets) => void): () => void;
  /** create / update (by id) a preset, or delete deleteId (the built-in 默认 goes back to its first state instead) */
  saveGroupPreset(group: WorkGroup | null, deleteId?: string): Promise<WorkGroup | null>;
  /** order of the list, the built-in 默认 included */
  orderGroupPresets(ids: string[]): Promise<void>;
  /** User preference for new conversations, or "" to clear */
  setDefaultGroup(groupId: string): Promise<void>;
  /** Copy files (by path) into the attachments staging folder. */
  stageFiles(paths: string[]): Promise<StageResult>;
  /** Save a pasted image / file that has no path (e.g. a screenshot) into staging. */
  stageBlob(name: string, mime: string, data: Uint8Array, part?: BlobPart): Promise<StageResult>;
  /** File picker, then stage. */
  pickAttachments(): Promise<StageResult>;
  /** 「添加文件路径」: pick folders / files (paths only, nothing is copied). */
  pickPaths(kind: "dir" | "file"): Promise<PathCheck[]>;
  checkPath(p: string): Promise<PathCheck>;
  /** data: URL of an image attachment (only files inside the attachments folder). */
  attachmentPreview(path: string): Promise<string | null>;
  /** Path of a dropped / pasted File object (Electron webUtils); "" when it has none. */
  pathForFile(f: File): string;
  stopRun(runId: string): Promise<void>;
  openPath(p: string): Promise<void>;
  openRunLogs(runId: string): Promise<void>;
  claudeModelLabels(fresh?: boolean): Promise<Record<string, string>>;
  codexModels(fresh?: boolean): Promise<CodexModel[]>;
  buildBridge(): Promise<{ ok: boolean; output: string }>;
  onEvent(cb: (runId: string, ev: RunEvent) => void): () => void;
  onRunsChanged(cb: (runs: RunMeta[]) => void): () => void;
  onSelectRun(cb: (runId: string) => void): () => void;
}

/** Auto-update state (installed build only). */
export interface UpdateStatus {
  protected?: boolean;
  /** available: macOS only — this copy cannot replace itself (reason), the user downloads the new version (url). */
  state: "idle" | "checking" | "latest" | "available" | "downloading" | "ready" | "error";
  url?: string;
  /** macOS: why the update has to be installed by hand */
  reason?: string;
  current: string;
  version?: string;
  percent?: number;
  error?: string;
  checkedAt?: number;
}
