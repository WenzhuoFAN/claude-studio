import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "starweave-rework-"));
after(() => fs.rmSync(tmp, { force: true, recursive: true }));
process.env.MAO_LOG_DIR = tmp;
process.env.MAO_CAPACITY_DIR = path.join(tmp, "dispatch");
process.env.MAO_TURN_ID = "test-rework";
process.env.MAO_CONVERSATION_ID = "local";
delete process.env.MAO_BOARD_PATH;
delete process.env.MAO_MAX_AUTO_REWORK;
const { Scheduler } = await import("../dist/tasks.js");
const failure = "FAIL src/cart.test.ts > keeps discounts\nTypeError: missing subtotal\n    at total (src/cart.ts:18:3)";
const logs = () => fs.readFileSync(path.join(tmp, "tasks-test-rework.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
const outcome = (who, files) => ({ result: { agent: who, status: "completed", ok: true, durationSec: 5, usage: { totalTokens: 100 },
  finalAnswer: "done", filesChanged: { added: [], modified: files, deleted: [] }, exitCode: 0, errors: [], logFile: "", stderrTail: "" } });

async function setup(t, overrides = {}, prepare) {
  const cwd = fs.mkdtempSync(path.join(tmp, "workspace-"));
  const file = path.join(cwd, "cart.ts");
  const calls = [];
  const s = new Scheduler(async (who, args, isolated) => {
    calls.push({ who, args, isolated });
    if (args.mode === "read-only") return outcome(who, []);
    fs.writeFileSync(file, "version " + calls.length);
    return outcome(who, ["cart.ts"]);
  }, prepare);
  t.after(() => s.close());
  const original = s.submit("author", { cwd, mode: "workspace-write", task: "fix discount", allowNetwork: true, writePaths: ["cart.ts"], ...overrides });
  await s.wait([original]);
  const child = s.submit("reader", { cwd, mode: "read-only", dependsOn: [original], requireVerified: true, task: "downstream" });
  const check = (id, summary = failure, pass = false) => s.verify([id], "npm test", pass, summary, s.beginVerification([id]));
  const latest = () => s.list().at(-1);
  return { s, cwd, original, child, calls, check, latest, file };
}

test("failure returns a fresh isolated task to the original member with structured evidence, then gates old and new dependencies", async t => {
  const { s, cwd, original, child, calls, check, latest } = await setup(t);
  const ack = check(original);
  const fix = latest();
  assert.equal(fix.rework?.attempt, 1);
  assert.equal(fix.rework.max, 2);
  assert.match(ack, new RegExp(fix.id));
  await s.wait([fix.id]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].who, "author");
  assert.ok(calls[1].isolated);
  assert.equal(calls[1].args.allowNetwork, false);
  assert.equal(calls[1].args.retryOf, original);
  assert.match(calls[1].args.task, /missing subtotal/);
  assert.match(fix.rework.failure.cases[0], /keeps discounts/);
  assert.match(fix.rework.failure.trace.join("\n"), /src\/cart.ts:18/);
  assert.ok(fix.rework.failure.files.includes("cart.ts"));
  assert.throws(() => check(original), /返工/);
  const later = s.submit("late", { cwd, mode: "read-only", task: "new dependent", dependsOn: [original] });
  for (const d of [child, later]) assert.deepEqual(s.list().find(x => x.id === d).waitReason, { kind: "verification", taskId: fix.id });
  check(fix.id, "pass", true);
  await s.wait([child, later]);
  assert.deepEqual(calls.slice(2).map(c => c.who).sort(), ["late", "reader"]);
  assert.equal(s.list().find(x => x.id === fix.id).rework.state, "passed");
});

for (const [label, summaries, max, attempts] of [
  ["same signature twice", [failure, failure], undefined, 1],
  ["default limit", [failure, "Error: broken types", "Error: rounding"], undefined, 2],
  ["lower per-job limit", [failure, "Error: rounding"], 1, 1],
  ["explicitly disabled", [failure], 0, 0],
]) {
  test("hard stop and human handoff for " + label, async t => {
    const { s, original, child, calls, check, latest } = await setup(t, { maxAutoRework: max });
    let id = original;
    for (let i = 0; i < summaries.length; i++) {
      const text = check(id, summaries[i]);
      if (i < attempts) {
        id = latest().id;
        assert.ok(latest().rework);
        await s.wait([id]);
      } else assert.match(text, /人工/);
    }
    const held = s.list().find(x => x.id === id);
    assert.equal(held.rework.state, "held");
    assert.equal(held.rework.attempt, attempts);
    assert.equal(s.list().find(x => x.id === child).state, "queued");
    assert.match((await s.wait([child], false, false, 50)).text, /人工/);
    assert.equal(calls.length, 1 + attempts);
    assert.ok(logs().some(e => e.k === "rework" && e.id === id && e.rework.state === "held"));
    assert.throws(() => s.submit("author", { cwd: tmp, retryOf: id, task: "bypass" }), /人工/);
    check(id, "manual fix passed", true);
    await s.wait([child]);
    assert.equal(calls.length, 2 + attempts);
  });
}

test("rework may fall back to a validated alternative when the author is unavailable", async t => {
  const { s, original, calls, check, latest } = await setup(t, { candidates: ["author", "peer"] }, async (who, args) => args.retryOf ? "peer" : who);
  check(original);
  assert.ok(latest().rework);
  await s.wait([latest().id]);
  assert.equal(calls[1].who, "peer");
});

test("a stale failure is never dispatched as a fix and does not release dependents", async t => {
  const { s, original, child, file, calls } = await setup(t);
  const token = s.beginVerification([original]);
  fs.writeFileSync(file, "another edit");
  assert.match(s.verify([original], "npm test", false, failure, token), /重新验证/);
  assert.equal(calls.length, 1);
  assert.equal(s.list()[0].verification.status, "stale");
  assert.equal(s.list().find(x => x.id === child).waitReason.kind, "verification");
});

test("a change during preflight stops the fix before spending quota", async t => {
  const { s, original, calls, check, latest } = await setup(t, {}, async (who, args) => {
    if (args.retryOf) fs.writeFileSync(path.join(args.cwd, "cart.ts"), "changed externally");
    return who;
  });
  check(original);
  assert.ok(latest().rework);
  const result = await s.wait([latest().id]);
  assert.match(result.text, /SHA-256/);
  assert.equal(calls.length, 1);
  assert.equal(latest().rework.state, "held");
});

test("a deliberate human hold parks its queued descendants without turning them into orphaned jobs", async t => {
  const { s, original, child, check, cwd } = await setup(t, { maxAutoRework: 0 });
  const grandchild = s.submit("reader", { task: "later work", cwd, dependsOn: [child], mode: "read-only" });
  check(original);
  s.close(true);
  const { DispatchStore } = await import("../dist/dispatchStore.js");
  const db = new DispatchStore(process.env.MAO_CAPACITY_DIR);
  try {
    for (const id of [child, grandchild]) {
      assert.ok(logs().some(e => e.id === id && e.k === "task_suspended" && e.cause === original));
      assert.equal(db.get(id), undefined);
    }
  } finally { db.close(); }
});

test("a lead cannot silently finish after collecting a repair without testing it", async t => {
  const { s, original, child, check, latest } = await setup(t);
  check(original);
  const fix = latest();
  await s.wait([fix.id]);
  assert.deepEqual(latest().waitingVerification, [fix.id]);
  s.close(true);
  const end = logs().filter(e => e.k === "rework" && e.id === fix.id).at(-1);
  assert.equal(end.rework.state, "held");
  assert.match(end.rework.reason, /验证/);
  assert.ok(logs().some(e => e.k === "task_suspended" && e.id === child && e.cause === fix.id));
});

test("a retryOf cannot bypass the proof or reset the original task's automatic repair budget", async t => {
  const { s, cwd, original, child, check, latest, calls } = await setup(t, { maxAutoRework: 1 });
  check(original);
  const firstFix = latest().id;
  await s.wait([firstFix]);
  const retry = () => s.submit("author", { ...s.get(original).args, cwd, retryOf: firstFix, maxAutoRework: 5 });
  assert.throws(retry, /验证/);
  check(firstFix, "pass", true);
  await s.wait([child]);
  const id = retry();
  await s.wait([id]);
  assert.match(check(id, "Error: second failure"), /上限/);
  assert.equal(latest().rework.state, "held");
  assert.equal(latest().rework.attempt, 1);
  assert.equal(calls.length, 4);
});

test("repair keeps the submission context even after the lead updates mutable shared notes", async t => {
  const { setContext } = await import("../dist/coordination.js");
  await setContext("discount_rule", "original contract");
  const { s, original, check, latest, calls } = await setup(t, { contextKeys: ["discount_rule"] });
  await setContext("discount_rule", "different submission");
  check(original);
  await s.wait([latest().id]);
  assert.match(calls[1].args.task, /original contract/);
  assert.doesNotMatch(calls[1].args.task, /different submission/);
});

test("a reported failure without a fresh snapshot cannot spend another attempt", async t => {
  const { s, calls, original } = await setup(t);
  s.verify([original], "npm test", false, failure);
  assert.equal(s.list().length, 2);
  assert.equal(calls.length, 1);
  assert.equal(s.list()[0].verification.source, "reported");
});

test("a declared write target alone is not an editing delivery", async t => {
  const cwd = fs.mkdtempSync(path.join(tmp, "empty-"));
  fs.writeFileSync(path.join(cwd, "existing.ts"), "untouched");
  const s = new Scheduler(async who => outcome(who, []));
  t.after(() => s.close());
  const id = s.submit("author", { cwd, mode: "workspace-write", task: "inspect", writePaths: ["existing.ts"] });
  await s.wait([id]);
  s.verify([id], "npm test", false, failure, s.beginVerification([id]));
  assert.equal(s.list().length, 1);
});

test("a repair is isolated from desktop control and must take a new snapshot even on failure", async t => {
  const env = { MAO_COMPUTER_USE: "1", MAO_APP_URL: "http://127.0.0.1:1", MAO_APP_TOKEN: "fixture", MAO_COMPUTER_RUN_ID: "fixture" };
  for (const [k, v] of Object.entries(env)) {
    const old = process.env[k];
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
    process.env[k] = v;
  }
  const { computerAvailable } = await import("../dist/computer.js");
  const cwd = fs.mkdtempSync(path.join(tmp, "desktop-"));
  const permissions = [];
  const s = new Scheduler(async who => {
    permissions.push(computerAvailable());
    fs.writeFileSync(path.join(cwd, "input.ts"), String(permissions.length));
    return outcome(who, ["input.ts"]);
  });
  t.after(() => s.close());
  const id = s.submit("author", { cwd, mode: "workspace-write", task: "fix", writePaths: ["input.ts"] });
  await s.wait([id]);
  s.verify([id], "test", false, failure, s.beginVerification([id]));
  const fix = s.list().at(-1).id;
  await s.wait([fix]);
  assert.deepEqual(permissions, [true, false]);
  assert.equal(computerAvailable(), true);
  assert.match(s.verify([fix], "test", false, "other failure"), /重新验证/);
  assert.equal(s.list().length, 2);
  assert.deepEqual(s.list().at(-1).waitingVerification, [fix]);
});

test("repair evidence masks command line flags, quoted configuration and authorization headers", async () => {
  const { extractFailure, repairPrompt } = await import("../dist/rework.js");
  const failure = extractFailure("test --token fixture-arg", [
    'Error: {"api_key":"fixture-key","password":"fixture word"}',
    "FAIL credential check",
    "Error: Authorization: Bearer fixture-bearer",
  ].join("\n"), ["src/cart.ts"]);
  const prompt = repairPrompt({ attempt: 1, max: 2, failure });
  assert.match(prompt, /FAIL credential check/);
  assert.match(prompt, /已隐藏/);
  assert.doesNotMatch(prompt, /fixture/);
});
