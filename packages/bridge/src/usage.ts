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

/** Terminal receipts may also report the measured output. Partial totals
 * and older clients do not establish an output breakdown. */
export function resultFields(u?: Usage) {
  const fields = usageFields(u);
  const output = count(u?.outputTokens);
  return !fields.missingUsage && output !== undefined && fields.tokens !== undefined && output <= fields.tokens
    ? { ...fields, outputTokens: output } : fields;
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

/** AGY 1.6 stream-json reports uncached input + output as total_tokens
 * and lists cache_read_tokens separately. Keep the provider counter for
 * deltas against previous Studio versions. Only add a reconciled breakdown. */
function agyReading(raw: any) {
  const usage = normalizeUsage(raw);
  const total = usage?.totalTokens;
  if (!usage || total === undefined) return;
  const input = usage.inputTokens,
    output = usage.outputTokens;
  const cached = count(raw?.cache_read_tokens);
  const thinking = count(raw?.thinking_tokens);
  if (thinking !== undefined && output !== undefined && thinking <= output) usage.reasoningTokens = thinking;
  if (
    input !== undefined &&
    output !== undefined &&
    cached !== undefined &&
    usage.cachedInputTokens === undefined &&
    (total === input + output || total === input + output + cached) &&
    Number.isSafeInteger(input + output + cached)
  ) {
    usage.inputTokens = input + cached;
    usage.cachedInputTokens = cached;
    usage.totalTokens = input + output + cached;
    if (total === input + output) return { total, cached, usage };
  }
  return { total, usage };
}

/** Antigravity returns cumulative session usage, with repeated per-step snapshots while streaming. */
export class AgyUsage {
  private steps = new Map<number, NonNullable<ReturnType<typeof agyReading>>>();
  private resumed?: string;
  private previous?: UsageCheckpoint;
  checkpoint?: UsageCheckpoint;

  constructor(resumed?: string, previous?: UsageCheckpoint) {
    this.resumed = resumed;
    this.previous = previous;
  }

  step(s: any): void {
    const reading = agyReading(s?.usage);
    if (reading && Number.isSafeInteger(s.step_index)) this.steps.set(s.step_index, reading);
  }

  finish(raw: unknown, session?: string): Usage | undefined {
    const id = session || this.resumed;
    const all = agyReading(raw);
    this.checkpoint = id && all ? { id, total: all.total, ...(all.cached === undefined ? {} : { cached: all.cached }) } : undefined;
    const stepSum: Usage = {};
    let steps = 0;
    for (const reading of this.steps.values()) {
      steps += reading.total;
      addUsage(stepSum, reading.usage);
    }
    if (!all) return this.steps.size ? stepSum : undefined;
    if (!this.resumed || id !== this.resumed) return all.usage;
    const prior = this.previous?.id === id ? this.previous : undefined;
    const baseline = count(prior?.total);
    if (baseline === undefined) return this.steps.size ? stepSum : undefined;
    if (all.total < baseline) return all.usage; // counter reset
    const delta = all.total - baseline;
    if (this.steps.size && steps === delta) return stepSum;
    // Without complete steps only subtract matching session counters. A
    // missing cache baseline must never attach the entire session's cache.
    const previousCache = count(prior?.cached);
    if (previousCache !== undefined && all.cached !== undefined && all.cached >= previousCache) {
      const cached = all.cached - previousCache;
      return { totalTokens: delta + cached, cachedInputTokens: cached };
    }
    return { totalTokens: delta };
  }
}
