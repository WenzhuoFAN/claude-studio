module.exports = win => win.webContents.executeJavaScript(`(async () => {
  const wait = () => new Promise(resolve => setTimeout(resolve, 120));
  const check = (ok, msg) => { if (!ok) throw new Error(msg); };
  const original = window.mao.getRun;
  const chat = () => document.querySelector(".chat");
  const groups = () => [...chat().querySelectorAll("details.tool-log")];
  const tool = (id, name, summary, started) => ({ k:"tool", id, name, summary, started });
  const result = (id, preview) => ({ k:"tool_result", id, isError:true, preview });
  const success = id => ({k:"tool_result",id,isError:false,preview:""});
  const diskCommand = "du -sh logs logs/shots tmp && ls logs/shots | wc -l && ls -lh logs/wsgr.log logs/gui-stdout.log";
  const base = Date.now() - 600000;
  let seq = 0;
  const event = (body, offset) => ({...body, seq:++seq, t:base + offset});
  try {
    window.choose("b");
    await wait();
    const events = [
      event({ k:"user", text:"核对工具记录" }, 0),
      event(tool("legacy", "Read", "old.md"), 100),
      event({ k:"text", text:"历史记录" }, 200),
      event(tool("legacy1", "Read", "old1.md"), 300),
      event(tool("legacy2", "Read", "old2.md"), 8300),
      event({ k:"text", text:"历史回复" }, 9000),
      event(tool("read", "Read", "README.md", true), 10000),
      event(tool("command", "Bash", "npm test", true), 11000),
      event(result("command", "Exit code 1: tests failed"), 12000),
      event({...tool("edit", "Edit", "example.ts", true), description:"修正 example.ts 的读取逻辑"}, 13000),
      event(success("edit"), 14000),
      event(success("read"), 496000),
      event({ k:"text", text:"中间回复仍然可见" }, 497000),
      event({ k:"verdict", pass:true, text:"审查结论仍然可见" }, 498000),
      event(tool("next", "Bash", diskCommand, true), 500000)
    ];
    window.mao.getRun = async () => ({ events });
    window.choose("a");
    await wait();
    const [legacy, estimated, older, latest] = groups();
    check(groups().length === 4 && groups().every(group => !group.open), "Consecutive calls should fold at the message boundary");
    const description = group => group.querySelector(".tool-log-description").innerText;
    check(legacy.querySelector(".tool-log-elapsed").innerText === "用时未知" && description(legacy).includes("读取文件（old.md）"), "Historical calls lost their purpose or displayed a fabricated time");
    check(estimated.querySelector(".tool-log-elapsed").innerText === "用时约 8 秒" && description(estimated).includes("old1.md、old2.md"), "Historical calls lost their recorded time span or combined targets");
    const summary = older.querySelector("summary");
    const elapsed = summary.querySelector(".tool-log-elapsed");
    const chevron = summary.lastElementChild;
    check(elapsed.innerText === "用时 8 分钟 6 秒" && summary.innerText.includes("1 次失败") && summary.title === "3 次工具调用", "A completed group did not show the elapsed time through the last parallel completion");
    check(!summary.querySelector(".tool-log-count") && chevron.matches("svg") && chevron.getBoundingClientRect().left > elapsed.getBoundingClientRect().right, "Completed summary should display elapsed time followed by a right-hand chevron");
    check(description(older).includes("读取文件（README.md）") && description(older).includes("运行测试") && description(older).includes("修正 example.ts 的读取逻辑"), "Collapsed completed group did not summarize all of its work or lost the agent's description");
    check(!chat().innerText.includes("npm test") && chat().innerText.includes("中间回复仍然可见") && chat().innerText.includes("审查结论仍然可见"),
      "Default folding hid a reply or left raw tool output visible");
    const progress = group => group.querySelector(".tool-live-status");
    check(!progress(older) && progress(latest)?.innerText.includes("正在处理") && progress(latest).innerText.includes("检查目录占用") && progress(latest).innerText.includes("统计文件数量") && progress(latest).innerText.includes("查看文件信息") && !progress(latest).innerText.includes("du -sh"), "Collapsed active command chain did not describe its actual work");
    check(getComputedStyle(progress(latest)).textOverflow === "ellipsis" && latest.querySelector(".tool-log-count").innerText === "1 次工具调用", "Long task descriptions should truncate without losing the call count");
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      check(getComputedStyle(progress(latest), "::after").animationName !== "none", "Live activity has no animation");
      // Tasks run for minutes: endless motion of anything but these would paint the page again for every frame.
      const cheap = ["transform", "translate", "rotate", "scale", "opacity", "offset", "computedOffset", "easing", "composite"];
      const costly = document.getAnimations().filter(a => a.effect.getTiming().iterations === Infinity && a.effect.getKeyframes().some(k => Object.keys(k).some(p => !cheap.includes(p))));
      check(!costly.length, "Endless motion repaints the page: " + costly.map(a => a.animationName));
    }
    window.liveEvent("a", event(success("next"),501000));
    await wait();
    check(latest.open === false && progress(latest)?.innerText.includes("最近操作") && !progress(latest).innerText.includes("正在"), "Completed call is still marked running");
    window.liveEvent("a", event(tool("reading","read_file","config.json",true),502000));
    await wait();
    check(!latest.open && progress(latest)?.innerText.startsWith("正在处理 · 读取文件（config.json）") && progress(latest).innerText.includes("检查目录占用"), "Collapsed status did not prioritize the new action while retaining the group's purpose");

    older.querySelector("summary").click();
    await wait();
    check(older.open && [...older.querySelectorAll(".tsum")].map(row => row.innerText).join(",") === "README.md,npm test,example.ts", "Opening a group lost the ordered tool rows");
    check(getComputedStyle(chevron).transform !== "none", "Completed group chevron did not rotate when opened");
    check(older.innerText.includes("tests failed"), "Opening a group lost the command failure");
    older.querySelector("summary").click();
    latest.querySelector("summary").click();
    await wait();
    check(!older.open && latest.open, "Disclosure toggles affected another group");

    window.liveEvent("a", event(tool("blocked", "Bash", "node example.js", true), 503000));
    await wait();
    check(latest.open && latest.innerText.includes("node example.js"), "A live tool call collapsed an open group");
    window.liveEvent("a", event(result("blocked", "Command denied: requires approval"), 504000));
    await wait();
    const deny = chat().querySelector(".denycard");
    check(latest.open && deny?.offsetHeight && !deny.closest("details"), "An approval request was hidden inside a collapsed log");
    check(!latest.innerText.includes("node example.js"), "An actionable failure was rendered twice");
    window.liveEvent("a", event({k:"note",from:"same",fromTitle:"协作项目",to:"a",kind:"note",text:"任务协作消息",mine:false},505000));
    await wait();
    check(progress(latest)?.innerText.startsWith("正在处理 · 读取文件（config.json）"), "A collaboration note hid an unfinished tool");
    window.liveEvent("a", event(tool("parallel", "Read", "other.json", true), 506000));
    await wait();
    const parallel = groups().at(-1);
    check(progress(latest) && progress(parallel), "An earlier group with an unfinished call already showed completed styling");
    window.liveEvent("a", event(success("parallel"),507000));
    await wait();
    check(progress(latest) && parallel.querySelector(".tool-log-elapsed")?.innerText === "用时 1 秒", "A completed parallel group did not settle independently");
    window.liveEvent("a", event(success("reading"),512000));
    window.liveEvent("a", event({k:"text",text:"操作结束"},513000));
    await wait();
    check(!progress(latest) && latest.querySelector(".tool-log-elapsed").innerText === "用时 12 秒", "An earlier group did not settle at the recorded completion time");
    window.liveEvent("a", event(tool("interrupted", "Bash", "long task", true), 514000));
    window.liveEvent("a", event({k:"exit",code:null,stopped:true}, 517000));
    await wait();
    const interrupted = groups().at(-1);
    check(!progress(interrupted) && interrupted.querySelector(".tool-log-elapsed").innerText === "用时 3 秒", "An interrupted tool lost its known elapsed time");

    const projectFrom = { id:"b", title:"同项目协调窗口" };
    window.liveEvent("a", event({ k:"user", projectFrom, text:"核对进度" }, 518000));
    window.liveEvent("a", event({ k:"user", projectFrom, text:"请继续第三步", steer:"queued", sid:"p1" }, 519000));
    await wait();
    const [direct, queued] = [...chat().querySelectorAll(".project-source")].map(el => el.closest(".bubble"));
    check(direct?.innerText.includes("同项目指令 · 来自「同项目协调窗口」") && direct.innerText.includes("核对进度") &&
      !direct.querySelector(".steer-state"), "Direct project instructions should show their source without a queue state");
    check(queued?.innerText.includes("请继续第三步") && queued.querySelector(".steer-state")?.innerText.includes("最晚在这一轮结束时送达"),
      "Project instructions lost their queued delivery state");
    window.liveEvent("a", event({ k:"steer_ack", sid:"p1" }, 520000));
    await wait();
    check(queued.querySelector(".steer-state").innerText === "已送达" &&
      queued.querySelector(".project-source").innerText.includes(projectFrom.title), "The delivery receipt lost its project source");
  } finally {
    window.mao.getRun = original;
    window.choose("b");
    await wait();
    window.choose("a");
    await wait();
  }
})()`);
