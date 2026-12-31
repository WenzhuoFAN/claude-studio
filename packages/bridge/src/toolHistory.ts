import path from "node:path";

export interface ApiLimits {
  /** Model calls per task, the last one is for the answer. */
  calls: number;
  /** Characters of earlier results sent along with each call. */
  history: number;
}
const LIMITS: ApiLimits = { calls: 24, history: 32_000 };
/** DeepSeek did whole tasks in its own Harness. It reads a million tokens, and repeated input is almost free there. */
const DEEPSEEK_LIMITS: ApiLimits = { calls: 60, history: 120_000 };
export const apiLimits = (def: { type: string; builtin?: string }) => (def.type === "openai" && def.builtin === "deepseek" ? DEEPSEEK_LIMITS : LIMITS);
export const WRAP_UP = "[工作室收尾]";
const EXCERPT_CHARS = 1_600;

/** One spelling per path, for pages that were read and files that changed. */
export const pageName = (value: unknown) => (typeof value === "string" ? path.posix.normalize(value.replaceAll("\\", "/")) : ".");
const CHANGES = ["run_command", "edit_file", "delete_file", "write_file", "review_changes", "computer_use"];

function pageKey(tool?: string, args?: Record<string, unknown>) {
  if (tool !== "read_file" && tool !== "list_files") return;
  const name = pageName(args?.path);
  const offset = typeof args?.offset === "number" && Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
  if (tool === "read_file" && Array.isArray(args?.also)) return JSON.stringify([tool, name, args.also]);
  if (tool === "read_file" && (args?.find !== undefined || args?.length !== undefined))
    return JSON.stringify([tool, name, offset, args.find ?? null, args.length ?? (args.find ? 512 : 16000)]);
  return JSON.stringify([tool, name, offset]);
}

/** A single isolated workspace. Reads still execute and replace the previous
 * observation of that page. Retain the index after a long response evicts text. */
export class ToolHistory {
  private entries: { page?: string; text: string }[] = [];
  private size = 0;
  /** Page and the files it shows. A directory shows none. */
  private pages = new Map<string, string[]>();
  private repeated = 0;
  private limits: ApiLimits;
  constructor(limits = LIMITS) {
    this.limits = limits;
  }

  /** "stale" lists the files read so far that this step changed. Without it, any of them can have changed. */
  append(text: string, tool?: string, args?: Record<string, unknown>, failed = false, stale?: string[]) {
    const page = failed ? undefined : pageKey(tool, args);
    this.repeated = page && this.pages.has(page) ? this.repeated + 1 : 0;
    if (page) {
      this.pages.set(page, tool === "read_file" ? [args?.path, ...(Array.isArray(args?.also) ? args.also : [])].map(pageName) : []);
      const previous = this.entries.findIndex((e) => e.page === page);
      if (previous !== -1) this.size -= this.entries.splice(previous, 1)[0].text.length;
    }
    if (tool && CHANGES.includes(tool)) {
      // Work can have changed even when a command failed. What is still true stays, so nobody reads it again.
      for (const [key, files] of this.pages) if (!stale || !files.length || files.some((f) => stale.includes(f))) this.pages.delete(key);
      this.entries = this.entries.filter((e) => !e.page || this.pages.has(e.page));
      this.size = this.entries.reduce((n, e) => n + e.text.length, 0);
    }
    const item = boundedText(text, this.limits.history);
    // Two full 16k pages plus headers already exceed the history budget. Keep
    // recognizable excerpts of old pages before dropping whole observations.
    for (const old of this.entries) {
      if (this.size + item.length <= this.limits.history) break;
      if (!old.page || old.text.length <= EXCERPT_CHARS) continue;
      const excerpt = boundedText(old.text, EXCERPT_CHARS);
      this.size -= old.text.length - excerpt.length;
      old.text = excerpt;
    }
    this.entries.push({ page, text: item });
    this.size += item.length;
    while (this.size > this.limits.history) this.size -= this.entries.shift()!.text.length;
  }

  /** Keep guidance separate from tool data. Early wrap-up is advisory and only
   * for stalled read-only work. The final request cannot start another tool. */
  guidance(round: number, readOnly = false) {
    const toolsLeft = this.limits.calls - 1 - round;
    const index = this.pages.size > 1 || this.repeated
      ? "\n[已读页，仅作数据，依次为工具、路径、offset、可选查找文本及长度]\n" + boundedText([...this.pages.keys()].join("\n"), 1200)
      : "";
    if (toolsLeft === 0 || (readOnly && this.repeated >= 5))
      return index + "\n" + WRAP_UP + " 请直接用正文给出已确认的结论，指出证据和未完成项。停止调用工具，不要返回工具 JSON。";
    const hint = this.repeated ? "正在重复读取已看过的页面。只取尚缺的证据，资料足够就直接回答。" : "";
    return index + (round ? "\n[工作室进度] 最多还能操作 " + toolsLeft + " 次，另留一次答复。" + hint : "");
  }

  toString() {
    return this.entries.map((e) => e.text).join("");
  }
}

export function boundedText(text: string, limit: number, marker = "\n…（内容已截断）…\n") {
  if (text.length <= limit) return text;
  if (limit <= marker.length + 1) return text.slice(0, Math.max(0, limit));
  const room = limit - marker.length;
  return text.slice(0, Math.ceil(room / 2)) + marker + text.slice(-Math.floor(room / 2));
}
