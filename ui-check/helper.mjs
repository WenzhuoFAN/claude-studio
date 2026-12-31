// Runs the real helper for /Applications/ClaudeStudio.app: node helper.mjs "<new app or empty>" <relaunch>
import { registerHooks } from "node:module";
const src = new URL("../apps/desktop/src/main/macupdate.ts", import.meta.url).href;
const exe = process.env.APP + "/Contents/MacOS/Starweave Studio";
const mock = `export const app = { getPath: k => k === "exe" ? ${JSON.stringify(exe)} : "/tmp/studio-data" };`;
registerHooks({ resolve: (id, ctx, next) => ctx.parentURL === src && id === "electron" ? { url: "data:text/javascript," + encodeURIComponent(mock), shortCircuit: true } : next(id, ctx) });
const mac = await import(src);
if (process.argv[2]) mac.spawnMacInstaller(process.argv[2], process.argv[3] === "1");
else console.log("rename started:", mac.renameMacBundle());
