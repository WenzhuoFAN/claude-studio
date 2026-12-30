const fs = require("node:fs");

module.exports = async function checkFinalReply(win) {
  const js = source => win.webContents.executeJavaScript(`(async () => {
    const wait = () => new Promise(resolve => setTimeout(resolve, 120));
    const check = (ok, reason) => { if (!ok) throw new Error(reason); };
    const chat = () => document.querySelector(".chat");
    const all = selector => [...chat().querySelectorAll(selector)];
    const live = body => window.liveEvent("a", window.replyEvent(body));
    const final = () => all(".final-reply");
    const process = () => all(".turn-process");
    const result = { k: "result", ok: true, durationSec: 46, tokens: 7352, text: "" };
    const exit = { k: "exit", code: 0, stopped: false };
    ${source}
  })()`);
  await js(`
    await wait();
    window.savedReply = { getRun: window.mao.getRun, runs: await window.mao.listRuns(), send: window.mao.sendMessage };
    window.choose("b"); await wait();
    let seq = 0;
    window.replyEvent = body => ({...body, seq: ++seq, t: Date.now() - 48000 + seq * 1800 });
    const events = [
      { k: "user", text: "修复保存时重复提交的问题，再跑一下回归测试。" },
      { k: "text", text: "我先检查保存按钮的事件绑定。" },
      { k: "tool", id: "read", name: "Read", summary: "Editor.tsx", started: true },
      { k: "tool_result", id: "read", isError: false, preview: "" },
      { k: "text", text: "两次点击会并发提交。我会在保存时禁用按钮。" },
      { k: "delegate", id: "d123", who: "codex", task: "检查重复提交的回归用例" },
      { k: "delegate_result", id: "d123", who: "codex", ok: true, status: "completed", files: [], durationSec: 6, answer: "已核对边界条件。" },
      { k: "tool", id: "test", name: "Bash", summary: "npm test", started: true },
      { k: "tool_result", id: "test", isError: false, preview: "pass" }
    ].map(window.replyEvent);
    window.mao.getRun = async () => ({events});
    window.choose("a"); await wait();
    check(!process().length && chat().innerText.includes("事件绑定") && chat().innerText.includes("并发提交"), "Live progress must remain visible");
    const text = "**已修复重复提交。** 保存期间按钮会暂时禁用，失败后可以重试。\\n\\n回归测试 12 项全部通过，涵盖连续点击和断网重试。查看[测试报告](docs/tests.md)。";
    live({ k: "text", text });
    live({ ...result, text, answerSeq: 10, turns: 4 });
    live(exit);
    window.changed(window.savedReply.runs.map(r => ({ ...r, status:"done", options: { ...r.options, groupId:"team" } })));
    await wait();
  `);
  try {
    await js(`
      check(final().length === 1 && final()[0].dataset.seq === "10", "Missing standalone final reply or lost the original annotation target");
      check(process().length === 1 && !process()[0].open && !chat().innerText.includes("事件绑定"), "Completed steps still crowd out the answer");
      check(all(".md").filter(e => e.textContent.includes("已修复重复提交")).length === 1, "Echoed the final frame twice");
      check(final()[0].querySelector(".md strong") && final()[0].querySelector("a")?.dataset.file === "docs/tests.md" &&
        final()[0].querySelectorAll(".msg-tools button").length === 2, "Missing Markdown, link or copy actions");
      check(chat().innerText.includes("本轮完成") && all(".resultbar")[0].title.includes("7,352"), "Lost per-turn usage");
    `);
    if (process.env.STUDIO_REPLY_CAPTURE) {
      await win.webContents.capturePage();
      await js("await wait()");
      const box = await js(`
        const {x,y,width} = chat().getBoundingClientRect();
        return { x:Math.ceil(x), y:Math.ceil(y), width:Math.floor(width), height:Math.ceil(all(".resultbar")[0].getBoundingClientRect().bottom-y)+28 };
      `);
      fs.writeFileSync(process.env.STUDIO_REPLY_CAPTURE, (await win.webContents.capturePage(box)).toPNG());
    }
    await js(`
      process()[0].querySelector("summary").click(); await wait();
      check(chat().innerText.includes("事件绑定") && chat().innerText.includes("并发提交") && all(".tool-log").length === 2, "Could not recover original steps");
      process()[0].querySelector("summary").click(); await wait();
      if (!document.querySelector(".task-jump")) document.querySelector(".task-toggle")?.click();
      await wait();
      document.querySelector(".task-jump")?.click(); await wait();
      check(process()[0].open && document.querySelector("#del-d123.flash")?.offsetHeight, "Task jump must reveal the folded delegation");
      process()[0].querySelector("summary").click(); await wait();
      live({ k:"user", text:"只回复 OK" });
      live({ k:"text", who:"codex", text:"OK" });
      live({ ...result, who:"codex" });
      live(exit); await wait();
      check(final().length === 2 && final()[1].querySelector(".md").innerText === "OK" && process().length === 1, "Simple legacy Q&A must remain one direct reply");
      check(!chat().innerText.includes("0 轮"), "Invented a turn count");
      live({ k:"user", text:"检查旧版记录" });
      live({ k:"text", text:"正在检查旧版。" });
      live({ ...result, text:"旧版结论只在结果帧里。" });
      live(exit); await wait();
      check(final().at(-1).innerText.includes("旧版结论") && !chat().innerText.includes("正在检查旧版"), "Lost the legacy result-only conclusion");
      live({ k:"user", text:"生成文件" });
      live({ k:"text", text:"准备写入。" });
      live({ k:"tool", id:"w", name:"Write", summary:"report.md" });
      live({ k:"tool_result", id:"w", isError:false, preview:"" });
      live({ ...result, answerSeq:null });
      live(exit); await wait();
      check(chat().innerText.includes("report.md") && !chat().innerText.includes("准备写入") &&
        final().at(-1).innerText.includes("文件") && !final().at(-1).innerText.includes("通过"), "Missing file delivery or fabricated validation");
      live({ k:"user", text:"执行命令" });
      live({ k:"text", text:"检查权限。" });
      live({ k:"tool", id:"deny", name:"Bash", summary:"npm test" });
      live({ k:"tool_result", id:"deny", isError:true, preview:"permission denied" });
      live({ k:"text", text:"需要你确认命令。" });
      live(result); live(exit); await wait();
      check(document.querySelector("#approval-deny")?.offsetHeight && final().length === 5, "Folded an approval into the log");
      live({ k:"user", text:"重新检查" });
      live({ k:"text", text:"保留这条失败前的进度。" });
      live({ ...result, ok:false, text:"诊断信息" }); live({...exit, code:1});
      live({ k:"user", text:"再试" });
      live({ k:"text", text:"保留手动停止前的进度。" });
      live(result); live({...exit, stopped:true}); await wait();
      check(final().length === 5 && chat().innerText.includes("失败前的进度") && chat().innerText.includes("手动停止前的进度"), "Failed or stopped turn acquired a false conclusion");
      check(all(".resultbar.ok").length === 5, "Stopped turn displayed as successful");
      check(new Set(all("[data-seq]").map(n => n.dataset.seq)).size === all("[data-seq]").length, "Duplicate targets in a legacy result-only answer");
    `);
    await js(`
      document.querySelector(".jump-latest")?.click(); await wait();
      live({ k:"user", text:"请列出所有验证结果" });
      live({ k:"text", text:"正在整理。" });
      const longer = "**回归测试全部通过。**\\n\\n" + Array.from({length:60}, (_,i) => (i + 1) + ". 检查项目 " + i).join("\\n");
      live({ k:"text", text:longer });
      await wait();
      live({ ...result, text:longer });
      live(exit); await wait();
      const top = node => node.getBoundingClientRect().top - chat().getBoundingClientRect().top;
      check(top(final().at(-1)) >= 0 && top(final().at(-1)) < 80, "The outcome at the top of a long reply is off screen");
      document.querySelector(".jump-latest")?.click(); await wait();
      check(chat().scrollHeight - chat().clientHeight - chat().scrollTop < 2, "Could not reach end of long answer");
      live({ k:"user", text:"重新检查所有项目" });
      for (let i = 1; i < 20; i++) live({ k:"text", text:"正在处理第 " + i + " 项。" });
      await wait();
      chat().scrollTop -= 340; await wait();
      const reading = all(".msg.claude").at(-6);
      const start = top(reading);
      live({ k:"text", text:"整理完毕。" });
      live({ ...result, text:"整理完毕。" }); live(exit); await wait();
      check(reading.isConnected && Math.abs(top(reading) - start) < 2, "Folding pulled the reader away from progress");
      document.querySelector(".jump-latest")?.click(); await wait();
      check(final().at(-1).innerText.includes("整理完毕") && !chat().innerText.includes("正在处理第 5 项"), "Returning to the latest reply left the progress expanded");
      live({ k:"user", text:"检查配置文件" });
      for (let i = 1; i <= 12; i++) {
        live({ k:"tool", id:"read-" + i, name:"Read", summary:"config-" + i + ".json", started:true });
        live({ k:"tool_result", id:"read-" + i, isError:false, preview:"" });
      }
      await wait();
      const log = all(".tool-log").at(-1);
      log.querySelector("summary").click(); await wait();
      check(log.open && document.querySelector(".jump-latest"), "The expanded tool log should push the end below the visible area");
      live({ k:"text", text:"配置检查结束。" });
      live(result); live(exit); await wait();
      check(log.isConnected && log.open && log.querySelector(".toolline").offsetHeight, "Completing the turn closed the tool log being read");
      document.querySelector(".jump-latest").click(); await wait();
      check(final().at(-1).innerText.includes("配置检查结束"), "Missing conclusion after reading a tool log");
    `);
    await js(`
      live({ k:"user", text:"先检查第一项" });
      live({ k:"text", text:"第一项通过。" });
      live({ k:"user", steer:"queued", sid:"next", text:"第二项呢" });
      live({ ...result, text:"第一项通过。" }); live(exit);
      live({ k:"steer_ack", sid:"next" });
      live({ k:"text", text:"第二项也已检查。" });
      live(result); live(exit); await wait();
      const order = chat().innerText;
      check(final().at(-1).innerText.includes("第二项也已检查"), "Following did not resume after folding. distance " + (chat().scrollHeight - chat().clientHeight - chat().scrollTop) + " " + order.slice(-360));
      check(order.includes("第一项通过") && order.indexOf("第一项通过") < order.indexOf("第二项呢") && order.indexOf("第二项呢") < order.indexOf("第二项也已检查"), "Reordered an answer across queued input " + order.slice(-300));
      live({ k:"user", text:"修改两个文件" });
      live({ k:"delegate", id:"d124", who:"codex", task:"修订文档" });
      live({ k:"delegate_result", id:"d124", who:"codex", ok:true, status:"completed", files:["~ A.md", "~ B.md"], reviewId:"r124", answer:"提案已提交。" });
      live({ k:"task_review", id:"d124", approved:false, fileReviews:[{path:"A.md",status:"approved_written"},{path:"B.md",status:"rejected"}] });
      live({ ...result, answerSeq:null }); live(exit); await wait();
      const receipt = final().at(-1).innerText;
      check(receipt.includes("A.md") && !receipt.includes("B.md") && chat().innerText.includes("部分合并"), "A partial delivery must name only written files " + receipt + chat().innerText.slice(-240));
      live({ k:"user", text:"检查交付" });
      live({ k:"text", text:"准备检查用例。" });
      live({ k:"text", text:"审查结论：[d125] 通过" });
      live({ k:"verdict", id:"d125", pass:true, text:"" });
      live(result); live(exit); await wait();
      check(final().at(-1).innerText.includes("通过") && !chat().innerText.includes("准备检查用例"), "A verdict-only answer disappeared");
      live({ k:"user", text:"分析登录页" });
      live({ k:"text", text:"先看日志。" });
      live({ k:"text", text:"登录页白屏的完整结论。" + "旧浏览器缺少补丁。".repeat(60) });
      live({ k:"tool", id:"todo", name:"TodoWrite", summary:"3 项待办" });
      live({ k:"tool_result", id:"todo", isError:false, preview:"" });
      live({ k:"text", text:"以上就是全部内容。" });
      live(result); live(exit); await wait();
      const kept = all(".msg.claude").find(n => n.innerText.includes("白屏的完整结论"));
      check(kept?.offsetHeight && !kept.closest(".turn-process") && final().at(-1).innerText.includes("以上就是全部内容") &&
        !chat().innerText.includes("先看日志"), "A closing line folded the actual conclusion away");
      live({ k:"user", text:"给出完整清单" });
      live({ k:"text", text:"清单如下。\\n\\n" + "清单条目\\n\\n".repeat(60) });
      live(result); live(exit); await wait();
      const field = document.querySelector("#composer-message");
      const draft = field.value;
      const type = value => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,value);
        field.dispatchEvent(new Event("input",{bubbles:true}));
      };
      window.mao.sendMessage = async (id,text) => live({ k:"user", text });
      type("继续第二次检查"); await wait();
      document.querySelector(".composer .send-action").click(); await wait();
      type(draft); await wait();
      check(chat().innerText.includes("继续第二次检查") && chat().scrollHeight-chat().clientHeight-chat().scrollTop < 2, "Sending after reading the conclusion left the conversation behind");
    `);
  } finally {
    await js(`
      window.mao.getRun = window.savedReply.getRun;
      window.mao.sendMessage = window.savedReply.send;
      window.changed(window.savedReply.runs);
      window.choose("b"); await wait();
      window.choose("a"); await wait();
      delete window.savedReply;
      delete window.replyEvent;
    `);
  }
};
