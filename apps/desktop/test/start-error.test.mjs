import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { calls, opts, project, registrations, settings, studio } from "./run-fixture.mjs";

for (const lead of ["claude", "codex"]) test(lead + " names what is missing when it cannot be started", async () => {
  const app = studio({ ...settings, groupPresets: [{ id: "g", name: "组", lead, members: [] }] });
  const missing = Object.assign(new Error("spawn C:\\old\\codex.exe ENOENT"), { code: "ENOENT" });
  const fail = async (folder, remove) => {
    const m = await app.start("检查并修改项目", folder, "p", { ...opts, groupId: "g" });
    if (remove) fs.rmSync(folder, { recursive: true, force: true });
    const child = calls.at(-1);
    child.emit("error", missing);
    child.close(1);
    return app.events(m.id).filter((e) => e.k === "stderr").map((e) => e.text).join("\n");
  };
  const moved = await fail(project);
  assert.match(moved, /程序已不在原来的位置/);
  assert.ok(moved.includes(missing.message));
  assert.ok(registrations.some((r) => r.action === "locate-again"), "the next message must look for the program again");
  const gone = await fail(path.join(project, "gone-" + lead), true);
  assert.match(gone, /项目文件夹不存在/);
  assert.doesNotMatch(gone, /程序已不在/);
});
