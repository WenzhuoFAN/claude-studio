// Antigravity CLI (`agy`): Google's agent CLI for Google AI Pro / Ultra subscribers (Gemini CLI stopped
// accepting Google-account login). Signs in with the Google account in a browser; the sign-in page then
// shows a code that the user pastes into agy, so login runs in a visible terminal window, never here.
// A successful `agy models` or a parsed `agy usage --json` response confirms login.
import { execFile, spawn } from "node:child_process";
import { locateAgy } from "../../../../packages/bridge/src/locate";
import type { AgentDef } from "../../../../packages/bridge/src/registry";
import type { Quota, QuotaWindow } from "../shared/types";
import { onceADay } from "./daily";

const WIN = process.platform === "win32";

/** `agy models` output: "<id>\t<label>" per line, after a "Fetching available models..." line. */
export function parseAgyModels(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((l) => l.split("\t")[0].trim())
    .filter((id) => /^[a-z0-9][\w.-]*$/i.test(id));
}

type AgyModels = { ok: boolean; models: string[] };
type AgyUsage = NonNullable<Quota["gemini"]>;
type AgyAnswer = { usage?: AgyUsage; failed?: AgyUsage["failed"] };
type AgyChecks = {
  exe: string;
  login?: { at: number; ok: boolean };
  models?: { at: number; result: AgyModels };
  checkingModels?: Promise<AgyModels>;
  checkingUsage?: Promise<AgyAnswer>;
};

const MODELS_TTL = 10 * 60_000;
// Every check starts agy (and its MCP servers), so keep the longer login interval on Windows.
const LOGIN_OK_TTL = WIN ? 30 * 60_000 : 10 * 60_000;
const LOGIN_FAILURE_TTL = WIN ? 30 * 60_000 : 60_000;
let checks: AgyChecks | undefined;

function agyChecks(exe: string): AgyChecks {
  if (checks?.exe !== exe) checks = { exe };
  return checks;
}

function checkAgyModels(state: AgyChecks): Promise<AgyModels> {
  if (state.checkingModels) return state.checkingModels;
  const loginAtStart = state.login;
  return state.checkingModels = new Promise<AgyModels>((resolve) =>
    execFile(state.exe, ["models"], { windowsHide: true, timeout: 20_000, encoding: "utf8" }, (err, stdout) => {
      resolve({ ok: !err, models: err ? [] : parseAgyModels(String(stdout)) });
    }),
  ).then((result) => {
    const at = Date.now();
    if (result.ok || !state.login?.ok || state.login === loginAtStart) state.login = { at, ok: result.ok };
    state.models = result.ok ? { at, result } : undefined;
    return result;
  }).finally(() => {
    state.checkingModels = undefined;
  });
}

/** Login-only checks can use a recent success or wait for an active quota read. */
export async function agyStatus(recheckFailure = false): Promise<{ ok: boolean } | null> {
  const exe = locateAgy();
  if (!exe) return null;
  const state = agyChecks(exe);
  if (state.login?.ok && Date.now() - state.login.at < LOGIN_OK_TTL) return state.login;
  if (state.checkingUsage) {
    await state.checkingUsage;
    if (state !== checks) return agyStatus(recheckFailure);
    if (state.login?.ok && Date.now() - state.login.at < LOGIN_OK_TTL) return state.login;
  }
  if (!recheckFailure && !state.checkingModels && state.login && !state.login.ok && Date.now() - state.login.at < LOGIN_FAILURE_TTL) return state.login;
  const result = await checkAgyModels(state);
  return state === checks ? result : agyStatus(recheckFailure);
}

/** The model picker needs a list from `agy models` for the current account. */
export async function agyModels(fresh = false): Promise<AgyModels | null> {
  const exe = locateAgy();
  if (!exe) return null;
  const state = agyChecks(exe);
  if (!fresh && state.models && Date.now() - state.models.at < MODELS_TTL) return state.models.result;
  if (!fresh && !state.checkingModels && !state.checkingUsage && state.login && !state.login.ok && Date.now() - state.login.at < LOGIN_FAILURE_TTL) {
    return { ok: false, models: [] };
  }
  const result = await checkAgyModels(state);
  return state === checks ? result : agyModels();
}

const askUsage = (exe: string) => new Promise<AgyAnswer>((resolve) =>
  execFile(exe, ["usage", "--json"], { windowsHide: true, timeout: 30_000, encoding: "utf8", maxBuffer: 1 << 20 }, (err, out, stderr) => {
    const usage = err ? null : parseAgyUsage(String(out));
    if (usage) return resolve({ usage });
    // agy explains itself on stderr: "Error: Please sign in to view account usage. …"
    const said = String(stderr ?? "").match(/^Error: *(.+)$/m)?.[1].slice(0, 200);
    if (/\bsign in\b/i.test(said ?? "")) return resolve({ failed: { label: "未登录", reason: "Antigravity 没有登录 Google 账号，或暂时无法核对登录" } });
    if (!err) return resolve({ failed: { label: "暂无额度信息", reason: "Antigravity 没有给出 Gemini 的额度" } });
    resolve({ failed: { label: "额度读取失败", reason: said ?? (err.killed ? "Antigravity 30 秒内没有回应" : "Antigravity 没有正常结束") } });
  }));

/** The account's limits, or why there are none. Concurrent login-only checks share this proof of login. */
export function agyUsage(exe: string): Promise<AgyAnswer> {
  const state = agyChecks(exe);
  return state.checkingUsage ??= askUsage(exe).then((answer) => {
    // Everything is to be checked again since, maybe for another account.
    if (state !== checks) return agyUsage(locateAgy() ?? exe);
    if (answer.usage) state.login = { at: answer.usage.at, ok: true };
    return answer;
  }).finally(() => {
    state.checkingUsage = undefined;
  });
}

let updating = false;
/**
 * Windows: agy's own background updater is off (quietAgyUpdater), so run `agy update` once a day instead. Started
 * with a hidden console that everything below it inherits, it opens no window. Call only while no agent is working:
 * it replaces agy.exe.
 */
export function updateAgyIfDue(stamp: string): void {
  const exe = WIN && !updating ? locateAgy() : undefined;
  if (!exe || checks?.checkingModels || checks?.checkingUsage || loginPoll || !onceADay(stamp)) return;
  updating = true;
  execFile(exe, ["update"], { windowsHide: true, timeout: 10 * 60_000, encoding: "utf8" }, (err) => {
    updating = false;
    if (err) console.error("[agy] update failed", err.message);
  });
}

/** `agy usage --json` → the "Gemini Models" group as 5-hour / weekly windows (used % = 1 − remaining). */
export function parseAgyUsage(out: string): AgyUsage | null {
  try {
    const j = JSON.parse(out.trim().split(/\r?\n/).filter((l) => l.startsWith("{")).pop() ?? "");
    if (j.status && j.status !== "SUCCESS") return null;
    const groups: any[] = j.command?.data?.groups ?? [];
    const g = groups.find((x) => /gemini/i.test(x?.name ?? "") || (x?.buckets ?? []).some((b: any) => /^gemini-/.test(b?.id ?? "")));
    if (!g) return null;
    const win = (w: string): QuotaWindow | undefined => {
      const b = (g.buckets ?? []).find((x: any) => x?.window === w || x?.id === `gemini-${w}`);
      // A limit that does not count now, such as the 5-hour one once the week is used up, is marked as disabled.
      if (!b || b.disabled || typeof b.remaining_fraction !== "number") return undefined;
      const t = Date.parse(b.reset_time ?? "");
      return { usedPercent: Math.max(0, Math.round((1 - b.remaining_fraction) * 1000) / 10), resetsAt: t > 946684800000 ? t : 0 };
    };
    const short = win("5h");
    const weekly = win("weekly");
    return short || weekly ? { short, weekly, shortLabel: "5 小时", at: Date.now() } : null;
  } catch {
    return null;
  }
}

/** Last known state without running agy (for frequent pushes). */
export const agyCachedLogin = (): boolean | undefined => (checks && checks.exe === locateAgy() ? checks.login?.ok : undefined);
export const forgetAgyStatus = () => {
  checks = undefined;
};

/** Command that opens agy in a visible terminal window (the sign-in needs a pasted code). */
export function agyLoginCmd(exe: string): string {
  if (WIN) return `cmd.exe /c start "" "${exe}"`;
  if (process.platform === "darwin") return `/usr/bin/open -a Terminal "${exe}"`;
  return `x-terminal-emulator -e "${exe}"`;
}

let loginPoll: NodeJS.Timeout | null = null;
let loginOpenSince = 0;
export const agyLoggingIn = () => loginPoll !== null;

/** 「登录」: open agy in a terminal window, then check every few seconds until signed in (10 min max). */
export function openAgyLogin(onChange: (signedIn: boolean) => void): void {
  const exe = locateAgy();
  if (!exe) throw new Error("没有找到 Antigravity CLI，请先安装");
  const child = WIN
    ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "start", '""', `"${exe}"`], { windowsVerbatimArguments: true, detached: true, stdio: "ignore" })
    : process.platform === "darwin"
      ? spawn("/usr/bin/open", ["-a", "Terminal", exe], { detached: true, stdio: "ignore" })
      : spawn("x-terminal-emulator", ["-e", exe], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
  if (loginPoll) clearInterval(loginPoll);
  forgetAgyStatus();
  loginOpenSince = Date.now();
  const poll = setInterval(async () => {
    const currentExe = locateAgy();
    const state = currentExe ? agyChecks(currentExe) : undefined;
    const result = state ? await checkAgyModels(state) : null;
    if (loginPoll !== poll || (state && state !== checks)) return;
    if (result?.ok || Date.now() - loginOpenSince > 10 * 60_000) {
      clearInterval(poll);
      loginPoll = null;
    }
    if (result?.ok && state) {
      forgetAgyStatus();
      agyChecks(state.exe).login = state.login;
    }
    onChange(result?.ok === true);
  }, 4000);
  loginPoll = poll;
  onChange(false);
}

/**
 * The Gemini team member when it runs on the Google subscription (连接方式「Google 订阅」). Same id,
 * name and colour as the API-key Gemini CLI member: one Gemini, two ways to reach it.
 */
export const AGY_OLD_ROLE = "长上下文，适合通读整个项目、找 bug、代码审查第二意见、写文档和中小型实现（用 Google AI Pro 订阅额度，每 5 小时刷新）；能改工作目录里的文件，但不能运行命令（交给 Codex / DeepSeek）；不派大批量生成";
export const AGY_ROLE = "长上下文，适合通读整个项目、找 bug、代码审查、方案讨论、写文档和中小型实现（用 Google AI Pro 订阅额度，每 5 小时刷新）；能改文件、运行命令；不派大批量生成";

export function antigravityAgent(exe: string): AgentDef {
  return {
    id: "gemini",
    name: "Gemini",
    type: "cli",
    color: "#8E6CF0",
    role: "长上下文，适合通读整个项目、找 bug、代码审查、方案讨论、写文档和中小型实现（用 Google AI Pro 订阅额度，每 5 小时刷新）；能改文件、运行命令；不派大批量生成",
    canEdit: true,
    canRun: true,
    enabled: true,
    // Empty = agy's own default model; 设置 → 各智能体默认模型 lists what the account can use.
    defaultModel: "",
    cli: {
      exe,
      // -p= : the task comes on stdin as one stream-json message ("-p" alone would take the next flag as the prompt)
      args: "--output-format stream-json --input-format stream-json --mode auto --model {model} --effort {effort} -p=",
      input: "stream-json",
      output: "jsonl",
      answerField: "result.response",
      healthCmd: `"${exe}" models`,
      loginCmd: agyLoginCmd(exe),
    },
  };
}

/** A CLI agent that runs Antigravity CLI (by its program name). */
export const isAntigravity = (a: AgentDef) => a.builtin === "gemini" || (a.type === "cli" && /(^|[\\/])agy(\.exe)?$/i.test(a.cli?.exe ?? ""));
