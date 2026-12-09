// Antigravity CLI (`agy`): Google's agent CLI for Google AI Pro / Ultra subscribers (Gemini CLI stopped
// accepting Google-account login). Signs in with the Google account in a browser; the sign-in page then
// shows a code that the user pastes into agy, so login runs in a visible terminal window, never here.
// Login state = `agy models` exits 0 (it exits 1 with "Please sign in" otherwise). No token file is read.
import { execFile, spawn } from "node:child_process";
import { locateAgy } from "../../../../packages/bridge/src/locate";
import type { AgentDef } from "../../../../packages/bridge/src/registry";

const WIN = process.platform === "win32";

/** `agy models` output: "<id>\t<label>" per line, after a "Fetching available models..." line. */
export function parseAgyModels(out: string): string[] {
  return out
    .split(/\r?\n/)
    .map((l) => l.split("\t")[0].trim())
    .filter((id) => /^[a-z0-9][\w.-]*$/i.test(id));
}

function agyModelsRun(exe: string): Promise<{ ok: boolean; models: string[] }> {
  return new Promise((resolve) =>
    execFile(exe, ["models"], { windowsHide: true, timeout: 20000, encoding: "utf8" }, (err, stdout) => resolve({ ok: !err, models: err ? [] : parseAgyModels(String(stdout)) })),
  );
}

let cache: { exe: string; at: number; ok: boolean; models: string[] } | null = null;
// Windows: every agy run can flash a Windows Terminal window (agy starts helper processes of its own, which our
// hidden-window flags don't reach), so the login check is repeated far less often there.
const TTL = process.platform === "win32" ? 30 * 60_000 : 60_000;

/** Signed in? `fresh` asks agy again; otherwise a result up to a minute old is used. */
export async function agyStatus(fresh = false): Promise<{ ok: boolean; models: string[] } | null> {
  const exe = locateAgy();
  if (!exe) return null;
  if (!fresh && cache && cache.exe === exe && Date.now() - cache.at < TTL) return cache;
  const r = await agyModelsRun(exe);
  cache = { exe, at: Date.now(), ...r };
  return r;
}
/** Last known state without running agy (for frequent pushes). */
export const agyCachedLogin = (): boolean | undefined => (cache && cache.exe === locateAgy() ? cache.ok : undefined);
export const forgetAgyStatus = () => {
  cache = null;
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
export function openAgyLogin(onChange: () => void): void {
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
  loginOpenSince = Date.now();
  loginPoll = setInterval(async () => {
    const s = await agyStatus(true);
    if (s?.ok || Date.now() - loginOpenSince > 10 * 60_000) {
      if (loginPoll) clearInterval(loginPoll);
      loginPoll = null;
    }
    onChange();
  }, 4000);
  onChange();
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
