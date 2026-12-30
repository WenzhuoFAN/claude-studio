// Run from transfer-workflow.mjs only. Exercise the built desktop entry,
// its sandboxed renderer, the real preload and IPC. Replace native OS dialogs.
const { app, dialog, nativeTheme } = require("electron");
const fs = require("node:fs"), path = require("node:path");
const { MAO_USER_DATA, HOME, COMPUTER, STUDIO_TRANSFER_PREVIEW } = process.env;
if (!MAO_USER_DATA || MAO_USER_DATA !== path.join(HOME, "profile") || !["source", "target"].includes(COMPUTER)) throw new Error("missing isolated fixture");
const filePath = path.join(path.dirname(HOME), "图册.starweave");
app.getAppPath = () => path.resolve(__dirname, "..");
app.getVersion = () => require("../package.json").version;
let saveAttempts = 0;
dialog.showSaveDialog = async () => ++saveAttempts === 1 ? { canceled: true } : { canceled: false, filePath };
let shelf = false;
dialog.showOpenDialog = async (...args) => ({
  canceled: false, filePaths: [args.at(-1).properties?.includes("openDirectory") ? path.join(HOME, shelf ? "书架" : "图册") : filePath],
});

async function check(machine, withCode) {
  const q = css => document.querySelector(css);
  const wait = async (lookup, what) => {
    for (let n = 0; n < 180; n++) {
      const value = await lookup();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(what);
  };
  const click = async css => (await wait(() => q(css + ":enabled"), css)).click();
  const send = async (text, reply) => {
    const input = q("#composer-message");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click(".send-action");
    await wait(async () => q(".chat").innerText.includes(reply) && (await window.mao.listRuns())[0]?.status === "done", reply);
  };
  const capture = async () => {
    const modal = q(".modal");
    if (modal.scrollWidth > modal.clientWidth + 1 || modal.getBoundingClientRect().bottom > innerHeight)
      throw new Error("transfer dialog overflow");
    const scheme = machine === "source" ? "dark" : "light";
    if (getComputedStyle(modal).colorScheme !== scheme) throw new Error("wrong color scheme");
    console.log("capture-transfer");
    await new Promise(resolve => setTimeout(resolve, 400));
  };
  try {
    if (machine === "source") {
      await click(".projects-head .new-project");
      (await wait(() => [...document.querySelectorAll(".modal button:enabled")].find(b => b.innerText.includes("选择已有文件夹")), "existing folder")).click();
      await click(".modal-actions .primary");
      const input = await wait(() => q("#composer-message:enabled"), "composer");
      const canvas = document.createElement("canvas");
      canvas.width = 127;
      const png = await new Promise(resolve => canvas.toBlob(resolve));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([png], "封面.png", { type: "image/png" }));
      input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
      await wait(() => q(".editing img.att-thumb")?.naturalWidth, "image paste");
      await send("制作一本图册", "目录已排好");
      await wait(() => q(".denycard button"), "approval missing from source");
      q(".proj-main").focus();
      await click('.proj-actions [title="导出交接包"]');
      await wait(() => q(".modal")?.innerText.includes("未加密"), "export inventory");
      if (withCode) {
        if (!q(".modal").innerText.includes("app/shared") || q(".modal-actions .primary:disabled")) throw new Error("a link must be named, not block the export");
      } else if (!q(".modal-err")?.innerText.includes("Git") || !q(".modal-actions .primary:disabled")) {
        throw new Error("Git error did not block code export");
      }
      const choices = [...document.querySelectorAll('.modal input[type="radio"]')];
      if (!choices[0]?.checked || !choices[1]) throw new Error("missing export modes");
      choices[1].click();
      await wait(() => !q('.modal input[type="checkbox"]') && q(".modal-actions .primary:enabled"), "conversation-only mode");
      const pick = name => [...document.querySelectorAll('.modal input[type="checkbox"]')].find(el => el.closest("label").innerText.includes(name));
      if (withCode) {
        choices[0].click();
        await wait(() => pick(".env") && pick("notes.txt"), "ignored file choices");
        if (pick(".env").checked || pick("notes.txt").checked) throw new Error("ignored files preselected");
        pick("notes.txt").click();
      }
      await capture();
      await click(".modal-actions .primary");
      await wait(() => withCode ? pick("notes.txt")?.checked : document.querySelectorAll('.modal input[type="radio"]')[1]?.checked, "selection lost after cancelling save");
      await click(".modal-actions .primary");
      await wait(() => q(".modal")?.innerText.includes("不会自动合并"), "export complete");
    } else {
      await click('.projects-head [title="导入交接包"]');
      await click(".transfer-new-group");
      const name = await wait(() => q(".modal .gp-editor input"), "local group name");
      // The test window may be behind another Electron instance and unable to take focus.
      const icon = q(".gp-editor .help");
      icon.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      const help = await wait(() => q('[role="tooltip"]'), "group help");
      if (!help.closest("dialog[open]")) throw new Error("group help hidden behind the modal");
      icon.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      name.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(name, "新插画组");
      name.dispatchEvent(new Event("input", { bubbles: true }));
      const lead = q('.modal select[aria-label="组长"]');
      lead.value = "claude";
      lead.dispatchEvent(new Event("change", { bubbles: true }));
      await click(".gp-editor .primary");
      await wait(() => q('.modal select[aria-label="接续工作组"]')?.value, "new group selected");
      await click(".modal-actions .btn");
      await click('.projects-head [title="导入交接包"]');
      const select = await wait(() => q('.modal select[aria-label="接续工作组"]'), "local group picker");
      await click(".modal .field button");
      if (!q(".modal-actions .primary:disabled")) throw new Error("missing group was not required");
      select.value = select.options[1].value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await capture();
      await click(".modal-actions .primary");
      await wait(() => q(".modal")?.innerText.includes("导入完成"), "import complete");
      await click(".modal-actions .primary");
      await click(".hist");
      await wait(() => q(".chat")?.innerText.includes("目录已排好"), "original history");
      if (q(".denycard button") || (await window.mao.listActions()).length) throw new Error("stale approval");
      await click(".chat .att-preview");
      await wait(() => q(".lightbox img")?.naturalWidth === 127, "original image");
      q(".lightbox").click();
      await send("继续", "继续绘制插图");
      console.log("other-folder");
      await click('[data-page="control"]');
      await click('[data-tab="folders"]');
      await click('.cc-folders [data-command="folder"]');
      await click(".modal .row .btn");
      await wait(() => q('.modal input[type="radio"]')?.checked && q(".modal").innerText.includes("书架/图册"), "offer to copy the files");
      await click(".modal-actions .primary");
      await wait(() => q(".modal")?.innerText.includes("已更改"), "folder changed");
      await click(".modal-actions .primary");
      await click(".action-back");
      await wait(() => q(".chat")?.innerText.includes("项目文件夹已改为"), "note about the new folder");
      const replies = () => q(".chat").innerText.split("继续绘制插图").length;
      const before = replies();
      await send("再继续", "继续绘制插图");
      await wait(() => replies() > before, "reply from the new folder");
    }
  } catch (e) { return e.message + "\n" + document.body.innerText.slice(-1800); }
}

app.once("browser-window-created", (_event, win) => {
  nativeTheme.themeSource = COMPUTER === "source" ? "dark" : "light";
  win.setContentSize(1100, 640);
  win.webContents.on("console-message", msg => {
    if (msg.message === "other-folder") shelf = true;
    if (msg.message === "capture-transfer" && STUDIO_TRANSFER_PREVIEW) {
      setTimeout(async () => fs.writeFileSync(path.join(STUDIO_TRANSFER_PREVIEW, COMPUTER + ".png"), (await win.webContents.capturePage()).toPNG()), 200);
    }
  });
  win.webContents.once("did-finish-load", async () => {
    try {
      const problem = await win.webContents.executeJavaScript("(" + check + ")(" + JSON.stringify(COMPUTER) + "," + (process.env.STUDIO_TRANSFER_WITH_CODE === "1") + ")");
      if (problem) throw new Error(problem);
      console.log("transfer verified");
      app.quit();
    } catch (error) { console.error(error); app.exit(1); }
  });
});
require("../out/main/index.js");
