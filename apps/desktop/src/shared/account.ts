export interface AccountUser {
  id: string;
  email: string;
  name: string;
}

export interface AccountStatus {
  mode: "guest" | "legacy" | "account";
  user?: AccountUser;
  sync: "idle" | "syncing" | "synced" | "offline" | "conflict" | "expired" | "waiting";
  legacyAvailable: boolean;
  profileEpoch: number;
  lastSynced?: number;
  error?: string;
}
export type SyncChoice = "local" | "cloud";
