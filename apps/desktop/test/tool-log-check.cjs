module.exports = win => win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 120));
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  const original = window.mao.getRun;
  const chat = () => document.querySelector(".chat");
  const groups = () => [...chat().querySelectorAll("details.tool-log")];
  const tool = (id, name, summary) => ({ k:"tool", id, name, summary });
  const result = (id, preview) => ({ k:"tool_result", id, isError:true, preview });
  const event = (body, seq) => ({...body, seq, t:Date.now()});
  try {
    window.choose("b");
    await wait();
    window.mao.getRun = async () => ({ events:[
      { k:"user", text:"核对工具记录" },
      tool("read", "Read", "README.md"),
      tool("command", "Bash", "npm test"),
      result("command", "Exit code 1: tests failed"),
      tool("edit", "Edit", "example.ts"),
      { k:"text", text:"中间回复仍然可见" },
      { k:"verdict", pass:true, text:"审查结论仍然可见" },
      tool("next", "Bash", "git status")
    ].map((body, i) => event(body, i + 1)) });
    window.choose("a");
    await wait();
    const [older, latest] = groups();
    check(groups().length === 2 && !older.open && !latest.open, "Consecutive calls should fold at the message boundary");
    check(older.querySelector("summary").innerText.includes("3 次") && older.querySelector("summary").innerText.includes("1 次失败"), "Summary lost the call or failure count");
    check(!chat().innerText.includes("npm test") && chat().innerText.includes("中间回复仍然可见") && chat().innerText.includes("审查结论仍然可见"),
      "Default folding hid a reply or left raw tool output visible");

    older.querySelector("summary").click();
    await wait();
    check(older.open && [...older.querySelectorAll(".tsum")].map(row => row.innerText).join(",") === "README.md,npm test,example.ts", "Opening a group lost the ordered tool rows");
    check(older.innerText.includes("tests failed"), "Opening a group lost the command failure");
    older.querySelector("summary").click();
    latest.querySelector("summary").click();
    await wait();
    check(!older.open && latest.open, "Disclosure toggles affected another group");

    window.liveEvent("a", event(tool("blocked", "Bash", "node example.js"), 9));
    await wait();
    check(latest.open && latest.innerText.includes("node example.js"), "A live tool call collapsed an open group");
    window.liveEvent("a", event(result("blocked", "Command denied: requires approval"), 10));
    await wait();
    const deny = chat().querySelector(".denycard");
    check(latest.open && deny?.offsetHeight && !deny.closest("details"), "An approval request was hidden inside a collapsed log");
    check(!latest.innerText.includes("node example.js"), "An actionable failure was rendered twice");
  } finally {
    window.mao.getRun = original;
    window.choose("b");
    await wait();
    window.choose("a");
    await wait();
  }
})()`);
