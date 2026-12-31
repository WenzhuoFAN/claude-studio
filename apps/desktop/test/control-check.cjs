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
  const { startRun, steerRun, stopRun, listActions, handleAction, projectFolders, pickDir, folderChoices, relocateProject } = window.mao;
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
    check(JSON.stringify(sent) === JSON.stringify([["a", "先看空输入", "steer"], ["b", "先看空输入", "steer"]]), "wrong delivery " + JSON.stringify(sent));

    let stopped;
    window.mao.stopRun = async id => { stopped = id; };
    rows().find(r => r.innerText.includes("补充开发文档")).querySelector('[data-command="stop"]').click();
    await wait();
    check(stopped === "b", "stopped the wrong conversation");

    const started = [];
    window.mao.startRun = async (text, project, options) => { started.push([text, project, options.permission, options.groupId]); throw new Error("暂时无法启动"); };
    check(!page().querySelector(".cc-assign"), "the field for new tasks must stay out of the way");
    page().querySelector('[data-command="assign"]').click();
    await wait();
    const task = page().querySelector(".cc-assign textarea");
    check(document.activeElement === task, "the field for new tasks must take the focus");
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

    // Two interrupted tasks of one conversation are one entry, in words for the user and not for an agent.
    const b = before.find(r => r.id === "b"), handled = [];
    let stuck = ["t1", "t2"].map((key, i) => ({ key, runId: "b", projectId: b.projectId, thread: b.title, taskId: key, who: "codex",
      kind: "interrupted", title: "Implement src/part" + i + ".ts", detail: "应用退出", since: Date.now() - 60000, recoveryAt: 1, seq: 1, blocked: 0 }));
    window.mao.listActions = async () => stuck;
    window.mao.handleAction = async (id, key, command, ticket) => {
      handled.push([id, key, command, ticket]);
      if (!ticket) return { warning: "文件有新版本", changed: ["src/part0.ts"], ticket: "ok" };
      stuck = stuck.filter(item => item.key !== key);
      window.dispatchEvent(new Event("focus"));
      return {};
    };
    window.changed(before.map(r => r.id === "b" ? { ...r, status: "interrupted", endedAt: Date.now() } : r));
    window.dispatchEvent(new Event("focus"));
    await wait(); await wait();
    const needs = () => [...page().querySelectorAll('[data-group="pending"] .cc-row')];
    check(needs().length === 1 && needs()[0].innerText.includes("2 项任务") && !needs()[0].innerText.includes("Implement"), "one entry per conversation, without the instruction for the agent");
    needs()[0].querySelector(".cc-side [aria-expanded]").click();
    await wait();
    const resume = () => needs()[0].querySelector('[data-command="resume"]');
    check(needs()[0].querySelectorAll(".cc-needs li").length === 2, "each interrupted task needs its own line");
    resume().click();
    await wait();
    check(needs()[0].querySelector("[role=alert]").innerText.includes("src/part0.ts"), "changed files must be shown before the task goes on");
    resume().click();
    await wait(); await wait();
    check(JSON.stringify(handled) === '[["b","t1","resume",null],["b","t1","resume","ok"]]' && needs().length === 1 && needs()[0].innerText.includes("Codex 的任务"), "wrong resume " + JSON.stringify(handled) + needs()[0]?.innerText);
    // The same words and buttons at the end of the conversation itself.
    button(needs()[0], "打开对话").click();
    await wait(); await wait();
    const card = () => document.querySelector(".chat .resumebar");
    check(card()?.innerText.includes("Codex 的任务中断了：应用退出") && card().querySelector('[data-command="resume"]'), "an interrupted conversation must say why and offer to go on");
    const row = [...document.querySelectorAll(".sidebar .hist")].find(e => e.innerText.includes("补充开发文档"));
    check(row.innerText.includes("Codex 中断，点开继续"), "the sidebar must name the same interruption " + row.innerText);
    card().querySelector('[data-command="abandon"]').click();
    await wait(); await wait();
    check(handled.at(-1).slice(0, 3).join() === "b,t2,abandon", "wrong give-up " + JSON.stringify(handled));
    stuck = [{ ...b, key: "t3", runId: "b", taskId: "t3", who: "codex", kind: "interrupted", thread: b.title, detail: "应用退出", since: Date.now(), recoveryAt: 1, seq: 1, blocked: 0 }];
    window.dispatchEvent(new Event("focus"));
    await wait(); await wait();
    check(card(), "a new interruption must show again");
    document.querySelector('[data-page="control"]').click();
    await wait();
    // A lead at work picks up its interrupted tasks by itself.
    window.changed(before);
    await wait();
    check(!needs().length && rows().length === 2, "an interrupted task of a running conversation must not ask for the user");
    stuck = [];
    window.dispatchEvent(new Event("focus"));
    await wait(); await wait();

    // Folders: a lost one stands out, and the most likely way to go on is chosen already.
    const asked = [];
    Object.assign(window.mao, {
      projectFolders: async () => ({ project: false }),
      pickDir: async () => "/new/place",
      folderChoices: async (id, folder) => { asked.push([id, folder]); return [{ folder: folder + "/demo", copy: true }, { folder, copy: false }]; },
      relocateProject: async (id, choice) => { asked.push([id, choice.folder, choice.copy]); if (asked.length < 3) throw new Error("磁盘空间不足"); },
    });
    window.changed(before.map(r => ({ ...r, status: "done" })));
    page().querySelector('[data-tab="folders"]').click();
    await wait();
    const folders = () => page().querySelector(".cc-folders .cc-row");
    check(folders().innerText.includes("找不到这个文件夹") && folders().innerText.includes("/demo"), "a lost folder must be named");
    folders().querySelector('[data-command="folder"]').click();
    await wait();
    const dialog = () => page().querySelector("dialog[open]");
    const change = () => button(dialog(), "更改");
    check(change().disabled, "nothing to change before a folder is chosen");
    button(dialog(), "选择文件夹…").click();
    await wait();
    const radios = () => [...dialog().querySelectorAll("input[type=radio]")];
    check(radios().length === 2 && radios()[0].checked && dialog().innerText.includes("原文件夹保留"), "both ways must be offered, the likely one first");
    check(dialog().querySelector(".modal").scrollWidth <= dialog().querySelector(".modal").clientWidth + 1, "folder dialog overflow");
    change().click();
    await wait();
    check(dialog().querySelector("[role=alert]").innerText.includes("磁盘空间不足") && !change().disabled, "a failure must keep the choice");
    radios()[1].click();
    await wait();
    dialog().querySelector(".modal").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wait();
    check(page(), "Esc in the dialog must not close the page behind it");
    change().click();
    await wait();
    check(JSON.stringify(asked) === '[["project","/new/place"],["project","/new/place/demo",true],["project","/new/place",false]]', "wrong folder " + JSON.stringify(asked));
    button(dialog(), "完成").click();
    await wait();
    check(!dialog(), "the dialog must close when it is done");
    window.changed(before);
    page().querySelector('[data-tab="overview"]').click();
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
    Object.assign(window.mao, { startRun, steerRun, stopRun, listActions, handleAction, projectFolders, pickDir, folderChoices, relocateProject });
    window.dispatchEvent(new Event("focus"));
  }
})()`);
