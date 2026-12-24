// Chat and the task list must describe the same task. Restore the normal fixture afterwards.
module.exports = async (win) =>
  win.webContents.executeJavaScript(`(async () => {
  const original = window.mao.getRun;
  const runs = await window.mao.listRuns();
  const events = (await original("a")).events.slice(0, 3);
  const id = events[1].id;
  const wait = () => new Promise(resolve => setTimeout(resolve, 110));
  const check = (ok, name) => { if (!ok) throw new Error(name); };
  const push = (ev) => events.push({ ...ev, t: Date.now(), seq: events.length + 1 });
  const show = async () => { window.choose("a"); await wait(); };
  try {
    window.mao.getRun = async () => ({ events: events.slice() });
    // Codex led a previous turn, and handled a 30-token delegation under Claude.
    window.changed(runs.map(r => r.id === "a" ? { ...r, tokens: { claude: 100, codex: 90 } } : r));
    push({ k: "delegate_result", id, who: "codex", ok: true, status: "completed", tokens: 30, files: ["a"], reviewId: "pending" });
    await show();
    const state = () => document.querySelector(".chat .delegate .pill").innerText;
    check(state() === "待合并", "Chat called an unapproved proposal complete: " + state());
    check(document.querySelector(".overview-toggle").innerText.includes("190"), "Incorrect total after a lead change");
    const review = document.querySelector(".task-summary .review");
    check(review && !document.querySelector(".task-summary .running"), "Pending merge counted as running");
    review.click();
    await wait();
    push({ k: "task_review", id, approved: false });
    await show();
    check(state() === "已拒绝", "Rejected proposal reported as complete");
    check(document.querySelector(".task-row[data-state=failed]") && document.querySelector(".task-summary .all[aria-pressed=true]"), "Stale filter hid a resolved proposal");
    push({ k: "stderr", text: "old failure" });
    push({ k: "result", ok: true, tokens: 821120, cachedTokens: 675757, outputTokens: 3790, text: "" });
    push({ k: "exit", code: 0 });
    push({ k: "user", text: "second" });
    push({ k: "exit", code: null });
    await show();
    const detail = document.querySelector(".resultbar")?.title ?? "";
    check(["821,120", "675,757", "145,363", "3,790", "缓存读取"].every(value => detail.includes(value)), "Missing per-turn cache breakdown " + detail);
    const box = document.querySelector(".exitbox");
    check(box && !box.innerText.includes("old failure"), "New turn hid its own exit or inherited old diagnostics");

    const edit = "d1111111111111111", next = "d2222222222222222";
    push({ k: "user", text: "审查两个文件" });
    push({ k: "delegate", id: edit, who: "codex", queued: true, task: "编辑文件" });
    push({ k: "delegate_result", id: edit, who: "codex", ok: true, status: "completed", files: ["~ A.ts", "~ B.ts"], reviewId: "r2",
      fileReviews: ["A.ts", "B.ts"].map(path => ({ path, status: "pending" })) });
    push({ k: "verification", id: edit, command: "隔离副本预检", source: "preflight", passed: true, summary: "格式正确" });
    push({ k: "task_review", id: edit, approved: false,
      fileReviews: [{ path: "A.ts", status: "approved_written" }, { path: "B.ts", status: "rejected" }] });
    await show();
    const row = () => [...document.querySelectorAll(".task-row")].find(el => el.innerText.includes("编辑文件"));
    check(row()?.querySelector(".task-state")?.innerText === "部分合并", "Missing partial merge status");
    check(document.querySelector(".task-summary .partial")?.innerText === "部分合并 1", "Missing partial merge filter");
    check(document.querySelector("#del-" + edit + " .pill").innerText === "部分合并", "Chat and panel disagree on partial merge");
    row().querySelector(".task-toggle").click();
    await wait();
    const summary = row().innerText.replace(/\\s+/g, " ");
    for (const text of ["A.ts 已批准写入", "B.ts 已拒绝", "集成测试 等待重新验证", "已提交 2 个文件 · 已写入 1 个文件"])
      check(summary.includes(text), "Missing " + text + " in " + summary);
    const marks = [...row().querySelectorAll(".review-files .workspace-icon")].map(icon => icon.innerHTML);
    check(marks.length === 3 && new Set(marks).size === 3, "Written, rejected and unverified files need marks of different shapes");
    check(!summary.includes("合并已拒绝") && !summary.includes("验证通过"), "False review or integration result");

    push({ k: "delegate", id: next, who: "codex", queued: true, task: "依赖测试", dependsOn: [id], requireVerified: true });
    push({ k: "task_wait", id: next, waitReason: { kind: "verification", taskId: id } });
    await show();
    const tail = [...document.querySelectorAll(".task-row")].at(-1);
    const reason = "等待 #1 完成测试";
    check(tail.querySelector(".task-state").innerText === reason, "Missing test wait in task panel " + tail.innerText);
    check(document.getElementById("del-" + next).innerText.includes(reason), "Missing test wait in chat");
    tail.querySelector(".task-toggle").click();
    await wait();
    check(!tail.innerText.includes("等待空闲成员"), "Waiting for a test appeared as waiting for a free member");
    check(tail.scrollWidth <= tail.clientWidth + 1, "Long wait label overflowed");
  } finally {
    window.mao.getRun = original;
    window.changed(runs);
    await show();
  }
})()`);
