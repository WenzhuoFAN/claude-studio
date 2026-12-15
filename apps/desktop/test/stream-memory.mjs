// Run in a fresh process to keep the history benchmark's high-water mark out
// of this measurement. The sink counts bytes and does not retain the payload.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { writeUserMessage } from "../src/main/messageStream.ts";
import { MAX_IMAGE } from "../src/shared/attachmentLimits.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-stream-"));
try {
  const file = path.join(dir, "sample.png");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, MAX_IMAGE);
  const images = Array.from({ length: 4 }, () => ({ name: "sample.png", path: file, image: true, size: MAX_IMAGE, mime: "image/png" }));
  let bytes = 0;
  const sink = new Writable({
    write(data, _, cb) {
      bytes += data.length;
      setImmediate(cb);
    },
  });
  await writeUserMessage(sink, "sample", images);
  await new Promise((resolve) => sink.end(resolve));
  assert.ok(bytes >= 4 * Math.ceil(MAX_IMAGE / 3) * 4);
  console.log("4 × 20 MiB synthetic image stream", { bytes, peakRSSMiB: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)) });
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
