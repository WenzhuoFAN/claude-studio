// Real main process, preload, MCP bridge, SQLite and renderer. Only the two
// local worker executables and historical benchmark observations are fixtures.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import electron from "electron";

const teamSettings = { groupPresets: [{ id: "team", name: "工程协作组", lead: "claude", members: [{ id: "codex", role: "组员" }] }], defaultGroupId: "team" };

async function inspect(shots) {
  const report = {};
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const q = s => document.querySelector(s);
  const all = s => Array.from(document.querySelectorAll(s));
  const until = async (ok, msg) => {
    for (let i = 0; i < 160; i++) {
      if (await ok()) return;
      await wait(60);
    }
    throw new Error(msg + " / " + document.body.innerText.slice(0, 900));
  };
  const shot = async name => {
    if (!shots) return;
    await document.fonts.ready;
    console.log("__SHOT__:" + shots + "/" + name + ".png");
    await wait(3150);
  };
  const pick = (label, value) => {
    const select = q('select[aria-label="' + label + '"]');
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const api = window.mao;
  const start = async (project, title) => {
    const m = await api.startRun(title, project, { groupId: "team", permission: "whitelist", codexModel: "model-test", codexEffort: "medium" });
    await api.renameRun(m.id, title);
    await until(async () => {
      const r = (await api.listRuns()).find(x => x.id === m.id);
      return r && r.status !== "running" && r.quotaPause?.state !== "saving";
    }, "turn did not settle");
    return api.getRun(m.id);
  };
  try {
    console.log("__SIZE__:1420,975");
    await until(() => q('[data-page="control"]'), "navigation");
    const done = await start("store", "修复购物车折扣计算");
    report.done = done.meta.id;
    if (!done.events.some(e => e.rework?.state === "passed")) throw new Error("repair " + JSON.stringify(done.events.slice(-5)));
    const held = await start("orders", "核对订单金额舍入规则");
    report.held = held.meta.id;
    if (!held.events.some(e => e.rework?.state === "held")) throw new Error("missing handoff " + JSON.stringify(held.events.slice(-5)));
    const pending = await start("design", "补齐暗色模式组件快照");
    report.pending = pending.meta.id;
    if (pending.meta.quotaPause?.state !== "scheduled") throw new Error("quota " + JSON.stringify(pending.events.slice(-5)));
    q('[data-page="control"]').click();
    await until(() => q('[data-tab="efficiency"]'), "efficiency in control center");
    q('[data-tab="efficiency"]').click();
    await until(() => all(".leader-scroll tbody tr").length >= 4 && all(".budget-row").length === 3, "ranking");
    report.labels = q(".leader-scroll").innerText;
    await shot("efficiency");
    pick("分析项目", "store");
    pick("时间范围", "7");
    pick("任务类型", "code");
    await until(() => all(".budget-row").length === 1 && all(".leader-scroll tbody tr").length === 1, "filtering");
    const toggle = q(".delivery-toggle");
    toggle.click();
    await until(() => toggle.getAttribute("aria-checked") === "false" && !toggle.disabled, "disable ranking");
    report.disabled = (await api.getSettings()).deliveryRanking;
    toggle.click();
    await until(() => toggle.getAttribute("aria-checked") === "true" && !toggle.disabled, "enable ranking");
    q(".budget-edit").click();
    await until(() => q(".budget-form input"), "edit budget");
    const input = q(".budget-form input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "3250000");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    q(".budget-form button").click();
    await until(() => q(".budget-values")?.innerText.includes("3,250,000"), "budget saved");
    report.budget = (await api.getSettings()).projectTokenBudgets.store;
    console.log("__SIZE__:1100,710");
    await wait(350);
    await until(() => innerWidth === 1100, "narrow layout");
    const page = q(".efficiency-view");
    if (page.scrollWidth > page.clientWidth + 1) throw new Error("analytics overflow");
    console.log("__SIZE__:1420,975");
    await wait(350);
    if (!q(".control-center")) q('[data-page="control"]').click();
    await until(() => q('[data-tab="actions"]'), "unified action tab");
    q('[data-tab="actions"]').click();
    await until(() => q('[data-kind=quota] [data-command=continue-quota]') && q('[data-kind=verification]'), "quota and rework actions");
    report.actionCount = all(".action-card").length;
    report.items = (await api.listActions()).map(i => [i.kind, i.detail, i.blocked]);
    await shot("autonomy");
    q('[data-kind=verification] .action-jump').click();
    await until(() => q(".repair-evidence"), "open rework panel");
    if (!q(".chat")?.innerText.includes("前置任务挂起") || !q(".chat .resultbar")?.innerText.includes("等待人工核对"))
      throw new Error("A parked task was presented as an interruption or generic error");
    q(".repair-evidence").scrollIntoView({ block: "center" });
    await shot("rework");
    if (!q(".control-center")) q('[data-page="control"]').click();
    await until(() => q('[data-tab="actions"]'), "unified action tab");
    q('[data-tab="actions"]').click();
    await until(() => q('[data-kind=quota] .action-jump'), "open quota item");
    q('[data-kind=quota] .action-jump').click();
    await until(() => q(".quota-resume [data-command=cancel-quota]"), "quota panel");
    if (q(".banner")?.innerText.includes("DeepSeek") || !q(".chat .resultbar")?.innerText.includes("等待额度恢复"))
      throw new Error("Irrelevant agent warning or incorrect pause status");
    await shot("quota");
    q(".quota-resume [data-command=cancel-quota]").click();
    await until(async () => !(await api.listActions()).some(a => a.kind === "quota") && !q(".quota-resume"), "plan cancelled");
    report.left = (await api.listActions()).map(a => a.kind);
  } catch (error) {
    report.error = String(error.stack || error);
    await shot("debug");
  }
  await api.stageBlob("phase3-report.json", "application/json", new TextEncoder().encode(JSON.stringify(report)));
  console.log("__QUIT__");
}

function isolatedDesktop(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-p3-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(dir, "home"), bin = path.join(dir, "bin"), profile = path.join(dir, "profile"), data = path.join(profile, "data");
  for (const p of [home, bin, data]) fs.mkdirSync(p, { recursive: true });
  const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  for (const exe of ["claude", "codex"]) fs.writeFileSync(path.join(bin, exe),
    "#!/usr/bin/env node\nimport(" + JSON.stringify(new URL("./phase3-cli.mjs", import.meta.url).href) + ");\n", { mode: 0o755 });
  const driver = path.join(dir, "app.js");
  const desktop = fileURLToPath(new URL("../", import.meta.url));
  const launch = code => {
    fs.writeFileSync(driver, code);
    return promisify(execFile)(electron, [desktop, "--disable-background-networking", "--no-first-run"], {
    timeout: 68000, killSignal: "SIGKILL", cwd: desktop, env: {
      HOME: home, SHELL: "/bin/sh", PATH: bin + ":/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8", TMPDIR: dir + "/",
      USER: process.env.USER, LOGNAME: process.env.LOGNAME, CODEX_HOME: path.join(home, ".codex"),
      CLAUDE_PATH: path.join(bin, "claude"), CODEX_PATH: path.join(bin, "codex"), DSH_PATH: "/usr/bin/true",
      MAO_USER_DATA: profile, MAO_DEMO_MODE: "1", MAO_NO_AUTO_LOGIN: "1", MAO_SHELL_ENV_DONE: "1", MAO_UI_SCRIPT: driver,
    },
  });
  };
  return { dir, home, profile, data, launch, json };
}

test("Phase 3 full desktop • verified repair, human handoff, scheduled quota, local ranking and budget controls",
  { skip: process.platform !== "darwin", timeout: 75_000 }, async t => {
    const { dir, profile, data, json, launch } = isolatedDesktop(t);
    const projects = ["store", "orders", "design"].map((id, n) => ({ id, name: ["星图商城", "订单服务", "设计系统"][n],
      folder: path.join(dir, id), allowRules: [] }));
    const budgets = { store: 2000000, orders: 1500000, design: 1000000 };
    json(path.join(data, "settings.json"), { ...teamSettings, smartSplit: true, keepAwake: false, claudeModel: "sonnet", codexModel: "model-test",
      codexEffort: "medium", projectTokenBudgets: budgets, deliveryRanking: true, maxAutoRework: 2 });
    json(path.join(data, "projects.json"), projects);
    for (const [i, p] of projects.entries()) {
      fs.mkdirSync(p.folder);
      if (i === 2) fs.writeFileSync(path.join(p.folder, "palette.css"), "html { color-scheme: dark }");
      const history = path.join(data, "dispatch", "history-" + p.id);
      const older = path.join(profile, "runs", "r" + i);
      for (const folder of [history, older]) fs.mkdirSync(folder, { recursive: true });
      const at = Date.now() - 86400_000 * (10 + i);
      const rows = [];
      for (const [j, who] of ["codex", "claude", "gemini", "deepseek"].entries()) {
        for (let k = 0; k < 5 + j; k++) {
          const id = "d" + String(1000 * i + 100 * j + k).padStart(16, "0");
          const failed = k < j;
          const base = { who, kind: "edit", adapter: "cli", category: ["code", "test", "review", "docs", "desktop"][(j + k + i) % 5],
            model: "local", ok: true, at: at + k, id, seconds: 35 + (j * 47 + k * 13 + i) % 90, tokens: 7800 + k * 299 + (4 - j) * 1360 };
          rows.push({ ...base, verified: !failed });
          if (failed) rows.push({ ...base, retryOf: id, id: id + "a", verified: k !== 2, tokens: 3000, at: at + k + 10 });
        }
      }
      json(path.join(history, "dispatch-history.json"), rows);
      json(path.join(older, "meta.json"), { id: "r" + i, projectId: p.id, title: ["优化商品列表加载", "对账单导出", "整理组件使用规范"][i],
        titleBy: "user", workdir: p.folder, status: "done", startedAt: at, endedAt: at + 400000, lastAt: at + 400000,
        options: { groupId: "default" }, tokens: { codex: [1275600, 1254000, 462000][i], claude: 82800 } });
      fs.writeFileSync(path.join(older, "events.jsonl"), "");
    }
    const shots = process.env.STUDIO_PHASE3_CAPTURE || "";
    await launch("(" + inspect.toString() + ")(" + JSON.stringify(shots) + ")");
    const staging = path.join(profile, "attachments", "_staging");
    const file = fs.readdirSync(staging, { recursive: true }).find(f => f.endsWith("phase3-report.json"));
    const report = JSON.parse(fs.readFileSync(path.join(staging, file), "utf8"));
    assert.ok(!report.error, JSON.stringify(report));
    assert.equal(report.disabled, false);
    assert.equal(report.budget, 3250000);
    assert.equal(report.actionCount, 2);
    assert.deepEqual(report.left, ["verification"]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(projects[0].folder, "cart.json"), "utf8")).total, 100);
    const log = id => fs.readFileSync(path.join(profile, "runs", id, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    const records = log(report.done);
    assert.equal(records.filter(e => e.k === "task_review" && e.approved).length, 2);
    assert.equal(records.filter(e => e.k === "task_started").length, 3);
    assert.equal(log(report.held).filter(e => e.k === "task_started").length, 2);
    assert.equal(log(report.pending).filter(e => e.k === "user").length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, "runs", report.pending, "meta.json"), "utf8")).status, "stopped");
    if (shots) for (const photo of ["efficiency", "autonomy", "rework", "quota"]) assert.ok(fs.statSync(path.join(shots, photo + ".png")).size > 10000);
  });


test("Phase 3 real application restart consumes a stored plan once even when the resumed CLI reports another reset",
  { skip: process.platform !== "darwin", timeout: 40_000 }, async t => {
    const { dir, home, profile, data, launch, json } = isolatedDesktop(t);
    const folder = path.join(dir, "restart");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "main.ts"), "let n = 4;\n");
    json(path.join(data, "projects.json"), [{ id: "restart", name: "重启试验", folder, allowRules: [] }]);
    json(path.join(data, "settings.json"), { ...teamSettings, keepAwake: false, claudeModel: "sonnet", geminiBackground: false });
    const driver = async start => {
      const api = window.mao;
      try {
        if (start) await api.startRun("继续校验导入数据", "restart", { groupId: "team", permission: "whitelist", codexModel: "", codexEffort: "" });
        for (let i = 0; i < 120; i++) {
          const [m] = await api.listRuns();
          if (start ? m?.quotaPause?.state === "scheduled" : m?.resumedTicket && m.status === "failed") break;
          await new Promise(r => setTimeout(r, 90));
        }
      } finally { console.log("__QUIT__"); }
    };
    await launch("(" + driver.toString() + ")(true)");
    const runs = path.join(profile, "runs"), run = path.join(runs, fs.readdirSync(runs)[0]);
    const meta = () => JSON.parse(fs.readFileSync(path.join(run, "meta.json"), "utf8"));
    const ticket = meta().quotaPause;
    assert.equal(ticket?.state, "scheduled", JSON.stringify(meta()));
    await launch("(" + driver.toString() + ")(false)");
    assert.equal(meta().resumedTicket, ticket.id, JSON.stringify(meta()));
    assert.equal(meta().quotaPause, undefined);
    assert.equal(meta().status, "failed");
    assert.equal(fs.readFileSync(path.join(home, "quota-attempts"), "utf8"), "start\nresume\n");
    assert.equal(fs.readFileSync(path.join(folder, "main.ts"), "utf8"), "let n = 4;\n");
  });

test("a clean desktop waits for a user-created group, retains the draft, and never silently pins or replaces a deleted preset",
  { skip: process.platform !== "darwin", timeout: 40_000 }, async t => {
    const { dir, data, profile, launch, json } = isolatedDesktop(t);
    const folder = path.join(dir, "example");
    fs.mkdirSync(folder);
    json(path.join(data, "projects.json"), [{ id: "example", name: "协作示例", folder, allowRules: [] }]);
    json(path.join(data, "settings.json"), { keepAwake: false, geminiBackground: false });
    const driver = async shots => {
      const api = window.mao;
      const report = {};
      const q = s => document.querySelector(s);
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const until = async (ok, msg) => {
        for (let i = 0; i < 100; i++) {
          if (await ok()) return;
          await wait(50);
        }
        throw new Error(msg + " / " + document.body.innerText.slice(-560));
      };
      const pick = (el, value) => { el.value = value; el.dispatchEvent(new Event("change", { bubbles: true })); };
      const type = (el, value) => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      try {
        console.log("__SIZE__:1300,850");
        await until(() => q(".proj-new"), "project");
        q(".proj-new").click();
        await until(() => q(".group-prompt button"), "configure");
        for (const groupId of [undefined, "", "default", "removed"]) {
          await api.startRun("不能开始", "example", { groupId }).then(() => { throw new Error("started"); }, e => {
            if (!String(e).includes("工作组")) throw e;
          });
        }
        type(q(".composer textarea"), "请补充订单导出测试");
        await wait(100);
        q(".group-prompt button").click();
        await until(() => q(".s-groups .sec-head button.btn"), "create team");
        if (q(".gp-row")) throw new Error("unexpected preset");
        q(".s-groups .sec-head button.btn").click();
        await until(() => q(".gp-editor"), "editor");
        const lead = q('.gp-editor select[aria-label="组长"]');
        if (lead.value || q(".gp-editor input:checked")) throw new Error("preselected roster");
        if (shots) {
          await document.fonts.ready;
          console.log("__SHOT__:" + shots + "/new-group.png");
          await wait(3150);
        }
        type(q(".gp-editor input"), "订单协作组");
        pick(lead, "claude");
        await until(() => q(".gp-pool input"), "members");
        q('.gp-pool input[value="codex"]').click();
        await wait(100);
        q(".gp-editor .wg-actions .primary").click();
        await until(() => q(".gp-row") && !q(".gp-editor"), "saved");
        const saved = await api.getGroupPresets();
        report.group = saved.groupPresets[0];
        if (saved.defaultGroupId || saved.groupPresets.length !== 1) throw new Error("implicit preference");
        q(".gp-actions button").click();
        await until(() => q(".gp-row.cur"), "pin explicit preference");
        if (shots) {
          console.log("__SHOT__:" + shots + "/groups.png");
          await wait(3150);
        }
        q(".gp-actions button").click();
        await until(() => !q(".gp-row.cur"), "unpin preference");
        q(".settings .back").click();
        await until(() => q(".group-prompt select"), "return to draft");
        pick(q(".group-prompt select"), report.group.id);
        await until(() => !q(".group-prompt") && q(".wg-toggle")?.innerText.includes("订单协作组"), "pick group");
        report.pinned = !!(await api.getGroupPresets()).defaultGroupId;
        await api.saveGroupPreset(null, report.group.id);
        await until(() => q(".group-prompt") && !q(".wg-toggle"), "removed preset");
        report.draft = q(".composer textarea").value;
        report.started = (await api.listRuns()).length;
      } catch (error) { report.error = String(error.stack || error); }
      await api.stageBlob("groups.json", "application/json", new TextEncoder().encode(JSON.stringify(report)));
      console.log("__QUIT__");
    };
    await launch("(" + driver.toString() + ")(" + JSON.stringify(process.env.STUDIO_PHASE3_CAPTURE || "") + ")");
    const staging = path.join(profile, "attachments", "_staging");
    const file = fs.readdirSync(staging, { recursive: true }).find(f => f.endsWith("groups.json"));
    const report = JSON.parse(fs.readFileSync(path.join(staging, file), "utf8"));
    assert.ok(!report.error, JSON.stringify(report));
    assert.equal(report.group.lead, "claude");
    assert.deepEqual(report.group.members, [{ id: "codex", role: "组员" }]);
    assert.equal(report.pinned, false);
    assert.equal(report.draft, "请补充订单导出测试");
    assert.equal(report.started, 0);
    if (process.env.STUDIO_PHASE3_CAPTURE) for (const name of ["new-group", "groups"])
      assert.ok(fs.statSync(path.join(process.env.STUDIO_PHASE3_CAPTURE, name + ".png")).size > 10000);
  });
