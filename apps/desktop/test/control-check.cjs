// The control centre: every project at a glance, with answers, stops and new tasks from there.
module.exports = (win) =>
  win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 120));
  const check = (ok, name) => { if (!ok) throw new Error("Control centre: " + name); };
  const page = () => document.querySelector(".control-center");
  const button = (root, text) => [...root.querySelectorAll("button")].find(b => b.innerText.trim() === text);
  const type = async (field, text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
    field.dispatchEvent(new Event("input", {bubbles: true}));
    await wait();
  };
  const { startRun, steerRun, stopRun } = window.mao;
  try {
    document.querySelector('[data-page="control"]').click();
    await wait();
    const rows = () => [...page().querySelectorAll('[data-group="running"] .cc-row')];
    check(rows().length === 2, "both running conversations belong in the list");
    check(document.querySelector("main.center").inert, "the conversation behind it must not take the focus");

    const sent = [];
    window.mao.steerRun = async (id, text, files, mode) => { sent.push([id, text, mode]); };
    for (const title of ["接口与回归测试", "补充开发文档"]) {
      const row = rows().find(r => r.innerText.includes(title));
      button(row, "补充").click();
      await wait();
      await type(row.querySelector("textarea"), "先看空输入");
      button(row, "发送").click();
      await wait();
      check(!row.querySelector("textarea") && row.querySelector("[role=status]"), "a delivered message needs a confirmation");
    }
    check(JSON.stringify(sent) === JSON.stringify([["a", "先看空输入", "steer"], ["b", "先看空输入", "queue"]]), "wrong delivery " + JSON.stringify(sent));

    let stopped;
    window.mao.stopRun = async id => { stopped = id; };
    rows().find(r => r.innerText.includes("补充开发文档")).querySelector('[data-command="stop"]').click();
    await wait();
    check(stopped === "b", "stopped the wrong conversation");

    const started = [];
    window.mao.startRun = async (text, project, options) => { started.push([text, project, options.permission, options.groupId]); throw new Error("暂时无法启动"); };
    const task = page().querySelector(".cc-assign textarea");
    task.focus();
    await wait();
    await type(task, "更新依赖");
    const send = () => page().querySelector(".cc-send .primary");
    check(send().disabled, "a task without a project must not start");
    const group = page().querySelector('[aria-label="派工工作组"]');
    check(group.value === "team", "Missing explicit default preset");
    group.value = "other";
    group.dispatchEvent(new Event("change", { bubbles: true }));
    page().querySelector(".cc-targets button").click();
    await wait();
    send().click();
    await wait();
    check(started.length === 1 && started[0][0] === "更新依赖" && started[0][2] === "whitelist" && started[0][3] === "other", "wrong start " + JSON.stringify(started));
    check(page().querySelector(".cc-error").innerText.includes("暂时无法启动") && task.value === "更新依赖" && !send().disabled, "a failed start must keep the task");
    window.mao.startRun = async () => ({ id: "a" });
    send().click();
    await wait();
    check(task.value === "" && page().querySelector(".cc-send").innerText.includes("已派给 1 个项目"), "a started task must leave the field");

    const before = await window.mao.listRuns();
    window.changed(before.map(r => r.id === "b" ? { ...r, status: "done", endedAt: Date.now() } : r));
    await wait();
    const result = () => page().querySelector('[data-group="results"] .cc-row');
    check(rows().length === 1 && result()?.innerText.includes("补充开发文档"), "a conversation that ends must become a new result");
    button(result(), "看结果").click();
    await wait();
    check(result()?.querySelector("textarea") && document.querySelector(".sidebar .sdot.fresh") === null, "reading a result must keep it open here and mark it as seen");
    button(result(), "知道了").click();
    await wait();
    check(!result(), "a result that was waved away must go");
    window.changed(before);
    await wait();

    document.activeElement.blur();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await wait();
    check(!page(), "Esc must return to the conversation");
    document.querySelector('[data-page="control"]').click();
    await wait();
    button(rows().find(r => r.innerText.includes("接口与回归测试")), "打开").click();
    await wait();
    check(!page() && document.querySelector(".top-title").innerText === "接口与回归测试", "the row must open its conversation");
  } finally {
    Object.assign(window.mao, { startRun, steerRun, stopRun });
  }
})()`);
