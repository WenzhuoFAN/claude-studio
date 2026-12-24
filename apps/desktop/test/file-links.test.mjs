import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { linkPaths, openFileLink, runsCode } from "../src/main/fileLinks.ts";
import { renderMarkdown } from "../src/renderer/src/markdown.ts";

const linked = (md) => /data-file="([^"]*)"/.exec(renderMarkdown(md))?.[1];

test("a link to a local file keeps the path as the model wrote it", () => {
  for (const p of ["テスト仕様書.xlsx", "docs/报告.md", "./a.md", "/Users/me/a.md", "~/a.md", "file:///Users/me/a%20b.xlsx", "app.ts:12", "src/app.ts#L12", "100%.xlsx",
    // not valid Markdown addresses, but common in replies
    "テスト仕様書 v2.xlsx", "报告 (最终).xlsx", "/Users/me/My Project/out", "My Project/app.ts:12", "C:\\Work\\.github\\_a.yml", "C:\\My Work\\a.md"]) {
    assert.equal(linked(`见 [点击打开](${p})。`), p);
    assert.equal(linked(`见 [点击打开](<${p}>)。`), p);
  }
  assert.equal(linked('[a](a.md "说明")'), "a.md");
  assert.match(renderMarkdown("[**重点** `a_b`](a b.md)"), /<strong>重点<\/strong> <code>a_b<\/code><\/a>/);
  assert.equal(linked('[a](<a" onclick="x.md>)'), "a&quot; onclick=&quot;x.md");
});

test("other links and ordinary text stay as they were", () => {
  for (const url of ["https://example.com/a.xlsx", "mailto:a@example.com", "#top", "javascript:alert(1)", "vscode://file/a.ts", "tel:123"]) {
    assert.equal(linked(`[a](${url})`), undefined, url);
    assert.ok(renderMarkdown(`[a](${url})`).includes(`href="${url}"`), url);
  }
  for (const text of ["[1](see the appendix)", "[注](见 https://example.com/a.html)", "[a](https://example.com/a b.html)"]) assert.equal(linked(text), undefined, text);
  assert.match(renderMarkdown("`[a](b c.md)`"), /<code>\[a\]\(b c\.md\)<\/code>/);
});

test("a link is looked up from the conversation's folder", () => {
  const mac = (target, base = "/work/app") => linkPaths(target, base, false, "/Users/me");
  assert.deepEqual(mac("docs/a.md"), ["/work/app/docs/a.md"]);
  assert.deepEqual(mac("~/a.md"), ["/Users/me/a.md"]);
  assert.deepEqual(mac("/docs/a.md"), ["/docs/a.md", "/work/app/docs/a.md"]);
  assert.deepEqual(mac("file:///Users/me/a%20b.md")[2], "/Users/me/a b.md");
  assert.deepEqual(mac("a%20b.ts:12"), ["/work/app/a%20b.ts:12", "/work/app/a b.ts:12", "/work/app/a%20b.ts", "/work/app/a b.ts"]);
  assert.deepEqual(mac("C#.md#L3-L9"), ["/work/app/C#.md#L3-L9", "/work/app/C#.md"]);
  assert.deepEqual(mac("100%.md"), ["/work/app/100%.md"]);
  assert.deepEqual(mac("file://server/share/a.md"), []);

  const win = (target, base = "D:\\work") => linkPaths(target, base, true, "C:\\Users\\me");
  assert.deepEqual(win("docs/a.md"), ["D:\\work\\docs\\a.md"]);
  assert.deepEqual(win("file:///C:/a%20b.md").at(-1), "C:\\a b.md");
  assert.deepEqual(win("app.ts:12"), ["D:\\work\\app.ts"], "an alternate data stream is not a line number");
  assert.deepEqual(win("a.bat. ."), ["D:\\work\\a.bat"]);
  for (const remote of ["\\\\server\\share\\a.md", "//server/share/a.md", "file://server/share/a.md", "\\\\?\\C:\\a.md"])
    assert.ok(win(remote).every((p) => p.startsWith("D:\\work\\")), remote);
  assert.deepEqual(win("a.md", "\\\\nas\\team\\app"), ["\\\\nas\\team\\app\\a.md"], "a project on a server can open its own files");
});

test("documents open, programs are only shown in their folder", async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "studio-links-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (name, mode = 0o644) => (fs.writeFileSync(path.join(dir, name), "x", { mode }), path.join(dir, name));
  let calls = [], failure = "";
  const shell = { openPath: async (p) => (calls.push(["open", p.normalize()]), failure), showItemInFolder: (p) => calls.push(["show", p.normalize()]) };
  const click = async (target) => ((calls = []), [await openFileLink(target, dir, shell), ...calls]);

  const book = put("テスト仕様書 v2.xlsx");
  assert.deepEqual(await click("テスト仕様書 v2.xlsx"), ["", ["open", book]]);
  assert.deepEqual(await click(encodeURI("テスト仕様書 v2.xlsx") + "#L3"), ["", ["open", book]]);
  put("データ.csv".normalize("NFD"));
  assert.deepEqual(await click("データ.csv"), ["", ["open", path.join(dir, "データ.csv")]]);
  fs.mkdirSync(path.join(dir, "out"));
  assert.deepEqual(await click("out/"), ["", ["open", path.join(dir, "out")]]);
  assert.deepEqual(await click("没有.xlsx"), ["找不到文件：没有.xlsx"]);

  const note = "这是程序或脚本，没有直接运行。已在文件夹中选中";
  for (const name of ["a.command", "a.BAT", "报告.xlsx.exe"]) assert.deepEqual(await click(path.basename(put(name))), [note, ["show", path.join(dir, name)]]);
  const script = put("a.js");
  assert.deepEqual([runsCode(script, true), runsCode(script, false)], [true, false], "Windows Script Host runs .js files");
  failure = "no app";
  assert.deepEqual(await click("テスト仕様書 v2.xlsx"), ["系统没能打开它（no app）。已在文件夹中选中", ["open", book], ["show", book]]);
  failure = "";
  if (process.platform === "win32") return;
  assert.deepEqual(await click(path.basename(put("run", 0o755))), [note, ["show", path.join(dir, "run")]]);
  assert.deepEqual(await click(path.basename(put("LICENSE"))), ["", ["open", path.join(dir, "LICENSE")]]);
  fs.symlinkSync(path.join(dir, "a.command"), path.join(dir, "说明.pdf"));
  assert.deepEqual(await click("说明.pdf"), [note, ["show", path.join(dir, "a.command")]], "a link must not hide a script");
});
