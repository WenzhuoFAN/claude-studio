import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { UsageCheckpoint } from "./usage.js";

/** Codex stores the last context size and thread totals in different fields.
 * For pre-upgrade sessions read only a bounded tail and keep only counters.
 * Read before starting a resume, otherwise we may see the new turn's usage. */
export function codexContext(threadId: string, root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions")):
  { tokens: number; window?: number; checkpoint?: UsageCheckpoint } | undefined {
  if (!/^[\w-]{8,80}$/.test(threadId)) return undefined;
  const day = (d: Date) => path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  // a resumed thread keeps the file of the day it started: look back a few days
  for (let i = 0; i < 8; i++) {
    const dir = day(new Date(Date.now() - i * 86400_000));
    let name: string | undefined;
    try {
      name = readdirSync(dir).find((f) => f.endsWith(`-${threadId}.jsonl`));
    } catch {
      continue;
    }
    if (!name) continue;
    try {
      const file = path.join(dir, name);
      const size = statSync(file).size;
      const len = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(len);
      const fd = openSync(file, "r");
      try {
        readSync(fd, buf, 0, len, size - len);
      } finally {
        closeSync(fd);
      }
      const lines = buf.toString("utf8").split("\n").filter((l) => l.includes('"token_count"'));
      for (let k = lines.length - 1; k >= 0; k--) {
        try {
          const event = JSON.parse(lines[k]);
          if (event?.payload?.type !== "token_count") continue;
          const info = event.payload.info;
          const last = info?.last_token_usage?.input_tokens;
          if (!Number.isSafeInteger(last) || last < 0) continue;
          const u = info.total_token_usage;
          const checkpoint = u && Number.isSafeInteger(u.total_tokens) && u.total_tokens >= 0 &&
            u.total_tokens === u.input_tokens + u.output_tokens
              ? { id: threadId, total: u.total_tokens, input: u.input_tokens, output: u.output_tokens, cached: u.cached_input_tokens }
              : undefined;
          return { tokens: last, window: typeof info.model_context_window === "number" ? info.model_context_window : undefined, checkpoint };
        } catch {
          /* a cut-off first line */
        }
      }
    } catch {
      /* unreadable: fall back */
    }
    return undefined;
  }
  return undefined;
}
