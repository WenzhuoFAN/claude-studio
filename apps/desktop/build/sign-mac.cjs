// Mac signing for electron-builder (mac.sign). With MAC_SIGN_HASH (set by the release workflow from the
// "Claude Studio Code Signing" certificate in the MAC_CERT_P12 secret) every version is signed with the same
// certificate, so macOS keeps the permissions it granted (files, automation, …) across updates. The certificate
// is self-signed: not notarized, Gatekeeper still asks on first open. Without it: ad-hoc, as before.
const { execFileSync } = require("node:child_process");

module.exports = async function sign(opts) {
  const hash = process.env.MAC_SIGN_HASH;
  const keychain = process.env.MAC_SIGN_KEYCHAIN;
  const who = hash ? ["--sign", hash, ...(keychain ? ["--keychain", keychain] : [])] : ["--sign", "-"];
  execFileSync("codesign", ["--force", "--deep", ...who, opts.app], { stdio: "inherit" });
  execFileSync("codesign", ["--verify", "--deep", "--strict", opts.app], { stdio: "inherit" });
};
