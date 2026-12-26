// Manual post-release smoke test. Only install software in a fresh hosted runner.
// Use the old app's actual GitHub feed, timer, downloader and Restart button IPC.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { RUNNER_TEMP, RUNNER_ENVIRONMENT, GITHUB_REPOSITORY, UPDATE_FROM: from, LOCALAPPDATA } = process.env;
assert.equal(process.platform, "win32");
assert.equal(RUNNER_ENVIRONMENT, "github-hosted");
assert.equal(GITHUB_REPOSITORY, "WenzhuoFAN/claude-studio");
assert.match(from, /^\d+\.\d+\.\d+$/);
const to = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;
assert.ok(from.localeCompare(to, "en", { numeric: true }) < 0, "Select an older version");
const root = path.join(RUNNER_TEMP, "upgrade-test");
const appDir = path.join(root, "studio");
const profile = path.join(root, "profile");
const exe = path.join(appDir, "ClaudeStudio.exe");
const marker = path.join(profile, "data", "test.txt");

function installer(endpoint, version) {
  const release = JSON.parse(execFileSync("gh", ["api", "repos/" + GITHUB_REPOSITORY + "/releases/" + endpoint]));
  assert.equal(release.tag_name, "v" + version);
  assert.ok(!release.draft && !release.prerelease);
  const asset = release.assets.find(a => a.name === "StarweaveStudio-Setup-" + version + ".exe");
  assert.match(asset.digest, /^sha256:[a-f0-9]{64}$/);
  return asset;
}
function verify(bytes, asset) {
  assert.equal(bytes.length, asset.size);
  assert.equal("sha256:" + createHash("sha256").update(bytes).digest("hex"), asset.digest);
  console.log("Verified", asset.name, asset.digest);
}

const old = installer("tags/v" + from, from);
const current = installer("latest", to);
delete process.env.GH_TOKEN;
const response = await fetch(old.browser_download_url);
assert.ok(response.ok, "Installer download failed: " + response.status);
const bytes = Buffer.from(await response.arrayBuffer());
verify(bytes, old);
mkdirSync(path.dirname(marker), { recursive: true });
writeFileSync(marker, "keep");
const setup = path.join(root, old.name);
writeFileSync(setup, bytes);
execFileSync(setup, ["/S", "/currentuser", "/D=" + appDir], { timeout: 120000, windowsVerbatimArguments: true });
assert.ok(existsSync(exe), "Previous version was not installed");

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
  const pending = path.join(LOCALAPPDATA, "claude-studio-updater", "pending", current.name);
  verify(readFileSync(pending), current);
  await evaluate('setTimeout(() => window.mao.installUpdate("ready", ' + JSON.stringify(to) + '), 250); true');
  socket.close();
  await waitFor(() => child.exitCode !== null, 30000, "The old app did not quit");
  // Verify the new window belongs to a relaunched process at the original install location.
  const title = "Starweave Studio v" + to;
  await waitFor(() => {
    const titles = execFileSync("powershell.exe", ["-NoProfile", "-Command",
      "Get-Process ClaudeStudio -ErrorAction SilentlyContinue | Where-Object Path -eq $env:TEST_EXE | ForEach-Object MainWindowTitle; exit 0"],
    { env: { ...process.env, TEST_EXE: exe }, encoding: "utf8" });
    return titles.split(/\r?\n/).includes(title);
  }, 120000, "The new version did not relaunch in place");
  assert.equal(readFileSync(marker, "utf8"), "keep");
  console.log("Upgrade passed:", from, "->", to, "with profile marker intact");
} finally {
  if (child.exitCode === null) child.kill();
}
