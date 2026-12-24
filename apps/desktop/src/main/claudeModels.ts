import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { CLAUDE_MODELS } from "../shared/models.ts";

function versionedName(text: unknown, alias = "default"): string | undefined {
  if (typeof text !== "string") return;
  // Claude Code may provide a dated ID, a display name or a short description.
  const match = /\b(opus|sonnet|fable|haiku)[ -](\d{1,2})(?:[.-](\d{1,2}))?\b/i.exec(text);
  if (!match) return;
  const [, family, major, minor] = match;
  if (alias !== "default" && family.toLowerCase() !== alias) return;
  return family[0].toUpperCase() + family.slice(1).toLowerCase() + " " + major + (minor ? "." + minor : "");
}

/** Only normalized model names may leave the main process. */
export function claudeModelLabels(stdout: string): Record<string, string> {
  const labels: Record<string, string> = {};
  let configured: string | undefined;
  for (const line of stdout.split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const reply = event?.response;
    if (event?.type !== "control_response" || reply?.subtype !== "success") continue;
    const data = reply.response;
    if (reply.request_id === "get_settings" && typeof data?.applied?.model === "string") configured = data.applied.model;
    if (reply.request_id !== "initialize" || !Array.isArray(data?.models)) continue;
    for (const entry of data.models) {
      const key = entry?.value;
      if (key !== "default" && !CLAUDE_MODELS.includes(key)) continue;
      const label = versionedName(entry.resolvedModel) ?? versionedName(entry.displayName, key) ?? versionedName(entry.description, key);
      if (label) labels[key] = label;
    }
  }
  // A user-configured CLI default can differ from the catalog's recommended model.
  if (configured && configured !== "default") {
    const label = versionedName(configured) ?? (CLAUDE_MODELS.includes(configured) ? labels[configured] : undefined);
    if (label) labels.default = label;
    else delete labels.default;
  }
  return labels;
}

/** Query metadata only, outside the workspace. No user message, tools or saved session. */
export function readClaudeModelLabels(exe: string): Promise<Record<string, string>> {
  const args = [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--setting-sources", "user",
    "--settings", '{"disableAllHooks":true}',
  ];
  return new Promise((resolve) => {
    const child = execFile(exe, args, {
      cwd: tmpdir(), timeout: 10_000, maxBuffer: 4 << 20, windowsHide: true,
      // Keep the same model configuration as a real run. Block updates during a lookup.
      env: { ...process.env, DISABLE_AUTOUPDATER: "1" },
    }, (_err, stdout) => resolve(claudeModelLabels(stdout)));
    // An older CLI may exit before reading stdin.
    child.stdin?.on("error", () => {});
    child.stdin?.end(["initialize", "get_settings"].map(subtype =>
      JSON.stringify({ type: "control_request", request_id: subtype, request: { subtype } }) + "\n"
    ).join(""));
  });
}

let published: { version: string; at: number } | undefined;
async function publishedClaude(): Promise<string> {
  if (!published || Date.now() - published.at > 60 * 60_000) {
    const tags = await fetch("https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags", { signal: AbortSignal.timeout(4000) });
    published = { version: String((await tags.json()).latest), at: Date.now() };
  }
  return published.version;
}

/**
 * The published Claude Code when the installed one is older. Each version only offers the models it knows
 * (Opus 5.6 needs 2.1.354), and it updates itself in a terminal but never when run with -p, as the studio does.
 */
export async function newerClaude(installed?: string, latest = publishedClaude): Promise<string | undefined> {
  const known = /^\d+(\.\d+)+$/;
  if (!installed || !known.test(installed)) return;
  const version = await latest().catch(() => "");
  return known.test(version) && version.localeCompare(installed, "en", { numeric: true }) > 0 ? version : undefined;
}
