const { BrowserWindow, app } = require("electron");
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[2];
app.setPath("userData", dir);
app.dock?.hide();
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1380, height: 960, show: false,
    webPreferences: { preload: path.join(__dirname, "action-window-preload.cjs"), contextIsolation: false,
      sandbox: false, backgroundThrottling: false, additionalArguments: ["--fixture=" + path.join(dir, "fixture.json")] },
  });
  const js = code => win.webContents.executeJavaScript(code);
  win.webContents.on("console-message", msg => { if (msg.level === "error") console.error(msg.message); });
  win.webContents.on("preload-error", (_event, _preload, error) => console.error(error));
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["https://*/*", "http://*/*"] }, (_details, cb) => cb({ cancel: true }));
  await win.loadFile(path.join(__dirname, "../out/renderer/index.html"));
  await js(`(async () => {
    const q = window.q = s => document.querySelector(s);
    window.until = async (test, msg) => {
      for (let i = 0; i < 80; i++) {
        if (test()) return;
        await new Promise(r => setTimeout(r, 35));
      }
      throw new Error(msg + " " + document.body.innerText.slice(0, 460));
    };
    window.cards = () => [...document.querySelectorAll(".action-card")];
    window.count = n => q(".action-badge")?.textContent === String(n);
    window.pick = (label, value) => {
      const select = q('select[aria-label="' + label + '"]');
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    };
    await until(() => count(6), "missing global badge");
    q('.action-badge').click();
    await until(() => cards().length === 6 && cards()[0].dataset.kind === "review", "missing prioritized cards");
    if (!q('.control-center [data-tab="actions"][aria-current="page"]') || document.querySelectorAll(".side-pages .action-entry").length !== 1)
      throw new Error("the sidebar badge must lead to the shared inbox");
    if (!q('.action-card[data-kind="question"] [data-command="reply"]')) throw new Error("missing inline reply");
    await document.fonts.ready;
  })()`);
  await new Promise(r => setTimeout(r, 240));
  const capture = process.env.STUDIO_PHASE2_PREVIEW;
  if (capture) fs.writeFileSync(capture, (await win.webContents.capturePage()).toPNG());
  win.setContentSize(840, 640);
  await js(`(async () => {
    await until(() => innerWidth === 840, "narrow layout");
    if (cards().some(c => c.scrollWidth > c.clientWidth + 1)) throw new Error("inbox card overflow");
  })()`);
  win.setContentSize(1380, 950);
  await js(`(async () => {
    pick("筛选项目", "project1");
    await until(() => cards().length === 2 && count(6), "project filtering");
    pick("筛选事项类型", "verification");
    await until(() => cards().length === 1 && cards()[0].textContent.includes("sync.ts"), "type filtering");
    pick("筛选项目", "");
    pick("筛选事项类型", "");
    pick("排序方式", "oldest");
    await until(() => cards()[0]?.dataset.kind === "interrupted", "age sorting");
    q('[data-kind=review] .action-jump').click();
    await until(() => document.activeElement?.id === "attempt-d0000000000000001" && q(".top-title").textContent === "交付面板与批量审查", "deep link to review");
    window.reviewed();
    await until(() => count(5), "live review removal");
    q('.action-badge').click();
    await until(() => cards().length === 5, "reopen");
    q("[data-kind=interrupted] [data-command=resume]").click();
    await until(() => q(".action-warning")?.textContent.includes("theme.css") && count(5), "confirmation before continuing");
    q("[data-kind=interrupted] [data-command=resume]").click();
    await until(() => count(4), "resume removes interruption");
    if (!q(".action-center")) q('.action-badge').click();
    await until(() => cards().length === 4, "reopen after resume");
    q("[data-kind=conflict] [data-command=cancel]").click();
    await until(() => count(3) && cards().length === 3, "cancel removes conflict");
    q("[data-kind=approval] .action-jump").click();
    await until(() => q(".top-title")?.textContent === "本地数据迁移" && q(".denycard"), "approval in second project");
    [...q(".denycard").querySelectorAll("button")].find(b => b.innerText === "拒绝").click();
    await until(() => count(2), "rejected permission resolves");
    q('.action-badge').click();
    window.expiringFailure();
    await until(() => count(3) && q(".action-card[data-kind=failed]"), "new ordinary failure");
    await until(() => count(2) && !q(".action-card[data-kind=failed]"), "age out without a click or notification");
  })()`);
  win.destroy();
  app.exit(0);
}).catch(err => { console.error(err); app.exit(1); });
