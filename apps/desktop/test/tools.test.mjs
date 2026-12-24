// The app's own programs, installed and updated with a stand-in for npm: no network, nothing outside a temp folder.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { onceADay } from "../src/main/daily.ts";
import { newerVersion, replacePackage } from "../src/main/npmPackage.ts";

const WIN = process.platform === "win32";
const base = mkdtempSync(path.join(tmpdir(), "studio-tools-"));
process.env.MAO_USER_DATA = base;
const tools = path.join(base, "tools");
const electron = "data:text/javascript," + encodeURIComponent(`
  export const app = { isPackaged: false, setName() {}, setPath() {}, getAppPath: () => ${JSON.stringify(base)}, getPath: () => ${JSON.stringify(base)} };
`);
const hook = registerHooks({
  resolve(id, ctx, next) {
    if (id === "electron") return { shortCircuit: true, url: electron };
    if (id.startsWith(".") && !path.extname(id) && ctx.parentURL?.endsWith(".ts")) return { shortCircuit: true, url: new URL(id + ".ts", ctx.parentURL).href };
    return next(id, ctx);
  },
});
after(async () => {
  hook.deregister();
  for (let i = 0; i < 20; i++) {
    try { return rmSync(base, { recursive: true, force: true }); } catch { await sleep(250); } // a program that was just stopped
  }
});

// The program is a copy of Node.js, which can be started and answers --version like the real ones.
const node = path.join(tools, "node", ...(WIN ? ["node.exe"] : ["bin", "node"]));
const npmCli = path.join(tools, "node", ...(WIN ? [] : ["lib"]), "node_modules", "npm", "bin", "npm-cli.js");
for (const f of [node, npmCli]) mkdirSync(path.dirname(f), { recursive: true });
copyFileSync(process.execPath, node);
writeFileSync(npmCli, `
  const fs = require("node:fs"), path = require("node:path");
  const release = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(base, "release.json"))}));
  const prefix = process.argv[process.argv.indexOf("--prefix") + 1];
  const pkg = path.join(prefix, ${JSON.stringify(WIN ? "" : "lib")}, "node_modules", "@openai", "codex");
  const bin = path.join(pkg, "node_modules", "@openai", "codex-" + process.platform + "-" + process.arch, "vendor", "here", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: release.version }));
  fs.writeFileSync(path.join(pkg, "only-in-" + release.version), "");
  const launcher = path.join(prefix, ${JSON.stringify(WIN ? "codex.cmd" : "bin/codex")});
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, "launcher " + release.version);
  if (release.fails) { console.error("npm error network"); process.exit(1); }
  const exe = path.join(bin, ${JSON.stringify(WIN ? "codex.exe" : "codex")});
  if (release.broken) fs.writeFileSync(exe, "exit 126\\n", { mode: 0o755 });
  else fs.copyFileSync(process.execPath, exe);
`);
const publish = (release) => writeFileSync(path.join(base, "release.json"), JSON.stringify(release));

const { ToolInstaller } = await import("../src/main/tools.ts");
const { managedCodex, managedModules, managedPrefix } = await import("../../../packages/bridge/src/locate.ts");
const pkg = () => path.join(managedModules(), "@openai", "codex");
const version = () => JSON.parse(readFileSync(path.join(pkg(), "package.json"), "utf8")).version;
const log = (installer) => installer.jobs.codex?.error + "\n" + installer.jobs.codex?.log.join("\n");
const leftovers = () => readdirSync(tools).filter((d) => d.startsWith(".npm-"));

test("an update takes the old program's place only when it is ready, also while that program runs", async (t) => {
  mkdirSync(path.join(tools, ".npm-cache")); // earlier versions of the app kept every download here
  publish({ version: "1.0.0" });
  const installer = new ToolInstaller();
  assert.equal(await installer.install("codex"), true, log(installer));
  const exe = managedCodex();
  assert.equal(version(), "1.0.0");
  assert.deepEqual(leftovers(), []);

  const running = spawn(exe, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  t.after(() => running.kill());
  await new Promise((resolve, reject) => running.once("spawn", resolve).once("error", reject));

  publish({ version: "1.1.0" });
  let waiting = false, idle = false;
  const update = installer.install("codex", async () => {
    waiting = true;
    while (!idle) await sleep(20);
  });
  while (!waiting && installer.running("codex")) await sleep(20);
  assert.ok(waiting, log(installer));
  assert.equal(version(), "1.0.0", "The new version waits until it may replace the old one");
  assert.ok(existsSync(exe));
  idle = true;
  assert.equal(await update, true, log(installer));
  t.diagnostic(installer.jobs.codex.log.join("\n"));
  assert.equal(managedCodex(), exe);
  assert.equal(version(), "1.1.0");
  assert.equal(readFileSync(path.join(managedPrefix(), WIN ? "codex.cmd" : "bin/codex"), "utf8"), "launcher 1.1.0");
  assert.ok(!existsSync(path.join(pkg(), "only-in-1.0.0")), "Files of the old version are gone");
  assert.equal(running.exitCode, null, "The program that was running goes on");

  // Windows keeps the file of a running program. The next install clears it away.
  running.kill();
  await new Promise((resolve) => running.once("exit", resolve));
  assert.equal(await installer.install("codex"), true, log(installer));
  assert.deepEqual(leftovers(), []);
});

test("a failed or broken download leaves the installed program alone", async () => {
  publish({ version: "2.0.0" });
  const installer = new ToolInstaller();
  assert.equal(await installer.install("codex"), true, log(installer));
  for (const bad of [{ version: "3.0.0", fails: true }, { version: "3.0.0", broken: true }]) {
    publish(bad);
    assert.equal(await installer.install("codex", () => assert.fail("Nothing to replace it with")), false);
    assert.ok(installer.jobs.codex.error);
    assert.equal(version(), "2.0.0");
    assert.ok(existsSync(managedCodex()));
    assert.deepEqual(leftovers(), []);
  }
});

test("when one file cannot be replaced, both versions go back to where they were", () => {
  const [next, live, old] = ["next", "live", "old"].map((d) => path.join(base, "swap", d));
  const launcher = WIN ? "tool.cmd" : path.join("bin", "tool");
  const files = (prefix) => readdirSync(prefix, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
    .map((f) => path.join(f.parentPath, f.name)).sort().map((f) => [path.relative(prefix, f), readFileSync(f, "utf8")]);
  for (const [prefix, text] of [[next, "new"], [live, "old"]]) {
    for (const f of [path.join(managedModules(prefix), "tool", "package.json"), path.join(managedModules(prefix), "tool", text), path.join(prefix, launcher)]) {
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, text);
    }
  }
  mkdirSync(path.join(old, launcher, "in the way"), { recursive: true });
  const before = [files(next), files(live)];
  assert.throws(() => replacePackage("tool", next, live, old));
  assert.deepEqual([files(next), files(live)], before);
  rmSync(old, { recursive: true });
  replacePackage("tool", next, live, old);
  assert.deepEqual([files(next), files(live), files(old)], [[], ...before]);
});

test("a program is only called outdated when a newer version is published", async () => {
  const newer = (installed, latest = async () => "2.1.358") => newerVersion("@anthropic-ai/claude-code", installed, latest);
  assert.equal(await newer("2.1.353"), "2.1.358");
  assert.equal(await newer("2.1.99"), "2.1.358");
  for (const installed of ["2.1.358", "2.1.1000", "2.2.0"]) assert.equal(await newer(installed), undefined);
  // An unreadable version or a failed lookup must not suggest an update.
  assert.equal(await newer("2.1.353", async () => { throw new Error("offline"); }), undefined);
  assert.equal(await newer("2.1.353", async () => "undefined"), undefined);
  for (const installed of [undefined, null, "", "custom build"]) {
    assert.equal(await newer(installed, () => assert.fail("Nothing to compare")), undefined);
  }
});

test("an automatic update is tried once a day, also after a restart", () => {
  const stamp = path.join(base, "codex-update.txt");
  assert.equal(onceADay(stamp), true);
  assert.equal(onceADay(stamp), false);
  assert.equal(onceADay(path.join(base, "missing", "stamp.txt")), false, "Without a record it would run again and again");
});
