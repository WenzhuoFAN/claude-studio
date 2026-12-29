// Production renderer with offline events. Exercise task actions, filters,
// rework history and sibling navigation together, including the compact pane.
async function checkDispatch() {
  const wait = () => new Promise((resolve) => setTimeout(resolve, 110));
  const check = (condition, text) => {
    if (!condition) throw new Error(text);
  };
  const el = (selector) => document.querySelector(selector);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const click = async (selector) => {
    check(el(selector), "Missing control " + selector);
    el(selector).click();
    await wait();
  };
  const original = window.mao.getRun;
  const originalWork = window.mao.getWork;
  const runs = await window.mao.listRuns();
  // Use a separate pair of conversations so their layout starts from defaults.
  const firstRun = { ...runs[0], id: "dispatch-a" };
  const secondRun = { ...runs[1], id: "dispatch-b" };
  const id = (n) => "d" + String(n).padStart(16, "0");
  const events = [];
  const push = (ev) => events.push({ ...ev, t: Date.now() - 90000 + 100 * events.length, seq: events.length + 1 });
  const request = (n, who, task, other = {}) => push({ k: "delegate", id: id(n), task, who, queued: true, ...other });
  const start = (n) => push({ k: "task_started", id: id(n), ...(n === 2 ? { who: "codex", selection: "启动前改派 · gemini 已不可用" } : {}) });
  const finish = (n, pass) => {
    push({
      k: "delegate_result",
      id: id(n),
      who: "codex",
      ok: true,
      tokens: 10 * n,
      cachedTokens: 2 * n,
      missingUsage: n === 2 ? 1 : undefined,
      durationSec: 15,
      model: "test-model-" + n,
      status: "completed",
      resumed: n === 2,
      files: ["+src/billing-" + n + ".ts"],
    });
    push({ k: "verdict", id: id(n), pass, text: pass ? "退款已去重" : "退款计入两次" });
  };
  push({ k: "user", text: "修正账单和恢复流程" });
  request(1, "codex", "修复账单计算");
  start(1);
  finish(1, false);
  request(2, "gemini", "检查退款重复问题", { parentId: id(1) });
  start(2);
  for (let i = 0; i < 65; i++) push({ k: "worker", id: id(2), who: "codex", kind: "cmd", text: "verify step " + i });
  push({ k: "verification", id: id(2), command: "npm test", passed: true, summary: "12 tests passed" });
  finish(2, true);
  request(3, "gemini", "备份流程。" + "long-description/".repeat(100));
  start(3);
  push({ k: "delegate_result", id: id(3), who: "gemini", status: "timeout", ok: false, files: [], error: "任务超时" });
  request(4, "gemini", "重试备份", { parentId: id(3) });
  start(4);
  push({ k: "worker_tokens", id: id(4), tokens: 123 });
  request(5, "fixed", "检查备份恢复", { dependsOn: [id(4)] });
  const show = async (run) => {
    window.choose(run);
    await wait();
  };
  try {
    window.mao.getRun = async (run) => (run === firstRun.id ? { events: events.slice() } : original("b"));
    window.changed([firstRun, secondRun, { ...runs[1], id: "other", title: "不同项目", projectId: "another" }]);
    await show(secondRun.id);
    await show(firstRun.id);
    if (el(".app.right-closed")) await click(".side-toggle.right");
    check(!el(".viewtoggle") && !el(".task-detail") && !el(".wg-settings") && !el(".overview-body") && !el(".feed-body"), "Default pane isn't collapsed");
    check(all(".task-row").length === 3 && el(".task-meter").getAttribute("aria-valuenow") === "1", "Progress includes retry attempts");
    for (const selector of [".overview-toggle", ".hist.active .hist-meta"]) {
      check(el(selector)?.innerText.includes("≥ 153 tokens"), "Live usage inconsistent " + selector);
    }
    const [short, long] = all(".task-toggle .dispatch-label b");
    check(long.clientHeight > short.clientHeight && long.clientHeight <= short.clientHeight * 2 + 1, "Long title should use two lines");
    check(el(".task-state").innerText === "已通过" && !el(".task-summary .failed"), "Resolved failures are still counted");
    await click(".task-toggle");
    check(all(".task-attempt").length === 2 && el(".task-detail").innerText.includes("第 1 次返工"), "Missing rework chain");
    check(el(".task-toggle").innerText.includes("30s"), "Task time did not include both assignments");
    check(el(".task-totals").innerText.includes("30 tokens") && el(".task-totals").innerText.includes("2 个文件"), "Missing combined work");
    check(!el("#attempt-" + id(1) + " .task-actions"), "Older attempt details should be collapsed");
    await click("#attempt-" + id(1) + " .attempt-title");
    await click("#attempt-" + id(1) + " .task-jump");
    check(el("#del-" + id(1)).classList.contains("flash"), "Historical assignment is unreachable");
    await click("#attempt-" + id(1) + " .attempt-title");
    const content = el(".task-detail").innerText;
    for (const text of ["退款计入两次", "退款已去重", "test-model-2", "12 tests passed", "续接上次", "≥ 20 tokens", "含缓存读取 4", "启动前改派 · gemini 已不可用", "1 次用量未知"])
      check(content.includes(text), "Lost " + text);
    const member = "#attempt-" + id(2);
    await click(member + " .task-actions button:first-child");
    check(all(".actlog li.cmd").length === 60 && el(".actlog").innerText.includes("verify step 64"), "History preview not bounded");
    await click(".actlog button");
    check(all(".actlog li.cmd").length === 65, "Earlier activity unavailable");
    await click(member + " .task-actions button:nth-child(2)");
    check(el(".files").innerText.includes("billing-2.ts"), "Wrong attempt files");
    await click(member + " .task-jump");
    check(el("#del-" + id(2)).classList.contains("flash"), "Wrong attempt targeted in chat");
    await click(".task-toggle");
    check(!el(member), "Task did not collapse");
    await click(".task-toggle");
    check(el(member + " .actlog") && el(member + " .files"), "Task did not restore its process and files after expanding");
    await click(member + " .attempt-title");
    await click(".task-toggle");
    await click(".task-toggle");
    check(!el(member + " .task-actions"), "Explicitly collapsed current attempt reopened by default");
    await click(member + " .attempt-title");
    await click(".wg-toggle");
    check([...el(".wg-head select").options].map((o) => o.text).join() === "请选择工作组,工程组,Codex 组长", "A group is not listed under its own name");
    await click(".task-summary .waiting");
    check(all(".task-row").length === 1 && el(".task-toggle").innerText.includes("等待 #2"), "Filtered dependency renumbered");
    await click(".task-toggle");
    await click(".task-dependency");
    check(all(".task-row").length === 3 && document.activeElement.id === "attempt-" + id(4), "Predecessor not revealed or focused");
    check(el(".task-summary .all[aria-pressed=true]") && el("#attempt-" + id(4)).innerText.includes("第 1 次重试"), "Retry missing");
    await click("#attempt-" + id(4) + " .task-cancel");
    check(window.cancelled === id(4), "Tried to cancel the original instead of the running retry");
    await click(".overview-toggle");
    for (const text of ["3 项任务", "5 次委派", "1 项审查通过", "1 次返工", "1 次重试", "已知缓存读取 6", "有 1 次调用未上报完整用量"])
      check(el(".overview-body").innerText.includes(text), "Overview missing " + text);
    await click(".feed-toggle");
    check(all("button.feed-item").length === 1 && !el(".feed").innerText.includes("不同项目"), "Non-sibling in project feed");
    for (const s of [".panel-body", ".task-list", ".task-detail", ".task-summary", ".dispatch-extras", ".overview-body", ".feed-body"])
      for (const x of all(s)) check(x.scrollWidth <= x.clientWidth + 1, "Horizontal overflow " + s);
    window.boardChanged("project", {
      conversations: {
        [firstRun.id]: { title: "接口与回归测试", status: "waiting", waitingFor: { conversationId: secondRun.id, paths: ["docs.md"] }, claims: [{ path: "src/api.ts" }] },
        [secondRun.id]: { title: "补充开发文档", status: "running", claims: [{ path: "docs.md" }], planStep: "核对参数" },
      },
      notes: [{ id: "notice", from: secondRun.id, to: "all", kind: "decision", text: "先完成文件修改" }],
    });
    await wait();
    check(all("button.feed-item").length === 1 && el(".feed-body").innerText.includes("先完成文件修改"), "Missing decision or duplicate board row");
    for (const text of ["src/api.ts", "docs.md", "核对参数", "正在等待"]) check(el(".feed-body").innerText.includes(text), "Missing board detail " + text);
    await click("button.feed-item");
    check(el(".topbar").innerText.includes("补充开发文档"), "Sibling did not open");
    check(!el(".task-detail") && !el(".wg-settings") && !el(".overview-body") && !el(".feed-body") && el(".panel-body").scrollTop === 0, "Panel state leaked across conversations");
    await show(firstRun.id);
    check(el(".wg-settings") && el(".overview-body") && el(".feed-body"), "Panel sections did not reopen after navigation");
    check(el(member + " .actlog") && el(member + " .files"), "Attempt details did not reopen after navigation");
    // The chat opens on a newer page that holds a retry but not its root. The panel covers the whole conversation
    // and says nothing about pages. The same attempts occur in the overlap once the older page is loaded.
    const whole = (when) => {
      const chain = el("#details-" + id(1));
      check(all(".task-row").length === 3 && !el(".task-older"), "Task missing or doubled " + when);
      check(chain?.querySelectorAll(".task-attempt").length === 2 && chain.innerText.includes("退款计入两次"), "Retry detached from its root " + when);
      check(el(".overview-body").innerText.includes("3 项任务 · 5 次委派"), "Overview incomplete " + when);
      check(!/已加载|更早的消息/.test(el(".panel-body").innerText), "Panel explains the pages of the chat " + when);
    };
    window.mao.getRun = async (_, before) => (before === undefined ? { events: events.slice(5), olderCursor: 5 } : { events: events.slice(0, 6) });
    window.mao.getWork = async () => events.slice(1, 5);
    await show(secondRun.id);
    await show(firstRun.id);
    check(el(".history-older") && !el("#del-" + id(1)), "The chat should start on the newer page");
    whole("on a newer page");
    await click("#attempt-" + id(1) + " .attempt-title");
    await click("#attempt-" + id(1) + " .task-jump");
    await wait();
    check(!el(".history-older") && el("#del-" + id(1))?.classList.contains("flash"), "An older assignment cannot be reached in the chat");
    whole("after loading the older page");
    window.mao.getWork = async () => Promise.reject(new Error("test read failure"));
    await show(secondRun.id);
    await show(firstRun.id);
    check(el(".work-retry") && all(".task-row").length === 3, "A failed read hides the tasks at hand or goes unnoticed");
    window.mao.getWork = async () => events.slice(1, 5);
    await click(".work-retry");
    check(!el(".work-retry"), "Retry did not recover");
    whole("after a failed read");
    // A long list starts with its latest tasks. A conversation without any shows no filler.
    const many = Array.from({ length: 12 }, (_, i) => [
      { k: "delegate", id: id(100 + i), who: "codex", task: "任务 " + (i + 1), queued: false },
      { k: "delegate_result", id: id(100 + i), who: "codex", ok: true, status: "completed", files: [] },
    ]).flat().map((e, i) => ({ ...e, seq: i + 1, t: Date.now() - 60000 + i }));
    window.mao.getRun = async (run) => ({ events: run === secondRun.id ? many : [{ k: "text", text: "只是回答", seq: 1, t: Date.now() }] });
    await show(secondRun.id);
    check(all(".task-row").length === 8 && all(".task-number")[0].innerText === "#5" && el(".task-older").innerText.includes("4 项"), "A long list does not start with its latest tasks");
    await click(".task-older");
    check(all(".task-row").length === 12, "Older tasks cannot be opened");
    await show(firstRun.id);
    check(!el(".task-list") && !/委派任务/.test(el(".panel-body").innerText), "An empty task list still has a filler text");
    // Behind a translucent window a blur cannot hide what is underneath. Whatever floats above text has to be solid.
    const look = document.documentElement.className;
    document.documentElement.className = "glass mac";
    const floating = document.body.appendChild(document.createElement("div"));
    for (const name of ["menu-pop", "optpop", "modal", "help-bubble", "jump-latest", "settings-bar"]) {
      floating.className = name;
      check(getComputedStyle(floating).backgroundColor.startsWith("rgb("), "Text shines through ." + name);
    }
    floating.remove();
    document.documentElement.className = look;
    // Completing tasks without a verdict must not add to the reviewed count.
    push({ k: "delegate_result", id: id(4), who: "gemini", ok: true, tokens: 150, status: "completed", files: [] });
    start(5);
    push({ k: "delegate_result", id: id(5), who: "fixed", ok: true, status: "completed", files: [] });
    push({ k: "exit", code: 0 });
    window.mao.getRun = async () => ({ events: events.slice() });
    window.changed([{ ...firstRun, status: "done", endedAt: Date.now(), tokens: { codex: 30, gemini: 150 } }, secondRun]);
    await show(firstRun.id);
    for (const selector of [".overview-toggle", ".hist.active .hist-meta"]) {
      check(el(selector)?.innerText.includes("180 tokens"), "Live tokens counted again after completion " + selector);
    }
    check(el(".task-progress").innerText.includes("3 / 3 已完成") && el(".task-progress").innerText.includes("1 项审查通过"), "Completion mistaken for review");
    check(
      all(".task-state")
        .map((x) => x.innerText)
        .join() === "已通过,已完成,已完成",
      "Review labels lost",
    );
  } finally {
    window.boardChanged("project", { conversations: {}, notes: [] });
    window.mao.getRun = original;
    window.mao.getWork = originalWork;
    window.changed(runs);
    await show("a");
  }
}

module.exports = async (win) => {
  const [w, h] = win.getContentSize();
  try {
    win.setContentSize(1100, 640);
    await win.webContents.executeJavaScript("(" + checkDispatch.toString() + ")()");
  } finally {
    win.setContentSize(w, h);
  }
};
