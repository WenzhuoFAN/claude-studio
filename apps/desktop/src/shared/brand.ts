/** Display name only. Storage, signing, keychain and update identifiers are stable across releases. */
export const APP_NAME = "Starweave Studio";

/**
 * macOS shows an app under its file name (Finder, Dock, System Settings → Privacy) when that differs from the display name.
 * Updates used to keep the file name of the first installation, so a path inside ClaudeStudio.app now belongs in the renamed app.
 */
export const brandedMacPath = (file: string) => file.replace(/\/ClaudeStudio\.app(?=\/|$)/, `/${APP_NAME}.app`);
