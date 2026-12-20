import { Scheduler } from "../dist/tasks.js";
import { claimFiles } from "../dist/collab.js";
import { stageAfter, stageBefore, review } from "../dist/review.js";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
const job = JSON.parse(process.env.P2_JOB);
const id = process.env.MAO_CONVERSATION_ID;
const gate = Promise.withResolvers();
const send = (what, extra = {}) => process.send({ what, ...extra });
let proposal;
const scheduler = new Scheduler(async (who) => {
  send("started");
  if (job.partial) {
    const stage = await stageBefore(process.env.MAO_PROJECT_DIR);
    writeFileSync(join(stage.cwd, "src/A.ts"), "approved");
    writeFileSync(join(stage.cwd, "src/extra.ts"), "pending");
    proposal = await stageAfter(stage);
  } else if (!job.verify) await gate.promise;
  return { reviewId: proposal?.id, result: { agent: who, status: "completed", ok: true, durationSec: 0, finalAnswer: "ok",
    filesChanged: proposal?.files ?? { added: [], modified: [], deleted: [] }, errors: [], stderrTail: "", exitCode: 0, logFile: "" } };
});
let taskId;
if (job.recover) {
  try {
    taskId = scheduler.redispatch(job.recover, () => {});
  } catch (error) {
    send("declined", { message: error.message });
    await new Promise(() => { process.on("message", () => {}); });
  }
} else taskId = scheduler.submit(job.who ?? "member-" + id, {
  cwd: process.env.MAO_PROJECT_DIR, task: job.task || "update", mode: job.mode ?? "workspace-write", model: job.model,
  writePaths: job.writePaths === null ? undefined : job.writePaths ?? ["src/A.ts"],
});
send("submitted", { taskId });
setTimeout(() => send("state", { job: scheduler.list()[0] }), 100);
process.on("message", (cmd) => {
  if (cmd === "finish") gate.resolve();
  if (cmd === "cancel") scheduler.cancel(taskId, "user cancel");
  if (cmd === "disconnect") scheduler.close(true);
  if (cmd === "claim") claimFiles(["src/A.ts"], "manual").then(result => send("claim", { result }));
  if (cmd === "approveExtra") review(proposal.id, "approve", ["src/extra.ts"]).then(result => send("extra", { result }));
});
await scheduler.wait([taskId]);
if (job.partial) {
  const decision = await review(proposal.id, "approve", ["src/A.ts"]);
  send("partial", { decision });
} else if (job.verify) {
  const token = scheduler.beginVerification([taskId]);
  const dependent = scheduler.submit("tester", { task: "test after review", cwd: process.env.MAO_PROJECT_DIR,
    dependsOn: [taskId], requireVerified: true, writePaths: ["tests"] });
  send("verifying", { token, dependent });
}
else send("done", { job: scheduler.list()[0] });
