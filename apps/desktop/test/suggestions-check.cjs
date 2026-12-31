const assert = require("node:assert/strict");
const fs = require("node:fs");

// Real key events in a finished conversation: Tab types the one suggestion, never over the user's own words.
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
    const row = document.querySelector(".suggestion"), line = row?.querySelector("span");
    return {
      value: field().value, focused: document.activeElement === field(), placeholder: field().placeholder,
      offer: line?.innerText, key: row?.querySelector("kbd")?.innerText, count: document.querySelectorAll(".suggestion").length,
      tidy: !row || line.scrollHeight <= line.clientHeight && row.getBoundingClientRect().bottom <= document.querySelector(".composer").getBoundingClientRect().top,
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
    const next = "把 MALLOC_ARENA_MAX=2 部署到预发布环境，跑一天后核对启动时间、内存占用和错误日志，结果达标就直接上线并写进部署文档";
    const start = await open("配置已改好，还没有上线。", [next]);
    assert.deepEqual([start.offer, start.key, start.count, start.tidy, start.placeholder], [next, "Tab", 1, true, ""]);
    if (process.env.STUDIO_SUGGESTIONS_CAPTURE) {
      await win.webContents.capturePage(); // a hidden window may first return an earlier frame
      await js("");
      fs.writeFileSync(process.env.STUDIO_SUGGESTIONS_CAPTURE, (await win.webContents.capturePage()).toPNG());
    }
    const taken = await press("Tab");
    assert.deepEqual([taken.value, taken.count, taken.focused], [next, 0, true]);
    const edited = await js(`type(${JSON.stringify(next + "，不要重启")});`);
    assert.equal(edited.count, 0);
    const away = await press("Tab");
    assert.deepEqual([away.value, away.focused], [next + "，不要重启", false], "Tab must keep moving the focus otherwise");
    const clicked = await js(`type(""); await wait(); document.querySelector(".suggestion").click();`);
    assert.deepEqual([clicked.value, clicked.focused], [next, true]);

    // A click in the reply takes the focus out of the field. The key works all the same, but not behind the settings.
    await js('type(""); document.activeElement.blur(); document.querySelector(".side-settings").click(); await wait(); document.activeElement.blur();');
    assert.equal((await press("Tab")).value, "", "Tab filled in a suggestion behind the settings");
    await js('document.querySelector(".side-toggle.back").click(); await wait(); document.activeElement.blur();');
    const outside = await press("Tab");
    assert.deepEqual([outside.value, outside.focused], [next, true]);
    await js('type("");');
    assert.equal((await press("Escape")).count, 0);

    assert.equal((await open("如需上线，告诉我「直接上线」。", undefined, 4)).offer, "直接上线");
    assert.equal((await js("window.changed(window.savedForSuggestions.runs);")).count, 0, "Nothing to suggest while a turn is running");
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
