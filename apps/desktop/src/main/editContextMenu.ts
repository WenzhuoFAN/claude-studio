import { Menu, type BrowserWindow } from "electron";

/** Use Chromium's editing commands so right-click paste follows the same input and attachment events as Cmd/Ctrl+V. */
export function installEditContextMenu(window: BrowserWindow) {
  window.webContents.on("context-menu", (_event, params) => {
    if (!params.isEditable) return;
    const flags = params.editFlags;
    Menu.buildFromTemplate([
      { label: "撤销", role: "undo", enabled: flags.canUndo },
      { label: "重做", role: "redo", enabled: flags.canRedo },
      { type: "separator" },
      { label: "剪切", role: "cut", enabled: flags.canCut },
      { label: "复制", role: "copy", enabled: flags.canCopy },
      { label: "粘贴", role: "paste", enabled: flags.canPaste },
      { type: "separator" },
      { label: "全选", role: "selectAll", enabled: flags.canSelectAll },
    ]).popup({
      window,
      frame: params.frame ?? undefined,
      x: params.x,
      y: params.y,
      sourceType: params.menuSourceType,
    });
  });
}
