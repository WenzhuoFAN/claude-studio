const assert = require("node:assert/strict");
const fs = require("node:fs");

// Real clicks in a reply: files go to the main process with their conversation, web addresses to the browser.
module.exports = async function checkLinks(win) {
  const js = (source) =>
    win.webContents.executeJavaScript(`(async () => {
    const wait = () => new Promise(resolve => setTimeout(resolve, 120));
    ${source}
  })()`);
  const reply = [
    "已更新测试式样书：[点击打开 テスト仕様書.xlsx](テスト仕様書.xlsx)",
    "[带空格](docs/测试 结果.md) [Windows](C:\\Work\\.github\\a.yml) [绝对路径](file:///work/a%20b.pdf) [脚本](run.command)",
    "[网页](https://example.com/a) [脚本链接](javascript:window.hacked=true)",
  ].join("\n\n");
  await js(`
    window.savedForLinks = window.mao.getRun;
    window.choose("b"); await wait();
    window.mao.getRun = async () => ({ events: [
      { k: "user", text: "更新测试式样书", seq: 1, t: Date.now() - 9000 },
      { k: "text", text: ${JSON.stringify(reply)}, seq: 2, t: Date.now() - 1000 },
    ] });
    window.choose("a"); await wait();`);
  try {
    if (process.env.STUDIO_LINKS_CAPTURE) {
      await win.webContents.capturePage(); // a hidden window may first return an earlier frame
      await js("await wait();");
      fs.writeFileSync(process.env.STUDIO_LINKS_CAPTURE, (await win.webContents.capturePage()).toPNG());
    }
    const seen = await js(`
      const opened = [];
      window.mao.openFileLink = async (id, target) => { opened.push([id, target]); return target === "run.command" ? "没有直接运行" : ""; };
      window.mao.openLink = async (url) => { opened.push([url]); };
      const links = [...document.querySelectorAll(".msg.claude .md a")];
      for (const a of links) a.click();
      await wait();
      return { opened, title: links[0].title, toasts: [...document.querySelectorAll(".toast")].map(x => x.textContent), hacked: !!window.hacked, page: location.hash };`);
    assert.deepEqual(seen.opened, [
      ["a", "テスト仕様書.xlsx"],
      ["a", "docs/测试 结果.md"],
      ["a", "C:\\Work\\.github\\a.yml"],
      ["a", "file:///work/a%20b.pdf"],
      ["a", "run.command"],
      ["https://example.com/a"],
    ]);
    assert.equal(seen.title, "打开 テスト仕様書.xlsx");
    assert.deepEqual([seen.toasts, seen.hacked, seen.page], [["没有直接运行"], false, ""]);
  } finally {
    await js(`
      window.mao.getRun = window.savedForLinks;
      window.choose("b"); await wait();
      window.choose("a"); await wait();`);
  }
};
