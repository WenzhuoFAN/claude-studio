// Offline coordination flow: no repository access, agent, publication or installation.
const path = require("node:path");

module.exports = async (win) => {
  const size = win.getContentSize();
  const run = fn => win.webContents.executeJavaScript("(" + fn.toString() + ")()");
  const capture = async name => {
    if (!process.env.STUDIO_COORD_CAPTURE) return;
    const image = await win.webContents.capturePage();
    require("node:fs").writeFileSync(path.join(process.env.STUDIO_COORD_CAPTURE, name + ".png"),
      image.resize({ width: win.getContentSize()[0] }).toPNG());
  };
  try {
    win.setContentSize(1290, 1060);
    await win.loadFile(path.join(__dirname, "../out/renderer/index.html"), { query: { test: "coordination" } });
    await run(async () => {
      const el = selector => document.querySelector(selector);
      const wait = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const check = (ok, why) => {
        if (!ok) throw new Error(why + " · " + (el(".control-center") || document.body).innerText.slice(0, 540));
      };
      const click = async selector => {
        const node = el(selector);
        check(node && !node.matches(":disabled"), selector + " unavailable");
        node.click();
        await wait();
      };
      const fill = async (selector, value) => {
        const node = el(selector);
        check(node && !node.matches(":disabled"), selector + " missing");
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), "value").set.call(node, value);
        node.dispatchEvent(new Event(node.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
        await wait();
      };
      const project = '[aria-label="选择统筹项目"]';
      const scope = '[data-module=b] > select';
      const lock = '[data-module=a] .coord-choice select';
      const plans = {};
      const active = plans.p = { projectId:"p", revision:0, history:[], modules:{}, mode:"managed", goal:"", target:"main", remote:"", version:"", notes:"" };
      plans.q = { ...active, projectId:"q", history:[{at:1, text:"保留另一项目的记录"}] };
      const sent = [];
      const runs = [
        ["a","跨对话通信"], ["b","控制中心"], ["c","已归档模块"], ["old","历史统筹"], ["other","其他任务"]
      ].map(([id,title], i) => ({id,title, options:{}, coordinator:id === "old", archivedAt:id === "c" ? 1 : undefined,
        startedAt:Date.now()-90_000-1000*i, status:id === "other" ? "running" : "done", projectId:id === "other" ? "q" : "p"}));
      const candidate = "73f2".repeat(10);
      await new Promise(resolve => setTimeout(resolve, 130));
      window.mao.listCoordination = async () => structuredClone(plans);
      window.mao.onCoordinationChanged = fn => { window.refreshPlans = fn; return () => {}; };
      window.mao.coordinate = async (id, cmd) => {
        check(id === "p", "Command escaped the selected project");
        sent.push(cmd);
        const plan = plans[id];
        if (cmd.action === "scope") plan.modules[cmd.id] = { scope: cmd.scope };
        if (cmd.action === "lock") (plan.modules[cmd.id] ??= { scope: "managed" }).lock = cmd.lock;
        if (cmd.action === "setup") {
          Object.assign(plan, {lead:cmd.lead, goal:cmd.goal, mode:cmd.mode, runId:"lead"});
          window.changed([...runs,{id:"lead",managedLead:cmd.lead,coordinator:true,projectId:id,title:"项目统筹",status:"done",startedAt:Date.now(),options:cmd.options}]);
        }
        if (cmd.action === "mode") plan.mode = cmd.mode;
        if (cmd.action === "plan") Object.assign(plan, { remote:cmd.remote, target:cmd.target, version:cmd.version, notes:cmd.notes });
        if (cmd.action === "pauseRelease") plan.releasePaused = cmd.on;
        if (cmd.action === "pause") plan.paused = cmd.on;
        if (cmd.action === "publish") { plan.release.stage = "published"; delete plan.attention; }
        if (cmd.action === "install") plan.install = { state:"waiting", remainingSec:28, version:plan.version, message:"等待本机空闲" };
        if (cmd.action === "cancelInstall") plan.install = { state:"cancelled", version:plan.version, message:"安装已取消" };
        if (cmd.action === "wake") throw new Error("统筹正在进行");
        plan.revision++;
        plan.history.unshift({ text:"调整计划 " + plan.revision, at:Date.now(), runId:cmd.id });
        return structuredClone(plan);
      };
      window.projectsChanged(["p","q"].map((id,i) => ({id,name:"工作室",folder:"/studio/"+id,createdAt:2-i})));
      window.changed(runs);
      await wait();
      await click(".action-entry");
      const sidebar = () => el(".sidebar").innerText;
      check(!sidebar().includes("历史统筹") && sidebar().includes("跨对话通信"), "A coordinating conversation is listed among the others");
      await click('[data-tab="coordination"]');
      check(el("[data-project=p] .coord-old").textContent.includes("历史统筹") && !el("[data-project=q]"), "A former coordinating conversation cannot be reached");
      await click(".coord-start button");
      check(el(project).value === "q", "Could not begin coordination of another project");
      check(el(project).options[0].text !== el(project).options[1].text, "Duplicate project names were ambiguous");
      await fill(project,"p");
      check(!sent.length && el('[aria-label="管理模式"]').value === "managed", "Opening a project started automation or selected full auto");
      check(document.querySelectorAll(".coord-module").length === 2, "Archived, foreign or old coordinator listed");
      const setup = '[data-command="setup"]';
      check(el(setup).disabled, "Empty goal allowed");
      check(el('[aria-label="权限等级"]').value === "whitelist" && ![...el('[aria-label="权限等级"]').options].some(o => o.value === "plan"), "Wrong permissions offered");
      check(el('[aria-label="统筹工作组"]').value === "team", "The group for new conversations was not suggested");
      await fill('[aria-label="统筹工作组"]',"other");
      check(el(".coord-team").innerText.includes("Gemini") && !el(".coord-team").innerText.includes("DeepSeek"), "Someone outside the group takes part");
      await fill('[aria-label="权限等级"]',"auto");
      await fill('.coord-options [aria-label="ChatGPT 推理强度"]',"high");
      await fill('[aria-label="管理模式"]',"auto");
      await fill('[aria-label="统筹目标"]',"独立验收本次发布的模块，汇总进度并报告问题。");
      await fill(scope,"excluded");
      check(el(".coord-exclusions") && !el('[data-module=b] .coord-choice'), "Excluded module was still editable for release");
      await click(setup);
      const first = sent.find(c => c.action === "setup").options;
      check(first.groupId === "other" && first.permission === "auto" && first.codexEffort === "high", "Permission or thinking level did not reach the new conversation");
      check(!sidebar().includes("项目统筹") && el(".coord-back"), "The new coordinating conversation went to the sidebar or left its page");
      check(active.mode === "auto" && active.lead === "codex" && plans.q.mode === "managed", "Setup was dropped or changed another project");
      await click(".coord-exclusions summary");
      await fill(scope,"manual");
      await fill(lock,"include");
      check(el("[data-module=a]").innerText.includes("手动锁定") && el(scope).value === "manual", "Manual override missing");
      await click('[data-command="pause"]');
      check(active.paused, "Pause failed");
      await click('[data-command="pause"]');
      await click(".coord-owner .action-minor");
      await fill('[aria-label="管理模式"]',"managed");
      await click(setup);
      check(sent.at(-1).action === "mode" && !active.paused, "Changing mode started a new coordinator");
      const { setRunOptions } = window.mao, changed = [], commands = sent.length;
      window.mao.setRunOptions = async (...args) => { changed.push(args); };
      await click(".coord-owner .action-minor");
      check(el('[aria-label="权限等级"]').value === "auto", "The form does not show the present permission");
      await fill('[aria-label="权限等级"]',"whitelist");
      await click(setup);
      check(changed.length === 1 && changed[0][0] === "lead" && changed[0][1].permission === "whitelist" && changed[0][1].codexEffort === "high" && sent.length === commands,
        "Another permission alone must not touch the plan");
      window.mao.setRunOptions = setRunOptions;
      await click(".coord-release .btn");
      await fill('[name="remote"]',"https://github.com/example/demo.git");
      await fill('[name="version"]',"v2.6.0");
      check(!el('[name="version"]').validity.valid, "Invalid semver allowed");
      await fill('[name="version"]',"2.6.0");
      await fill('[name="notes"]',"支持在项目内直接协调。");
      await click('[data-command="plan"]');
      check(active.target === "main" && active.version === "2.6.0" && active.remote.endsWith("/demo.git"), "Release plan incomplete");
      await click('[data-command="pauseRelease"]');
      check(active.releasePaused, "Release pause ignored");
      await click('[data-command="pauseRelease"]');
      Object.assign(active.modules.a,{ verdict:"passed", evidence:"消息投递测试通过", commit:candidate, base:"d".repeat(40) });
      Object.assign(active.modules.b,{ verdict:"rework", evidence:"等待回归", reason:"窄窗口布局需要复核", choice:"defer" });
      active.release = { stage:"ready", candidate, detail:"整体验证已通过，请核实版本与候选提交。", digest:"b".repeat(64) };
      await window.refreshPlans();
      await wait();
      check(!el('[data-command="publish"]') && !el(".action-badge") && el(".coord-release").innerText.includes("候选分支已推送"),
        "A repository with no release workflow offered to publish");
      active.release.runId = 913;
      active.attention = "准备就绪，请确认是否发布。";
      await window.refreshPlans();
      await window.refreshPlans();
      await wait();
      check(el(".action-badge")?.textContent.trim() === "1", "One release decision duplicated");
      await click('[data-module=a] summary');
      check(el("[data-module=a]").innerText.includes("消息投递测试通过"), "No evidence");
      await click('[data-module=a] summary');
      await fill(project,"q");
      await click(".action-badge");
      check(document.querySelectorAll(".action-card").length === 1 && !el('[data-command="resolve"]'), "Decision can be dismissed as ordinary feedback");
      await click(".action-switch");
      await click(".action-badge");
      await click(".action-card .action-jump");
      check(el(project).value === "p" && el('[data-command="publish"]'), "Inbox lost the selected project");
      el(".control-center").scrollTop = 0;
      await wait();
      window.scenario = { el, wait, click, fill, check, active, candidate, sent, setup };
    });
    await capture("coordination");
    win.setContentSize(765, 750);
    await run(async () => {
      const {el, wait, click, check, active, sent, candidate} = window.scenario;
      await wait();
      const fits = () => check(el(".control-center").scrollWidth <= el(".control-center").clientWidth + 1, "Horizontal overflow");
      fits();
      const revision = active.revision;
      await click('[data-command="publish"]');
      check(sent.at(-1).candidate === candidate && sent.at(-1).revision === revision && !el(".action-badge"), "Published a stale candidate or kept a stale badge");
      await click('[data-command="install"]');
      check(sent.at(-1).candidate === candidate && sent.at(-1).revision === revision+1, "Install did not pin the reviewed revision");
      const status = el(".coord-install").innerText;
      check(status.includes("28 秒") && status.includes("工作室（/studio/q） 1 个对话"), "Missing idle countdown or other-project activity");
      const palette = document.createElement("style");
      palette.textContent = ":root,html.glass { color-scheme:light; --sheet:#fff; --bg:#fff; --text:#172135; --muted:#39475e; --dim:#475671; --line:#e3e6eb; --line2:#c5cfdb; --fill:#eef1f5; --fill2:#dde3ef; --wait:#2760b1; --ok:#17683e; --warn:#8c490f; } .control-center { background:var(--sheet); color:var(--text) }";
      document.head.append(palette);
      await wait();
      fits();
    });
    await capture("coordination-narrow");
    await run(async () => {
      const {el, wait, click, fill, check, active, sent, setup} = window.scenario;
      await click(".coord-install .btn");
      check(active.install.state === "cancelled", "Cancel ignored");
      await click(".coord-owner .coord-space + button");
      check(el('[role="alert"]')?.textContent.includes("统筹正在进行"), "Command error was hidden");
      await click(".coord-owner .action-minor");
      await fill('[aria-label="统筹工作组"]',"team");
      await click(setup);
      check(sent.at(-1).lead === "claude" && sent.at(-1).options.groupId === "team" && el("[data-module=a]").innerText.includes("手动锁定"), "Hand-off lost user constraints");
      await click(".coord > .coord-row .action-minor:not(.coord-back)");
      const filter = '[aria-label="按项目查看记录"]';
      check(el(filter).value === "p" && el(".coord-history li").innerText.includes("调整计划 "+active.revision), "History was not scoped and newest first");
      await fill(filter,"q");
      check(document.querySelectorAll(".coord-history li").length === 1 && el(".coord-history").innerText.includes("保留另一项目的记录"), "Records leaked between projects");
      check(!el("[data-tab=history]") && el(".cc-tabs [aria-current]").dataset.tab === "coordination", "The records are a page of 项目统筹, not a tab");
      await click(".coord-back");
      check(el('[aria-label="选择统筹项目"]').value === "p", "Back did not return to the project");
      await click('[data-tab="coordination"]');
      const row = "[data-project=p]";
      check(el(row).innerText.includes("工程组"), "Group missing");
      check(el(row).innerText.includes("模块 2 个") && el(row).innerText.includes("v2.6.0") && el(row).innerText.includes("独立验收本次发布的模块"), "Facts missing");
      await click(row + ' [data-command="manage"]');
      check(el('[aria-label="选择统筹项目"]').value === "p" && el(".coord-back"), "Row opened the wrong project");
      await click(".coord-back");
      await click(row + ' [data-command="open"]');
      await wait();
      if (el('.side-toggle.right[aria-expanded="false"]')) await click(".side-toggle.right");
      check(!el(".control-center") && el(".wgcard").innerText.includes("工程组"), "Did not open the managed lead");
      if (el('.wg-toggle[aria-expanded="false"]')) await click(".wg-toggle");
      check(!el('[aria-label="选择工作组"]'), "Managed lead could be overridden by the workgroup switcher");
      check(el(".action-entry").getAttribute("aria-pressed") === "true", "No sign where this conversation belongs");
      await click('.top-action[aria-label="查看项目统筹"]');
      check(el('[aria-label="选择统筹项目"]')?.value === "p", "No way back to the coordination");
    });
  } finally {
    win.setContentSize(...size);
  }
};
