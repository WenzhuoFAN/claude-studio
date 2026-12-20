import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { windowsAppId, shortcutIconUpdate, iconFile } from "../src/main/windowsIcon.ts";

const exe = "C:\\Starweave Studio\\ClaudeStudio.exe";
const icon = "C:\\Starweave Studio\\resources\\" + iconFile;
const official = { target: exe, appUserModelId: windowsAppId, icon: exe, iconIndex: 0 };

test("installed shortcut and relaunch icon use a real resource outside app.asar", () => {
  const { build } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  assert.equal(windowsAppId, build.appId);
  assert.ok(build.win.extraResources.some(r => r.from === build.win.icon && r.to === iconFile));
});

test("only a matching Studio shortcut with a default or stale Electron icon is repaired", () => {
  for (const source of [exe, exe.toLowerCase(), "", "C:\\Program Files\\Electron\\electron.exe"]) {
    const link = { ...official, target: exe.toUpperCase(), icon: source, args: "--custom", description: "保留" };
    assert.deepEqual(shortcutIconUpdate(link, exe, icon), { target: link.target, icon, iconIndex: 0 });
  }
  for (const changed of [
    { target: "C:\\Old\\ClaudeStudio.exe" }, { appUserModelId: undefined }, { appUserModelId: "io.other" },
    { icon: "D:\\custom.ico" }, { icon: "D:\\custom.exe" }, { icon }, { icon: icon.toLowerCase() },
  ]) assert.equal(shortcutIconUpdate({ ...official, ...changed }, exe, icon), undefined);
});
