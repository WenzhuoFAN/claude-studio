import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

type PermissionRules = { allow: string[]; ask: string[]; deny: string[] };

function userPermissions(): PermissionRules | undefined {
  const empty = { allow: [], ask: [], deny: [] };
  try {
    const saved = JSON.parse(readFileSync(path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json"), "utf8").replace(/^\uFEFF/, ""));
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
    const rules = saved.permissions;
    if (rules == null) return empty;
    if (typeof rules !== "object" || Array.isArray(rules)) return;
    for (const key of ["allow", "ask", "deny"] as const) {
      if (rules[key] != null && (!Array.isArray(rules[key]) || !rules[key].every((rule: unknown) => typeof rule === "string"))) return;
    }
    return { allow: rules.allow ?? [], ask: rules.ask ?? [], deny: rules.deny ?? [] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
    // Leave unreadable or invalid user settings to the CLI; do not replace
    // them with a fresh permission list that might erase an explicit denial.
  }
}

function readRules(paths: string[]): string[] {
  const result = new Set<string>();
  for (const p of paths) {
    const normalized = (s: string) => process.platform === "win32" || /^[a-z]:[\\/]|^\\\\/i.test(s) ? s.replaceAll("\\", "/") : s;
    result.add(`read_file(${normalized(p)})`);
    try { result.add(`read_file(${normalized(realpathSync(p))})`); }
    catch { /* the CLI can report a missing file itself */ }
  }
  return [...result];
}

/** The selected directory is already authorized by the desktop. Register it
 * as an Antigravity workspace and grant its file reads for this session only. */
export function agyWorkspaceArgs(cwd: string, paths: string[], readOnly: boolean, bridgeServer?: string): string[] {
  const args = ["--add-dir", cwd];
  const existing = userPermissions();
  if (!existing) return args;
  const rules = {
    allow: [...new Set([...existing.allow, ...readRules([cwd, ...paths]), ...(bridgeServer ? [`mcp(${bridgeServer}/*)`] : [])])],
    ask: existing.ask,
    deny: [...new Set([...existing.deny, ...(readOnly ? ["write_file(*)", "command(*)"] : [])])],
  };
  args.push("--settings", JSON.stringify({ permissions: rules }));
  return args;
}
