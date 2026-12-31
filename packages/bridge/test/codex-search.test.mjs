// A Windows computer without Codex, played by a slow program named powershell.exe.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("looking for Codex on Windows never holds up the bridge, and a missing one is not searched for with every command", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "studio-codex-")), log = path.join(dir, "asked");
  const { PATH, CODEX_PATH, MAO_TOOLS_DIR } = process.env;
  t.after(() => { Object.assign(process.env, { PATH }); if (CODEX_PATH) process.env.CODEX_PATH = CODEX_PATH; if (MAO_TOOLS_DIR) process.env.MAO_TOOLS_DIR = MAO_TOOLS_DIR; rmSync(dir, { recursive: true, force: true }); });
  const answer = path.join(dir, "answer");
  writeFileSync(answer, "");
  writeFileSync(path.join(dir, "powershell.exe"), `#!/bin/sh\necho x >> "${log}"\nsleep 0.4\ncat "${answer}"\n`);
  writeFileSync(path.join(dir, "where.exe"), "#!/bin/sh\nexit 1\n");
  for (const name of ["powershell.exe", "where.exe"]) chmodSync(path.join(dir, name), 0o755);
  process.env.PATH = dir + path.delimiter + PATH;
  delete process.env.CODEX_PATH;
  delete process.env.MAO_TOOLS_DIR;
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  const { findCodex, resetLocateCache } = await import("../dist/locate.js?windows").finally(() => Object.defineProperty(process, "platform", real));
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  await assert.rejects(findCodex(), /not found/);
  clearInterval(timer);
  assert.ok(ticks >= 5, "only " + ticks + " ticks during the search");
  await assert.rejects(findCodex(), /not found/);
  assert.equal(readFileSync(log, "utf8"), "x\n");
  // Installed meanwhile: found again at the latest after a few minutes, at once after 「重新检测」.
  const exe = path.join(dir, "app", "resources", "codex.exe");
  mkdirSync(path.dirname(exe), { recursive: true });
  writeFileSync(exe, "");
  writeFileSync(answer, dir + "\n");
  resetLocateCache();
  assert.equal(await findCodex(), exe);
  assert.equal(await findCodex(), exe);
  assert.equal(readFileSync(log, "utf8"), "x\nx\n");
});
