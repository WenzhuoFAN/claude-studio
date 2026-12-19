import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

test("the Windows desktop helper loads its native input bridge without sending events", { skip: process.platform !== "win32" }, () => {
  const script = readFileSync(new URL("../../../config/computer/windows.ps1",import.meta.url),"utf8");
  const executable = path.join(process.env.SystemRoot || "C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
  const out = execFileSync(executable,["-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],
    {input:JSON.stringify({action:"self-test"}),encoding:"utf8",windowsHide:true,timeout:30000});
  assert.deepEqual(JSON.parse(out.trim()),{ok:true});
});
