import { test } from "node:test";
import assert from "node:assert/strict";
import { studio, agents, opts, project, calls, settings, finish } from "./run-fixture.mjs";
import { allGroups, newGroupId, resolveGroup } from "../src/shared/groups.ts";

const mine = { id: "mine", name: "我的工作组", lead: "claude", members: [] };

test("brand new and legacy profiles never inject an app-owned team or preselect the first saved one", () => {
  for (const p of [null, {}, { defaultGroupId: "default", defaultMemberOrder: ["codex"] }]) {
    assert.deepEqual(allGroups(p, agents), []);
    assert.equal(newGroupId(p), "");
  }
  const config = { groupPresets: [mine, ...settings.groupPresets] };
  assert.deepEqual(allGroups(config, agents).map(g => g.id), ["mine", "second"]);
  assert.equal(newGroupId(config), "");
  assert.equal(newGroupId({ ...config, defaultGroupId: "mine" }), "mine");
  assert.equal(newGroupId({ ...config, defaultGroupId: "deleted" }), "");
  assert.equal(resolveGroup(config, "mine", agents).members.length, 0);
  assert.equal(resolveGroup(config, "deleted", agents), undefined);
  assert.equal(resolveGroup(config, "", agents), undefined);
});

test("legacy history is readable but never enters the picker or automatic failover", () => {
  const legacy = resolveGroup(settings, "default", agents);
  assert.equal(legacy.lead, "claude");
  assert.deepEqual(legacy.members.map(m => m.id), ["codex"]);
  const imported = { groupPresets: [{ ...mine, id: "default" }, mine], defaultGroupId: "default" };
  assert.equal(newGroupId(imported), "");
  assert.deepEqual(allGroups(imported, agents).map(g => g.id), ["mine"]);
});

test("deleting an active preset requires a new choice before sending and preserves the thread", async () => {
  const config = { ...settings, groupPresets: [mine] };
  const app = studio(config);
  const { id } = await app.start("写一份说明", project, "user-groups", { ...opts, groupId: mine.id });
  finish(calls[0]);
  config.groupPresets = [];
  await assert.rejects(app.send(id, "追加例子"), /工作组/);
  assert.equal(calls.length, 1);
  assert.equal(app.meta(id).status, "done");
  config.groupPresets.push({ ...mine, id: "replacement" });
  app.setOptions(id, { ...opts, groupId: "replacement" });
  await app.send(id, "追加例子");
  assert.equal(calls.length, 2);
  finish(calls[1]);
});
