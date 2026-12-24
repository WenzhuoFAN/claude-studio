// One-click install (Settings → 智能体): Node.js and npm CLIs go into <userData>/tools, no admin rights,
// no system PATH changes.
// - Node.js: the official nodejs.org LTS archive for this platform/arch, checked against SHASUMS256.txt
//   (npmmirror.com as a fallback mirror when nodejs.org cannot be reached; the checksum is still verified).
// - Claude Code (@anthropic-ai/claude-code), Codex (@openai/codex), Gemini CLI (@google/gemini-cli):
//   `npm install -g --prefix <tools>/npm <pkg>` run with the managed Node.js, so the result is in a
//   predictable place (see managedClaude / managedCodex / managedGemini in the bridge's locate.ts).
// Output of npm is kept in the job log for the UI; it never contains keys (none are passed to npm).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BROWSER_MCP_PKG, agyInstallPath, managedBrowserMcp, managedBrowsersDir, managedClaude, managedCodex, managedGemini, managedModules, managedNode, managedNodeDir, managedNpmCli, managedPrefix, useManagedPath } from "../../../../packages/bridge/src/locate";
import type { InstallJob, ToolId } from "../shared/types";
import { TOOLS } from "./paths";

const WIN = process.platform === "win32";
const NPM_PKG: Partial<Record<ToolId, string>> = { claude: "@anthropic-ai/claude-code", codex: "@openai/codex", gemini: "@google/gemini-cli", browser: BROWSER_MCP_PKG };
const LABEL: Record<ToolId, string> = { claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI", agy: "Antigravity CLI", browser: "浏览器工具", dsh: "DeepSeek Harness", node: "Node.js" };
/** Google's release server for Antigravity CLI (the one its official install.sh / install.ps1 use). */
const AGY_UPDATER = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";
const NODE_DIST = ["https://nodejs.org/dist", "https://npmmirror.com/mirrors/node"];

export class ToolInstaller extends EventEmitter {
  jobs: Partial<Record<ToolId, InstallJob>> = {};
  private procs: Partial<Record<ToolId, ReturnType<typeof spawn>>> = {};
  private aborts: Partial<Record<ToolId, AbortController>> = {};

  private upd(id: ToolId, p: Partial<InstallJob>) {
    const cur = this.jobs[id] ?? { tool: id, running: false, step: "", log: [], at: Date.now() };
    this.jobs[id] = { ...cur, ...p, at: Date.now() };
    this.emit("changed", this.jobs);
  }
  private log(id: ToolId, line: string) {
    const j = this.jobs[id];
    if (!j) return;
    for (const l of line.split(/\r?\n/)) {
      const t = l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trimEnd();
      if (t) j.log.push(t.slice(0, 400));
    }
    if (j.log.length > 300) j.log.splice(0, j.log.length - 300);
    this.emit("changed", this.jobs);
  }

  running = (id: ToolId) => !!this.jobs[id]?.running;

  cancel(id: ToolId) {
    this.aborts[id]?.abort();
    try {
      this.procs[id]?.kill();
    } catch {
      /* gone */
    }
  }

  /** Install a tool (and Node.js first when needed). Resolves when done; errors are in the job. */
  async install(id: ToolId): Promise<boolean> {
    if (this.running(id)) return false;
    if (id === "dsh") throw new Error("DeepSeek Harness 没有自动安装，请从官网下载安装后点「重新检测」");
    this.upd(id, { tool: id, running: true, step: "准备中…", log: [], ok: undefined, error: undefined, percent: undefined });
    try {
      mkdirSync(TOOLS, { recursive: true });
      if (id === "agy") await this.installAgy();
      else if (id === "node" || !managedNode() || !managedNpmCli()) await this.installNode(id);
      if (id !== "node" && id !== "agy") {
        await this.npmInstall(id, NPM_PKG[id]!);
        if (id === "browser") await this.installChromium();
        this.verify(id);
      }
      this.upd(id, { running: false, ok: true, step: `${LABEL[id]} 已安装`, percent: undefined });
      return true;
    } catch (e: any) {
      const msg = this.aborts[id]?.signal.aborted ? "已取消" : String(e?.message ?? e);
      this.log(id, "✗ " + msg);
      this.upd(id, { running: false, ok: false, error: msg, step: "安装失败", percent: undefined });
      return false;
    } finally {
      delete this.aborts[id];
      delete this.procs[id];
    }
  }

  private nodeTarget(): { key: string; file: (v: string) => string } {
    const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : "";
    if (!arch) throw new Error(`不支持的处理器架构：${process.arch}`);
    if (WIN) return { key: `win-${arch}-zip`, file: (v) => `node-${v}-win-${arch}.zip` };
    if (process.platform === "darwin") return { key: `osx-${arch}-tar`, file: (v) => `node-${v}-darwin-${arch}.tar.gz` };
    if (process.platform === "linux") return { key: `linux-${arch}`, file: (v) => `node-${v}-linux-${arch}.tar.gz` };
    throw new Error(`不支持的系统：${process.platform}`);
  }

  private async fetchText(url: string, signal: AbortSignal): Promise<string> {
    const r = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
    if (!r.ok) throw new Error(`HTTP ${r.status}：${url}`);
    return r.text();
  }

  private async installNode(id: ToolId) {
    const ac = (this.aborts[id] ??= new AbortController());
    const t = this.nodeTarget();
    this.upd(id, { step: "查找 Node.js LTS 版本…" });
    let base = "";
    let version = "";
    let lastErr: any;
    for (const b of NODE_DIST) {
      try {
        const list: any[] = JSON.parse(await this.fetchText(`${b}/index.json`, ac.signal));
        const lts = list.find((x) => x.lts && Array.isArray(x.files) && x.files.includes(t.key));
        if (!lts) throw new Error("没有找到适合这台电脑的 Node.js LTS 版本");
        base = b;
        version = String(lts.version);
        break;
      } catch (e) {
        if (ac.signal.aborted) throw e;
        lastErr = e;
        this.log(id, `无法连接 ${b}：${(e as any)?.message ?? e}`);
      }
    }
    if (!version) throw new Error(`无法获取 Node.js 版本列表（${lastErr?.message ?? lastErr}）`);
    const file = t.file(version);
    this.log(id, `Node.js ${version}（${file}，来自 ${new URL(base).host}）`);
    const sums = await this.fetchText(`${base}/${version}/SHASUMS256.txt`, ac.signal);
    const want = sums.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).find((p) => p[1] === file)?.[0]?.toLowerCase();
    if (!want || !/^[0-9a-f]{64}$/.test(want)) throw new Error("SHASUMS256.txt 里没有这个文件的校验值");

    const dl = path.join(TOOLS, ".download");
    rmSync(dl, { recursive: true, force: true });
    mkdirSync(dl, { recursive: true });
    const archive = path.join(dl, file);
    this.upd(id, { step: `下载 Node.js ${version}…`, percent: 0 });
    const res = await fetch(`${base}/${version}/${file}`, { signal: ac.signal });
    if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);
    const total = Number(res.headers.get("content-length") ?? 0);
    const hash = createHash("sha256");
    let got = 0;
    let lastPct = -1;
    const body = Readable.fromWeb(res.body as any);
    body.on("data", (c: Buffer) => {
      hash.update(c);
      got += c.length;
      const pct = total ? Math.floor((got / total) * 100) : -1;
      if (pct !== lastPct && pct >= 0) {
        lastPct = pct;
        this.upd(id, { percent: pct });
      }
    });
    await pipeline(body, createWriteStream(archive), { signal: ac.signal });
    const sha = hash.digest("hex");
    if (sha !== want) throw new Error(`校验失败（SHA256 不一致），已丢弃下载的文件`);
    this.log(id, `✓ SHA256 校验通过 ${sha.slice(0, 16)}…`);

    this.upd(id, { step: "解压 Node.js…", percent: undefined });
    const out = path.join(dl, "x");
    mkdirSync(out, { recursive: true });
    // Windows 10+ ships bsdtar (reads .zip); the full path avoids another tar on PATH (Git's).
    const tar = WIN ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
    await this.run(id, tar, ["-xf", archive, "-C", out], {});
    const inner = readdirSync(out).find((d) => d.startsWith("node-"));
    if (!inner) throw new Error("解压后没有找到 Node.js 文件夹");
    const dest = managedNodeDir();
    rmSync(dest, { recursive: true, force: true });
    renameSync(path.join(out, inner), dest);
    rmSync(dl, { recursive: true, force: true });
    if (!managedNode() || !managedNpmCli()) throw new Error("Node.js 解压后不完整");
    this.log(id, `✓ Node.js ${version} 已装到 ${dest}`);
  }

  /**
   * Antigravity CLI, the way Google's install.sh / install.ps1 do it: platform manifest → download →
   * SHA-512 check → <tools>/agy/agy(.exe), the app's own copy (found before ~/.local/bin/agy). It updates itself later.
   * Unlike the official script it does not run `agy install` (that edits the shell profile / PATH).
   */
  private async installAgy() {
    const id: ToolId = "agy";
    const ac = (this.aborts[id] ??= new AbortController());
    const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "amd64" : "";
    const os = WIN ? "windows" : process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : "";
    if (!arch || !os) throw new Error(`Antigravity CLI 不支持这个系统：${process.platform} ${process.arch}`);
    this.upd(id, { step: "查找 Antigravity CLI 最新版本…" });
    const man = JSON.parse(await this.fetchText(`${AGY_UPDATER}/manifests/${os}_${arch}.json`, ac.signal));
    const url = String(man?.url ?? "");
    const want = String(man?.sha512 ?? "").toLowerCase();
    if (!/^https:\/\/storage\.googleapis\.com\//.test(url) || !/^[0-9a-f]{128}$/.test(want)) throw new Error("版本清单格式不对，已停止安装");
    this.log(id, `Antigravity CLI ${man.version}（${new URL(url).host}）`);
    const dl = path.join(TOOLS, ".download");
    rmSync(dl, { recursive: true, force: true });
    mkdirSync(dl, { recursive: true });
    const file = path.join(dl, path.basename(new URL(url).pathname));
    this.upd(id, { step: `下载 Antigravity CLI ${man.version}…`, percent: 0 });
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);
    const total = Number(res.headers.get("content-length") ?? 0);
    const hash = createHash("sha512");
    let got = 0;
    let lastPct = -1;
    const body = Readable.fromWeb(res.body as any);
    body.on("data", (c: Buffer) => {
      hash.update(c);
      got += c.length;
      const pct = total ? Math.floor((got / total) * 100) : -1;
      if (pct !== lastPct && pct >= 0) {
        lastPct = pct;
        this.upd(id, { percent: pct });
      }
    });
    await pipeline(body, createWriteStream(file), { signal: ac.signal });
    if (hash.digest("hex") !== want) throw new Error("校验失败（SHA-512 不一致），已丢弃下载的文件");
    this.log(id, "✓ SHA-512 校验通过");
    let bin = file;
    if (/\.tar\.gz$/.test(file)) {
      this.upd(id, { step: "解压…", percent: undefined });
      await this.run(id, "/usr/bin/tar", ["-xzf", file, "-C", dl, "antigravity"], {});
      bin = path.join(dl, "antigravity");
    }
    const dest = agyInstallPath();
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(bin, dest);
    if (!WIN) chmodSync(dest, 0o755);
    rmSync(dl, { recursive: true, force: true });
    this.log(id, `✓ 已装到 ${dest}`);
  }

  private async npmInstall(id: ToolId, pkg: string) {
    const node = managedNode()!;
    const npm = managedNpmCli()!;
    const prefix = managedPrefix();
    mkdirSync(prefix, { recursive: true });
    this.upd(id, { step: `安装 ${LABEL[id]}（npm ${pkg}）…`, percent: undefined });
    const env: NodeJS.ProcessEnv = { ...process.env, npm_config_cache: path.join(TOOLS, ".npm-cache"), npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
    // Nothing secret goes to npm.
    for (const k of Object.keys(env)) if (/(KEY|TOKEN|SECRET|PASSWORD)/i.test(k)) delete env[k];
    useManagedPath(env); // postinstall scripts call `node`
    await this.run(id, node, [npm, "install", "-g", "--prefix", prefix, /@\d/.test(pkg.slice(1)) ? pkg : `${pkg}@latest`, `--allow-scripts=${pkg.replace(/(.)@.*$/, "$1")}`, "--no-audit", "--no-fund", "--loglevel", "http"], env).catch((e) => {
      // Windows cannot replace a program while something runs it.
      const locked = WIN && this.jobs[id]?.log.some((l) => /\b(EBUSY|EPERM)\b/.test(l));
      throw locked ? new Error(`${LABEL[id]} 可能正被其他程序使用，请关闭用到它的终端、编辑器或 Chrome 后重试`) : e;
    });
  }

  /**
   * The browser the Playwright tools drive: Playwright's own Chromium, downloaded into <tools>/ms-playwright
   * by the Playwright that came with @playwright/mcp (so the versions match). The user's Chrome is never used.
   */
  private async installChromium() {
    const id: ToolId = "browser";
    const m = managedModules();
    const cli = [path.join(m, "@playwright", "mcp", "node_modules", "playwright", "cli.js"), path.join(m, "playwright", "cli.js")].find((p) => existsSync(p));
    if (!cli) throw new Error("没有找到 Playwright，无法下载浏览器");
    this.upd(id, { step: "下载浏览器（Chromium，约 150 MB）…" });
    const env: NodeJS.ProcessEnv = { ...process.env, PLAYWRIGHT_BROWSERS_PATH: managedBrowsersDir() };
    for (const k of Object.keys(env)) if (/(KEY|TOKEN|SECRET|PASSWORD)/i.test(k)) delete env[k];
    await this.run(id, managedNode()!, [cli, "install", "chromium"], env);
  }

  /** The program is where the app looks for it (and the Claude binary is not the small placeholder). */
  private verify(id: ToolId) {
    const p = id === "claude" ? managedClaude() : id === "codex" ? managedCodex() : id === "gemini" ? managedGemini()?.script : id === "agy" ? (existsSync(agyInstallPath()) ? agyInstallPath() : undefined) : id === "browser" ? managedBrowserMcp()?.script : managedNode();
    if (!p) throw new Error(`npm 装完了，但没有找到 ${LABEL[id]} 的程序文件`);
    if (id === "claude" && p.endsWith(".exe") && statSync(p).size < 1_000_000)
      throw new Error("Claude Code 的安装脚本没有运行（只有占位文件），请点「重试」");
    this.log(id, `✓ ${LABEL[id]}：${p}`);
  }

  private run(id: ToolId, exe: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolve, reject) => {
      const p = spawn(exe, args, { env: Object.keys(env).length ? env : process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      this.procs[id] = p;
      p.stdout?.on("data", (d) => this.log(id, String(d)));
      p.stderr?.on("data", (d) => this.log(id, String(d)));
      p.on("error", (e) => reject(e));
      p.on("close", (code, sig) => (code === 0 ? resolve() : reject(new Error(sig ? "已取消" : `${path.basename(exe)} 退出码 ${code}`))));
    });
  }
}

export const toolsInstalled = () => existsSync(TOOLS);
