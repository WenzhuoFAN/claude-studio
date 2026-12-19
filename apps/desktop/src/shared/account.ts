export interface AccountUser {
  id: string;
  email: string;
  name: string;
  avatar?: string;
}

/** Editable display information. Omitting a field leaves its current value intact. */
export interface AccountIdentityPatch {
  name?: string;
  avatar?: string | null;
}

export const ACCOUNT_NAME_MAX = 80;
export const validAccountAvatar = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 900_000 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]+$/.test(value);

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
