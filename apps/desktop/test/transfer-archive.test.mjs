import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { ZipFile } from "yazl";

import * as archive from "../src/main/transferArchive.ts";
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transfer-archive-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function make(file, paths, options = {}) {
  const zip = new ZipFile();
  const done = pipeline(zip.outputStream, fs.createWriteStream(file));
  const files = paths.map((name) => {
    zip.addBuffer(Buffer.from("test"), name, { mode: options.mode ?? 0o100644, compress: false });
    return { path: name, size: 4, mode: 420, sha256: hash("test") };
  });
  const metadata = Buffer.from(
    JSON.stringify({ version: 1, appVersion: "2.7.0", createdAt: 1, files, data: {}, ...options.override })
  );
  zip.addBuffer(metadata, "manifest.json");
  zip.end({ comment: hash(metadata) });
  await done;
}
test("rejects traversal, aliases, invalid Windows paths, symlinks, duplicates and newer archives", async (t) => {
  const file = path.join(fixture(t), "hostile");
  for (const paths of [
    ["code/a", "code/a"],
    ["code/E/a", "code/e/b"],
    ["code/é", "code/é"],
    ["code/.GiT/config"],
    ["code/.g\u200cit/config"],
    ["code/A", "code/a/b"],
    ["code/AUX.txt"],
    ["code/" + "a/".repeat(150) + "file"],
    ["code/x:y"],
    ["code/file."],
    ["code/a//b"],
    ["code/" + "x".repeat(256)],
  ]) {
    await make(file, paths);
    await assert.rejects(archive.readArchive(file), /路径|文件名|重复|不支持/);
  }
  for (const name of ["../outside", "/absolute", "C:/folder", "..\\test", "a/../test"]) {
    await make(file, ["x".repeat(name.length)]);
    const b = fs.readFileSync(file);
    fs.writeFileSync(file, Buffer.from(b.toString("latin1").replaceAll("x".repeat(name.length), name), "latin1"));
    await assert.rejects(archive.readArchive(file), /路径|损坏/);
  }
  await make(file, ["code/a"], { mode: 0o120777 });
  await assert.rejects(archive.readArchive(file), /链接|普通文件/);
  await make(file, ["code/a"], { override: { version: 999 } });
  await assert.rejects(archive.readArchive(file), /版本.*更新|版本过新/);
  await make(file, ["code/a"], { override: { files: [] } });
  await assert.rejects(archive.readArchive(file), /清单|不完整/);
});
test("ZIP64 export checksums are verified on read and again on extraction, preserving exact bytes", async (t) => {
  const dir = fixture(t),
    file = path.join(dir, "x"),
    source = path.join(dir, "source"),
    dest = path.join(dir, "new");
  fs.writeFileSync(source, Buffer.from([0, 13, 10, 255, 1]));
  await archive.writeArchive(file, "2.7.0", { name: "测试" }, [{ path: "code/测试.txt", source, size: 5, mode: 493 }]);
  const a = await archive.readArchive(file);
  assert.equal(a.data.name, "测试");
  assert.equal(a.files[0].sha256, hash(fs.readFileSync(source)));
  await archive.readArchive(file, { expected: a.hash, destination: () => dest });
  assert.deepEqual(fs.readFileSync(dest), fs.readFileSync(source));
  if (process.platform !== "win32") assert.ok(fs.statSync(dest).mode & 0o100);
  await assert.rejects(archive.readArchive(file, { destination: () => dest }), /EEXIST|已存在/);
  await make(file, ["code/f"]);
  await assert.rejects(archive.readArchive(file, { expected: a.hash }), /变化|不一致/);
  const b = fs.readFileSync(file);
  b[b.indexOf("test")] ^= 1;
  fs.writeFileSync(file, b);
  await assert.rejects(archive.readArchive(file), /校验|损坏/);
  fs.truncateSync(file, 15);
  await assert.rejects(archive.readArchive(file), /损坏|不完整/);
});
test("abort large streams and bound declared extraction sizes", async (t) => {
  const dir = fixture(t),
    file = path.join(dir, "x"),
    source = path.join(dir, "source");
  fs.writeFileSync(source, "");
  fs.truncateSync(source, 8 * 1024 ** 2);
  const ctl = new AbortController();
  await assert.rejects(
    archive.writeArchive(file, "2.7.0", {}, [{ path: "code/f", source, size: 8 * 1024 ** 2, mode: 420 }], {
      signal: ctl.signal,
      progress: () => ctl.abort(),
    }),
    /取消|abort/i
  );
  await make(file, ["code/file"]);
  await assert.rejects(archive.readArchive(file, { maxBytes: 3 }), /上限|过大/);
});

if (process.env.MAO_LARGE_TRANSFER)
  test("stream a single >4 GiB file in a >4 GiB ZIP64 archive", async (t) => {
    const dir = fixture(t),
      file = path.join(dir, "x"),
      source = path.join(dir, "source"),
      size = 2 ** 32 + 123;
    fs.writeFileSync(source, "");
    fs.truncateSync(source, size);
    fs.appendFileSync(source, "done");
    const expected = await archive.writeArchive(file, "2.7.0", {}, [{ path: "repo.bundle", source, size: size + 4, mode: 420 }]);
    assert.ok(fs.statSync(file).size > 2 ** 32);
    const result = await archive.readArchive(file, { expected, destination: () => path.join(dir, "restored") });
    assert.equal(result.bytes, size + 4);
    const f = fs.openSync(path.join(dir, "restored"), "r"),
      tail = Buffer.alloc(4);
    try {
      fs.readSync(f, tail, 0, 4, size);
      assert.equal(tail.toString(), "done");
    } finally {
      fs.closeSync(f);
    }
  });

test("a malformed digest must fail before opening the destination", async (t) => {
  const file = path.join(fixture(t), "offset");
  await make(file, ["code/test"], { override: { files: [{ path: "code/test", size: 4, mode: 420, sha256: [hash("test")] }] } });
  let writes = 0;
  await assert.rejects(
    archive.readArchive(file, {
      destination: () => {
        writes++;
        return undefined;
      },
    }),
    /校验|清单/
  );
  assert.equal(writes, 0);
});
