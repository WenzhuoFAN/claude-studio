import test from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown } from "../src/renderer/src/markdown.ts";

const html = (text) => renderMarkdown(text).trim().replace(/^<p>|<\/p>$/g, "");

test("bold text in a Chinese sentence needs no spaces around it", () => {
  assert.equal(html("**结论：**内容正常。"), "<strong>结论：</strong>内容正常。");
  assert.equal(html("**结论：**README 已更新"), "<strong>结论：</strong>README 已更新");
  assert.equal(html("先看**「引号」**里的，再看**100%**的"), "先看<strong>「引号」</strong>里的，再看<strong>100%</strong>的");
  assert.equal(html("改了**`a.ts`**和**`b.ts`**两处"), "改了<strong><code>a.ts</code></strong>和<strong><code>b.ts</code></strong>两处");
  assert.equal(html("**见[说明](https://example.com/a**b)。**接着做"), '<strong>见<a href="https://example.com/a**b">说明</a>。</strong>接着做');
  assert.match(renderMarkdown("- **本地草稿：**停止输入两秒后保存"), /<li><strong>本地草稿：<\/strong>停止输入两秒后保存<\/li>/);
});

test("asterisks that are not a pair, or belong to code, stay as they are", () => {
  assert.equal(html("代码 `**不是：**粗体` 原样显示"), "代码 <code>**不是：**粗体</code> 原样显示");
  assert.equal(html("只有一个**星号，没有结尾"), "只有一个**星号，没有结尾");
  assert.equal(html("前后有空格 ** 不是粗体 ** 的"), "前后有空格 ** 不是粗体 ** 的");
  assert.equal(html("转义 \\*\\*不是：\\*\\*粗体"), "转义 **不是：**粗体");
  assert.equal(html("**bold** and *italic* and ***both***"), "<strong>bold</strong> and <em>italic</em> and <em><strong>both</strong></em>");
});
