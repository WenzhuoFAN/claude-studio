import type { RunOptions } from "./types";

export type CoordinationMode = "assist" | "managed" | "auto";
export type ModuleScope = "managed" | "manual" | "excluded";
export type ReleaseChoice = "include" | "defer";
export interface ModulePlan {
  scope: ModuleScope;
  lock?: ReleaseChoice;
  choice?: ReleaseChoice;
  reason?: string;
  verdict?: "passed" | "rework";
  evidence?: string;
  commit?: string;
  base?: string;
  ancestry?: string[];
  /** Earlier commits on a shared branch that the manager checked as part of this module. */
  owned?: string[];
  reviewedAt?: number;
  /** removed: cleaned up after archiving, made again when the conversation continues. */
  tree?: { dir: string; branch: string; start?: string; removed?: boolean };
}
export interface ReleaseProgress {
  stage: "building" | "ready" | "publishing" | "published" | "failed";
  detail: string;
  candidate?: string;
  base?: string;
  url?: string;
  runId?: number;
  digest?: string;
  fingerprint?: string;
  integrated?: boolean;
  dispatched?: boolean;
  assets?: Record<string, { sha256: string; size: number }>;
}
export interface ReleaseInput {
  root: string;
  remote: string;
  target: string;
  version: string;
  notes: string;
  commits: string[];
  excludedCommits?: string[];
  expectedBase?: string;
  key: string;
  publish: boolean;
  previous?: ReleaseProgress;
}
export interface Coordination {
  projectId: string;
  revision: number;
  mode: CoordinationMode;
  lead?: string;
  runId?: string;
  paused: boolean;
  releasePaused: boolean;
  modules: Record<string, ModulePlan>;
  goal: string;
  version: string;
  notes: string;
  remote: string;
  target: string;
  release?: ReleaseProgress;
  install?: { state: string; version: string; message: string; remainingSec?: number };
  attention?: string;
  history: { at: number; text: string; runId?: string }[];
}
export type CoordinationCommand =
  | { action: "setup"; lead: string; goal: string; mode: CoordinationMode; /** permission and models of a new conversation */ options?: RunOptions }
  | { action: "mode"; mode: CoordinationMode }
  | { action: "pause" | "pauseRelease"; on: boolean }
  | { action: "scope"; id: string; scope: ModuleScope }
  | { action: "lock"; id: string; lock: ReleaseChoice | "clear" }
  | { action: "plan"; version: string; notes: string; remote: string; target: string }
  | { action: "publish" | "install"; candidate: string; revision: number }
  | { action: "wake" | "cancelInstall" | "retry" | "next" };
