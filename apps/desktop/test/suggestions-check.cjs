const assert = require("node:assert/strict");
const fs = require("node:fs");

// Real key events in a finished conversation: Tab types a suggestion, never over the user's own words.
module.exports = async function checkSuggestions(win) {
  const js = (source) =>
    win.webContents.executeJavaScript(`(async () => {
    const wait = () => new Promise(resolve => setTimeout(resolve, 120));
    const field = () => document.querySelector("#composer-message");
    const type = text => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field(), text);
      field().dispatchEvent(new Event("input", { bubbles: true }));
    };
    ${source}
    await wait();
    return {
      value: field().value, focused: document.activeElement === field(), placeholder: field().placeholder,
      chips: [...document.querySelectorAll(".suggestion")].map(x => x.innerText),
      pressed: document.querySelector('.suggestion[aria-pressed="true"]')?.innerText,
    };
  })()`);
  const press = async (keyCode) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode });
    return js("");
  };
  const open = (text, suggestions, seq = 1) =>
    js(`
      window.choose("b"); await wait();
      window.mao.getRun = async () => ({ events: [
        { k: "user", text: "优化内存占用", seq: ${seq}, t: Date.now() - 9000 },
        { k: "text", text: ${JSON.stringify(text)}, suggestions: ${JSON.stringify(suggestions)}, seq: ${seq + 1}, t: Date.now() - 1000 },
        { k: "exit", code: 0, stopped: false, seq: ${seq + 2}, t: Date.now() },
      ] });
      window.choose("a"); await wait();
      type(""); field().focus();`);
  await js(`
    window.savedForSuggestions = { getRun: window.mao.getRun, runs: await window.mao.listRuns(), draft: field().value };
    window.changed(window.savedForSuggestions.runs.map(r => ({ ...r, status: "done" })));`);
  win.webContents.focus();
  try {
    const items = ["先模拟部署 MALLOC_ARENA_MAX=2，核对结果后告诉我", "直接上线 MALLOC_ARENA_MAX=2"];
    const start = await open("配置已改好，还没有上线。", items);
    assert.deepEqual(start.chips, items);
    assert.ok(start.placeholder.includes("按 Tab 填入：" + items[0]), start.placeholder);
    const first = await press("Tab");
    assert.deepEqual([first.value, first.pressed, first.focused], [items[0], items[0], true]);
    if (process.env.STUDIO_SUGGESTIONS_CAPTURE) {
      await win.webContents.capturePage(); // a hidden window may first return an earlier frame
      await js("");
      fs.writeFileSync(process.env.STUDIO_SUGGESTIONS_CAPTURE, (await win.webContents.capturePage()).toPNG());
    }
    assert.equal((await press("Tab")).value, items[1]);
    assert.equal((await press("Tab")).value, items[0]);
    const edited = await js(`type(${JSON.stringify(items[0] + "，不要重启")});`);
    assert.deepEqual(edited.chips, [], "An edited suggestion is the user's own text");
    const away = await press("Tab");
    assert.deepEqual([away.value, away.focused], [items[0] + "，不要重启", false], "Tab must keep moving the focus otherwise");
    const clicked = await js(`type(""); await wait(); document.querySelectorAll(".suggestion")[1].click();`);
    assert.deepEqual([clicked.value, clicked.focused], [items[1], true]);
    await js('type("");');
    assert.deepEqual((await press("Escape")).chips, []);

    const single = await open("如需上线，告诉我「直接上线」。", undefined, 4);
    assert.deepEqual(single.chips, ["直接上线"]);
    assert.equal((await press("Tab")).value, "直接上线");
    assert.equal((await press("Tab")).focused, false, "A single suggestion must not trap the focus");
    assert.deepEqual((await js('type(""); window.changed(window.savedForSuggestions.runs);')).chips, [], "Nothing to suggest while a turn is running");
  } finally {
    await js(`
      const saved = window.savedForSuggestions;
      window.mao.getRun = saved.getRun;
      window.changed(saved.runs);
      window.choose("b"); await wait();
      window.choose("a"); await wait();
      type(saved.draft);`);
  }
};
