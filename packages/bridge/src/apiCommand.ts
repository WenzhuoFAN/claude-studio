// Project scripts are untrusted even when the command is just "npm test".
// Never fall back to executing them with the bridge's filesystem, network or environment.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { killTree, managedNode, managedNpmCli } from "./locate.js";
import { classifyCommand, type CmdRecord } from "./cmdpolicy.js";
import { cancellers, delegationScope, preCancelled } from "./runner.js";
import { prepareWindowsCommand } from "./windowsCommand.js";

const basic = ["node", "npm", "ls", "cat", "tail", "head", "grep", "wc"];
// The sandbox is the limit, not the program: npm scripts and make run a shell anyway.
const all = [...basic, "python3", "pytest", "go", "cargo", "make", "tsc", "rg", ...(process.platform === "win32" ? [] : ["bash"])];
/** DeepSeek had every command in its own Harness, in each permission level that can edit. */
export const programsFor = (def: { builtin?: string }) => (process.env.MAO_PERMISSION === "whitelist" && def.builtin !== "deepseek" ? basic : all);
const children = new Set<number>();
function stop(pid: number) {
  if (process.platform === "win32") {
    killTree(pid);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* already exited */
  }
}
process.once("exit", () => {
  for (const pid of children) stop(pid);
});

function launcher(root: string, cwd: string, tmp: string, program: string, args: string[]) {
  const mac = process.platform === "darwin";
  const installed = managedNode() || (!process.versions.electron ? process.execPath : undefined);
  const node = installed && realpathSync(installed);
  const dirs = [...(node ? [path.dirname(node)] : []), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  const env = {
    PATH: dirs.join(":"),
    HOME: tmp,
    TMPDIR: tmp,
    LANG: "en_US.UTF-8",
    CI: "1",
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const cli = managedNpmCli();
  const npm = cli && realpathSync(cli);
  if (program === "npm" && npm && node) {
    program = "node";
    args = [npm, ...args];
  }
  const exe = dirs.map((dir) => path.join(dir, program)).find((f) => existsSync(f));
  if (!exe) throw new Error("找不到命令 " + program + "，请检查工具是否已安装");
  if (mac && existsSync("/usr/bin/sandbox-exec")) {
    const params: string[] = [];
    const param = (value: string) => {
      const key = "DIR" + params.length;
      params.push("-D", key + "=" + value);
      return '(param "' + key + '")';
    };
    const ancestors = new Set<string>();
    const runtime = [
      "/System",
      "/usr/lib",
      "/usr/share",
      "/usr/bin",
      "/bin",
      "/Library/Developer",
      "/opt/homebrew/Cellar",
      "/opt/homebrew/opt",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/local/lib",
    ];
    if (node) runtime.push(node);
    if (npm) runtime.push(path.resolve(npm, "../.."));
    for (const dir of [root, tmp, ...runtime]) {
      for (let p = path.dirname(dir); p !== "/"; p = path.dirname(p)) ancestors.add(p);
    }
    const profile = [
      "(version 1)(deny default)",
      "(allow process-exec process-fork sysctl-read)(allow signal (target self))",
      "(allow file-read-metadata " + [...ancestors].map((dir) => "(literal " + param(dir) + ")").join(" ") + ")",
      '(allow file-read* (literal "/") (literal "/dev/urandom") (literal "/dev/random") (literal "/private/etc/localtime") (subpath "/private/var/select") ' +
        runtime.map((dir) => "(subpath " + param(dir) + ")").join(" ") +
        ")",
      '(allow file-read* file-write* (literal "/dev/null") (subpath ' + param(root) + ") (subpath " + param(tmp) + "))",
      "(deny file-write-create (vnode-type SYMLINK))",
    ].join("\n");
    return { cmd: "/usr/bin/sandbox-exec", argv: [...params, "-p", profile, exe, ...args], env };
  }
  if (process.platform === "linux" && existsSync("/usr/bin/bwrap")) {
    const ro = ["/usr", "/bin", "/lib", "/lib64", "/opt/node", "/etc/ld.so.cache"];
    if (node && !node.startsWith("/usr/")) ro.push(node);
    if (npm && !npm.startsWith("/usr/")) ro.push(path.resolve(npm, "../.."));
    return {
      cmd: "/usr/bin/bwrap",
      argv: [
        "--unshare-all",
        "--die-with-parent",
        "--cap-drop",
        "ALL",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        ...ro.filter((p) => existsSync(p)).flatMap((p) => ["--ro-bind", p, p]),
        "--bind",
        root,
        root,
        "--bind",
        tmp,
        tmp,
        "--chdir",
        cwd,
        "--",
        exe,
        ...args,
      ],
      env,
    };
  }
  throw new Error("本机缺少受支持的命令沙箱，未执行命令。");
}

export async function runSandboxed(root: string, cwd: string, program: string, args: string[], commands: CmdRecord[], timeout: number, programs = all) {
  const record = classifyCommand([program, ...args], cwd, [root]);
  commands.push(record);
  if (
    !programs.includes(program) ||
    (program === "npm" && !["test", "run", "run-script", "start", "--version"].includes(args[0])) ||
    args.some(
      (arg) => arg.includes("\0") || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(arg) || /^(?:--inspect|--experimental-inspector|--debug|--watch)/.test(arg),
    )
  ) {
    record.verdict = "block";
    record.reason = "不允许的程序或参数";
  }
  if (record.verdict !== "allow") throw new Error("不允许执行命令：" + record.reason);
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "studio-test-")));
  const scope = delegationScope.getStore();
  let cleanup: (() => void) | undefined;
  try {
    const win = process.platform === "win32" ? await prepareWindowsCommand(root, cwd, tmp, program, args) : undefined;
    cleanup = win?.cleanup;
    const { cmd, argv, env } = win ?? launcher(root, cwd, tmp, program, args);
    if (scope && preCancelled.has(scope)) throw new Error("任务已取消，项目命令未执行。");
    return await new Promise<{ data: string; status: string; failed: boolean }>((resolve, reject) => {
      const child = spawn(cmd, argv, { cwd, env, shell: false, detached: !win, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const pid = child.pid;
      if (pid) children.add(pid);
      let output = "",
        truncated = false,
        reason = "";
      let ready = !win, startupTail = "";
      const collect = (chunk: string) => {
        output += chunk;
        if (output.length > 16000) {
          truncated = true;
          output = output.slice(-16000);
        }
      };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (win && !ready) {
          startupTail += chunk;
          ready = startupTail.includes(win.ready);
          startupTail = startupTail.slice(-win.ready.length);
        }
        collect(chunk);
      });
      child.stderr.setEncoding("utf8").on("data", collect);
      const kill = (why: string) => {
        reason = why;
        if (pid) stop(pid);
      };
      const timer = setTimeout(() => kill("命令超时"), Math.min(120000, timeout));
      if (scope) cancellers.set(scope, kill);
      child.once("error", reject);
      child.once("exit", () => {
        if (pid && !win) stop(pid);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (pid) children.delete(pid);
        if (win) output = output.replaceAll(win.ready + "\r\n", "").replaceAll(win.ready + "\n", "");
        if (!ready) {
          record.verdict = "block";
          reason ||= "Windows 命令沙箱未启动或隔离检查未通过，项目命令未执行。需要支持 MXC 的 Windows 和 Codex CLI。";
        }
        record.reason = reason || (signal ? "信号 " + signal : "退出码 " + code);
        resolve({
          status: record.reason,
          failed: !!reason || code !== 0,
          data: record.reason + "\n" + (truncated ? "…仅保留末尾输出\n" : "") + output,
        });
      });
    });
  } catch (error) {
    record.verdict = "block";
    record.reason = String(error);
    throw error;
  } finally {
    if (scope) cancellers.delete(scope);
    cleanup?.();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
