import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MacAccess, MacPermissions, MacPrivacyPane } from "../shared/types";

// Electron exposes screen recording and AX trust, but not event posting. Ask
// CoreGraphics from a child (like a script launched by the studio). No events
// are synthesized, no Apple Events are sent and no permission is requested.
async function preflightPostEvent() {
  const script = 'ObjC.import("CoreGraphics"); ObjC.bindFunction("CGPreflightPostEventAccess", ["bool", []]); $.CGPreflightPostEventAccess()';
  const { stdout } = await promisify(execFile)("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], {
    timeout: 2500, maxBuffer: 4096, encoding: "utf8",
  });
  return stdout;
}

export async function readMacPermissions(
  prefs: Pick<Electron.SystemPreferences, "getMediaAccessStatus" | "isTrustedAccessibilityClient">,
  postEvent = preflightPostEvent,
): Promise<MacPermissions> {
  const result: MacPermissions = { screen: "unknown", accessibility: "unknown", postEvent: "unknown" };
  // Failure of one probe must neither grant access nor hide the other results.
  try {
    const screen = prefs.getMediaAccessStatus("screen");
    if (["granted", "denied", "not-determined", "restricted"].includes(screen)) result.screen = screen;
  } catch { /* unknown */ }
  const access = (value: boolean): MacAccess => value === true ? "granted" : value === false ? "denied" : "unknown";
  try {
    result.accessibility = access(prefs.isTrustedAccessibilityClient(false));
  } catch { /* unknown */ }
  try {
    const output = (await postEvent()).trim();
    if (output === "true" || output === "false") result.postEvent = access(output === "true");
  } catch { /* unknown */ }
  return result;
}

export function macPrivacyUrl(pane: MacPrivacyPane): string {
  const base = "x-apple.systempreferences:com.apple.preference.security?Privacy_";
  if (pane === "screen") return base + "ScreenCapture";
  if (pane === "accessibility") return base + "Accessibility";
  throw new Error("不支持的系统权限");
}
