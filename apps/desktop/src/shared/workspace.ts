/** Shared by workspace creation and cross-platform project transfers. */
export function invalidDirectoryName(name: string): boolean {
  return /[\\<>:"|?*\x00-\x1f\ufffd]|[ .]$/.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\s*\.|$)/i.test(name) ||
    /^(?:\.git|git~\d+)$/i.test(name.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, ""));
}

/** The name of an auto-created project must be exactly one portable directory name. */
export function projectFolderError(name: string): string | undefined {
  const folder = name.trim();
  if (!folder) return "项目名称不能为空";
  if (folder.includes("/") || invalidDirectoryName(folder) || new TextEncoder().encode(folder).length > 255)
    return "这个名称不能用作文件夹名，请换一个项目名称或选择已有文件夹";
}
