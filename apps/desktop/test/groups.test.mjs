// The order of the work groups and the built-in one, with the real settings file format in a temporary folder.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { allGroups, defaultGroup, resolveGroup } from "../src/shared/groups.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-groups-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const main = new URL("../src/main/", import.meta.url);
const hook = registerHooks({
  resolve(id, c, next) {
    if (c.parentURL?.startsWith(main.href)) {
      if (id === "./paths") return { url: "data:text/javascript," + encodeURIComponent("export const DATA=" + JSON.stringify(root)), shortCircuit: true };
      if (id === "./secretstore") return { url: "data:text/javascript,export const encryptSecret=s=>s,decryptSecret=s=>s", shortCircuit: true };
      if (id.startsWith(".")) return { url: new URL(id + ".ts", c.parentURL).href, shortCircuit: true };
    }
    return next(id, c);
  },
});
const { getPresets, orderPresets, savePreset } = await import(new URL("grouppresets.ts", main));
const { loadSettings, saveSettings } = await import(new URL("settings.ts", main));
const { emptyProfile, normalizeProfile } = await import(new URL("accountProfile.ts", main));
hook.deregister();

const agent = (id, name, enabled = true) => ({ id, name, enabled, type: "builtin", builtin: id });
const agents = [agent("codex", "ChatGPT"), agent("deepseek", "DeepSeek"), agent("gemini", "Gemini")];
const projects = { forgetGroup() {} };
const preset = (id, lead) => ({ id, name: id, lead, members: [{ id: "claude", role: "组员" }] });
const save = (g, del, team = agents) => savePreset(g, del, projects, team);
const order = () => allGroups(getPresets(), agents).map((g) => g.id);
const builtin = (team = agents) => resolveGroup(getPresets(), undefined, team);
const summary = (g) => [g.name, g.lead, g.deputy, g.members.map((m) => m.id).join(" ")];

beforeEach(() => {
  fs.rmSync(path.join(root, "settings.json"), { force: true });
  saveSettings({ groupPresets: [preset("gemini-first", "gemini"), preset("quick", "codex")] });
});

test("any work group can come first, the built-in one included", () => {
  assert.deepEqual(order(), ["default", "gemini-first", "quick"]);
  orderPresets(["gemini-first", "default", "quick"]);
  assert.deepEqual(order(), ["gemini-first", "default", "quick"]);
  orderPresets(["quick", "gemini-first", "default"]);
  assert.deepEqual(order(), ["quick", "gemini-first", "default"]);
  save({ ...preset("", "deepseek"), name: "新的" });
  assert.deepEqual(order().slice(0, 3), ["quick", "gemini-first", "default"], "A new preset goes to the end");
  save(null, "quick");
  assert.deepEqual(order().slice(0, 2), ["gemini-first", "default"], "The built-in group moved when a preset above it was deleted");
  save(null, order()[2]);
  assert.deepEqual(order(), ["gemini-first", "default"]);
  orderPresets(["default", "gemini-first"]);
  assert.deepEqual(order(), ["default", "gemini-first"]);
  save(null, "gemini-first");
  assert.deepEqual(order(), ["default"]);
});

test("the built-in work group can be changed, and agents switched on later still join it", () => {
  assert.deepEqual(summary(builtin()), ["默认", "claude", "gemini", "codex deepseek gemini"]);
  orderPresets(["gemini-first", "default", "quick"]);
  save({ id: "default", name: "我的团队", lead: "gemini", deputy: "codex", members: [{ id: "codex" }, { id: "claude" }] });
  assert.deepEqual(summary(builtin()), ["我的团队", "gemini", "codex", "codex claude"]);
  assert.deepEqual(order(), ["gemini-first", "default", "quick"], "Changing the group moved it");
  assert.deepEqual(summary(builtin([...agents, agent("kimi", "Kimi")])), ["我的团队", "gemini", "codex", "codex claude kimi"]);
  assert.deepEqual(summary(builtin([agents[0], agents[1], agent("gemini", "Gemini", false)])), ["我的团队", "claude", "codex", "codex"],
    "Claude should lead while the chosen lead is switched off");
  assert.deepEqual(summary(builtin()), ["我的团队", "gemini", "codex", "codex claude"]);

  // DeepSeek was left out above. Saving while it is switched off must not bring it back later.
  save({ ...builtin(), deputy: undefined }, undefined, [agents[0], agent("deepseek", "DeepSeek", false), agents[2]]);
  assert.deepEqual(summary(builtin()), ["我的团队", "gemini", undefined, "codex claude"]);

  save(null, "default");
  assert.equal(JSON.stringify(builtin()), JSON.stringify(defaultGroup(agents)));
  assert.deepEqual(order(), ["gemini-first", "default", "quick"], "Restoring the group moved it");
});

test("without a deputy of its own the built-in work group keeps Gemini, unless the user chose none", () => {
  save({ ...builtin(), members: [{ id: "gemini" }, { id: "codex" }, { id: "deepseek" }] });
  assert.deepEqual(summary(builtin()), ["默认", "claude", "gemini", "gemini codex deepseek"]);
  assert.deepEqual(summary(builtin(agents.slice(0, 2))), ["默认", "claude", undefined, "codex deepseek"]);
  save({ ...builtin(), deputy: undefined });
  assert.deepEqual(summary(builtin()), ["默认", "claude", undefined, "gemini codex deepseek"]);
});

test("the order and the changes travel with the account, damaged values do not", () => {
  orderPresets(["gemini-first", "default", "quick"]);
  save({ id: "default", name: "我的团队", lead: "codex", members: [{ id: "claude" }] });
  const travel = (settings) => normalizeProfile({ ...emptyProfile(), settings }).settings;
  const synced = travel(JSON.parse(JSON.stringify(loadSettings())));
  assert.deepEqual(allGroups(synced, agents), allGroups(getPresets(), agents));
  assert.deepEqual(travel({ defaultGroup: { index: -1, name: 7, lead: "../x", deputy: {}, without: ["ok", null, "A B"] } }).defaultGroup, { without: ["ok"] });
  assert.equal(travel({}).defaultGroup, undefined);
});
