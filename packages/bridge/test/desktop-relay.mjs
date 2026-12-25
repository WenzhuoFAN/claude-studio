import { registerHooks } from "node:module";

// Exercise the real desktop API relay without loading Electron, credentials or user settings.
export async function desktopRelay() {
  const url = new URL("../../../apps/desktop/src/main/appserver.ts", import.meta.url);
  const stubs = new Map([
    ["./apikeys", "export const storedKeyEnv = () => ({})"],
    ["./settings", "export const loadSettings = () => ({})"],
    ["../shared/hardrules", 'export const hardRulesPrompt = () => ""'],
  ]);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url.href && stubs.has(specifier)) {
        return { url: "data:text/javascript," + encodeURIComponent(stubs.get(specifier)), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    return await import(url.href);
  } finally {
    hook.deregister();
  }
}
