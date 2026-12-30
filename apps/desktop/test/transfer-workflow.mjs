// Build Bridge and desktop first. Two actual Electron launches, with no shared
// HOME or app data. Only the native file pickers and external CLI are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import electron from "electron";

function cli() {
  const output = event => console.log(JSON.stringify(event));
  if (process.argv[2] === "auth") return output({ loggedIn: true });
  if (process.argv[2] !== "-p" || process.argv.includes("--no-session-persistence")) return;
  require("node:readline").createInterface({ input: process.stdin }).once("line", line => {
    const fs = require("node:fs");
    fs.writeFileSync(process.env.HOME + "/request.json", JSON.stringify({ request: JSON.parse(line), args: process.argv }));
    const first = process.env.COMPUTER === "source";
    const text = first ? "目录已排好，下一步补插图。" : "继续绘制插图。";
    output({ type: "system", subtype: "init", session_id: first ? "session-on-original-computer" : "new-session" });
    if (first) {
      output({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", id: "before", input: { command: "npm run publish" } }] } });
      output({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "before", is_error: true, content: "requires approval" }] } });
    }
    output({ type: "assistant", message: { content: [{ type: "text", text }] } });
    output({ type: "result", subtype: "success", result: text, usage: { input_tokens: 123, output_tokens: 7 } });
    process.stdin.destroy();
  });
}

test("a project can move offline, reopen its image, drop approvals and continue with a different local group", {
  skip: process.platform !== "darwin", timeout: 100_000,
}, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-transfer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = machine => path.join(root, machine, "图册");
  const launch = machine => {
    const home = path.join(root, machine);
    const profile = path.join(home, "profile");
    fs.mkdirSync(path.join(profile, "data"), { recursive: true });
    fs.mkdirSync(path.join(home, "bin"));
    fs.symlinkSync(process.execPath, path.join(home, "bin/node"));
    const command = path.join(home, "bin/claude");
    fs.writeFileSync(command, "#!/usr/bin/env node\n(" + cli.toString() + ")();", { mode: 0o755 });
    fs.writeFileSync(path.join(profile, "data/settings.json"), JSON.stringify({
      groupPresets: machine === "source" ? [{ id: machine, name: "插画组", lead: "claude", members: [] }] : [],
      defaultGroupId: machine, keepAwake: false, geminiBackground: false,
    }));
    const wrapper = fileURLToPath(new URL("transfer-workflow.cjs", import.meta.url));
    const output = execFileSync(electron, [wrapper, "--disable-background-networking", "--no-first-run"], {
      timeout: 45000, killSignal: "SIGKILL", encoding: "utf8",
      env: {
        HOME: home, SHELL: "/bin/sh", USER: process.env.USER, LOGNAME: process.env.USER,
        LANG: "en_US.UTF-8", TMPDIR: home + "/", PATH: home + "/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        CLAUDE_PATH: command, MAO_USER_DATA: profile, MAO_SHELL_ENV_DONE: "1", MAO_DEMO_MODE: "1", MAO_NO_AUTO_LOGIN: "1",
        COMPUTER: machine, STUDIO_TRANSFER_PREVIEW: process.env.STUDIO_TRANSFER_PREVIEW,
      },
    });
    assert.match(output, /transfer verified/);
    const logs = path.join(profile, "runs");
    const ids = fs.readdirSync(logs);
    assert.equal(ids.length, 1);
    return JSON.parse(fs.readFileSync(path.join(logs, ids[0], "meta.json"), "utf8"));
  };

  const src = folder("source"), dest = folder("target");
  for (const dir of [src, dest]) fs.mkdirSync(dir, { recursive: true });
  const git = (cwd, ...args) => execFileSync("git", args, {
    cwd, encoding: "utf8", env: { HOME: root, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  git(src, "init", "-q", "-b", "art");
  fs.writeFileSync(path.join(src, ".gitignore"), ".env\nnotes.txt\n");
  fs.writeFileSync(path.join(src, "index.md"), "目录");
  git(src, "add", ".");
  git(src, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "Start");
  fs.writeFileSync(path.join(src, "index.md"), "新目录");
  fs.writeFileSync(path.join(src, ".env"), "SECRET=private-token-for-test");
  fs.writeFileSync(path.join(src, "notes.txt"), "插图索引");
  const original = launch("source");
  assert.equal(original.sessionId, "session-on-original-computer");
  fs.renameSync(path.join(root, "source"), path.join(root, "offline"));
  const moved = launch("target");
  assert.notEqual(moved.id, original.id);
  assert.notEqual(moved.projectId, original.projectId);
  const local = JSON.parse(fs.readFileSync(path.join(root, "target/profile/data/settings.json"), "utf8")).groupPresets[0];
  assert.equal(local.name, "新插画组");
  assert.equal(moved.options.groupId, local.id);
  assert.equal(moved.workdir, dest);
  assert.equal(moved.tokens.claude, 260);
  assert.equal(fs.readFileSync(path.join(dest, "index.md"), "utf8"), "新目录");
  assert.equal(fs.readFileSync(path.join(dest, "notes.txt"), "utf8"), "插图索引");
  assert.equal(fs.existsSync(path.join(dest, ".env")), false);
  assert.equal(git(dest, "branch", "--show-current"), "art");
  assert.equal(git(dest, "status", "--porcelain"), "M index.md");
  const prompt = fs.readFileSync(path.join(root, "target/request.json"), "utf8");
  for (const part of ["继续", "目录已排好", "index.md", "git status", src, dest]) assert.ok(prompt.includes(part), part);
  assert.doesNotMatch(prompt, /session-on-original-computer|--resume/);
});
