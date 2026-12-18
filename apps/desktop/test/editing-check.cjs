const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { Menu } = require("electron");

module.exports = async win => {
  const js = source => win.webContents.executeJavaScript(source);
  await js(`(async () => {
    const wait = () => new Promise(resolve => setTimeout(resolve, 120));
    const check = (ok, msg) => { if (!ok) throw new Error(msg); };
    const original = window.mao.getRun;
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const copied = [];
    const text = "**第一段**\\n\\n回复的结尾";
    try {
      Object.defineProperty(navigator, "clipboard", { configurable:true, value:{
        writeText: async value => { copied.push(value); }
      }});
      window.mao.getRun = async () => ({ events:[
        {k:"user",text:"测试复制",seq:1,t:Date.now()-1000},
        {k:"text",text,seq:2,t:Date.now()}
      ] });
      window.choose("a");
      await wait();
      const reply = document.querySelector(".msg.claude .body");
      const header = reply.querySelector(".msg-header");
      const content = reply.querySelector(".md");
      const footer = reply.querySelector(".msg-tools");
      check(header && !header.querySelector("button"), "Copy buttons are in the reply header");
      check(content.nextElementSibling === footer && footer.getBoundingClientRect().top >= content.getBoundingClientRect().bottom,
        "Copy buttons should follow the complete reply");
      const buttons = [...footer.querySelectorAll("button")];
      check(buttons.length === 2 && buttons.every(button => getComputedStyle(button).opacity === "1"), "Reply copy actions not visible");
      buttons[0].click();
      buttons[1].click();
      await wait();
      check(copied[0] === text, "Markdown copy changed the reply");
      check(copied[1].includes("第一段") && copied[1].includes("回复的结尾") && !copied[1].includes("**"), "Plain text copy includes Markdown or misses reply content");
    } finally {
      if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
      else delete navigator.clipboard;
      window.mao.getRun = original;
      window.choose("a");
      await wait();
    }
  })()`);

  // Keep the test window hidden and intercept just the OS popup. Electron
  // still creates the real menu and receives the right click from Chromium.
  const { installEditContextMenu } = await import(pathToFileURL(path.join(__dirname, "../src/main/editContextMenu.ts")).href);
  const originalPopup = Menu.prototype.popup;
  let presented;
  let context;
  const observer = (_, params) => { context = params; };
  win.webContents.on("context-menu", observer);
  Menu.prototype.popup = function(options) { presented = { menu:this, options }; };
  try {
    installEditContextMenu(win);
    const where = await js(`(() => {
      const field = document.querySelector("#composer-message");
      field.focus();
      const rect = field.getBoundingClientRect();
      return {x:Math.round(rect.left + 15),y:Math.round(rect.top + 12)};
    })()`);
    win.webContents.sendInputEvent({type:"mouseDown",button:"right",clickCount:1,...where});
    win.webContents.sendInputEvent({type:"mouseUp",button:"right",clickCount:1,...where});
    for (let i = 0; i < 20 && !presented; ++i) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(context?.isEditable, "Right-clicking the composer did not yield an editable context");
    assert.equal(presented?.options.window, win, "Right-click did not open the editing menu");
    const items = presented.menu.items;
    const paste = items.find(item => item.role === "paste");
    assert.equal(paste?.label, "粘贴");
    assert.equal(paste.enabled, context.editFlags.canPaste);
    assert.ok(items.some(item => item.role === "copy") && items.some(item => item.role === "cut"), "Other native editing operations are missing");
    // Simulate a valid paste capability without reading or changing the user's actual clipboard.
    presented = undefined;
    win.webContents.emit("context-menu", {}, { ...context, editFlags:{...context.editFlags,canPaste:true} });
    assert.equal(presented.menu.items.find(item => item.role === "paste").enabled, true);
    presented = undefined;
    win.webContents.emit("context-menu", {}, {...context,isEditable:false});
    assert.equal(presented, undefined, "Non-editable content should retain its existing context behavior");
  } finally {
    Menu.prototype.popup = originalPopup;
    win.webContents.removeListener("context-menu", observer);
  }
};
