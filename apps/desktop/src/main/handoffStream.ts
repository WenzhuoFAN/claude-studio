import { promises as fs } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { Accounts } from "./accounts";
import { CHUNK, packetLength, protect, type WireJob } from "./handoffPackets.ts";

export type Channel = (action: Parameters<Accounts["handoff"]>[1], data: object, packet?: Parameters<Accounts["handoff"]>[4]) => Promise<any>;
type Stream = {
  job: WireJob; file: string; secret: string; signal: AbortSignal; call: Channel;
  progress: (percent: number) => void;
};

// Return periodically to renew presence, detect revocations, and service user commands.
export async function sendParts({ job, file, secret, call, signal, progress }: Stream) {
  const until = Date.now() + 4000;
  const key = protect(job, secret, "send");
  const fd = await fs.open(file, "r");
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size !== job.bytes) throw new Error("本机交接包已改变，请重新发送");
    let window = await call("next", { id: job.id });
    while (Date.now() < until) {
      signal.throwIfAborted();
      const { next, cursor } = window;
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > Math.ceil(job.bytes / CHUNK)) throw new Error("接收端进度无效");
      progress(Math.min(99, Math.floor(cursor * CHUNK * 100 / job.bytes)));
      if (next === null) {
        await delay(240, undefined, { signal });
        window = await call("next", { id: job.id });
        continue;
      }
      const raw = Buffer.alloc(packetLength(job.bytes, next));
      const start = next * CHUNK;
      let loaded = 0;
      while (loaded < raw.length) {
        const { bytesRead } = await fd.read(raw, loaded, raw.length - loaded, start + loaded);
        if (!bytesRead) throw new Error("无法完整读取交接包");
        loaded += bytesRead;
      }
      window = await call("push", {}, { id: job.id, index: next, bytes: key.seal(next, raw) });
    }
  } finally { key.destroy(); await fd.close(); }
}

/** Local file length is the checkpoint. Only full authenticated blocks are
 * acknowledged. After an interrupted disk write discard the partial block. */
export async function receiveParts({ job, file, secret, call, signal, progress }: Stream) {
  const until = Date.now() + 4000;
  const key = protect(job, secret, "receive");
  const fd = await fs.open(file, "a+", 0o600);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size > job.bytes || stat.size < CHUNK * job.cursor)
      throw new Error("接收缓存不完整，请重新发送");
    if (stat.size === job.bytes) return true;
    let index = Math.floor(stat.size / CHUNK);
    if (index * CHUNK < stat.size) await fd.truncate(index * CHUNK);
    while (Date.now() < until) {
      signal.throwIfAborted();
      const packet = await call("pull", { id: job.id, index });
      if (packet === null) {
        await delay(180, undefined, { signal });
        continue;
      }
      const part = key.open(index, packet);
      await fd.writeFile(part, { signal });
      await fd.datasync();
      index++;
      progress(Math.min(100, Math.floor(index * CHUNK * 100 / job.bytes)));
      if (index * CHUNK >= job.bytes) return true;
    }
    return false;
  } finally { key.destroy(); await fd.close(); }
}
