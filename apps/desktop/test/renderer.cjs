// Offline renderer smoke test. Start with electron test/renderer.cjs after building.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-render-"));
app.setPath("userData", dir);
app.dock?.hide();
app
  .whenReady()
  .then(async () => {
    const win = new BrowserWindow({
      show: process.platform === "linux", // a virtual screen, where a hidden window does not follow a new size
      width: 1380,
      height: 880,
      enableLargerThanScreen: true, // a Mac with a small screen would shrink the window and hide the panel
      webPreferences: {
        preload: path.join(__dirname, "renderer-preload.cjs"),
        contextIsolation: false,
        backgroundThrottling: false,
      },
    });
    const js = (source) => win.webContents.executeJavaScript(source);
    win.webContents.on("console-message", (info) => {
      if (info.level === "error") console.error(info.message);
    });
    await win.loadFile(path.join(__dirname, "../out/renderer/index.html"));
    if (process.argv.includes("--workspace")) return require("./workspace-check.cjs")(win);
    if (process.argv.includes("--final-reply")) return require("./final-reply-check.cjs")(win);
    if (process.argv.includes("--coordination")) return require("./coordination-check.cjs")(win);
    if (process.argv.includes("--bench")) return require("./typing-bench.cjs")(win);
    await js(`(async()=>{
    const wait=()=>new Promise(r=>setTimeout(r,120));
    const check=(ok,msg)=>{if(!ok)throw new Error(msg+" "+document.body.innerText.slice(0,300))};
    const draft=()=>document.querySelector("textarea");
    const type=text=>{
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(draft(),text);
      draft().dispatchEvent(new Event("input",{bubbles:true}));
    };
    await wait();
    window.choose("a");await wait();
    type("请重点检查空输入。");await wait();
    window.choose("b");await wait();
    check(draft().value==="","Draft leaked");
    window.choose("a");await wait();
    check(draft().value==="请重点检查空输入。","Lost original draft");
    check(document.querySelector(".wgcard").innerText.includes("本轮由 Claude 带队"),"Missing actual lead");
    check(document.querySelectorAll(".task-row").length===2,"Missing task view");
    check(document.querySelector(".task-row").innerText.includes("进行中"),"Missing active state");
    check(document.querySelectorAll(".task-row")[1].innerText.includes("等待"),"Missing dependency state");
    document.querySelector(".composer-expand").click();await wait();
    const expanded=draft().offsetHeight;
    document.querySelector(".task-toggle").click();await wait();
    document.querySelector(".task-cancel").click();await wait();
    check(window.cancelled==="d0000000000000001","Cancel targeted wrong member");
    check(document.querySelector('[aria-label="消息发送方式"] option[value="steer"]'),"Live steering unavailable");
    window.choose("b");await wait();
    check(!document.querySelector('[aria-label="消息发送方式"] option[value="steer"]'),"Promised unsupported live delivery");
    check(draft().offsetHeight<expanded && !!document.querySelector(".composer-expand"),"Manual height leaked into another conversation");
    check(!document.querySelector('[aria-label="拆分任务"]'),"Split toggle still visible");
    const selectAgent=async id=>{document.querySelector('.optchips [data-agent="'+id+'"]').click();await wait()};
    for(const [id,model,effort] of [["claude","Sonnet 5.5","High"],["codex","gpt-test","Medium"],["gemini","flash","Medium"]]){
      await selectAgent(id);
      if(id==="claude"){
        const selected=document.querySelector(".optpop.agent select").selectedOptions[0];
        check(selected.value==="opus" && selected.text==="Opus 5.6","Conversation selection lost the resolved Claude version");
        check(document.querySelector('.optchips [data-agent="claude"]').title.includes("Opus 5.6"),"Claude chip missing version");
      }
      const reset=document.querySelector(".optpop .model-default");
      check(reset?.getAttribute("aria-pressed")==="false","Missing default action for "+id);
      reset.click(); await wait();
      const fields=[...document.querySelectorAll(".optpop.agent select")];
      check(fields.length===2&&fields.every(x=>x.value===""),"Partial reset for "+id);
      check(fields[0].selectedOptions[0].text.includes(model)&&fields[1].selectedOptions[0].text.includes(effort),"Wrong default displayed for "+id);
      check(document.querySelector('.optchips [data-agent="'+id+'"]').title.includes(effort),"Chip does not use the provider's name for "+id);
      const xhigh=fields[1].querySelector('option[value="xhigh"]');
      if(id==="codex")check(xhigh?.text==="Extra high","Missing Codex Extra high");
      if(id==="gemini")check(xhigh?.text==="XHigh","Missing Gemini XHigh");
      check(document.querySelector(".model-default").getAttribute("aria-pressed")==="true","Default not active");
      check(window.lastOptions.permission==="plan","Permission changed");
      if(id==="claude")check(window.lastOptions.codexModel==="custom-x"&&window.lastOptions.agentModels.gemini.effort==="high","Reset leaked to other members");
    }
    await selectAgent("fixed");
    check(document.querySelectorAll(".optpop.agent select:disabled").length===2,"Unsupported controls enabled");
    await selectAgent("fixed");
    type("next");await wait();
    document.querySelector(".composer-actions .primary").click();await wait();
    check(window.sent==="queue","Wrong delivery mode");
    window.choose("a");await wait();
    check(draft().offsetHeight===expanded,"Lost preferred height on switch");
    document.querySelector(".composer-auto").click();await wait();
  })()`);
    await require("./layout-check.cjs")(win);
    await require("./composer-check.cjs")(win);
    await require("./suggestions-check.cjs")(win);
    await require("./links-check.cjs")(win);
    await require("./editing-check.cjs")(win);
    await require("./compact-check.cjs")(win);
    await require("./status-check.cjs")(win);
    await require("./tool-log-check.cjs")(win);
    await require("./final-reply-check.cjs")(win);
    await require("./presence-check.cjs")(win);
    await require("./dispatch-check.cjs")(win);
    await require("./dispatch-quota-check.cjs")(win);
    await require("./update-banner-check.cjs")(win);
    await require("./settings-check.cjs")(win);
    await require("./account-identity-check.cjs")(win);
    await require("./mac-permissions-check.cjs")(win);
    await require("./agent-settings-check.cjs")(win);
    await require("./navigation-check.cjs")(win);
    await require("./control-check.cjs")(win);
    await require("./history-check.cjs")(win);
    await require("./scroll-check.cjs")(win);
    await require("./attachment-check.cjs")(win);
    await require("./effort-check.cjs")(win);
    if (process.env.STUDIO_TEST_CAPTURE) {
      await js(`(async()=>{
        const wait=()=>new Promise(r=>setTimeout(r,160));
        window.choose("b");await wait();
        const input=document.querySelector(".composer textarea");
        const draft=[
          "补充测试范围","",
          "请把空输入、重复提交和网络中断分开验证，记录每次请求的返回值。","",
          "一、空输入",
          "分别输入空字符串、空格和换行，确认提示能说明需要补充哪一项。","",
          "二、重复提交",
          "连续点两次保存，只应生成一条记录。保留草稿，方便我检查内容。","",
          "三、网络中断",
          "模拟保存过程中断网，恢复连接后重试。检查输入内容是否完整。"
        ].join("\\n");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,draft);
        input.dispatchEvent(new Event("input",{bubbles:true}));await wait();
        document.querySelector(".composer-expand").click();await wait();
        document.querySelector('[data-agent="claude"]').click();await wait();
      })()`);
      fs.writeFileSync(process.env.STUDIO_TEST_CAPTURE, (await win.webContents.capturePage()).toPNG());
    }
    const wide = win.getContentSize();
    win.setContentSize(1100, 640);
    await js(`(async () => {
      const wait = () => new Promise(r => setTimeout(r, 120));
      window.choose("a");
      await wait();
      const show = selector => {
        const button = document.querySelector(selector);
        if (button?.getAttribute("aria-expanded") === "false") button.click();
      };
      show(".side-toggle.right");
      show(".wg-toggle");
      show(".overview-toggle");
      show(".task-toggle");
      await wait();
      const rules = document.querySelector("details.wg-rules");
      if (!rules.open) rules.querySelector("summary").click();
      await wait();
      if (!rules.open) throw new Error("Missing project permissions disclosure");
      window.beforeReload = true;
    })()`);
    await win.loadFile(path.join(__dirname, "../out/renderer/index.html"), { query: { test: "dispatch-reloaded" } });
    await js(`(async () => {
      const wait = () => new Promise(r => setTimeout(r, 120));
      if (window.beforeReload) throw new Error("Renderer did not reload");
      await wait();
      window.choose("a");
      await wait();
      for (const selector of [".side-toggle.right[aria-expanded=true]", "details.wg-rules[open]", ".overview-body", "#details-d0000000000000001"]) {
        if (!document.querySelector(selector)) throw new Error("Disclosure lost after reload: " + selector);
      }
      document.querySelector(".wg-toggle").click();
      document.querySelector(".overview-toggle").click();
      document.querySelector(".task-toggle").click();
      await wait();
      window.choose("b");
      await wait();
      window.choose("a");
      await wait();
      if (document.querySelector(".wg-settings, .overview-body, #details-d0000000000000001")) throw new Error("Collapsed disclosures reopened after navigation");
    })()`);
    win.setContentSize(...wide);
    await win.loadFile(path.join(__dirname, "../out/renderer/index.html"), { hash: "blocked" });
    await js(`(async () => {
      await new Promise(r => setTimeout(r, 120));
      window.choose("a");
      await new Promise(r => setTimeout(r, 120));
      if (document.querySelector(".task-detail")) throw new Error("Blocked storage should use default expansion");
      document.querySelector(".task-toggle").click();
      await new Promise(r => setTimeout(r, 120));
      if (!document.querySelector(".task-detail")) throw new Error("The task list must work with browser storage blocked");
    })()`);
    await require("./workspace-check.cjs")(win);
    await require("./brand-check.cjs")(win);
    await require("./projects-check.cjs")(win);
    await require("./coordination-check.cjs")(win);
    console.log("Renderer smoke passed");
  })
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e);
      app.exit(1);
    },
  );
app.on("quit", () => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {} // Windows still holds the profile. An error here would open a dialog and the run would never end
});
