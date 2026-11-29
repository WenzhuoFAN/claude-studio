// Auto-update from GitHub Releases. Only the installed build updates itself;
// projects, conversations, agents and settings stay on each computer.
// - Windows: electron-updater (the installer is unsigned, so no publisher check: win.verifyUpdateCodeSignature = false).
// - macOS: electron-updater only checks (Squirrel.Mac installs signed apps only); the download, sha512 check and
//   the replacement of the .app are done by macupdate.ts. Where the app cannot replace itself, the user gets the
//   download page instead (state "available").
import { app, shell } from "electron";
import { EventEmitter } from "node:events";
import { autoUpdater } from "electron-updater";
import type { UpdateStatus } from "../shared/types";
import { RELEASES, cannotSelfUpdate, pickZip, prepareMacUpdate, spawnMacInstaller, type MacFile } from "./macupdate";
import { markQuitting } from "./tray";

const EVERY_HOURS = 4;
const MAC = process.platform === "darwin";

export class Updater extends EventEmitter {
  status: UpdateStatus = { state: "idle", current: app.getVersion() };
  private started = false;
  /** macOS: the unpacked new .app, waiting for a restart / quit */
  private macReady: string | null = null;
  private macInstalling = false;

  constructor() {
    super();
    autoUpdater.autoDownload = !MAC;
    autoUpdater.autoInstallOnAppQuit = !MAC; // "稍后" = installs the next time the app quits
    autoUpdater.on("checking-for-update", () => this.set({ state: "checking" }));
    autoUpdater.on("update-not-available", () => this.set({ state: "latest", checkedAt: Date.now() }));
    autoUpdater.on("update-available", (i) => {
      if (!MAC) return this.set({ state: "downloading", version: i.version, percent: 0 });
      this.macDownload(i.version, pickZip(i.files as MacFile[]));
    });
    autoUpdater.on("download-progress", (p) => this.set({ state: "downloading", percent: Math.round(p.percent) }));
    autoUpdater.on("update-downloaded", (i) => this.set({ state: "ready", version: i.version }));
    autoUpdater.on("error", (e) => {
      if (MAC && (this.status.state === "downloading" || this.status.state === "ready")) return; // our own download is running
      this.set({ state: "error", error: String(e?.message ?? e).split("\n")[0].slice(0, 300) });
    });
    // macOS 「稍后」: like Windows, a downloaded update is installed when the app quits (no relaunch then).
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

  private set(p: Partial<UpdateStatus>) {
    this.status = { ...this.status, ...p, current: app.getVersion() };
    this.emit("changed", this.status);
  }

  /** macOS: download + verify + unpack, or fall back to the download page. */
  private async macDownload(version: string, file: MacFile | undefined, zipFile?: string) {
    const url = `${RELEASES}/tag/v${version}`;
    const why = cannotSelfUpdate();
    if (why) return this.set({ state: "available", version, url, reason: why });
    this.set({ state: "downloading", version, percent: 0, reason: undefined });
    try {
      this.macReady = await prepareMacUpdate(version, file, (percent) => this.set({ state: "downloading", percent }), undefined, zipFile);
      this.set({ state: "ready", version });
    } catch (e: any) {
      this.macReady = null;
      this.set({ state: "available", version, url, reason: `自动更新失败：${String(e?.message ?? e).slice(0, 200)}` });
    }
  }

  /** Start periodic checks (installed build only; a development build has nothing to update). */
  start() {
    if (this.started || !app.isPackaged) return;
    this.started = true;
    // MAO_MAC_UPDATE_ZIP=<zip> (CI self-test): "update" to that local zip, then quit so the helper swaps the app.
    if (MAC && process.env.MAO_MAC_UPDATE_ZIP) {
      this.macDownload(app.getVersion(), undefined, process.env.MAO_MAC_UPDATE_ZIP).then(() => {
        console.log(`[update-test] prepared=${!!this.macReady} state=${this.status.state} ${this.status.reason ?? ""}`);
        if (this.macReady) this.install();
        else app.exit(1);
      });
      return;
    }
    setTimeout(() => this.check(), 8000);
    setInterval(() => this.check(), EVERY_HOURS * 3600 * 1000);
  }

  async check(): Promise<UpdateStatus> {
    if (!app.isPackaged) {
      this.set({ state: "error", error: "开发版不检查更新（只有安装版会自动更新）" });
      return this.status;
    }
    if (this.status.state === "downloading" || this.status.state === "ready") return this.status;
    try {
      await autoUpdater.checkForUpdates();
    } catch (e: any) {
      this.set({ state: "error", error: String(e?.message ?? e).split("\n")[0].slice(0, 300) });
    }
    return this.status;
  }

  /** Restart now and install the downloaded version (macOS without self-update: open the download page). */
  install() {
    if (this.status.state === "available") shell.openExternal(this.status.url ?? RELEASES);
    else if (this.status.state === "ready") {
      if (!MAC) return autoUpdater.quitAndInstall(true, true);
      if (!this.macReady) return;
      try {
        spawnMacInstaller(this.macReady, process.env.MAO_MAC_UPDATE_NO_RELAUNCH !== "1");
        this.macInstalling = true;
        markQuitting();
        app.quit(); // the helper waits for this process to end, then swaps the app and reopens it
      } catch (e: any) {
        this.set({ state: "available", url: `${RELEASES}/tag/v${this.status.version}`, reason: `自动更新失败：${e?.message ?? e}` });
      }
    }
  }
}
