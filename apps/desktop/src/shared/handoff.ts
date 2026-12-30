import type { AccountDevice } from "./account";
import type { TransferImport, TransferPreview, TransferProgress } from "./types";

export interface Machine {
  platform: "darwin" | "win32" | "linux";
  arch: "arm64" | "x64" | "arm" | "ia32";
  git: boolean;
}
export interface Peer extends AccountDevice { host?: string; online: boolean; git: boolean }
export interface SharedProject {
  id: string;
  name: string;
  owner: string;
  ownerName?: string;
  revision: number;
  updatedAt: number;
  modified: number;
}
export interface HandoffSummary {
  runs: number;
  attachments: number;
  withCode: boolean;
  git: boolean;
  localBytes: number;
  workBytes: number;
  longestPath: number;
  links: number;
  omitted: number;
  tools: string[];
}

export type HandoffStatus = "offered" | "sending" | "installing" | "done" | "failed" | "cancelled" | "expired";
export interface Handoff {
  id: string;
  projectId: string;
  name: string;
  revision: number;
  source: string;
  target: string;
  from: string;
  to: string;
  sourceName: string;
  targetName: string;
  platform: Machine["platform"];
  arch: Machine["arch"];
  bytes: number;
  summary: HandoffSummary;
  status: HandoffStatus;
  createdAt: number;
  updatedAt: number;
  cursor: number;
}
export interface HandoffState {
  account?: string;
  devices: Peer[];
  projects: SharedProject[];
  links: { localId: string; projectId: string; revision: number }[];
  jobs: Handoff[];
  progress?: TransferProgress;
  error?: string;
  offline?: boolean;
}
export interface DevicePreview extends TransferPreview {
  attachments: number;
  historyBytes: number;
  workBytes: number;
  localBytes: number;
  tools: string[];
}
export interface ReceivePlan {
  folder: string;
  groups: TransferImport["groups"];
  conflicts: { name: string; folder: string; revision?: number }[];
  warning?: string;
  error?: string;
  freeLocal?: number;
  freeWork?: number;
  sharedDisk?: boolean;
}
export const ongoing = (status: HandoffStatus) => ["offered", "sending", "installing"].includes(status);
export const emptyHandoffs = (): HandoffState => ({ devices: [], projects: [], links: [], jobs: [] });
