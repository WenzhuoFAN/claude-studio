// Optional measurements, not timing thresholds. Keep disk I/O local and stub every CLI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import fs from "node:fs";
import path from "node:path";
import { calls, studio, project, finish, opts, main } from "./run-fixture.mjs";
import { deriveCards, deriveTasks, dispatchUsage } from "../src/renderer/src/derive.ts";

test("derive task cards", () => {
  for (let n of [400, 1600, 3200]) {
    const events = [];
    for (let i = 1; i <= n; i++) {
      const id = "d" + i,
        who = ["codex", "gemini", "claude"][i % 3];
      events.push(
        { k: "delegate", who, id, t: i, task: "test" + i, queued: true },
        { k: "task_started", who, id, t: i },
        { k: "delegate_result", id, t: i, who, ok: true, files: [] },
        { k: "verdict", id, t: i, pass: true },
      );
      if (i % 5 === 0) events.push({ k: "exit", t: i, code: 0 });
    }
    const times = [];
    for (let i = 0; i < 10; i++) {
      const t = performance.now();
      const cards = deriveCards(events);
      times.push(performance.now() - t);
      if (cards.length !== n || cards.at(-1).verdict.pass !== true) throw new Error("wrong cards");
    }
    console.log(
      n,
      "cards ms",
      times
        .slice(1)
        .sort((a, b) => a - b)[4]
        .toFixed(2),
    );
  }
});

test("unified dispatch groups 3200 delegations, including chained retries", () => {
  const events = [];
  for (let i = 0; i < 3200; i++) {
    const who = i % 2 ? "gemini" : "codex";
    const id = "d" + i;
    events.push(
      { k: "delegate", queued: true, task: "check", id, who, parentId: i % 4 ? "d" + (i - 1) : undefined, t: i },
      { k: "task_started", id, who, t: i },
      { k: "delegate_result", id, who, ok: true, t: i, files: [], tokens: 2 },
      { k: "verdict", id, pass: i % 4 === 3, t: i },
    );
  }
  const times = [];
  for (let i = 0; i < 11; i++) {
    const t = performance.now();
    const model = deriveTasks(deriveCards(events));
    const usage = dispatchUsage(model, events, {}, false);
    times.push(performance.now() - t);
    assert.deepEqual([model.tasks.length, model.counts.done, model.passed, model.reworks, usage.total], [800, 800, 800, 2400, 6400]);
  }
  console.log("3200 delegations, 800 tasks including usage ms", times.sort((a, b) => a - b)[5].toFixed(2));
});

test("large restored conversation benchmark", async () => {
  const app = studio();
  const m = await app.start("初始", project, "p", opts);
  finish(calls[0]);
  const dir = app.runDir(m.id);
  const file = path.join(dir, "events.jsonl");
  const event = { k: "text", text: "项目历史".repeat(40) };
  const rows = [JSON.stringify({ k: "user", seq: 1, text: "初始" })];
  for (let i = 2; i <= 20000; i++) rows.push(JSON.stringify({ ...event, seq: i }));
  fs.writeFileSync(file, rows.join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ ...app.meta(m.id), leadSeen: { claude: 20000 } }));
  const times = [];
  for (let j = 0; j < 8; j++) {
    const next = studio();
    const start = performance.now();
    await next.send(m.id, "继续");
    times.push(performance.now() - start);
    finish(calls.at(-1));
    await new Promise((resolve) => setImmediate(resolve));
  }
  console.log(
    "restored 20000-event start, median ms",
    times
      .slice(1)
      .sort((a, b) => a - b)[3]
      .toFixed(2),
  );
});

// Report both elapsed time and how long a 1 ms heartbeat had to wait. The
// latter includes disk/CPU contention and normal OS timer granularity.
async function measure(name, fn) {
  const elapsed = [],
    gaps = [];
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    let last = start,
      max = 0;
    const tick = () => {
      const now = performance.now();
      max = Math.max(max, now - last);
      last = now;
    };
    const timer = setInterval(tick, 1);
    try {
      await fn(i);
      tick();
    } finally {
      clearInterval(timer);
    }
    elapsed.push(last - start);
    gaps.push(max);
  }
  const median = (samples) =>
    Number(
      samples
        .slice(1)
        .sort((a, b) => a - b)[2]
        .toFixed(2),
    );
  console.log(name, { medianMs: median(elapsed), medianMaxGapMs: median(gaps) });
}

test("first history load — same 100,000 events, full vs paged, including a structured clone", async () => {
  const { readHistory, readHistoryPage } = await import(new URL("history.ts", main).href);
  fs.mkdirSync(project, { recursive: true });
  const log = path.join(project, "large.jsonl");
  const text = "对话记录🌍".repeat(30);
  for (let j = 0; j < 100; j++) {
    const lines = [];
    for (let i = 1; i <= 1000; i++) {
      const seq = j * 1000 + i;
      const event =
        seq % 10 === 0 ? { k: "exit", code: 0, seq, t: seq } : { k: seq % 10 === 1 ? "user" : seq % 10 === 9 ? "result" : "text", seq, text, ok: true, t: seq };
      lines.push(JSON.stringify(event));
    }
    fs.appendFileSync(log, lines.join("\n") + "\n");
  }
  for (const paged of [false, true]) {
    await measure(paged ? "history page" : "full history", async () => {
      const snapshot = paged ? await readHistoryPage(log) : { events: await readHistory(log) };
      const { events } = structuredClone(snapshot);
      assert.equal(events.at(-1).seq, 100000);
      assert.equal(events.length, paged ? 120 : 100000);
    });
  }
});

test("large file staging and a streaming image under backpressure", async () => {
  const { stageFiles, adopt, MAX_FILE, MAX_IMAGE } = await import(new URL("attachments.ts", main).href);
  const { writeUserMessage } = await import(new URL("messageStream.ts", main).href);
  fs.mkdirSync(project, { recursive: true });
  const src = path.join(project, "sample.bin");
  fs.writeFileSync(src, Buffer.alloc(MAX_FILE, 31));
  await measure("stage and adopt 50 MiB", async (i) => {
    const r = await stageFiles([src]);
    const [file] = await adopt("sample" + i, r.files);
    assert.equal(file.size, MAX_FILE);
    fs.unlinkSync(file.path);
  });
  const png = path.join(project, "sample.png");
  fs.writeFileSync(png, Buffer.alloc(MAX_IMAGE, 32));
  const [image] = (await stageFiles([png])).files;
  await measure("stream 20 MiB", async () => {
    let size = 0;
    const sink = new Writable({
      write(data, _, cb) {
        size += data.length;
        setImmediate(cb);
      },
    });
    await writeUserMessage(sink, "file", [image]);
    await new Promise((resolve) => sink.end(resolve));
    assert.ok(size > Math.ceil(MAX_IMAGE / 3) * 4);
  });
});
