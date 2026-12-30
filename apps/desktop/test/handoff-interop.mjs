// Runs on three separate hosts. Only synthetic .starweave files and their
// non-secret manifests cross runners. The account relay is tested separately.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git, make, write } from "./transfer-fixture.mjs";

const stage = process.env.STUDIO_INTEROP_STAGE;
const handoff = path.resolve(process.env.STUDIO_INTEROP_DIR || "handoff-interop");
const mac = { platform: "darwin", arch: process.env.STUDIO_INTEROP_MAC_ARCH || "arm64", git: true };
const pc = { platform: "win32", arch: "x64", git: true };
const title = "星环 · 跨设备";
const long = "附件-" + "example-".repeat(13) + ".png";
const examples = [
  { title: "归档", name: long, content: Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(131072, 57)]) },
  { title: "工作中", name: "原始数据.bin", content: Buffer.from([0, 1, 10, 13, 255]) },
];
const text = f => fs.readFileSync(f, "utf8");
const digest = f => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const at = (folder, machine) => path.join(folder, "prebuilds", machine.platform + "-" + machine.arch, "module.node");

function seed({ file, runs, projects }) {
  const folder = file("草稿");
  write(path.join(folder, "main.txt"), "committed");
  write(path.join(folder, "代码", "数据.txt"), "第一行\r\n第二行\r\n");
  const repo = git(folder);
  repo("init", "-q", "-b", "main");
  repo("config", "core.autocrlf", "false");
  repo("add", ".");
  repo("commit", "-qm", "local");
  repo("tag", "before");
  write(path.join(folder, "main.txt"), "staged");
  repo("add", "main.txt");
  write(path.join(folder, "main.txt"), "working");
  write(path.join(folder, ".env"), "example");
  write(path.join(folder, "ios/.derivedData/Logs", "run-output/".repeat(28), "test.log"), "Mac cache");
  write(at(folder, pc), "windows");
  write(at(folder, mac), "mac");
  if (process.platform !== "win32") fs.symlinkSync("main.txt", path.join(folder, "current"));
  const p = projects.create(title, folder);
  for (const [i, e] of examples.entries()) {
    const id = "thread" + i;
    const a = file("attachments", id, e.name);
    write(a, e.content);
    write(file("runs", id, "events.jsonl"), JSON.stringify({ k: "user", text: e.title, seq: 1, t: 5,
      attachments: [{ name: e.name, path: a, size: e.content.length, image: i === 0 }] }) + "\n");
    runs.registerTransfer([{ id, title: e.title, projectId: p.id, workdir: folder,
      startedAt: 4, endedAt: 6, ...(i ? {} : { archivedAt: 7 }), status: "done", options: { groupId: "second" } }]);
  }
  return p;
}

async function send({ transfer }, p, to) {
  const preview = await transfer.preview(p.id);
  assert.equal(preview.codeError, undefined);
  assert.equal(preview.runs, 2);
  assert.equal(preview.attachments, 2);
  assert.ok(preview.optional.some(f => f.path.endsWith("module.node")));
  if (to === "windows") assert.ok(preview.optional.some(f => f.path === "ios/.derivedData/"));
  const dest = path.join(handoff, to);
  fs.mkdirSync(dest, { recursive: true });
  const out = path.join(dest, "snapshot.starweave");
  await transfer.export(p.id, true, [], out);
  write(path.join(dest, "summary.json"), { sha256: digest(out), ...transfer.deviceSummary() });
}

async function receive({ file, transfer, runs }, to) {
  const dir = path.join(handoff, to), archive = path.join(dir, "snapshot.starweave");
  const { sha256, ...summary } = JSON.parse(text(path.join(dir, "summary.json")));
  assert.equal(digest(archive), sha256);
  const view = await transfer.open(archive);
  assert.equal(view.name, title);
  for (const field of ["git", "runs", "attachments", "localBytes", "workBytes", "links", "withCode"])
    assert.equal(transfer.deviceSummary()[field], summary[field], field);
  const p = await transfer.import(file("新项目"), "second");
  const repo = git(p.folder);
  assert.equal(repo("rev-parse", "HEAD"), repo("rev-parse", "before"));
  assert.equal(repo("show", "HEAD:main.txt"), "committed");
  assert.equal(repo("show", ":main.txt"), "staged");
  assert.equal(text(path.join(p.folder, "main.txt")), "working");
  assert.equal(text(path.join(p.folder, "代码", "数据.txt")), "第一行\r\n第二行\r\n");
  for (const n of ["current", ".env", "ios/.derivedData"]) assert.ok(!fs.existsSync(path.join(p.folder, n)));
  const returning = to === "mac";
  assert.equal(text(at(p.folder, returning ? mac : pc)), returning ? "mac" : "windows");
  assert.ok(!fs.existsSync(at(p.folder, returning ? pc : mac)));
  if (returning) assert.equal(text(path.join(p.folder, "已在新设备修改.md")), "Windows");
  const metas = runs.transferMetas(p.id);
  assert.equal(metas.length, 2);
  for (const [i, e] of examples.entries()) {
    const run = metas.find(m => m.title === e.title);
    assert.equal(!!run.archivedAt, i === 0);
    const msg = JSON.parse(text(file("runs", run.id, "events.jsonl")).split("\n")[0]);
    const [a] = msg.attachments;
    assert.equal(msg.text, e.title);
    assert.equal(a.name, e.name);
    assert.equal(path.dirname(a.path), file("attachments", run.id));
    assert.deepEqual(fs.readFileSync(a.path), e.content);
  }
  return p;
}

test("transfer a macOS snapshot to Windows x64, edit it there and send it back", async t => {
  assert.ok(["send", "reply", "check"].includes(stage), "set STUDIO_INTEROP_STAGE to send, reply or check");
  if (process.env.GITHUB_ACTIONS) {
    const host = stage === "reply" ? pc : mac;
    assert.equal(process.platform, host.platform);
    assert.equal(process.arch, host.arch);
  }
  const ctx = make(t, stage === "reply" ? { source: pc, receiver: mac } : { source: mac, receiver: pc });
  t.diagnostic(stage + " on " + process.platform + " " + process.arch);
  if (stage === "send") return send(ctx, seed(ctx), "windows");
  if (stage === "check") { await receive(ctx, "mac"); return; }
  const p = await receive(ctx, "windows");
  write(path.join(p.folder, "已在新设备修改.md"), "Windows");
  write(at(p.folder, mac), "mac");
  await send(ctx, p, "mac");
});
