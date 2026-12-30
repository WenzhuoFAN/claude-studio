import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { main, project } from "./run-fixture.mjs";

const { ProjectStore } = await import(new URL("projects.ts", main));
const home = path.join(path.dirname(project), "Documents");
const initial = path.join(home, "Starweave");
const external = path.join(home, "第二块盘");
fs.mkdirSync(home);
fs.mkdirSync(external);

test("a new project gets its own trimmed directory only at creation time", () => {
  const store = new ProjectStore(() => initial);
  assert.equal(fs.existsSync(initial), false);
  const p = store.create("  星港 新稿  ");
  assert.equal(p.folder, path.join(initial, "星港 新稿"));
  assert.deepEqual(fs.readdirSync(p.folder), []);
  assert.equal(new ProjectStore(() => initial).get(p.id).folder, p.folder);
});

test("the device remembers the new workspace without moving projects or changing explicit folders", () => {
  const store = new ProjectStore(() => initial);
  const existing = path.join(home, "老项目");
  fs.mkdirSync(existing);
  fs.writeFileSync(path.join(existing, "keep"), "original");
  const old = store.create("不同的显示名", existing);
  assert.equal(store.setDefaultWorkdir(external), external);
  const reopened = new ProjectStore(() => initial);
  assert.equal(reopened.defaultWorkdir(), external);
  assert.equal(reopened.create("新的项目").folder, path.join(external, "新的项目"));
  assert.equal(reopened.get(old.id).folder, existing);
  assert.equal(fs.readFileSync(path.join(existing, "keep"), "utf8"), "original");
  assert.throws(() => reopened.create("重复", existing), /已经属于/);
});

test("a missing external drive never silently creates a replacement root or falls back", () => {
  const store = new ProjectStore(() => initial);
  const disk = path.join(home, "disk");
  fs.mkdirSync(disk);
  store.setDefaultWorkdir(disk);
  fs.rmdirSync(disk);
  assert.throws(() => store.create("未挂载"), /默认工作区/);
  assert.equal(fs.existsSync(disk), false);
  assert.equal(fs.existsSync(path.join(initial, "未挂载")), false);
  const other = fs.mkdtempSync(path.join(home, "现有"));
  assert.equal(store.create("还能打开", other).folder, other);
  store.setDefaultWorkdir(external);
  for (const bad of ["", "relative", disk, path.join(home, "老项目", "keep")]) {
    assert.throws(() => store.setDefaultWorkdir(bad));
    assert.equal(store.defaultWorkdir(), external);
  }
});

test("automatic creation rejects traversal, reserved names, collisions and symlinks", () => {
  const store = new ProjectStore(() => initial);
  store.setDefaultWorkdir(external);
  const prior = fs.readdirSync(external);
  for (const name of ["", "   ", "..", ".", "../escape", "sub/path", "a\\b", "CON.txt", "a:b", "final.", "LPT1", "CONIN$", "COM¹.md", "LPT³", "AUX .txt", ".git", "a\0b"]) {
    assert.throws(() => store.create(name), /名称|文件夹/);
  }
  assert.deepEqual(fs.readdirSync(external), prior);
  const taken = path.join(external, "已有");
  fs.mkdirSync(taken);
  fs.writeFileSync(path.join(taken, "note"), "keep");
  fs.symlinkSync(taken, path.join(external, "link"), "junction");
  for (const name of ["已有", "link"]) assert.throws(() => store.create(name), /已有文件夹/);
  assert.equal(fs.readFileSync(path.join(taken, "note"), "utf8"), "keep");
  assert.equal(store.create("已有", taken).folder, taken);
});

test("registration failure leaves neither an empty project directory nor an in-memory project", () => {
  const store = new ProjectStore(() => initial);
  store.setDefaultWorkdir(external);
  const blocker = path.join(path.dirname(project), "data", "projects.json.tmp");
  fs.mkdirSync(blocker);
  try {
    assert.throws(() => store.create("写入失败"));
    const folder = path.join(external, "写入失败");
    assert.equal(fs.existsSync(folder), false);
    assert.equal(store.findByFolder(folder), undefined);
  } finally { fs.rmdirSync(blocker); }
});

test("a broken workspace preference is repairable even if the Documents folder cannot be resolved", () => {
  const file = path.join(path.dirname(project), "data", "workspace.json");
  fs.writeFileSync(file, "{");
  const store = new ProjectStore(() => { throw new Error("Documents offline"); });
  assert.throws(() => store.create("broken"), /重新选择/);
  store.setDefaultWorkdir(external);
  assert.equal(store.create("恢复").folder, path.join(external, "恢复"));
});
