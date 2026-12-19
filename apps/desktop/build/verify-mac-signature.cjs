const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");
const { bundleId, certificateSha1 } = require("../../../config/mac-signing.json");

const app = process.argv[2];
if (!app) throw new Error("Specify the .app bundle to verify");

const helper = path.join(app, "Contents", "MacOS", "studio-computer-helper");
const executables = [[app, bundleId]];
if (process.argv.includes("--computer-helper") || existsSync(helper)) executables.push([helper, bundleId + ".computer"]);
for (const [file, identifier] of executables) {
  const expected = `designated => identifier "${identifier}" and certificate root = H"${certificateSha1}"`;
  for (const arch of ["arm64", "x86_64"]) {
    const requirements = execFileSync("/usr/bin/codesign", ["--display", "--arch", arch, "--requirements", "-", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!requirements.split(/\r?\n/).includes(expected)) {
      throw new Error(`The ${arch} designated requirement for ${file} differs from the macOS release identity`);
    }
  }
}
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--all-architectures", app], { stdio: "inherit" });
