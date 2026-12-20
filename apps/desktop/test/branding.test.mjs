import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const name = "Starweave Studio";
const readJson = id => JSON.parse(readFileSync(new URL(id, import.meta.url), "utf8"));

test("the app and installers use the new brand while the signing and update identities stay fixed", () => {
  const pkg = readJson("../package.json");
  const { build } = pkg;
  const signing = readJson("../../../config/mac-signing.json");
  assert.equal(pkg.productName, name);
  assert.equal(build.productName, name);
  assert.equal(build.mac.extendInfo.CFBundleDisplayName, name);
  assert.equal(build.nsis.shortcutName, name);
  assert.equal(pkg.name, "claude-studio");
  assert.equal(build.appId, "io.github.claude-studio");
  assert.equal(signing.bundleId, build.appId);
  assert.equal(signing.certificateSha1, "38aac5d9ab0b22dfe4f61dbf8d06dc762a10b56e");
  assert.deepEqual(build.publish, [{ provider: "github", owner: "WenzhuoFAN", repo: "claude-studio", releaseType: "release" }]);
  assert.match(build.nsis.artifactName, /^StarweaveStudio-Setup-/);
  assert.match(build.mac.artifactName, /^StarweaveStudio-/);
  assert.equal(build.dmg.artifactName, build.mac.artifactName);
  assert.equal(build.nsis.deleteAppDataOnUninstall, false);
});

test("the new display name keeps existing profiles, sessions and tools, and respects isolated runs", async t => {
  const base = mkdtempSync(path.join(tmpdir(), "studio-brand-"));
  const old = path.join(base, "Claude 的工作室");
  const oldEnv = { MAO_USER_DATA: process.env.MAO_USER_DATA, MAO_TOOLS_DIR: process.env.MAO_TOOLS_DIR };
  const electron = "data:text/javascript," + encodeURIComponent(`
    const base = ` + JSON.stringify(base) + `;
    export const app = {
      name: "", isPackaged: false, paths: { appData: base },
      setName(value) { this.name = value },
      getAppPath() { return base },
      getPath(id) { return this.paths[id] ?? this.name },
      setPath(id, value) { this.paths[id] = value },
    };
  `);
  const paths = new URL("../src/main/paths.ts", import.meta.url);
  const hook = registerHooks({
    resolve(id, ctx, next) {
      if (ctx.parentURL?.startsWith(paths.href)) {
        if (id === "electron") return { shortCircuit: true, url: electron };
        if (id.endsWith("bridge/src/locate"))
          return { shortCircuit: true, url: "data:text/javascript,export const findUnix=()=>null, managedClaude=()=>null" };
        if (id.startsWith(".")) return { shortCircuit: true, url: new URL(id + ".ts", ctx.parentURL).href };
      }
      return next(id, ctx);
    },
  });
  t.after(() => {
    hook.deregister();
    for (const [key, value] of Object.entries(oldEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });
  const { app } = await import(electron);
  mkdirSync(path.join(old, "data"), { recursive: true });
  writeFileSync(path.join(old, "data", "settings.json"), '{"profile":"existing"}');
  delete process.env.MAO_USER_DATA;
  const installed = await import(paths);
  assert.equal(app.name, name);
  assert.equal(installed.USER_DIR, old);
  assert.equal(app.getPath("sessionData"), old);
  assert.equal(installed.RUNS, path.join(old, "runs"));
  assert.equal(installed.TOOLS, path.join(old, "tools"));
  assert.equal(readFileSync(path.join(installed.DATA, "settings.json"), "utf8"), '{"profile":"existing"}');

  process.env.MAO_USER_DATA = path.join(base, "isolated");
  const other = await import(paths.href + "?isolated");
  assert.equal(other.USER_DIR, process.env.MAO_USER_DATA);
  assert.equal(other.DATA, path.join(process.env.MAO_USER_DATA, "data"));
  assert.equal(app.getPath("sessionData"), other.USER_DIR);
  assert.equal(process.env.MAO_TOOLS_DIR, other.TOOLS);
});
