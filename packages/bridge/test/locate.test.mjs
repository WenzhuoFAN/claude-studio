import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const windows = process.platform === "win32";

test("a program that moves while the app is running is found again", { skip: windows && "discovery asks the real Store" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-locate-"));
  const saved = { PATH: process.env.PATH, CODEX_PATH: process.env.CODEX_PATH, DSH_PATH: process.env.DSH_PATH, MAO_TOOLS_DIR: process.env.MAO_TOOLS_DIR };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const k of ["CODEX_PATH", "DSH_PATH", "MAO_TOOLS_DIR"]) delete process.env[k];
  const { locateCodex, locateDsh, resetLocateCache } = await import("../dist/locate.js");
  const put = (dir, name) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    const file = path.join(root, dir, name);
    fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
    return file;
  };
  process.env.PATH = [path.join(root, "v1"), path.join(root, "v2"), saved.PATH].join(path.delimiter);
  for (const [name, locate] of [["codex", locateCodex], ["dsh", locateDsh]]) {
    const before = put("v1", name);
    assert.equal(locate(), before);
    const after = put("v2", name);
    assert.equal(locate(), before, "keep using a program that is still there");
    fs.rmSync(before);
    assert.equal(locate(), after);
  }

  // Settings can hold the versioned Store path that 自动检测 once found.
  const store = put("WindowsApps/OpenAI.Codex_1.0_x64__abc/app/resources", "codex.exe");
  process.env.CODEX_PATH = store;
  resetLocateCache();
  assert.equal(locateCodex(), store);
  fs.rmSync(store);
  assert.equal(locateCodex(), path.join(root, "v2", "codex"));
  process.env.CODEX_PATH = path.join(root, "mine", "codex");
  resetLocateCache();
  assert.throws(() => locateCodex(), /missing file/, "a path the user chose is never replaced silently");
  resetLocateCache();
});
