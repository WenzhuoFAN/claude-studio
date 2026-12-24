import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A file that stays in use, as Windows does for a program that runs. Set before Node.js loads its own removal code.
let busy = Infinity, tries = 0;
const unlink = fs.unlink;
fs.unlink = (file, done) => {
  if (path.basename(String(file)) !== "running.exe" || tries++ >= busy) return unlink(file, done);
  setImmediate(done, Object.assign(new Error("in use"), { code: "EBUSY" }));
};
const { removeFolder } = await import("../dist/removeFolder.js");

function deep(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-remove-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, ..."old/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/here/bin".split("/"));
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "running.exe"), "");
  tries = 0;
  return dir;
}

test("a folder with a file in use deep inside is given up after a moment", { timeout: 10_000 }, async (t) => {
  busy = Infinity;
  const dir = deep(t);
  await assert.rejects(removeFolder(dir, 3), { code: "EBUSY" });
  assert.equal(tries, 3);
});

test("a file that is only in use for a moment does not keep the folder", { timeout: 10_000 }, async (t) => {
  busy = 2;
  const dir = deep(t);
  await removeFolder(dir);
  assert.equal(tries, 3);
  assert.equal(fs.existsSync(dir), false);
});
