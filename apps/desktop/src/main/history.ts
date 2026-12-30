import { closeSync, createReadStream, fstatSync, openSync, readSync } from "node:fs";
import { open } from "node:fs/promises";
import type { RunEvent } from "../shared/types";

// Stream history on conversation switches. Yield between chunks so IPC and
// live worker events keep flowing. A crashed process may leave an incomplete line.
export function parseRecord(line: string): RunEvent | undefined {
  if (!line.trim()) return;
  try {
    const ev = JSON.parse(line);
    if (typeof ev?.k === "string" && Number.isSafeInteger(ev.seq)) return ev as RunEvent;
  } catch {
    /* torn record */
  }
}
export async function readHistory(file: string): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  await scanHistory(file, (event) => events.push(event));
  return events;
}

export async function scanHistory(file: string, accept: (event: RunEvent) => void, before = Infinity) {
  let partial = "";
  try {
    for await (const chunk of createReadStream(file, { encoding: "utf8", end: before - 1 })) {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        const ev = parseRecord(line);
        if (ev) accept(ev);
      }
    }
    const last = parseRecord(partial);
    if (last) accept(last);
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
  }
}

const WORK = new Set<RunEvent["k"]>([
  "delegate", "delegate_detached", "delegate_result", "task_wait", "task_started", "task_interrupted", "task_review_progress",
  "task_review", "verification", "verdict", "worker", "worker_tokens", "tool", "result", "exit", "transfer",
]);

/** Who did what before a page of the chat. The chat goes back page by page, the dispatch panel covers the whole conversation. */
export async function readWork(file: string, before: number): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  await scanHistory(file, (event) => WORK.has(event.k) && events.push(event), before);
  return events;
}

const BLOCK = 64 * 1024;
const MAX_EVENTS = 240;
const MAX_BYTES = 768 * 1024;
const changed = () => new Error("对话记录发生变化，请重新选择对话");

// JSONL cursors are absolute byte offsets, not string indices or seq numbers.
// Split before decoding. Only a record spanning blocks needs concatenation.
class BackwardLines {
  private fragments: Buffer[] = [];

  private parse(head: Buffer) {
    const line = this.fragments.length ? Buffer.concat([head, ...this.fragments.reverse()]) : head;
    this.fragments.length = 0;
    return line.toString("utf8");
  }

  *read(block: Buffer, offset: number) {
    let end = block.length;
    while (end > 0) {
      const start = block.lastIndexOf(10, end - 1) + 1;
      const head = block.subarray(start, end);
      if (!start && offset > 0) {
        this.fragments.push(head);
        return;
      }
      const line = this.parse(head);
      if (line) yield { line, start: offset + start };
      end = start - 1;
    }
  }
}

/** An append during a read is delivered by live IPC and cannot shift an older page. */
export async function readHistoryPage(file: string, before?: number, fits?: (event: RunEvent) => boolean): Promise<{ events: RunEvent[]; olderCursor?: number }> {
  let fd;
  const events: RunEvent[] = [];
  try {
    fd = await open(file, "r");
    const size = (await fd.stat()).size;
    let offset = before ?? size;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw changed();
    if (before !== undefined && offset > 0) {
      const previous = Buffer.alloc(1);
      await fd.read(previous, 0, 1, offset - 1);
      if (previous[0] !== 10) throw changed();
    }
    const end = offset;
    const lines = new BackwardLines();
    let cursor = offset;
    while (offset > 0) {
      const block = Buffer.allocUnsafe(Math.min(offset, BLOCK));
      offset -= block.length;
      if ((await fd.read(block, 0, block.length, offset)).bytesRead !== block.length) throw changed();
      for (const { line, start } of lines.read(block, offset)) {
        const event = parseRecord(line);
        if (!event) continue;
        // Prefer complete turns. A single long turn can span several pages, but
        // always admit at least one record, even if it exceeds the byte budget.
        const boundary = event.k === "exit" && (events.length >= MAX_EVENTS / 2 || end - cursor >= MAX_BYTES / 2);
        if ((events.length && (boundary || events.length >= MAX_EVENTS || end - start > MAX_BYTES)) || (fits && !fits(event)))
          return { events: events.reverse(), olderCursor: cursor };
        events.push(event);
        cursor = start;
      }
    }
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
    if (before !== undefined) throw changed();
  } finally {
    await fd?.close();
  }
  return { events: events.reverse() };
}

/** Read only as far as the last checkpoint, even for a multi-year conversation. */
export function* reverseLines(file: string): Generator<string> {
  let fd;
  try {
    fd = openSync(file, "r");
    const lines = new BackwardLines();
    let offset = fstatSync(fd).size;
    while (offset > 0) {
      const block = Buffer.allocUnsafe(Math.min(offset, BLOCK));
      offset -= block.length;
      if (readSync(fd, block, 0, block.length, offset) !== block.length) throw changed();
      for (const { line } of lines.read(block, offset)) yield line;
    }
  } catch (err: any) {
    if (err.code !== "ENOENT") throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function* reverseHistory(file: string): Generator<RunEvent> {
  for (const line of reverseLines(file)) {
    const event = parseRecord(line);
    if (event) yield event;
  }
}

export function edgeEvent(file: string, which: "firstUser" | "last" | "lastUser"): RunEvent | undefined {
  if (which !== "firstUser") {
    for (const event of reverseHistory(file)) if (which === "last" || event.k === "user") return event;
    return;
  }
  let fd;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const fragments: Buffer[] = [];
    for (let offset = 0; offset < size; ) {
      const block = Buffer.allocUnsafe(Math.min(size - offset, BLOCK));
      if (readSync(fd, block, 0, block.length, offset) !== block.length) throw changed();
      offset += block.length;
      let pos = 0;
      while (pos < block.length) {
        const end = block.indexOf(10, pos);
        fragments.push(block.subarray(pos, end === -1 ? block.length : end));
        if (end === -1 && offset < size) break;
        const event = parseRecord(Buffer.concat(fragments).toString("utf8"));
        fragments.length = 0;
        if (event?.k === "user") return event;
        if (end === -1) break;
        pos = end + 1;
      }
    }
  } catch (error: any) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
