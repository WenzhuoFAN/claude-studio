import { test } from "node:test";
import assert from "node:assert/strict";
import { ComputerController } from "../src/main/computerController.ts";
import { redactLogImages } from "../../../packages/bridge/src/computerProtocol.ts";

const lead = {runId:"run",turnId:"turn",agentId:"glm"};
const worker = {...lead,agentId:"gemini",taskId:"d1000000000000000"};
const readOnly = {...lead,agentId:"kimi",taskId:"d2000000000000000"};
const scope = (caller, read) => ({name:caller.agentId,conversation:"测试",leadId:lead.agentId,readOnly:read,turnReadOnly:false,permission:"whitelist"});
const observation = {displayId:"1",width:800,height:600,image:{mimeType:"image/jpeg",data:"fixture"},text:"按钮 (15, 20)",front:"test",bounds:{x:0,y:0,width:800,height:600}};

test("all roles use one desktop lease, turn approval, current screenshot, and actual task permissions", async () => {
  const active = new Set([lead.agentId,worker.agentId,readOnly.agentId]);
  const calls = [];
  let approvals = 0;
  const c = new ComputerController({observe:async()=>observation,input:async(action)=>{calls.push(action);}},
    caller=>active.has(caller.agentId) ? scope(caller,caller.agentId===readOnly.agentId) : null,
    async()=>{approvals++;return true;});
  const shot = await c.run(worker,{action:"observe"});
  assert.equal(shot.ok,true);
  assert.equal(shot.image.data,"fixture");
  assert.equal((await c.run(lead,{action:"observe"})).ok,false);
  const snapshotId=shot.text.match(/snapshotId=([\w-]+)/)[1];
  assert.equal((await c.run(worker,{action:"click",snapshotId,x:800,y:1})).ok,false);
  assert.equal((await c.run(worker,{action:"click",snapshotId:"invalid",x:15,y:20})).ok,false);
  assert.equal((await c.run(worker,{action:"click",snapshotId,x:15,y:20})).ok,true);
  assert.equal((await c.run(worker,{action:"click",snapshotId,x:15,y:20})).ok,false);
  assert.equal(calls.length,1);
  assert.equal((await c.run(worker,{action:"release"})).ok,true);
  const leadShot = await c.run(lead,{action:"observe"});
  assert.equal(leadShot.ok,true);
  await c.run(lead,{action:"release"});
  assert.equal((await c.run(readOnly,{action:"observe"})).ok,true);
  assert.equal((await c.run(readOnly,{action:"type",snapshotId,text:"test"})).ok,false);
  active.delete(readOnly.agentId);
  assert.equal((await c.run(worker,{action:"observe"})).ok,true);
  assert.equal(approvals,1);
});

test("a denial is remembered for the turn and cancelled tasks never receive desktop data", async () => {
  let approvals=0, observations=0, active=true;
  const driver={observe:async()=>{observations++;return observation;},input:async()=>{throw new Error("must not execute");}};
  const denied=new ComputerController(driver,()=>scope(lead,false),async()=>{approvals++;return false;});
  assert.equal((await denied.run(lead,{action:"observe"})).ok,false);
  assert.equal((await denied.run(worker,{action:"observe"})).ok,false);
  assert.equal(approvals,1);
  const cancelled=new ComputerController(driver,()=>active?scope(worker,false):null,async()=>{active=false;return true;});
  assert.equal((await cancelled.run(worker,{action:"observe"})).ok,false);
  assert.equal(observations,0);
});

test("the tool history keeps text and usage without persisting screenshot payloads", () => {
  const original = { message: { content: [{ type: "image", mimeType: "image/jpeg", data: "fixture" },
    { type: "text", text: "桌面已观察" }] }, usage: { input_tokens: 12 } };
  const logged = JSON.parse(redactLogImages(JSON.stringify(original)));
  assert.equal(logged.message.content[0].data, "[image omitted]");
  assert.equal(original.message.content[0].data, "fixture");
  assert.deepEqual(logged.usage, original.usage);
  assert.equal(logged.message.content[1].text, "桌面已观察");
});
