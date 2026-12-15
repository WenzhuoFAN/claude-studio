import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import { ClaudeLines, writeUserMessage } from "../src/main/messageStream.ts";

function image(t, size) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-image-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = { image: true, name: "剪贴板.png", mime: "image/png", path: path.join(dir, "剪贴板.png"), size };
  fs.writeFileSync(file.path, randomBytes(size));
  return file;
}

test("streamed image blocks are byte-exact across base64 boundaries and respect backpressure", async (t) => {
  const files = [image(t, 1), image(t, 2), image(t, 3), image(t, 1024 * 1024 + 13)];
  const chunks = [];
  const stream = new Writable({
    highWaterMark: 8,
    write(chunk, _, done) {
      chunks.push(chunk);
      setImmediate(done);
    },
  });
  const prompt = '这是中文 🧪\n"quoted" \\';
  await writeUserMessage(stream, prompt, files);
  assert.ok(chunks.every((x) => x.length <= 160 * 1024));
  assert.ok(!stream.writableNeedDrain);
  const line = Buffer.concat(chunks).toString();
  assert.equal(line.split("\n").length, 2);
  const { message, type } = JSON.parse(line);
  assert.equal(type, "user");
  assert.equal(message.role, "user");
  assert.ok(message.content.at(-1).text.startsWith(prompt));
  for (const [i, file] of files.entries()) {
    const block = message.content[i];
    assert.equal(block.type, "image");
    assert.equal(block.source.media_type, "image/png");
    assert.equal(block.source.data, fs.readFileSync(file.path).toString("base64"));
  }
});

test("a closed pipe or missing image cannot hang a pending send or emit a complete invalid line", async (t) => {
  const file = image(t, 5000);
  let written = "";
  const stream = new Writable({
    highWaterMark: 1,
    write(chunk) {
      written += chunk.toString();
    },
  });
  const send = writeUserMessage(stream, "check", [file]);
  setImmediate(() => stream.destroy());
  await assert.rejects(send);
  assert.ok(!written.includes("\n"));
  fs.unlinkSync(file.path);
  const sink = new Writable({
    write(chunk, _, cb) {
      written += chunk.toString();
      cb();
    },
  });
  await assert.rejects(writeUserMessage(sink, "check", [file]), /剪贴板/);
  assert.ok(!written.includes("\n"));
});

test("Claude echo strips large inline images while preserving acknowledgements, text, and split records", () => {
  const data = "A".repeat(800000);
  const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data } };
  const prompt = { type: "text", text: '"media_type":"image/png","data":"keep this escaped text"' };
  const echo = JSON.stringify({ type: "user", message: { content: [image, prompt, image] }, isReplay: true });
  for (const size of [137, 65536, 2000000]) {
    const out = [];
    const lines = new ClaudeLines((line) => out.push(line));
    const data = '{"type":"init"}\n' + echo + '\n{"type":"result"}';
    for (let i = 0; i < data.length; i += size) lines.write(data.slice(i, i + size));
    lines.end();
    assert.equal(out.length, 3);
    assert.ok(out[1].length < 1000);
    const record = JSON.parse(out[1]);
    assert.equal(record.isReplay, true);
    assert.deepEqual(record.message.content[1], prompt);
    assert.equal(record.message.content[2].source.media_type, "image/jpeg");
    assert.equal(JSON.parse(out[2]).type, "result");
  }
});
