import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { RunEvent } from "../shared/types";

type Corrections = Record<string, [number, number]>;
interface Reading {
  session: string;
  total: number;
  steps: number;
  ok: boolean;
  baseline?: number;
}
const valid = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;

/** Old versions stored AGY's session counter on each turn. Reconcile only
 * verifiable deltas on first access. Original logs and byte cursors never change. */
export async function legacyGeminiCorrections(dir: string, recorded: number): Promise<Corrections> {
  const corrections: Corrections = {};
  let budget = 48 * 1024 * 1024;
  const scan = async (file: string, each: (e: any) => void) => {
    const source = path.join(dir, file);
    const st = await lstat(source);
    if (!st.isFile() || st.size > 16 * 1024 * 1024 || (budget -= st.size) < 0) throw new Error("Outside migration budget");
    for (const line of (await readFile(source, "utf8")).split("\n")) if (line.trim()) each(JSON.parse(line));
  };
  const readings = async (file: string) => {
    const rows: Reading[] = [];
    const seen = new Map<number, number>();
    const previous = new Map<string, number>();
    let session = "";
    await scan(file, (raw) => {
      const e = raw.kind === "event" ? raw.ev : raw;
      if (e?.event === "init") {
        seen.clear();
        session = e.conversation_id;
      }
      const s = e?.step_update;
      if (valid(s?.step_index) && valid(s.usage?.total_tokens)) seen.set(s.step_index, s.usage.total_tokens);
      if (e?.event === "result") {
        const r = e.result;
        rows.push({
          session: r?.conversation_id,
          total: r?.usage?.total_tokens,
          baseline: previous.get(session),
          steps: [...seen.values()].reduce((a, b) => a + b, 0),
          ok: r?.status === "SUCCESS" && !!session && r?.conversation_id === session,
        });
        if (session && r?.conversation_id === session && valid(r?.usage?.total_tokens)) previous.set(session, r.usage.total_tokens);
        seen.clear();
        session = "";
      }
    });
    return rows;
  };
  try {
    const files = await readdir(dir);
    const events: { id?: string; seq: number; tokens: number; ok: boolean }[] = [];
    await scan("events.jsonl", (e) => {
      if (e?.who === "gemini" && (e.k === "result" || e.k === "delegate_result") && valid(e.seq) && valid(e.tokens))
        events.push({ seq: e.seq, tokens: e.tokens, ok: e.ok !== false, id: e.k === "result" ? undefined : e.id });
    });
    if (events.reduce((n, e) => n + e.tokens, 0) !== recorded) return {};
    const lead = events.filter((e) => !e.id && e.ok);
    const turns = lead.length && files.includes("lead-gemini.jsonl") ? (await readings("lead-gemini.jsonl")).filter((r) => r.ok) : [];
    const aligned = turns.length === lead.length && turns.every((r, i) => r.total === lead[i].tokens);
    const sources = new Map<string, Set<string>>();
    if (events.some((e) => e.id))
      for (const file of files.filter((f) => /^tasks-[\w-]+\.jsonl$/.test(f))) {
        await scan(file, (e) => {
          if (e.k === "log" && e.who === "gemini" && typeof e.file === "string" && /^[\w.-]+_gemini\.jsonl$/.test(e.file)) {
            const set = sources.get(e.id) ?? new Set();
            set.add(e.file);
            sources.set(e.id, set);
          }
        });
      }
    const previous = new Map<string, number>();
    let next = 0;
    for (const e of events) {
      let row: Reading | undefined;
      if (!e.id) {
        if (aligned && e.ok) row = turns[next++];
      } else {
        const sourcesForTask = sources.get(e.id);
        if (sourcesForTask?.size !== 1) continue;
        const file = [...sourcesForTask][0];
        if (!files.includes(file)) continue;
        const rows = await readings(file);
        if (rows.length === 1) row = rows[0];
      }
      if (!row?.ok || !valid(row.total) || row.total !== e.tokens) continue;
      const key = (e.id ? "worker/" : "lead/") + row.session;
      const baseline = e.id ? previous.get(key) : row.baseline;
      if (baseline && row.steps > 0 && row.total - baseline === row.steps) corrections[e.seq] = [row.total, row.steps];
      previous.set(key, row.total);
    }
    return corrections;
  } catch {
    return {};
  }
}

export function correctEvents(events: RunEvent[], corrections?: Corrections): RunEvent[] {
  if (!corrections) return events;
  return events.map((e) => {
    const pair = corrections[e.seq];
    if (pair && (e.k === "result" || e.k === "delegate_result") && e.who === "gemini" && e.tokens === pair[0]) return { ...e, tokens: pair[1] };
    return e;
  });
}
