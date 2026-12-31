// User presets, historical rosters and migration, with the real settings file format in a temporary folder.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { allGroups, managedGroup, newGroupId, resolveGroup } from "../src/shared/groups.ts";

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
const { getPresets, orderPresets, savePreset, setDefaultPreset, migrateCustomGroup } = await import(new URL("grouppresets.ts", main));
const { loadSettings, saveSettings } = await import(new URL("settings.ts", main));
const { emptyProfile, normalizeProfile, deviceSettings } = await import(new URL("accountProfile.ts", main));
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

test("only user groups are ordered and only an explicit saved choice is used", () => {
  assert.deepEqual(order(), ["gemini-first", "quick"]);
  orderPresets(["quick", "default", "gemini-first"]);
  assert.deepEqual(order(), ["quick", "gemini-first"]);
  const extra = save({ ...preset("", "deepseek"), name: "新的" });
  assert.deepEqual(order(), ["quick", "gemini-first", extra.id]);
  assert.equal(newGroupId(getPresets()), "");
  setDefaultPreset("quick");
  assert.equal(newGroupId(getPresets()), "quick");
  setDefaultPreset("");
  assert.equal(newGroupId(getPresets()), "");
  setDefaultPreset("gemini-first");
  save(null, "gemini-first");
  assert.equal(loadSettings().defaultGroupId, undefined);
  assert.equal(resolveGroup(getPresets(), "gemini-first", agents), undefined);
  assert.throws(() => setDefaultPreset("default"), /工作组/);
  assert.throws(() => save(preset("default", "codex")), /工作组/);
  assert.deepEqual(order(), ["quick", extra.id]);
});

test("an untouched, moved or reset built-in group is not a saved team", () => {
  for (const defaultGroup of [undefined, {}, { index: 1 }]) {
    saveSettings({ defaultGroup, defaultGroupId: "default" });
    migrateCustomGroup(agents);
    assert.deepEqual(order(), ["gemini-first", "quick"]);
    assert.equal(newGroupId(getPresets()), "");
    assert.equal(getPresets().defaultGroupId, undefined);
    assert.deepEqual(summary(builtin()).slice(1), ["claude", "gemini", "codex deepseek gemini"]);
  }
});

const travel = (settings) => normalizeProfile({ ...emptyProfile(), settings }).settings;
test("an order-only legacy profile retains the custom roster across sync without duplicating it", () => {
  saveSettings({ groupPresets: [], defaultMemberOrder: [] });
  migrateCustomGroup(agents);
  assert.deepEqual(order(), []);
  saveSettings({ defaultMemberOrder: ["gemini", "codex"] });
  assert.equal(loadSettings().defaultGroup, undefined);
  migrateCustomGroup(agents);
  const id = newGroupId(getPresets());
  assert.ok(id && id !== "default");
  assert.deepEqual(summary(resolveGroup(getPresets(), id, agents)).slice(1), ["claude", "gemini", "gemini codex deepseek"]);
  saveSettings(travel(loadSettings()));
  migrateCustomGroup(agents);
  assert.deepEqual(order(), [id]);
  assert.equal(newGroupId(getPresets()), id);
});

test("an edited built-in group becomes a regular preset once, including after sync and deletion", () => {
  saveSettings({
    defaultGroup: { name: "我的团队", index: 1, lead: "gemini", deputy: "codex", without: ["deepseek"] },
    defaultMemberOrder: ["codex", "claude"],
  });
  const before = summary(builtin());
  migrateCustomGroup(agents);
  const id = newGroupId(getPresets());
  assert.ok(id && id !== "default");
  assert.deepEqual(order(), ["gemini-first", id, "quick"]);
  assert.deepEqual(summary(resolveGroup(getPresets(), id, agents)), ["我的团队", "gemini", "codex", "codex claude"]);
  assert.deepEqual(summary(builtin()), before);
  saveSettings(travel(loadSettings()));
  migrateCustomGroup(agents);
  assert.deepEqual(order(), ["gemini-first", id, "quick"]);
  save(null, id);
  saveSettings(travel(loadSettings()));
  migrateCustomGroup(agents);
  assert.equal(newGroupId(getPresets()), "");
  assert.deepEqual(order(), ["gemini-first", "quick"]);
  assert.deepEqual(summary(builtin()), before);
});

test("migration retains an explicit preset, a disabled lead, absent members and an explicit no-deputy choice", () => {
  saveSettings({ defaultGroupId: "quick", defaultGroup: { lead: "gemini", deputy: "", without: ["deepseek"] },
    defaultMemberOrder: ["claude", "offline", "codex"] });
  migrateCustomGroup(agents.slice(0, 2));
  const ps = getPresets();
  assert.equal(newGroupId(ps), "quick");
  const group = ps.groupPresets[0];
  assert.equal(group.lead, "gemini");
  assert.equal(group.deputy, undefined);
  assert.deepEqual(group.members.map(m => m.id), ["claude", "offline", "codex"]);
  assert.deepEqual(travel(ps).groupPresets, JSON.parse(JSON.stringify(ps.groupPresets)));
});

test("legacy member order, explicit no deputy and a colliding preset id survive migration", () => {
  saveSettings({ defaultGroup: { deputy: "" }, defaultMemberOrder: ["gemini", "deepseek", "codex"],
    groupPresets: [preset("previous-default", "codex")] });
  migrateCustomGroup(agents);
  const id = newGroupId(getPresets());
  assert.notEqual(id, "previous-default");
  assert.deepEqual(order(), [id, "previous-default"]);
  assert.deepEqual(summary(resolveGroup(getPresets(), id, agents)).slice(1), ["claude", undefined, "gemini deepseek codex"]);
});

test("portable settings keep the rework limit but device-specific budgets and logins stay local", () => {
  saveSettings({ autoUpdateTools: false, deepseekHarness: false, ownLogins: { claude: true }, maxAutoRework: 0, deliveryRanking: false,
    projectTokenBudgets: { here: 200, invalid: -1, rounded: 1.5 } });
  const synced = travel(loadSettings());
  assert.equal(synced.maxAutoRework, 0);
  assert.equal(synced.deliveryRanking, false);
  assert.equal(synced.projectTokenBudgets, undefined);
  assert.equal(synced.ownLogins, undefined);
  assert.equal(synced.autoUpdateTools, undefined);
  assert.equal(synced.deepseekHarness, undefined);
  assert.deepEqual(deviceSettings(root), { autoUpdateTools: false, deepseekHarness: false, ownLogins: { claude: true }, projectTokenBudgets: { here: 200 } });
  assert.deepEqual(travel({ defaultGroup: { index: -1, name: 7, lead: "../x", deputy: {}, without: ["ok", null, "A B"] } }).defaultGroup, { without: ["ok"] });
  assert.equal(travel({}).defaultGroup, undefined);
});

test("upgrading a full synced list keeps the last user preset and preserves the explicit deputy", () => {
  const groupPresets = Array.from({ length: 100 }, (_, i) => preset("team-" + i, "codex"));
  saveSettings({ groupPresets, defaultGroup: { name: "自建", deputy: "offline" }, defaultGroupId: "team-99" });
  migrateCustomGroup(agents);
  const synced = travel(loadSettings());
  assert.equal(newGroupId(synced), "team-99");
  assert.deepEqual(synced.groupPresets.slice(1), groupPresets);
  assert.equal(synced.groupPresets[0].deputy, "offline");
});

test("a coordinating conversation has the members of a user's preset, never everybody", () => {
  const agents = ["codex", "deepseek", "gemini"].map(id => ({ id, name: id, type: "builtin", builtin: id, enabled: true }));
  const g = (id, lead, ...members) => ({ id, name: id, lead, members: members.map(m => ({ id: m, role: "" })) });
  const ps = { defaultGroupId: "b", groupPresets: [g("a", "claude", "codex", "gemini"), g("b", "claude", "codex"), g("c", "codex", "deepseek")] };
  const team = (...args) => { const r = managedGroup(...args); return [r.id, r.lead, ...r.members.map(m => m.id)].join(); };
  assert.equal(team(ps, agents, "claude", "a"), "a,claude,codex,gemini");
  assert.equal(team(ps, agents, "claude"), "b,claude,codex", "conversations from before follow the preset for new ones");
  assert.equal(team(ps, agents, "codex", "deleted"), "c,codex,deepseek");
  assert.equal(team(ps, agents, "gemini", "c"), "c,gemini,codex,deepseek", "the lead stays pinned");
  assert.equal(team(ps, agents, "deepseek"), "b,deepseek,claude,codex");
  assert.equal(team(null, agents, "claude"), "default,claude,codex,deepseek,gemini");
});
