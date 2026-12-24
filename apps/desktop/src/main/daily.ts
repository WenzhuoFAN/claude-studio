import { statSync, writeFileSync } from "node:fs";

/** True at most once a day, also across restarts. `stamp` is a file whose modification time is the last attempt. */
export function onceADay(stamp: string): boolean {
  try {
    if (Date.now() - statSync(stamp).mtimeMs < 24 * 60 * 60_000) return false;
  } catch {
    /* never tried */
  }
  try {
    writeFileSync(stamp, new Date().toISOString());
    return true;
  } catch {
    return false; // without the stamp it would run again and again
  }
}
