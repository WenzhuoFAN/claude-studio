// Auto-update from GitHub Releases. The Windows installer is managed by
// electron-updater. macOS uses the same metadata and our verified ZIP installer.
import { app, shell } from "electron";
import { EventEmitter } from "node:events";
import { autoUpdater } from "electron-updater";
import type { UpdateStatus } from "../shared/types";
import { RELEASES, cannotSelfUpdate, MacUpdateIdentityError, pickZip, prepareMacUpdate, spawnMacInstaller, type MacFile } from "./macupdate";
import { markQuitting } from "./tray";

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
  private macReady: string | null = null;
  private macInstalling = false;

  constructor() {
    super();
    // The provider compares against the *running* version. Compare against an
    // already downloaded build too, before letting NSIS touch its pending cache.
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = !MAC;
    autoUpdater.on("download-progress", (p) => this.progress(Math.round(p.percent)));
    autoUpdater.on("update-downloaded", () => {
      // BaseUpdater registers its install-on-quit handler immediately after this event.
      if (!MAC && this.status.state === "downloading") autoUpdater.autoInstallOnAppQuit = true;
    });
    autoUpdater.on("error", (e) => {
      // Check/download failures also reject the active promise. Its error handler
      // knows which previous package (if any) can still be installed.
      if (!this.active) this.set({ state: "error", error: message(e) });
    });
    if (MAC)
      app.on("will-quit", () => {
        if (this.macReady && !this.macInstalling) {
          this.macInstalling = true;
          try {
            spawnMacInstaller(this.macReady, false);
          } catch {
            /* the next start checks again */
          }
        }
      });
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
        console.log("[update-test] prepared=" + !!this.macReady + " state=" + this.status.state + " " + (this.status.reason ?? ""));
        if (this.macReady) this.install();
        else app.exit(1);
      });
      return;
    }
    setTimeout(() => this.check(), 8000);
    setInterval(() => this.check(), EVERY_HOURS * 3600 * 1000);
  }

  check(): Promise<UpdateStatus> {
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
      // GitHub publishes stable x.y.z releases. A stale mirror may report an
      // older build. Rechecking a manual fallback may retry the same release.
      if (previous?.version) {
        const cmp = version.localeCompare(previous.version, "en", { numeric: true });
        if (!result.isUpdateAvailable || cmp < 0 || (cmp === 0 && previous.state === "ready"))
          return this.set({ ...previous, checkedAt: Date.now(), error: undefined });
      }
      if (!result.isUpdateAvailable) return this.set({ state: "latest", checkedAt: Date.now() });
      return this.download(version, MAC ? pickZip(files) : undefined, undefined, previous);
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
      this.macReady = null;
      return this.set({ state: "available", version, url, reason: why, checkedAt });
    }
    const oldMac = this.macReady;
    this.macReady = null;
    if (!MAC) autoUpdater.autoInstallOnAppQuit = false;
    this.set({ state: "downloading", version, percent: 0, checkedAt });
    try {
      if (MAC) {
        this.macReady = await prepareMacUpdate(version, file, (percent) => this.progress(percent), undefined, zipFile);
      } else {
        await autoUpdater.downloadUpdate();
        autoUpdater.autoInstallOnAppQuit = true;
      }
      return this.set({ state: "ready", version, checkedAt });
    } catch (e) {
      const error = "下载 v" + version + " 失败，" + message(e);
      if (oldMac && previous?.state === "ready") {
        this.macReady = oldMac;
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
  install() {
    if (this.status.state === "available") shell.openExternal(this.status.url ?? RELEASES);
    else if (this.status.state === "ready") {
      if (!MAC) {
        markQuitting();
        return autoUpdater.quitAndInstall(true, true);
      }
      if (!this.macReady || this.macInstalling) return;
      try {
        spawnMacInstaller(this.macReady, process.env.MAO_MAC_UPDATE_NO_RELAUNCH !== "1");
        this.macInstalling = true;
        markQuitting();
        app.quit();
      } catch (e) {
        this.macReady = null;
        this.set({ state: "available", version: this.status.version, url: RELEASES + "/tag/v" + this.status.version, reason: message(e) });
      }
    }
  }
}
