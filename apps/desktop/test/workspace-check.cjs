const path = require("node:path");

async function checkWorkspace() {
  const one = (selector) => document.querySelector(selector);
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const wait = async (test, message) => {
    for (let n = 0; n < 80; n++) {
      const value = test();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(message);
  };
  const click = async (selector) => (await wait(() => one(selector + ":enabled"), selector)).click();
  const type = (value) => {
    const input = one(".modal input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const fits = (selector) => {
    const el = one(selector);
    check(el.scrollWidth <= el.clientWidth + 1, selector + " overflows at the minimum window width");
  };
  const win = location.hash === "#win";
  let workspace = win ? "C:\\Documents\\Starweave" : "/Documents/Starweave";
  const root = win ? "D:\\" : "/Volumes/New Drive/工作区";
  const expected = win ? "D:\\小岛" : "/Volumes/New Drive/工作区/小岛";
  const existing = win ? "C:\\Demo\\旧项目" : "/Demo/旧项目";
  let picked = root;
  const requests = [];
  let fail = true;
  let broken = false;
  Object.assign(window.mao, {
    defaultWorkdir: async () => {
      if (broken) throw new Error("无法读取工作区");
      return workspace;
    },
    pickDir: async () => picked,
    setDefaultWorkdir: async (value) => {
      if (value === "offline") throw new Error("无法保存工作区");
      broken = false;
      return (workspace = value);
    },
    createProject: async (name, folder) => {
      requests.push({ name, folder });
      if (fail) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        throw new Error("文件夹已存在");
      }
      return { id: "project", name, folder: folder ?? expected };
    },
  });
  await click(".side-settings");
  await click('.settings-nav [data-page="data"]');
  const data = () => one(".s-data")?.innerText ?? "";
  await wait(() => data().includes(workspace), "Default workspace is missing from data settings");
  fits(".settings-body");
  const change = () => click('.s-data [aria-label="更改默认工作区"]');
  await change();
  await wait(() => data().includes(root), "Changing the workspace did not update its path");
  picked = "offline";
  await change();
  await wait(() => data().includes("无法保存工作区"), "Failed workspace change was not reported");
  check(data().includes(root), "A failed save replaced the last valid workspace");
  await click(".settings .back");
  await click(".projects-head .new-project");
  const submit = ".modal-actions .primary";
  const preview = () => one(".modal .folderbox")?.innerText;
  await wait(() => preview()?.includes(root), "New project did not use the updated workspace");
  check(one(submit).disabled, "An empty project name must not create a folder");
  type("../escape");
  await wait(() => one(".modal-err"), "Invalid folder names need immediate feedback");
  check(one(submit).disabled && !preview().includes("../"), "An invalid name escaped the root in the preview");
  type(" 小岛 ");
  await wait(() => preview() === expected, "Workspace preview lost the project name or separator");
  fits(".modal");
  const enter = () => one(".modal input").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  enter();
  enter();
  await wait(() => one(".modal-err")?.innerText.includes("文件夹已存在"), "Missing conflict feedback");
  check(requests.length === 1 && requests[0].folder === undefined && requests[0].name === "小岛", "Repeated Enter should submit one default creation");
  picked = existing;
  const choose = () => click(".modal .field .row button:first-child");
  await choose();
  await wait(() => preview() === existing, "Choosing an existing folder changed its path");
  await click(".modal .field .row button:nth-child(2)");
  await wait(() => preview() === expected, "Returning to the workspace lost the project name");
  fail = false;
  await click(submit);
  await wait(() => !one(".modal"), "Successful creation left the modal open");
  check(requests.length === 2 && requests[1].folder === undefined, "Reverting still passed the existing folder");
  broken = true;
  await click(".projects-head .new-project");
  await wait(() => one(".modal-err")?.innerText.includes("无法读取工作区"), "Unreadable workspace not reported");
  check(one(submit).disabled, "Unreadable workspace must not silently use a fallback");
  await choose();
  await wait(() => one(".modal input").value === "旧项目", "Existing folder did not supply a name");
  await click(submit);
  await wait(() => !one(".modal"), "Existing folder could not be added");
  check(requests[2].folder === existing, "Existing folders must be passed unchanged");
  await click(".side-settings");
  await click('.settings-nav [data-page="data"]');
  await wait(() => data().includes("无法读取工作区"), "Unable to see a workspace read failure");
  picked = root + "a".repeat(160);
  await change();
  await wait(() => data().includes(picked) && !data().includes("无法读取工作区"), "Unable to repair an unreadable workspace");
  fits(".settings-body");
  fits(".workspace-path code");
}

module.exports = async (win) => {
  const originalSize = win.getContentSize();
  try {
    win.setContentSize(1100, 640);
    for (const hash of ["mac", "win"]) {
      await win.loadFile(path.join(__dirname, "../out/renderer/index.html"), { query: { test: "workspace-" + hash }, hash });
      await win.webContents.executeJavaScript("(" + checkWorkspace.toString() + ")()");
    }
  } finally {
    win.setContentSize(...originalSize);
  }
};
