// Optional full macOS workflow. Real desktop, IPC, bridge, logs and file merge.
// The temporary HOME, data directory and CLI programs keep it independent of installed accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import electron from "electron";
import { deriveCards, deriveTasks } from "../src/renderer/src/derive.ts";

function desktopFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-workflow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = path.join(dir, "profile"),
    bin = path.join(dir, "bin"),
    project = path.join(dir, "project"),
    home = path.join(dir, "home");
  for (const f of [bin, home, project, path.join(profile, "data"), path.join(profile, "tools/agy")]) fs.mkdirSync(f, { recursive: true });
  const fixture = new URL("./workflow-cli.mjs", import.meta.url);
  const exe = (name) => path.join(bin, name);
  fs.symlinkSync(process.execPath, exe("node"));
  const shim = "#!/usr/bin/env node\nimport(" + JSON.stringify(fixture.href) + ").catch(error=>{console.error(error);process.exit(1)});\n";
  for (const file of [exe("claude"), exe("codex"), exe("dsh"), exe("coordinator"), path.join(profile, "tools/agy/agy")])
    fs.writeFileSync(file, shim, { mode: 0o755 });
  fs.writeFileSync(
    path.join(profile, "data/settings.json"),
    JSON.stringify({
      smartSplit: true,
      claudeModel: "sonnet",
      claudeEffort: "high",
      codexModel: "model-test",
      codexEffort: "medium",
      geminiBackground: false,
      keepAwake: false,
      deepseekHarness: true, // the dsh below, not the real API
    }),
  );
  const desktop = fileURLToPath(new URL("../", import.meta.url));
  const launch = (options) =>
    promisify(execFile)(electron, [desktop, "--disable-background-networking", "--no-first-run"], {
      timeout: 30000,
      killSignal: "SIGKILL",
      cwd: desktop,
      env: {
        HOME: home,
        SHELL: "/bin/sh",
        USER: process.env.USER,
        LOGNAME: process.env.USER,
        LANG: "en_US.UTF-8",
        TMPDIR: dir + "/",
        PATH: bin + ":/usr/bin:/bin:/usr/sbin:/sbin",
        CODEX_HOME: path.join(home, ".codex"),
        CLAUDE_PATH: exe("claude"),
        CODEX_PATH: exe("codex"),
        DSH_PATH: exe("dsh"),
        MAO_USER_DATA: profile,
        ...options,
        MAO_SHELL_ENV_DONE: "1",
        MAO_DEMO_MODE: "1",
        MAO_NO_AUTO_LOGIN: "1",
      },
    });
  return { dir, profile, project, launch };
}

test("desktop queries Claude Code for versioned aliases and the applied default without starting a chat",
  { skip: process.platform !== "darwin" }, async t => {
    const { dir, profile, launch } = desktopFixture(t);
    const script = path.join(dir, "check-models.js");
    fs.writeFileSync(script, `(async () => {
      const labels = await window.mao.claudeModelLabels();
      await window.mao.stageBlob("labels.json", "application/json", new TextEncoder().encode(JSON.stringify(labels)));
      console.log("__QUIT__");
    })()`);
    await launch({ MAO_UI_SCRIPT: script });
    const staging = path.join(profile, "attachments", "_staging");
    const report = fs.readdirSync(staging, { recursive: true }).find(f => f.endsWith("labels.json"));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(staging, report))), { sonnet: "Sonnet 5.6", default: "Opus 5.5" });
    assert.deepEqual(fs.readdirSync(path.join(profile, "runs")), []);
  });

test("manual catalog checks bypass the Codex and Gemini caches without starting a chat",
  { skip: process.platform !== "darwin" }, async t => {
    const { dir, profile, launch } = desktopFixture(t);
    const script = path.join(dir, "refresh-models.js");
    fs.writeFileSync(script, `(async () => {
      const read = async fresh => [(await window.mao.codexModels(fresh))[0]?.slug, (await window.mao.agentModels("gemini",fresh)).models[0]];
      const results = [await read(false), await read(false), await read(true), await read(false),
        (await window.mao.agentModels("deepseek", true)).defaultModel];
      await window.mao.stageBlob("catalogs.json", "application/json", new TextEncoder().encode(JSON.stringify(results)));
      console.log("__QUIT__");
    })()`);
    await launch({ MAO_UI_SCRIPT: script });
    const staging = path.join(profile, "attachments", "_staging");
    const report = fs.readdirSync(staging, { recursive: true }).find(f => f.endsWith("catalogs.json"));
    const old = ["codex-old", "gemini-old"], updated = ["codex-new", "gemini-new"];
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(staging, report))), [old,old,updated,updated,"test"]);
    assert.deepEqual(fs.readdirSync(path.join(profile, "runs")), []);
  });

for (const restore of [false, true]) test(
  restore ? "automatic chat can restore the full bridge for a project-specific question and collect all work once"
    : "desktop dispatches a staged edit, reviews it, verifies it and runs the dependent task before exit",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { profile, project, launch } = desktopFixture(t);
    const task = restore ? "什么是星图？" : "验证多人协作";
    if (restore) {
      const file = path.join(profile, "data/settings.json");
      const hardRules = { custom: ["星图指项目中的样例，回答前需委派验证。"] };
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), hardRules }));
    }
    await launch({ MAO_AUTOQUIT: "1", MAO_AUTORUN_WORKDIR: project, MAO_AUTORUN_TASK: task });
    const logs = path.join(profile, "runs");
    const run = path.join(logs, fs.readdirSync(logs)[0]);
    const read = (name) => fs.readFileSync(path.join(run, name), "utf8");
    const meta = JSON.parse(read("meta.json"));
    const events = read("events.jsonl")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(
      meta.status,
      "done",
      events
        .filter((e) => e.k === "stderr" || e.k === "result")
        .map((e) => e.text)
        .join("\n"),
    );
    assert.deepEqual(meta.tokens, { claude: restore ? 110 : 90, codex: 240 });
    assert.equal(meta.cachedTokens.codex, 120);
    assert.equal(JSON.parse(fs.readFileSync(path.join(project, "fixture.json"), "utf8")).result, "回归测试");
    const ofKind = (k) => events.filter((e) => e.k === k);
    assert.deepEqual(ofKind("user").map(e => e.text), [task]);
    assert.deepEqual(ofKind("result").map(e => e.tokens), [meta.tokens.claude]);
    assert.equal(ofKind("exit").length, 1);
    assert.ok(!read("events.jsonl").includes("[[STUDIO_TOOLS]]"));
    assert.equal(ofKind("delegate_result").filter((e) => e.ok).length, 3);
    assert.deepEqual(ofKind("delegate_result").map(e => [e.tokens, e.cachedTokens]), [[80, 40], [80, 40], [80, 40]]);
    assert.equal(ofKind("verification").filter((e) => e.passed && e.command === "JSON.parse").length, 2);
    const [first, second, redo] = ofKind("delegate");
    assert.deepEqual(redo.dependsOn, [first.id]);
    assert.equal(redo.parentId, second.id);
    const model = deriveTasks(deriveCards(events));
    assert.equal(model.counts.done, 2);
    assert.equal(model.byId.get(redo.id).task.number, 2);
    assert.equal(model.reworks, 1);
    assert.equal(model.byId.get(redo.id).card.resumed, true);
    const reviews = ofKind("task_review");
    assert.equal(reviews.length, 1);
    assert.ok(reviews[0].approved);
    assert.ok(reviews[0].seq < ofKind("task_started")[1].seq);
    assert.ok(ofKind("delegate_result").at(-1).seq < ofKind("text")[0].seq);
    assert.equal(events.at(-1).k, "exit");
    assert.deepEqual(
      ofKind("note").map((e) => e.text),
      ["开始本轮检查"],
    );
  },
);

test("a lead supervises a live and a finished conversation through Studio, isolated from another project",
  { skip: process.platform !== "darwin" }, async t => {
    const { dir, profile, project, launch } = desktopFixture(t);
    const logs = path.join(profile, "runs");
    const startedAt = Date.now() - 10000;
    const other = path.join(dir, "other");
    fs.mkdirSync(other);
    const projects = [{ id: "p", name: "协作", folder: project }, { id: "q", name: "隔离", folder: other }];
    fs.writeFileSync(path.join(profile, "data/projects.json"), JSON.stringify(projects.map(p => ({ ...p, createdAt: startedAt }))));
    for (const [id, title, p] of [["finished", "甲组", projects[0]], ["outside", "其他项目", projects[1]]]) {
      const run = path.join(logs, id);
      fs.mkdirSync(run, { recursive: true });
      fs.writeFileSync(path.join(run, "meta.json"), JSON.stringify({
        id, title, projectId: p.id, workdir: p.folder, status: "done", startedAt, options: {},
        turnLead: "claude", sessionId: id + "-session",
      }));
      fs.writeFileSync(path.join(run, "events.jsonl"), JSON.stringify({ k: "text", text: title + "完成第二步", seq: 1, t: startedAt }) + "\n");
    }
    const task = "监督另外两个窗口的任务，并推进到第三步后汇总";
    await launch({ MAO_AUTOQUIT: "1", MAO_AUTORUN_WORKDIR: project, MAO_AUTORUN_TASK: "乙组推进到第二步",
      MAO_AUTORUN_TASK2: task, MAO_AUTORUN_TASK2_DELAY: "0" });
    const runs = fs.readdirSync(logs).map(id => JSON.parse(fs.readFileSync(path.join(logs, id, "meta.json"), "utf8")));
    const events = id => fs.readFileSync(path.join(logs, id, "events.jsonl"), "utf8").split("\n").filter(Boolean).map(s => JSON.parse(s));
    const lead = runs.find(m => m.title === task);
    assert.equal(lead.status, "done", JSON.stringify(events(lead.id).slice(-5)));
    assert.ok(events(lead.id).some(e => e.k === "text" && e.text === "甲乙两组均已完成第三步"));
    assert.equal(events("outside").length, 1);
    for (const name of ["甲组", "乙组"]) {
      const peer = runs.find(m => m.title.startsWith(name));
      const log = events(peer.id);
      assert.equal(peer.status, "done", JSON.stringify(log.slice(-5)));
      const orders = log.filter(e => e.k === "user" && e.projectFrom);
      assert.deepEqual(orders.map(e => [e.text, e.projectFrom]), [[name + "请推进到第三步", { id: lead.id, title: task }]]);
      assert.equal(log.filter(e => e.k === "text" && e.text === name + "完成第三步").length, 1);
      if (name === "乙组") assert.ok(log.some(e => e.k === "steer_ack" && e.sid === orders[0].sid));
    }
  });

for (const lead of ["local", "deepseek"]) {
  test(`desktop runs a full delegated edit under a ${lead} lead`, { skip: process.platform !== "darwin" }, async (t) => {
    const { dir, profile, project, launch } = desktopFixture(t);
    const settings = path.join(profile, "data/settings.json");
    fs.writeFileSync(
      settings,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(settings, "utf8")),
        groupPresets: [{ id: "test", name: "测试", lead, members: [{ id: "codex", role: "组员" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(profile, "data/agents.json"),
      JSON.stringify([
        {
          id: "local",
          name: "本地助手",
          type: "cli",
          enabled: true,
          cli: { exe: path.join(dir, "bin/coordinator"), args: "", input: "stdin", output: "text" },
        },
      ]),
    );
    await launch({ MAO_AUTOQUIT: "1", MAO_AUTORUN_GROUP: "test", MAO_AUTORUN_WORKDIR: project, MAO_AUTORUN_TASK: "创建样例" });
    const logs = path.join(profile, "runs");
    const run = path.join(logs, fs.readdirSync(logs)[0]);
    const events = fs
      .readFileSync(path.join(run, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const meta = JSON.parse(fs.readFileSync(path.join(run, "meta.json"), "utf8"));
    assert.equal(meta.turnLead, lead);
    assert.equal(meta.status, "done", JSON.stringify(events.slice(-6)));
    assert.ok(events.some((e) => e.k === "delegate" && e.who === "codex"));
    assert.ok(events.some((e) => e.k === "task_review" && e.approved));
    assert.ok(events.some((e) => e.k === "text" && e.who === lead && e.text === "已验收组员提交"));
    assert.equal(JSON.parse(fs.readFileSync(path.join(project, "fixture.json"), "utf8")).result, "回归测试");
  });
}

test("a solo API lead uses managed Node to inspect and test a project without delegating", { skip: process.platform !== "darwin" }, async (t) => {
  const { profile, project, launch } = desktopFixture(t);
  const prompts = [];
  const provider = http.createServer(async (req, res) => {
    req.setEncoding("utf8");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.writeHead(200, { "content-type": "application/json" });
    if (!req.url.endsWith("/chat/completions")) return res.end('{"data":[]}');
    const prompt = JSON.parse(raw).messages.at(-1).content;
    if (!prompt.includes("工作室组长协议")) return res.end('{"choices":[{"message":{"content":"项目测试"}}]}');
    prompts.push(prompt);
    const step = [
      { studioTool: "read_file", arguments: { path: "package.json" } },
      { studioTool: "run_command", arguments: { program: "npm", args: ["test"] } },
    ][prompts.length - 1];
    res.end(JSON.stringify({ choices: [{ message: { content: step ? JSON.stringify(step) : "已执行项目测试" } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => provider.close());
  const node = path.dirname(path.dirname(process.execPath));
  fs.symlinkSync(node, path.join(profile, "tools/node"));
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
  fs.writeFileSync(path.join(project, "smoke.test.js"), 'console.log("test-passed-in-workspace")');
  const settings = path.join(profile, "data/settings.json");
  fs.writeFileSync(
    settings,
    JSON.stringify({
      ...JSON.parse(fs.readFileSync(settings, "utf8")),
      groupPresets: [{ id: "solo", name: "单人组", lead: "kimi", members: [] }],
    }),
  );
  fs.writeFileSync(
    path.join(profile, "data/agents.json"),
    JSON.stringify([
      {
        id: "kimi",
        name: "Kimi",
        type: "openai",
        enabled: true,
        canEdit: false,
        canRun: false,
        openai: { baseUrl: "http://127.0.0.1:" + provider.address().port, model: "kimi-local" },
      },
    ]),
  );
  await launch({ MAO_AUTOQUIT: "1", MAO_AUTORUN_GROUP: "solo", MAO_AUTORUN_WORKDIR: project, MAO_AUTORUN_TASK: "执行项目测试" });
  const logs = path.join(profile, "runs");
  const run = path.join(logs, fs.readdirSync(logs)[0]);
  const events = fs
    .readFileSync(path.join(run, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(prompts.length, 3, JSON.stringify(events.slice(-4)));
  assert.match(prompts[1], /node --test/);
  assert.match(prompts[2], /test-passed-in-workspace/, prompts[2].slice(-850));
  assert.ok(events.some((e) => e.k === "text" && e.who === "kimi" && e.text === "已执行项目测试"));
  assert.ok(events.some((e) => e.k === "tool_result" && !e.isError && e.preview === "退出码 0"));
  assert.ok(!events.some((e) => e.k === "delegate"));
});

// Runs in the production renderer via the development-only screenshot fixture.
async function checkHistoryAndImages() {
  const waitFor = async (get, name) => {
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      const value = get();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for " + name);
  };
  const result = {};
  try {
    const older = await waitFor(() => document.querySelector(".history-older"), "history page");
    result.firstPage = document.querySelectorAll(".msg.claude").length;
    result.last = document.querySelector(".chat .msg.claude:last-of-type")?.dataset.seq;
    older.click();
    await waitFor(() => document.querySelectorAll(".msg.claude").length > result.firstPage, "second page");
    result.secondPage = document.querySelectorAll(".msg.claude").length;

    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 620;
    const ctx = canvas.getContext("2d");
    const pixels = ctx.createImageData(canvas.width, canvas.height);
    for (let i = 0; i < pixels.data.length; i += 65536) crypto.getRandomValues(pixels.data.subarray(i, i + 65536));
    ctx.putImageData(pixels, 0, 0);
    const png = await new Promise((r) => canvas.toBlob(r, "image/png"));
    const transfer = new DataTransfer();
    transfer.items.add(new File([png], "图片 #1.png", { type: "image/png" }));
    result.bytes = png.size;
    const start = performance.now();
    document
      .querySelector(".composer textarea")
      .dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
    const thumbnail = await waitFor(() => document.querySelector(".editing img.att-thumb")?.naturalWidth, "native thumbnail");
    result.thumbnail = thumbnail;
    result.previewMs = Math.round(performance.now() - start);
    document.querySelector(".editing .att-preview").click();
    result.original = await waitFor(() => document.querySelector(".lightbox img")?.naturalWidth, "full-size image");
    document.querySelector(".lightbox").click();
  } catch (error) {
    result.error = error.message;
    result.detail = document.querySelector(".composer-error, .lightbox [role=alert]")?.textContent;
  }
  await window.mao.stageBlob("report.json", "application/json", new TextEncoder().encode(JSON.stringify(result)));
  console.log("__QUIT__");
}

test(
  "desktop pages long history, stages a real pasted image in chunks and opens the full-size original",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { profile, project, launch, dir } = desktopFixture(t);
    const work = path.join(profile, "runs", "history");
    fs.mkdirSync(work, { recursive: true });
    const startedAt = Date.now() - 20000;
    fs.writeFileSync(
      path.join(profile, "data/projects.json"),
      JSON.stringify([{ id: "p", name: "临时项目", folder: project, createdAt: startedAt }]),
    );
    fs.writeFileSync(
      path.join(work, "meta.json"),
      JSON.stringify({
        id: "history",
        title: "历史记录测试",
        titleBy: "user",
        workdir: project,
        projectId: "p",
        startedAt,
        status: "done",
        options: {},
      }),
    );
    const rows = Array.from({ length: 20000 }, (_, i) => JSON.stringify({ k: "text", text: "历史记录 " + i, seq: i + 1, t: startedAt + i }));
    fs.writeFileSync(path.join(work, "events.jsonl"), rows.join("\n") + "\n");
    const script = path.join(dir, "check.js");
    fs.writeFileSync(script, "(" + checkHistoryAndImages.toString() + ")()");
    await launch({ MAO_SHOW_RUN: "history", MAO_UI_SCRIPT: script });
    const staging = path.join(profile, "attachments", "_staging");
    const files = fs.readdirSync(staging).flatMap((d) => fs.readdirSync(path.join(staging, d)).map((f) => path.join(staging, d, f)));
    const report = JSON.parse(
      fs.readFileSync(
        files.find((f) => f.endsWith("report.json")),
        "utf8",
      ),
    );
    assert.ok(!report.error, JSON.stringify(report));
    assert.equal(report.firstPage, 240);
    assert.equal(report.secondPage, 480);
    assert.equal(report.last, "20000");
    assert.ok(report.bytes > 1024 * 1024);
    assert.equal(fs.statSync(files.find((f) => f.endsWith(".png"))).size, report.bytes);
    assert.ok(report.thumbnail > 0 && report.thumbnail < report.original);
    assert.equal(report.original, 900);
    console.log("Desktop history and image checks", report);
  },
);

test("a user-appointed project manager reviews a real peer over authenticated MCP and respects exclusions",
  {skip:process.platform!=="darwin"},async t=>{
    const {dir, profile, project,launch}=desktopFixture(t);
    const logs=path.join(profile,"runs");
    fs.writeFileSync(path.join(profile,"data/projects.json"),JSON.stringify([{id:"coord",name:"测试统筹",folder:project,createdAt:1}]));
    for (const id of ["included","private"]) {
      const folder=path.join(logs,id);
      fs.mkdirSync(folder,{recursive:true});
      fs.writeFileSync(path.join(folder,"meta.json"),JSON.stringify({id,title:id,projectId:"coord",workdir:project,status:"done",startedAt:1,endedAt:2,options:{}}));
      fs.writeFileSync(path.join(folder,"events.jsonl"),JSON.stringify({k:"text",text:id+"-status",seq:1,t:2})+"\n");
    }
    const script=path.join(dir,"coordination.js");
    fs.writeFileSync(script,`(async()=>{
      try {
        await window.mao.coordinate("coord",{action:"scope",id:"private",scope:"excluded"});
        await window.mao.coordinate("coord",{action:"setup",lead:"claude",goal:"统筹离线验收",mode:"managed"});
        for (let i=0;i<120;i++) {
          const c=(await window.mao.listCoordination()).coord;
          if (c.modules.included?.verdict || c.attention) break;
          await new Promise(r=>setTimeout(r,100));
        }
      } finally { console.log("__QUIT__"); }
    })()`);
    await launch({MAO_UI_SCRIPT:script});
    const manager=fs.readdirSync(logs).find(id=>!["included","private"].includes(id));
    assert.ok(manager);
    const m=JSON.parse(fs.readFileSync(path.join(logs,manager,"meta.json")));
    assert.equal(m.coordinator,true);
    const events=fs.readFileSync(path.join(logs,manager,"events.jsonl"),"utf8");
    assert.equal(m.status,"done",events.slice(-800));
    const archive=path.join(profile,"data/coordination");
    const file=fs.readdirSync(archive,{recursive:true}).find(f=>f.endsWith("coord.json"));
    const plan=JSON.parse(fs.readFileSync(path.join(archive,file)));
    assert.equal(plan.modules.included.verdict,"passed");
    assert.equal(plan.modules.included.choice,"include");
    assert.equal(plan.modules.private.scope,"excluded");
    assert.equal(plan.modules.private.verdict,undefined);
    assert.equal(plan.release,undefined);
  });
