import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { WINDOWS_COMMAND_GUARD, restrictedProfileArgs } from "../dist/windowsCommand.js";

test("the Windows command guard refuses an unconfined process before executing project code", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "studio-guard-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(base, "project 日本語"), tmp = path.join(base, "tmp");
  fs.mkdirSync(root);
  fs.mkdirSync(tmp);
  const outside = path.join(base, "private.txt"), output = path.join(root, "ran.txt");
  fs.writeFileSync(outside, "synthetic private data");
  const server = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  t.after(() => server.close());
  const child = spawn(process.execPath, ["-e", WINDOWS_COMMAND_GUARD, "--", root, tmp, outside, path.join(base, "outside-write"), String(server.address().port), "READY",
    process.execPath, "-e", "require('fs').writeFileSync(process.argv[1], 'ran')", output], { cwd: root, windowsHide: true });
  const [code] = await once(child, "close");
  assert.equal(code, 78);
  assert.ok(!fs.existsSync(output));
  assert.ok(!fs.existsSync(path.join(base, "outside-write")));
});

test("the named sandbox profile allows only the runtime and explicit writable directories", () => {
  const argv = restrictedProfileArgs("studio_fixture", "D:\\test project\\検証", "C:\\Temp\\studio", ["C:\\Program Files\\Node"]);
  assert.deepEqual(argv, [
    "-c", 'permissions.studio_fixture.filesystem={":minimal"="read","C:\\\\Program Files\\\\Node"="read","D:\\\\test project\\\\検証"="write","C:\\\\Temp\\\\studio"="write"}',
    "-c", "permissions.studio_fixture.network.enabled=false",
  ]);
});

test("the guard executes a project command after real filesystem and network isolation checks", { skip: process.platform !== "darwin" || !fs.existsSync("/usr/bin/sandbox-exec") }, async t => {
  const { runSandboxed } = await import("../dist/apiCommand.js");
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-guard-confined-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(base, "project"), outside = path.join(base, "outside.txt"), outsideWrite = path.join(base, "outside-write");
  fs.mkdirSync(root);
  fs.writeFileSync(outside, "synthetic private data");
  const server = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  t.after(() => server.close());
  const caller = `const result = require("child_process").spawnSync(process.execPath, [
    "-e", ${JSON.stringify(WINDOWS_COMMAND_GUARD)}, "--", process.cwd(), process.env.TMPDIR,
    ${JSON.stringify(outside)}, ${JSON.stringify(outsideWrite)}, "${server.address().port}", "READY",
    process.execPath, "-e", 'require("fs").writeFileSync("ran.txt", "guarded")'
  ], { stdio: "inherit" }); process.exitCode = result.status ?? 1;`;
  fs.writeFileSync(path.join(root, "fixture.cjs"), caller);
  const result = await runSandboxed(root, root, "node", ["fixture.cjs"], [], 10_000);
  assert.ok(!result.failed, result.data);
  assert.equal(fs.readFileSync(path.join(root, "ran.txt"), "utf8"), "guarded");
  assert.ok(!fs.existsSync(outsideWrite));
});

test("an unsupported Windows launcher never falls back to running the project command", { skip: process.platform !== "win32" }, async t => {
  const { resetLocateCache } = await import("../dist/locate.js");
  const { runSandboxed } = await import("../dist/apiCommand.js");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-win-failclosed-")));
  const original = process.env.CODEX_PATH;
  process.env.CODEX_PATH = process.execPath;
  resetLocateCache();
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_PATH;
    else process.env.CODEX_PATH = original;
    resetLocateCache();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  fs.writeFileSync(path.join(root, "fixture.cjs"), 'require("fs").writeFileSync("ran.txt","ran")');
  const records = [];
  const result = await runSandboxed(root, root, "node", ["fixture.cjs"], records, 10_000);
  assert.ok(result.failed);
  assert.equal(records[0].verdict, "block");
  assert.match(result.status, /隔离检查未通过/);
  assert.ok(!fs.existsSync(path.join(root, "ran.txt")));
});
