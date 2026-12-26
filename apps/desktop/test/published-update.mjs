// Manual post-release smoke test. Only install software in a fresh hosted runner.
// Use the old app's actual GitHub feed, timer, downloader and Restart button IPC.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { RUNNER_TEMP, RUNNER_ENVIRONMENT, GITHUB_REPOSITORY, UPDATE_FROM: from, LOCALAPPDATA, APPDATA, HOME } = process.env;
const mac = process.platform === "darwin";
assert.ok(mac || process.platform === "win32");
assert.equal(RUNNER_ENVIRONMENT, "github-hosted");
assert.equal(GITHUB_REPOSITORY, "WenzhuoFAN/claude-studio");
assert.match(from, /^\d+\.\d+\.\d+$/);
const to = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
assert.ok(from.localeCompare(to, "en", { numeric: true }) < 0, "Select an older version");
const root = path.join(realpathSync(RUNNER_TEMP), "upgrade-test");
const appDir = path.join(root, mac ? "Starweave Studio.app" : "studio");
const exe = mac ? path.join(appDir, "Contents/MacOS/Starweave Studio") : path.join(appDir, "ClaudeStudio.exe");
// The installer's relaunch starts with the runner's normal environment.
const profile = path.join(mac ? path.join(HOME, "Library/Application Support") : APPDATA, "Claude 的工作室");
assert.ok(!existsSync(profile) && !existsSync(root), "A clean hosted runner is required");

function installer(endpoint, version) {
  const release = JSON.parse(execFileSync("gh", ["api", "repos/" + GITHUB_REPOSITORY + "/releases/" + endpoint]));
  assert.equal(release.tag_name, "v" + version);
  assert.ok(!release.draft && !release.prerelease);
  const name = mac ? "StarweaveStudio-" + version + "-mac-universal.zip" : "StarweaveStudio-Setup-" + version + ".exe";
  const asset = release.assets.find(a => a.name === name);
  assert.equal(asset?.browser_download_url, "https://github.com/" + GITHUB_REPOSITORY + "/releases/download/v" + version + "/" + name);
  assert.match(asset.digest, /^sha256:[a-f0-9]{64}$/);
  return asset;
}
function verify(bytes, asset) {
  assert.equal(bytes.length, asset.size);
  assert.equal("sha256:" + createHash("sha256").update(bytes).digest("hex"), asset.digest);
  console.log("Verified", asset.name, asset.digest);
}

function verifyMac(version) {
  const plist = path.join(appDir, "Contents/Info.plist");
  const actual = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist], { encoding: "utf8" });
  assert.equal(actual.trim(), version);
  execFileSync(process.execPath, ["apps/desktop/build/verify-mac-signature.cjs", appDir, "--computer-helper"], { stdio: "inherit" });
  console.log("Verified Mac version and release identity", version);
}

const old = installer("tags/v" + from, from);
const current = installer("latest", to);
delete process.env.GH_TOKEN;
const response = await fetch(old.browser_download_url);
assert.ok(response.ok, "Installer download failed: " + response.status);
const bytes = Buffer.from(await response.arrayBuffer());
verify(bytes, old);
mkdirSync(root);
const setup = path.join(root, old.name);
writeFileSync(setup, bytes);
if (mac) {
  execFileSync("/usr/bin/ditto", ["-x", "-k", setup, root], { timeout: 120000 });
  verifyMac(from);
} else {
  execFileSync(setup, ["/S", "/currentuser", "/D=" + appDir], { timeout: 120000, windowsVerbatimArguments: true });
}
assert.ok(existsSync(exe), "Previous version was not installed");

const folder = path.join(root, "project");
const startedAt = Date.now();
const projects = path.join(profile, "data/projects.json");
const settings = path.join(profile, "data/account-profiles/guest/settings.json");
const meta = path.join(profile, "runs/history/meta.json");
const events = path.join(profile, "runs/history/events.jsonl");
for (const dir of [folder, path.dirname(settings), path.dirname(meta)]) mkdirSync(dir, { recursive: true });
writeFileSync(projects, JSON.stringify([{ id: "p", name: "Upgrade", folder, createdAt: startedAt }]));
writeFileSync(settings, JSON.stringify({ appearance: "classic", autoUpdateTools: false }));
writeFileSync(meta, JSON.stringify({ id: "history", title: "Saved", titleBy: "user", workdir: folder, projectId: "p", startedAt, status: "done" }));
writeFileSync(events, JSON.stringify({ k: "text", text: "Prior reply", seq: 1, t: startedAt }) + "\n");

const child = spawn(exe, ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", "--user-data-dir=" + profile], {
  env: { ...process.env, MAO_USER_DATA: profile, MAO_NO_AUTO_LOGIN: "1" },
  stdio: "inherit",
});
async function waitFor(read, timeout, message) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(500);
  } while (Date.now() < end);
  throw new Error(message);
}

try {
  const portFile = path.join(profile, "DevToolsActivePort");
  const port = await waitFor(() => existsSync(portFile) && parseInt(readFileSync(portFile, "utf8"), 10), 30000, "No app port");
  const page = await waitFor(async () => {
    const pages = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
    return pages.find(p => p.type === "page" && p.url.startsWith("file:") && p.url.endsWith("/renderer/index.html"));
  }, 30000, "No Studio window");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, "open");
  let id = 0;
  async function evaluate(expression) {
    const request = ++id;
    socket.send(JSON.stringify({ id: request, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    for (;;) {
      const [event] = await once(socket, "message", { signal: AbortSignal.timeout(10000) });
      const reply = JSON.parse(event.data);
      if (reply.id !== request) continue;
      assert.ok(!reply.error && !reply.result.exceptionDetails, "Renderer call failed");
      return reply.result.result.value;
    }
  }
  let last;
  await waitFor(async () => {
    const status = await evaluate("window.mao?.getUpdate()");
    if (!status) return false;
    if (status.state !== last) console.log("Updater", status);
    last = status.state;
    assert.equal(status.current, from);
    assert.ok(["idle", "checking", "downloading", "ready"].includes(status.state), "Expected automatic download");
    if (status.state !== "ready") return false;
    assert.equal(status.version, to);
    return true;
  }, 300000, "The update did not become ready");
  assert.equal(await evaluate("window.mao.getSettings().then(s => s.appearance)"), "classic");
  assert.equal(await evaluate("window.mao.listProjects().then(p => p[0]?.name)"), "Upgrade");
  assert.equal(await evaluate("window.mao.getRun('history').then(r => r?.meta.title)"), "Saved");
  if (!mac) {
    const pending = path.join(LOCALAPPDATA, "claude-studio-updater", "pending", current.name);
    verify(readFileSync(pending), current);
  }
  await evaluate('setTimeout(() => window.mao.installUpdate("ready", ' + JSON.stringify(to) + '), 250); true');
  socket.close();
  await waitFor(() => child.exitCode !== null, 30000, "The old app did not quit");
  if (mac) {
    const log = path.join(profile, "update/update.log");
    await waitFor(() => existsSync(log) && readFileSync(log, "utf8").includes(" updated: " + appDir), 90000, "Bundle replacement failed");
    verifyMac(to);
    await waitFor(() => execFileSync("/bin/ps", ["-Aww", "-o", "command="], { encoding: "utf8" })
      .split("\n").some(cmd => cmd === exe || cmd.startsWith(exe + " ")), 60000, "Mac app did not relaunch");
  } else {
    const title = "Starweave Studio v" + to;
    await waitFor(() => {
      const titles = execFileSync("powershell.exe", ["-NoProfile", "-Command",
        "Get-Process ClaudeStudio -ErrorAction SilentlyContinue | Where-Object Path -eq $env:TEST_EXE | ForEach-Object MainWindowTitle; exit 0"],
      { env: { ...process.env, TEST_EXE: exe }, encoding: "utf8" });
      return titles.split(/\r?\n/).includes(title);
    }, 120000, "The new version did not relaunch in place");
  }
  assert.equal(JSON.parse(readFileSync(projects))[0].folder, folder);
  assert.equal(JSON.parse(readFileSync(settings)).appearance, "classic");
  assert.equal(JSON.parse(readFileSync(meta)).title, "Saved");
  assert.equal(JSON.parse(readFileSync(events, "utf8").split("\n")[0]).text, "Prior reply");
  console.log("Upgrade passed:", from, "->", to, "with project, settings and history intact");
} finally {
  if (child.exitCode === null) child.kill();
}
