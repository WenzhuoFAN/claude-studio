// System settings are never opened by this test.
module.exports = async (win) => {
  if (process.platform !== "darwin") return;
  const [w, h] = win.getContentSize();
  try {
    win.setContentSize(900, 640);
    await win.webContents.executeJavaScript(`(async () => {
      const wait = () => new Promise(r => setTimeout(r, 130));
      const one = s => document.querySelector(s);
      const check = (ok, message) => { if (!ok) throw new Error(message); };
      const api = window.mao;
      const original = [api.macPermissions, api.openMacPrivacy];
      let opened, pending;
      let data = {screen: "granted", accessibility: "denied", postEvent: "unknown"};
      api.macPermissions = async () => data;
      api.openMacPrivacy = async pane => { opened = pane; };
      try {
        window.choose("a");
        await wait();
        window.liveEvent("a", {seq: 101, t: Date.now(), k: "tool", id: "p", name: "mcp__mao-bridge__check_mac_permissions", summary: "屏幕录制与模拟输入"});
        window.liveEvent("a", {seq: 102, t: Date.now(), k: "tool_result", id: "p", isError: true, preview: "屏幕录制 已授权，辅助功能 未授权，模拟输入（子进程） 未知。"});
        window.liveEvent("a", {seq: 103, t: Date.now(), k: "tool", id: "blocked", name: "Bash", summary: "python devtool.py click 23 45"});
        window.liveEvent("a", {seq: 104, t: Date.now(), k: "tool_result", id: "blocked", isError: true, preview: "PreToolUse:Bash hook error: [Mac 系统权限] 模拟输入（子进程） 未授权。暂停相应操作。"});
        await wait();
        const links = document.querySelectorAll(".chat .mac-permission-link");
        check(links.length === 2 && one(".chat").innerText.includes("辅助功能 未授权"), "Missing Mac preflight result or settings shortcut");
        const button = links[1];
        const blocked = button.closest(".mac-preflight").innerText;
        check(blocked.includes("模拟输入（子进程） 未授权") && blocked.includes("devtool.py") && !blocked.includes("hook error"), "Missing blocked command details");
        button.click();
        await wait();
        const page = one(".s-permissions");
        check(page?.offsetHeight && page.scrollWidth <= page.clientWidth + 1, "Mac settings do not fit");
        const state = key => page.querySelector('[data-access="' + key + '"]').innerText;
        check(state("screen").includes("已授权") && state("accessibility").includes("未授权") && state("postEvent").includes("未知"), "Partial access misreported");
        for (const pane of ["screen", "accessibility"]) {
          page.querySelector('[data-pane="' + pane + '"]').click();
          await wait();
          check(opened === pane, "Wrong privacy pane");
        }
        api.macPermissions = () => new Promise(resolve => {pending = resolve;});
        page.querySelector(".recheck").click();
        await wait();
        api.macPermissions = async () => ({screen:"restricted", accessibility:"granted", postEvent:"granted"});
        window.dispatchEvent(new Event("focus"));
        await wait();
        pending(data);
        await wait();
        check(state("screen").includes("受限") && state("postEvent").includes("已授权"), "Stale permission probe won after focus");
        api.macPermissions = async () => {throw new Error("offline");};
        page.querySelector(".recheck").click();
        await wait();
        check(!page.innerText.includes("已授权") && page.querySelector('[role="alert"]'), "A failed check reused a previous grant");
        one(".settings .back").click();
        await wait();
        check(document.activeElement === button, "Focus lost after checking permissions");
      } finally {
        [api.macPermissions, api.openMacPrivacy] = original;
        window.choose("b");
        await wait();
      }
    })()`);
  } finally {
    win.setContentSize(w, h);
  }
};
