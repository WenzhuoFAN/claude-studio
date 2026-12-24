// npm packages in the app's tools folder: is a newer one published, and putting it in place.
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import path from "node:path";
import { managedModules } from "../../../../packages/bridge/src/locate.ts";

const published = new Map<string, { version: string; at: number }>();
async function publishedVersion(pkg: string): Promise<string> {
  const known = published.get(pkg);
  if (known && Date.now() - known.at < 60 * 60_000) return known.version;
  const tags = await fetch(`https://registry.npmjs.org/-/package/${pkg}/dist-tags`, { signal: AbortSignal.timeout(4000) });
  const version = String((await tags.json()).latest);
  published.set(pkg, { version, at: Date.now() });
  return version;
}

/** The published version of a package when the installed one is older. */
export async function newerVersion(pkg: string, installed?: string, latest = publishedVersion): Promise<string | undefined> {
  const known = /^\d+(\.\d+)+$/;
  if (!installed || !known.test(installed)) return;
  const version = await latest(pkg).catch(() => "");
  return known.test(version) && version.localeCompare(installed, "en", { numeric: true }) > 0 ? version : undefined;
}

/** Files and links below a folder, relative to it. */
const filesIn = (dir: string): string[] =>
  !existsSync(dir) ? [] : readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => !f.isDirectory())
    .map((f) => path.relative(dir, path.join(f.parentPath, f.name)));

/**
 * Put package `name`, just installed into the npm prefix `next`, in place of the one in `live`. What it replaces goes
 * to `old`. File by file, because Windows can rename a running program but not the folder it is in. If one file cannot
 * be moved, all go back to where they were.
 */
export function replacePackage(name: string, next: string, live: string, old: string): void {
  const done: [from: string, to: string][] = [];
  const move = (from: string, to: string) => {
    mkdirSync(path.dirname(to), { recursive: true });
    renameSync(from, to);
    done.push([from, to]);
  };
  const pkg = path.join(path.relative(live, managedModules(live)), name);
  try {
    for (const f of filesIn(path.join(live, pkg))) move(path.join(live, pkg, f), path.join(old, pkg, f));
    for (const f of filesIn(next)) {
      // Its launchers (claude.cmd, bin/codex …) are outside the package folder.
      if (lstatSync(path.join(live, f), { throwIfNoEntry: false })) move(path.join(live, f), path.join(old, f));
      move(path.join(next, f), path.join(live, f));
    }
  } catch (e) {
    for (const [from, to] of done.reverse()) {
      try {
        renameSync(to, from);
      } catch {
        /* still put the others back */
      }
    }
    throw e;
  }
}
