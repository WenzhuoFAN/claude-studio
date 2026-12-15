import { createReadStream } from "node:fs";
import type { Writable } from "node:stream";
import type { Attachment } from "../shared/types";

const fmtSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

// A stream-json line may contain hundreds of MiB of image data. Wait for the
// child to consume each block. A closed pipe does not always emit "drain".
function write(stream: Writable, part: string): Promise<void> | undefined {
  if (stream.destroyed || stream.writableEnded) throw new Error("发送管道已关闭");
  if (stream.write(part, "utf8")) return;
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.off("drain", drained);
      stream.off("error", failed);
      stream.off("close", closed);
    };
    const drained = () => {
      cleanup();
      resolve();
    };
    const failed = (err: Error) => {
      cleanup();
      reject(err);
    };
    const closed = () => failed(new Error("发送管道已关闭"));
    stream.once("drain", drained);
    stream.once("error", failed);
    stream.once("close", closed);
    if (stream.destroyed || stream.writableEnded) closed();
  });
}

export async function writeUserMessage(stream: Writable, text: string, files: Attachment[]): Promise<void> {
  const images = files.filter((f) => f.image);
  const note = files.length
    ? `\n\n[附件] 用户随这条消息附带了 ${files.length} 个文件（已复制到应用的附件文件夹，不在项目里）${images.length ? "；图片已直接附在这条消息里" : ""}：\n` +
      files.map((f) => `- ${f.name}（${fmtSize(f.size)}${f.image ? "，图片" : ""}）：${f.path}`).join("\n") +
      (files.some((f) => !f.image) ? "\n需要时用 Read 工具读取这些文件（PDF 也可以直接 Read）。" : "")
    : "";
  const body = JSON.stringify({ type: "text", text: text + note });
  const start = '{"type":"user","message":{"role":"user","content":[';
  const end = body + "]}}\n";
  if (!images.length) return write(stream, start + end);
  await write(stream, start);
  for (const file of images) {
    const header = '{"type":"image","source":{"type":"base64","media_type":' + JSON.stringify(file.mime) + ',"data":"';
    await write(stream, header);
    // Node's streaming base64 encoding carries the 1–2 trailing bytes across
    // short reads. Encoding individual buffers would insert padding mid-file.
    const input = createReadStream(file.path, { highWaterMark: 96 * 1024, encoding: "base64" });
    for await (const chunk of input) await write(stream, chunk);
    if (input.bytesRead !== file.size) throw new Error("图片在发送时发生变化 " + file.name);
    await write(stream, '"}},');
  }
  await write(stream, end);
}

// --replay-user-messages echoes images back. Avoid retaining a second copy in
// the JSON parser or the raw log. Delimiters can straddle any stdout chunk.
const imageData = /"media_type"\s*:\s*"image\/(?:png|jpeg|gif|webp)"\s*,\s*"data"\s*:\s*"/;
export class ClaudeLines {
  private parts: string[] = [];
  private tail = "";
  private skipping = false;
  private onLine: (line: string) => void;

  constructor(onLine: (line: string) => void) {
    this.onLine = onLine;
  }

  write(chunk: string) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      this.append(chunk.slice(start, newline < 0 ? undefined : newline));
      if (newline < 0) return;
      this.end();
      start = newline + 1;
    }
  }

  private append(part: string) {
    let s = this.tail + part;
    this.tail = "";
    for (;;) {
      if (this.skipping) {
        const end = s.indexOf('"');
        if (end < 0) return;
        s = s.slice(end);
        this.skipping = false;
      }
      const m = imageData.exec(s);
      if (!m) break;
      const at = m.index + m[0].length;
      this.parts.push(s.slice(0, at) + "[image omitted]");
      this.skipping = true;
      s = s.slice(at);
    }
    if (s.length > 160) this.parts.push(s.slice(0, -160));
    this.tail = s.slice(-160);
  }

  end() {
    if (this.tail) this.parts.push(this.tail);
    if (this.parts.length) this.onLine(this.parts.join(""));
    this.parts.length = 0;
    this.tail = "";
    this.skipping = false;
  }
}
