import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { agents, calls, finish, opts, project, settings, stageBlob, studio } from "./run-fixture.mjs";
import { codexServer, registrations } from "./fake-leads.mjs";

const lead = (id, more = {}) => {
  const roster = [...agents, { id: "gemini", builtin: "gemini", type: "cli", cli: { exe: "fake-agy" }, enabled: true, name: "Gemini" },
    { id: "deepseek", builtin: "deepseek", type: "builtin", enabled: true, name: "DeepSeek" }];
  return studio({ ...settings, groupPresets: [{ id: "g", name: "组", lead: id, members: [] }], ...more }, roster);
};
const start = async (app, text = "检查并修改项目") => (await app.start(text, project, "p", { ...opts, groupId: "g" })).id;
const acks = (app, id) => app.events(id).filter((e) => e.k === "steer_ack").map((e) => e.sid);
const sent = (app, id) => app.events(id).filter((e) => e.k === "user" && e.steer);
const answer = { type: "item.completed", item: { type: "agent_message", text: "完成" } };
const steerSeq = (env) => { try { return JSON.parse(fs.readFileSync(path.join(env, "steer.json"), "utf8")).seq; } catch { return 0; } };
const envOf = (child) => Object.fromEntries([...child.args.find((a) => a.startsWith("mcp_servers.mao.env=")).matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map((m) => [m[1], JSON.parse(`"${m[2]}"`)]));

test("ChatGPT reads a message inside its running turn, which goes on", async () => {
  const app = lead("codex");
  const id = await start(app);
  const [child] = calls;
  child.line({ type: "item.started", item: { id: "c1", type: "command_execution", command: "npm test" } });
  const { files } = await stageBlob("a.txt", "text/plain", Buffer.from("x"));
  await app.steer(id, "不要装到 Applications", files, "steer");
  assert.equal(calls.length, 1);
  const { params } = child.requests.at(-1);
  assert.equal(params.expectedTurnId, "turn");
  assert.match(params.input[0].text, /^\[任务中引导\][^]+不要装到 Applications[^]+a\.txt/);
  assert.deepEqual([sent(app, id)[0].steer, acks(app, id)], ["live", []], "Accepted is not read yet");
  assert.equal(steerSeq(envOf(child).MAO_LOG_DIR), 1, "A delegation in progress hands control back");
  child.readSteer();
  assert.deepEqual(acks(app, id), [sent(app, id)[0].sid]);
  child.line(answer);
  child.line({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 1 } });
  assert.ok(child.stdin.writableEnded, "The server ends with the turn");
  child.close(null);
  assert.equal(app.meta(id).status, "done");
  assert.equal(calls.length, 1, "The message must not be sent twice");
});

test("a message ChatGPT did not get to read starts the next turn", async () => {
  const app = lead("codex");
  const id = await start(app);
  await app.steer(id, "还要改标题", [], "steer");
  calls[0].line(answer);
  finish(calls[0], { type: "turn.completed" });
  assert.equal(calls.length, 2);
  assert.match(calls[1].input, /还要改标题/);
  assert.ok(calls[1].args.includes(calls[0].thread));
  calls[1].line(answer);
  finish(calls[1], { type: "turn.completed" });
  assert.equal(calls.length, 2);
});

test("a Codex without the server interface runs the turn with exec and keeps the message", async () => {
  codexServer.refuse = true;
  try {
    const app = lead("codex");
    const id = await start(app);
    await app.steer(id, "还要改标题", [], "steer");
    calls[0].close(1);
    assert.equal(calls[1].args[0], "exec");
    assert.match(calls[1].input, /检查并修改项目/);
    assert.doesNotMatch(calls[1].input, /还要改标题/);
    calls[1].line(answer);
    finish(calls[1], { type: "turn.completed" });
    assert.match(calls[2].args[0], /app-server/);
    assert.equal(app.events(id).filter((e) => e.k === "exit").length, 1, "The refused start is not a turn");
    app.stop(id);
    calls[2].close(1);
  } finally {
    codexServer.refuse = false;
  }
});

for (const [who, soon] of [["gemini", false], ["deepseek", true]]) test(who + " gets messages through the studio's tools", async () => {
  const app = lead(who);
  const id = await start(app);
  for (const setup of registrations) setup.finish?.(null);
  await new Promise(setImmediate);
  const child = calls.at(-1);
  const { MAO_LOG_DIR: dir, MAO_TURN_ID: turn } = child.env;
  await app.steer(id, "先看第一条", [], "steer");
  await app.steer(id, "再看第二条", [], "steer");
  const [first, second] = sent(app, id);
  assert.equal(first.steer, soon ? "live" : "queued");
  const inbox = fs.readFileSync(path.join(dir, `inbox-${turn}.jsonl`), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(inbox.map((m) => m.sid), [first.sid, second.sid]);
  assert.match(inbox[0].text, /^\[任务中引导\][^]+先看第一条$/);
  assert.equal(steerSeq(dir), 2);
  fs.appendFileSync(path.join(dir, `tasks-${turn}.jsonl`), JSON.stringify({ k: "steer_read", id: first.sid }) + "\n");
  finish(child, who === "gemini" ? { event: "result", result: { status: "SUCCESS", response: "完成" } } : { type: "answer", text: "完成" });
  for (const setup of registrations.slice(1)) setup.finish?.(null);
  await new Promise(setImmediate);
  assert.deepEqual(acks(app, id), [first.sid, second.sid]);
  const next = calls.at(-1);
  assert.notEqual(next, child);
  assert.match(next.input, /再看第二条/);
  assert.doesNotMatch(next.input.split("[当前用户请求]").at(-1), /先看第一条/);
  app.stop(id);
  next.close(1);
});

test("a message sent during a plain answer reaches the work it turns into", async () => {
  const app = lead("claude");
  const id = await start(app, "什么是星图？");
  const [chat] = calls;
  assert.ok(chat.args.includes("--tools"), "The fixture needs a turn that starts without tools");
  await app.steer(id, "顺便看看测试", [], "steer");
  assert.equal(sent(app, id)[0].steer, "queued");
  chat.line({ ...JSON.parse(chat.input.trim()), isReplay: true });
  chat.line({ type: "result", subtype: "success", is_error: false, result: "[[STUDIO_TOOLS]]" });
  chat.close();
  const work = calls[1];
  assert.ok(work, "The work did not start");
  await new Promise(setImmediate);
  assert.match(work.input, /顺便看看测试/);
  app.stop(id);
  work.close(1);
});
