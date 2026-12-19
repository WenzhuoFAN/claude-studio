// Use the real settings file format, but never the user's data directory or Electron profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { modelArgs, codexEnvironment } from "../src/shared/models.ts";

test("old defaults migrate to adaptive splitting, an explicit opt-out persists across model changes", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "studio-settings-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const url = new URL("../src/main/settings.ts", import.meta.url);
  const hook = registerHooks({
    resolve(id, c, next) {
      if (id === "./profileStorage" && c.parentURL === url.href) return { url: new URL("../src/main/profileStorage.ts", import.meta.url).href, shortCircuit: true };
      if ((c.parentURL === url.href || c.parentURL === new URL("../src/main/profileStorage.ts", import.meta.url).href) && id === "./paths")
        return { url: "data:text/javascript," + encodeURIComponent("export const DATA=" + JSON.stringify(folder)), shortCircuit: true };
      if (c.parentURL === url.href && id === "../shared/models") return { url: new URL("../src/shared/models.ts", import.meta.url).href, shortCircuit: true };
      if (c.parentURL === url.href && id === "../shared/claudeProfile") return { url: new URL("../src/shared/claudeProfile.ts", import.meta.url).href, shortCircuit: true };
      return next(id, c);
    },
  });
  t.after(() => hook.deregister());
  const { saveSettings, loadSettings } = await import(url.href);
  assert.equal(loadSettings().smartSplit, true);
  const file = path.join(folder, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ splitSmall: false, claudeModel: "haiku", codexEffort: "low" }));
  assert.equal(loadSettings().smartSplit, true);
  saveSettings({ smartSplit: false });
  saveSettings({ codexModel: "codex-next", claudeEffort: "high" });
  const stored = loadSettings();
  assert.equal(stored.smartSplit, false);
  assert.ok(!("splitSmall" in JSON.parse(fs.readFileSync(file))));
  assert.deepEqual(modelArgs("claude", {}, stored), ["--model", "haiku", "--effort", "high"]);
  assert.deepEqual(codexEnvironment({}, stored), { MAO_CODEX_MODEL: "codex-next", MAO_CODEX_EFFORT: "low" });
  assert.throws(() => saveSettings({ codexModel: "bad model with spaces" }), /模型名称/);
  assert.equal(loadSettings().codexModel, "codex-next");
  await t.test("a normal save replaces the file without truncating the last good copy", () => {
    const previous = path.join(folder, "previous.json");
    fs.linkSync(file, previous);
    saveSettings({ codexModel: "other" });
    assert.equal(JSON.parse(fs.readFileSync(previous)).codexModel, "codex-next");
    assert.equal(loadSettings().codexModel, "other");
  });
  await t.test("damaged settings are backed up before any later save uses defaults", () => {
    const broken = '{"groupPresets":[{"name":"work"';
    fs.writeFileSync(file, broken);
    assert.equal(loadSettings().smartSplit, true);
    saveSettings({ smartSplit: false });
    assert.ok(fs.readdirSync(folder).some((name) => fs.readFileSync(path.join(folder, name), "utf8") === broken));
    assert.equal(loadSettings().smartSplit, false);
  });
});
