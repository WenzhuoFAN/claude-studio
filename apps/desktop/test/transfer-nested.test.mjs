// Whole moves with the real Git. The other transfer tests replace every external program.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProjectTransfer } from "../src/main/transfer.ts";

function write(name, data) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, typeof data === "string" ? data : JSON.stringify(data));
}
const git = (cwd) => (...args) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();

/** The project list and the conversations, without the rest of the app. */
function make(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "studio-nested-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const file = (...args) => path.join(root, ...args);
  const list = [], metas = new Map();
  const projects = {
    get: (id) => list.find((p) => p.id === id),
    findByFolder: (folder) => list.find((p) => p.folder === folder),
    create(name, folder) { const p = { id: name, name, folder, createdAt: 1 }; list.push(p); return p; },
    commitTransfer: (p) => list.push(p),
    setFolder(id, folder) { this.get(id).folder = folder; },
    notifyTransfer() {},
  };
  const runs = {
    lockTransfer: () => () => {},
    transferMetas: (id) => [...metas.values()].filter((m) => m.projectId === id),
    meta: (id) => metas.get(id),
    registerTransfer: (added) => added.forEach((m) => metas.set(m.id, m)),
    relocate(id, workdir, transfer) { metas.set(id, { ...metas.get(id), workdir, transfer }); },
    restoreMeta: (m) => metas.set(m.id, m),
  };
  const trees = [];
  const transfer = new ProjectTransfer({ projects, runs, root, version: "2.7.2", workdirs: () => trees,
    groups: () => [{ id: "second", name: "本机组" }], boardPath: (id) => file("data", id, "board.json") });
  return { file, projects, runs, transfer, trees };
}

test("a real workspace with a nested repository, build links and a history cut short by a crash arrives usable", { skip: process.platform === "win32" }, async t => {
  const { projects, runs, transfer, file } = make(t);
  const folder = file("作战指挥室");
  const app = path.join(folder, "app");
  write(path.join(folder, "说明.md"), "root file");
  write(path.join(app, "main.swift"), "one");
  write(path.join(app, "Kit.framework/Versions/A/Kit"), "binary");
  fs.symlinkSync("A", path.join(app, "Kit.framework/Versions/Current"));
  fs.symlinkSync("main.swift", path.join(app, "entry.swift"));
  const repo = git(app);
  repo("init", "-q", "-b", "main");
  repo("add", ".");
  repo("commit", "-qm", "not pushed");
  write(path.join(app, "main.swift"), "two");
  repo("add", "main.swift");
  write(path.join(app, "main.swift"), "three");
  write(path.join(app, ".build~/x.o"), "object");
  fs.symlinkSync(file("elsewhere"), path.join(app, ".build~/cache"));
  write(path.join(folder, "Icon\r"), "");
  const p = projects.create("作战指挥室", folder);
  const m = { id: "crashed", title: "做一个 APP", projectId: p.id, workdir: folder, startedAt: 1, status: "stopped", options: { groupId: "second" } };
  const rows = [{ k: "user", text: "做一个 APP" }, { k: "text", text: "做到一半" }].map((e, i) => JSON.stringify({ ...e, seq: i + 1, t: i + 1 }) + "\n");
  write(file("runs", m.id, "events.jsonl"), rows.join(""));
  fs.appendFileSync(file("runs", m.id, "events.jsonl"), '{"k":"text","seq":3,"te');
  write(file("attachments", m.id, "草稿", "a.txt"), "a folder made by a member");
  runs.registerTransfer([m]);
  const view = await transfer.preview(p.id);
  assert.equal(view.codeError, undefined);
  assert.ok(view.warnings.some((w) => w.includes("app/.build~/cache")));
  assert.deepEqual(view.optional.map((o) => o.path), ["app/.build~/"]);
  const out = file("nested.starweave");
  await transfer.export(p.id, true, [], out);
  assert.deepEqual((await transfer.open(out)).warnings, ["需要本机 Git。远程地址、钩子和登录信息不会恢复。"]);
  // Finder has already looked into the folder that the user made for it.
  const target = file("新电脑");
  write(path.join(target, ".DS_Store"), "view settings");
  const moved = await transfer.import(target, "second");
  const there = path.join(moved.folder, "app"), copy = git(there);
  assert.deepEqual(fs.readdirSync(moved.folder).sort(), ["app", "说明.md"]);
  assert.equal(copy("status", "--porcelain"), "MM main.swift");
  assert.equal(copy("rev-parse", "HEAD"), repo("rev-parse", "HEAD"));
  assert.equal(fs.readFileSync(path.join(there, "entry.swift"), "utf8"), "three");
  assert.equal(fs.readlinkSync(path.join(there, "Kit.framework/Versions/Current")), "A");
  assert.ok(!fs.existsSync(path.join(there, ".build~")));
  const [run] = runs.transferMetas(moved.id);
  assert.ok(fs.readFileSync(file("runs", run.id, "events.jsonl"), "utf8").includes("做到一半"));
});

test("an unavailable Git checkout blocks code export but conversations and attachments can still move", async t => {
  const { projects, runs, transfer, file } = make(t);
  const folder = file("旧仓库"), dest = file("新仓库"), out = file("只带对话.starweave");
  // The project was copied from a Git worktree whose original checkout is offline.
  write(path.join(folder, ".git"), "gitdir: ../missing/worktrees/a\n");
  write(path.join(folder, "说明.md"), "old");
  write(path.join(dest, "说明.md"), "local");
  const p = projects.create("旧仓库", folder);
  const m = { id: "kept", title: "读附件", projectId: p.id, workdir: folder, startedAt: 1, status: "done", options: { groupId: "second" } };
  const attachment = file("attachments", m.id, "清单.txt");
  write(attachment, "hello");
  write(file("runs", m.id, "events.jsonl"), { k: "user", seq: 1, t: 1, text: "请阅读", attachments: [{ path: attachment, size: 5 }] });
  runs.registerTransfer([m]);

  const view = await transfer.preview(p.id);
  assert.match(view.codeError, /Git/);
  assert.equal(view.attachmentBytes, 5);
  await assert.rejects(transfer.export(p.id, true, [], out), /Git/);
  assert.ok(!fs.existsSync(out));
  await transfer.export(p.id, false, [], out);
  const info = await transfer.open(out);
  assert.equal(info.withCode, false);
  assert.equal(info.runs, 1);
  const moved = await transfer.import(dest);
  const [run] = runs.transferMetas(moved.id);
  const entry = JSON.parse(fs.readFileSync(file("runs", run.id, "events.jsonl"), "utf8").split("\n")[0]);
  assert.equal(entry.text, "请阅读");
  assert.equal(entry.attachments[0].path, file("attachments", run.id, "清单.txt"));
  assert.equal(fs.readFileSync(entry.attachments[0].path, "utf8"), "hello");
  assert.deepEqual(fs.readdirSync(dest), ["说明.md"]);
  assert.equal(fs.readFileSync(path.join(dest, "说明.md"), "utf8"), "local");
});

test("a copied repository keeps its history, its uncommitted work and its coordination worktree", async t => {
  const { projects, transfer, trees, file } = make(t);
  const folder = file("仓库"), target = file("别处", "仓库"), tree = file("module");
  write(path.join(folder, "a"), "one");
  const source = git(folder);
  source("init", "-q", "-b", "main");
  source("add", ".");
  source("commit", "-qm", "base");
  source("worktree", "add", "-q", "-b", "studio/modules/x", tree);
  write(path.join(folder, "a"), "two");
  trees.push(fs.realpathSync.native(tree));
  const p = projects.create("仓库", folder);
  fs.mkdirSync(path.dirname(target));
  const wrong = file("空仓库");
  fs.mkdirSync(wrong);
  await assert.rejects(transfer.relocate(p.id, { folder: wrong, copy: false }), /同一个 Git 仓库/);
  assert.equal(p.folder, folder);
  await transfer.relocate(p.id, { folder: target, copy: true });
  assert.equal(p.folder, target);
  assert.equal(git(target)("status", "--porcelain"), " M a");
  const common = git(tree)("rev-parse", "--path-format=absolute", "--git-common-dir");
  assert.equal(fs.realpathSync.native(common), fs.realpathSync.native(path.join(target, ".git")));
});
