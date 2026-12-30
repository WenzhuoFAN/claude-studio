import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { AccountError, type Accounts } from "./accounts";
import type { TransferProgress } from "../shared/types";
import { emptyHandoffs, ongoing, type DevicePreview, type HandoffState, type Machine, type Peer } from "../shared/handoff";
import { ProjectTransfer, type TransferContext } from "./transfer";
import { checkedState, fileDigest, HandoffStore, type RemoteState } from "./handoffStore";
import { exchangeKey, type WireJob } from "./handoffPackets";
import { receiveParts, sendParts, type Channel } from "./handoffStream";
import { receivePlan } from "./handoffDestination";

type Session = {
  user: string; device: string; store: HandoffStore; call: Channel; signal: AbortSignal;
};
type Snapshot = { id: string; peer: string; user: string; transfer: ProjectTransfer; receiver: Machine };
type Context = TransferContext & { accounts: Accounts; changed: (state: HandoffState) => void; installing: () => boolean };
const machine = (peer?: Peer): Machine => {
  if (!peer?.online || !peer.platform || !peer.arch || !peer.profileId || peer.handoff !== 1)
    throw new Error("请在接收设备上打开新版工作室，登录同一账号后刷新");
  return { platform: peer.platform, arch: peer.arch, git: peer.git };
};
const networkError = (e: unknown) => e instanceof AccountError && (!e.code || e.code === 429 || e.code >= 500);
const current = (s: RemoteState) => s.devices.find(d => d.current)!;
const active = (s: RemoteState) => s.jobs.find(j => ongoing(j.status));
const message = (e: unknown) => (e as Error).message || "项目转移暂时不可用";

/** One serialized state machine per desktop. Renderer requests refer only to
 * local projects, known peers, and existing offers. No authentication material
 * or relay requests pass through the renderer. */
export class DeviceHandoffs {
  private ctx: Context;
  private state: HandoffState = emptyHandoffs();
  private remote?: RemoteState;
  private store?: HandoffStore;
  private preview?: Snapshot;
  private local?: ProjectTransfer;
  private queue = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private stopped = false;
  private working = false;
  private git?: { checked: number; available: boolean };
  private failure?: { id: string; text: string };
  private nextPoll = 15_000;

  constructor(ctx: Context) {
    this.ctx = ctx;
    this.ctx.accounts.on("changed", () => {
      const user = this.identity()?.user;
      if (user !== this.state.account) {
        this.controller?.abort();
        void this.local?.cancel();
        const previous = this.store;
        if (previous) void this.queue.then(() => previous.clearSessions()).catch(() => {});
        this.store = this.remote = this.preview = this.failure = undefined;
        this.state = emptyHandoffs();
        this.publish();
        this.schedule(500);
      }
    });
    this.ctx.projects.on("changed", () => this.schedule(800));
    this.schedule(800);
  }

  get busy() { return !!this.local?.busy || this.working; }
  get transferring() { return this.busy || !!this.remote?.jobs.some(j => j.status === "sending" || j.status === "installing"); }
  private identity() {
    const a = this.ctx.accounts.status();
    if (a.mode === "account" && a.sync !== "expired" && a.user?.id && a.deviceId) return { user: a.user.id, device: a.deviceId };
  }
  private publish() {
    if (!this.stopped) this.ctx.changed(this.state);
  }
  private progress(update?: TransferProgress) {
    if (this.state.progress?.label === update?.label && this.state.progress?.percent === update?.percent) return;
    this.state = { ...this.state, progress: update };
    this.publish();
  }
  private schedule(ms: number) {
    clearTimeout(this.timer);
    if (this.stopped || !this.identity()) return;
    this.timer = setTimeout(() => { void this.refresh(true); }, ms);
    this.timer.unref();
  }
  private serial<T>(fn: (s: Session) => Promise<T>): Promise<T> {
    const requested = this.identity();
    const run = async () => {
      if (this.stopped || this.ctx.installing()) throw new Error("工作室正在退出或更新");
      if (!requested || this.identity()?.user !== requested.user) throw new Error("请先登录工作室账号");
      const { user, device } = requested;
      const { signal } = this.controller = new AbortController();
      const store = this.store ??= new HandoffStore(this.ctx.accounts.localDirectory);
      const call: Channel = async (route, data, packet) => {
        signal.throwIfAborted();
        const result = await this.ctx.accounts.handoff(user, route, data, signal, packet);
        signal.throwIfAborted();
        return result;
      };
      try { return await fn({ user, device, store, call, signal }); }
      finally {
        this.controller = undefined;
        this.working = false;
        this.local = undefined;
        this.progress();
      }
    };
    const result = this.queue.then(run);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private async availableGit() {
    if (!this.git || Date.now() - this.git.checked > 60_000) {
      const available = await new Promise<boolean>(resolve => execFile("git", ["--version"],
        { timeout: 4000, windowsHide: true }, e => resolve(!e)));
      this.git = { checked: Date.now(), available };
    }
    return this.git.available;
  }

  private metadata(id: string) {
    const p = this.ctx.projects.get(id);
    if (!p || p.removed) throw new Error("找不到本机项目");
    let modified = p.createdAt;
    for (const r of this.ctx.runs.transferMetas(id)) modified = Math.max(modified, r.lastAt ?? r.endedAt ?? r.startedAt);
    return { name: p.name, modified: Math.floor(modified) };
  }
  private async load(s: Session, sync = false) {
    const remote = checkedState(await s.call("state", { git: await this.availableGit() }), s.device);
    const links = s.store.prune(remote);
    this.remote = remote;
    if (sync) {
      for (const link of links) {
        const p = remote.projects.find(p => p.id === link.projectId && p.owner === s.device && link.revision === p.revision);
        const local = this.ctx.projects.get(link.localId);
        if (!p || !local || local.removed || active(remote)?.projectId === p.id) continue;
        const meta = this.metadata(local.id);
        if (p.name === meta.name && p.modified === meta.modified) continue;
        const result = await s.call("share", { projectId: p.id, revision: p.revision, ...meta });
        Object.assign(p, result.project);
      }
    }
    if (s.user !== this.identity()?.user) throw new Error("交接期间账号已切换");
    this.state = { ...this.state, account: s.user, links, devices: remote.devices, projects: remote.projects,
      jobs: remote.jobs.map(({ sourceKey, targetKey, sha256, ...job }) => job),
      offline: false, error: this.failure && remote.jobs.some(j => j.id === this.failure!.id && j.status === "failed") ? this.failure.text : undefined };
    this.publish();
    return remote;
  }

  get() { return this.state; }
  async refresh(pump = false): Promise<HandoffState> {
    if (!this.identity() || this.stopped) return emptyHandoffs();
    try {
      await this.serial(async s => {
        const remote = await this.load(s, true);
        const job = active(remote);
        if (pump && job && job.status !== "offered") await this.drive(s, remote, job);
      });
      const status = this.remote && active(this.remote)?.status;
      this.nextPoll = status === "offered" || status === "installing" ? 1800 : status ? 100 : 15_000;
    } catch (err) {
      if (this.identity() && !this.stopped) {
        const error = err instanceof AccountError && err.code === 404 ? "账号服务尚未支持项目转移" :
          networkError(err) ? (this.remote && active(this.remote) ? "连接中断，恢复后将从上次进度继续" : "暂时无法刷新账号项目，请检查网络") : message(err);
        this.state = { ...this.state, account: this.identity()?.user, offline: true, error };
        this.publish();
      }
      this.nextPoll = this.remote && active(this.remote) ? 2500 : 15_000;
    } finally { if (pump) this.schedule(this.nextPoll); }
    return this.state;
  }

  private eligible(s: Session, remote: RemoteState, id: string, peer: string) {
    if (active(remote)) throw new Error("这台设备还有一次项目转移，请先完成或取消");
    const target = remote.devices.find(d => d.id === peer && !d.current && d.profileId !== s.device);
    const receiver = machine(target);
    const link = this.state.links.find(l => l.localId === id);
    const cloud = remote.projects.find(p => p.id === link?.projectId);
    if (link && (!cloud || cloud.owner !== s.device || link.revision !== cloud.revision))
      throw new Error("这是保留在本机的旧副本，请从当前工作设备发起转移");
    return receiver;
  }

  private async optIn(s: Session, localId: string) {
    const linked = this.state.links.find(l => l.localId === localId);
    if (linked) return linked;
    const meta = this.metadata(localId);
    const projectId = randomUUID();
    const link = { localId, projectId, revision: 1 };
    // If the response is lost the next full index read reconciles this intent.
    s.store.link(link);
    await s.call("share", { projectId, revision: 0, ...meta });
    return link;
  }
  share(id: string) {
    return this.serial(async s => {
      await this.load(s);
      await this.optIn(s, id);
      await this.load(s);
    });
  }
  forget(projectId: string, revision: number) {
    return this.serial(async s => {
      await s.call("forget", { projectId, revision });
      await this.load(s);
    });
  }
  previewSend(id: string, peer: string) {
    return this.serial(async s => {
      this.preview = undefined;
      const remote = await this.load(s);
      const receiver = this.eligible(s, remote, id, peer);
      const transfer = this.local = new ProjectTransfer({ ...this.ctx, target: { source: machine(current(remote)), receiver },
        progress: p => this.progress(p) });
      const plan = await transfer.preview(id);
      s.signal.throwIfAborted();
      this.preview = { user: s.user, id, peer, receiver, transfer };
      return plan as DevicePreview;
    });
  }
  send(id: string, peer: string, withCode: boolean, selected: string[]) {
    return this.serial(async s => {
      const snapshot = this.preview;
      if (!snapshot || snapshot.user !== s.user || snapshot.id !== id || snapshot.peer !== peer ||
          !Array.isArray(selected) || selected.some(v => typeof v !== "string")) throw new Error("请重新检查项目清单");
      const remote = await this.load(s, true);
      const receiver = this.eligible(s, remote, id, peer);
      if (JSON.stringify(receiver) !== JSON.stringify(snapshot.receiver)) throw new Error("目标设备环境已更改，请重新检查");
      const offer = randomUUID();
      this.working = true;
      const file = s.store.prepare(offer);
      let submitted = false;
      try {
        const transfer = this.local = snapshot.transfer;
        await transfer.export(id, withCode, withCode ? selected : [], file);
        this.progress({ label: "正在核对文件和附件" });
        const summary = transfer.deviceSummary();
        const bytes = (await fs.stat(file)).size;
        const sha256 = await fileDigest(file, s.signal);
        const keys = exchangeKey();
        const { projectId, revision } = await this.optIn(s, id);
        s.store.save({ id: offer, localId: id, session: current(remote).id, sha256, key: keys.privateKey });
        this.progress({ label: "正在通知接收设备" });
        submitted = true;
        await s.call("offer", { id: offer, projectId, revision, target: peer, platform: receiver.platform, arch: receiver.arch,
          bytes, summary, sha256, sourceKey: keys.publicKey });
        this.preview = undefined;
        await this.load(s);
      } finally {
        if (!submitted) s.store.remove(offer);
        this.schedule(500);
      }
    });
  }

  private incoming(remote: RemoteState, id: string) {
    const job = active(remote);
    const me = current(remote);
    if (!job || job.id !== id || job.target !== me.id || job.status !== "offered") throw new Error("这次交接已失效或已处理");
    if (me.platform !== job.platform || me.arch !== job.arch || (job.summary.git && !me.git))
      throw new Error("本机系统环境或 Git 与打包时不同，请重新发送");
    return job;
  }
  plan(id: string, folder?: string) {
    return this.serial(async s => receivePlan(this.ctx, this.incoming(await this.load(s), id), this.state.links, folder));
  }
  accept(id: string, folder: string, groupId?: string) {
    return this.serial(async s => {
      this.working = true;
      const remote = await this.load(s);
      const job = this.incoming(remote, id);
      if (!folder) throw new Error("请选择接收文件夹");
      const plan = await receivePlan(this.ctx, job, this.state.links, folder);
      if (plan.error) throw new Error(plan.error);
      if (job.summary.runs && !plan.groups.some(g => g.id === groupId)) throw new Error("请选择接收后的本机工作组");
      const keys = exchangeKey();
      s.store.save({ id, session: job.target, localId: "p" + randomUUID(), key: keys.privateKey, folder: plan.folder, groupId, sha256: job.sha256 });
      try {
        await s.call("accept", { id, targetKey: keys.publicKey });
        await this.load(s);
      } finally { this.schedule(50); }
    });
  }
  async cancel(id?: string) {
    if (!id) {
      this.controller?.abort();
      await this.local?.cancel();
      this.preview = undefined;
      return;
    }
    if (this.remote && active(this.remote)?.id === id && active(this.remote)?.status !== "installing") this.controller?.abort();
    return this.serial(async s => {
      await s.call("cancel", { id });
      await this.load(s);
      this.schedule(1200);
    });
  }

  private async drive(s: Session, remote: RemoteState, job: WireJob) {
    const me = current(remote).id;
    const send = job.source === me;
    if (send && job.status === "installing") return;
    const { store, call, signal } = s;
    const { id } = job;
    this.working = true;
    try {
      const local = store.load(job, me);
      const file = store.archive(id);
      const stream = {
        job, file, secret: local.key, call, signal,
        progress: (percent: number) => this.progress({ label: send ? "正在加密发送" : "正在接收并校验", percent }),
      };
      if (send) return await sendParts(stream);
      // The randomly allocated local ID was journalled before acceptance. A
      // restart after commit must retry the receipt, never start another import.
      if (!this.ctx.projects.get(local.localId)) {
        if (job.status === "sending" && !await receiveParts(stream)) return;
        this.progress({ label: "正在验证完整交接包" });
        if (await fileDigest(file, signal) !== job.sha256) throw new Error("交接包校验失败，本机项目未改动");
        const transfer = this.local = new ProjectTransfer({ ...this.ctx, progress: p => this.progress(p) });
        const checked = await transfer.open(file);
        const summary = transfer.deviceSummary();
        if (!local.folder || checked.name !== job.name || summary.runs !== job.summary.runs ||
            summary.attachments !== job.summary.attachments || summary.withCode !== job.summary.withCode ||
            summary.workBytes !== job.summary.workBytes || summary.localBytes !== job.summary.localBytes ||
            summary.git !== job.summary.git || summary.links !== job.summary.links)
          throw new Error("收到的文件与确认清单不一致，已停止导入");
        await call("install", { id });
        job.status = "installing";
        this.state = { ...this.state, jobs: this.state.jobs.map(j => j.id === id ? { ...j, status: "installing" } : j) };
        this.publish();
        await transfer.import(local.folder, local.groupId, { projectId: local.localId, beforePublish: async () => {
          await call("install", { id });
          signal.throwIfAborted();
          if (this.identity()?.user !== s.user || this.stopped) throw new Error("接收账号已切换");
        } });
      }
      store.link({ localId: local.localId, projectId: job.projectId, revision: job.revision + 1 });
      this.progress({ label: "已导入，正在发送回执" });
      await call("finish", { id });
      await this.load(s);
    } catch (error) {
      if (signal.aborted || this.stopped) return;
      if (networkError(error)) throw error;
      if (error instanceof AccountError) {
        if (error.code === 409) { await this.load(s); return; }
        throw error;
      }
      // A local commit is authoritative. Never turn a lost acknowledgement
      // or failed index write after import into a negative receipt.
      if (!send) {
        let imported = false;
        try { imported = !!this.ctx.projects.get(store.load(job, me).localId); } catch { /* missing local journal */ }
        if (imported) throw error;
      }
      this.failure = { id, text: message(error) };
      await call("fail", { id });
      await this.load(s);
    }
  }

  async close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.controller?.abort();
    await this.local?.cancel();
    await this.queue;
  }
}
