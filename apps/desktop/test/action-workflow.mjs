// Full application (including real preload, IPC, SQLite and event storage).
// Only the fixture has files and data. No account, model or desktop access.
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import electron from "electron";
import { DispatchStore } from "../../../packages/bridge/src/dispatchStore.ts";

async function inspect(shot, redispatch, archiveShot) {
  const report = {};
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const q = s => document.querySelector(s);
  const until = async (condition, name) => {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      await wait(35);
    }
    throw new Error("Missing " + name + " " + document.body.innerText.slice(0, 500));
  };
  try {
    console.log("__SIZE__:1380,1050");
    await until(() => q(".action-badge")?.textContent === "6", "inbox");
    q('.action-entry[data-page=actions]').click();
    await until(() => document.querySelectorAll(".action-card").length === 6, "actions");
    report.actions = (await window.mao.listActions()).map(a => a.kind);
    if (shot) {
      console.log("__SHOT__:" + shot);
      await wait(3100);
    }
    if (redispatch) {
      q("[data-kind=interrupted] [data-command=redispatch]").click();
      for (let i = 0; i < 120; i++) {
        await wait(60);
        const { events } = await window.mao.getRun("r3");
        if (events.some(e => e.k === "user" && e.text.includes("[重新派发]")) && events.at(-1)?.k === "exit") break;
      }
      await until(() => q(".action-badge")?.textContent === "5", "one handoff");
    } else {
      q("[data-kind=interrupted] [data-command=resume]").click();
      await until(() => q(".action-warning")?.textContent.includes("theme.css"), "changed file warning");
      report.warning = q(".action-warning").textContent;
      q("[data-kind=interrupted] .action-minor").click();
      await until(() => q(".action-warning button"), "abandon confirmation");
      [...q(".action-warning").querySelectorAll("button")].find(b => b.textContent === "确认放弃").click();
      await until(() => q(".action-badge")?.textContent === "5", "badge after abandon");
      q("[data-kind=review] .action-jump").click();
      await until(() => document.activeElement?.id === "attempt-d0000000000000001", "review jump");
    }
    report.title = q(".top-title").textContent;
    if (!redispatch) {
      const cards = () => [...document.querySelectorAll(".action-card")];
      const count = n => q(".action-badge")?.textContent === String(n);
      const home = async () => {
        q('.action-entry[data-page=actions]').click();
        await until(() => q(".action-heading h1")?.textContent === "待处理", "pending heading");
      };
      const pick = (name, value) => {
        const select = q('select[aria-label="' + name + '"]');
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      };
      if (!q('.action-entry[data-page=actions]').textContent.includes("待处理")) throw new Error("missing pending entry");
      await home();
      q("[data-kind=approval] .action-jump").click();
      await until(() => !!q(".denycard button"), "permission decision");
      [...q(".denycard").querySelectorAll("button")].find(b => b.textContent === "拒绝").click();
      await until(() => count(4), "permission handled");
      await home();
      q("[data-kind=question] [data-command=resolve]").click();
      await until(() => count(3) && !q("[data-kind=question]"), "archive removes only the handled question");
      q('[data-view="archived"]').click();
      await until(() => q(".action-heading h1")?.textContent === "已归档" && cards().length === 2, "archive view");
      if (!count(3) || cards()[0].dataset.kind !== "question" || q(".action-card [data-command]") ||
          cards().some(c => !c.querySelector("time") || !c.textContent.includes("查看原对话"))) throw new Error("unsafe archive actions");
      if (archiveShot) {
        console.log("__SIZE__:1180,780");
        await wait(300);
        console.log("__SHOT__:" + archiveShot);
        await wait(3100);
      }
      pick("筛选项目", "project1");
      await until(() => cards().length === 1 && cards()[0].dataset.kind === "approval", "archive project");
      pick("筛选项目", "");
      pick("筛选事项类型", "question");
      await until(() => cards().length === 1 && cards()[0].dataset.kind === "question", "archive kind");
      q('[data-view="pending"]').click();
      await until(() => cards().length === 3 && count(3), "archive does not change pending filters or count");
      q('[data-view="archived"]').click();
      await until(() => !!q("[data-kind=question] .action-jump"), "open history again");
      q("[data-kind=question] .action-jump").click();
      await until(() => q(".top-title")?.textContent === "统一色彩变量" && !q(".action-center"), "archive deep link");
      report.archived = (await window.mao.listActions("archived")).map(a => a.kind).sort();
    }
  } catch (e) {
    report.error = String(e);
  }
  await window.mao.stageBlob("report.json", "application/json", new TextEncoder().encode(JSON.stringify(report)));
  // Let the fixture finish its live tasks before asking the real tray to quit.
  for (let i = 0; i < 40; i++) {
    await window.mao.listActions();
    if (!(await window.mao.listRuns()).some(r => r.status === "running")) break;
    await wait(100);
  }
  console.log("__QUIT__");
}

export async function recoveryWorkflow(t, { projects, runs, events }, redispatch = false) {
  const dir = mkdtempSync(join(tmpdir(), "studio-recover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const home = join(dir, "home"), profile = join(dir, "profile"), data = join(profile, "data");
  const dispatch = join(data, "dispatch");
  const json = (file, obj) => writeFileSync(file, JSON.stringify(obj));
  for (const p of projects) p.folder = join(dir, p.id);
  for (const f of [home, data, ...projects.map(p => p.folder)]) mkdirSync(f, { recursive: true });
  json(join(data, "settings.json"), { keepAwake: false, smartSplit: true, claudeModel: "sonnet", codexModel: "model-test", codexEffort: "medium" });
  json(join(data, "projects.json"), projects);
  const store = new DispatchStore(dispatch);
  const runDir = id => join(profile, "runs", id);
  const env = {
    HOME: home, SHELL: "/bin/sh", TMPDIR: dir + "/", PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    USER: process.env.USER, LOGNAME: process.env.USER, LANG: "en_US.UTF-8", CODEX_HOME: join(home, ".codex"),
    CLAUDE_PATH: "/usr/bin/true", CODEX_PATH: "/usr/bin/true", DSH_PATH: "/usr/bin/true",
    MAO_USER_DATA: profile, MAO_SHELL_ENV_DONE: "1", MAO_DEMO_MODE: "1", MAO_NO_AUTO_LOGIN: "1",
  };
  const work = projects[2].folder;
  if (redispatch) {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "node"));
    env.PATH = bin + ":" + env.PATH;
    env.CLAUDE_PATH = join(bin, "claude");
    env.CODEX_PATH = join(bin, "codex");
    for (const [exe, source] of [[env.CLAUDE_PATH, "./action-lead.mjs"], [env.CODEX_PATH, "./workflow-cli.mjs"]])
      writeFileSync(exe, "#!/usr/bin/env node\nimport(" + JSON.stringify(new URL(source, import.meta.url).href) + ");\n", { mode: 0o755 });
  }
  const theme = join(work, "theme.css");
  writeFileSync(theme, "before");
  let taskId;
  try {
    for (const m of runs) {
      m.workdir = projects.find(p => p.id === m.projectId).folder;
      m.titleBy = "user";
      mkdirSync(runDir(m.id), { recursive: true });
      if (m.id === "r3") {
        m.status = "running";
        const log = events[m.id];
        log.pop(); // A real scheduler crash will generate the interruption.
        if (redispatch) log.at(-1).task = "构建本地样例";
        const child = fork(new URL("../../../packages/bridge/test/phase2-worker.mjs", import.meta.url), [], {
          execArgv: [], env: { ...env, MAO_PROJECT_DIR: work, MAO_CONVERSATION_ID: m.id, MAO_TURN_ID: "test",
            MAO_LOG_DIR: runDir(m.id), MAO_CAPACITY_DIR: dispatch,
            P2_JOB: JSON.stringify({ who: "codex", task: log.at(-1).task, writePaths: [redispatch ? "fixture.json" : "theme.css"] }) },
        });
        try {
          taskId = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error("worker did not start")), 5000);
            child.on("message", message => {
              if (message.what === "submitted") taskId = message.taskId;
              if (message.what === "started") { clearTimeout(timeout); resolve(taskId); }
            });
          });
          assert.equal(store.get(taskId).state, "running");
          log.at(-1).id = taskId;
        } finally {
          if (child.exitCode === null && !child.signalCode) {
            const exit = once(child, "exit");
            child.kill("SIGKILL");
            await exit;
          }
        }
        if (!redispatch) writeFileSync(theme, "edited");
      } else if (m.status === "running") {
        // Place the review several history pages behind the live tail.
        if (m.id === "r1") for (let i = 0; i < 600; i++) events[m.id].push({
          k: "text", text: "进度 " + i, t: m.lastAt + i, seq: events[m.id].length + 1,
        });
        // The test process is the live owner for the other fixture conversations.
        store.save({ id: "alive-" + m.id, pid: process.pid, runId: m.id, state: "running", task: m.title,
          cwd: m.workdir, project: m.workdir, binding: { paths: [], root: "", revision: 0, digests: [] } });
      }
      json(join(runDir(m.id), "meta.json"), m);
      writeFileSync(join(runDir(m.id), "events.jsonl"), events[m.id].map(e => JSON.stringify(e)).join("\n") + "\n");
    }
  } finally { store.close(); }
  const script = join(dir, "check.js");
  const shot = !redispatch && process.env.STUDIO_PHASE2_CAPTURE;
  writeFileSync(script, "(" + inspect.toString() + ")(..." +
    JSON.stringify([shot || "", redispatch, process.env.STUDIO_ARCHIVE_CAPTURE || ""]) + ")");
  const desktop = fileURLToPath(new URL("../", import.meta.url));
  const launch = promisify(execFile)(electron, [desktop, "--disable-background-networking", "--no-first-run"], {
    timeout: 30000, killSignal: "SIGKILL", cwd: desktop, env: { ...env, MAO_UI_SCRIPT: script },
  });
  const staging = join(profile, "attachments", "_staging");
  const finish = async () => {
    for (let i = 0; i < 140; i++) {
      let report;
      try {
        const files = readdirSync(staging).flatMap(d => readdirSync(join(staging, d)).map(f => join(staging, d, f)));
        report = JSON.parse(readFileSync(files.find(f => f.endsWith("report.json")), "utf8"));
      } catch { await delay(100); continue; }
      const db = new DispatchStore(dispatch);
      try {
        report.owners = db.active().length;
        for (const task of db.active()) db.settle(task.id, true);
      } finally { db.close(); }
      return report;
    }
    throw new Error("Electron did not finish the workflow");
  };
  const [, report] = await Promise.all([launch, finish()]);
  const log = readFileSync(join(runDir("r3"), "events.jsonl"), "utf8");
  assert.ok(!report.error, JSON.stringify(report) + log.slice(-1800));
  assert.equal(report.owners, 4);
  assert.deepEqual(report.actions.sort(), ["approval", "conflict", "interrupted", "question", "review", "verification"]);
  if (redispatch) {
    const history = log.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.equal(history.filter(e => e.k === "delegate" && e.recoveryOf === taskId).length, 1);
    assert.equal(history.filter(e => e.k === "task_started").length, 1);
    assert.ok(history.some(e => e.k === "task_review" && e.approved));
    assert.ok(history.some(e => e.k === "verification" && e.source === "snapshot" && e.passed));
    assert.equal(JSON.parse(readFileSync(join(work, "fixture.json"), "utf8")).result, "回归测试");
  } else {
    assert.deepEqual(report.archived, ["approval", "question"]);
    assert.match(report.warning, /SHA-256/);
    assert.equal(report.title, "交付面板与批量审查");
    assert.equal(readFileSync(theme, "utf8"), "edited");
  }
  const db = new DispatchStore(dispatch);
  try {
    assert.equal(db.get(taskId), undefined);
    assert.equal(db.active().length, 0);
  } finally { db.close(); }
}
