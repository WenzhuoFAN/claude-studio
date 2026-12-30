import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { protect, exchangeKey, packetLength, CHUNK } from "../src/main/handoffPackets.ts";
import { forTarget, estimateRestore, fitsProjectPath } from "../src/main/devicePackage.ts";

function sample() {
  const source = exchangeKey(), target = exchangeKey();
  const raw = randomBytes(939);
  const job = { id: randomUUID(), projectId: randomUUID(), revision: 1, source: "sender", target: "receiver",
    sourceKey: source.publicKey, targetKey: target.publicKey, platform: "darwin", arch: "arm64",
    sha256: createHash("sha256").update(raw).digest("hex"), bytes: CHUNK + raw.length };
  return { source, target, raw, job };
}

test("both devices authenticate every part against its offer and ordinal, including retries", () => {
  const { source, target, raw, job } = sample();
  const a = protect(job, source.privateKey, "send"), b = protect(job, target.privateKey, "receive");
  const packet = a.seal(1, raw);
  assert.equal(packet.length, raw.length + 28);
  assert.equal(packetLength(job.bytes, 0), CHUNK);
  assert.equal(packetLength(job.bytes, 1), raw.length);
  assert.throws(() => packetLength(job.bytes, 2));
  assert.deepEqual(b.open(1, packet), raw);
  const retry = a.seal(1, raw);
  assert.notDeepEqual(retry, packet);
  assert.deepEqual(b.open(1, retry), raw);
  assert.throws(() => b.open(0, packet));
  const bad = Buffer.from(packet);
  bad[88] ^= 42;
  assert.throws(() => b.open(1, bad));
  assert.throws(() => b.open(1, packet.subarray(0, 17)));
  for (const patch of [{ id: randomUUID() }, { sha256: "a".repeat(64) }, { target: "other" }, { revision: 2 }, { arch: "x64" }])
    assert.throws(() => protect({ ...job, ...patch }, target.privateKey, "receive").open(1, packet));
  assert.throws(() => protect(job, exchangeKey().privateKey, "receive"));
  assert.throws(() => protect({ ...job, targetKey: "" }, source.privateKey, "send"));
  a.destroy();
  b.destroy();
});

const mac = { platform: "darwin", arch: "arm64", git: true };
const windows = { platform: "win32", arch: "x64", git: true };
const scan = () => ({
  files: ["package.json", "src/app.ts", "assets/book.pdf", "build/Release/plugin.node", "config.plist",
    "Demo.xcodeproj/project.pbxproj", "Cargo.lock", "bin/darwin-arm64/helper", "native/foo.dylib"].map(path => ({ path, size: 233, mode: 0o755 }))
    .concat([{ path: "current", size: 0, link: "src/app.ts", mode: 0o644 }]),
  git: { bytes: 512 }, repos: [], optional: [{ path: "node_modules/", size: 700, secret: false }],
  candidates: new Map([["node_modules/", []]]), excluded: [], warnings: [],
});

test("cross-OS packaging keeps sources and lockfiles, surfaces links and rebuilds, and never silently loses a native asset", () => {
  const code = forTarget(scan(), mac, windows);
  assert.deepEqual(code.files.map(f => f.path), ["package.json", "src/app.ts", "assets/book.pdf", "config.plist", "Demo.xcodeproj/project.pbxproj", "Cargo.lock"]);
  assert.ok(code.files.every(f => f.mode === 0o644));
  assert.ok(code.warnings.some(w => w.includes("Xcode")));
  assert.ok(code.warnings.some(w => w.includes("符号链接")));
  assert.ok(code.optional.some(f => f.path === "native/foo.dylib"));
  for (const p of ["bin/darwin-arm64/helper", "build/Release/plugin.node"]) assert.ok(code.candidates.has(p));
  assert.throws(() => forTarget(scan(), mac, { ...windows, git: false }), /Git/);
  const same = forTarget(scan(), mac, mac);
  assert.equal(same.files.length, scan().files.length);
  const intel = forTarget(scan(), mac, { ...mac, arch: "x64" });
  assert.ok(intel.files.find(f => f.link));
  assert.ok(intel.files.find(f => f.mode === 0o755));
  assert.ok(!intel.files.find(f => f.path.endsWith(".node")));
  assert.ok(intel.warnings.some(w => w.includes("arm64") && w.includes("x64")));
  const conflict = scan();
  conflict.files.push({ path: "src/App.ts", mode: 0o644, size: 1 });
  assert.throws(() => forTarget(conflict, mac, windows), /重复|大小写/);
});

test("preflight counts the staging space for Git, histories and attachments on the correct volumes", () => {
  const result = estimateRestore([
    { path: "runs/1/events.jsonl", size: 12 }, { path: "attachments/1/a.bundle", size: 112 },
    { path: "repo.bundle", size: 9000 }, { path: "code/main.py", size: 300 }, { path: "code/requirements.txt", size: 32 },
  ], "win32");
  assert.equal(result.workBytes, 3 * 9000 + 332 + 8192);
  assert.equal(result.localBytes, 36 + 112 + 8192);
  assert.equal(result.attachments, 1);
  assert.equal(result.longestPath, "requirements.txt".length);
  assert.deepEqual(result.tools, ["python"]);
  assert.equal(result.git, true);
});

test("a multi-platform project retains the target build, platform-specific source code and 3D models", () => {
  const tree = scan();
  const added = ["prebuilds/win32-x64/main.node", "vendor/darwin-arm64/header.h", "bin/linux-x64/helper.js",
    "prebuilds/win32-arm64/main.node", "art/house.obj", "src/win32-x64/package-lock.json"];
  tree.files.push(...added.map(path => ({ path, size: 10, mode: 0o644 })));
  const result = forTarget(tree, mac, windows);
  for (const path of added) assert.equal(result.files.some(f => f.path === path), path !== "prebuilds/win32-arm64/main.node", path);
});

test("a source path too long for even a drive-root Windows restore is identified on the sending Mac", () => {
  const tree = scan();
  const path = "source/" + "module/".repeat(36) + "history.ts";
  tree.files.push({ path, mode: 0o644, size: 1 });
  assert.throws(() => forTarget(tree, mac, windows), /路径过长.*history\.ts/);
  assert.ok(forTarget(tree, mac, mac).files.some(f => f.path === path));
});

test("destination checks cover the temporary directory, drive-root boundary and the target's path units", () => {
  assert.equal(fitsProjectPath("win32", 230), true);
  assert.equal(fitsProjectPath("win32", 231), false);
  assert.equal(fitsProjectPath("win32", 198, "C:\\Starweave\\项目"), true);
  assert.equal(fitsProjectPath("win32", 198, "C:\\Users\\Example\\Documents\\Starweave\\项目"), false);
  const files = [{ path: "code/文档/项目.txt", size: 1 }];
  assert.equal(estimateRestore(files, "darwin").longestPath, Buffer.byteLength("文档/项目.txt"));
  assert.equal(estimateRestore(files, "win32").longestPath, "文档/项目.txt".length);
});
