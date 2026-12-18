import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as reviews from "../dist/review.js";
import { snapshot, diffSnapshots } from "../dist/snapshot.js";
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
