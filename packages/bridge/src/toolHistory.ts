/** Trim old observations after appending the newest, never in the middle of a tool call.
 * Every read still executes. Keep one fresh copy per file page in this workspace only. */
export class ToolHistory {
  private entries: { page?: string; text: string }[] = [];
  private size = 0;
  append(text: string, tool?: string, args?: Record<string, unknown>) {
    const page = tool === "read_file" || tool === "list_files" ? JSON.stringify([tool, args?.path ?? ".", args?.offset ?? 0]) : undefined;
    if (page) {
      const previous = this.entries.findIndex((e) => e.page === page);
      if (previous !== -1) this.size -= this.entries.splice(previous, 1)[0].text.length;
    }
    if (tool && ["run_command", "edit_file", "delete_file", "write_file", "review_changes", "computer_use"].includes(tool)) {
      // A previous observation of the workspace is no longer authoritative.
      this.entries = this.entries.filter((e) => !e.page);
      this.size = this.entries.reduce((n, e) => n + e.text.length, 0);
    }
    const item = boundedText(text, 32000);
    this.entries.push({ page, text: item });
    this.size += item.length;
    while (this.size > 32000) this.size -= this.entries.shift()!.text.length;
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
