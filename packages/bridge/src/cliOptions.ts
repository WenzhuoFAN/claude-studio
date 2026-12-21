import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Help/config checks need neither the project nor the desktop relay. */
export function probeEnv(cwd: string) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("MAO_")) delete env[key];
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.OLDPWD;
  delete env.INIT_CWD;
  env.PWD = cwd;
  return env;
}

/** Inspect help once per executable revision. Older builds or failed probes
 * keep the original launch. Antigravity prints its help on stderr. */
function supports(option: RegExp) {
  let probe: { key: string; result: Promise<boolean> } | undefined;
  return (exe: string): Promise<boolean> => {
    let key: string | undefined;
    try {
      const file = statSync(exe);
      key = JSON.stringify([exe, file.mtimeMs, file.size]);
    } catch {
      /* A command on PATH can still be probed. */
    }
    if (key && probe?.key === key) return probe.result;
    let cwd: string | undefined;
    const result = new Promise<boolean>((resolve) => {
      cwd = mkdtempSync(path.join(os.tmpdir(), "studio-cli-probe-"));
      execFile(exe, ["--help"], { cwd, env: probeEnv(cwd), encoding: "utf8", windowsHide: true, timeout: 4000 }, (error, out, err) => {
        resolve(!error && option.test(out + "\n" + (err ?? "")));
      });
    })
      .catch(() => false)
      .finally(() => {
        if (cwd)
          try {
            rmSync(cwd, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
      });
    if (key) probe = { key, result };
    return result;
  };
}

export const supportsClaudeSnapshot = supports(/(?:^|\s)--system-prompt-snapshot\b/);
export const supportsAgyNoSlash = supports(/(?:^|\s)--disable-slash-commands\b/);
