import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readAgents } from "../dist/registry.js";

test("bridge upgrades obsolete API defaults at read time while keeping custom roles and the synced profile intact", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-api-role-"));
  const file = path.join(dir, "agents.json");
  const previous = process.env.MAO_AGENTS_PATH;
  process.env.MAO_AGENTS_PATH = file;
  t.after(() => {
    if (previous === undefined) delete process.env.MAO_AGENTS_PATH;
    else process.env.MAO_AGENTS_PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const agent = { type: "openai", openai: { model: "kimi-test", baseUrl: "https://api.moonshot.cn/v1" } };
  const role = "通过 API 接入的Kimi（月之暗面）模型，适合写代码片段、文档、方案和第二意见评审，看不到项目文件，由组长落地。";
  const data = JSON.stringify([
    { ...agent, id: "old", role },
    { ...agent, id: "edited", role: "保留自定义职责。" + role },
    { ...agent, id: "missing", enabled: true, openai: { ...agent.openai, requiresKey: true, hasKey: false } },
    { ...agent, id: "custom", enabled: true, openai: { ...agent.openai, hasKey: false } },
    { ...agent, id: "ready", enabled: true, openai: { ...agent.openai, requiresKey: true, hasKey: true } },
  ]);
  fs.writeFileSync(file, data);
  const agents = readAgents();
  assert.equal(agents.find(a => a.id === "missing").enabled, false);
  assert.equal(agents.find(a => a.id === "custom").enabled, true);
  assert.equal(agents.find(a => a.id === "ready").enabled, true);
  assert.doesNotMatch(agents.find(a => a.id === "old").role, /看不到项目文件/);
  assert.equal(agents.find(a => a.id === "edited").role, "保留自定义职责。" + role);
  assert.equal(fs.readFileSync(file, "utf8"), data);
});
