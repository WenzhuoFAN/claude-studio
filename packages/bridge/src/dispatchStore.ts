// The database is local to one account. No model configuration, credentials,
// project file contents or proposal buffers belong in this journal.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync, closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { FileDigest, FileReview, LeaseHolder, WaitReason } from "./delivery.js";

export interface Lease {
  id: string;
  pid: number;
  who: string;
  desktop: boolean;
  writes: string[];
  limit: number;
  review?: boolean;
  runId?: string;
  leader?: string;
}
export interface DiskBinding {
  root: string;
  paths: string[];
  revision: number;
  digests: FileDigest[];
  unavailable?: boolean;
}
export interface StoredTask {
  id: string;
  pid: number;
  runId: string;
  turn: string;
  leader: string;
  project: string;
  cwd: string;
  task: string;
  who: string;
  mode: "read-only" | "workspace-write";
  dependsOn: string[];
  requireVerified: boolean;
  maxAutoRework?: number;
  writePaths: string[];
  revision: number;
  queuedAt: number;
  startedAt?: number;
  intent?: string;
  state: "queued" | "running" | "review" | "verifying" | "interrupted";
  waitReason?: WaitReason;
  lease?: Lease;
  binding: DiskBinding;
  checking?: DiskBinding & { token: string };
  fileReviews?: FileReview[];
  previous?: StoredTask["state"];
  reason?: string;
  interruptedAt?: number;
  resumingPid?: number;
  canRedispatch?: boolean;
  resumeTurn?: string;
  resumeUntil?: number;
}

export function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    // Permission errors and reused PIDs are not evidence of a dead owner.
    return e.code !== "ESRCH";
  }
}
const debounceMs = 15_000;
// Respect reservations from an older Bridge during an upgrade. Never take over
// a lock held by another process on the basis of its age.
export function legacyLeases(dir: string, clean = false): Lease[] {
  const file = path.join(dir, "leases.json");
  if (!existsSync(file)) return [];
  let fd: number | undefined;
  try {
    if (clean) {
      try { fd = openSync(file + ".lock", "wx", 0o600); }
      catch (e: any) { if (e.code !== "EEXIST") throw e; }
    }
    const rows: Lease[] = JSON.parse(readFileSync(file, "utf8"));
    const live = rows.filter((row) => alive(row.pid));
    if (fd !== undefined && rows.length !== live.length) {
      const tmp = file + "." + process.pid + ".tmp";
      writeFileSync(tmp, JSON.stringify(live), { mode: 0o600 });
      renameSync(tmp, file);
    }
    return live;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      unlinkSync(file + ".lock");
    }
  }
}
type Row = { body: string };
const decode = (row: Row) => JSON.parse(row.body) as StoredTask;

export class DispatchStore {
  private db: DatabaseSync;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, "dispatch.sqlite");
    this.db = new DatabaseSync(file);
    this.dir = dir;
    if (process.platform !== "win32") chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, state TEXT NOT NULL, pid INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS completed(intent TEXT PRIMARY KEY, at INTEGER NOT NULL, holder TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cancellations(id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS quota_resumes(
        run TEXT PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, manifest TEXT NOT NULL, pid INTEGER DEFAULT 0, lease TEXT
      );
    `);
  }

  private dir: string;

  close() { this.db.close(); }

  // A waiting ticket is not a reservation. At admission it is consumed and
  // becomes a workspace lease, in the same transaction as the conflict check.
  armResume(run: string, ticket: string, manifest: string) {
    this.db.prepare("INSERT INTO quota_resumes(run,ticket,manifest) VALUES(?,?,?)").run(run, ticket, manifest);
  }

  pendingResume(run: string, ticket: string) {
    return this.db.prepare("SELECT manifest FROM quota_resumes WHERE run=? AND ticket=? AND pid=0")
      .get(run, ticket)?.manifest as string | undefined;
  }

  claimResume(run: string, ticket: string, lease: Lease) {
    return this.db.prepare("UPDATE quota_resumes SET pid=?, lease=?, manifest='' WHERE run=? AND ticket=? AND pid=0")
      .run(process.pid, JSON.stringify(lease), run, ticket).changes === 1;
  }

  cancelResume(run: string, ticket: string) {
    return this.db.prepare("DELETE FROM quota_resumes WHERE run=? AND ticket=? AND pid=0").run(run, ticket).changes === 1;
  }

  ownsResume(run: string, ticket: string) {
    return !!this.db.prepare("SELECT 1 FROM quota_resumes WHERE run=? AND ticket=? AND pid=? AND lease IS NOT NULL")
      .get(run, ticket, process.pid);
  }

  finishResume(run: string, ticket: string) {
    this.db.prepare("DELETE FROM quota_resumes WHERE run=? AND ticket=? AND pid=?").run(run, ticket, process.pid);
  }

  resumeLeases(exceptRun?: string): Lease[] {
    return this.db.prepare("SELECT lease FROM quota_resumes WHERE pid>0").all()
      .map(row => JSON.parse(String(row.lease)) as Lease)
      .filter(l => l.runId !== exceptRun && alive(l.pid));
  }

  // Admission, ownership checks and the resulting lease are indivisible across
  // processes. Neither hashing nor any model work happens inside the transaction.
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get(id: string) {
    const row = this.db.prepare("SELECT body FROM jobs WHERE id=?").get(id) as Row | undefined;
    return row && decode(row);
  }

  active() {
    return (this.db.prepare("SELECT body FROM jobs WHERE state!='interrupted'").all() as Row[]).map(decode);
  }

  interrupted() {
    return (this.db.prepare("SELECT body FROM jobs WHERE state='interrupted'").all() as Row[]).map(decode);
  }

  save(job: StoredTask) {
    this.db.prepare(`INSERT INTO jobs(id,state,pid,body) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state,pid=excluded.pid,body=excluded.body`)
      .run(job.id, job.state, job.pid, JSON.stringify(job));
  }

  recent(intent: string): LeaseHolder | undefined {
    const row = this.db.prepare("SELECT holder FROM completed WHERE intent=? AND at>?").get(intent, Date.now() - debounceMs);
    return row && JSON.parse(String(row.holder));
  }

  settle(id: string, success: boolean) {
    this.transaction(() => {
      const job = this.get(id);
      if (!job || job.state === "interrupted" || job.pid !== process.pid) return;
      if (success && job.intent) {
        const holder: LeaseHolder = { taskId: id, leader: job.leader, runId: job.runId, paths: job.writePaths };
        this.db.prepare("INSERT OR REPLACE INTO completed VALUES(?,?,?)").run(job.intent, Date.now(), JSON.stringify(holder));
      }
      this.db.prepare("DELETE FROM jobs WHERE id=?").run(id);
    });
  }

  // Cancellation is intent, not proof of termination. Keep the lease until
  // the worker acknowledges the stop or its owner has actually disappeared.
  requestCancel(id: string) {
    this.db.prepare("INSERT OR IGNORE INTO cancellations SELECT id FROM jobs WHERE id=? AND state!='interrupted'").run(id);
  }

  stopTurn(runId: string, turn: string) {
    this.transaction(() => {
      for (const job of this.active()) if (job.runId === runId && job.turn === turn) this.requestCancel(job.id);
    });
  }

  interrupt(job: StoredTask, reason: string) {
    if (this.db.prepare("SELECT id FROM cancellations WHERE id=?").get(job.id)) {
      this.db.prepare("DELETE FROM jobs WHERE id=?").run(job.id);
      return;
    }
    const record: StoredTask = { ...job, state: "interrupted", previous: job.state,
      interruptedAt: Date.now(), reason, lease: undefined };
    this.save(record);
    return record;
  }

  // Also called inside admission. A crash while waiting for a slot must not
  // lose the job, nor may it leave a phantom reservation behind.
  reap() {
    for (const row of this.db.prepare("SELECT DISTINCT pid FROM quota_resumes WHERE pid>0").all()) {
      if (!alive(Number(row.pid))) this.db.prepare("DELETE FROM quota_resumes WHERE pid=?").run(row.pid);
    }
    const records: StoredTask[] = [];
    const owners = this.db.prepare("SELECT DISTINCT pid FROM jobs WHERE state!='interrupted'").all();
    for (const owner of owners) {
      if (alive(Number(owner.pid))) continue;
      const dead = this.db.prepare("SELECT body FROM jobs WHERE state!='interrupted' AND pid=?").all(owner.pid) as Row[];
      for (const row of dead) {
        const job = decode(row);
        const reason = job.state === "verifying" ? "验证期间进程退出，原结果不能放行" :
          job.state === "review" ? "审查期间进程退出，未批准的改动需要重新派发" : "调度进程意外退出，任务已中断";
        const record = this.interrupt(job, reason);
        if (record) records.push(record);
      }
    }
    this.db.prepare("DELETE FROM completed WHERE at<=?").run(Date.now() - debounceMs);
    return records;
  }

  reconcile() {
    legacyLeases(this.dir, true);
    return this.transaction(() => this.reap());
  }

  // A crash between claiming and dispatching must leave a recoverable entry.
  claimInterrupted(id: string, runId: string, at: number) {
    return this.transaction(() => {
      const job = this.get(id);
      if (job?.state !== "interrupted" || job.runId !== runId || job.interruptedAt !== at ||
          (job.resumingPid && alive(job.resumingPid))) return;
      this.save({ ...job, resumingPid: process.pid });
      return job;
    });
  }

  releaseClaim(id: string) {
    this.transaction(() => {
      const job = this.get(id);
      if (job?.state === "interrupted" && job.resumingPid === process.pid)
        this.save({ ...job, resumingPid: undefined, resumeTurn: undefined, resumeUntil: undefined });
    });
  }

  armRedispatch(id: string, turn: string) {
    this.transaction(() => {
      const job = this.get(id);
      if (!job?.canRedispatch || job.state !== "interrupted" || job.resumingPid !== process.pid)
        throw new Error("任务已失效或需要组长核对");
      this.save({ ...job, resumeTurn: turn, resumeUntil: Date.now() + 120_000 });
    });
  }

  authorized(id: string, runId: string, turn: string) {
    const job = this.get(id);
    if (!job?.canRedispatch || job.state !== "interrupted" || !runId || job.runId !== runId || !turn || job.resumeTurn !== turn ||
        !job.resumeUntil || job.resumeUntil < Date.now() || !job.resumingPid || !alive(job.resumingPid))
      throw new Error("重新派发请求已失效");
    return job;
  }

  // Called only within the transaction that inserts the replacement job.
  consumeRedispatch(id: string, runId: string, turn: string) {
    this.authorized(id, runId, turn);
    this.db.prepare("DELETE FROM jobs WHERE id=?").run(id);
  }

  // Stable identity guards against two windows resolving the same entry.
  takeInterrupted(id: string, runId: string, interruptedAt: number) {
    return this.transaction(() => {
      const job = this.get(id);
      if (job?.state !== "interrupted" || job.runId !== runId || job.interruptedAt !== interruptedAt ||
          (job.resumingPid && job.resumingPid !== process.pid && alive(job.resumingPid))) return;
      this.db.prepare("DELETE FROM jobs WHERE id=?").run(id);
      return job;
    });
  }
}
