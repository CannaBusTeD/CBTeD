import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import "./writing-handoff.test.mjs";
import {AGENTS,GATED_KINDS,buildPlan,authorisation,modelInstruction,parseImageSize,reviewPassed,readEarlyVisualDraft} from "../supabase/functions/_shared/production.mjs";
import {isLyricDraft,lyricEvidence,lyricReviewResult} from "../supabase/functions/_shared/lyric-review.mjs";

test("automatic cinematography lessons reach the respective prompt writers", () => {
 const getPrompt = step => modelInstruction(step, "core", "project", "brief", "reviewed artefacts", "instructions");
 const plan = buildPlan({workflow:"song_video",intent:"execute"});
 const still = getPrompt(plan.steps.find(step => step.agent === "visual_prompt_writer"));
 const motion = getPrompt(plan.steps.find(step => step.agent === "motion_prompt_writer"));
 const writing = getPrompt(plan.steps.find(step => step.agent === "writing_author"));
 assert.match(still, /lesson=still-image-prompt/);
 assert.match(still, /camera height, distance and angle/);
 assert.doesNotMatch(still, /lesson=source-still/);
 assert.match(motion, /lesson=source-still/);
 assert.match(motion, /lesson=text-to-video/);
 assert.match(motion, /verified starting image/);
 assert.doesNotMatch(writing, /Cinematography Bible/);
});

test("explanation and planning cannot authorise generation",()=>{
  const plan=buildPlan({workflow:"visual",intent:"plan"});
  assert.equal(plan.steps.filter(s=>s.kind==="image").length,1);
  assert.equal(authorisation({plan,step_key:"visual_generate_1"}).allowed,false);
  assert.equal(buildPlan({workflow:"plan_only",intent:"execute"}).steps.length,0);
});
test("specialist stages preserve sequence and one-at-a-time media generation",()=>{
  const plan=buildPlan({workflow:"song_video",intent:"execute",image_count:3,video_count:2});
  assert.deepEqual(plan.steps.filter(s=>s.kind==="image").map(s=>s.key),["visual_generate_1","visual_generate_2","visual_generate_3"]);
  assert.deepEqual(plan.steps.filter(s=>s.kind==="video").map(s=>s.key),["animation_generate_1","animation_generate_2","animation_assembly"]);
  assert.ok(plan.steps.find(s=>s.key==="visual_generate_2").depends_on.includes("visual_prompt_2"));
  assert.ok(plan.steps.find(s=>s.key==="visual_prompt_2").depends_on.includes("visual_review_1"));
  assert.ok(plan.steps.find(s=>s.key==="animation_storyboard").depends_on.includes("audio_review"));
});
test("explicit approval and verified upstream stage are both required",()=>{
 const plan=buildPlan({workflow:"visual",intent:"execute"});
 assert.match(authorisation({plan,step_key:"visual_generate_1",states:{}}).reason,/Dependency/);
 const states={visual_analysis:"passed",visual_select_tool:"passed",visual_prompt_1:"passed"};
 assert.match(authorisation({plan,step_key:"visual_generate_1",states}).reason,/approval/);
 assert.equal(authorisation({plan,step_key:"visual_generate_1",states,approvals:{visual_generate_1:"revoked"}}).allowed,false);
 assert.equal(authorisation({plan,step_key:"visual_generate_1",states,approvals:{visual_generate_1:"approved"}}).allowed,true);
 assert.equal(authorisation({plan,step_key:"visual_generate_1",states,approvals:{visual_generate_1:"approved"},rules_changed:true}).allowed,false);
});
test("invalid counts and missing stages fail closed",()=>{
 assert.throws(()=>buildPlan({workflow:"visual",image_count:0}),/image_count/);
 assert.throws(()=>buildPlan({workflow:"visual",image_count:51}),/image_count/);
 assert.throws(()=>buildPlan({workflow:"wrong"}),/Unknown/);
 assert.equal(authorisation({plan:buildPlan({workflow:"writing",intent:"execute"}),step_key:"visual_generate_1"}).allowed,false);
});
test("agents never infer AI authorship and instructions carry source",()=>{
 assert.match(AGENTS.language_auditor.role,/Never claim authorship detection is conclusive/);
 const step=buildPlan({workflow:"writing"}).steps[0];
 const prompt=modelInstruction(step,"full rules","avoid X","MY ORIGINAL","none","Critique only");
 assert.match(prompt,/MY ORIGINAL/);
 assert.match(prompt,/Do ONLY the task/);
});

test("each existing-song writing intent has a sealed independent production plan",()=>{
 const expected={
  writing_critique:["writing_critic","language_auditor","writing_reviewer"],
  writing_suggestions:["writing_critic","language_auditor","writing_editor","writing_reviewer"],
  writing_line_edit:["writing_editor","language_auditor","writing_reviewer"],
  writing_rewrite:["writing_critic","writing_editor","language_auditor","writing_synthesizer","writing_proofreader","writing_reviewer"]
 };
 for(const [workflow,agents] of Object.entries(expected)){
  const plan=buildPlan({workflow,intent:"execute"});
  assert.deepEqual(plan.steps.map(x=>x.agent),agents);
  assert.ok(plan.steps.every(x=>x.studio==="writing"&&x.kind==="text"));
  assert.ok(plan.steps.every((x,i)=>i===0?x.depends_on.length===0:x.depends_on.includes(plan.steps[i-1].key)));
 }
});
test("critique and suggestions never generate or rewrite full lyrics",()=>{
 for(const workflow of ["writing_critique","writing_suggestions"]){
  const agents=buildPlan({workflow}).steps.map(x=>x.agent);
  assert.ok(!agents.includes("writing_synthesizer"));
  assert.ok(!agents.includes("writing_author"));
 }
});
test("full editorial rewriting ends with independent reviewer, not an automatic PASS",()=>{
 const plan=buildPlan({workflow:"writing_rewrite",intent:"execute"});
 const last=plan.steps.at(-1);
 assert.equal(last.agent,"writing_reviewer");
 assert.equal(authorisation({plan,step_key:last.key}).allowed,false);
});

test("idea to publish runs every stage in order: idea, writing, storyboard, images, motion, video, audit, publishing",()=>{
 const plan=buildPlan({workflow:"idea_to_publish",intent:"execute",image_count:2,video_count:2});
 const keys=plan.steps.map(s=>s.key);
 assert.deepEqual(keys,[
  "idea_develop","idea_critique","idea_refine",
  "writing_draft","writing_critique","writing_edit","writing_language_audit","writing_rewrite","writing_proofread","writing_review",
  "story_storyboard","visual_analysis","visual_select_tool",
  "visual_prompt_1","visual_generate_1","visual_review_1","visual_prompt_2","visual_generate_2","visual_review_2",
  "animation_storyboard","animation_motion_plan","animation_select_tool",
  "animation_generate_1","animation_review_1","animation_generate_2","animation_review_2","animation_assembly",
  "release_audit","publish_plan","publish_send","publish_verify"
 ]);
 const step=key=>plan.steps.find(s=>s.key===key);
 assert.equal(step("idea_develop").depends_on.length,0);
 assert.deepEqual(step("writing_draft").depends_on,["idea_refine"]);
 assert.equal(step("writing_draft").approval_required,true,"The creator approves the idea before writing starts");
 assert.deepEqual(step("story_storyboard").depends_on,["writing_review"]);
 assert.deepEqual(step("visual_analysis").depends_on,["story_storyboard"]);
 assert.deepEqual(step("animation_storyboard").depends_on,["visual_review_2"]);
 assert.ok(!keys.some(k=>k.startsWith("audio_")),"This workflow does not generate music");
 assert.deepEqual(step("publish_plan").depends_on,["release_audit"]);
 assert.equal(step("publish_send").kind,"publish");
 assert.equal(step("publish_send").approval_required,true);
 assert.equal(plan.steps.filter(s=>s.kind==="publish").length,1,"Exactly one public action");
 assert.equal(plan.steps.at(-1).key,"publish_verify");
});
test("existing workflows never gain idea or publishing stages",()=>{
 for(const workflow of ["writing","writing_critique","writing_suggestions","writing_line_edit","writing_rewrite","visual","animation","song_video"]){
  const keys=buildPlan({workflow,intent:"execute",image_count:2,video_count:2}).steps.map(s=>s.key);
  assert.ok(!keys.some(k=>k.startsWith("idea_")||k.startsWith("publish_")||k==="story_storyboard"),workflow);
 }
 assert.equal(buildPlan({workflow:"song_video"}).steps[0].key,"writing_draft");
 assert.equal(buildPlan({workflow:"song_video"}).steps[0].approval_required,false);
});
test("every media and publishing stage in every workflow needs its own approval",()=>{
 assert.deepEqual([...GATED_KINDS],["image","video","audio","publish"]);
 for(const workflow of ["writing","writing_critique","writing_suggestions","writing_line_edit","writing_rewrite","visual","animation","song_video","idea_to_publish"]){
  for(const s of buildPlan({workflow,intent:"execute",image_count:3,video_count:3}).steps){
   if(GATED_KINDS.includes(s.kind))assert.equal(s.approval_required,true,workflow+" "+s.key);
  }
 }
});
test("nothing is published without explicit approval, and revoking stops it",()=>{
 const plan=buildPlan({workflow:"idea_to_publish",intent:"execute"});
 const states=Object.fromEntries(plan.steps.map(s=>[s.key,"passed"]));
 states.publish_send="pending";states.publish_verify="pending";
 assert.match(authorisation({plan,step_key:"publish_send",states}).reason,/approval/);
 assert.equal(authorisation({plan,step_key:"publish_send",states,approvals:{publish_send:"revoked"}}).allowed,false);
 assert.equal(authorisation({plan,step_key:"publish_send",states,approvals:{publish_send:"approved"}}).allowed,true);
 assert.match(authorisation({plan,step_key:"publish_verify",states}).reason,/Dependency/);
 assert.equal(authorisation({plan:buildPlan({workflow:"idea_to_publish",intent:"plan"}),step_key:"publish_send",states,approvals:{publish_send:"approved"}}).allowed,false);
});
test("writing cannot start in idea to publish until the idea is approved",()=>{
 const plan=buildPlan({workflow:"idea_to_publish",intent:"execute"});
 const states={idea_develop:"passed",idea_critique:"passed",idea_refine:"passed"};
 assert.match(authorisation({plan,step_key:"writing_draft",states}).reason,/approval/);
 assert.equal(authorisation({plan,step_key:"writing_draft",states,approvals:{writing_draft:"approved"}}).allowed,true);
});
test("image size check accepts valid sizes and rejects bad ones",()=>{
 assert.deepEqual(parseImageSize("1536x864"),{width:1536,height:864});
 assert.deepEqual(parseImageSize("1024x1024"),{width:1024,height:1024});
 for(const bad of ["","abc","1536x865","4000x1000","3840x1000","x864","1536 x 864",undefined,null])
  assert.throws(()=>parseImageSize(bad),/WIDTHxHEIGHT/,String(bad));
});
test("a review passes only on an explicit PASS verdict",()=>{
 for(const ok of ["VERDICT: PASS","VERDICT: PASS\nAll checks met","\n  verdict:pass - fine"])assert.equal(reviewPassed(ok),true,ok);
 for(const no of ["VERDICT: REPAIR","**VERDICT: PASS**","VERDICT: PASSED","I think VERDICT: PASS","",null,undefined])assert.equal(reviewPassed(no),false,String(no));
});

const crowdedLyric = `[Verse 1]
The bowl caught the light.
The bowl slipped against your apron.
Rain marked the apron.

[Chorus]
Leave the porch light on.

[Verse 2]
The bowl broke on the step.

[Chorus]
[Softly]
Leave the porch light on.`;

const clearLyricChecks = {
 word_repetition:{status:"clear",finding:'“The bowl” identifies what fell. “Leave the porch light on” is the refrain.'},
 image_repetition:{status:"clear",finding:"The slip and break are one action, followed by the porch-light refrain."},
 sung_flow:{status:"clear",finding:"Each line has room for one breath."},
 register:{status:"clear",finding:"The action can be understood on the first listen."}
};

test("lyric evidence notices clustered words and older usage without counting an exact chorus hook",()=>{
 const evidence=lyricEvidence(crowdedLyric,["Blue apron and a fork","An apron in the yard"]);
 assert.deepEqual(evidence.repeated_words.find(entry=>entry.word==="bowl"),{word:"bowl",uses:3,lines:[2,3,10]});
 assert.ok(!evidence.repeated_words.some(entry=>entry.word==="porch"));
 assert.deepEqual(evidence.earlier_lyric_word_use,[{word:"apron",earlier_lyrics:2}]);
 assert.equal(lyricEvidence(crowdedLyric,null).earlier_lyrics_examined,null);
 assert.equal(isLyricDraft("writing",null,crowdedLyric),true);
 assert.equal(isLyricDraft("writing_rewrite","story","A short story about a singer."),false);
 assert.throws(()=>lyricReviewResult({verdict:"PASS",findings:"Looks good",lyric_checks:{}}),/lacks evidence/);
});

test("automatic lyric review records repairs, reopens revision and passes the exact clean draft",async t=>{
 const origin="https://studio-test.invalid";
 const owner="10000000-0000-4000-8000-000000000001";
 const project="10000000-0000-4000-8000-000000000002";
 const runId="10000000-0000-4000-8000-000000000003";
 const source="10000000-0000-4000-8000-000000000004";
 const sourceVersion="10000000-0000-4000-8000-000000000005";
 const env={SUPABASE_URL:origin,SUPABASE_PUBLISHABLE_KEY:"mock",OPENAI_API_KEY:"mock",CBTED_TEXT_MODEL:"mock",CBTED_ALLOW_PAID_GENERATION:"true",CBTED_MAX_PAID_STEPS_PER_RUN:"30"};
 const previousDeno=globalThis.Deno;
 let handler;
 globalThis.Deno={env:{get:key=>env[key]},serve:callback=>{handler=callback;}};
 t.after(()=>{globalThis.Deno=previousDeno;});

 const run={id:runId,project_id:project,source_version_id:sourceVersion,workflow:"song_video",intent:"execute",status:"running",instructions:"Develop this song."};
 const plan=buildPlan({workflow:run.workflow,intent:run.intent});
 const writingOutputs={
  writing_draft:crowdedLyric,
  writing_critique:"The opening repeats the same object before the lyric reaches the step.",
  writing_edit:"Name the bowl once, at the moment of impact.",
  writing_language_audit:"Vary the line openings and keep the final phrase in ordinary speech.",
  writing_rewrite:crowdedLyric,
  writing_proofread:crowdedLyric
 };
 const steps=plan.steps.map(({key,sequence,...step})=>({
  ...step,step_key:key,sequence_index:sequence,status:sequence<7?"passed":"pending",attempt_number:0,
  ...(writingOutputs[key]?{output_text:writingOutputs[key]}:{})
 }));
 let attempts=[];
 const passingRead={verdict:"PASS",score:9,findings:"Review complete.",lyric_checks:clearLyricChecks};
 let modelReply={verdict:"PASS",score:8,findings:"Review complete.",lyric_checks:{...clearLyricChecks,
   word_repetition:{status:"repair",finding:'“The bowl caught the light”, “The bowl slipped against your apron” and “The bowl broke on the step” repeat the object before the break. Name it once at impact.'}}};
 const prompts=[];
 const operations=[];
 t.mock.method(globalThis,"fetch",async (input,options)=>{
  const url=new URL(input);
  const path=url.pathname.split("/").pop();
  if(url.host==="api.openai.com"){
   const body=JSON.parse(options.body);
   prompts.push({schema:body.text.format.schema,text:body.input[0].content[0].text});
   const response=modelReply.score===8 && /Act as the independent writer/.test(prompts.at(-1).text)?passingRead:modelReply;
   return Response.json({id:"mock-review",status:"completed",output:[{content:[{type:"output_text",text:JSON.stringify(response)}]}]});
  }
  assert.equal(url.origin,origin);
  if(path==="user")return Response.json({id:owner});
  if(path==="production_runs")return Response.json([run]);
  if(path==="production_steps")return Response.json(steps);
  if(path==="production_approvals" || path==="project_rules")return Response.json([]);
  if(path==="production_step_attempts"){
   const key=url.searchParams.get("step_key");
   return Response.json(key?attempts.filter(item=>key==="eq."+item.step_key):attempts);
  }
  if(path==="source_versions")return Response.json([{id:sourceVersion,source_id:source,source:{source_kind:"song"}}]);
  if(path==="sources"){
   assert.equal(url.searchParams.get("project.owner_id"),"eq."+owner);
   assert.equal(url.searchParams.get("id"),"neq."+source);
   return Response.json([
    {id:"older-a",project:{owner_id:owner},versions:[{content:"That blue apron"}]},
    {id:"older-b",project:{owner_id:owner},versions:[{content:"An apron on the peg"}]},
    {id:"outside",project:{owner_id:"different-owner"},versions:[{content:"Foreign manuscript"}]}
   ]);
  }
  if(path==="cbted-mcp")return Response.json({result:{structuredContent:{documents:["core/CBTeD_Workflow.md","writing/Writing_Studio.md","writing/Lyric_Master.md"].map(path=>({path,sha:"mock",content:"Test rules"}))}}});
  assert.ok(path.startsWith("cbted_"),url.href);
  const body=JSON.parse(options.body);
  operations.push({path,body});
  return Response.json({creative_revision_reopened:path==="cbted_finish_production_step" && body.p_result==="failed"});

 });
 // The deploy runner can have a Node version without native .ts imports.
 const entrypoint=new URL("../supabase/functions/cbted-orchestrator/index.ts",import.meta.url);
 const shared=new URL("../_shared/",entrypoint);
 const script=readFileSync(entrypoint,"utf8").replaceAll('from "../_shared/', 'from "'+shared.href);
 await import("data:text/javascript;base64,"+Buffer.from(script).toString("base64"));
 const execute=()=>handler(new Request(origin+"/functions/v1/cbted-orchestrator/execute-next",{
  method:"POST",headers:{authorization:"Bearer mock-user"},body:JSON.stringify({run_id:runId})
 }));

 const author=steps.find(step=>step.step_key==="writing_draft");
 const reviewReply=modelReply;
 author.status="pending";
 modelReply={status:"complete",artifact:crowdedLyric,reason:""};
 assert.equal((await (await execute()).json()).step,"writing_draft");
 assert.match(prompts.at(-1).text,/"word":"apron","earlier_lyrics":2/);
 assert.match(prompts.at(-1).text,/Read the whole draft through in natural sung phrases/);
 author.status="passed";
 modelReply=reviewReply;
 operations.length=0;
 prompts.length=0;

 const repaired=await (await execute()).json();
 assert.equal(repaired.revision_cycle_reopened,true,JSON.stringify(repaired));
 assert.deepEqual(operations.map(operation=>operation.path),["cbted_claim_production_step","cbted_finish_production_step"]);
 const failure=operations[1].body;
 assert.equal(failure.p_result,"failed");
 assert.match(failure.p_text,/^VERDICT: REPAIR\n[\s\S]*Name it once at impact/);
 assert.equal(failure.p_evidence.lyric_checks.word_repetition.status,"repair");
 assert.equal(failure.p_evidence.editorial_reviews.critic_lyric_checks.word_repetition.status,"repair");
 assert.equal(failure.p_evidence.editorial_reviews.editor_lyric_checks,null);
 assert.equal(prompts.length,2);
 assert.match(prompts[0].text,/Act as the independent writer/);
 assert.match(prompts[1].text,/Act as the independent critic/);
 assert.ok(prompts[1].text.includes(crowdedLyric));

 assert.deepEqual(prompts[0].schema.properties.lyric_checks.required,Object.keys(clearLyricChecks));
 assert.ok(prompts[0].text.includes(crowdedLyric));
 assert.match(prompts[0].text,/"word":"bowl","uses":3/);
 assert.match(prompts[0].text,/"earlier_lyrics_examined":2/);
 assert.doesNotMatch(prompts[0].text,/Foreign manuscript|That blue apron/);

 const reviewStep=steps.find(step=>step.step_key==="writing_review");
 const proofStep=steps.find(step=>step.step_key==="writing_proofread");
 attempts=[
  {step_key:"writing_review",recorded_at:"2026-08-01T10:00:00Z",attempt_number:1,output_text:failure.p_text,evidence:failure.p_evidence},
  {step_key:"writing_proofread",recorded_at:"2026-08-01T10:00:00Z",status:"passed",output_text:crowdedLyric}
 ];
 reviewStep.attempt_number=1;
 operations.length=0;
 const rewrite=steps.find(step=>step.step_key==="writing_draft");
 rewrite.status="pending";
 rewrite.evidence={creative_revision:{number:1,reviewer:"critic",artifact:crowdedLyric,findings:failure.p_text}};
 proofStep.status="pending";
 const cleanLyric=`[Verse]\nIt slipped while you were turning.\nThe bowl broke on the step.\n\n[Chorus]\nLeave the porch light on.`;
 modelReply={status:"complete",artifact:cleanLyric,reason:""};
 assert.equal((await (await execute()).json()).step,"writing_draft");
 assert.ok(prompts.at(-1).text.includes(crowdedLyric));
 assert.match(prompts.at(-1).text,/Name it once at impact/);

 operations.length=0;
 rewrite.status="passed";
 proofStep.status="passed";
 proofStep.output_text=cleanLyric;
 modelReply=passingRead;
 assert.equal((await (await execute()).json()).review_failed,false);
 assert.equal(operations[1].body.p_result,"passed");
 assert.deepEqual(Object.values(operations[1].body.p_evidence.editorial_consensus.receipts).map(read=>read.score),[9,9,9]);
 assert.ok(prompts.at(-1).text.includes(cleanLyric));

 operations.length=0;
 const previousPromptCount=prompts.length;
 reviewStep.attempt_number=2;
 proofStep.output_text=crowdedLyric;
 attempts=[
  ...attempts,
  {step_key:"writing_review",recorded_at:"2026-08-01T09:00:00Z",attempt_number:0,output_text:"VERDICT: REPAIR\nEarlier general feedback."},
  {step_key:"writing_proofread",recorded_at:"2026-08-01T09:00:00Z",status:"passed",output_text:crowdedLyric}
 ];
 modelReply=reviewReply;
 const repeat=await (await execute()).json();
 assert.equal(repeat.revision_cycle_reopened,true);
 assert.equal(operations.at(-1).body.p_result,"failed");
 assert.equal(prompts.length,previousPromptCount+2,"The editor does not review a version rejected by the critic");
});

test("drafts a visual brief with the idea and carries it to the reviewed shot",async t=>{
 const origin="https://visual-test.invalid";
 const owner="20000000-0000-4000-8000-000000000001";
 const project="20000000-0000-4000-8000-000000000002";
 const runId="20000000-0000-4000-8000-000000000003";
 const sourceVersion="20000000-0000-4000-8000-000000000004";
 const env={SUPABASE_URL:origin,SUPABASE_PUBLISHABLE_KEY:"mock",OPENAI_API_KEY:"mock",CBTED_TEXT_MODEL:"mock",
  CBTED_WRITING_API_OWNER_ID:owner,CBTED_MAX_PAID_STEPS_PER_RUN:"30"};
 const previousDeno=globalThis.Deno;
 let handler;
 globalThis.Deno={env:{get:key=>env[key]},serve:callback=>{handler=callback;}};
 t.after(()=>{globalThis.Deno=previousDeno;});

 const run={id:runId,project_id:project,source_version_id:sourceVersion,workflow:"idea_to_publish",
  intent:"execute",status:"running",instructions:"A person hears a voice from across the valley."};
 const plan=buildPlan({workflow:run.workflow,intent:run.intent});
 const steps=plan.steps.map(({key,sequence,...step})=>({
  ...step,step_key:key,sequence_index:sequence,status:"pending",attempt_number:0,project_id:project,run_id:runId
 }));
 const idea=steps[0];
 const draft="Frame the lone figure from behind in a wide shot, with low mist filling the valley.";
 const concept="A woman has to decide whether to answer.";
 const story="Storyboard moment #1 — a distant figure turns before answering.";
 let reply={status:"complete",artifact:concept,reason:"",visual_draft:draft};
 let supplyVisualRules=true;
 const requests=[];
 const modelRequests=[];
 t.mock.method(globalThis,"fetch",async (input,options)=>{
  const url=new URL(input);
  const name=url.pathname.split("/").pop();
  if(url.host==="api.openai.com"){
   assert.equal(name,"responses");
   modelRequests.push(JSON.parse(options.body));
   return Response.json({id:"mock-text",status:"completed",output:[{content:[{type:"output_text",text:JSON.stringify(reply)}]}]});
  }
  assert.equal(url.origin,origin);
  if(name==="user")return Response.json({id:owner});
  if(name==="production_runs")return Response.json([run]);
  if(name==="production_steps")return Response.json(steps);
  if(["production_approvals","production_step_attempts","project_rules"].includes(name))return Response.json([]);
  if(name==="source_versions")return Response.json([{id:sourceVersion,content:"She nearly calls out."}]);
  if(name==="cbted-mcp"){
   const {studio}=JSON.parse(options.body).params.arguments;
   const documents=["core/CBTeD_Workflow.md"];
   if(studio==="visual" && supplyVisualRules)documents.push("visual/Visual_Studio.md","visual/sources/Image_Generation_Workflow.md","visual/Visual_Studio_Operating_Procedure.md");
   return Response.json({result:{structuredContent:{documents:documents.map(path=>({path,sha:"mock",content:"Test rules"}))}}});
  }
  assert.ok(["cbted_claim_production_step","cbted_finish_production_step"].includes(name),url.href);
  const body=JSON.parse(options.body);
  requests.push({name,body});
  if(name==="cbted_finish_production_step"){
   const step=steps.find(row=>row.step_key===body.p_step);
   Object.assign(step,{status:body.p_result,output_text:body.p_text,evidence:body.p_evidence});
  }
  return Response.json(true);
 });
 const entrypoint=new URL("../supabase/functions/cbted-orchestrator/index.ts",import.meta.url);
 const shared=new URL("../_shared/",entrypoint);
 const script=readFileSync(entrypoint,"utf8").replaceAll('from "../_shared/', 'from "'+shared.href);
 await import("data:text/javascript;base64,"+Buffer.from(script).toString("base64")+"#early-visual");
 const execute=()=>handler(new Request(origin+"/functions/v1/cbted-orchestrator/execute-next",{
  method:"POST",headers:{authorization:"Bearer mock-user"},body:JSON.stringify({run_id:runId})
 }));

 assert.equal((await (await execute()).json()).step,"idea_develop");
 assert.equal(modelRequests.length,1);
 assert.ok(modelRequests[0].text.format.schema.required.includes("visual_draft"));
 assert.match(modelRequests[0].input[0].content[0].text,/provisional picture prompt sketches/);
 assert.equal(idea.output_text,concept);
 assert.deepEqual(idea.evidence.early_visual_draft,{state:"draft",source_version_id:sourceVersion,text:draft});
 assert.deepEqual(requests.map(({body})=>body.p_step),["idea_develop","idea_develop"]);
 assert.equal(steps.find(step=>step.step_key==="visual_prompt_1").status,"pending");
 assert.equal(readEarlyVisualDraft({...run,source_version_id:"new-version"},steps),null);
 assert.equal(readEarlyVisualDraft({...run,project_id:"another-project"},steps),null);

 reply={verdict:"PASS",findings:"The actual developed concept fits the brief."};
 assert.equal((await (await execute()).json()).step,"idea_critique");
 assert.doesNotMatch(modelRequests.at(-1).input[0].content[0].text,/low mist/);
 env.CBTED_ALLOW_PAID_GENERATION="true";
 for(const step of steps.slice(1,steps.findIndex(step=>step.step_key==="visual_prompt_1")))step.status="passed";
 steps.find(step=>step.step_key==="story_storyboard").output_text=story;
 reply={status:"complete",artifact:(story+" ").repeat(5),reason:""};
 assert.equal((await (await execute()).json()).step,"visual_prompt_1");
 const picturePrompt=modelRequests.at(-1).input[0].content[0].text;
 assert.ok(picturePrompt.includes(draft));
 assert.ok(picturePrompt.includes(story));
 assert.match(picturePrompt,/The reviewed sources decide the final standalone prompt/);
 const pending=await (await execute()).json();
 assert.equal(pending.executed,false);
 assert.match(pending.blocked.find(item=>item.step==="visual_generate_1").reason,/approval/);

 supplyVisualRules=false;
 idea.status="pending";
 reply={status:"complete",artifact:concept,reason:""};
 assert.equal((await (await execute()).json()).step,"idea_develop");
 assert.ok(!modelRequests.at(-1).text.format.schema.required.includes("visual_draft"));
 assert.equal(readEarlyVisualDraft(run,steps),null);
});

test("orchestrator uses the shared checks and blocks unbuilt publishing",()=>{
 const src=readFileSync(new URL("../supabase/functions/cbted-orchestrator/index.ts",import.meta.url),"utf8");
 assert.match(src,/parseImageSize\(size\)/);
 assert.match(src,/reviewPassed\(result\.text\)/);
 assert.ok(!src.includes("\\\\d{3,4}")&&!src.includes("\\\\s*PASS"),"No over-escaped regular expressions");
 assert.match(src,/chosen\.kind==="publish"\|\|chosen\.agent==="publish_verifier"/);
 assert.match(src,/Only the publishing service can confirm a post/);
});


test("animation-only workflow accepts an idea and never mandates writing or still images",()=>{
 const plan=buildPlan({workflow:"animation",intent:"execute",video_count:2});
 assert.deepEqual([...new Set(plan.steps.map(s=>s.studio))],["animation","core"]);
 assert.ok(!plan.steps.some(s=>s.studio==="writing"||s.studio==="visual"||s.studio==="audio"));
 assert.deepEqual(plan.steps.filter(s=>s.agent==="video_generator").map(s=>s.key),["animation_generate_1","animation_generate_2"]);
 assert.equal(plan.steps.find(s=>s.key==="animation_generate_1").approval_required,true);
 assert.equal(plan.steps.find(s=>s.key==="animation_generate_2").approval_required,true);
});
