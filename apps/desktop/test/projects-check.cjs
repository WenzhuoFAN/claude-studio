// Several projects at work: what runs, waits for the user or has just ended stands above the others.
const assert = require("node:assert/strict");
const path = require("node:path");
module.exports = async (win) => {
  const [width, height] = win.getContentSize();
  const open = (test) => win.loadFile(path.join(__dirname, "../out/renderer/index.html"), { query: { test } });
  try {
    win.setContentSize(1100, 640);
    await open("small");
    const small = await win.webContents.executeJavaScript(`(async () => {
      const wait = () => new Promise((resolve) => setTimeout(resolve, 120));
      await wait();
      localStorage.removeItem("collapsed");
      const runs = [["a", "p1", "running"], ["b", "p1", "done"], ["c", "p2", "done"], ["d", "p3", "done"]].map(([id, projectId, status], i) => ({ id, projectId, status, title: id, startedAt: i + 1, options: {} }));
      window.projectsChanged(["p1", "p2", "p3"].map((id, i) => ({ id, name: id, folder: "/demo/" + id, createdAt: i + 1 })));
      window.changed(runs);
      await wait();
      return [...document.querySelectorAll(".ahead .proj-name, .history .hist-title")].map((el) => el.innerText).join();
    })()`);
    assert.equal(small, "p1,a,b,d,c", "A small workspace does not show all its conversations");
    await open("large");
    await win.webContents.executeJavaScript(
      "(" +
        (async () => {
          const all = (css, from = document) => [...from.querySelectorAll(css)];
          const wait = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));
          const same = (value, expected, msg) => {
            if (JSON.stringify(value) !== JSON.stringify(expected)) throw new Error(msg + ": " + JSON.stringify(value) + " instead of " + JSON.stringify(expected));
          };
          const names = (css) => all(css + " .proj-name").map((el) => el.innerText);
          const layout = () => ({ ahead: names(".ahead"), rest: names(".history:not(.ahead)") });
          const project = (name) => all(".proj").find((el) => el.querySelector(".proj-name").innerText === name);
          const row = (title) => all(".hist").find((el) => el.querySelector(".hist-title").innerText === title);
          const lines = (title) => all(".hist-main > *", row(title)).map((el) => el.innerText);
          const dot = (title) => row(title).querySelector(".sdot").className;
          let focused = true;
          document.hasFocus = () => focused;
          const focus = async (on) => {
            focused = on;
            if (on) window.dispatchEvent(new Event("focus"));
            await wait();
          };
          await wait();
          localStorage.removeItem("collapsed");
          const start = Date.now() - 65 * 60_000;
          const runs = Object.fromEntries(
            [["w1", "p1", "接入天气接口", 10], ["b1", "p2", "导出旧文章", 40], ["b2", "p2", "换一个主题", 5], ["i1", "p3", "生成海岸线", 30], ["i2", "p3", "选定美术风格", 1]].map(([id, projectId, title, at]) => [
              id,
              { id, projectId, title, status: "done", startedAt: start, lastAt: start + at * 1000, turnLead: "gemini", tokens: { gemini: 43300 }, options: { groupId: "default", permission: "plan" } },
            ]),
          );
          const update = async (id, change) => {
            if (id) runs[id] = { ...runs[id], ...change };
            window.changed(Object.values(runs));
            await wait();
          };
          const projects = ["天气看板", "旧博客", "海岛小镇"].map((name, i) => ({ id: "p" + (i + 1), name, folder: "/demo/" + i, createdAt: i + 1 }));
          window.projectsChanged(projects);
          await update();
          same([layout(), all(".hist").length], [{ ahead: [], rest: ["旧博客", "海岛小镇", "天气看板"] }, 5], "With nothing in progress the project used last comes first, and all conversations show");
          const fold = async (name) => {
            project(name).querySelector(".proj-main").click();
            await wait();
          };
          await fold("海岛小镇");
          // The open project is a block of its own, the folded ones are plain rows, and all names and buttons keep their line.
          const block = (name) => getComputedStyle(project(name)).backgroundColor !== "rgba(0, 0, 0, 0)";
          const edges = (css, side = "left") => new Set(all(css).map((el) => Math.round(el.getBoundingClientRect()[side]))).size;
          same([block("旧博客"), block("海岛小镇"), edges(".proj-name, .hist-title"), edges(".proj-new")], [true, false, 1, 1], "An open project does not stand out, or its rows are out of line");
          await fold("海岛小镇");
          // One control center with a direct inbox badge, even with a two-digit count in a narrow column.
          window.mao.listActions = async () => Array.from({ length: 28 }, (_, i) => ({ key: "k" + i, runId: "x" + i, projectId: "p1", kind: "review", title: "", detail: "", thread: "", since: start, seq: 1, blocked: 0 }));
          await focus(true);
          await wait();
          same([all(".action-badge")[0]?.innerText, all(".action-entry").length, edges(".project-search, .action-entry", "right")], ["28", 1, 1], "The single entry should fill the sidebar");
          window.mao.listActions = async () => [];
          await focus(true);
          await wait();
          const footer = () => document.querySelector(".sidebar-team").offsetTop;
          const bottom = footer();

          await update("i1", { status: "running" });
          window.projectsChanged(projects.slice(2));
          await wait();
          same([names(".history"), footer()], [["海岛小镇"], bottom], "The agents do not stay at the bottom when every project is in progress");
          window.projectsChanged(projects);
          await update("w1", { status: "running" });
          same(layout(), { ahead: ["天气看板", "海岛小镇"], rest: ["旧博客"] }, "Projects at work are not above the others in their usual order");
          same(document.querySelector(".projects-head").innerText.replace(/\s+/g, " ").trim(), "正在推进 2 新项目", "Wrong heading");
          const events = [
            { k: "user", text: "", t: start },
            { k: "delegate", id: "e1", who: "codex", task: "画出地图" },
            { k: "delegate", id: "e2", who: "claude", task: "补测试" },
            { k: "delegate_result", id: "e2", who: "claude", ok: true, status: "completed", files: [], answer: "" },
          ];
          for (const [seq, event] of events.entries()) window.liveEvent("i1", { seq, t: start + 1, ...event });
          window.liveEvent("w1", { k: "tool", id: "t", name: "Read", summary: "api.md", seq: 1, t: start });
          await wait(500);
          same(lines("生成海岸线"), ["生成海岸线", "已完成 1/2 项 · 画出地图", "运行 1 小时 5 分钟 · 43.3k tokens"], "A conversation in the background does not show how far it is");
          same([lines("接入天气接口")[1], all(".hist-who > *", row("接入天气接口")).length], ["读取文件（api.md）", 1], "The lead's own step is missing");

          same([!!row("选定美术风格"), project("海岛小镇").querySelector(".proj-main").getAttribute("aria-expanded"), all(".hist").length], [true, "true", 5], "A conversation that is not archived was folded by itself");
          await fold("海岛小镇");
          same([project("海岛小镇").querySelector(".proj-more").innerText, !!row("选定美术风格"), !!row("生成海岸线")], ["+1", false, true], "The project does not fold when the user wants it");
          // The choice of the user holds in both groups.
          await update("i1", { status: "done" });
          window.choose("i1");
          await wait();
          window.choose("b1");
          await wait();
          same([layout().rest.includes("海岛小镇"), !!row("选定美术风格")], [true, false], "A project the user folded opens by itself");
          await update("i1", { status: "running" });
          window.choose("i2");
          await wait();
          same(row("选定美术风格")?.classList.contains("active"), true, "The open conversation is hidden in a folded project");

          window.mao.listActions = async () => [{ key: "a", runId: "i1", projectId: "p3", kind: "approval", title: "允许运行部署脚本", detail: "", thread: "", since: start, seq: 1, blocked: 0 }];
          await focus(true);
          await wait();
          same([lines("生成海岸线")[1], dot("生成海岸线")], ["等你审批：允许运行部署脚本", "sdot ask"], "The row does not say that it waits for the user");
          window.mao.listActions = async () => [];
          await focus(true);
          await wait();

          await update("w1", { status: "done", lastAt: start + 50_000 });
          same([layout().ahead, dot("接入天气接口"), lines("接入天气接口")[1].startsWith("已完成 · ")], [["天气看板", "海岛小镇"], "sdot fresh", true], "A result nobody has seen left the projects in progress");
          same(JSON.parse(localStorage.getItem("unseenRuns")), ["w1"], "Unseen results are forgotten with the window");
          window.choose("w1");
          await wait();
          same([layout().ahead, dot("接入天气接口")], [["天气看板", "海岛小镇"], "sdot done"], "Opening a result must clear its mark and leave the project in place");
          window.choose("i1");
          await wait();
          same([layout(), !!row("接入天气接口")], [{ ahead: ["海岛小镇"], rest: ["天气看板", "旧博客"] }, true], "A project whose result was read does not go back to the others, open as before");

          await focus(false);
          await update("i1", { status: "failed", lastAt: start + 60_000 });
          same([dot("生成海岸线"), row("生成海岸线").querySelector("b")?.innerText], ["sdot failed", "失败"], "A run that failed behind another window is not marked");
          await focus(true);
          same(row("生成海岸线").querySelector("b"), null, "The mark stays although the user sees the conversation");
          await update("i1", { status: "running" });
          await update("i1", { status: "done" });
          same([dot("生成海岸线"), localStorage.getItem("unseenRuns")], ["sdot done", "[]"], "A run that ended in front of the user is marked as new");
          window.choose("w1");
          await wait();
          same([layout().ahead, document.querySelector(".projects-head").innerText.startsWith("项目")], [[], true], "The group stays without projects in it");

          // A choice of the user counts more than the open conversation.
          project("天气看板").querySelector(".proj-main").click();
          await wait();
          same([!!row("接入天气接口"), project("天气看板").querySelector(".proj-row").classList.contains("active")], [false, true], "A folded project does not stand for its open conversation");
          project("天气看板").querySelector(".proj-main").click();

          for (let i = 0; i < 9; i++) runs["m" + i] = { ...runs.b1, id: "m" + i, title: "第 " + i + " 个任务", status: "running", startedAt: start + i };
          await update();
          window.choose("m8");
          await wait();
          const list = document.querySelector(".ahead").getBoundingClientRect(), last = row("第 8 个任务").getBoundingClientRect();
          same([last.top >= list.top, last.bottom <= list.bottom, document.querySelector(".history:not(.ahead)").clientHeight > 60], [true, true, true], "The open conversation is out of view, or the other projects are");
          same([document.querySelector(".ahead").scrollHeight > list.height, edges(".side-pages, .history .proj", "right")], [true, 1], "The rows get narrower when their list begins to scroll");
          localStorage.removeItem("collapsed");
          localStorage.removeItem("unseenRuns");
        }).toString() +
        ")()",
    );
  } finally {
    win.setContentSize(width, height);
    await win.loadFile(path.join(__dirname, "../out/renderer/index.html"));
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
};
