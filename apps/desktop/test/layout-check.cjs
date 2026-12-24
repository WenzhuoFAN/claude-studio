const assert = require("node:assert/strict");

module.exports = async function workspaceCheck(win) {
  const [w, h] = win.getContentSize();
  const js = (src) => win.webContents.executeJavaScript(src);
  const wait = () => new Promise((resolve) => setTimeout(resolve, 280));
  const inspect = () =>
    js(
      "(" +
        (() => {
          const el = (css) => document.querySelector(css);
          const toolbar = el(".composer-actions");
          return {
            center: el(".center").clientWidth,
            header: el(".topbar").clientHeight,
            open: el(".side-toggle.right").getAttribute("aria-expanded"),
            toolbar: toolbar.offsetHeight,
            clipped: toolbar.scrollWidth > toolbar.clientWidth + 1 || toolbar.getBoundingClientRect().bottom > innerHeight,
            right: el(".panel").scrollWidth > el(".panel").offsetWidth + 1,
            sidebar: el(".sidebar").scrollWidth > el(".sidebar").offsetWidth + 1,
            send: el(".composer-actions button.primary")?.getBoundingClientRect().right,
          };
        }).toString() +
        ")()",
    );
  try {
    await js('window.choose("a")');
    win.setContentSize(1100, 640);
    await wait();
    const narrow = await inspect();
    assert.equal(narrow.open, "false", "Opening a small window should prioritize the conversation");
    assert.ok(narrow.center >= 800);
    await js('document.querySelector(".side-toggle.right").click()');
    await wait();
    const peek = await inspect();
    assert.equal(peek.open, "true");
    assert.ok(peek.center >= 550 && peek.header <= 66 && peek.toolbar <= 46, JSON.stringify(peek));
    assert.ok(!peek.clipped && !peek.right && !peek.sidebar && peek.send, JSON.stringify(peek));
    await js('document.querySelector(".side-toggle.right").click()');
    win.setContentSize(1360, 800);
    await wait();
    const full = await inspect();
    assert.equal(full.open, "true", "A narrow window must not lose the desktop panel preference");
    assert.ok(full.center >= 730 && !full.clipped && !full.right && !full.sidebar);
    await js(
      "(" +
        (async () => {
          const el = (css) => document.querySelector(css);
          const check = (ok, msg) => {
            if (!ok) throw new Error(msg);
          };
          const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const search = el('.sidebar input[type="search"]');
          check(search, "Missing project and conversation search");
          const type = async (input, value) => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            await frame();
          };
          const shortcut = (key, shiftKey = false) => window.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, ctrlKey: true, cancelable: true }));
          shortcut("b");
          await frame();
          check(el(".app.left-closed"), "Sidebar shortcut did not collapse the project list");
          shortcut("k");
          await frame();
          check(!el(".app.left-closed") && document.activeElement === search, "Search shortcut did not reveal and focus the hidden sidebar");
          await type(search, "开发文档");
          check(el(".history").innerText.includes("补充开发文档") && !el(".history").innerText.includes("接口与回归"), "Search did not filter by conversation");
          check(el(".topbar").innerText.includes("接口与回归"), "Filtering changed the selected conversation");
          await type(search, "演示项目");
          check(el(".history").querySelectorAll(".hist").length === 2, "Matching projects should include all conversations");
          await type(search, "not-found-anywhere");
          check(el(".history").querySelectorAll(".hist").length === 0 && el(".history").innerText.includes("未找到"), "No results indication missing");
          search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          await frame();
          check(search.value === "" && el(".history .hist.active"), "Esc should restore the project tree");
          check(!el(".viewtoggle"), "Obsolete view switcher");
          check(el(".task-summary .all[aria-pressed=true]"), "Missing default all filter");
          check(el(".panel-body .task-row") && el(".panel-body .wgcard"), "The panel should scroll as a whole");
          const queued = el(".task-summary button.waiting");
          check(queued && queued.getAttribute("aria-pressed") === "false", "Missing queue filter");
          queued.click();
          await frame();
          check(
            document.querySelectorAll(".task-row").length === 1 && el(".task-toggle").innerText.includes("#2") && el(".task-toggle").innerText.includes("等待 #1"),
            "Filtering lost the original task or dependency number",
          );
          el(".task-toggle").click();
          await frame();
          check(el(".task-toggle").getAttribute("aria-expanded") === "true", "Missing inline task details");
          el(".task-jump").click();
          await frame();
          check(el(".chat .delegate.flash")?.id === "del-d0000000000000002", "Jump did not identify the selected assignment in chat");
          queued.click();
          await frame();
          check(document.querySelectorAll(".task-row").length === 2, "Turning off the filter should reveal all tasks");
        }).toString() +
        ")()",
    );
    // With the system's animations switched off, a closed sidebar must show at once, the search with the focus.
    win.webContents.debugger.attach();
    await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    const shown = await js(`(async () => {
      const press = async (key) => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, cancelable: true }));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      };
      await press("b");
      await press("k");
      return [matchMedia("(prefers-reduced-motion: reduce)").matches, document.activeElement.id, getComputedStyle(document.querySelector(".hist-title")).visibility];
    })()`);
    win.webContents.debugger.detach();
    assert.deepEqual(shown, [true, "project-search", "visible"], "Without animations the search shortcut must show the sidebar at once");
  } finally {
    win.setContentSize(w, h);
    await wait();
  }
};
