import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkWorker, runWorkerTick, workerConfig } from "../worker/editorial-worker.mjs";

const projectHost = "https://example.supabase.co";
const lease = "11111111-1111-4111-8111-111111111111";
const body = { model:"gpt-5.4",store:false,input:[{role:"user",content:"fixture"}],text:{format:{schema:{type:"object"}}} };

async function fixture(t) {
  const spool = await mkdtemp(join(tmpdir(),"cbted-editorial-fixture-"));
  t.after(() => rm(spool,{recursive:true,force:true}));
  return workerConfig({ CBTED_DATABASE_URL:projectHost, CBTED_TEXT_WORKER_KEY:"f".repeat(64),
    CBTED_PUBLISHABLE_KEY:"fixture", OPENAI_API_KEY:"fixture", CBTED_WORKER_SPOOL:spool });
}

test("a disconnected acknowledgement resends the stored reply without repeating the provider request", async t => {
  const config = await fixture(t);
  let providerCalls=0, takes=0, attempts=0;
  const send=async (input,options) => {
    const url=new URL(input);
    const data=JSON.parse(options.body);
    if(url.origin==="https://api.openai.com") {
      providerCalls++;
      assert.equal(url.pathname,"/v1/responses");
      assert.deepEqual(data,body);
      assert.equal(options.headers["x-cbted-worker-key"],undefined);
      return Response.json({id:"provider-proof",status:"completed",output:[{id:"output"}],private_debug:"keep only the reply"});
    }
    assert.equal(url.origin,projectHost);
    assert.equal(options.headers.Authorization,undefined);
    if(data.action==="take") return Response.json({authorized:true,job:++takes===1?{lease,request:body}:null});
    assert.equal(data.lease,lease);
    assert.deepEqual(data.result,{response:{id:"provider-proof",status:"completed",output:[{id:"output"}]}});
    if(++attempts===1) throw Error("Missing acknowledgement");
    return Response.json({authorized:true,accepted:true});
  };
  await assert.rejects(runWorkerTick(config,send),/Missing acknowledgement/);
  assert.deepEqual(await readdir(config.spool),[`${lease}.json`]);
  assert.equal(await runWorkerTick(config,send),false);
  assert.equal(providerCalls,1);
  assert.equal(attempts,2);
  assert.deepEqual(await readdir(config.spool),[]);
});

test("health authenticates the provider and worker without starting a generation", async t => {
  const config=await fixture(t);
  const send=async (input,options) => {
    const url=new URL(input);
    if(url.origin==="https://api.openai.com") {
      assert.equal(url.pathname,"/v1/models/gpt-5.4");
      assert.equal(options.method,undefined);
      return Response.json({id:"gpt-5.4"});
    }
    assert.deepEqual(JSON.parse(options.body),{action:"ping"});
    return Response.json({authorized:true,enabled:false});
  };
  assert.deepEqual(await checkWorker(config,send),{gateway:"verified",provider:"verified",enabled:false});
});

test("an unexpected provider payload cannot turn the text worker into a media or background caller", async t => {
  const config=await fixture(t);
  const send=async (input,options) => {
    assert.equal(new URL(input).origin,projectHost);
    const data=JSON.parse(options.body);
    if(data.action==="take")return Response.json({authorized:true,job:{lease,request:{...body,background:true}}});
    assert.deepEqual(data.result,{error:"invalid_result"});
    return Response.json({authorized:true,accepted:true});
  };
  assert.equal(await runWorkerTick(config,send),true);
});
