const assert = require("node:assert/strict");
const path = require("node:path");

// The logo and the name head the sidebar. On a Mac the traffic lights stand there, so they head the dispatch panel instead.
module.exports = async function brandCheck(win) {
  const js = (src) => win.webContents.executeJavaScript(src);
  const wait = () => new Promise((resolve) => setTimeout(resolve, 280));
  const inspect = () =>
    js(
      "(" +
        (() => {
          const el = (css) => document.querySelector(css);
          // A closed column stays in the page, but hidden.
          const icons = [...document.querySelectorAll(".brand-mark")].filter((e) => e.checkVisibility({ visibilityProperty: true }));
          const icon = icons[0];
          return {
            icons: icons.length,
            place: icon?.closest("aside").className,
            loaded: icon?.naturalWidth === 256 && icon.naturalHeight === 256,
            name: el(".brand-title")?.innerText,
            head: el(".panel-head")?.innerText,
            panel: el(".panel")?.getAttribute("aria-label"),
            row: el(".sidebar .brand")?.innerText,
            search: el(".project-search")?.getBoundingClientRect().top,
          };
        }).toString() +
        ")()",
    );
  const toggle = async (side) => {
    await js(`document.querySelector(".side-toggle${side}").click()`);
    await wait();
    return inspect();
  };
  const open = async (hash) => {
    await win.loadFile(path.join(__dirname, "../out/renderer/index.html"), { query: { test: "brand-" + hash }, hash });
    await wait();
    await js('window.choose("a")');
    await wait();
    const page = await inspect();
    assert.deepEqual([page.icons, page.loaded, page.name, page.panel], [1, true, "Starweave Studio", "分工面板"], JSON.stringify(page));
    return page;
  };

  const win11 = await open("win");
  assert.deepEqual([win11.place, win11.head], ["sidebar", "分工面板"]);

  const mac = await open("mac");
  assert.deepEqual([mac.place, mac.head, mac.row], ["panel", "Starweave Studio", ""], "The logo and the name still crowd the traffic lights");
  assert.ok(mac.search >= 40, "The search field slipped under the traffic lights");
  assert.equal((await toggle("")).place, "panel", "Closing the sidebar must not take the name away");
  await toggle("");
  const closed = await toggle(".right");
  assert.deepEqual([closed.icons, closed.row], [0, ""], "With the panel closed the name must not return to the traffic lights");
  assert.equal((await toggle(".right")).place, "panel");
};
