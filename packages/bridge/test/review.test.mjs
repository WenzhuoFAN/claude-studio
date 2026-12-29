import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as reviews from "../dist/review.js";
import { snapshot, diffSnapshots } from "../dist/snapshot.js";
import { planPartial } from "../dist/workspace.js";
import * as board from "../dist/board.js";

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function largeFile(file) {
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 33 * 1024 ** 2);
}

test("an inferred scope skips unrelated siblings even in a small project", async (t) => {
  const root = folder(t);
  fs.mkdirSync(path.join(root, "客户端", "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "客户端", "src", "one.ts"), "local");
  fs.writeFileSync(path.join(root, "unrelated.txt"), "unrelated");
  const s = await reviews.stageBefore(root, "修改「客户端/src/one.ts」，新增 客户端/src/two.ts。");
  t.after(() => reviews.discardStage(s));
  assert.equal(s.narrowed, false);
  assert.deepEqual([...s.before.keys()], ["客户端/src/one.ts"]);
  assert.equal(fs.existsSync(path.join(s.cwd, "unrelated.txt")), false);
});

test("an oversized subtree retries with only the requested inputs, keeping conflict checks", async (t) => {
  const root = folder(t);
  fs.mkdirSync(path.join(root, "src"));
  const file = path.join(root, "src", "one.ts");
  fs.writeFileSync(file, "local");
  largeFile(path.join(root, "src", "huge.bin"));
  const s = await reviews.stageBefore(root, "Edit src/one.ts");
  assert.equal(s.narrowed, true);
  assert.deepEqual([...s.before.keys()], ["src/one.ts"]);
  fs.writeFileSync(path.join(s.cwd, "src/one.ts"), "new");
  fs.writeFileSync(file, "concurrent");
  const p = await reviews.stageAfter(s);
  assert.deepEqual(p.files.modified, ["src/one.ts"]);
  assert.deepEqual((await reviews.review(p.id, "approve")).conflicts, ["src/one.ts"]);
  assert.equal(fs.readFileSync(file, "utf8"), "concurrent");
  await reviews.review(p.id, "reject");
});

test("on case-insensitive volumes the copy and review use the spelling on disk", async (t) => {
  const root = folder(t);
  fs.mkdirSync(path.join(root, "ToolSuite"));
  const file = path.join(root, "ToolSuite", "App.js");
  fs.writeFileSync(file, "before");
  if (!fs.existsSync(path.join(root, "toolsuite", "app.js"))) return t.skip("case-sensitive volume");
  largeFile(path.join(root, "ToolSuite", "model.bin"));
  const s = await reviews.stageBefore(root, "Work in ./toolsuite/ on toolsuite/app.js");
  t.after(() => reviews.discardStage(s));
  assert.equal(s.focus, "ToolSuite");
  assert.deepEqual([...s.before.keys()], ["ToolSuite/App.js"]);
  fs.writeFileSync(path.join(s.cwd, s.focus, "App.js"), "after");
  const p = await reviews.stageAfter(s);
  assert.deepEqual(p.files.modified, ["ToolSuite/App.js"]);
  await reviews.review(p.id, "approve");
  assert.equal(fs.readFileSync(file, "utf8"), "after");
});

test("retry keeps files named relative to the selected directory and checks the output boundary", async (t) => {
  const root = folder(t);
  const sub = path.join(root, "tools", "desktop app");
  fs.mkdirSync(path.join(sub, "src"), { recursive: true });
  const needed = ["CONTRACT.md", "package.json", "src/main.js"];
  for (const file of needed) fs.writeFileSync(path.join(sub, file), file);
  largeFile(path.join(sub, "huge.bin"));
  const s = await reviews.stageBefore(root, 'Work in "tools/desktop app". Read "tools/desktop app/CONTRACT.md", package.json and src/main.js.');
  t.after(() => reviews.discardStage(s));
  assert.equal(s.focus, "tools/desktop app");
  assert.equal(s.narrowed, true);
  assert.deepEqual([...s.before.keys()].sort(), needed.map((file) => "tools/desktop app/" + file));
  fs.writeFileSync(path.join(s.cwd, "outside.js"), "unrelated");
  await assert.rejects(reviews.stageAfter(s), /超出本次隔离工作目录/);
  assert.equal(fs.existsSync(path.join(root, "outside.js")), false);
});

test("a multi-directory copy includes all named paths and preserves the requested layout", async (t) => {
  const root = folder(t);
  for (const dir of ["src", "tests", "other"]) {
    fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, dir, "test.js"), dir);
  }
  const s = await reviews.stageBefore(root, "Edit ./src/test.js and tests\\test.js.");
  t.after(() => reviews.discardStage(s));
  assert.deepEqual([...s.before.keys()].sort(), ["src/test.js", "tests/test.js"]);
});

test("an unscoped oversized copy retries without caches, but never drops a named oversized input", async (t) => {
  const root = folder(t);
  fs.mkdirSync(path.join(root, "cache"));
  largeFile(path.join(root, "cache", "model.bin"));
  largeFile(path.join(root, "weights.safetensors"));
  fs.writeFileSync(path.join(root, "index.js"), "source");
  const s = await reviews.stageBefore(root, "Improve the app");
  t.after(() => reviews.discardStage(s));
  assert.equal(s.narrowed, true);
  assert.deepEqual([...s.before.keys()], ["index.js"]);
  await assert.rejects(reviews.stageBefore(root, "Edit cache/model.bin"), /自动缩小范围后仍.*model\.bin.*32 MiB/);
  await assert.rejects(reviews.stageBefore(root, "Read weights.safetensors"), /weights\.safetensors.*32 MiB/);
});

test("a project that stays too large is copied without its largest folders, which are named", async (t) => {
  const root = folder(t);
  const put = (rel, size = 0) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rel);
    if (size) fs.truncateSync(file, size);
  };
  put("README.md");
  put("src/app/main.ts");
  put("work/notes/plan.md");
  put("work/movie.mov", 33 * 1024 ** 2);
  // 1.2 GiB of ordinary files, without disk space for them
  for (let i = 0; i < 40; i++) put("work/dump/" + i + ".dat", 31 * 1024 ** 2);
  for (const task of ["Discuss the plan", "Check work"]) {
    await assert.rejects(reviews.stageBefore(root, task, undefined, undefined, false), /超过隔离副本限制/);
  }
  const s = await reviews.stageBefore(root, "Discuss the plan");
  t.after(() => reviews.discardStage(s));
  for (const file of ["README.md", "src/app/main.ts", "work/notes/plan.md"]) assert.ok(s.before.has(file), file);
  assert.equal(s.before.has("work/movie.mov"), false);
  assert.match(s.omitted, /work\/movie\.mov/);
  assert.match(s.omitted, /work\/dump\/ 下的 \d+ 个文件/);
  assert.match(reviews.stageNote(s), /副本未包含/);

  // An omitted file is neither a deletion nor open to an unseen overwrite.
  fs.writeFileSync(path.join(s.cwd, "README.md"), "new");
  fs.writeFileSync(path.join(s.cwd, "work/movie.mov"), "made up");
  const p = await reviews.stageAfter(s);
  assert.deepEqual([p.files.deleted, p.files.modified], [[], ["README.md"]]);
  assert.deepEqual((await reviews.review(p.id, "approve")).conflicts, ["work/movie.mov"]);
  assert.equal(fs.statSync(path.join(root, "work/movie.mov")).size, 33 * 1024 ** 2);
  await reviews.review(p.id, "reject");
});

test("the named folder exists in the copy even if nothing in it fits", async (t) => {
  const root = folder(t);
  fs.mkdirSync(path.join(root, "videos"));
  largeFile(path.join(root, "videos", "one.mov"));
  const s = await reviews.stageBefore(root, "Work in ./videos/");
  t.after(() => reviews.discardStage(s));
  assert.equal(s.focus, "videos");
  assert.ok(fs.statSync(path.join(s.cwd, s.focus)).isDirectory());
  assert.match(s.omitted, /videos\/one\.mov/);
});

test("a partial plan keeps named files and small folders within its limits", async (t) => {
  const root = folder(t);
  const put = (rel, n) => {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    for (let i = 0; i < n; i++) fs.writeFileSync(path.join(root, rel, i + ".txt"), "x");
  };
  put("aaa/deep/er", 60);
  put("aaa/deep/named", 40);
  put("src", 20);
  put("zzz", 5);
  const all = () => true;
  const limits = { files: 50, bytes: 1e6, entries: 1e6, ms: 1e6 };
  const named = new Set(["aaa/deep/named/7.txt"]);
  const count = async (omitted) => {
    const copy = folder(t);
    return [...(await snapshot(root, copy, true, (rel) => !omitted.has(rel))).keys()];
  };
  const kept = await count((await planPartial(root, all, named, limits)).omitted);
  assert.ok(kept.length <= 50, String(kept.length));
  assert.ok(kept.includes("aaa/deep/named/7.txt"));
  assert.equal(kept.filter((f) => f.startsWith("src/")).length, 20);
  assert.equal(kept.filter((f) => f.startsWith("zzz/")).length, 5);

  // Reading stops at the entry limit. Unread folders are left out as a whole, except on the way to a named file.
  const cut = await planPartial(root, all, named, { ...limits, entries: 3 });
  assert.match(cut.summary, /src\//);
  assert.ok((await count(cut.omitted)).includes("aaa/deep/named/7.txt"));
  const none = await planPartial(root, all, new Set(), { ...limits, files: 0 });
  assert.deepEqual(await count(none.omitted), []);
  assert.equal(none.summary.split("、").length, 3);
});

test("path hints cannot enter skipped directories or follow a symlink outside the project", async (t) => {
  const root = folder(t), external = folder(t);
  fs.writeFileSync(path.join(external, "outside.txt"), "private");
  fs.symlinkSync(external, path.join(root, "linked"), "junction");
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "node_modules", "ignored.txt"), "ignored");
  fs.writeFileSync(path.join(root, "local.txt"), "local");
  const s = await reviews.stageBefore(root, "Inspect linked/outside.txt, ../external, node_modules/ignored.txt");
  t.after(() => reviews.discardStage(s));
  assert.deepEqual([...s.before.keys()], ["local.txt"]);
});

test("rejecting one worker never rewinds a concurrent editor in another file", async (t) => {
  const root = folder(t);
  fs.writeFileSync(path.join(root, "a"), "uncommitted");
  const stage = await reviews.stageBefore(root);
  const cwd = stage.cwd ?? root;
  assert.equal(fs.readFileSync(path.join(cwd, "a"), "utf8"), "uncommitted");
  fs.writeFileSync(path.join(cwd, "a"), "proposed");
  fs.writeFileSync(path.join(root, "b"), "from someone else");
  await reviews.stageAfter(stage);
  const pending = reviews.openReviews().at(-1);
  const paths = pending.changes.map((c) => c.path);
  await reviews.review(pending.id, "reject");
  assert.equal(fs.readFileSync(path.join(root, "a"), "utf8"), "uncommitted");
  assert.equal(fs.existsSync(path.join(root, "b")), true);
  assert.equal(fs.readFileSync(path.join(root, "b"), "utf8"), "from someone else");
  assert.deepEqual(paths, ["a"]);
  assert.equal(fs.existsSync(cwd), false);
});

test("conflicts stay pending, other approvals preserve additions, edits and deletions", async (t) => {
  const root = folder(t);
  for (const name of ["a", "b", "c"]) fs.writeFileSync(path.join(root, name), "old");
  const s = await reviews.stageBefore(root);
  assert.ok(s.cwd && s.cwd !== root);
  for (const name of ["a", "b", "d"]) fs.writeFileSync(path.join(s.cwd, name), "new");
  fs.unlinkSync(path.join(s.cwd, "c"));
  fs.writeFileSync(path.join(root, "b"), "concurrent");
  const p = await reviews.stageAfter(s);
  assert.equal(fs.readFileSync(path.join(root, "a"), "utf8"), "old");
  await reviews.review(p.id, "approve");
  assert.equal(fs.readFileSync(path.join(root, "a"), "utf8"), "new");
  assert.equal(fs.readFileSync(path.join(root, "b"), "utf8"), "concurrent");
  assert.equal(fs.existsSync(path.join(root, "c")), false);
  assert.equal(fs.readFileSync(path.join(root, "d"), "utf8"), "new");
  assert.deepEqual(
    reviews
      .openReviews()
      .find((x) => x.id === p.id)
      .changes.map((c) => c.path),
    ["b"],
  );
  await reviews.review(p.id, "reject");
});

test("an added symlink parent cannot redirect an approval out of the project", async (t) => {
  const root = folder(t),
    outside = folder(t);
  const s = await reviews.stageBefore(root);
  assert.ok(s.cwd);
  fs.mkdirSync(path.join(s.cwd, "dir"));
  fs.writeFileSync(path.join(s.cwd, "dir", "f"), "new");
  const p = await reviews.stageAfter(s);
  fs.symlinkSync(outside, path.join(root, "dir"), "junction");
  await reviews.review(p.id, "approve");
  assert.equal(fs.existsSync(path.join(outside, "f")), false);
  await reviews.review(p.id, "reject");
});

test("a change beyond 5000 files remains visible", async (t) => {
  const root = folder(t);
  for (let i = 0; i < 5010; i++) fs.writeFileSync(path.join(root, String(i).padStart(5, "0")), "A");
  const before = await snapshot(root);
  fs.writeFileSync(path.join(root, "05009"), "B");
  assert.deepEqual(diffSnapshots(before, await snapshot(root)).modified, ["05009"]);
});

test("waiting for a board lock lets the process run timers", async (t) => {
  const f = path.join(folder(t), "board.json");
  fs.writeFileSync(f + ".lock", "");
  const timer = setTimeout(() => fs.unlinkSync(f + ".lock"), 40);
  t.after(() => clearTimeout(timer));
  assert.ok(board.updateBoardAsync);
  await Promise.all(["one", "two"].map((id) => board.updateBoardAsync(f, (b) => (b.readUpTo[id] = 1))));
  assert.deepEqual(board.readBoard(f).readUpTo, { one: 1, two: 1 });
});

test("large equal-size edits with restored mtime are not hidden by the file cache", async (t) => {
  const f = folder(t);
  const file = path.join(f, "large");
  const data = Buffer.alloc(3 * 1024 * 1024, 1);
  fs.writeFileSync(file, data);
  const date = new Date(1700000000000);
  fs.utimesSync(file, date, date);
  const old = await snapshot(f);
  data[3] = 2;
  fs.writeFileSync(file, data);
  fs.utimesSync(file, date, date);
  assert.deepEqual(diffSnapshots(old, await snapshot(f)).modified, ["large"]);
});

test("a change report on a huge project reads limited contents and still finds every change", async (t) => {
  const root = folder(t);
  // 1.2 GiB of ordinary files without disk space for them, and one large file
  for (let i = 0; i < 40; i++) {
    const file = path.join(root, String(i).padStart(2, "0") + ".dat");
    fs.writeFileSync(file, "");
    fs.truncateSync(file, 31 * 1024 ** 2);
  }
  largeFile(path.join(root, "movie.mov"));
  fs.writeFileSync(path.join(root, "zz-last.txt"), "old");
  const before = await snapshot(root);
  const byMetadata = [...before.values()].filter((v) => v.startsWith("stat:")).length;
  assert.ok(byMetadata >= 8 && byMetadata < 42, String(byMetadata));
  assert.match(before.get("movie.mov"), /^stat:/);
  const again = await snapshot(root, undefined, false, undefined, before);
  assert.deepEqual(diffSnapshots(before, again), { added: [], modified: [], deleted: [] });
  // The limits cover the same files next time, so nothing more is read.
  assert.equal([...(await snapshot(root)).values()].filter((v) => v.startsWith("stat:")).length, byMetadata);

  const changed = [...before].filter(([, v]) => v.startsWith("stat:")).slice(0, 2).map(([rel]) => rel);
  const hashed = [...before].find(([, v]) => !v.startsWith("stat:"))[0];
  for (const rel of [...changed, hashed]) {
    const file = fs.openSync(path.join(root, rel), "r+");
    fs.writeSync(file, "x", 0);
    fs.closeSync(file);
  }
  const gone = [...before.keys()].find((rel) => ![...changed, hashed].includes(rel));
  fs.unlinkSync(path.join(root, gone));
  fs.writeFileSync(path.join(root, "new.txt"), "new");
  const after = await snapshot(root, undefined, false, undefined, before);
  assert.deepEqual(diffSnapshots(before, after), { added: ["new.txt"], modified: [...changed, hashed].sort(), deleted: [gone] });
});

test("copy excludes symlinks and dependencies, rejects new links instead of interpreting them as deletes", async (t) => {
  const root = folder(t);
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.symlinkSync(folder(t), path.join(root, "external"), "junction");
  const stage = await reviews.stageBefore(root);
  assert.deepEqual(fs.readdirSync(stage.cwd), []);
  fs.symlinkSync(folder(t), path.join(stage.cwd, "external"), "junction");
  await assert.rejects(reviews.stageAfter(stage), /链接/);
  assert.equal(fs.existsSync(stage.cwd), false);
});

test("different spellings of the same file cannot defeat a directory claim", () => {
  const root = path.resolve("board-project");
  assert.equal(board.normPath("./src/utils/.././Main.ts", root), "src/main.ts");
  assert.equal(board.normPath(root, root), "**");
  assert.equal(board.overlaps("src/**/*.ts", "src/one.ts"), true);
  assert.equal(board.overlaps("**/main.*", "main.js"), true);
  assert.equal(board.overlaps("src/**/*.ts", "src/lib/one.ts"), true);
  assert.equal(board.overlaps("src/*.ts", "src/lib/one.ts"), false);
  assert.equal(board.overlaps("src/**", "other/src/one.ts"), false);
});

test("a damaged board cannot be overwritten with an empty transaction", async (t) => {
  const f = path.join(folder(t), "board.json");
  fs.writeFileSync(f, '{"conversations":{"alpha":');
  await assert.rejects(
    board.updateBoardAsync(f, (b) => {
      b.readUpTo.foo = 1;
    }),
  );
  assert.equal(fs.readFileSync(f, "utf8"), '{"conversations":{"alpha":');
  assert.equal(fs.existsSync(f + ".lock"), false);
});

test("valid JSON with a damaged board structure stays recoverable and never enters the UI", async (t) => {
  const f = path.join(folder(t), "board.json");
  for (const broken of ["[]", '{"notes":null}', '{"conversations":{"a":{"claims":"not a list"}}}', '{"readUpTo":42}', '{"notes":[null]}']) {
    fs.writeFileSync(f, broken);
    assert.deepEqual(board.readBoard(f), { conversations: {}, notes: [], readUpTo: {} });
    await assert.rejects(
      board.updateBoardAsync(f, (b) => {
        b.readUpTo.foo = 1;
      }),
    );
    assert.equal(fs.readFileSync(f, "utf8"), broken);
  }
});

test("root and subfolder approvals share one project merge lock", async (t) => {
  const root = folder(t);
  const file = path.join(root, "src", "one.ts");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, "old");
  const top = await reviews.stageBefore(root);
  const sub = await reviews.stageBefore(path.dirname(file));
  fs.writeFileSync(path.join(top.cwd, "src", "one.ts"), "root edit");
  fs.writeFileSync(path.join(sub.cwd, "one.ts"), "sub edit");
  const p1 = await reviews.stageAfter(top);
  const p2 = await reviews.stageAfter(sub);
  const prev = process.env.MAO_BOARD_PATH;
  const boardPath = path.join(folder(t), "board.json");
  process.env.MAO_BOARD_PATH = boardPath;
  t.after(() => {
    if (prev) process.env.MAO_BOARD_PATH = prev;
    else delete process.env.MAO_BOARD_PATH;
  });
  fs.writeFileSync(boardPath + ".merge.lock", "");
  const attempts = [p1, p2].map((p) => reviews.review(p.id, "approve"));
  await new Promise((r) => setTimeout(r, 70));
  const beforeUnlock = fs.readFileSync(file, "utf8");
  fs.unlinkSync(boardPath + ".merge.lock");
  const outcomes = await Promise.all(attempts);
  const pending = outcomes.findIndex((o) => !o.complete);
  if (pending !== -1) await reviews.review([p1, p2][pending].id, "reject");
  assert.equal(beforeUnlock, "old");
  assert.equal(outcomes.filter((o) => o.complete).length, 1);
  assert.equal(outcomes.flatMap((o) => o.conflicts).length, 1);
});

test("Swift build directories cannot crowd out source edits or hide ordinary build scripts", async (t) => {
  const root = folder(t);
  fs.writeFileSync(path.join(root, "App.swift"), "old");
  fs.mkdirSync(path.join(root, "DerivedData"));
  largeFile(path.join(root, "DerivedData", "old.pcm"));
  const s = await reviews.stageBefore(root);
  assert.equal(fs.existsSync(path.join(s.cwd, "DerivedData")), false);
  for (const dir of [".check/modules", "ios/.build", "ios/DerivedData"]) {
    fs.mkdirSync(path.join(s.cwd, dir), { recursive: true });
    const file = path.join(s.cwd, dir, "artifact.pcm");
    fs.writeFileSync(file, "");
    fs.truncateSync(file, 362 * 1024 ** 2);
  }
  fs.mkdirSync(path.join(s.cwd, "build"));
  fs.writeFileSync(path.join(s.cwd, "build", "generate.ts"), "source");
  fs.writeFileSync(path.join(s.cwd, "App.swift"), "new");
  const p = await reviews.stageAfter(s);
  assert.deepEqual(p.files, { added: ["build/generate.ts"], modified: ["App.swift"], deleted: [] });
  assert.deepEqual(p.checks, []);
  assert.equal((await reviews.review(p.id, "approve")).complete, true);
  assert.equal(fs.readFileSync(path.join(root, "App.swift"), "utf8"), "new");
  assert.equal(fs.existsSync(path.join(root, ".check")), false);
  assert.equal(fs.existsSync(path.join(root, "DerivedData", "old.pcm")), true);
});

test("disk proposals support paging, preflight, partial approvals and tamper detection", async (t) => {
  const root = folder(t);
  fs.writeFileSync(path.join(root, "z.txt"), "old");
  const s = await reviews.stageBefore(root);
  for (const name of ["a.bin", "b.bin"]) {
    fs.writeFileSync(path.join(s.cwd, name), "");
    fs.truncateSync(path.join(s.cwd, name), 32 * 1024 ** 2);
  }
  fs.writeFileSync(path.join(s.cwd, "c.json"), "invalid");
  fs.writeFileSync(path.join(s.cwd, "z.txt"), "x".repeat(8000) + "新正文");
  const p = await reviews.stageAfter(s);
  const pending = reviews.openReviews().find((v) => v.id === p.id);
  t.after(async () => { if (reviews.openReviews().includes(pending)) await reviews.review(p.id, "reject"); });
  assert.equal(fs.existsSync(s.cwd), false);
  assert.match(p.checks.join(" "), /c\.json.*JSON/);
  assert.match(reviews.reviewText(p.id), /64 MiB.*磁盘.*a\.bin/);
  assert.equal(reviews.reviewText(p.id, "z.txt", 8000), "新正文");
  const disk = pending.changes.find((c) => c.path === "z.txt").to.file;
  assert.ok(fs.existsSync(disk));
  fs.writeFileSync(path.join(root, "z.txt"), "concurrent");
  assert.deepEqual((await reviews.review(p.id, "approve", ["z.txt"])).conflicts, ["z.txt"]);
  fs.writeFileSync(path.join(root, "z.txt"), "old");
  fs.writeFileSync(disk, "y".repeat(8000) + "新正文");
  assert.throws(() => reviews.reviewText(p.id, "z.txt"), /暂存/);
  assert.deepEqual((await reviews.review(p.id, "approve", ["z.txt"])).conflicts, ["z.txt"]);
  assert.equal(fs.readFileSync(path.join(root, "z.txt"), "utf8"), "old");
  assert.equal((await reviews.review(p.id, "reject", ["z.txt"])).complete, false);
  assert.equal(fs.existsSync(disk), false);
  assert.equal((await reviews.review(p.id, "reject")).complete, true);
  assert.equal(fs.existsSync(path.dirname(disk)), false);
});

test("oversized edits are recoverable and never interpreted as deletions", async (t) => {
  const root = folder(t);
  fs.writeFileSync(path.join(root, "data.raw"), "keep");
  const s = await reviews.stageBefore(root);
  largeFile(path.join(s.cwd, "data.raw"));
  fs.writeFileSync(path.join(s.cwd, "source.js"), "retained");
  const p = await reviews.stageAfter(s);
  assert.deepEqual(p.files, { added: ["source.js"], modified: [], deleted: [] });
  const warning = p.checks.join("\n");
  assert.match(warning, /32 MiB/);
  assert.match(warning, /data\.raw/);
  const dir = p.recoveryDir;
  assert.equal(path.basename(dir).startsWith("studio-recovery-"), true);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.ok(warning.includes(dir));
  assert.deepEqual(fs.readdirSync(dir), ["data.raw"]);
  assert.equal(fs.statSync(path.join(dir, "data.raw")).size, 33 * 1024 ** 2);
  assert.equal((await reviews.review(p.id, "approve")).complete, true);
  assert.equal(fs.readFileSync(path.join(root, "source.js"), "utf8"), "retained");
  assert.equal(fs.readFileSync(path.join(root, "data.raw"), "utf8"), "keep");
  assert.ok(fs.existsSync(path.join(dir, "data.raw")));
});

test("total overflow only recovers changed files and keeps untouched originals in the snapshot", async (t) => {
  const root = folder(t);
  for (let i = 0; i < 32; i++) fs.writeFileSync(path.join(root, i + ".bin"), "");
  fs.writeFileSync(path.join(root, "z-edit.txt"), "old");
  fs.writeFileSync(path.join(root, "z-private.txt"), "unchanged");
  const before = await snapshot(root, undefined, true);
  // Sparse files occupy the full snapshot allowance without copying 1 GiB of data.
  for (let i = 0; i < 32; i++) fs.truncateSync(path.join(root, i + ".bin"), 32 * 1024 ** 2);
  fs.writeFileSync(path.join(root, "z-edit.txt"), "new");
  const recovered = [];
  const after = await snapshot(root, undefined, true, undefined, before, rel => recovered.push(rel));
  assert.deepEqual(recovered, ["z-edit.txt"]);
  assert.equal(after.get("z-private.txt"), before.get("z-private.txt"));
});

test("cancellation during workspace cleanup discards unreported recovery files and proposals", async (t) => {
  const root = folder(t), temp = folder(t);
  t.mock.method(os, "tmpdir", () => temp);
  const s = await reviews.stageBefore(root);
  largeFile(path.join(s.cwd, "huge"));
  fs.writeFileSync(path.join(s.cwd, "source.js"), "pending");
  await assert.rejects(reviews.stageAfter(s, () => !fs.existsSync(s.cwd)), /取消/);
  assert.deepEqual(fs.readdirSync(temp), []);
  assert.ok(!reviews.openReviews().some(p => p.root === s.root));
});

test("cancellation and blocked output paths do not leak recovery folders", async (t) => {
  const root = folder(t), temp = folder(t);
  t.mock.method(os, "tmpdir", () => temp);
  for (const cancelled of [true, false]) {
    const s = await reviews.stageBefore(root, "", () => false, rel => rel !== "restricted");
    largeFile(path.join(s.cwd, "huge"));
    if (!cancelled) fs.writeFileSync(path.join(s.cwd, "restricted"), "blocked");
    await assert.rejects(reviews.stageAfter(s, () => cancelled), cancelled ? /取消/ : /受保护/);
    assert.deepEqual(fs.readdirSync(temp), []);
  }
});

test("a failed spill saves the affected file and the other edits remain reviewable", async (t) => {
  const root = folder(t), temp = folder(t);
  t.mock.method(os, "tmpdir", () => temp);
  const s = await reviews.stageBefore(root);
  for (const name of ["a.bin", "b.bin"]) {
    fs.writeFileSync(path.join(s.cwd, name), "");
    fs.truncateSync(path.join(s.cwd, name), 32 * 1024 ** 2);
  }
  fs.writeFileSync(path.join(s.cwd, "c.txt"), "recover me");
  fs.writeFileSync(path.join(s.cwd, "d.txt"), "please review");
  const { syncBuiltinESMExports } = await import("node:module");
  const { writeFile } = fs.promises;
  const fail = t.mock.method(fs.promises, "writeFile", async (file, ...args) => {
    if (args[0].toString() === "recover me") throw Object.assign(new Error("out of space"), { code: "ENOSPC" });
    return writeFile(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    const p = await reviews.stageAfter(s);
    assert.ok(p.checks[0].includes("c.txt"));
    assert.equal(fs.readFileSync(path.join(p.recoveryDir, "c.txt"), "utf8"), "recover me");
    assert.deepEqual(p.files.added, ["a.bin", "b.bin", "d.txt"]);
    assert.equal((await reviews.review(p.id, "approve", ["d.txt"])).complete, false);
    assert.equal(fs.readFileSync(path.join(root, "d.txt"), "utf8"), "please review");
    assert.equal((await reviews.review(p.id, "reject")).complete, true);
    assert.deepEqual(fs.readdirSync(temp), [path.basename(p.recoveryDir)]);
  } finally {
    fail.mock.restore();
    syncBuiltinESMExports();
  }
});

test("concurrent proposals share the memory budget and a missing spill cannot block other previews", async t => {
  const root = folder(t);
  const s = await reviews.stageBefore(root);
  for (const name of ["a", "b"]) {
    const f = path.join(s.cwd, name);
    fs.writeFileSync(f, "");
    fs.truncateSync(f, 32 * 1024 ** 2);
  }
  const first = await reviews.stageAfter(s);
  assert.doesNotMatch(reviews.reviewText(first.id), /磁盘/);
  const next = await reviews.stageBefore(root);
  fs.writeFileSync(path.join(next.cwd, "missing.txt"), "original");
  fs.writeFileSync(path.join(next.cwd, "other.txt"), "safe");
  const second = await reviews.stageAfter(next);
  const pending = reviews.openReviews().find(p => p.id === second.id);
  fs.unlinkSync(pending.changes.find(c => c.path === "missing.txt").to.file);
  const summary = reviews.reviewText(second.id);
  assert.match(summary, /missing\.txt.*暂存/);
  assert.match(summary, /12 字节/);
  assert.match(summary, /\+safe/);
  const partial = await reviews.review(second.id, "approve");
  assert.deepEqual(partial.conflicts, ["missing.txt"]);
  assert.equal(fs.readFileSync(path.join(root, "other.txt"), "utf8"), "safe");
  await reviews.review(second.id, "reject");
  await reviews.review(first.id, "reject");
  const third = await reviews.stageBefore(root);
  fs.writeFileSync(path.join(third.cwd, "last.txt"), "new");
  const p = await reviews.stageAfter(third);
  assert.doesNotMatch(reviews.reviewText(p.id), /磁盘/);
  await reviews.review(p.id, "reject");
});

test("a later read error cannot discard files already set aside for recovery", async t => {
  const root = folder(t), temp = folder(t);
  t.mock.method(os, "tmpdir", () => temp);
  const s = await reviews.stageBefore(root);
  largeFile(path.join(s.cwd, "a-large.bin"));
  const other = path.join(s.cwd, "z.txt");
  fs.writeFileSync(other, "new");
  const { syncBuiltinESMExports } = await import("node:module");
  const { readFile } = fs.promises;
  const fail = t.mock.method(fs.promises, "readFile", async (file, ...args) => {
    if (file === other && !fs.existsSync(path.join(s.cwd, "a-large.bin")))
      throw Object.assign(new Error("read failed"), { code: "EIO" });
    return readFile(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(reviews.stageAfter(s), err => {
      assert.ok(err instanceof reviews.RecoveryError, err.message);
      assert.match(err.message, /EIO/);
      const entries = fs.readdirSync(temp);
      assert.equal(entries.length, 1);
      const dir = fs.realpathSync(path.join(temp, entries[0]));
      assert.ok(err.message.includes(dir));
      assert.equal(fs.statSync(path.join(dir, "a-large.bin")).size, 33 * 1024 ** 2);
      return true;
    });
    assert.deepEqual(fs.readdirSync(root), []);
    assert.ok(!reviews.openReviews().some(p => p.root === s.root));
  } finally {
    fail.mock.restore();
    syncBuiltinESMExports();
  }
});
