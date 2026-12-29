import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "studio-attachments-"));
const url = new URL("../src/main/attachments.ts", import.meta.url);
const hook = registerHooks({
  resolve(id, c, next) {
    if (c.parentURL === url.href && id.startsWith("../shared/")) return { url: new URL(id + ".ts", url).href, shortCircuit: true };
    if (c.parentURL === url.href && id === "./paths")
      return { url: "data:text/javascript," + encodeURIComponent("export const USER_DIR=" + JSON.stringify(folder)), shortCircuit: true };
    return next(id, c);
  },
});
after(() => {
  hook.deregister();
  fs.rmSync(folder, { recursive: true, force: true });
});
const { adopt, stageBlob, stageFiles, hasPendingUploads, runAttachDir, imagePath, preview, MAX_IMAGE, MAX_FILE, ATTACH_DIR } = await import(url.href);
const stage = async (text) => (await stageBlob("附件.txt", "text/plain", Buffer.from(text))).files[0];
const contents = (file) => fs.readFileSync(file.path, "utf8");

test("reusing attachments in another conversation leaves the original files intact", async () => {
  const files = await adopt("first", [await stage("first"), await stage("second")]);
  assert.deepEqual(files.map(contents), ["first", "second"]);
  const copy = await adopt("second", [files[0]]);
  assert.deepEqual(files.map(contents), ["first", "second"]);
  assert.equal(contents(copy[0]), "first");
  assert.equal(path.dirname(copy[0].path), runAttachDir("second"));
});

test("adding files in multiple batches cannot silently truncate a message", async () => {
  const files = await Promise.all(Array.from({ length: 21 }, (_, i) => stage("part " + i)));
  await assert.rejects(adopt("many", files), /20/);
  assert.equal(contents(files[0]), "part 0");
  assert.equal(contents(files[20]), "part 20");
});

test("one missing attachment leaves the entire draft available to retry", async () => {
  const keep = await stage("keep");
  const gone = await stage("unavailable");
  fs.unlinkSync(gone.path);
  await assert.rejects(adopt("retry", [keep, gone]), /附件/);
  assert.equal(contents(keep), "keep");
  assert.equal(contents((await adopt("retry", [keep]))[0]), "keep");
});

test("a disk error halfway through a batch removes only its new copies and permits retry", async (t) => {
  const [existing] = await adopt("target", [await stage("existing")]);
  const files = [await stage("one"), await stage("two")];
  const copy = fs.promises.link;
  let calls = 0;
  const stub = t.mock.method(fs.promises, "link", async (...args) => {
    if (path.basename(args[1]) === "附件 (3).txt" && ++calls === 1) throw new Error("test disk full");
    return copy(...args);
  });
  try {
    await assert.rejects(adopt("target", files), /test disk full/);
  } finally {
    stub.mock.restore();
  }
  assert.equal(contents(existing), "existing");
  assert.deepEqual(fs.readdirSync(runAttachDir("target")), [path.basename(existing.path)]);
  assert.deepEqual(files.map(contents), ["one", "two"]);
  assert.deepEqual((await adopt("target", files)).map(contents), ["one", "two"]);
});

test("large path-based files yield to the event loop, preserve bytes, and reject invalid inputs", async () => {
  const source = path.join(folder, "item.bin");
  fs.writeFileSync(source, "large");
  fs.truncateSync(source, MAX_FILE);
  const huge = path.join(folder, "huge.png");
  fs.writeFileSync(huge, "");
  fs.truncateSync(huge, MAX_IMAGE + 1);
  let tick = false;
  setImmediate(() => (tick = true));
  const r = await stageFiles([source, huge, folder, source + ".gone"]);
  assert.ok(tick);
  assert.equal(r.errors.length, 3);
  assert.equal(r.files.length, 1);
  assert.equal(r.files[0].size, MAX_FILE);
  const [sent] = await adopt("large", r.files);
  assert.equal(sent.size, MAX_FILE);
  assert.equal(fs.existsSync(r.files[0].path), false);
  assert.ok(fs.existsSync(source));
});

test("clipboard chunks are ordered, checked before writing, and never exposed as complete drafts until the last chunk", async () => {
  const start = (total = 6) => stageBlob("贴图", "image/png", Buffer.from("abc"), { total, offset: 0 });
  assert.equal(hasPendingUploads(), false);
  const first = await start();
  assert.equal(hasPendingUploads(), true, "between chunks the idle updater must wait");
  assert.equal(first.files.length, 0);
  assert.ok(first.upload);
  const last = await stageBlob("贴图", "image/png", Buffer.from("def"), { total: 6, offset: 3, upload: first.upload });
  assert.equal(contents(last.files[0]), "abcdef");
  assert.equal(last.files[0].name, "贴图.png");
  assert.equal(last.upload, undefined);
  assert.equal(hasPendingUploads(), false);
  assert.match((await start(MAX_IMAGE + 1)).errors[0], /上限/);
  const bad = await start();
  assert.equal(hasPendingUploads(), true);
  const reject = await stageBlob("贴图", "image/png", Buffer.from("de"), { total: 6, offset: 4, upload: bad.upload });
  assert.ok(reject.errors.length);
  assert.equal(hasPendingUploads(), false);
  const replay = await stageBlob("贴图", "image/png", Buffer.from("def"), { total: 6, offset: 3, upload: first.upload });
  assert.ok(replay.errors.length);
  assert.equal(contents(last.files[0]), "abcdef");
});

test("abandoned clipboard uploads block idle updates only until the final outstanding upload expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const start = () => stageBlob("chunk.txt", "text/plain", Buffer.from("abc"), { total: 6, offset: 0 });
  await start();
  t.mock.timers.tick(31_000);
  assert.equal(hasPendingUploads(), true);
  await start();
  t.mock.timers.tick(30_000);
  assert.equal(hasPendingUploads(), true);
  t.mock.timers.tick(30_000);
  assert.equal(hasPendingUploads(), false);
});

test("preview requests use a bounded thumbnail and never follow an outside symlink", async () => {
  const file = (await stageBlob("big.png", "image/png", Buffer.alloc(1024 * 1024))).files[0];
  let calls = 0;
  const make = async (abs, size) => {
    calls++;
    assert.equal(abs, file.path);
    assert.ok(size.width <= 256 && size.height <= 256);
    return { isEmpty: () => false, toPNG: () => Buffer.from("thumb") };
  };
  assert.equal(await preview(file.path, make), "data:image/png;base64,dGh1bWI=");
  assert.equal(await imagePath(file.path), file.path);
  const outside = path.join(folder, "private.png");
  fs.writeFileSync(outside, "not an attachment");
  assert.equal(await preview(outside, make), null);
  assert.equal(await imagePath(outside), null);
  if (process.platform !== "win32") {
    const other = path.join(ATTACH_DIR, "other.png");
    fs.symlinkSync(outside, other);
    assert.equal(await preview(other, make), null);
    await assert.rejects(adopt("test", [{ ...file, path: other }]), /附件/);
  }
  assert.equal(calls, 1);
});

test("when links are unavailable, moving a staged file still works by copying", async (t) => {
  const source = await stage("cross-volume");
  t.mock.method(fs.promises, "link", async () => {
    throw Object.assign(new Error("unsupported"), { code: "EXDEV" });
  });
  const [moved] = await adopt("fallback", [source]);
  assert.equal(contents(moved), "cross-volume");
  assert.equal(fs.existsSync(source.path), false);
});

test("two simultaneous sends cannot consume the same private staging file twice", async () => {
  const source = await stage("single");
  const results = await Promise.allSettled([adopt("race1", [source]), adopt("race2", [source])]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(contents(results.find((r) => r.status === "fulfilled").value[0]), "single");
});

test("an aborted transfer rolls back the private links and leaves the staged bytes in place", async () => {
  const files = [await stage("alpha"), await stage("beta")];
  await assert.rejects(
    adopt("abort", files, () => {
      throw new Error("cancelled");
    }),
    /cancelled/,
  );
  assert.deepEqual(files.map(contents), ["alpha", "beta"]);
  assert.deepEqual(fs.readdirSync(runAttachDir("abort")), []);
});

test("newly staged files and previous-conversation files are independent after delivery", async () => {
  const [source] = await adopt("again1", [await stage("retained")]);
  const [copy] = await adopt("again2", [source]);
  fs.writeFileSync(copy.path, "different");
  assert.equal(contents(source), "retained");
});
