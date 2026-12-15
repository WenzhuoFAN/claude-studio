const assert = require("node:assert/strict");

// Run against an open conversation in the offline renderer harness.
module.exports = async function checkComposer(win) {
  const [width, height] = win.getSize();
  const js = (source) =>
    win.webContents.executeJavaScript(`(async () => {
    const field = document.querySelector(".composer textarea");
    const grip = document.querySelector(".composer-grip");
    const type = (text) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const key = (key) => grip.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    ${source}
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = grip.getBoundingClientRect();
    return {
      h: field.offsetHeight, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2),
      visible: document.querySelector(".composer-actions").getBoundingClientRect().bottom <= innerHeight && document.querySelector(".chat").offsetHeight > 0,
    };
  })()`);
  const drag = async (delta) => {
    const { x, y } = await js("");
    const pointer = (type, y) =>
      win.webContents.sendInputEvent({
        type,
        x,
        y,
        button: "left",
        clickCount: 1,
        modifiers: type === "mouseMove" ? ["leftButtonDown"] : [],
      });
    pointer("mouseDown", y);
    pointer("mouseMove", y - delta);
    pointer("mouseUp", y - delta);
    return js("");
  };
  const draft = await js("return field.value;");
  try {
    const short = await js('type("短句");');
    const long = await js('type("输入框自动增高。\\n".repeat(80));');
    assert.ok(long.h > short.h + 100 && long.visible, "Long drafts should grow without hiding the toolbar");
    const full = await js('document.querySelector(".composer-expand").click();');
    assert.ok(full.h > long.h + 80 && full.visible, "Expanded draft should use the available space");
    assert.equal((await js('type("继续修改");')).h, full.h, "Editing should keep the selected height");
    win.setSize(1100, 640);
    const smaller = await js("");
    assert.ok(smaller.h < full.h && smaller.visible, "Resizing must keep the send actions visible");
    assert.equal((await js('key("Home");')).h, short.h);
    const raised = await drag(140);
    assert.ok(Math.abs(raised.h - short.h - 140) < 3, "Dragging up should increase height");
    const lowered = await drag(-70);
    assert.ok(Math.abs(lowered.h - raised.h + 70) < 3, "Dragging down should reduce height");
    assert.ok((await js('key("ArrowUp");')).h > lowered.h);
    assert.equal((await js('key("ArrowDown");')).h, lowered.h);
    assert.equal((await js('document.querySelector(".composer-auto").click();')).h, short.h);
    assert.ok((await js('key("End");')).h > short.h);
    assert.equal((await js('key("Enter");')).h, short.h);
  } finally {
    win.setSize(width, height);
    await js(`document.querySelector(".composer-auto")?.click(); type(${JSON.stringify(draft)});`);
  }
};
