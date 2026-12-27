// Only the reader moves the conversation: live records must not pull at the text while a card is open or somebody scrolls up.
module.exports = (win) =>
  win.webContents.executeJavaScript(`(async () => {
  const wait = (ms = 120) => new Promise(resolve => setTimeout(resolve, ms));
  const check = (ok, name) => { if (!ok) throw new Error(name); };
  const original = window.mao.getRun;
  const chat = () => document.querySelector(".chat");
  const left = () => chat().scrollHeight - chat().scrollTop - chat().clientHeight;
  const top = el => el.getBoundingClientRect().top - chat().getBoundingClientRect().top;
  const card = id => document.getElementById("del-" + id);
  const latest = () => document.querySelector(".jump-latest");
  const text = Array.from({length: 25}, (_, i) => "第 " + (i + 1) + " 条：核对输入输出，检查边界条件，补上回归测试。").join("\\n");
  let seq = 0;
  const event = body => ({...body, seq: ++seq, t: Date.now()});
  const live = body => window.liveEvent("a", event(body));
  const reply = i => ({k:"text", text:"第 " + i + " 步。" + "说明做了什么、为什么这样做。".repeat(5)});
  const task = (id, who) => ({k:"delegate", id, who, task:text, blocking:false});
  const failed = id => ({k:"delegate_result", id, ok:false, status:"failed", error:"测试没有通过\\n第二行\\n第三行", durationSec:5, files:[]});
  const during = async (records, step) => { for (let i = 0; i < records; i++) { live({k:"worker", id:"above", kind:"cmd", text:"npm test " + i}); await step(i); } };
  try {
    window.choose("b");
    await wait();
    const events = [event({k:"user", text:"检查接口"}), ...Array.from({length: 12}, (_, i) => event(reply(i)))];
    for (const [id, who] of [["above", "gemini"], ["failing", "codex"], ["done", "codex"]]) events.push(event(task(id, who)), event({k:"task_started", id, who}));
    events.push(event({k:"delegate_result", id:"done", ok:true, status:"completed", durationSec:34, files:[], answer:text}), event(reply(20)));
    window.mao.getRun = async () => ({events});
    window.choose("a");
    await wait();
    check(left() < 2 && !latest(), "A running conversation did not open at its end");

    const summary = card("done").querySelector("summary");
    const before = top(summary);
    summary.click();
    await during(6, () => wait(20));
    check(Math.abs(top(summary) - before) < 2, "The next record tore the reader away from the card that was just opened");
    check(latest(), "Missing the way back after opening a card at the end");
    summary.click();
    await wait();
    live(reply(21));
    await wait();
    check(left() < 2 && !latest(), "Closing the card at the end did not resume following");

    // A few pixels a frame, as with a trackpad or a slowly dragged scrollbar.
    let place = chat().scrollTop;
    const start = place;
    await during(20, async i => {
      chat().scrollTop = place -= 3;
      await wait(50);
      check(Math.abs(chat().scrollTop - place) < 2, "Record " + i + " pulled a slowly scrolling reader back to the end");
    });
    check(start - chat().scrollTop > 55, "Scrolling up did not get away from the end");
    live(reply(22));
    await wait();
    check(Math.abs(chat().scrollTop - place) < 2 && latest(), "A new reply moved the text of somebody who scrolled up");
    latest().click();
    live(reply(23));
    await wait();
    check(left() < 2 && !latest(), "Return-to-latest did not resume following");

    summary.click();
    await wait();
    chat().scrollTop += top(card("done")) + 60;
    await wait();
    const reading = top(card("done")), height = card("failing").offsetHeight;
    live(failed("failing"));
    await wait();
    check(card("failing").offsetHeight > height + 20, "The failed card above did not grow");
    check(Math.abs(top(card("done")) - reading) < 2, "A card above grew and moved the text being read");
    summary.click();
    latest()?.click();
    await wait();

    // Whatever opens within sight of the end stays part of what is followed.
    live({k:"tool", id:"x1", name:"Bash", summary:"npm test", started:true});
    await wait();
    [...chat().querySelectorAll(".tool-log summary")].at(-1).click();
    await wait();
    check(chat().querySelector(".tool-log-rows") && left() < 2, "The rows of a log opened at the end stayed out of sight");
    live(failed("above"));
    await wait();
    check(left() < 2, "A card above the view kept the newest record out of sight");

    for (let i = 30; i < 38; i++) live(reply(i));
    await wait();
    document.querySelector(".task-jump") ?? document.querySelector(".task-toggle").click();
    await wait();
    const jump = document.querySelector(".task-jump"), message = card(jump.closest("[id^=attempt-]").id.slice(8));
    check(left() < 2 && top(message) < 0, "The message of the task is already in view");
    // This reply reaches the page just after the click, before the way up has begun.
    live(reply(38));
    await wait(25);
    jump.click();
    await during(12, () => wait(60));
    check(top(message) >= 0 && top(message) < chat().clientHeight, "Live records kept the panel from showing the message of a task");
  } finally {
    window.mao.getRun = original;
    window.choose("b");
    await wait();
    window.choose("a");
    await wait();
  }
})()`);
