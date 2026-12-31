import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { findCodex, managedNode, managedNpmCli } from "./locate.js";

/** Run the boundary checks in the same isolated process that launches the
 * project command. The probe only touches files and a listener we own. */
export const WINDOWS_COMMAND_GUARD = `
const fs = require("node:fs"), path = require("node:path"), net = require("node:net");
const { spawn } = require("node:child_process");
const [root, tmp, outside, outsideWrite, port, ready, executable, ...args] = process.argv.slice(1);
const denied = fn => {
  try { fn(); return false; }
  catch (e) { return ["EACCES", "EPERM", "ENOENT", "ENOTDIR"].includes(e.code); }
};
async function main() {
  if (!denied(() => fs.readFileSync(outside)) || !denied(() => fs.writeFileSync(outsideWrite, "probe", { flag: "wx" })))
    throw new Error("filesystem isolation unavailable");
  for (const dir of [root, tmp]) {
    const file = path.join(dir, ready + ".probe");
    fs.writeFileSync(file, "probe", { flag: "wx" });
    fs.unlinkSync(file);
  }
  const offline = await new Promise(resolve => {
    const socket = net.connect({ host: "127.0.0.1", port: Number(port) });
    const done = result => { socket.destroy(); resolve(result); };
    socket.on("connect", () => done(false));
    socket.on("error", () => done(true));
    socket.setTimeout(1500, () => done(true));
  });
  if (!offline) throw new Error("network isolation unavailable");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(?:path|systemroot|windir|comspec|userprofile|localappdata|appdata|programdata|temp|tmp|tmpdir|home|ci|npm_config_offline|npm_config_update_notifier|npm_config_cache|npm_config_userconfig|pythondontwritebytecode)$/i.test(name)));
  fs.writeSync(1, ready + "\\n");
  const child = spawn(executable, args, { env, shell: false, windowsHide: true, stdio: "inherit" });
  child.on("error", e => { console.error(e.message); process.exitCode = 1; });
  child.on("exit", code => { process.exitCode = code ?? 1; });
}
main().catch(e => { console.error("Studio sandbox: " + e.message); process.exitCode = 78; });
`;

const within = (root: string, file: string) => {
  const rel = path.relative(root, file);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
};

export function restrictedProfileArgs(profile: string, root: string, tmp: string, runtime: string[]): string[] {
  const paths = new Map<string, string>([[":minimal", "read"], ...runtime.map(p => [p, "read"] as [string, string]), [root, "write"], [tmp, "write"]]);
  const filesystem = [...paths].map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`).join(",");
  return ["-c", `permissions.${profile}.filesystem={${filesystem}}`, "-c", `permissions.${profile}.network.enabled=false`];
}

/** Windows has no Seatbelt/bwrap. Use the installed Codex native sandbox in
 * explicit MXC mode (no model, login or quota), with a restricted profile.
 * Unsupported devices and configurations fail before project code runs. */
export async function prepareWindowsCommand(root: string, cwd: string, tmp: string, program: string, args: string[]) {
  let codex: string;
  try { codex = await findCodex(); }
  catch { throw new Error("Windows 尚未安装支持离线命令隔离的 Codex CLI，项目命令未执行。"); }
  if (!/\.exe$/i.test(codex)) throw new Error("Windows 需要原生 Codex 沙箱程序，项目命令未执行。");
  const installed = managedNode() || (!process.versions.electron ? process.execPath : undefined);
  if (!installed) throw new Error("请在工作室安装 Node.js 工具，项目命令未执行。");
  const node = realpathSync(installed), nodeDir = path.dirname(node);
  const sys = process.env.SystemRoot || "C:\\Windows";
  const local = process.env.LOCALAPPDATA || os.tmpdir();
  const trustedRoots = [nodeDir, sys, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], path.join(local, "Programs")].filter((p): p is string => !!p);
  const search = (process.env.PATH ?? "").split(path.delimiter).filter(p => path.isAbsolute(p) && trustedRoots.some(root => within(root, p)));
  let executable = node;
  const runtime = [nodeDir];
  if (program === "npm") {
    const cli = managedNpmCli() || path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    if (!existsSync(cli)) throw new Error("找不到 npm 命令，请检查 Node.js 工具安装。");
    const npm = realpathSync(cli);
    runtime.push(path.resolve(npm, "../.."));
    args = [npm, ...args];
  } else if (program !== "node") {
    const names = program === "python3" ? ["python3.exe", "python.exe"] : [program + ".exe"];
    const found = search.flatMap(dir => names.map(name => path.join(dir, name))).find(file => existsSync(file));
    if (!found) throw new Error("找不到命令 " + program + "，请检查工具是否已安装");
    executable = realpathSync(found);
    if (!trustedRoots.some(root => within(root, executable))) throw new Error("命令程序位于未经授权的工具目录。");
    runtime.push(path.dirname(executable));
  }
  const env: NodeJS.ProcessEnv = {
    PATH: [...new Set([...runtime, path.join(sys, "System32"), sys])].join(path.delimiter),
    SystemRoot: sys, WINDIR: sys, ComSpec: path.join(sys, "System32", "cmd.exe"),
    USERPROFILE: os.homedir(), LOCALAPPDATA: local, APPDATA: process.env.APPDATA, ProgramData: process.env.ProgramData,
    SystemDrive: process.env.SystemDrive, ProgramFiles: process.env.ProgramFiles, "ProgramFiles(x86)": process.env["ProgramFiles(x86)"],
    ProgramW6432: process.env.ProgramW6432, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH,
    PATHEXT: process.env.PATHEXT,
    TEMP: tmp, TMP: tmp, TMPDIR: tmp, HOME: tmp, CI: "1",
    npm_config_offline: "true", npm_config_update_notifier: "false", npm_config_cache: path.join(tmp, "npm-cache"),
    npm_config_userconfig: path.join(tmp, "npmrc"), PYTHONDONTWRITEBYTECODE: "1",
  };
  const probe = realpathSync(mkdtempSync(path.join(local, "studio-sandbox-probe-")));
  const listener = createServer(socket => socket.destroy());
  const cleanup = () => {
    if (listener.listening) listener.close();
    rmSync(probe, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    const outside = path.join(probe, "read-probe.txt"), outsideWrite = path.join(probe, "write-probe.txt");
    writeFileSync(outside, "studio sandbox probe");
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const addr = listener.address();
    if (!addr || typeof addr === "string") throw new Error("无法校验 Windows 命令隔离。");
    const nonce = randomBytes(12).toString("hex"), ready = "STUDIO_SANDBOX_" + nonce;
    const profile = "studio_" + nonce;
    const argv = [
      "-c", 'windows.sandbox="mxc"', ...restrictedProfileArgs(profile, root, tmp, runtime),
      "sandbox", "--include-managed-config", "--permission-profile", profile, "--cd", cwd, "--",
      node, "-e", WINDOWS_COMMAND_GUARD, "--", root, tmp, outside, outsideWrite, String(addr.port), ready, executable, ...args,
    ];
    return { cmd: codex, argv, env, ready, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
