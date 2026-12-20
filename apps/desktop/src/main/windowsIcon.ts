import { existsSync } from "node:fs";
import { win32 as path } from "node:path";
import type { App, Shell, ShortcutDetails } from "electron";

export const windowsAppId = "io.github.claude-studio";
export const iconFile = "StarweaveStudio.ico";

// Only update the icon of an existing installer shortcut. Never take over a
// different installation, a custom icon, or a link the user removed.
export function shortcutIconUpdate(link: ShortcutDetails, exe: string, icon: string): ShortcutDetails | undefined {
  if (link.appUserModelId !== windowsAppId || link.target.toLowerCase() !== exe.toLowerCase()) return;
  const current = link.icon?.toLowerCase();
  if (current && current !== exe.toLowerCase() && path.basename(current) !== "electron.exe") return;
  return { target: link.target, icon, iconIndex: 0 };
}

export function windowsIcon(app: App, shell: Shell, name: string) {
  if (!app.isPackaged) return path.join(app.getAppPath(), "build", "icon.ico");
  const icon = path.join(process.resourcesPath, iconFile);
  if (!existsSync(icon)) return process.execPath;
  // Explorer can prefer the Start menu link over both WM_GETICON and the
  // window's relaunch properties. Keep the icon at its own stable file path.
  for (const folder of ["appData", "desktop"] as const) {
    let dir: string;
    try {
      dir = app.getPath(folder);
      if (folder === "appData") dir = path.join(dir, "Microsoft", "Windows", "Start Menu", "Programs");
    } catch {
      continue; // A redirected desktop may be unavailable.
    }
    for (const title of [name, "Claude 的工作室"]) {
      const file = path.join(dir, title + ".lnk");
      if (!existsSync(file)) continue;
      try {
        const update = shortcutIconUpdate(shell.readShortcutLink(file), process.execPath, icon);
        if (update && !shell.writeShortcutLink(file, "update", update)) console.warn("[icon] 无法更新快捷方式图标");
      } catch {
        // Read-only or invalid shortcuts must not prevent launching Studio.
        console.warn("[icon] 无法读取或更新快捷方式图标");
      }
    }
  }
  return icon;
}
