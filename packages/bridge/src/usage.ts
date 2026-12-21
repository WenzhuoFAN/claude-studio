/** Per-call counters. Input includes cache reads, output includes reasoning. */
export interface Usage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  missingCalls?: number;
}

const count = (...values: unknown[]) => values.find((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0);

/** Normalize one reading before aggregation. A partial breakdown never overrides a reported total. */
export function normalizeUsage(u: any): Usage | undefined {
  if (!u || typeof u !== "object") return;
  const inputTokens = count(u.input_tokens, u.inputTokens, u.prompt_tokens);
  const outputTokens = count(u.output_tokens, u.outputTokens, u.completion_tokens);
  const reported = count(u.total_tokens, u.totalTokens);
  const totalTokens = reported ?? (inputTokens !== undefined || outputTokens !== undefined ? (inputTokens ?? 0) + (outputTokens ?? 0) : undefined);
  if (totalTokens === undefined) return;
  const cached = count(
    u.prompt_tokens_details?.cached_tokens,
    u.input_tokens_details?.cached_tokens,
    u.cached_input_tokens,
    u.cachedInputTokens,
    u.cached_tokens,
    u.prompt_cache_hit_tokens,
    u.cached,
  );
  const reasoning = count(u.reasoningTokens, u.reasoning_output_tokens, u.completion_tokens_details?.reasoning_tokens);
  const partial = reported === undefined && (inputTokens === undefined || outputTokens === undefined);
  const missingCalls = count(u.missingCalls) || (partial ? 1 : 0);
  return {
    totalTokens,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cached !== undefined && cached <= Math.min(inputTokens ?? totalTokens, totalTokens) ? { cachedInputTokens: cached } : {}),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
    ...(missingCalls ? { missingCalls } : {}),
  };
}

export function claudeUsage(u: any): Usage | undefined {
  if (!u || [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens, u.output_tokens].every((n) => count(n) === undefined)) return;
  return normalizeUsage({
    inputTokens: [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens].every((n) => count(n) === undefined)
      ? undefined
      : (count(u.input_tokens) ?? 0) + (count(u.cache_creation_input_tokens) ?? 0) + (count(u.cache_read_input_tokens) ?? 0),
    cachedInputTokens: u.cache_read_input_tokens,
    outputTokens: u.output_tokens,
  });
}

export function addUsage(sum: Usage, reading?: Usage): void {
  const u = normalizeUsage(reading);
  if (!u) {
    sum.missingCalls = (sum.missingCalls ?? 0) + (count(reading?.missingCalls) || 1);
    return;
  }
  // Do not compare cache from a total-only call to another call's partial input
  // breakdown. Expose a breakdown only when it covers all measured calls.
  const prior = sum.totalTokens !== undefined;
  for (const key of ["inputTokens", "outputTokens"] as const) {
    if (u[key] === undefined || (prior && sum[key] === undefined)) delete sum[key];
    else sum[key] = (sum[key] ?? 0) + u[key]!;
  }
  for (const key of ["totalTokens", "cachedInputTokens", "reasoningTokens", "missingCalls"] as const)
    if (u[key] !== undefined) sum[key] = (sum[key] ?? 0) + u[key]!;
}

/** Omit unknown counts instead of reporting a measured zero to the UI or the scorer. */
export function usageFields(u?: Usage) {
  const known = normalizeUsage(u);
  const missingUsage = known?.missingCalls || count(u?.missingCalls) || (known ? 0 : 1);
  return {
    ...(known ? { tokens: known.totalTokens } : {}),
    ...(known?.cachedInputTokens === undefined ? {} : { cachedTokens: known.cachedInputTokens }),
    ...(missingUsage ? { missingUsage } : {}),
  };
}

export interface UsageCheckpoint {
  id: string;
  total: number;
  input?: number;
  output?: number;
  cached?: number;
}

/** Codex exec resume reports counters for the thread, including earlier turns.
 * Keep the raw reading separate from per-call totals, including cache reads. */
export class CodexUsage {
  private thread?: string;
  checkpoint?: UsageCheckpoint;

  constructor(resumed?: string, previous?: UsageCheckpoint) {
    this.thread = resumed;
    if (resumed && previous?.id === resumed && count(previous.total) !== undefined) this.checkpoint = previous;
  }

  finish(raw: unknown, id = this.thread): Usage | undefined {
    const prior = this.checkpoint;
    const resumed = !!id && id === this.thread;
    if (!resumed) this.checkpoint = undefined;
    this.thread = id;
    const cur = normalizeUsage(raw);
    const total = cur?.totalTokens;
    if (!cur || total === undefined) return;
    if (cur.missingCalls) return resumed ? undefined : cur;
    if (total === 0 && resumed) return cur; // a failed attempt may have no usage
    if (id) this.checkpoint = { id, total, input: cur.inputTokens, output: cur.outputTokens, cached: cur.cachedInputTokens };
    if (!resumed) return cur;
    // No trusted baseline for an old, imported thread. The new reading is a
    // checkpoint for the next request, not evidence for this request's cost.
    if (!prior) return;
    if (total < prior.total) return cur;
    const delta = (n?: number, before?: number) => n !== undefined && before !== undefined &&
      count(before) !== undefined && n >= before ? n - before : undefined;
    const input = delta(cur.inputTokens, prior.input);
    const output = delta(cur.outputTokens, prior.output);
    const tokens = total - prior.total;
    if (input === undefined || output === undefined || input + output !== tokens) return { totalTokens: tokens };
    return normalizeUsage({ totalTokens: tokens, inputTokens: input, outputTokens: output,
      cachedInputTokens: delta(cur.cachedInputTokens, prior.cached) });
  }
}

/** Antigravity returns cumulative session usage, with repeated per-step snapshots while streaming. */
export class AgyUsage {
  private steps = new Map<number, Usage>();
  private resumed?: string;
  private previous?: UsageCheckpoint;
  checkpoint?: UsageCheckpoint;

  constructor(resumed?: string, previous?: UsageCheckpoint) {
    this.resumed = resumed;
    this.previous = previous;
  }

  step(s: any): void {
    const usage = normalizeUsage(s?.usage);
    if (usage && Number.isSafeInteger(s.step_index)) this.steps.set(s.step_index, usage);
  }

  finish(raw: unknown, session?: string): Usage | undefined {
    const id = session || this.resumed;
    const all = normalizeUsage(raw);
    const total = all?.totalTokens;
    this.checkpoint = id && total !== undefined ? { id, total } : undefined;
    const stepSum: Usage = {};
    for (const u of this.steps.values()) addUsage(stepSum, u);
    const steps = stepSum.totalTokens;
    if (total === undefined) return steps === undefined ? undefined : stepSum;
    if (!this.resumed || id !== this.resumed) return all;
    const baseline = this.previous?.id === id ? count(this.previous?.total) : undefined;
    if (baseline === undefined) return steps === undefined ? undefined : stepSum;
    if (total < baseline) return all; // counter reset
    const delta = total - baseline;
    // Only attach a breakdown that reconciles to the current turn.
    return steps === delta ? stepSum : { totalTokens: delta };
  }
}
