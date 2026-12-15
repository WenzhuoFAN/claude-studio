// Optional full macOS workflow. Real desktop, IPC, bridge, logs and file merge.
// The temporary HOME, data directory and CLI programs keep it independent of installed accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
  for (const file of [exe("claude"), exe("codex"), exe("dsh"), path.join(profile, "tools/agy/agy")]) fs.writeFileSync(file, shim, { mode: 0o755 });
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

test("desktop dispatches a staged edit, reviews it, verifies it and runs the dependent task before exit", { skip: process.platform !== "darwin" }, async (t) => {
  const { profile, project, launch } = desktopFixture(t);
  await launch({ MAO_AUTOQUIT: "1", MAO_AUTORUN_WORKDIR: project, MAO_AUTORUN_TASK: "验证多人协作" });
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
  assert.deepEqual(meta.tokens, { claude: 90, codex: 240 });
  assert.equal(JSON.parse(fs.readFileSync(path.join(project, "fixture.json"), "utf8")).result, "回归测试");
  const ofKind = (k) => events.filter((e) => e.k === k);
  assert.equal(ofKind("delegate_result").filter((e) => e.ok).length, 3);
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
    document.querySelector(".composer textarea").dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: transfer }));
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

test("desktop pages long history, stages a real pasted image in chunks and opens the full-size original", { skip: process.platform !== "darwin" }, async (t) => {
  const { profile, project, launch, dir } = desktopFixture(t);
  const work = path.join(profile, "runs", "history");
  fs.mkdirSync(work, { recursive: true });
  const startedAt = Date.now() - 20000;
  fs.writeFileSync(path.join(profile, "data/projects.json"), JSON.stringify([{ id: "p", name: "临时项目", folder: project, createdAt: startedAt }]));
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
});
