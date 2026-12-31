// Both directions use the same allow-list. Nothing from a foreign meta.json or
// board can confer a permission, select a CLI session, or revive a scheduler.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Attachment, Board, RunEvent, RunMeta } from "../shared/types";
import { TransferDigest } from "./transferBrief.ts";
import { portable } from "./transferArchive.ts";

const invalid = () => new Error("交接包中的对话或看板记录不完整，请在原电脑核对后重新转移");
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const validTime = (v: number) => Number.isFinite(v) && Math.abs(v) <= 8.64e15;

export function checkedId(id: string) {
  if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || Object.hasOwn(Object.prototype, id)) throw invalid();
  return id;
}

function clean(s: string) {
  if (typeof s !== "string") throw invalid();
  // Even a normalized event may contain a command preview, an earlier
  // recovery instruction or an error that quotes authorization headers.
  return s.replace(/((?:authorization|api[_-]?key|password|token|secret|(?:session|thread|conversation|resume(?:thread)?)[_-]?id)["']?\s*[=:]\s*|--(?:api[_-]?key|password|token|secret|resume|conversation|session-id)(?:=|\s+))(?:"(?:\\.|[^"\\\n])*"|'[^'\n]*'|(?:(?:bearer|basic)\s+)?[^\s,;]+)/gi, "$1[已隐藏]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|bearer\s+[\w.-]{8,})/gi, "[已隐藏]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[已隐藏]@");
}

function usage(values?: Record<string, number>) {
  if (values === undefined) return;
  if (!isRecord(values)) throw invalid();
  for (const [k, v] of Object.entries(values)) {
    if (Object.hasOwn(Object.prototype, k) || !Number.isFinite(v) || v < 0) throw invalid();
  }
  return values;
}

export function portableMeta(m: RunMeta) {
  if (!m || typeof m.title !== "string" || !validTime(m.startedAt) ||
      [m.lastAt, m.endedAt, m.archivedAt].some(v => v !== undefined && !validTime(v)) ||
      (m.costUsd !== undefined && !Number.isFinite(m.costUsd))) throw invalid();
  const corrections = m.usageCorrections;
  if (corrections !== undefined && (!isRecord(corrections) || Object.entries(corrections).some(([k, v]) =>
    !/^\d+$/.test(k) || !Array.isArray(v) || v.length !== 2 || !v.every(Number.isFinite)))) throw invalid();
  return {
    id: checkedId(m.id), title: clean(m.title), titleBy: ["user", "draft", "auto"].includes(m.titleBy ?? "") ? m.titleBy : undefined,
    startedAt: m.startedAt, endedAt: m.endedAt, lastAt: m.lastAt ?? m.endedAt ?? m.startedAt, archivedAt: m.archivedAt,
    status: m.status === "done" ? "done" as const : "stopped" as const,
    costUsd: m.costUsd, tokens: usage(m.tokens), cachedTokens: usage(m.cachedTokens), missingUsage: usage(m.missingUsage),
    usageVersion: m.usageVersion === 2 ? 2 as const : undefined, usageCorrections: corrections,
    options: { groupId: m.options?.groupId ? checkedId(m.options.groupId) : undefined,
      codexModel: "", codexEffort: "", permission: "whitelist" as const },
  };
}

export function portableBoard(board: Board, runs: ReturnType<typeof portableMeta>[], ids: Map<string, string>): Board {
  const local: Board = { conversations: {}, notes: [], readUpTo: {} };
  // Legacy boards can predate an entire section. A malformed section is not
  // equivalent to an empty one.
  if (!isRecord(board) || (board.notes !== undefined && !Array.isArray(board.notes)) ||
      (board.conversations !== undefined && !isRecord(board.conversations))) throw invalid();
  for (const m of runs) {
    const old = board.conversations?.[m.id];
    const id = ids.get(m.id)!;
    local.conversations[id] = {
      title: m.title, status: m.status, claims: [], startedAt: m.startedAt, updatedAt: m.lastAt ?? m.startedAt,
      goal: clean(old?.goal ?? ""), planStep: clean(old?.planStep ?? ""),
    };
  }
  let read = 0;
  for (const n of board.notes ?? []) {
    if (!n || !validTime(n.at) || typeof n.text !== "string") throw invalid();
    const to = n.to === "all" ? "all" : ids.get(n.to);
    if (!to) continue;
    read = Math.max(read, n.at);
    local.notes.push({ id: randomUUID(), at: n.at, kind: n.kind === "decision" ? "decision" : "note", text: clean(n.text),
      from: ids.get(n.from) ?? "app", to });
  }
  for (const id of ids.values()) local.readUpTo[id] = read;
  return local;
}

// Keep only display data and event-local relationships. New event kinds need
// an explicit decision about what belongs in an offline archive.
const tool = ["name", "summary", "description", "cmd"];
const counts = ["durationSec", "tokens", "cachedTokens", "outputTokens", "missingUsage"];
const fields: Record<RunEvent["k"], string[]> = {
  user: ["text", "steer", "sid", "attachments", "projectFrom"],
  steer_ack: ["sid"],
  delegate_detached: ["id", "bg"],
  init: ["model"],
  text: ["text", "who", "suggestions"],
  tool: ["id", ...tool, "started"],
  tool_result: ["id", "isError", "preview", "tool"],
  delegate: ["id", "who", "task", "mode", "accessMode", "queued", "expectsReceipt", "selection", "blocking",
    "dependsOn", "requireVerified", "parentId", "recoveryOf"],
  task_wait: ["id", "waitReason"],
  task_responsive: ["id"],
  task_suspended: ["id", "cause"],
  rework: ["id", "who", "rework"],
  task_interrupted: ["id", "who", "task", "reason", "at", "waitReason", "fileReviews"],
  attention: ["id", "title", "open"],
  action_resolved: ["key", "decision"],
  task_started: ["id", "who", "selection"],
  verification: ["id", "command", "passed", "summary", "fileReviews", "source", "status", "digests", "revision"],
  task_review_progress: ["id", "fileReviews"],
  task_review: ["id", "approved", "fileReviews"],
  delegate_result: ["id", "who", "conflict", "reviewId", "fileReviews", "status", "ok", ...counts,
    "files", "error", "answer", "model", "resumed"],
  verdict: ["id", "pass", "text"],
  note: ["from", "fromTitle", "to", "kind", "text", "mine"],
  worker: ["id", "who", "kind", "text"],
  worker_tokens: ["id", "tokens"],
  stderr: ["text"],
  notice: ["text", "warn"],
  result: ["who", "ok", "costUsd", "turns", "text", "answerSeq", "replyMode", "claudeMode", "cacheCreationTokens", ...counts],
  exit: ["code", "stopped", "redirect"],
  transfer: [],
};

const flags = new Set(["started", "isError", "queued", "expectsReceipt", "blocking", "requireVerified", "open",
  "passed", "approved", "ok", "resumed", "pass", "mine", "warn", "stopped", "redirect", "completed"]);
const numbers = new Set([...counts, "at", "revision", "costUsd", "turns", "answerSeq", "cacheCreationTokens", "code",
  "retryAt", "since", "minutes", "attempt", "max"]);
const lists = new Set(["suggestions", "dependsOn", "files", "paths", "cases", "trace"]);
// Some display names are resolved by indexing UI dictionaries.
const displayKeys = new Set(["who", "status", "kind", "agentId", "mode", "steer", "state", "author", "source"]);
const nested: Record<string, string[]> = {
  projectFrom: ["id", "title"],
  tool,
  conflict: ["kind", "holder", "completed"],
  holder: ["source", "taskId", "leader", "runId", "paths"],
  waitReason: ["kind", "agentId", "taskId", "retryAt", "since", "minutes", "probe", "holder"],
  rework: ["rootId", "author", "attempt", "max", "state", "reason", "failure"],
  failure: ["signature", "cases", "trace", "files", "command"],
};

function pick(value: unknown, keys: string[]) {
  if (!isRecord(value)) throw invalid();
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const v = value[key];
    if (v === undefined) continue;
    if (v === null && (key === "answerSeq" || key === "code" || key === "sha256")) out[key] = null;
    else if (numbers.has(key)) {
      if (!Number.isFinite(v)) throw invalid();
      out[key] = v;
    } else if (flags.has(key)) {
      if (typeof v !== "boolean") throw invalid();
      out[key] = v;
    } else if (lists.has(key)) {
      if (!Array.isArray(v)) throw invalid();
      out[key] = v.map(clean);
    } else if (key === "fileReviews" || key === "digests") {
      if (!Array.isArray(v)) throw invalid();
      out[key] = v.map(file => {
        const item = pick(file, ["path", key === "fileReviews" ? "status" : "sha256"]);
        if (typeof item.path !== "string" || (key === "fileReviews" &&
            !["approved_written", "pending", "rejected", "needs_reverify"].includes(String(item.status)))) throw invalid();
        return item;
      });
    } else if (key === "attachments") {
      if (!Array.isArray(v)) throw invalid();
      out[key] = v; // Rebuilt from the inventory below.
    } else if (Object.hasOwn(nested, key)) out[key] = pick(v, nested[key]);
    else {
      if (typeof v !== "string" || (displayKeys.has(key) && Object.hasOwn(Object.prototype, v))) throw invalid();
      out[key] = clean(v);
    }
  }
  return out;
}

/** Keep an image's extension even when the device cannot store the original
 * filename. The display name is never interpreted as a filesystem path. */
export function attachmentAlias(name: string) {
  const ext = path.posix.extname(name);
  return "attachment-" + createHash("sha256").update(name.normalize("NFC")).digest("hex").slice(0, 24) +
    (/^\.[a-z0-9]{1,14}$/i.test(ext) ? ext : ".bin");
}
type Mapping = {
  ids: Map<string, string>; attachments: Map<string, number>; dest?: string; strict?: boolean;
  aliases?: Map<string, string>;
};
function attachmentMapper(map: Mapping) {
  const names = new Map<string, string>();
  for (const name of map.attachments.keys()) {
    const key = name.normalize("NFC");
    if (names.has(key)) throw new Error("附件名称重复：" + name);
    names.set(key, name);
  }
  return (a: Attachment) => {
    // On export recognize both source path conventions. The archive itself
    // contains a basename, never a relative directory or an absolute path.
    let base: string;
    try {
      const original = path.win32.basename(a.path);
      base = portable(map.aliases?.get(original.normalize("NFC")) ?? original);
    }
    catch (error) { if (map.dest || map.strict) throw new Error("附件路径不安全"); return; }
    if (map.dest && a.path !== base) throw new Error("附件路径不安全：" + base);
    const name = names.get(base.normalize("NFC"));
    if (!name || (map.dest && a.size !== map.attachments.get(name))) {
      // A file that is gone on the old computer cannot come along. The message still can.
      if (!map.dest && !map.strict) return;
      throw new Error("附件缺失或大小不符：" + base);
    }
    const display = typeof a.name === "string" && a.name.length <= 255 && !/[\\/\x00-\x1f\x7f]/.test(a.name)
      && name === attachmentAlias(a.name) ? a.name : name;
    return { name: display, path: map.dest ? path.join(map.dest, name) : name, size: map.attachments.get(name)!,
      mime: typeof a.mime === "string" ? a.mime : "application/octet-stream", image: a.image === true };
  };
}

function event(line: string, ids: Mapping["ids"], attachment: ReturnType<typeof attachmentMapper>): RunEvent {
  const raw = JSON.parse(line);
  if (typeof raw?.k !== "string" || !Object.hasOwn(fields, raw.k) || !validTime(raw.t) ||
      !Number.isSafeInteger(raw.seq) || raw.seq < 0 || raw.seq > Number.MAX_SAFE_INTEGER - 1e6) throw invalid();
  const kind = raw.k as RunEvent["k"];
  const e = { k: kind, seq: raw.seq, t: raw.t, ...pick(raw, fields[kind]) } as RunEvent;
  if (e.k === "init") { e.sessionId = ""; e.mcp = ""; }
  if (e.k === "note") {
    e.from = ids.get(e.from) ?? "app";
    e.to = e.to === "all" ? "all" : ids.get(e.to) ?? "app";
  }
  if (e.k === "user") {
    if (e.projectFrom) e.projectFrom.id = ids.get(e.projectFrom.id) ?? "app";
    if (e.attachments) e.attachments = e.attachments.flatMap(a => attachment(a) ?? []);
  }
  const holder = e.k === "delegate_result" ? e.conflict?.holder :
    (e.k === "task_wait" || e.k === "task_interrupted") && e.waitReason?.kind === "external_files" ? e.waitReason.holder : undefined;
  if (holder) {
    holder.runId = ids.get(holder.runId) ?? "app";
    holder.paths ??= [];
  }
  // Legacy normalized receipts can omit display fields when a tool returned
  // no text. Restore their neutral representation without fabricating results.
  if (e.k === "result") e.text ??= "";
  if (e.k === "tool_result") {
    e.preview ??= "";
    if (e.tool && (!e.tool.name || e.tool.summary === undefined)) throw invalid();
  }
  if (e.k === "tool") {
    if (!e.name) throw invalid();
    e.summary ??= "";
  }
  if (e.k === "delegate_result") { e.files ??= []; e.answer ??= ""; }
  if (e.k === "delegate" || e.k === "task_interrupted") {
    if (e.task === undefined || !e.id || !e.who) throw invalid();
  }
  if (e.k === "rework") {
    const f = e.rework?.failure;
    if (!f) throw invalid();
    f.cases ??= [];
    f.trace ??= [];
    f.files ??= [];
  }
  if (e.k === "action_resolved" && !e.key || e.k === "task_wait" && !e.waitReason?.kind ||
      fields[kind].includes("text") && !("text" in e)) throw invalid();
  return e;
}

function parsed(line: string) {
  try {
    const value = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch { return; }
}

export async function copyHistory(source: string, dst: string, map: Mapping, signal: AbortSignal) {
  const digest = new TransferDigest();
  const attachment = attachmentMapper(map);
  // The app itself writes the history that is exported. A crash can leave half
  // a line in it, which the conversation skips as well. A package comes from elsewhere and must be exact.
  const exporting = !map.dest;
  let seq = -1;
  function convert(line: string) {
    if (!line.trim()) return "";
    if (line.length > 16 * 1024 ** 2) throw new Error("单条对话记录过长，无法安全迁移");
    let e: RunEvent;
    try { e = event(line, map.ids, attachment); }
    catch (error: any) {
      if (exporting && !map.strict) {
        const raw = parsed(line);
        if (!raw || !Object.hasOwn(fields, String(raw.k)) || !validTime(raw.t as number)) return "";
        e = { k: "notice", seq: seq + 1, t: raw.t as number, text: "这条记录已损坏，没有带过来。旧电脑上的原对话里还有它。" };
      } else if (error.message?.startsWith("附件")) throw error;
      else throw invalid();
    }
    if (e.seq <= seq) {
      if (!exporting) throw invalid();
      e.seq = seq + 1;
    }
    seq = e.seq;
    if (map.dest) digest.accept(e);
    return JSON.stringify(e) + "\n";
  }
  async function* records(input: AsyncIterable<Buffer>) {
    const decoder = new TextDecoder("utf-8", { fatal: !exporting || map.strict });
    function decode(chunk?: Buffer) {
      try { return decoder.decode(chunk, { stream: !!chunk }); }
      catch { throw invalid(); }
    }
    let partial = "";
    for await (const chunk of input) {
      const lines = (partial + decode(chunk)).split("\n");
      partial = lines.pop()!;
      if (partial.length > 16 * 1024 ** 2) throw invalid();
      yield lines.map(convert).join("");
    }
    partial += decode();
    if (partial) yield convert(partial);
    if (map.dest) yield JSON.stringify({ k: "transfer", seq: Math.max(0, seq) + 1, t: Date.now() }) + "\n";
  }
  await pipeline(createReadStream(source), records,
    createWriteStream(dst, { flags: "wx", mode: 0o600 }), { signal });
  return digest.finish();
}
