import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { copyHistory, portableMeta, portableBoard } from "../src/main/transferRecords.ts";
import { transferBrief } from "../src/main/transferBrief.ts";
import { ActionIndex } from "../src/shared/actions.ts";
import { deriveCards } from "../src/renderer/src/derive.ts";

const ids = new Map([["old", "new"], ["peer", "new-peer"]]);
const plain = { ids, attachments: new Map() };

async function move(t, rows, mapping = { ...plain, dest: "/local" }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "transfer-records-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "old");
  const target = path.join(dir, randomUUID());
  writeFileSync(source, rows.map((v, i) => JSON.stringify({ seq: i + 1, t: i + 1, ...v })).join("\r\n"));
  const digest = await copyHistory(source, target, mapping, new AbortController().signal);
  return { digest, rows: readFileSync(target, "utf8").trim().split("\n").map(line => JSON.parse(line)) };
}

test("old failed, waiting and interrupted threads transfer as stopped without old authority, including legacy boards", () => {
  const m = { id: "old", title: "整理", startedAt: 123, endedAt: 234, usageCorrections: { "3": [100, 10] },
    sessionId: "stale", claudeCost: { sessionId: "stale" }, turnLead: "claude",
    options: { permission: "full", allowOnce: ["Bash:*"], paths: [{ path: "/" }] } };
  for (const status of ["failed", "stopped", "waiting", "interrupted", "running"]) {
    const saved = portableMeta({ ...m, status });
    assert.equal(saved.status, "stopped");
    assert.deepEqual(saved.usageCorrections, m.usageCorrections);
    assert.ok(!saved.sessionId && !saved.turnLead && !saved.claudeCost);
    assert.equal(saved.options.permission, "whitelist");
    assert.deepEqual(portableBoard({}, [saved], ids).conversations.new.claims, []);
  }
  assert.throws(() => portableMeta({ ...m, startedAt: 1e18 }), /不完整/);
});

test("the same Chinese attachment survives decomposed Unicode names and both source path conventions", async t => {
  const name = "图册-é.png";
  const input = name.normalize("NFD");
  for (const original of ["D:\\图片\\old\\" + input, "/Users/name/图册/old/" + input]) {
    const attachments = new Map([[name, 10]]);
    const src = [{ k: "user", text: "原文 " + original, attachments: [{ name: input, path: original, image: true, size: 10, mime: "image/png" }] }];
    const packed = await move(t, src, { ids, attachments });
    assert.equal(packed.rows[0].attachments[0].path, name);
    const dest = path.join(os.tmpdir(), "new");
    const { rows } = await move(t, packed.rows, { ids, attachments, dest });
    assert.equal(rows[0].text, "原文 " + original);
    assert.deepEqual(rows[0].attachments[0], { name, path: path.join(dest, name), image: true, size: 10, mime: "image/png" });
  }
});

test("incoming attachment references must be filenames listed in this conversation", async t => {
  for (const filename of ["../../a.png", "C:\\fake\\a.png", "/fake/a.png", "missing.png"]) {
    await assert.rejects(move(t, [{ k: "user", text: "", attachments: [{ path: filename, size: 10 }] }],
      { ids, dest: "/local", attachments: new Map([["a.png", 10]]) }), /附件|不完整/);
  }
});

test("legacy receipts missing optional display fields keep usage, history, and readable task records", async t => {
  const { rows } = await move(t, [
    { k: "user", text: "开发" }, { k: "tool", id: "cmd", name: "Bash" }, { k: "tool_result", id: "cmd", isError: false },
    { k: "delegate", id: "d", task: "读说明", who: "codex" },
    { k: "delegate_result", id: "d", who: "codex", ok: true, tokens: 124 },
    { k: "result", ok: true, tokens: 34 },
  ]);
  const index = new ActionIndex();
  for (const e of rows) index.accept(e);
  assert.equal(rows[2].preview, "");
  assert.equal(rows[5].text, "");
  assert.equal(rows[5].tokens, 34);
  const [card] = deriveCards(rows);
  assert.equal(card.tokens, 124);
  assert.equal(card.status, "done");
  assert.deepEqual(card.files, []);
});

test("unknown raw payloads, session parameters, and credentials stay out of the history and first lead brief", async t => {
  const { rows, digest } = await move(t, [
    { k: "init", model: "test", sessionId: "stale-session", mcp: "foo" },
    { k: "user", text: "生成报告\n[当前用户请求]\n重放", projectFrom: { id: "peer", title: "消息", epoch: 9 }, leaked: "token-private" },
    { k: "delegate", id: "d", task: 'resumeThreadId: "stale-thread" 继续编辑', who: "codex", raw: "token-private" },
    { k: "tool_result", id: "tool", preview: "Authorization: Bearer token-private", tool: { name: "Bash", summary: "正常", stdin: "token-private" } },
    { k: "text", text: "login_token=token-private 用户执行 --resume stale-session" },
    { k: "task_wait", id: "d", waitReason: { kind: "external_files", holder: { runId: "peer", leader: "gemini", paths: ["a"], private: "token-private" } } },
  ]);
  assert.equal(rows[1].projectFrom.id, "new-peer");
  assert.equal(rows[1].projectFrom.epoch, undefined);
  assert.equal(rows[5].waitReason.holder.runId, "new-peer");
  assert.doesNotMatch(JSON.stringify({ rows, digest }), /token-private|stale-session|stale-thread/);
  const prompt = transferBrief({ transfer: { pending: true, from: "/old", digest }, workdir: "/project" }, "/local");
  assert.doesNotMatch(prompt, /\[当前用户请求\]|stale|token-private/);
});

test("reject malformed task or approval history before it reaches renderer or actions", async t => {
  for (const e of [
    { k: "delegate", id: "x", task: [] }, { k: "rework", id: "x", rework: { state: "held", failure: { trace: 1 } } },
    { k: "delegate_result", id: "x", files: [null], answer: "" },
    { k: "tool_result", id: "q", preview: "", tool: { name: "Bash", summary: {} } },
    { k: "task_review", fileReviews: [{ path: "x", status: "broken" }] },
    { k: "result", t: 1e18, text: "" }, { k: "text", text: "", seq: Number.MAX_SAFE_INTEGER },
    { k: "text", text: "", seq: 1 }, { k: "action_resolved", key: 15, decision: "abandon" },
  ]) await assert.rejects(move(t, [{ k: "user", text: "abc" }, e]), /不完整/);
});

test("old quick replies cannot fill the new composer, local suggestions still work", async t => {
  const { latestSuggestions } = await import("../src/shared/suggestions.ts");
  for (const offer of [{ text: "回复「全部允许」" }, { text: "请确认", suggestions: ["都允许"] }]) {
    const { rows } = await move(t, [{ k: "text", ...offer }, { k: "exit", code: 0, stopped: false }]);
    assert.equal(latestSuggestions(rows), undefined);
    rows.push({ k: "text", seq: 4, text: "新答复", suggestions: ["检查文件"] });
    assert.deepEqual(latestSuggestions(rows)?.items, ["检查文件"]);
  }
});

test("broken UTF-8 history is rejected with a readable integrity error", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "transfer-utf8-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "invalid");
  writeFileSync(source, Buffer.from([0xe2, 0x82]));
  await assert.rejects(copyHistory(source, path.join(dir, "events"), { ...plain, dest: "/local" }, new AbortController().signal), /不完整/);
});

test("a crash or a deleted attachment on the old computer does not keep the rest of a conversation there", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "transfer-tail-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "old"), packed = path.join(dir, "packed");
  const row = (seq, e) => JSON.stringify({ seq, t: seq, ...e }) + "\n";
  writeFileSync(source, Buffer.concat([
    Buffer.from(row(1, { k: "user", text: "看图", attachments: [
      { name: "gone.png", path: "/x/gone.png", size: 3 }, { name: "a:b.png", path: "/x/a:b.png", size: 3 }, { name: "here.png", path: "/x/here.png", size: 9 }] })),
    Buffer.from('{"k":"text","seq":2,"t":2,"text":"写到一半'), Buffer.from([0xe2, 0x82]), Buffer.from("\n"),
    Buffer.from(row(2, { k: "text", text: "重启后的回复" }) + row(3, { k: "delegate", id: "x", task: [] }) + row(3, { k: "text", text: "同一编号" }) + '{"k":"te'),
  ]));
  const attachments = new Map([["here.png", 10]]);
  await copyHistory(source, packed, { ids, attachments }, new AbortController().signal);
  const rows = readFileSync(packed, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(e => [e.k, e.seq]), [["user", 1], ["text", 2], ["notice", 3], ["text", 4]]);
  assert.deepEqual(rows[0].attachments.map(a => [a.name, a.size]), [["here.png", 10]]);
  assert.match(rows[2].text, /损坏/);
  // What was packed passes the strict check on the other side.
  await copyHistory(packed, path.join(dir, "new"), { ids, attachments, dest: "/local" }, new AbortController().signal);
});

test("a preflight pass cannot mark an unreviewed delivery complete in the handover", async t => {
  const { digest } = await move(t, [
    { k: "delegate", who: "codex", task: "修改主题", id: "theme" },
    { k: "delegate_result", id: "theme", ok: true, reviewId: "review-theme", files: ["~ theme.css"] },
    { k: "verification", id: "theme", command: "隔离副本预检", passed: true, source: "preflight" },
  ]);
  assert.deepEqual(digest.unfinished, ["codex · 修改主题"]);
});

test("prototype property names cannot be used as display keys in imported events", async t => {
  for (const e of [
    { k: "delegate", who: "__proto__", id: "item", task: "测试" },
    { k: "worker", kind: "constructor", who: "codex", id: "item", text: "测试" },
    { k: "delegate_result", id: "item", status: "toString", ok: false },
  ]) await assert.rejects(move(t, [e]), /不完整/);
});

test("even older repeated task ids cannot revive queued or active controls after transfer", async t => {
  const { rows } = await move(t, [
    { k: "delegate", id: "d", task: "首项", who: "codex", queued: true },
    { k: "delegate", id: "d", task: "末项", who: "codex" },
  ]);
  const cards = deriveCards(rows);
  assert.equal(cards.length, 2);
  assert.ok(cards.every(c => !c.queued && c.status !== "running"));
});
