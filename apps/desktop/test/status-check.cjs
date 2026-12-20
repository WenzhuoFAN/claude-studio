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
  } finally {
    window.mao.getRun = original;
    window.changed(runs);
    await show();
  }
})()`);
