import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { CLAUDE_MODELS } from "../shared/models.ts";

function versionedName(text: unknown, families: string[]): string | undefined {
  if (typeof text !== "string") return;
  // Claude Code may provide a dated ID, a display name or a short description.
  const match = new RegExp(`\\b(${families.join("|")})[ -](\\d{1,2})(?:[.-](\\d{1,2}))?\\b`, "i").exec(text);
  if (!match) return;
  const [, family, major, minor] = match;
  return family[0].toUpperCase() + family.slice(1).toLowerCase() + " " + major + (minor ? "." + minor : "");
}

/** Names by alias, new model families included. Only normalized names may leave the main process. */
export function claudeModelLabels(stdout: string): Record<string, string> {
  const labels: Record<string, string> = {};
  let families = CLAUDE_MODELS;
  let configured: string | undefined;
  for (const line of stdout.split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const reply = event?.response;
    if (event?.type !== "control_response" || reply?.subtype !== "success") continue;
    const data = reply.response;
    if (reply.request_id === "get_settings" && typeof data?.applied?.model === "string") configured = data.applied.model;
    if (reply.request_id !== "initialize" || !Array.isArray(data?.models)) continue;
    const aliases = data.models.filter((m: any) => typeof m?.value === "string" && /^[a-z]+$/.test(m.value));
    families = [...new Set<string>([...CLAUDE_MODELS, ...aliases.map((m: any) => m.value)])].filter((m) => m !== "default");
    for (const { value, resolvedModel, displayName, description } of aliases) {
      const own = value === "default" ? families : [value];
      // A known alias can be configured to run another family. Anything else must be a family itself ("opusplan" is not).
      const label = versionedName(resolvedModel, CLAUDE_MODELS.includes(value) ? families : own) ?? versionedName(displayName, own) ?? versionedName(description, own);
      if (label) labels[value] = label;
    }
  }
  // A user-configured CLI default can differ from the catalog's recommended model.
  if (configured && configured !== "default") {
    const label = versionedName(configured, families) ?? labels[configured];
    if (label) labels.default = label;
    else delete labels.default;
  }
  return labels;
}

/** Ask Claude Code about itself, outside the workspace. No user message, tools or saved session. Resolves with what it prints. */
export function askClaude(exe: string, ...requests: { subtype: string; [option: string]: unknown }[]): Promise<string> {
  const args = [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--setting-sources", "user",
    "--settings", '{"disableAllHooks":true}',
  ];
  return new Promise((resolve) => {
    const child = execFile(exe, args, {
      cwd: tmpdir(), timeout: 15_000, maxBuffer: 4 << 20, windowsHide: true,
      // Keep the same model configuration as a real run. Block updates during a lookup.
      env: { ...process.env, DISABLE_AUTOUPDATER: "1" },
    }, (_err, stdout) => resolve(stdout));
    // An older CLI may exit before reading stdin.
    child.stdin?.on("error", () => {});
    child.stdin?.end(requests.map(request =>
      JSON.stringify({ type: "control_request", request_id: request.subtype, request }) + "\n"
    ).join(""));
  });
}

export const readClaudeModelLabels = async (exe: string) =>
  claudeModelLabels(await askClaude(exe, { subtype: "initialize" }, { subtype: "get_settings" }));
