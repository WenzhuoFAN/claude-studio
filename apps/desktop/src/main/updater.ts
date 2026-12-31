// Auto-update from GitHub Releases. The Windows installer is managed by
// electron-updater. macOS uses the same metadata and our verified ZIP installer.
import { app, shell } from "electron";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { autoUpdater } from "electron-updater";
import type { UpdateStatus } from "../shared/types";
import { RELEASES, cannotSelfUpdate, MacUpdateIdentityError, pickZip, prepareMacUpdate, renameMacBundle, spawnMacInstaller, verifyMacUpdate, type MacFile } from "./macupdate";
import { isQuitting, markQuitting, resetQuitting } from "./tray";

type Approved = { version: string; sha512: string };

const EVERY_HOURS = 4;
const MAC = process.platform === "darwin";
const message = (e: unknown) =>
  String(e instanceof Error ? e.message : e)
    .split("\n")[0]
    .slice(0, 240);

export class Updater extends EventEmitter {
  status: UpdateStatus = { state: "idle", current: app.getVersion() };
  private started = false;
  private active: Promise<UpdateStatus> | null = null;
  private pending?: { path: string; version: string; sha512?: string };
  private installing = false;
  private protectedVersion: (version?: string) => boolean = () => false;
  private heldVersion: (version?: string) => boolean = () => false;

  constructor() {
    super();
    // The provider compares against the *running* version. Compare against an
    // already downloaded build too, before letting NSIS touch its pending cache.
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = !MAC;
    autoUpdater.on("download-progress", (p) => this.progress(Math.round(p.percent)));
    autoUpdater.on("update-downloaded", () => {
      // BaseUpdater registers its install-on-quit handler immediately after this event.
      if (!MAC && this.status.state === "downloading") autoUpdater.autoInstallOnAppQuit = !this.protectedVersion(this.status.version);
    });
    autoUpdater.on("error", (e) => {
      // Check/download failures also reject the active promise. Its error handler
      // knows which previous package (if any) can still be installed.
      if (this.installing) {
        this.installing = false;
        resetQuitting();
        this.set({ state: "error", version: this.status.version, error: message(e) });
      } else if (!this.active) this.set({ state: "error", error: message(e) });
    });
    app.on("will-quit", () => {
      if (this.protectedVersion(this.pending?.version ?? this.status.version)) {
        autoUpdater.autoInstallOnAppQuit = false;
      } else if (MAC && this.pending && !this.installing) {
        this.installing = true;
        try {
          spawnMacInstaller(this.pending.path, false);
        } catch {
          /* the next start checks again */
        }
      } else if (MAC && app.isPackaged && !this.installing) {
        try {
          renameMacBundle();
        } catch {
          /* the next quit tries again */
        }
      }
    });
  }

  get quitting() {
    return isQuitting();
  }

  /** guard: never install by itself on quit. held: not even when the user clicks, 控制中心 approves it. */
  setInstallGuard(guard: (version?: string) => boolean, held = guard) {
    this.protectedVersion = guard;
    this.heldVersion = held;
    if (guard(this.pending?.version ?? this.status.version)) autoUpdater.autoInstallOnAppQuit = false;
  }

  matches(g: Approved) {
    return this.status.state === "ready" && this.status.version === g.version && this.pending?.version === g.version && this.pending.sha512 === g.sha512;
  }

  async verify(g: Approved) {
    const staged = this.pending;
    if (!staged || !this.matches(g)) throw new Error("下载的版本或摘要不符合授权");
    if (MAC) {
      await verifyMacUpdate(staged.path, g.version);
    } else {
      const hash = createHash("sha512");
      for await (const chunk of createReadStream(staged.path)) hash.update(chunk);
      if (hash.digest("base64") !== g.sha512) throw new Error("安装包摘要与授权不一致");
    }
    if (staged !== this.pending || !this.matches(g)) throw new Error("校验期间安装包已变化");
  }

  private set(next: Omit<UpdateStatus, "current">) {
    this.status = { ...next, current: app.getVersion() };
    this.emit("changed", this.status);
    return this.status;
  }

  private progress(percent: number) {
    if (this.status.state === "downloading" && percent !== this.status.percent) this.set({ ...this.status, percent });
  }

  /** Start periodic checks (installed build only; a development build has nothing to update). */
  start() {
    if (this.started || !app.isPackaged) return;
    this.started = true;
    // CI self-test: install from a local ZIP in an isolated copy.
    if (MAC && process.env.MAO_MAC_UPDATE_ZIP) {
      this.download(app.getVersion(), undefined, process.env.MAO_MAC_UPDATE_ZIP).then(() => {
        console.log("[update-test] prepared=" + !!this.pending + " state=" + this.status.state + " " + (this.status.reason ?? ""));
        if (this.pending) this.install();
        else app.exit(1);
      });
      return;
    }
    setTimeout(() => this.check(), 8000);
    setInterval(() => this.check(), EVERY_HOURS * 3600 * 1000);
  }

  check(): Promise<UpdateStatus> {
    if (this.installing) return Promise.resolve(this.status);
    if (!app.isPackaged) return Promise.resolve(this.set({ state: "error", error: "开发版不检查更新（只有安装版会自动更新）" }));
    // A ready installer is not a live check. Only coalesce work still in flight.
    if (!this.active) {
      this.active = Promise.resolve()
        .then(() => this.refresh())
        .finally(() => {
          this.active = null;
        });
    }
    return this.active;
  }

  private async refresh(): Promise<UpdateStatus> {
    const previous = this.status.state === "ready" || this.status.state === "available" ? this.status : undefined;
    this.set({ state: "checking", version: previous?.version });
    try {
      const result = await autoUpdater.checkForUpdates();
      if (!result) throw new Error("更新服务暂不可用");
      const { version, files } = result.updateInfo;
      const file = MAC ? pickZip(files) : files?.find((f) => /\.exe$/i.test(f.url));
      // GitHub publishes stable x.y.z releases. A stale mirror may report an
      // older build. Rechecking a manual fallback may retry the same release.
      if (previous?.version) {
        const cmp = version.localeCompare(previous.version, "en", { numeric: true });
        if (!result.isUpdateAvailable || cmp < 0 || (cmp === 0 && previous.state === "ready" && file?.sha512 === this.pending?.sha512))
          return this.set({ ...previous, checkedAt: Date.now(), error: undefined });
      }
      if (!result.isUpdateAvailable) return this.set({ state: "latest", checkedAt: Date.now() });
      return this.download(version, file, undefined, previous);
    } catch (e) {
      const error = message(e);
      return this.set(previous ? { ...previous, error } : { state: "error", error });
    }
  }

  private async download(version: string, file?: MacFile, zipFile?: string, previous?: UpdateStatus) {
    const checkedAt = Date.now();
    const url = RELEASES + "/tag/v" + version;
    const why = MAC && cannotSelfUpdate();
    if (why) {
      this.pending = undefined;
      return this.set({ state: "available", version, url, reason: why, checkedAt });
    }
    const oldMac = MAC && this.pending;
    this.pending = undefined;
    if (!MAC) autoUpdater.autoInstallOnAppQuit = false;
    this.set({ state: "downloading", version, percent: 0, checkedAt });
    try {
      const path = MAC
        ? await prepareMacUpdate(version, file, (percent) => this.progress(percent), undefined, zipFile)
        : (await autoUpdater.downloadUpdate())[0];
      if (!path) throw new Error("找不到下载的安装包");
      this.pending = { path, version, sha512: file?.sha512 };
      if (!MAC) autoUpdater.autoInstallOnAppQuit = !this.protectedVersion(version);
      return this.set({ state: "ready", version, checkedAt });
    } catch (e) {
      const error = "下载 v" + version + " 失败，" + message(e);
      if (oldMac && previous?.state === "ready") {
        this.pending = oldMac;
        return this.set({ ...previous, error, checkedAt });
      }
      if (e instanceof MacUpdateIdentityError) return this.set({ state: "error", version, error, checkedAt });
      // NSIS may already have invalidated the old installer. Never offer it after a failed replacement.
      if (!MAC) {
        autoUpdater.autoInstallOnAppQuit = false;
        return this.set({ state: "error", version, error, checkedAt });
      }
      return this.set({ state: "available", version, url, reason: error, checkedAt });
    }
  }

  /** Restart now and install the downloaded version (macOS without self-update: open the download page). */
  install(approved?: Approved): boolean {
    if (this.installing || isQuitting() || (approved && !this.matches(approved))) return false;
    if (this.status.state === "available") shell.openExternal(this.status.url ?? RELEASES);
    else if (this.status.state === "ready" && this.pending && (approved || !this.heldVersion(this.status.version))) {
      try {
        if (MAC) spawnMacInstaller(this.pending.path, process.env.MAO_MAC_UPDATE_NO_RELAUNCH !== "1");
        this.installing = true;
        markQuitting();
        if (MAC) app.quit();
        else autoUpdater.quitAndInstall(true, true);
        return this.installing;
      } catch (e) {
        this.installing = false;
        resetQuitting();
        this.pending = undefined;
        if (MAC) this.set({ state: "available", version: this.status.version, url: RELEASES + "/tag/v" + this.status.version, reason: message(e) });
        else this.set({ state: "error", version: this.status.version, error: message(e) });
      }
    }
    return false;
  }
}
