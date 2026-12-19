// Electron-builder signing hook. Release CI requires the established signing identity.
// Ad-hoc signing is available for local development builds.
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { bundleId, certificateSha1 } = require("../../../config/mac-signing.json");

module.exports = async function sign(opts) {
  const hash = process.env.MAC_SIGN_HASH;
  const keychain = process.env.MAC_SIGN_KEYCHAIN;
  if (process.env.MAC_REQUIRE_RELEASE_SIGNING === "1" && hash?.toLowerCase() !== certificateSha1) {
    throw new Error("The established macOS release signing certificate is required");
  }
  const who = hash ? ["--sign", hash, ...(keychain ? ["--keychain", keychain] : [])] : ["--sign", "-"];
  // Sign the Electron frameworks first. The native helper needs its own
  // fixed identifier: a later deep signature could replace it.
  const helper = path.join(opts.app, "Contents", "MacOS", "studio-computer-helper");
  const source = path.join(opts.app, "Contents", "Resources", "config", "computer", "macos.m");
  execFileSync("/usr/bin/clang", ["-fobjc-arc", "-arch", "arm64", "-arch", "x86_64", "-framework", "AppKit", "-framework", "ApplicationServices", source, "-o", helper], { stdio: "inherit" });
  execFileSync("codesign", ["--force", "--deep", ...who, opts.app], { stdio: "inherit" });
  execFileSync("codesign", ["--force", "--identifier", bundleId + ".computer", ...who, helper], { stdio: "inherit" });
  execFileSync(helper, ["--self-test"], { stdio: "inherit" });
  // Reseal the outer bundle without touching the helper's signature.
  execFileSync("codesign", ["--force", ...who, opts.app], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", "--all-architectures", opts.app], { stdio: "inherit" });
};
