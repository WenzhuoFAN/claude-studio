import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { AgentDef, AgentModelList } from "../shared/types";
import { fetchApiModels } from "./modelCatalog.ts";

type Attempt = { at: number; ok: boolean; lastSuccessAt?: number };
const DAY = 86_400_000;

// The fingerprint stays inside the main process. Do not cache keys, URLs or model replies.
function fingerprint(a: AgentDef, key: string | null) {
  return createHash("sha256").update(JSON.stringify([
    a.id, a.openai?.baseUrl.trim().replace(/\/+$/, ""), a.openai?.model.trim(), a.defaultEffort || "", key,
  ])).digest("hex");
}

/** One per local profile. Catalogs live in memory, explicit connection tests survive a restart. */
export class ApiChecks {
  readonly file: string;
  private tests = new Map<string, Attempt>();
  private pending = new Map<string, Promise<AgentModelList>>();
  private catalogs = new Map<string, { at: number; result: AgentModelList }>();
  private draft?: { id: string; at: number; ok: boolean };

  constructor(file: string) {
    this.file = file;
    try {
      const entries: [string, Attempt][] = JSON.parse(readFileSync(file, "utf8"));
      for (const [id, test] of entries) {
        if (/^[a-f0-9]{64}$/.test(id) && typeof test?.ok === "boolean" && Number.isFinite(test.at)) this.tests.set(id, test);
      }
    } catch { /* First use or an unreadable cache. */ }
  }

  /** A newly added agent gets its permanent ID only on save. */
  saved(agent: AgentDef, key: string | null) {
    if (!this.draft || fingerprint({ ...agent, id: "" }, key) !== this.draft.id) return;
    const { at, ok } = this.draft;
    this.draft = undefined;
    if (Date.now() - at < 10 * 60_000) this.record(agent, key, ok, at);
  }

  record(agent: AgentDef, key: string | null, ok: boolean, at = Date.now()) {
    const id = fingerprint(agent, key);
    if (!agent.id) {
      this.draft = { id, at, ok };
      return;
    }
    this.catalogs.delete(id);
    const lastSuccessAt = ok ? at : this.tests.get(id)?.lastSuccessAt;
    this.tests.delete(id);
    this.tests.set(id, { at, ok, lastSuccessAt });
    if (this.tests.size > 160) this.tests.delete(this.tests.keys().next().value!);
    try {
      writeFileSync(this.file, JSON.stringify([...this.tests]), { mode: 0o600 });
    } catch { /* A cache write must never turn a successful test into a failure. */ }
  }

  async check(agent: AgentDef, key: string | null, fresh = false): Promise<AgentModelList> {
    const id = fingerprint(agent, key);
    const model = agent.openai!.model;
    const cached = this.catalogs.get(id);
    let list: AgentModelList;
    if (!fresh && cached && Date.now() - cached.at < 60_000) {
      list = cached.result;
    } else {
      let request = this.pending.get(id);
      if (!request) {
        request = fetchApiModels(agent.openai!.baseUrl, key).then(result => {
          this.catalogs.set(id, { at: Date.now(), result });
          if (this.catalogs.size > 100) this.catalogs.delete(this.catalogs.keys().next().value!);
          return result;
        }).finally(() => this.pending.delete(id));
        this.pending.set(id, request);
      }
      list = await request;
    }
    const attempt = this.tests.get(id);
    const recent = attempt && Date.now() - attempt.at < DAY ? attempt : undefined;
    const listed = list.models.some(name => name.toLowerCase() === model.toLowerCase());
    const state = list.issue === "auth" || list.issue === "offline" ? list.issue
      : recent ? recent.ok ? "tested" : "failed"
      : listed ? "listed" : "unknown";
    return { ...list, check: { state, lastSuccessAt: attempt?.lastSuccessAt } };
  }
}
