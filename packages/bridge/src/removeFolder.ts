import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Delete a folder. Tries again for a moment, because Windows keeps the file of a program that still runs and a virus
 * scanner may hold one. Not with rm's own `maxRetries`: Node.js applies that again in every parent folder, so one busy
 * file ten levels down is tried millions of times and the call never comes back.
 */
export async function removeFolder(dir: string, tries = 5): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await rm(dir, { recursive: true, force: true });
    } catch (e) {
      if (i === tries) throw e;
      await sleep(i * 100);
    }
  }
}
