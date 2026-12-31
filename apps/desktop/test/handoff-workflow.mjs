// Two desktop processes, independent profiles/key stores and the actual account server.
// No production account, mail or user workspace is involved.
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import electron from "electron";
import { createAccountServer } from "../../accounts/server.mjs";

const run = promisify(execFile);
const desktop = fileURLToPath(new URL("../", import.meta.url));
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.isBuffer(data) || typeof data === "string" ? data : JSON.stringify(data));
};
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));

async function exercise(side, workspace, shots, report) {
  const mao = window.mao, delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const check = (ok, text) => { if (!ok) throw new Error(text); };
  const element = async css => {
    for (let i=0; i<160; i++) {
      const el = document.querySelector(css);
      if (el) return el;
      await delay(75);
    }
    throw new Error(css + " " + document.body.innerText.slice(-600));
  };
  const click = async css => (await element(css + ":enabled")).click();
  const shot = async label => {
    const modal = document.querySelector(".device-dialog");
    if (modal) check(modal.scrollWidth <= modal.clientWidth + 1 && modal.getBoundingClientRect().bottom <= innerHeight, "dialog overflow");
    if (!shots) return;
    console.log("__SHOT__:" + shots + "/" + label + ".png");
    await delay(2800);
  };
  const until = async (find, what) => {
    let state;
    for (let i = 0; i < 200; i++) {
      state = await mao.getHandoffs(i % 6 === 0);
      const found = find(state);
      if (found) return found;
      await delay(200);
    }
    throw new Error(what + " " + JSON.stringify(state));
  };
  try {
    const challenge = await mao.requestAccountEmail("handoff@example.test");
    const status = await mao.loginAccountEmail(challenge, "31415926", false);
    check(status.mode === "account", "login");
    await mao.renameAccountDevice(side);
    await mao.setDefaultWorkdir(workspace);
    if (side === "source") {
      const peer = await until(s => s.devices.find(d => !d.current && d.online && d.name === "target"), "other signed-in device");
      check(peer.systemVersion && peer.arch && peer.handoff === 1, "OS capabilities");
      check(!(await mao.getHandoffs()).projects.length, "implicit upload");
      await click('[data-page="control"]');
      await click('[data-tab="folders"]');
      await click('[data-local="ptest"] [data-command="share"]');
      await until(s => s.links.length === 1, "share consent");
      await mao.renameProject("ptest", "交接试验");
      await until(s => s.projects[0]?.name === "交接试验", "metadata update");
      await shot("shared");
      await click('[data-local="ptest"] [data-command="send"]');
      await element(".device-dialog .peer-choice");
      await shot("devices");
      await click('.device-dialog .peer-choice');
      await element(".device-dialog .transfer-choices");
      check(document.querySelector(".device-dialog").innerText.includes("2 个附件"), "incomplete preview");
      await shot("preview");
      await click('.device-dialog [data-command="offer"]');
      const job = await until(s => s.jobs.find(j => j.status === "done"), "waiting for receipt");
      const s = await mao.getHandoffs(true);
      check(s.projects[0].owner === peer.profileId && s.projects[0].revision === 2, "owner");
      check(s.links[0].revision === 1 && s.links[0].localId === "ptest", "old copy");
      check((await mao.listRuns()).length === 2 && (await mao.listProjects()).length === 2, "originals");
      check(!("targetKey" in job || "sourceKey" in job), "wire material in renderer");
      let stale = false;
      try { await mao.previewHandoff("ptest", peer.id); } catch { stale = true; }
      check(stale, "stale snapshot was allowed to send");
      const rejected = await until(s => s.jobs.find(j => j.status === "offered"), "return offer");
      check(!rejected.summary.withCode && rejected.projectId === job.projectId, "return conversation mode");
      await mao.cancelHandoff(rejected.id);
      const home = await until(s => s.jobs.find(j => j.status === "offered" && j.id !== rejected.id), "resend after decline");
      const group = await mao.saveGroupPreset({ id: "", name: "本机组", lead: "claude", members: [] });
      const empty = await mao.planHandoff(home.id);
      check(empty.error && !empty.folder, "conversation-only needs an existing folder");
      const old = (await mao.listProjects()).find(p => p.id === "ptest");
      const taken = await mao.planHandoff(home.id, old.folder);
      check(taken.error, "direct overwrite");
      const prepared = await mao.planHandoff(home.id, workspace + "/already");
      check(!prepared.error && prepared.conflicts.some(p => p.revision === 1), "missing version comparison");
      await mao.acceptHandoff(home.id, prepared.folder, group.id);
      const after = await until(s => s.projects.find(p => p.revision === 3) && s, "final receipt");
      check(after.links.length === 2 && after.links.some(l => l.revision === 3) && after.links.some(l => l.revision === 1), "distinct local copies");
      check((await mao.listRuns()).length === 4, "return lost a conversation");
    } else {
      const job = await until(s => s.jobs.find(j => j.status === "offered"), "waiting for offer");
      const state = await mao.getHandoffs();
      check(state.projects.length === 1 && state.projects[0].name === "交接试验", "project index");
      check(job.summary.runs === 2 && job.summary.attachments === 2 && job.bytes > 4200000, "incomplete package");
      check((await mao.listProjects()).length === 0, "implicit import");
      await click(".handoff-inbox");
      await click('[data-command="receive"]');
      await click(".device-dialog .transfer-new-group");
      const field = await element(".device-dialog .gp-editor input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, "接续");
      field.dispatchEvent(new Event("input", { bubbles: true }));
      const lead = await element('.device-dialog select[aria-label="组长"]');
      lead.value = "claude"; lead.dispatchEvent(new Event("change", { bubbles: true }));
      await click(".device-dialog .wg-actions .primary");
      await element('.device-dialog [data-command="accept"]:enabled');
      const plan = await mao.planHandoff(job.id);
      check(plan.folder !== workspace + "/交接试验" && plan.warning && !plan.error, "collision warning " + JSON.stringify(plan));
      check(plan.groups.length, "missing receiving group");
      const conflict = await mao.planHandoff(job.id, workspace + "/交接试验");
      check(conflict.error, "occupied folder accepted");
      await shot("accept");
      await click('.device-dialog [data-command="accept"]');
      await until(s => s.jobs.some(j => j.status === "done"), "waiting for import");
      await shot("done");
      const [owned] = await mao.listProjects();
      check(owned.name === "交接试验" && owned.folder === plan.folder && owned.permission === "whitelist", "target project");
      const restored = await mao.listRuns();
      check(restored.length === 2 && restored.some(r => !!r.archivedAt), "missing archive");
      for (const m of restored) {
        const log = await mao.getRun(m.id);
        check(m.projectId === owned.id && m.options.groupId === plan.groups[0].id && m.transfer.pending, "continuation");
        check(log.events[0].text === "只在设备里出现" && log.events[0].attachments.length === 1, "lost history");
      }
      const back = async () => {
        const view = await mao.previewHandoff(owned.id, job.source);
        check(view.runs === 2 && view.attachments === 2, "re-exported inventory");
        await mao.sendHandoff(owned.id, job.source, false, []);
      };
      await back();
      const declined = await until(s => s.jobs.find(j => j.status === "cancelled"), "declined");
      check((await mao.getHandoffs()).projects[0].revision === 2, "decline changed owner");
      await back();
      const returned = await until(s => s.jobs.find(j => j.status === "done" && j.id !== job.id), "return receipt");
      check(returned.projectId === job.projectId && declined.projectId === job.projectId, "project identity changed");
      const moved = workspace + "/换个位置";
      const [choice] = await mao.folderChoices(owned.id, moved);
      check(choice.copy && choice.folder.endsWith("换个位置"), "folder choices " + JSON.stringify(choice));
      await mao.relocateProject(owned.id, choice);
      check((await mao.listProjects())[0].folder === choice.folder, "project folder unchanged");
      const runs = await mao.listRuns();
      check(runs.length === 2 && runs.every(r => r.workdir === choice.folder && r.transfer.pending), "conversations left in the old folder");
    }
    await report({ ok: true });
  } catch (error) { await report({ error: error.message }); }
}

test("device transfer in two signed-in desktop processes preserves history, assets, device isolation and the source", {
  skip: process.platform === "linux" && !process.env.DISPLAY, timeout: 130000,
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-account-flow-"));
  const server = createAccountServer({ origin: "http://127.0.0.1", database: path.join(root, "accounts.sqlite"), encryptionKey: randomBytes(32).toString("hex") },
    { allowHttp: true, sendCode: async () => {}, verificationCode: () => "31415926" });
  // A lost response must not create a second project or advance the revision twice.
  const requests = [];
  let lostPush = false, lostFinish = false;
  server.prependListener("request", (req, res) => {
    if (!req.url.startsWith("/v1/handoffs/")) return;
    const route = req.url.slice(13);
    requests.push(route);
    const lose = (route === "push" && !lostPush) || (route === "finish" && !lostFinish);
    if (lose) {
      if (route === "push") lostPush = true;
      else lostFinish = true;
      res.end = () => { res.destroy(); return res; };
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  t.after(async () => { server.close(); await once(server, "close"); fs.rmSync(root, { recursive: true, force: true }); });
  const source = path.join(root, "source"), target = path.join(root, "target");
  const folder = path.join(source, "workspace", "交接原件");
  const keep = path.join(target, "workspace", "交接试验", "不要覆盖.txt");
  write(keep, "本地原件");
  const prepared = path.join(source, "workspace", "already");
  write(path.join(prepared, "local.txt"), "只有本机的代码");
  write(path.join(folder, "main.ts"), "export {}");
  write(path.join(folder, ".env"), "TOKEN=example");
  write(path.join(folder, "node_modules", "ignore.txt"), "generated");
  write(path.join(source, "data", "projects.json"), [{ id: "ptest", name: "交接原件", folder, createdAt: 1, permission: "full" },
    { id: "pprivate", name: "从未同步的项目", folder: path.join(source, "private"), createdAt: 2 }]);
  const attachments = [randomBytes(5555555), Buffer.from("附件二")];
  for (const [i, data] of attachments.entries()) {
    const id = "example" + i, name = "附件" + i + ".dat";
    const file = path.join(source, "attachments", id, name);
    write(file, data);
    write(path.join(source, "runs", id, "meta.json"), { id, title: "对话" + i, workdir: folder, projectId: "ptest",
      status: "done", startedAt: 100, endedAt: 122, ...(i ? { archivedAt: 123 } : {}), options: { groupId: "foreign" } });
    write(path.join(source, "runs", id, "events.jsonl"), JSON.stringify({
      k: "user", text: "只在设备里出现", t: 100, seq: 1, attachments: [{ name, path: file, size: data.length }],
    }) + "\n");
  }
  async function launch(side) {
    const profile = path.join(root, side), script = path.join(root, side + ".js");
    const workspace = path.join(profile, "workspace"), report = side + ".json";
    write(script, "(" + exercise + ")(" + JSON.stringify(side) + "," + JSON.stringify(workspace) + "," + JSON.stringify(process.env.STUDIO_HANDOFF_PREVIEW || "") + ",async result=>{" +
      "await window.mao.stageBlob(" + JSON.stringify(report) + ",'application/json',new TextEncoder().encode(JSON.stringify(result)));console.log('__QUIT__')})");
    await run(electron, [desktop, "--disable-background-networking", "--no-first-run"], {
      cwd: desktop, timeout: 100_000, killSignal: "SIGKILL",
      env: { HOME: os.homedir(), TMPDIR: os.tmpdir(), SHELL: "/bin/sh", USER: process.env.USER, LOGNAME: process.env.USER,
        LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin:/usr/sbin:/sbin", CODEX_HOME: path.join(profile, ".codex"),
        ...(process.platform === "win32" ? { ...process.env, USERPROFILE: profile } : {}),
        MAO_USER_DATA: profile, MAO_ACCOUNT_TEST_ORIGIN: origin, MAO_ACCOUNT_TEST_KEY: randomBytes(32).toString("hex"),
        MAO_SHELL_ENV_DONE: "1", MAO_DEMO_MODE: "1", MAO_NO_AUTO_LOGIN: "1", MAO_UI_SCRIPT: script },
    });
    const staged = path.join(profile, "attachments", "_staging");
    const file = fs.readdirSync(staged, { recursive: true }).map(p => path.join(staged, p)).find(p => p.endsWith(report));
    assert.ok(file, "missing report for " + side);
    return read(file);
  }
  const reports = await Promise.all([launch("source"), launch("target")]);
  assert.ok(reports.every(r => r.ok), JSON.stringify(reports));
  assert.ok(lostPush && lostFinish && requests.indexOf("accept") < requests.indexOf("push"));
  const [imported] = read(path.join(target, "data", "projects.json"));
  assert.equal(fs.readFileSync(keep, "utf8"), "本地原件");
  assert.equal(fs.readFileSync(path.join(imported.folder, "main.ts"), "utf8"), "export {}");
  assert.ok(!fs.existsSync(path.join(imported.folder, ".env")) && !fs.existsSync(path.join(imported.folder, "node_modules")));
  assert.deepEqual(fs.readdirSync(prepared).filter(f => f !== ".DS_Store"), ["local.txt"]);
  assert.equal(fs.readFileSync(path.join(prepared, "local.txt"), "utf8"), "只有本机的代码");
  assert.equal(read(path.join(source, "data", "projects.json")).length, 3);
  const restored = fs.readdirSync(path.join(target, "runs"));
  assert.equal(restored.length, 2);
  for (const id of restored) {
    const m = read(path.join(target, "runs", id, "meta.json"));
    const i = Number(m.title.slice(-1));
    assert.deepEqual(fs.readFileSync(path.join(target, "attachments", id, "附件" + i + ".dat")), attachments[i]);
    assert.deepEqual(fs.readFileSync(path.join(source, "attachments", "example" + i, "附件" + i + ".dat")), attachments[i]);
  }
  for (const profile of [source, target])
    assert.equal(fs.readdirSync(path.join(profile, "data"), { recursive: true }).filter(name => name.endsWith(".starweave")).length, 0);
  for (const name of ["accounts.sqlite", "accounts.sqlite-wal"]) {
    const data = fs.readFileSync(path.join(root, name));
    for (const text of ["从未同步的项目", "只在设备里出现", folder, "附件0.dat"]) assert.equal(data.includes(text), false);
  }
});
