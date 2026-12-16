const { execFileSync } = require("node:child_process");
const { bundleId, certificateSha1 } = require("../../../config/mac-signing.json");

const app = process.argv[2];
if (!app) throw new Error("Specify the .app bundle to verify");

const expected = `designated => identifier "${bundleId}" and certificate root = H"${certificateSha1}"`;
for (const arch of ["arm64", "x86_64"]) {
  const requirements = execFileSync("/usr/bin/codesign", ["--display", "--arch", arch, "--requirements", "-", app], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!requirements.split(/\r?\n/).includes(expected)) {
    throw new Error(`The ${arch} designated requirement for ${app} differs from the published macOS release identity`);
  }
}
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
