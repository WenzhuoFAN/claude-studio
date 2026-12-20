// App settings: <userData>/data/settings.json
import { constants, copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { profileFile } from "./profileStorage";
import type { Settings } from "../shared/types";
import { validateModelOptions } from "../shared/models";
import { normalizeClaudeProfile } from "../shared/claudeProfile";


export const settingsEvents = new EventEmitter();
const file = () => profileFile("settings.json");

export const DEFAULT_SETTINGS: Settings = {
  claudeModel: "",
  claudeEffort: "",
  codexModel: "",
  codexEffort: "",
  smartSplit: true,
  dshCommands: true,
  delegateTimeoutSec: 900,
  loginWaitSec: 600,
  minimizeToTray: true,
};

function readSettings(preserveDamaged: boolean): Settings {
  try {
    if (existsSync(file())) {
      // The old switch forced sequential Codex jobs. Its saved value does not express a preference for adaptive splitting.
      const raw = JSON.parse(readFileSync(file(), "utf8").replace(/^\uFEFF/, ""));
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("设置文件格式无效");
      const { splitSmall: _obsolete, ...saved } = raw;
      return { ...DEFAULT_SETTINGS, ...saved };
    }
  } catch {
    // Keep the original bytes even when a later, unrelated option is saved.
    // If we cannot back them up, propagate the error instead of overwriting.
    if (preserveDamaged) copyFileSync(file(), file() + ".unreadable-" + randomUUID(), constants.COPYFILE_EXCL);
  }
  return { ...DEFAULT_SETTINGS };
}

export function loadSettings(): Settings {
  return readSettings(false);
}

/** Background agy runs allowed? (see Settings.geminiBackground) */
export const geminiBackground = () => loadSettings().geminiBackground ?? process.platform !== "win32";

export function saveSettings(s: Partial<Settings>): Settings {
  validateModelOptions(s);
  const cur = readSettings(true);
  const next: Settings = { ...cur, ...s };
  if (Object.hasOwn(s, "claudeProfile")) next.claudeProfile = normalizeClaudeProfile(s.claudeProfile);
  next.parallelTasks = Math.max(1, Math.min(8, Math.round(Number(next.parallelTasks) || 3)));
  next.maxAutoRework = Number.isSafeInteger(next.maxAutoRework) ? Math.max(0, Math.min(5, next.maxAutoRework!)) : 2;
  next.delegateTimeoutSec = Math.min(3600, Math.max(60, Math.round(Number(next.delegateTimeoutSec) || 900)));
  next.loginWaitSec = Math.min(3600, Math.max(30, Math.round(Number(next.loginWaitSec) || 600)));
  if (next.hardRules)
    next.hardRules = {
      noCoAuthor: next.hardRules.noCoAuthor !== false,
      custom: (Array.isArray(next.hardRules.custom) ? next.hardRules.custom : []).map((r) => String(r).trim().slice(0, 2000)).filter(Boolean).slice(0, 30),
    };
  const tmp = file() + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2), { flag: "wx", mode: 0o600 });
    renameSync(tmp, file());
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  settingsEvents.emit("changed");
  return next;
}
