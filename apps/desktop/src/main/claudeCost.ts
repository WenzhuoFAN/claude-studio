import type { RunEventBody, RunMeta } from "../shared/types";
import { reverseLines } from "./history";

export type ClaudeResult = Extract<RunEventBody, { k: "result" }>;

/** When Claude asks for tools, both processes belong to one user turn. The
 * meta counters already receive each delta once. Merge only the UI receipt. */
export function combineClaudeResults(first: ClaudeResult, last: ClaudeResult): ClaudeResult {
  const result = { ...last };
  for (const key of ["tokens", "cachedTokens", "missingUsage", "costUsd", "durationSec", "turns"] as const) {
    if (first[key] !== undefined) result[key] = first[key] + (last[key] ?? 0);
  }
  // Don't attribute an unknown part of the breakdown to uncached input.
  for (const key of ["cacheCreationTokens", "outputTokens"] as const) {
    result[key] = first[key] !== undefined && last[key] !== undefined ? first[key] + last[key] : undefined;
  }
  if (first.cachedTokens === undefined || last.cachedTokens === undefined) result.cacheCreationTokens = undefined;
  return result;
}

const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const fields = [
  ["input_tokens", "inputTokens"],
  ["cache_creation_input_tokens", "cacheCreationInputTokens"],
  ["cache_read_input_tokens", "cacheReadInputTokens"],
  ["output_tokens", "outputTokens"],
];
const hasUsage = (ev: any) => fields.some(([key]) => valid(ev.usage?.[key]) && ev.usage[key] > 0);
// Empty success and error frames can report zero without resetting the session.
const emptyReading = (ev: any) => ev.total_cost_usd === 0 && !hasUsage(ev);

// A positive, exact four-counter match across all models identifies a fresh
// counter or a CLI returning per-result data, even if the new cost is larger.
function onlyThisResult(ev: any) {
  const models = Object.values<any>(ev.modelUsage ?? {});
  if (!models.length || !hasUsage(ev)) return false;
  return fields.every(([key, modelKey]) => {
    const value = ev.usage[key];
    return Number.isSafeInteger(value) && value >= 0 &&
      models.every(m => Number.isSafeInteger(m?.[modelKey]) && m[modelKey] >= 0) &&
      models.reduce((sum, m) => sum + m[modelKey], 0) === value;
  });
}

// Pre-checkpoint runs may have added several session totals to meta.costUsd.
// Recover just the last raw reading for this session, never that sum.
function legacyBaseline(file: string, id: string) {
  try {
    let remaining = 2 * 1024 * 1024;
    let pending: number | undefined;
    for (const line of reverseLines(file)) {
      if ((remaining -= line.length) < 0) break;
      const ev = JSON.parse(line);
      if (ev?.type === "system" && ev.subtype === "init") {
        if (ev.session_id !== id) return;
        if (pending !== undefined) return pending;
      }
      if (ev?.type !== "result" || pending !== undefined || emptyReading(ev)) continue;
      const total = ev.total_cost_usd;
      if (!valid(total)) continue;
      if (ev.session_id) return ev.session_id === id ? total : undefined;
      pending = total;
    }
  } catch {
    // A torn line may hide a more recent result. Never scan past it for an older total.
  }
}

/** Claude reports per-result usage but total_cost_usd can span CLI restarts.
 * Account only for the increase since the last reading in the same session. */
export function claudeCostMeter(file: string, resumed?: string, saved?: RunMeta["claudeCost"]) {
  let sessionId = resumed;
  let previous: number | undefined = 0;
  if (resumed) previous = saved?.sessionId === resumed && valid(saved.totalUsd) ? saved.totalUsd : legacyBaseline(file, resumed);
  return (ev: any, current?: string) => {
    const id = ev.session_id || current || sessionId;
    if (id !== sessionId) {
      sessionId = id;
      previous = 0;
    }
    const total = ev.total_cost_usd;
    let costUsd: number | undefined;
    if (valid(total)) {
      if (total === 0 || onlyThisResult(ev) || (previous !== undefined && total < previous)) costUsd = total;
      else if (previous !== undefined) costUsd = total - previous;
      if (!emptyReading(ev)) previous = total;
    }
    return { costUsd, claudeCost: sessionId ? { sessionId, totalUsd: previous } : undefined };
  };
}
