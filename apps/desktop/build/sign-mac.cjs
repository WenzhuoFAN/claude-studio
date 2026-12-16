// Electron-builder signing hook. Release CI requires the established signing identity.
// Ad-hoc signing is available for local development builds.
const { execFileSync } = require("node:child_process");
const { certificateSha1 } = require("../../../config/mac-signing.json");

module.exports = async function sign(opts) {
  const hash = process.env.MAC_SIGN_HASH;
  const keychain = process.env.MAC_SIGN_KEYCHAIN;
  if (process.env.MAC_REQUIRE_RELEASE_SIGNING === "1" && hash?.toLowerCase() !== certificateSha1) {
    throw new Error("The established macOS release signing certificate is required");
  }
  const who = hash ? ["--sign", hash, ...(keychain ? ["--keychain", keychain] : [])] : ["--sign", "-"];
  execFileSync("codesign", ["--force", "--deep", ...who, opts.app], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", opts.app], { stdio: "inherit" });
};
