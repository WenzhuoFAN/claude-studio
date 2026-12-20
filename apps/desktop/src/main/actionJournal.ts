import { ActionIndex } from "../shared/actions";
import type { RunEvent, RunMeta } from "../shared/types";
import { scanHistory } from "./history";

type Page = { index: ActionIndex; ready?: Promise<void>; pending?: RunEvent[] };

/** Scan the event stream once per conversation. During the initial scan, an
 * incoming event may be both in the file and in pending. ActionIndex de-dupes
 * by seq after replay, so neither the live tail nor older entries get lost. */
export class ActionJournal {
  private pages = new Map<string, Page>();

  accept(id: string, event: RunEvent) {
    const page = this.pages.get(id);
    if (page?.pending) page.pending.push(event);
    else page?.index.accept(event);
  }

  async loadAll(runs: RunMeta[], file: (id: string) => string) {
    // Cap simultaneously open files even with thousands of archived threads.
    const cold = runs.filter(m => !this.pages.has(m.id) || this.pages.get(m.id)?.pending);
    for (let i = 0; i < cold.length; i += 6)
      await Promise.all(cold.slice(i, i + 6).map(m => this.load(m, file(m.id))));
  }

  get(id: string) {
    return this.pages.get(id)!.index;
  }

  private async load(meta: RunMeta, file: string) {
    let page = this.pages.get(meta.id);
    if (!page) {
      const fresh: Page = { index: new ActionIndex(), pending: [] };
      this.pages.set(meta.id, fresh);
      fresh.ready = scanHistory(file, (event) => fresh.index.accept(event)).then(() => {
        for (const event of fresh.pending!) fresh.index.accept(event);
        fresh.pending = undefined;
        fresh.ready = undefined;
      }).catch((err) => {
        this.pages.delete(meta.id);
        throw err;
      });
      page = fresh;
    }
    await page.ready;
  }
}
