// Long titles, paths, many enabled agents and the widest running-task controls.
const assert = require("node:assert/strict");
module.exports = async (win) => {
  const [width, height] = win.getContentSize();
  try {
    win.setContentSize(1100, 640);
    const failures = await win.webContents.executeJavaScript(`(async () => {
      const failures = [];
      const check = (ok, msg) => { if (!ok) failures.push(msg); };
      const el = css => document.querySelector(css);
      const wait = () => new Promise(r => setTimeout(r, 120));
      const agents = await window.mao.listAgents(), runs = await window.mao.listRuns();
      const added = Array.from({length:10}, (_,i) => ({
        id:"person"+i, name:"InternationalizationAndLocalization_Assistant_".repeat(2)+i,
        type:"cli", cli:{args:"--model {model} --effort {effort}"}, enabled:true, role:"本地化测试"
      }));
      const visible = node => {
        const rect = node.getBoundingClientRect();
        return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
      };
      const fits = selector => {
        const node = el(selector);
        check(node && node.scrollWidth <= node.clientWidth + 1, selector + " overflow " + node?.scrollWidth + "/" + node?.clientWidth);
      };
      const setDelivery = async value => {
        const delivery = el(".delivery");
        delivery.value = value;
        delivery.dispatchEvent(new Event("change", { bubbles:true }));
        await wait();
      };
      await wait();
      try {
        window.agentsChanged([...agents,...added]);
        window.changed(runs.map(r => ({...r, title:"很长的对话标题".repeat(80), workdir:"/folder/"+"path".repeat(90)})));
        window.choose("b");
        await wait();
        if (el(".app.right-closed")) el(".side-toggle.right").click();
        await wait();
        const chips = document.querySelectorAll(".chip-options [data-agent]");
        check(chips.length === agents.length + 1 + added.length, "Missing team members");
        const members = () => document.querySelectorAll(".wg-members .wg-m").length;
        check(members()===0 && document.querySelectorAll(".wg-toggle .avatar").length === 4, "Large group should not push progress below the fold");
        el(".wg-toggle")?.click();
        await wait();
        fits(".wgcard");
        check(members()===chips.length, "Missing members in expanded work group");
        el(".wg-toggle")?.click();
        await wait();
        const mode = el(".delivery").value;
        await setDelivery("redirect");
        check(el(".send-action").innerText.includes("打断"), "Wrong redirect label");
        for (const selector of [".sidebar",".center",".topbar",".composer",".composer-actions",".chip-options",".panel-body",".wgcard"]) fits(selector);
        el(".composer-expand").click();
        await wait();
        check(visible(el(".stop-action")) && visible(el(".send-action")), "Actions outside the window");
        chips[chips.length-1].focus();
        chips[chips.length-1].click();
        await wait();
        check(visible(el(".optpop")) && visible(chips[chips.length-1]), "Last model menu offscreen");
        fits(".optpop");
        chips[chips.length-1].click();
        el(".composer-auto").click();
        await setDelivery(mode);
        el(".side-settings").click();
        await wait();
        for (const page of ["agents","groups","models","appearance","rules","data","about"]) {
          el('.settings-nav [data-page="'+page+'"]').click();
          await wait();
          fits(".settings-body");
          fits(".settings-page:not([hidden])");
          if (page === "agents") {
            const row = el('[data-agent-card="person9"]');
            if (!row) throw new Error("Missing unified agent card");
            const title = row.querySelector(".agent-name");
            check(title.getBoundingClientRect().right <= row.querySelector(".agent-status").getBoundingClientRect().left && (title.scrollWidth <= title.clientWidth || getComputedStyle(title).overflowX === "hidden"), "Long name overlaps the status");
            row.querySelector(".agent-summary").click();
            await wait();
            fits('[data-agent-card="person9"] .agent-details');
            el(".agent-add").click();
            await wait();
            fits(".agent-editor");
            fits(".provider-picker");
            fits(".api-fields");
            el(".agent-add").click();
            await wait();
            fits(".settings-body");
          }
        }
        el(".settings-head .back").click();
        await wait();
      } finally {
        window.agentsChanged(agents);
        window.changed(runs);
        window.choose("a");
        if (!el(".app.right-closed")) el(".side-toggle.right").click();
        await wait();
      }
      return failures;
    })()`);
    assert.deepEqual(failures, []);
  } finally {
    win.setContentSize(width, height);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
};
