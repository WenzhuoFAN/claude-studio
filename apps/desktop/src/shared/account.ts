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

/** A saved configuration can outlive any particular signed-in session. */
export interface DeviceProfileInfo {
  id: string;
  name: string;
  revision: number;
  updatedAt: number;
}

/** Both snapshots must still be the ones shown in the confirmation. */
export interface DeviceCopy {
  sourceId: string;
  sourceRevision: number;
  targetId: string;
  targetRevision: number;
  /** Set only for a shortcut in the signed-in devices list. */
  peerSessionId?: string;
}

export const DEVICE_NAME_MAX = 48;
export const validDeviceName = (name: unknown): name is string =>
  typeof name === "string" && !!name.trim() && name.length <= DEVICE_NAME_MAX && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name);

export interface AccountStatus {
  mode: "guest" | "legacy" | "account";
  user?: AccountUser;
  deviceId?: string;
  devices?: DeviceProfileInfo[];
  sync: "idle" | "syncing" | "synced" | "offline" | "conflict" | "expired" | "waiting";
  legacyAvailable: boolean;
  profileEpoch: number;
  lastSynced?: number;
  error?: string;
  /** Only while sync is "conflict", and only once both versions were read. */
  conflict?: AccountConflict;
}

/** Labels of what differs: on this device only, in the cloud only, in both but not the same. */
export interface AccountConflict {
  local: string[];
  cloud: string[];
  both: string[];
}

export interface AccountDevice {
  id: string;
  current: boolean;
  /** ID of the saved settings linked by this session's last successful sync. */
  profileId?: string;
  /** Missing for a device that has not been online since its app learned to say it. */
  name?: string;
  platform?: "darwin" | "win32" | "linux";
  version?: string;
  arch?: "arm64" | "x64" | "arm" | "ia32";
  systemVersion?: string;
  handoff?: number;
  created: number | null;
  seen: number | null;
}

/** Signing out failed only because this device has changes the cloud does not have. */
export const LOGOUT_UNSYNCED = "本机设置尚未同步，请先完成同步再退出";
export type SyncChoice = "local" | "cloud";
