// The macOS helper unpacks into real, isolated app bundles. No installed app is touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { execFileSync } from "node:child_process";
import macSigning from "../../../config/mac-signing.json" with { type: "json" };

test(
  "macOS verifies the next ZIP separately and keeps the ready app across download and validation failures",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-update-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const src = new URL("../src/main/macupdate.ts", import.meta.url);
    const local = path.join(root, "Source.app", "Contents");
    const mock = "export const app={ getPath:(key)=>key==='exe'? " + JSON.stringify(path.join(local, "MacOS", "Studio")) + ":" + JSON.stringify(root) + " };";
    const requirement = `designated => identifier "${macSigning.bundleId}" and certificate root = H"${macSigning.certificateSha1}"`;
    const signing = `import * as real from "node:child_process";
      export const spawn = real.spawn;
      export function execFile(cmd, args, opts, cb) {
        if (cmd !== "/usr/bin/codesign") return real.execFile(cmd, args, opts, cb);
        if (args.includes("--verify") && args.includes("--strict") && args.includes("--all-architectures") && args.at(-1).endsWith("-corrupt.app"))
          return queueMicrotask(() => cb(new Error("signature invalid")));
        const rejected = args[2] === "x86_64" && args.at(-1).endsWith("-wrong.app");
        queueMicrotask(() => cb(null, rejected ? 'designated => cdhash H"1234"' : ${JSON.stringify(requirement)}, ""));
      }`;
    const hook = registerHooks({
      resolve(id, ctx, next) {
        if (ctx.parentURL === src.href && id === "electron") return { url: "data:text/javascript," + encodeURIComponent(mock), shortCircuit: true };
        if (ctx.parentURL === src.href && id === "node:child_process") return { url: "data:text/javascript," + encodeURIComponent(signing), shortCircuit: true };
        return next(id, ctx);
      },
    });
    t.after(() => hook.deregister());
    const { prepareMacUpdate, MacUpdateIdentityError, verifyMacUpdate } = await import(src);
    const build = (dir, version) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "Info.plist"),
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>' + macSigning.bundleId + '</string><key>CFBundleShortVersionString</key><string>' +
          version +
          "</string></dict></plist>",
      );
    };
    build(local, "1.3.50");
    let bytes;
    const archive = (version, name = "Candidate.app") => {
      const bundle = path.join(root, name);
      build(path.join(bundle, "Contents"), version);
      const zip = path.join(root, version + ".zip");
      execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", bundle, zip]);
      bytes = fs.readFileSync(zip);
      return { url: "fixture.zip", sha512: createHash("sha512").update(bytes).digest("base64"), size: bytes.length };
    };
    t.mock.method(globalThis, "fetch", async () => new Response(bytes));
    const prepare = (v, file) => prepareMacUpdate(v, file, () => {});
    const first = await prepare("1.3.51", archive("1.3.51"));
    const plist = path.join(first, "Contents", "Info.plist");
    assert.match(fs.readFileSync(plist, "utf8"), /1\.3\.51/);
    const second = archive("1.3.52");
    const secondBytes = bytes;
    await assert.rejects(prepare("1.3.52", { ...second, sha512: "mismatch" }), /sha512/);
    assert.match(fs.readFileSync(plist, "utf8"), /1\.3\.51/);
    await assert.rejects(prepare("1.3.53", second), /1\.3\.53/);
    await assert.rejects(prepare("1.3.53", archive("1.3.53", "Candidate-wrong.app")), (e) => e instanceof MacUpdateIdentityError && /签名身份.*x86_64/.test(e.message));
    assert.match(fs.readFileSync(plist, "utf8"), /1\.3\.51/);
    bytes = secondBytes;
    const latest = await prepare("1.3.52", second);
    await verifyMacUpdate(latest, "1.3.52");
    await assert.rejects(verifyMacUpdate(latest, "1.3.53"), /版本/);
    const corrupt = path.join(root, "Candidate-corrupt.app");
    build(path.join(corrupt, "Contents"), "1.3.52");
    await assert.rejects(verifyMacUpdate(corrupt, "1.3.52"), /signature invalid/);
    assert.match(fs.readFileSync(path.join(latest, "Contents", "Info.plist"), "utf8"), /1\.3\.52/);
    assert.equal(fs.existsSync(first), false);
    assert.equal(fs.readdirSync(path.join(root, "update")).filter((x) => x.startsWith("stage-")).length, 1);
  },
);
