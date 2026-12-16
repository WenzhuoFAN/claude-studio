import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const checked = [];
const manifest = path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts", "com.anthropic.claude_code_browser_extension.json");

export function existsSync(file) {
  checked.push(file);
  return file === manifest;
}

export function readdirSync() {
  assert.fail("Chrome detection listed personal profiles");
}

export function readFileSync() {
  assert.fail("Chrome detection opened a file");
}

test("an isolated browser does not probe personal Chrome; macOS detects the host alone", async (t) => {
  const url = new URL("../src/main/chrome.ts", import.meta.url);
  const hook = registerHooks({
    resolve(id, ctx, next) {
      if (ctx.parentURL === url.href && id === "node:fs") return { url: import.meta.url, shortCircuit: true };
      return next(id, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { chromeInfo, chromeReady } = await import(url.href);
  assert.deepEqual(await chromeInfo("isolated", true), { host: false, extension: false });
  assert.deepEqual(checked, []);

  if (process.platform === "darwin") {
    const info = await chromeInfo(undefined, true);
    assert.deepEqual(info, { host: true, extension: false });
    assert.equal(chromeReady(info), true);
    assert.equal(checked.at(-1), manifest);
    assert.ok(checked.every((file) => file.endsWith(path.join("NativeMessagingHosts", path.basename(manifest)))));
    checked.length = 0;
    assert.deepEqual(await chromeInfo("isolated"), { host: false, extension: false });
    assert.deepEqual(checked, []);
  }
});
