import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { buildPlan } from "../supabase/functions/_shared/production.mjs";
import { checkpointedEditorialRequest, EditorialCheckpointSaved, EditorialProviderTimeout, editorialModelTimeRemaining } from "../supabase/functions/_shared/editorial-execution.mjs";

const owner = "00000000-0000-4000-8000-000000000001";
const project = "00000000-0000-4000-8000-000000000002";
const runId = "00000000-0000-4000-8000-000000000003";
const versionId = "00000000-0000-4000-8000-000000000004";
const ideas = "A bus crosses a bridge after the last passenger has got out.";
const lyric = "[Verse 1]\nI stayed till the windows turned black.\nThe bus carried on over the river.\n\n[Refrain]\nOne empty seat was enough.";
const critique = "“One empty seat was enough” gives the refrain a concrete turn. Let the first verse show what changed.";
const successfulRead = (findings, score = 9) => ({
  verdict: "PASS", score, findings,
  lyric_checks: Object.fromEntries(["word_repetition", "image_repetition", "sung_flow", "register"].map(key =>
    [key, { status: "clear", finding: "The tested version meets this criterion." }])),
});
const modelResponse = artifact => Response.json({
  id: "response-fixture", status: "completed",
  output: [{ content: [{ type: "output_text", text: JSON.stringify(typeof artifact === "string" ? { status: "complete", artifact, reason: "" } : artifact) }] }],
});
const env = new Map([
  ["SUPABASE_URL", "https://cbted.test"], ["SUPABASE_ANON_KEY", "fixture-key"],
  ["CBTED_TEXT_MODEL", "fixture-model"], ["OPENAI_API_KEY", "fixture-only"],
  ["CBTED_WRITING_API_OWNER_ID", owner],
]);
const rules = ["core/CBTeD_Workflow.md", "writing/Writing_Studio.md", "writing/Lyric_Master.md"]
  .map(path => ({ path, sha: "fixture", content: "Synthetic rule document for a transport test." }));

async function harness(t, { workflow = "writing", content = null, kind = "idea", outputs = [], checkpointed = false, modernKey = false, externalWorker = null } = {}) {
  const run = {
    id: runId, project_id: project, source_version_id: versionId, workflow,
    intent: "execute", instructions: "NEW SONG / write from the saved ideas", status: "active",
    ...(externalWorker ? { studio_automation: { mode: "automatic", sections:["ideas", "writing"] } } : {}),
  };
  const steps = buildPlan({ workflow, intent: "execute" }).steps.map(step => ({
    project_id: project, run_id: runId, step_key: step.key,
    agent: step.agent, studio: step.studio, kind: step.kind, depends_on: step.depends_on,
    approval_required: step.approval_required, status: "pending", attempt_number: 0,
  }));
  const prompts = [];
  const mutations = [];
  const attempts = [];
  let handler;
  const checkpoints = new Map();
  if(checkpointed){
    env.set("SUPABASE_SERVICE_ROLE_KEY","fixture-service-only");
    if(modernKey)env.set("SUPABASE_SECRET_KEYS",JSON.stringify({default:"sb_secret_fixture_only"}));
    t.after(()=>{
      env.delete("SUPABASE_SERVICE_ROLE_KEY");
      env.delete("SUPABASE_SECRET_KEYS");
    });
  }
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    if (url.origin === "https://api.openai.com" && url.pathname === "/v1/responses") {
      prompts.push(JSON.parse(options.body).input[0].content[0].text);
      assert.ok(outputs.length, "Unexpected provider call");
      return modelResponse(await outputs.shift());
    }
    assert.equal(url.origin, "https://cbted.test", "No live service is allowed in this test");
    switch (url.pathname) {
      case "/auth/v1/user": return Response.json({ id: owner });
      case "/functions/v1/cbted-mcp":
        return Response.json({ result: { structuredContent: { documents: rules } } });
      case "/rest/v1/production_runs": return Response.json([run]);
      case "/rest/v1/production_steps": {
        const key = url.searchParams.get("step_key");
        return Response.json(key ? steps.filter(step => key === "eq." + step.step_key) : steps);
      }
      case "/rest/v1/source_versions":
        assert.equal(url.searchParams.get("id"), "eq." + versionId);
        assert.equal(url.searchParams.get("project_id"), "eq." + project);
        return Response.json([{ id: versionId, content, ideas, source: { source_kind: kind } }]);
      case "/rest/v1/project_rules":
      case "/rest/v1/sources":
      case "/rest/v1/production_approvals": return Response.json([]);
      case "/rest/v1/production_step_attempts": return Response.json(attempts);
      case "/rest/v1/rpc/cbted_external_text_job": {
        const body=JSON.parse(options.body);
        assert.equal(body.p_owner,owner);
        assert.equal(body.p_run,runId);
        if(!externalWorker) return Response.json({state:body.p_action==="offer"?"hosted":"clear"});
        if(body.p_action==="waiting") return Response.json({state:externalWorker.ready?"ready":"waiting",online:true});
        assert.equal(body.p_request.store,false);
        assert.match(body.p_request_key,/^[a-f0-9]{64}$/);
        externalWorker.requests.push(body.p_request);
        return Response.json(externalWorker.ready
          ? {state:"ready",result:{response:await modelResponse(ideas).json()}} : {state:"waiting"});
      }
      case "/rest/v1/rpc/cbted_automatic_text_checkpoint": {
        assert.equal(options.headers.apikey,modernKey ? "sb_secret_fixture_only" : "fixture-service-only");
        assert.equal(options.headers.Authorization,modernKey ? undefined : "Bearer fixture-service-only");
        const body = JSON.parse(options.body);
        const step = steps.find(row => row.step_key === body.p_step);
        assert.equal(body.p_owner, owner);
        assert.equal(body.p_attempt, step.attempt_number);
        assert.equal(step.status, "in_progress");
        let saved = checkpoints.get(step.step_key);
        if(body.p_action === "start"){
          if(!saved?.yielded) {
            saved={replies:{},first_attempt:step.attempt_number};
            checkpoints.set(step.step_key,saved);
          }
          saved.yielded=false;
          return Response.json({accepted:true,replies:saved.replies,first_attempt:saved.first_attempt});
        }
        if(body.p_action === "save") saved.replies[body.p_key]=body.p_value;
        if(body.p_action === "yield"){
          saved.yielded=true;
          step.status="pending";
          step.evidence={...step.evidence,text_continuation:{attempt:body.p_attempt}};
        }
        if(body.p_action === "recover"){
          step.status="pending";
          return Response.json({accepted:true,recovered:true});
        }
        return Response.json({accepted:true});
      }
      case "/rest/v1/rpc/cbted_skip_studio_ideas": {
        const expected = { p_run: runId, p_project: project, p_step: "idea_develop", p_expected_attempt: 0 };
        assert.deepEqual(JSON.parse(options.body), expected);
        mutations.push(expected);
        return Response.json({ section: "ideas", next_step: "writing_draft", source_version_id: versionId });
      }
      case "/rest/v1/rpc/cbted_claim_production_step":
      case "/rest/v1/rpc/cbted_claim_automatic_text": {
        const body = JSON.parse(options.body);
        mutations.push(body);
        const step = steps.find(step => step.step_key === body.p_step);
        assert.equal(step.status, "pending");
        if (url.pathname.endsWith("automatic_text")) assert.equal(body.p_expected_attempt, step.attempt_number);
        step.status = "in_progress";
        step.attempt_number++;
        return Response.json({ status: step.status });
      }
      case "/rest/v1/rpc/cbted_finish_production_step": {
        const body = JSON.parse(options.body);
        mutations.push(body);
        const step = steps.find(step => step.step_key === body.p_step);
        assert.equal(step.status, "in_progress");
        Object.assign(step, { status: body.p_result, output_text: body.p_text, evidence: body.p_evidence });
        if (step.status === "failed") {
          const candidate = body.p_evidence.creative_candidate;
          if (candidate && body.p_text.startsWith("VERDICT: REPAIR") && candidate.number < 10) {
            const writer = steps.find(row => row.step_key === candidate.writer);
            const revision = { number: candidate.number + 1, artifact: candidate.artifact,
              findings: body.p_text, reviewer: body.p_evidence.reviewer };
            for (const row of steps.slice(steps.indexOf(writer), steps.indexOf(step) + 1)) {
              attempts.unshift({ ...row });
              Object.assign(row, { status: "pending", output_text: null, evidence: row === writer ? { creative_revision: revision } : {} });
            }
            return Response.json({ creative_revision_reopened: true });
          }
          run.status = "blocked";
        }
        return Response.json({ status: step.status });
      }
      default: throw Error("Unexpected fixture path: " + url.pathname);
    }
  });
  const previousDeno = globalThis.Deno;
  globalThis.Deno = { env, serve: value => { handler = value; } };
  t.after(() => { globalThis.Deno = previousDeno; });
  const entrypoint = new URL("../supabase/functions/cbted-orchestrator/index.ts", import.meta.url);
  const shared = new URL("../_shared/", entrypoint);
  const script = readFileSync(entrypoint, "utf8").replaceAll('from "../_shared/', 'from "' + shared.href);
  await import("data:text/javascript;base64," + Buffer.from(script + "\n// " + t.name).toString("base64"));
  async function call(action = "execute-next", data = {}) {
    const response = await handler(new Request("https://cbted.test/" + action, {
      method: "POST",
      headers: { Authorization: "Bearer fixture" },
      body: JSON.stringify({ run_id: runId, ...data }),
    }));
    return { status: response.status, body: await response.json() };
  }
  return { call, steps, prompts, mutations, attempts };
}

test("a slow Ideas writer is acknowledged only after its claim and finishes once", async t => {
  const originalTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) =>
    originalTimer(callback, delay === 8000 ? 1 : delay, ...args));
  const background = [];
  const previousEdgeRuntime = globalThis.EdgeRuntime;
  globalThis.EdgeRuntime = { waitUntil: promise => background.push(promise) };
  t.after(() => { globalThis.EdgeRuntime = previousEdgeRuntime; });
  let finishModel;
  const { call, steps, mutations, prompts } = await harness(t, {
    workflow: "idea_to_publish_audio",
    outputs: [new Promise(resolve => { finishModel = resolve; })],
  });
  const accepted = await call("execute-next", { automatic: true });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.body, {
    run_id: runId, executed: false, in_progress: true, step: "idea_develop",
  });
  assert.equal(steps[0].status, "in_progress");
  assert.deepEqual((await call("execute-next", { automatic: true })).body, accepted.body);
  assert.equal(mutations.length, 1);
  assert.equal(prompts.length, 1);
  finishModel(ideas);
  await Promise.all(background);
  assert.equal(steps[0].status, "passed");
  assert.equal(mutations.length, 2);
  assert.equal(prompts.length, 1);
});

test("automatic Ideas waits for the same private worker request and commits its returned artifact", async t => {
  const externalWorker={ready:false,requests:[]};
  const {call,steps,prompts}=await harness(t,{workflow:"idea_to_publish_audio",checkpointed:true,modernKey:true,externalWorker});
  const registered=await call("execute-next",{automatic:true});
  assert.equal(registered.body.text_checkpoint_saved,true);
  assert.equal(steps[0].status,"pending");
  assert.equal(steps[0].attempt_number,1);
  const waiting=await call("execute-next",{automatic:true});
  assert.equal(waiting.body.text_worker_waiting,true);
  assert.equal(steps[0].attempt_number,1);
  assert.equal((await call("status")).body.steps[0].evidence.text_worker,"working");
  externalWorker.ready=true;
  assert.equal((await call("status")).body.steps[0].evidence.text_worker,"ready");
  assert.equal((await call("execute-next",{automatic:true})).body.executed,true);
  assert.equal(steps[0].status,"passed");
  assert.equal(steps[0].output_text,ideas);
  assert.deepEqual(externalWorker.requests,[externalWorker.requests[0],externalWorker.requests[0]]);
  assert.deepEqual(prompts,[]);
});

test("an explicit Ideas skip reaches the owner-scoped database with its exact attempt and calls no model", async t => {
  const { call, prompts, mutations } = await harness(t, { workflow: "idea_to_publish" });
  assert.notEqual((await call("skip-ideas", { project_id: project, step_key: "idea_develop" })).status, 200);
  assert.equal(mutations.length, 0);
  const response = await call("skip-ideas", { project_id: project, step_key: "idea_develop", attempt_number: 0 });
  assert.equal(response.status, 200);
  assert.equal(response.body.receipt.source_version_id, versionId);
  assert.equal(prompts.length, 0);
  assert.equal(mutations.length, 1);
});

test("automatic Ideas resumes its critic from the saved writer assessment with one fresh model call per worker", async t => {
  const pass = successfulRead("The recorded assessment gives exact version evidence.");
  const { call, steps, prompts } = await harness(t, { workflow: "idea_to_publish_audio", checkpointed: true, outputs:[ideas,pass,pass,pass] });
  const next = () => call("execute-next", { automatic: true });
  assert.equal((await next()).body.step, "idea_develop");
  const firstCriticTick=await next();
  assert.equal(firstCriticTick.body.text_checkpoint_saved,true);
  assert.equal(steps[1].status,"pending");
  assert.equal(prompts.length,2);
  assert.equal((await next()).body.step,"idea_critique");
  assert.equal(steps[1].status,"passed");
  assert.equal(prompts.length,3);
  assert.deepEqual(Object.keys(steps[1].evidence.editorial_consensus.receipts),["writer","critic"]);
  assert.equal((await next()).body.step,"idea_refine");
  assert.equal(prompts.length,4);
  assert.deepEqual(Object.keys(steps[2].evidence.editorial_consensus.receipts),["writer","critic","editor"]);
});

test("an old interrupted Ideas claim resumes the same row with no provider dispatch in the recovery request",async t=>{
  const {call,steps,prompts}=await harness(t,{workflow:"idea_to_publish_audio",checkpointed:true,modernKey:true});
  Object.assign(steps[0],{status:"in_progress",attempt_number:1,started_at:"2026-01-01T00:00:00Z"});
  const recovered=await call("execute-next",{automatic:true});
  assert.equal(recovered.body.text_checkpoint_saved,true);
  assert.equal(steps[0].attempt_number,1);
  assert.equal(steps[0].status,"pending");
  assert.equal(prompts.length,0);
});

test("timed-out model checkpoints reduce effort across attempts and reuse only completed replies", async () => {
  const receipts = {};
  const sent = [];
  const body={store:false,model:"fixture",input:"synthetic brief"};
  const persist = async (key,value) => { receipts[key]=value; };
  const timeOut = async (request,signal)=>{
    sent.push(request.reasoning.effort);
    await new Promise(resolve=>setTimeout(resolve,12));
    assert.equal(signal.aborted,true);
    throw signal.reason;
  };
  await assert.rejects(checkpointedEditorialRequest(receipts,persist,timeOut,4)(body),EditorialCheckpointSaved);
  await assert.rejects(checkpointedEditorialRequest(receipts,persist,timeOut,4)(body),EditorialCheckpointSaved);
  assert.deepEqual(sent,["high","medium"]);
  await assert.rejects(checkpointedEditorialRequest(receipts,persist,timeOut,4)(body),EditorialProviderTimeout);
  assert.deepEqual(sent,["high","medium","low"]);
  const finished=await checkpointedEditorialRequest(receipts,persist,async request=>{
    assert.equal(request.store,false);
    assert.equal(request.input,body.input);
    return {id:"fixture",status:"completed",output:[]};
  })(body);
  assert.equal(finished.effort,"low");
  const reused=await checkpointedEditorialRequest(receipts,persist,async()=>assert.fail("Reissued an already completed model call"))(body);
  assert.deepEqual(reused,finished);
});

test("an automatic writing draft resumes with lighter effort after a recorded provider timeout", async t => {
  const { call, steps, attempts, prompts } = await harness(t, { outputs: [lyric], checkpointed: true, modernKey: true });
  const draft=steps.find(step=>step.step_key==="writing_draft");
  draft.attempt_number=2;
  attempts.push({step_key:draft.step_key,attempt_number:2,status:"failed",evidence:{
    reason:"The OpenAI text request timed out again while completing this stage.",
  }});
  assert.equal((await call("execute-next",{automatic:true})).body.step,"writing_draft");
  assert.equal(draft.status,"passed");
  assert.equal(draft.evidence.reasoning_effort,"low");
  assert.ok(prompts[0].includes(ideas));
});

test("automatic scored lyric reviews use the shorter request while whole-stage scoring keeps the standard plan", async () => {
  const receipts = {};
  const seen = [];
  const body = {model:"fixture",store:false,input:"exact manuscript and review rules",max_output_tokens:24_000};
  const persist = async (key,value) => { receipts[key]=value; };
  const send = async (request,signal) => {
    seen.push(request);
    if (request.reasoning.effort === "low") {
      await new Promise(resolve=>setTimeout(resolve,12));
      throw signal.reason;
    }
    return {id:"fixture",status:"completed",output:[]};
  };
  await assert.rejects(checkpointedEditorialRequest(receipts,persist,send,4,undefined,true)(body,true),EditorialCheckpointSaved);
  const review = await checkpointedEditorialRequest(receipts,persist,send,4,undefined,true)(body,true);
  const scorecardBody = {...body,input:"ten rewrite versions and their review records"};
  const scorecard = await checkpointedEditorialRequest(receipts,persist,send,undefined,undefined,true)(scorecardBody,false);
  assert.equal(review.effort,"none");
  assert.equal(scorecard.effort,"high");
  assert.deepEqual(seen.map(req=>[req.reasoning.effort,req.max_output_tokens,req.input,req.store]),[
    ["low",6_000,body.input,false],["none",6_000,body.input,false],["high",24_000,scorecardBody.input,false],
  ]);
});

test("a reused worker reserves time to checkpoint and yields without sending on an almost-expired worker", async () => {
  const booted = 2_000;
  assert.equal(editorialModelTimeRemaining(booted,booted+75_000),50_000);
  assert.equal(editorialModelTimeRemaining(booted,booted+10_000),85_000);
  let sent=0;
  const request=checkpointedEditorialRequest({},async()=>{},async()=>{
    sent++;
    return {id:"provider-response",status:"completed"};
  },()=>editorialModelTimeRemaining(booted,booted+95_000));
  await assert.rejects(request({store:false}),EditorialCheckpointSaved);
  assert.equal(sent,0);
});

test("an ideas-only version commissions a new draft and the critic receives its exact saved text", async t => {
  const { call, steps, prompts } = await harness(t, { outputs: [lyric, successfulRead("The draft keeps the single, clear hook."), successfulRead(critique)] });
  assert.equal((await call()).body.step, "writing_draft");
  assert.match(prompts[0], /"commissioned_original":true/);
  assert.ok(prompts[0].includes(ideas));
  assert.ok(prompts[0].includes("complete first draft"));
  assert.doesNotMatch(prompts[0], /BEGIN EXACT MANUSCRIPT/);
  assert.equal(steps[0].output_text, lyric);
  assert.equal((await call()).body.step, "writing_critique");
  assert.ok(prompts[1].includes("BEGIN EXACT MANUSCRIPT\n" + lyric + "\nEND EXACT MANUSCRIPT"));
  assert.match(steps[1].output_text, /^VERDICT: PASS\b/);
  assert.ok(steps[1].output_text.includes(critique));
  assert.equal(steps[1].evidence.editorial_consensus.receipts.critic.score, 9);
});

test("automatic Writing sends an editor rejection and original draft back through all three folders", async t => {
  const repair = "Replace ‘I stayed till the windows turned black’ with a shorter pickup that leaves a breath.";
  const edited = lyric.replace("I stayed till the windows turned black.", "I stayed till dark.");
  const passed = successfulRead("The words fit the section and leave a breath.");
  const { call, steps, prompts, attempts } = await harness(t, { outputs: [
    lyric, passed, passed, { ...successfulRead(repair, 8), verdict: "REPAIR" }, edited, passed, passed, passed,
  ] });
  const next = () => call("execute-next", { automatic: true });
  assert.equal((await next()).body.step, "writing_draft");
  assert.equal((await next()).body.step, "writing_critique");
  assert.equal((await next()).body.revision_cycle_reopened, true);
  assert.equal(steps[0].status, "pending");
  assert.equal(attempts.find(row => row.step_key === "writing_edit").evidence.creative_candidate.artifact, lyric);
  assert.equal((await next()).body.step, "writing_draft");
  assert.ok(prompts[4].includes(lyric));
  assert.ok(prompts[4].includes(repair));
  assert.equal((await next()).body.step, "writing_critique");
  assert.equal((await next()).body.step, "writing_edit");
  for (const prompt of prompts.slice(5, 8)) assert.ok(prompt.includes(edited));
  const consensus = steps[2].evidence.editorial_consensus;
  assert.equal(consensus.version.number, 1);
  assert.equal(consensus.version.attempt, 2);
  assert.deepEqual(Object.values(consensus.receipts).map(receipt => receipt.score), [9, 9, 9]);
});

test("a provider label fails the draft and leaves the critic pending", async t => {
  const { call, steps, prompts } = await harness(t, { outputs: ["writing_draft_manuscript_v1"] });
  const result = await call();
  assert.equal(result.status, 400);
  assert.match(result.body.error, /actual text/);
  assert.equal(steps[0].status, "failed");
  assert.equal(steps[1].status, "pending");
  assert.equal((await call()).body.executed, false);
  assert.equal(prompts.length, 1);
});

test("a previously passed label cannot start a fresh provider call for the next editor", async t => {
  const { call, steps, prompts, mutations } = await harness(t);
  Object.assign(steps[0], { status: "passed", output_text: lyric });
  Object.assign(steps[1], { status: "passed", output_text: "writing_critique (line-specific)" });
  const result = await call();
  assert.equal(result.status, 400);
  assert.match(result.body.error, /writing critique needs the actual text/);
  assert.equal(prompts.length, 0);
  assert.equal(mutations.length, 0);
});

test("a native writer cannot pass a title or reference as a manuscript", async t => {
  const { call, steps } = await harness(t);
  steps[0].status = "in_progress";
  const result = await call("finish", {
    result: "passed", step_key: "writing_draft", text: "## Manuscript\n[Verse 1]\nwriting_draft_manuscript_v1",
  });
  assert.equal(result.status, 400);
  assert.equal(steps[0].status, "failed");
});

test("an exact existing manuscript still reaches an explicitly scoped critique", async t => {
  const { call, prompts, steps } = await harness(t, {
    workflow: "writing_critique", content: "I stayed until the light changed.", kind: "song", outputs: [critique],
  });
  assert.equal((await call()).body.step, "writing_critique");
  assert.ok(prompts[0].includes("BEGIN EXACT MANUSCRIPT\nI stayed until the light changed.\nEND EXACT MANUSCRIPT"));
  assert.ok(prompts[0].includes(ideas));
  assert.equal(steps[0].status, "passed");
});

test("a native short piece is preserved without a minimum length", async t => {
  const { call, steps } = await harness(t);
  steps[0].status = "in_progress";
  const line = "I stayed until the light changed.";
  const result = await call("finish", { result: "passed", step_key: "writing_draft", text: line });
  assert.equal(result.status, 200);
  assert.equal(steps[0].output_text, line);
});
