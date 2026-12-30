import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { openPromise } from "yauzl";
import { calls, finish, main, opts, project, studio } from "./run-fixture.mjs";

const root = path.dirname(project);
const { ProjectStore } = await import(new URL("projects.ts", main));
const { ProjectTransfer } = await import(new URL("transfer.ts", main));
const file = (...args) => path.join(root, ...args);
function write(name, data) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data));
}
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const events = (id) =>
  fs
    .readFileSync(file("runs", id, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((s) => JSON.parse(s));
const groups = () => [{ id: "second", name: "本机组" }];
const code = file("workspace", "source");
const oldPath = String.raw`D:\代码\项目\文档`;
const board = (id) => file("data", "boards", id, "board.json");
const make = () => {
  const projects = new ProjectStore();
  const runs = studio();
  const ctx = { projects, runs, groups, root, version: "2.7.0", boardPath: board };
  return { ...ctx, transfer: new ProjectTransfer(ctx) };
};
const archive = file("move.starweave");
test("offline project round trip remaps all IDs and attachments, preserves history and usage, excludes credentials and live state", async () => {
  const { projects, runs, transfer } = make();
  write(path.join(code, "文档"), "a\r\nb");
  write(path.join(code, ".env"), "API_KEY=fixture-api-key");
  write(path.join(code, "node_modules/index.js"), "private-test-file");
  const p = projects.create("样稿", code);
  projects.setPermission(p.id, "full");
  projects.setAllowRules(p.id, ["Bash(*)"], true);
  const unsafe = {
    sessionId: "old-sid",
    nativeBrief: { session: "old-sid" },
    leadSeen: {},
    leadUsage: {},
    claudeCost: {},
    leadSessions: {},
    triedGroups: ["old"],
    managedLead: "test",
    coordinator: true,
    taskFromSeq: 1,
    quotaPause: { owner: "old-token" },
  };
  const old = {
    id: "run-a",
    title: "正文",
    titleBy: "user",
    projectId: p.id,
    workdir: code,
    startedAt: 1,
    endedAt: 200,
    lastAt: 220,
    archivedAt: 230,
    options: { groupId: "away", permission: "full", allowOnce: ["Bash(*)"], paths: [{ path: "/private" }] },
    status: "interrupted",
    tokens: { claude: 500 },
    cachedTokens: { claude: 100 },
    missingUsage: { api: 1 },
    costUsd: 0.3,
    usageVersion: 2,
    ...unsafe,
  };
  const b = { ...old, id: "run-b", title: "图片", status: "done", options: { groupId: "second" } };
  const attachment = Buffer.from("89504e470d0a1a0a", "hex");
  write(file("attachments", old.id, "图.png"), attachment);
  for (const m of [old, b]) {
    write(file("runs", m.id, "meta.json"), m);
    write(file("runs", m.id, "raw.jsonl"), "old-login-test-token");
    write(file("runs", m.id, "sessions.json"), { id: "old-sid" });
    write(
      file("runs", m.id, "events.jsonl"),
      (m === old
        ? [
            {
              k: "user",
              text: oldPath,
              attachments: [
                { name: "图.png", size: 8, mime: "image/png", image: true, path: String.raw`D:\profile\attachments\run-a\图.png` },
              ],
            },
            { k: "init", sessionId: "old-sid", model: "claude", mcp: "" },
            { k: "delegate", who: "codex", id: "d1", task: "写文档" },
            { k: "note", from: b.id, to: old.id, text: "图片来了", fromTitle: b.title, kind: "note", mine: false },
            { k: "user", projectFrom: { id: b.id, title: "图片" }, text: "收到" },
            { k: "text", text: "已经写到第二章" },
            { k: "stderr", text: "Authorization: Bearer old-login-test-token" },
            { k: "tool_result", id: "key", preview: "API_KEY=fixture-api-key", isError: true },
          ]
        : [{ k: "text", text: "已完成" }]
      )
        .map((e, i) => JSON.stringify({ ...e, seq: i + 1, t: i + 7 }))
        .join("\n") + "\n"
    );
  }
  write(file("data", "apikeys.json"), { key: "fixture-api-key" });
  write(board(p.id), {
    conversations: {
      [old.id]: { title: "正文", status: "interrupted", planStep: "写第二章", goal: "完成", claims: [{ path: "x" }], waitingFor: {} },
    },
    notes: [{ id: "n", from: b.id, to: old.id, kind: "note", at: 123, text: "图片来了" }],
    readUpTo: {},
  });
  runs.registerTransfer([old, b]);
  const before = fs.readFileSync(file("runs", old.id, "events.jsonl"), "utf8");
  const view = await transfer.preview(p.id);
  assert.equal(view.attachmentBytes, 8);
  assert.equal(view.runs, 2);
  assert.equal(view.codeBytes, 4);
  assert.ok(view.optional.find((f) => f.path === ".env" && f.secret));
  await transfer.export(p.id, true, [], archive);
  assert.equal(fs.readFileSync(file("runs", old.id, "events.jsonl"), "utf8"), before);
  assert.equal(read(file("runs", old.id, "meta.json")).sessionId, "old-sid");
  const zip = await openPromise(archive);
  for await (const e of zip.eachEntry()) {
    const pieces = [];
    for await (const chunk of await zip.openReadStreamPromise(e)) pieces.push(chunk);
    assert.doesNotMatch(
      Buffer.concat(pieces).toString(),
      /old-sid|fixture-api-key|old-login-test-token|old-token|private-test-file|Bash\(\*\)/
    );
  }
  const info = await transfer.open(archive);
  assert.equal(info.missingGroups, 1);
  await assert.rejects(transfer.import(file("workspace", "one")), /工作组/);
  assert.equal(fs.existsSync(file("workspace", "one")), false);
  const first = await transfer.import(file("workspace", "one"), "second");
  await transfer.open(archive);
  fs.mkdirSync(file("workspace", "two"));
  const second = await transfer.import(file("workspace", "two"), "second");
  const again = file("again.starweave");
  await transfer.preview(first.id);
  await transfer.export(first.id, true, [], again);
  await transfer.open(again);
  const third = await transfer.import(file("workspace", "back"));
  const ids = new Set([old.id, b.id]);
  assert.equal(new Set([p, first, second, third].map((p) => p.id)).size, 4);
  for (const current of [first, second, third]) {
    assert.equal(current.permission, "whitelist");
    assert.equal(current.allowRules, undefined);
    assert.deepEqual(fs.readdirSync(current.folder), ["文档"]);
    assert.equal(fs.readFileSync(path.join(current.folder, "文档"), "utf8"), "a\r\nb");
    const metas = runs.list().filter((m) => m.projectId === current.id);
    const m = metas.find((m) => m.title === "正文"),
      other = metas.find((m) => m.title === "图片");
    assert.equal(m.status, "stopped");
    assert.equal(other.status, "done");
    for (const run of metas) {
      assert.ok(!ids.has(run.id));
      ids.add(run.id);
    }
    assert.equal(m.workdir, current.folder);
    assert.equal(m.options.permission, "whitelist");
    assert.equal(m.options.groupId, "second");
    assert.ok(!m.options.paths && !m.options.allowOnce);
    for (const key of Object.keys(unsafe)) assert.equal(m[key], undefined, key);
    for (const key of ["title", "lastAt", "archivedAt", "startedAt", "endedAt", "tokens", "cachedTokens", "missingUsage", "costUsd"])
      assert.deepEqual(m[key], old[key]);
    assert.equal(m.transfer.planStep, "写第二章");
    assert.equal(m.transfer.pending, true);
    assert.equal(m.transfer.digest.goal, oldPath);
    const rows = events(m.id);
    assert.equal(rows.at(-1).k, "transfer");
    assert.equal(rows[0].text, oldPath);
    assert.equal(rows[3].from, other.id);
    assert.equal(rows[3].to, m.id);
    assert.equal(rows[4].projectFrom.id, other.id);
    assert.equal(rows[5].text, "已经写到第二章");
    assert.equal(rows[0].attachments[0].path, file("attachments", m.id, "图.png"));
    assert.deepEqual(fs.readFileSync(rows[0].attachments[0].path), attachment);
    const local = read(board(current.id));
    assert.deepEqual(local.conversations[m.id].claims, []);
    assert.equal(local.conversations[m.id].waitingFor, undefined);
    assert.equal(local.notes[0].from, other.id);
    assert.equal(local.readUpTo[m.id], 123);
    assert.deepEqual(await runs.listActions(undefined, m.id), []);
  }
  assert.equal(studio().meta(runs.list().find((m) => m.projectId === first.id).id).projectId, first.id);
});
test("space, occupied target, failure and cancellation leave existing data alone, conversations-only import never touches code", async () => {
  const { projects, runs, transfer } = make();
  const old = projects.findByFolder(code);
  const n = projects.list().length;
  const folder = file("workspace", "existing");
  write(path.join(folder, "safe"), "do not overwrite");
  await transfer.open(archive);
  await assert.rejects(transfer.import(folder, "second"), /空文件夹/);
  const { statfs } = fs.promises;
  try {
    fs.promises.statfs = async () => ({ bavail: 0, bsize: 4096 });
    await assert.rejects(transfer.import(file("workspace", "low"), "second"), /空间不足/);
  } finally {
    fs.promises.statfs = statfs;
  }
  assert.equal(fs.existsSync(file("workspace", "low")), false);
  const backup = fs.readdirSync(file("runs"));
  const fail = projects.commitTransfer;
  try {
    projects.commitTransfer = () => {
      throw new Error("模拟登记失败");
    };
    await assert.rejects(transfer.import(file("workspace", "rollback"), "second"), /模拟登记失败/);
  } finally {
    projects.commitTransfer = fail;
  }
  assert.equal(fs.existsSync(file("workspace", "rollback")), false);
  assert.deepEqual(fs.readdirSync(file("runs")), backup);
  assert.equal(projects.list().length, n);
  let cancel;
  cancel = new ProjectTransfer({
    projects,
    runs,
    root,
    version: "2.7.0",
    groups,
    boardPath: board,
    progress: (p) => {
      if (p.label.includes("写入") && p.percent > 0) cancel.cancel();
    },
  });
  await cancel.open(archive);
  await assert.rejects(cancel.import(file("workspace", "cancel"), "second"), /取消/);
  assert.equal(fs.existsSync(file("workspace", "cancel")), false);
  assert.deepEqual(fs.readdirSync(file("runs")), backup);
  const small = file("no-code.starweave");
  await transfer.preview(old.id);
  await transfer.export(old.id, false, [], small);
  assert.equal((await transfer.open(small)).withCode, false);
  await assert.rejects(transfer.import(file("workspace", "missing"), "second"), /已有|不存在/);
  await transfer.import(folder, "second");
  assert.deepEqual(fs.readdirSync(folder), ["safe"]);
  assert.equal(fs.readFileSync(path.join(folder, "safe"), "utf8"), "do not overwrite");
});

test("a profile or a stored login cannot be used as source or target, even when aliased", async () => {
  const { projects, transfer } = make();
  const folder = file("logins", "codex");
  write(path.join(folder, "auth.json"), "private-login-token");
  const inside = projects.create("错误目录", folder);
  assert.match((await transfer.preview(inside.id)).codeError, /工作室自己的数据/);
  const out = file("private.starweave");
  await assert.rejects(transfer.export(inside.id, true, [], out), /工作室自己的数据/);
  assert.ok(!fs.existsSync(out));
  await transfer.open(archive);
  await assert.rejects(transfer.import(file("data", "private"), "second"), /工作室自己的数据/);
  assert.ok(!fs.existsSync(file("data", "private")));
  // The data folder itself, the folders Chromium keeps in it, and any parent.
  for (const [name, dir] of [["整个数据目录", root], ["浏览器", file("Local Storage", "leveldb")], ["上级", path.dirname(root)]]) {
    fs.mkdirSync(dir, { recursive: true });
    const p = projects.create(name, dir);
    const { codeError } = await transfer.preview(p.id);
    assert.match(codeError, /工作室自己的数据/);
    assert.match(codeError, /只带对话/);
    projects.remove(p.id);
  }
  if (process.platform !== "win32") {
    fs.symlinkSync(folder, file("alias"));
    await assert.rejects(transfer.import(file("alias", "private"), "second"), /工作室自己的数据/);
  }
});

test("a project folder created next to the app's own folders can be exported and imported", async () => {
  const { projects, transfer } = make();
  const folder = file("自动化脚本");
  write(path.join(folder, "main.py"), "print(1)");
  const p = projects.create("自动化脚本", folder);
  const view = await transfer.preview(p.id);
  assert.equal(view.codeError, undefined);
  assert.equal(view.codeBytes, 8);
  const out = file("sibling.starweave");
  await transfer.export(p.id, true, [], out);
  await transfer.open(out);
  const moved = await transfer.import(file("自动化脚本 2"), "second");
  assert.equal(fs.readFileSync(path.join(moved.folder, "main.py"), "utf8"), "print(1)");
});

test("cancelling after packaging starts removes partial outputs and releases the project", async () => {
  const { projects, runs } = make();
  const p = projects.findByFolder(code);
  const out = file("never.starweave");
  let transfer;
  const before = fs.readdirSync(root);
  transfer = new ProjectTransfer({
    projects,
    runs,
    root,
    version: "2.7.0",
    groups,
    boardPath: board,
    progress: (update) => {
      if (update.label === "正在打包" && update.percent > 0) transfer.cancel();
    },
  });
  await transfer.preview(p.id);
  await assert.rejects(transfer.export(p.id, true, [], out), /已取消/);
  assert.deepEqual(fs.readdirSync(root), before);
  assert.equal(runs.isTransferring(p.id), false);
});

test("import archives with foreign machine roots without rebasing paths in ordinary text", async () => {
  const { transfer, runs } = make();
  const { writeArchive } = await import(new URL("transferArchive.ts", main));
  for (const [tag, folder] of [
    ["win", String.raw`C:\Users\Alice\程序`],
    ["mac", "/Users/李明/桌面/程序"],
  ]) {
    const source = file("foreign-" + tag),
      text = "上次保存到 " + folder;
    write(source, JSON.stringify({ k: "user", seq: 1, t: 123, text }) + "\n");
    const pkg = file("foreign-" + tag + ".starweave");
    await writeArchive(
      pkg,
      "2.7.0",
      {
        name: "项目",
        folder,
        createdAt: 10,
        withCode: true,
        board: { notes: [], conversations: {} },
        runs: [
          { id: "foreign", title: "任务", startedAt: 123, options: { groupId: "second", permission: "full" }, status: "running" },
        ],
      },
      [{ source, path: "runs/foreign/events.jsonl", size: fs.statSync(source).size, mode: 420 }]
    );
    await transfer.open(pkg);
    const target = file("workspace", "to-" + tag);
    const p = await transfer.import(target);
    const run = runs.transferMetas(p.id)[0];
    assert.equal(run.transfer.from, folder);
    assert.equal(run.workdir, target);
    assert.equal(events(run.id)[0].text, text);
    assert.equal(run.status, "stopped");
  }
});

test("adding a conversation or attachment after preview requires a new inventory even without code", async () => {
  const { projects, transfer } = make();
  const p = projects.findByFolder(code);
  await transfer.preview(p.id);
  const late = file("attachments", "run-a", "late.txt");
  write(late, "not in preview");
  try {
    await assert.rejects(transfer.export(p.id, false, [], file("late.starweave")), /清单/);
  } finally {
    fs.unlinkSync(late);
  }
});

test("if a user puts a file in the target while importing, it survives and no project is published", async () => {
  const ctx = make();
  const dir = file("workspace", "race");
  fs.mkdirSync(dir);
  const keep = path.join(dir, "existing-file");
  const transfer = new ProjectTransfer({
    ...ctx,
    progress: (step) => {
      if (step.label.includes("写入")) write(keep, "new local file");
    },
  });
  await transfer.open(archive);
  await assert.rejects(transfer.import(dir, "second"), /空文件夹/);
  assert.deepEqual(fs.readdirSync(dir), ["existing-file"]);
  assert.equal(fs.readFileSync(keep, "utf8"), "new local file");
  assert.ok(!ctx.projects.findByFolder(dir));
});

test("a closed window cannot turn a committed transfer into a failed import", async () => {
  const { projects, runs, transfer } = make();
  const dir = file("workspace", "closing-window");
  await transfer.open(archive);
  projects.once("changed", () => { throw new Error("window closed"); });
  const p = await transfer.import(dir, "second");
  assert.equal(projects.findByFolder(dir).id, p.id);
  assert.equal(runs.transferMetas(p.id).length, 2);
  assert.equal(new ProjectStore().findByFolder(dir).id, p.id);
});

const row = (seq, e) => JSON.stringify({ seq, t: seq, ...e }) + "\n";
const conversation = (p, id, text, extra = {}) => {
  const m = { id, title: text, projectId: p.id, workdir: p.folder, startedAt: 1, lastAt: 5, status: "done", options: { groupId: "second" }, ...extra };
  write(file("runs", id, "meta.json"), m);
  write(file("runs", id, "events.jsonl"), row(1, { k: "user", text }) + row(2, { k: "text", text: "做到一半" }));
  return m;
};

test("a package that writes through its own links or outside the project is refused before anything is created", async () => {
  const { transfer } = make();
  const { writeArchive } = await import(new URL("transferArchive.ts", main));
  const payload = file("payload");
  write(payload, "evil");
  const n = { v: 0 };
  const pack = async (extra, paths = []) => {
    const pkg = file("evil-" + ++n.v + ".starweave");
    await writeArchive(pkg, "2.7.2", { name: "x", folder: "/x", createdAt: 1, withCode: true, runs: [], board: {}, ...extra },
      paths.map((name) => ({ source: payload, path: name, size: 4, mode: 0o644 })), { format: 2 });
    return pkg;
  };
  for (const [extra, paths] of [
    [{ links: [{ path: "a", target: "../../outside" }] }],
    [{ links: [{ path: "a", target: "/etc" }] }],
    [{ links: [{ path: "a", target: "b" }] }, ["code/a/hook"]],
    [{ links: [{ path: "a", target: "b" }, { path: "A", target: "c" }] }],
    [{ links: [null] }],
    [{ links: "a" }],
    [{ repos: [{ path: "../x", git: {} }] }],
    [{ repos: [] }, ["repos/0.bundle"]],
    [{ withCode: false, links: [] }],
  ]) await assert.rejects(transfer.open(await pack(extra, paths)), undefined, JSON.stringify(extra));
});

test("a project can be pointed to where its folder went, or be copied to a better place", async () => {
  const { projects, runs, transfer } = make();
  const folder = file("数据迁移");
  write(path.join(folder, "main.py"), "print(1)");
  write(path.join(folder, "lib/util.py"), "x");
  if (process.platform !== "win32") fs.symlinkSync("main.py", path.join(folder, "entry"));
  const p = projects.create("数据迁移", folder);
  projects.setPermission(p.id, "full");
  const metas = [
    conversation(p, "move-a", "迁移旧库", { sessionId: "sid", leadSessions: { codex: "t" }, turnLead: "codex", tokens: { codex: 5 } }),
    conversation(p, "move-b", "被打断的", { status: "interrupted", archivedAt: 9 }),
    conversation(p, "move-c", "别处的", { workdir: file("workspace", "legacy") }),
  ];
  runs.registerTransfer(metas);
  write(board(p.id), { conversations: { "move-a": { planStep: "写回滚脚本" } } });

  // An empty folder takes the files, a folder with other things in it gets a new one inside.
  const empty = file("workspace", "空"), shelf = file("workspace", "书架");
  fs.mkdirSync(empty);
  write(path.join(empty, ".DS_Store"), "");
  write(path.join(shelf, "别的项目", "a"), "a");
  assert.deepEqual(await transfer.folderChoices(p.id, empty), [{ folder: empty, copy: true }, { folder: empty, copy: false }]);
  const target = path.join(shelf, "数据迁移");
  assert.deepEqual(await transfer.folderChoices(p.id, shelf), [{ folder: target, copy: true }, { folder: shelf, copy: false }]);
  assert.deepEqual(await transfer.folderChoices(p.id, path.join(folder, "lib")), [{ folder: path.join(folder, "lib"), copy: false }]);
  await assert.rejects(transfer.folderChoices(p.id, folder), /就是现在/);
  await assert.rejects(transfer.folderChoices(p.id, file("logins")), /工作室自己的数据/);
  await assert.rejects(transfer.folderChoices(p.id, code), /已经属于/);

  await transfer.relocate(p.id, { folder: target, copy: true });
  assert.equal(projects.get(p.id).folder, target);
  assert.equal(new ProjectStore().get(p.id).folder, target);
  assert.equal(projects.get(p.id).permission, "full");
  for (const dir of [folder, target]) {
    assert.equal(fs.readFileSync(path.join(dir, "main.py"), "utf8"), "print(1)");
    assert.equal(fs.readFileSync(path.join(dir, "lib/util.py"), "utf8"), "x");
  }
  if (process.platform !== "win32") assert.equal(fs.readlinkSync(path.join(target, "entry")), "main.py");
  assert.deepEqual(fs.readdirSync(shelf).sort(), ["别的项目", "数据迁移"].sort());
  const a = read(file("runs", "move-a", "meta.json"));
  assert.equal(a.workdir, target);
  assert.equal(a.sessionId, undefined);
  assert.equal(a.leadSessions, undefined);
  assert.deepEqual([a.tokens, a.lastAt, a.status], [{ codex: 5 }, 5, "done"]);
  assert.deepEqual([a.transfer.moved, a.transfer.from, a.transfer.planStep, a.transfer.digest.goal], [true, folder, "写回滚脚本", "迁移旧库"]);
  assert.deepEqual(events("move-a").slice(-2).map((e) => e.k), ["transfer", "notice"]);
  assert.deepEqual([runs.meta("move-b").status, runs.meta("move-b").archivedAt], ["stopped", 9]);
  assert.equal(runs.meta("move-c").workdir, file("workspace", "legacy"));

  // Moved in Finder: only the entry is wrong, and the files are recognised.
  const finder = file("workspace", "搬走了");
  fs.renameSync(target, finder);
  assert.match((await transfer.preview(p.id)).codeError, /重新指定/);
  assert.deepEqual(await transfer.folderChoices(p.id, finder), [{ folder: finder, copy: false }]);
  await transfer.relocate(p.id, { folder: finder, copy: false });
  assert.equal(runs.meta("move-a").workdir, finder);
  assert.equal((await transfer.preview(p.id)).codeError, undefined);

  // The lead works in the new folder and starts a session of its own, told about the old one.
  const text = "继续";
  await runs.send("move-a", text);
  const call = calls.at(-1);
  assert.ok(call.input.includes("[换文件夹接续说明]") && call.input.includes(finder) && call.input.includes("写回滚脚本"));
  assert.ok(!call.args.includes("--resume"));
  finish(call);
  await assert.rejects(transfer.folderChoices(p.id, "relative"), /请选择/);
});

test("a change of folder that fails or is cancelled leaves the project where it was", async () => {
  const { projects, runs } = make();
  const folder = file("留在原地");
  for (let i = 0; i < 20; i++) write(path.join(folder, "f" + i), String(i));
  const p = projects.create("留在原地", folder);
  const metas = [conversation(p, "stay-a", "一"), conversation(p, "stay-b", "二")];
  runs.registerTransfer(metas);
  const target = file("workspace", "去不了");
  let transfer;
  transfer = new ProjectTransfer({ projects, runs, root, version: "2.7.2", groups, boardPath: board, progress: (step) => {
    if (step.label === "正在复制文件") transfer.cancel();
  } });
  await assert.rejects(transfer.relocate(p.id, { folder: target, copy: true }), /已取消/);
  assert.ok(!fs.existsSync(target));
  transfer = new ProjectTransfer({ projects, runs, root, version: "2.7.2", groups, boardPath: board });
  const { relocate } = runs;
  runs.relocate = (id, ...rest) => { if (id === "stay-a") throw new Error("磁盘写不进去"); return relocate.call(runs, id, ...rest); };
  fs.mkdirSync(target);
  await assert.rejects(transfer.relocate(p.id, { folder: target, copy: true }), /磁盘写不进去/);
  delete runs.relocate;
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(new ProjectStore().get(p.id).folder, folder);
  for (const m of metas) assert.equal(read(file("runs", m.id, "meta.json")).workdir, folder);
  write(path.join(target, "mine"), "keep");
  await assert.rejects(transfer.relocate(p.id, { folder: target, copy: true }), /空文件夹/);
  assert.deepEqual(fs.readdirSync(target), ["mine"]);
  assert.deepEqual(fs.readdirSync(file("workspace")).filter((n) => n.startsWith(".starweave")), []);
  const unlock = runs.lockTransfer(p.id);
  await assert.rejects(transfer.relocate(p.id, { folder: target, copy: false }), /更改文件夹/);
  unlock();
  assert.equal(runs.isTransferring(p.id), false);
});

test("a device snapshot uses the chosen target, includes archived files, and refuses missing attachments or unreadable events", async () => {
  const ctx = make();
  const folder = file("workspace", "device-source");
  write(path.join(folder, "package.json"), "{}");
  write(path.join(folder, "addon.node"), "native");
  write(path.join(folder, "node_modules/a"), "ignored");
  const project = ctx.projects.create("设备完整性", folder);
  const m = { id: "device-source-archived", title: "归档", status: "done", startedAt: 123, archivedAt: 456,
    options: { groupId: "old" }, projectId: project.id, workdir: folder };
  const history = file("runs", m.id, "events.jsonl");
  const attachment = file("attachments", m.id, "旧文件.png");
  const record = { k: "user", seq: 1, t: 123, text: "附件", attachments: [{ path: attachment, name: "旧文件.png", size: 3 }] };
  write(history, record);
  ctx.runs.registerTransfer([m]);
  const transfer = new ProjectTransfer({ ...ctx, target: {
    source: { platform: "darwin", arch: "arm64", git: true }, receiver: { platform: "win32", arch: "x64", git: true },
  } });
  const out = file("snapshot.starweave");
  let preview = await transfer.preview(project.id);
  assert.ok(preview.optional.some(f => f.path === "addon.node"));
  await assert.rejects(transfer.export(project.id, true, [], out), /附件/);
  write(attachment, "abc");
  write(history, JSON.stringify(record) + "\n{broken\n");
  await transfer.preview(project.id);
  await assert.rejects(transfer.export(project.id, true, [], out), /记录|对话/);
  write(history, record);
  preview = await transfer.preview(project.id);
  assert.equal(preview.attachments, 1);
  assert.equal(preview.runs, 1);
  await transfer.export(project.id, true, [], out);
  const summary = transfer.deviceSummary();
  assert.equal(summary.attachments, 1);
  assert.equal(summary.runs, 1);
  assert.deepEqual(summary.tools, ["node"]);
  assert.equal(summary.omitted, 2, "count each native or generated path once");
  const incoming = ctx.transfer;
  await incoming.open(out);
  const dest = file("workspace", "device-dest");
  const targetId = "p" + crypto.randomUUID();
  await assert.rejects(incoming.import(dest, "second", { projectId: targetId, beforePublish() { throw new Error("账号已切换"); } }), /账号已切换/);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(ctx.projects.get(targetId), undefined);
  await assert.rejects(incoming.import(dest, "second", { projectId: targetId,
    async beforePublish() { await Promise.resolve(); throw new Error("设备已撤销"); },
  }), /设备已撤销/);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(ctx.projects.get(targetId), undefined);
  await incoming.import(dest, "second", { projectId: targetId, beforePublish() {} });
  assert.equal(ctx.projects.get(targetId).folder, dest);
  const [run] = ctx.runs.transferMetas(targetId);
  assert.equal(run.archivedAt, m.archivedAt);
  const [user] = events(run.id);
  assert.equal(fs.readFileSync(user.attachments[0].path, "utf8"), "abc");
  assert.equal(fs.existsSync(path.join(dest, "addon.node")), false);
  assert.equal(fs.existsSync(path.join(dest, "package.json")), true);
});

test("the sender keeps Xcode sources but does not offer an unusable Windows snapshot with deeply nested hidden DerivedData", {
  skip: process.platform === "win32",
}, async () => {
  const ctx = make(), folder = file("workspace", "derived");
  const cache = "ios-agent/.derivedData/";
  const log = cache + "Logs/Test/" + "session-data/".repeat(22) + "test.log";
  write(path.join(folder, log), "generated");
  write(path.join(folder, "ios-agent/main.swift"), "source");
  const p = ctx.projects.create("长路径", folder);
  const transfer = new ProjectTransfer({ ...ctx, target: {
    source: { platform: "darwin", arch: "arm64", git: true }, receiver: { platform: "win32", arch: "x64", git: true },
  } });
  const out = file("derived.starweave");
  const view = await transfer.preview(p.id);
  assert.equal(view.codeError, undefined);
  assert.deepEqual(view.optional.map(f => f.path), [cache]);
  await assert.rejects(transfer.export(p.id, true, [cache], out), /路径过长.*test\.log/);
  assert.equal(fs.existsSync(out), false);
  await transfer.export(p.id, true, [], out);
  assert.equal(transfer.deviceSummary().longestPath, "ios-agent/main.swift".length);
  await transfer.open(out);
  const dest = file("workspace", "derived-copy");
  await transfer.import(dest, "second");
  assert.equal(fs.readFileSync(path.join(dest, "ios-agent/main.swift"), "utf8"), "source");
  assert.equal(fs.existsSync(path.join(dest, cache)), false);
  assert.equal(fs.readFileSync(path.join(folder, log), "utf8"), "generated");
});

test("Windows delivery shortens a long attachment path without changing the displayed name, extension, bytes or references", async () => {
  const ctx = make();
  const folder = file("workspace", "device-long");
  fs.mkdirSync(folder, { recursive: true });
  const p = ctx.projects.create("长附件", folder);
  const m = { id: "rw", title: "文件", status: "done", startedAt: 1, projectId: p.id, workdir: folder, options: {} };
  const name = "a".repeat(106) + ".png";
  const original = file("attachments", m.id, name);
  write(original, "example");
  write(file("runs", m.id, "events.jsonl"), { k: "user", seq: 1, t: 2, text: "图", attachments: [{ name, path: original, size: 7, image: true }] });
  ctx.runs.registerTransfer([m]);
  const transfer = new ProjectTransfer({ ...ctx, target: {
    source: { platform: "darwin", arch: "arm64", git: true }, receiver: { platform: "win32", arch: "x64", git: true },
  } });
  const out = file("short-name.starweave");
  await transfer.preview(p.id);
  await transfer.export(p.id, true, [], out);
  await transfer.open(out);
  const imported = await transfer.import(file("workspace", "device-long-copy"), "second");
  const [run] = ctx.runs.transferMetas(imported.id);
  const [image] = events(run.id)[0].attachments;
  assert.ok(path.basename(image.path).length < 80);
  assert.equal(path.extname(image.path), ".png");
  assert.equal(image.name, name);
  assert.equal(fs.readFileSync(image.path, "utf8"), "example");
});

test("project transfer caches respect account boundaries and logout removes temporary packages but preserves local version links", async () => {
  const { HandoffStore } = await import(new URL("handoffStore.ts", main));
  const a = new HandoffStore(file("private", "account-a")), b = new HandoffStore(file("private", "account-b"));
  const link = { localId: "local", projectId: crypto.randomUUID(), revision: 1 };
  a.link(link);
  assert.deepEqual(b.links(), []);
  const id = crypto.randomUUID(), other = crypto.randomUUID();
  const alive = a.prepare(id), ended = a.prepare(other), theirs = b.prepare(id);
  for (const name of [alive, ended, theirs]) write(name, "private");
  a.prune({ projects: [{ id: link.projectId }], jobs: [{ id, status: "sending" }] });
  assert.equal(fs.existsSync(ended), false);
  assert.equal(fs.existsSync(alive), true);
  assert.throws(() => a.remove("../other"));
  a.clearSessions();
  assert.equal(fs.existsSync(alive), false);
  assert.equal(fs.existsSync(theirs), true);
  assert.deepEqual(a.links(), [link]);
  a.prune({ projects: [], jobs: [] });
  assert.deepEqual(a.links(), []);
});
