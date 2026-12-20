// Wire types shared by the scheduler, task log and desktop. Older events may omit them.
export type WaitReason =
  | { kind: "dependency" | "approval" | "verification" | "files"; taskId: string }
  | { kind: "member"; agentId: string }
  | { kind: "quota"; agentId: string; retryAt: number }
  | { kind: "quota_resume"; agentId: string; retryAt: number }
  | { kind: "stalled"; agentId: string; since: number; minutes: number; probe: "alive" | "gone" | "quiet" }
  | { kind: "external_files"; holder?: LeaseHolder }
  | { kind: "capacity" | "desktop" | "preparing" };

export interface LeaseHolder {
  source?: "claim";
  taskId: string;
  leader: string;
  runId: string;
  paths: string[];
}

export interface DuplicateConflict {
  kind: "duplicate";
  holder: LeaseHolder;
  completed: boolean;
}

export interface FileReview {
  path: string;
  status: "pending" | "approved_written" | "rejected" | "needs_reverify";
}

/** Merge progress and verification are independent. A stale written file
 * still counts as delivered, and a rejected file was never written. */
export function summarizeReview(files?: readonly FileReview[]) {
  if (!files?.length) return;
  const total = files.length;
  let written = 0, pending = 0;
  for (const file of files) {
    if (file.status === "approved_written" || file.status === "needs_reverify") written++;
    if (file.status === "pending") pending++;
  }
  const status = written === total ? "merged" : written ? "partial" : pending ? "pending" : "rejected";
  return { status, total, written, pending, rejected: total - written - pending } as const;
}

export interface FileDigest {
  path: string;
  /** null records absence, which must not compare equal to an empty file. */
  sha256: string | null;
}

export interface VerificationRecord {
  revision: number;
  status: "passed" | "failed" | "stale";
  source: "reported" | "snapshot";
  command: string;
  summary: string;
  digests: FileDigest[];
}
