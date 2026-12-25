import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readHistoryPage, readWork, reverseHistory } from "../src/main/history.ts";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-page-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "events.jsonl");
}
const row = (seq, text = "中文🍋") => ({ seq, t: seq, k: "text", text });

test("backward pages retain every complete record once across UTF-8 boundaries and appends", async (t) => {
  const file = fixture(t);
  const rows = Array.from({ length: 1009 }, (_, i) => row(i + 1, "多字节🍋".repeat(i === 752 ? 16000 : 8)));
  const lines = rows.map((e, i) => (i % 100 ? "" : "{bad\n\n") + JSON.stringify(e));
  fs.writeFileSync(file, lines.join("\r\n") + "\n" + '{"k":"text","seq":');
  let { events, olderCursor } = await readHistoryPage(file);
  assert.ok(olderCursor > 0);
  assert.ok(events.length <= 240 && events.length > 0);
  assert.equal(events.at(-1).seq, rows.length);
  fs.appendFileSync(file, "\n" + JSON.stringify(row(1010)));
  while (olderCursor !== undefined) {
    const page = await readHistoryPage(file, olderCursor);
    assert.ok(page.olderCursor === undefined || page.olderCursor < olderCursor);
    events = [...page.events, ...events];
    olderCursor = page.olderCursor;
  }
  assert.deepEqual(events, rows);
  assert.deepEqual([...reverseHistory(file)].reverse(), [...rows, row(1010)]);
});

test("a single very large record is never split, the next page can still be read", async (t) => {
  const file = fixture(t);
  const rows = [row(1), row(2, "🍋".repeat(280000)), row(3)];
  fs.writeFileSync(file, rows.map((e) => JSON.stringify(e)).join("\n"));
  const tail = await readHistoryPage(file);
  assert.deepEqual(tail.events, [rows[2]]);
  const middle = await readHistoryPage(file, tail.olderCursor);
  assert.deepEqual(middle.events, [rows[1]]);
  const start = await readHistoryPage(file, middle.olderCursor);
  assert.deepEqual(start.events, [rows[0]]);
  assert.equal(start.olderCursor, undefined);
});

test("missing or damaged log and invalid or stale cursors are handled explicitly", async (t) => {
  const file = fixture(t);
  assert.deepEqual((await readHistoryPage(file)).events, []);
  assert.deepEqual([...reverseHistory(file)], []);
  fs.writeFileSync(file, '\n{}\nnull\n{"seq":42');
  assert.deepEqual((await readHistoryPage(file)).events, []);
  for (const before of [-1, 0.125, NaN, 99999, 2]) await assert.rejects(readHistoryPage(file, before), /重新/);
  assert.deepEqual((await readHistoryPage(file, 0)).events, []);
});

test("the work before a page is complete, without the words around it", async (t) => {
  const file = fixture(t);
  const id = "d1";
  const work = [{ k: "delegate", id, task: "多字节🍋" }, { k: "worker", id, text: "npm test" }, { k: "delegate_result", id, ok: true }, { k: "verdict", id, pass: true }];
  const rows = Array.from({ length: 900 }, (_, i) => (i % 9 < 4 ? { ...work[i % 9], seq: i + 1, t: i } : row(i + 1)));
  fs.writeFileSync(file, "{bad\n" + rows.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const page = await readHistoryPage(file);
  const before = await readWork(file, page.olderCursor);
  assert.deepEqual([...before, ...page.events.filter((e) => e.k !== "text")], rows.filter((e) => e.k !== "text"));
  assert.ok(before.length > 100 && before.at(-1).seq < page.events[0].seq);
});

test("prefer complete turns with a bounded page even when the newest turn is long", async (t) => {
  const file = fixture(t);
  const events = Array.from({ length: 600 }, (_, seq) => (seq % 60 === 59 ? { seq, k: "exit", code: 0 } : { ...row(seq), k: seq % 60 ? "text" : "user" }));
  fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const page = await readHistoryPage(file);
  assert.equal(page.events[0].k, "user");
  assert.ok(page.events.length >= 120 && page.events.length <= 240);
  fs.appendFileSync(file, Array.from({ length: 303 }, (_, i) => JSON.stringify(row(i + 600))).join("\n"));
  const tail = await readHistoryPage(file);
  assert.equal(tail.events.length, 240);
  assert.equal(tail.events.at(-1).seq, 902);
});
