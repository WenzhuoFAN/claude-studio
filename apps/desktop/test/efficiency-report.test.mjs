import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { studio, settings, calls, project, opts, finish } from "./run-fixture.mjs";

test("analytics only returns aggregates from registered projects and separates lifetime budget from filtered usage", async () => {
  const app = studio({ ...settings, projectTokenBudgets: { p1: 5000 } });
  const { id } = await app.start("private task", project, "p1", opts);
  finish(calls[0]);
  app.saveMeta({ ...app.meta(id), tokens: { claude: 1200, codex: 800 }, missingUsage: { claude: 1 } });
  for (const projectId of ["p1", "p2", "removed"]) {
    const folder = app.performanceDir({ projectId });
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "dispatch-history.json"), JSON.stringify([
      { id: "private-id", who: projectId === "removed" ? "hidden-agent" : "codex", kind: "edit", at: Date.now(),
        category: "docs", verified: true, tokens: 500, seconds: 12, task: "private text" },
      { id: "unconfirmed", who: "codex", kind: "edit", category: "code", ok: true, tokens: 300, at: Date.now() },
    ]));
  }
  const projects = [{ id: "p1" }, { id: "p2" }];
  const report = await app.efficiency(projects, { category: "docs" });
  assert.deepEqual(report.projects.map(p => p.id), ["p1", "p2"]);
  assert.equal(report.agents.length, 1);
  assert.equal(report.agents[0].samples, 2);
  assert.equal(report.projects[0].budget, 5000);
  assert.equal(report.projects[0].lifetimeTokens, 2000);
  assert.equal(report.projects[0].tokens, 500);
  assert.equal(report.projects[0].unknownCalls, 1);
  assert.doesNotMatch(JSON.stringify(report), /private|hidden-agent/);
  const inaccessible = await app.efficiency(projects, { projectId: "removed" });
  assert.deepEqual(inaccessible.projects, []);
  assert.deepEqual(inaccessible.agents, []);
});

test("account switching cannot leak a project report across profiles", async () => {
  const app = studio();
  const loading = app.efficiency([{ id: "p1" }], {});
  app.ctx.dispatchDirectory = path.join(project, "another-profile");
  await assert.rejects(loading, /账号/);
});

test("profile round-trip preserves the repair ceiling and ranking preference, keeping project budgets device-local", async () => {
  const { normalizeProfile, emptyProfile, deviceSettings, writeAccountProfile } = await import("../src/main/accountProfile.ts");
  const local = path.join(project, "device-a");
  fs.mkdirSync(local, { recursive: true });
  const settings = { deliveryRanking: false, maxAutoRework: 0, projectTokenBudgets: { project1: 12000 } };
  fs.writeFileSync(path.join(local, "settings.json"), JSON.stringify(settings));
  const normalized = normalizeProfile({ ...emptyProfile(), settings });
  assert.equal(normalized.settings.deliveryRanking, false);
  assert.equal(normalized.settings.maxAutoRework, 0);
  assert.equal(normalized.settings.projectTokenBudgets, undefined);
  const device = deviceSettings(local);
  assert.deepEqual(device.projectTokenBudgets, settings.projectTokenBudgets);
  const installed = path.join(project, "restored");
  writeAccountProfile(installed, normalized, device);
  const restored = JSON.parse(fs.readFileSync(path.join(installed, "settings.json"), "utf8"));
  assert.equal(restored.maxAutoRework, 0);
  assert.deepEqual(restored.projectTokenBudgets, settings.projectTokenBudgets);
});
