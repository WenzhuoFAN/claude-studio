import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DATA } from "./paths";

/** Settings, agent registry and its keys/avatars are selected together. */
let directory = DATA;
let guest = false;
export function selectProfile(dir: string, signedOut = false) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  directory = dir;
  guest = signedOut;
}
export const profileDirectory = () => directory;
export const profileIsGuest = () => guest;
export const profileFile = (name: string) => path.join(directory, name);

export function writePrivateJson(file: string, value: unknown) {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
