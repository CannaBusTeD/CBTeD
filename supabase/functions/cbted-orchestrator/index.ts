// CBTeD authenticated orchestration gateway. GitHub is the code source of truth.
// Native ChatGPT tools cannot be intercepted here. Backend-managed execution IS gated.
import {AGENTS,buildPlan,authorisation,modelInstruction,parseImageSize,reviewPassed,plansEarlyVisualDraft,visualDraftEvidence,readEarlyVisualDraft} from "../_shared/production.mjs";
import {inspectAudio,readReviewAudio} from "../_shared/audio-review.mjs";
import {isLyricDraft,lyricStageDirection,lyricCheckSchema,lyricReviewResult} from "../_shared/lyric-review.mjs";
import {requireWritingArtifact,resolveWritingSource} from "../_shared/writing-handoff.mjs";
import {creativeCandidate,editorialDraftRules,editorialRead,REWRITE_LIMIT,reviewEditorialSection,reviewerPrompt,reviewStageArtifact,reviewWritingCandidate,revisionInput,scoreRewrites} from "../_shared/creative-review.mjs";
import {checkpointedEditorialRequest,EditorialCheckpointSaved,EditorialProviderTimeout,editorialModelTimeRemaining,editorialRequestPlan,managedEditorialStep,ORPHANED_TEXT_AFTER_MS} from "../_shared/editorial-execution.mjs";
const WORKER_STARTED_AT=Date.now();
const ROOT=(Deno.env.get("SUPABASE_URL")||"").replace(/\/$/,"");
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function key(){
 const plain=Deno.env.get("SUPABASE_PUBLISHABLE_KEY")||Deno.env.get("SUPABASE_ANON_KEY");
 if(plain)return plain;
 try{const keys=JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS")||"{}");return Deno.env.get(keys.default)||keys.default||"";}catch{return "";}
}
function workerKey(){
 try {
   const keys=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")||"{}");
   const value=keys.default ?? (Object.keys(keys).length===1 ? Object.values(keys)[0] : null);
   if(typeof value==="string"){
     const resolved=value.startsWith("sb_secret_") ? value : Deno.env.get(value);
     if(resolved?.startsWith("sb_secret_"))return resolved;
   }
 } catch { /* The managed legacy key is available on older deployments. */ }
 return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")||null;
}
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json","cache-control":"no-store","access-control-allow-origin":"*","access-control-allow-headers":"authorization,apikey,content-type","access-control-allow-methods":"POST,GET,OPTIONS"}});
const requiredUUID=(value,label)=>{if(typeof value!=="string"||!UUID.test(value))throw Error("Invalid "+label);return value;};
async function requestJSON(url,headers={},method="GET",body=undefined,signal=undefined){
 const resp=await fetch(url,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal});
 const txt=await resp.text();let payload;try{payload=txt?JSON.parse(txt):{};}catch{throw Error("Remote service returned invalid JSON");}
 if(!resp.ok){
  const endpoint=new URL(url);
  const code=String(payload.error?.code||payload.code||"").replace(/[^a-zA-Z0-9_-]/g,"").slice(0,80);
  throw Error(`Request to ${endpoint.host}${endpoint.pathname} failed (HTTP ${resp.status}${code?", "+code:""})`);
 }
 return payload;
}
async function identity(request){
 const match=/^Bearer ([^\s]+)$/.exec(request.headers.get("authorization")||"");
 if(!match)throw Error("Authentication required");
 if(!ROOT||!key())throw Error("Supabase configuration missing");
 const result=await requestJSON(ROOT+"/auth/v1/user",{apikey:key(),Authorization:"Bearer "+match[1]});
 return {token:match[1],id:requiredUUID(result.id,"account")};
}
const dbHeaders=(token,write=false)=>{
 const secret=token.startsWith("sb_secret_");
 return {
   apikey:secret || token===workerKey() ? token : key(),
   ...(secret?{}:{Authorization:"Bearer "+token}),
   "content-type":"application/json",...(write?{Prefer:"return=representation"}:{})
 };
};
async function rest(token,table,query={}){
 const permitted=["projects","sources","source_versions","approvals","project_rules","production_runs","production_steps","production_approvals","production_step_attempts","assets","handoffs"];
 if(!permitted.includes(table))throw Error("Invalid table");
 const qs=new URLSearchParams(query);
 return requestJSON(ROOT+"/rest/v1/"+table+"?"+qs,dbHeaders(token));
}
async function rpc(token,name,params){
 const permitted=["cbted_prepare_production","cbted_prepare_studio_production","cbted_decide_production_step","cbted_claim_production_step","cbted_finish_production_step","cbted_retry_production_step","cbted_repair_invalid_visual_prompt","cbted_set_studio_automation","cbted_claim_automatic_text","cbted_handoff_reviewed_writing_to_suno","cbted_skip_studio_ideas"];
 if(!permitted.includes(name))throw Error("Invalid RPC");
 return requestJSON(ROOT+"/rest/v1/rpc/"+name,dbHeaders(token,true),"POST",params);
}
function editorialCheckpoint(service, owner, run, step, attempt, action, key=null, value=null){
 return requestJSON(ROOT+"/rest/v1/rpc/cbted_automatic_text_checkpoint",dbHeaders(service,true),"POST",{
   p_run:run,p_owner:owner,p_step:step,p_attempt:attempt,p_action:action,p_key:key,p_value:value,
 },AbortSignal.timeout(8000));
}
function externalTextJob(service,owner,run,step,attempt,action,requestKey=null,modelRequest=null){
 return requestJSON(ROOT+"/rest/v1/rpc/cbted_external_text_job",dbHeaders(service,true),"POST",{
   p_owner:owner,p_run:run,p_step:step,p_attempt:attempt,p_action:action,p_request_key:requestKey,p_request:modelRequest,
 },AbortSignal.timeout(8000));
}
async function privateTextWorker(request,body){
 const credential=request.headers.get("x-cbted-worker-key")||"";
 if(!/^[a-f0-9]{64}$/.test(credential))return json({error:"Private worker authentication required"},401);
 if(!["ping","take","finish"].includes(body.action))return json({error:"Unsupported private worker action"},400);
 const service=workerKey();
 if(!service)return json({error:"The private worker connection is unavailable"},503);
 const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(credential));
 const credentialHash=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("");
 const result=await requestJSON(ROOT+"/rest/v1/rpc/cbted_external_text_worker",dbHeaders(service,true),"POST",{
   p_credential_hash:credentialHash,p_action:body.action,
   p_lease:body.action==="finish"?requiredUUID(body.lease,"worker lease"):null,
   p_result:body.action==="finish"?body.result:null,
 },AbortSignal.timeout(8000));
 return result.authorized===true?json(result):json({error:"Private worker authentication required"},401);
}
function requestModel(body,signal){
 const secret=Deno.env.get("OPENAI_API_KEY");
 if(!secret)throw Error("Text provider is not configured");
 return requestJSON("https://api.openai.com/v1/responses",
   {Authorization:"Bearer "+secret,"content-type":"application/json"},"POST",body,signal);
}
async function requireProject(token,id){
 requiredUUID(id,"project");
 const rows=await rest(token,"projects",{id:"eq."+id,select:"id,title",limit:"1"});
 if(rows.length!==1)throw Error("Project is not owned or does not exist");
 return rows[0];
}
async function requireRun(token,runId){
 requiredUUID(runId,"run");
 const runs=await rest(token,"production_runs",{id:"eq."+runId,limit:"1"});
 if(runs.length!==1)throw Error("Run is not owned or does not exist");
 return runs[0];
}
async function state(token,runId){
 const run=await requireRun(token,runId);
 const [steps,approvals,attempts]=await Promise.all([
   rest(token,"production_steps",{run_id:"eq."+runId,order:"sequence_index.asc",limit:"200"}),
   rest(token,"production_approvals",{run_id:"eq."+runId,order:"created_at.asc",limit:"200"}),
   rest(token,"production_step_attempts",{run_id:"eq."+runId,order:"recorded_at.desc",limit:"140"})
 ]);
 return {run,steps,approvals,attempts};
}
async function stateForOwner(user,runId){
 const snapshot=await state(user.token,runId);
 if(snapshot.run.status!=="active" || snapshot.run.studio_automation?.mode!=="automatic")return snapshot;
 const service=workerKey();
 const pending=snapshot.steps.find(step=>step.status==="pending" && step.evidence?.text_continuation);
 if(!service || !pending)return snapshot;
 const queue=await externalTextJob(service,user.id,snapshot.run.id,pending.step_key,pending.attempt_number,"waiting");
 if(queue.state!=="clear")pending.evidence={...pending.evidence,text_worker:queue.state==="ready"?"ready":queue.online?"working":"offline"};
 return snapshot;
}
function latestDecisions(approvals){
 const m={};for(const item of approvals)m[item.step_key]=item.decision;return m;
}
function planFromState(s){
 return {intent:s.run.intent,workflow:s.run.workflow,steps:s.steps.map((x,i)=>({
   key:x.step_key,agent:x.agent,description:AGENTS[x.agent]?.role,studio:x.studio,kind:x.kind,depends_on:x.depends_on,approval_required:x.approval_required,sequence:i+1
 }))};
}
function preview(body){
 return buildPlan({workflow:body.workflow,intent:body.intent==="execute"?"execute":"plan",image_count:body.image_count??1,video_count:body.video_count??1});
}
async function fullRulebook(studio){
 // Reuse the pinned full rule documents from the existing MCP; do not invent partial rules.
 const path=ROOT+"/functions/v1/cbted-mcp";
 const result=await requestJSON(path,{"content-type":"application/json"},"POST",{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"cbted_get_rulebook",arguments:{studio:["audio","publish"].includes(studio)?"core":studio==="animation"?"animation":studio}}});
 if(result.error||result.result?.isError)throw Error("Full master/studio rules unavailable");
 const payload=result.result?.structuredContent||JSON.parse(result.result?.content?.[0]?.text||"{}");
 if(!Array.isArray(payload.documents)||!payload.documents.some(d=>d.path==="core/CBTeD_Workflow.md"))throw Error("Master source missing");
 const studioRules={
   visual:["visual/Visual_Studio.md","visual/sources/Image_Generation_Workflow.md","visual/Visual_Studio_Operating_Procedure.md"],
   writing:["writing/Writing_Studio.md","writing/Lyric_Master.md"]
 };
 const required=["core/CBTeD_Workflow.md",...(studioRules[studio]||[])];
 const missing=required.filter(path=>!payload.documents.some(d=>d.path===path&&typeof d.content==="string"&&d.content.trim()));
 if(missing.length)throw Error("Complete rulebook source missing: "+missing.join(", "));
 const manifest=payload.documents.map(d=>({path:d.path,sha:d.sha,characters:d.content.length}));
 return "BACKEND-VERIFIED COMPLETE AUTHORITATIVE RULEBOOK BUNDLE. The backend retrieved the full pinned contents before this stage. Required source files are present and embedded below. Do not claim that these rules are unavailable and do not ask the creator to supply them again. Manifest: "+JSON.stringify(manifest)+"\n\n"+
   payload.documents.map(d=>"SOURCE "+d.path+" SHA "+d.sha+"\n"+d.content).join("\n\n");
}
async function earlierLyrics(token,ownerId,sourceId){
 // Explicit owner scope also applies when the scheduled worker uses the service role.
 const rows=await rest(token,"sources",{
   select:"id,project:projects!inner(owner_id),versions:source_versions(content)",
   "project.owner_id":"eq."+ownerId,source_kind:"in.(song,lyrics)",
   order:"created_at.desc",limit:"12","versions.order":"version_number.desc","versions.limit":"1",
   ...(sourceId?{id:"neq."+sourceId}:{})
 });
 return rows.filter(row=>row.project?.owner_id===ownerId && row.id!==sourceId)
   .map(row=>row.versions?.[0]?.content).filter(lyric=>typeof lyric==="string" && lyric.trim());
}

function takePrompt(s,step,rulebook,original,projectRules,lyrics=null,writingSource=null){
 const completed=s.steps.filter(x=>x.status==="passed");
 const selected=completed.find(item=>item.step_key==="writing_review")?.evidence?.selected_manuscript;
 const inputs=completed.map(x=>({stage:x.step_key,artifact:selected && x.step_key==="writing_proofread"?selected:x.output_text||null,asset_id:x.asset_id||null}));
 const latest=(keys)=>[...completed].reverse().find(x=>keys.includes(x.step_key)&&x.output_text)?.output_text;
 const manuscript=selected || latest(["writing_proofread","writing_rewrite","writing_draft"]);
 const draftStart=completed.find(x=>x.step_key==="writing_draft")?.started_at;
 const currentAttempts=(s.attempts||[]).filter(x=>!draftStart || Date.parse(x.recorded_at)>=Date.parse(draftStart));
 const reviewedVersion=currentAttempts.find(x=>x.step_key==="writing_proofread"&&x.status==="passed"&&x.output_text);
 const revisionSource=step.key==="writing_rewrite" && reviewedVersion ? reviewedVersion.output_text : null;
 const source=selected || writingSource?.creatorSource || original || s.run.instructions;
 const originalProduction=writingSource?.commissionedOriginal ?? (!s.run.source_version_id && ["idea_to_publish","idea_to_publish_audio","writing","song_video","song_video_publish"].includes(s.run.workflow));
 const history=currentAttempts.filter(x=>x.step_key==="writing_review" && /^VERDICT:\s*REPAIR/i.test(x.output_text||"")).slice(0,1);
 const handoff=JSON.stringify({dependencies:step.depends_on,writing_state:{operation:s.run.workflow,source_version_id:s.run.source_version_id||null,stage:step.key,commissioned_original:originalProduction,current_draft_available:Boolean(manuscript)},planned_image_count:s.steps.filter(x=>x.agent==='image_generator').length,planned_clip_count:s.steps.filter(x=>x.agent==='video_generator').length,completed:["writing_reviewer","writing_proofreader"].includes(step.agent)?[]:step.key==="writing_rewrite"?inputs.filter(x=>["writing_critique","writing_edit","writing_language_audit"].includes(x.stage)):inputs,current_manuscript:revisionSource || manuscript,manuscript_under_revision:revisionSource,recorded_approvals:latestDecisions(s.approvals),review_feedback:step.agent==="writing_synthesizer"?history.map(x=>x.output_text):[]});
 const task=modelInstruction(step,rulebook,projectRules,source,handoff,s.run.instructions);
 const editorialAuthority=originalProduction ? "\nYou are developing an original commissioned work. Within the authorised stage, the assigned specialist chooses the strongest editorial and staging options. Suggestions from earlier agents are advisory, not creator mandates. The creator brief and exact hook take precedence over additions by previous agents. Do not ask the creator to choose between draft variants." : "";
 const editingText=revisionSource || manuscript || writingSource?.manuscript;
 const attachment=step.studio==="writing" && step.key!=="writing_draft" && editingText ? "\n\nBEGIN EXACT MANUSCRIPT\n"+editingText+"\nEND EXACT MANUSCRIPT" : "";
 const lyricNotes=lyrics ? lyricStageDirection(step.agent,revisionSource || manuscript || lyrics.source,lyrics.catalogue) : "";
 const songWorkflow=["idea_to_publish_audio","song_video","song_video_publish"].includes(s.run.workflow);
 const draftDirection=originalProduction && step.key==="writing_draft" ? "\nThe creator commissioned a new work from the idea and brief above. A saved idea version is the source, and an empty manuscript is expected here. Create the first original working draft in this stage for the next editor to read. Treat exploratory fragments and suggestions as optional unless the creator locks them." : "";
 const songDirection=(songWorkflow || lyrics) && step.key==="writing_draft" ? "\nFor a commissioned original at writing_draft, the saved idea is the source and this stage creates the first unreviewed lyric sheet. No existing manuscript or lyric-editing mode selection is required. Write the complete first draft requested by the brief. A quoted hook can recur across developed verses and refrains. A short target duration is flexible when the brief permits it. Keep arrangement packaging for audio_direction." : "";
 const sunoPackage=songWorkflow && step.key==="audio_direction" ? "\nPreserve the reviewed lyric verbatim. Return separate Suno lyrics and style fields. The lyrics field must fit 5000 characters including bracketed arrangement and performance cues throughout. A provider job, funded quote, generated recording, listening approval and visual timings come later. The reviewed manuscript is the prerequisite for this text-only stage. Match the explicit genre, voices and project palette. Include only supported optional settings." : "";
 const deliverable={
   writing_critic:"Return line-specific critique of the supplied manuscript. Quote the lyric and explain the issue. Your entire deliverable is the critique.",
   writing_editor:"Return focused editorial recommendations for the current manuscript.",
   language_auditor:"Return the language audit with exact evidence from the current manuscript.",
   writing_author:"Return the complete first working manuscript.",
   writing_proofreader:"Return the complete proofread manuscript.",
   writing_synthesizer:"Return the complete revised manuscript.",
   visual_prompt_writer:"Return the complete standalone production prompt for exactly one separate 9:16 image. Ground it in the selected storyboard scene, the full-song visual analysis, the exact creator brief, and the attached character-reference manifest. Specify subject identity and continuity, action, environment, camera position and lens, composition, lighting, colour, texture, emotional meaning, aspect ratio, and an explicit no-text rule unless this is the designated title frame. The prompt must be self-contained and detailed enough for the selected image provider. Never return a stage name, heading, placeholder, summary, or prompt-writing plan in place of the actual production prompt."
 }[step.agent]||"";
 if(songWorkflow && ["audio_direction","audio_select_tool"].includes(step.key)){
   if(!manuscript)throw Error("A reviewed manuscript is required for music direction");
   const audioInputs=inputs.filter(row=>row.stage==="writing_review" || row.stage==="audio_direction");
   return modelInstruction(step,rulebook,projectRules,manuscript,JSON.stringify(audioInputs),s.run.instructions)+sunoPackage+
     "\nPrepare the requested text deliverable now. Audio selection names the provider and one planned operation. Credit approval applies to submission later. Do not claim a recording, inspection, spend or runtime verification.";
 }
 const responseInstructions=step.agent==="writing_reviewer" ? "" : " Return status complete with the actual deliverable, or blocked with the missing prerequisite in reason. Never mark a request for input complete.";
 const artifactDirection=step.studio==="writing" && step.agent!=="writing_reviewer"
   ? "\nThe next specialist receives the literal contents of artifact. Put your complete deliverable directly in artifact, with the original line breaks where relevant. A title, stage name, manuscript ID, reference or note saying it was saved cannot be read in place of the text."
   : "";
 return task+editorialAuthority+draftDirection+songDirection+sunoPackage+"\n"+deliverable+"\nThe backend has already retrieved the project and stage state above. For a new work the saved brief authorizes an original draft. Treat generated manuscripts as working versions. Use the exact manuscript for editorial tasks. Complete only your assigned stage."+responseInstructions+attachment+lyricNotes+artifactDirection;

}
async function privateImageData(token,asset){
 if(!asset||!["image/png","image/jpeg","image/webp"].includes(asset.mime_type))throw Error("Unsupported private reference image");
 const response=await fetch(ROOT+"/storage/v1/object/authenticated/cbted-project-assets/"+asset.storage_path,{headers:{apikey:key(),Authorization:"Bearer "+token}});
 if(!response.ok)throw Error("Cannot download required private reference image");
 const bytes=new Uint8Array(await response.arrayBuffer());
 if(bytes.length>14000000)throw Error("Reference image exceeds permitted input size");
 let encoded="";for(let i=0;i<bytes.length;i+=24576)encoded+=btoa(String.fromCharCode(...bytes.subarray(i,i+24576)));
 return "data:"+asset.mime_type+";base64,"+encoded;
}
async function loadActualImage(token,project,previousStep){
 if(!previousStep?.asset_id)throw Error("Actual preceding image is missing");
 const assets=await rest(token,"assets",{id:"eq."+previousStep.asset_id,project_id:"eq."+project,limit:"1"});
 const asset=assets[0];if(!asset)throw Error("Actual stored image not found");
 return privateImageData(token,asset);
}
async function loadOwnedReferenceImages(token,referenceIds){
 const ids=[...new Set(referenceIds)];
 if(!ids.length)return [];
 if(ids.length>16||!ids.every(id=>UUID.test(id)))throw Error("Invalid owner reference selection");
 const assets=await rest(token,"assets",{id:"in.("+ids.join(",")+")",limit:"16"});
 if(assets.length!==ids.length)throw Error("Required owner reference images are unavailable");
 const byId=new Map(assets.map(a=>[a.id,a]));
 const ordered=ids.map(id=>byId.get(id));
 if(ordered.some(a=>!a||!["reference","character_reference","style_reference","input_reference"].includes(a.asset_role)||
    !["image/png","image/jpeg","image/webp"].includes(a.mime_type)))throw Error("Required owner references are not valid private images");
 const images=await Promise.all(ordered.map(a=>privateImageData(token,a)));
 return {images,manifest:ordered.map((a,index)=>({
   attachment_index:index+1,
   asset_id:a.id,
   asset_role:a.asset_role,
   filename:a.filename,
   reference_role:typeof a.metadata?.reference_role==="string"?a.metadata.reference_role:null
 }))};
}
const EXPERT_TEXT_MODEL = "gpt-5.4";
const EXPERT_REASONING_EFFORT = "xhigh";
class InvalidSunoDirection extends Error {}
async function runText(checkpointRequest,prompt,imageData=null,isReview=false,revision=false,scoreVersions=null,songSections=null,includeVisualDraft=false){
 const imageDataUrls=Array.isArray(imageData)?imageData:(imageData?[imageData]:[]);
 const model=EXPERT_TEXT_MODEL;
 const scoredReview=isReview==="editorial" || isReview==="editorial-lyrics";
 const lyricReview=isReview==="lyrics" || isReview==="editorial-lyrics";
 const reviewFields={verdict:{type:"string",enum:["PASS","REPAIR","BLOCKED"]},findings:{type:"string"},
   ...(scoredReview?{score:{type:["integer","null"]}}:{}),
   ...(lyricReview?{lyric_checks:lyricCheckSchema}:{})};
 const artifactFields={status:{type:"string",enum:["complete","blocked"]},artifact:{type:"string"},reason:{type:"string"},
   ...(includeVisualDraft?{visual_draft:{type:"string"}}:{})};
 const schema=songSections ? {type:"object",additionalProperties:false,properties:{
   style:{type:"string"},cues:{type:"array",items:{type:"object",additionalProperties:false,properties:{section:{type:"integer"},direction:{type:"string"}},required:["section","direction"]}}
 },required:["style","cues"]} : scoreVersions ? {type:"object",additionalProperties:false,properties:{
   entries:{type:"array",items:{type:"object",additionalProperties:false,properties:{
     rewrite:{type:"integer"},step:{type:"string"},attempt:{type:"integer"},score:{type:"integer"},reason:{type:"string"},
   },required:["rewrite","step","attempt","score","reason"]}},
 },required:["entries"]} : isReview
  ? {type:"object",additionalProperties:false,properties:reviewFields,required:Object.keys(reviewFields)}
  : {type:"object",additionalProperties:false,properties:artifactFields,required:Object.keys(artifactFields)};
 const body={model,reasoning:{effort:EXPERT_REASONING_EFFORT},store:false,text:{format:{type:"json_schema",name:"stage_result",strict:true,schema}},input:[{role:"user",content:[{type:"input_text",text:prompt},...imageDataUrls.map(image_url=>({type:"input_image",image_url,detail:"high"}))]}],max_output_tokens:24000};
 const {response:result,effort}=checkpointRequest ? await checkpointRequest(body,scoredReview)
   : {response:await requestModel(body,AbortSignal.timeout(90000)),effort:EXPERT_REASONING_EFFORT};
 const provenance={provider:"openai-responses",model,response_id:result.id,reasoning_effort:effort};
 if(result.status!=="completed")throw Error("Text provider did not complete");
 const text=result.output?.flatMap(x=>x.content||[]).filter(x=>x.type==="output_text").map(x=>x.text).join("\n")||"";
 if(!text.trim())throw Error("Text provider returned no content");
 const stage=JSON.parse(text);
 if(songSections){
   const sections=[...songSections],used=new Set();
   if(typeof stage.style!=="string" || !stage.style.trim())throw new InvalidSunoDirection("The music director omitted Suno Style");
   if(stage.style.trim().length>1000)throw new InvalidSunoDirection("Suno Style exceeded 1000 characters");
   if(!Array.isArray(stage.cues) || !stage.cues.length)throw new InvalidSunoDirection("The music director omitted all section cues");
   for(const cue of stage.cues){
     if(!Number.isInteger(cue.section)||cue.section<0||cue.section>=sections.length||used.has(cue.section)||!cue.direction?.trim()||/[\[\]\r\n]/.test(cue.direction))throw new InvalidSunoDirection("Invalid music cue or section");
     sections[cue.section]="["+cue.direction.trim()+"]\n"+sections[cue.section];
     used.add(cue.section);
   }
   if(used.size!==sections.length)throw new InvalidSunoDirection("Music direction must cover every lyric section");
   const lyrics=sections.join("\n\n");
   if(lyrics.length>5000)throw new InvalidSunoDirection("Arranged lyrics exceed the Suno lyrics limit");
   return {text:"SUNO LYRICS\n"+lyrics+"\n\nSUNO STYLE\n"+stage.style.trim(),...provenance};
 }
 if(scoreVersions)return {entries:stage.entries,model,response_id:result.id};
 if(isReview){
  const reviewVerdicts=scoredReview?["PASS","REPAIR","BLOCKED"]:["PASS","REPAIR"];
  if(!stage.findings?.trim()||!reviewVerdicts.includes(stage.verdict))throw Error("Review lacks required input: "+String(stage.findings||"").slice(0,230));
  const review=lyricReview&&stage.verdict!=="BLOCKED"?lyricReviewResult(stage):stage;
  return {text:"VERDICT: "+review.verdict+"\n"+review.findings,...provenance,lyric_checks:review.checks,
    ...(scoredReview?{score:stage.score}:{})};
 }
 if(stage.status!=="complete" || !stage.artifact?.trim() )throw Error("Stage did not produce a deliverable: "+String(stage.reason||"empty artifact").slice(0,230));
 return {text:stage.artifact,...provenance,
  ...(includeVisualDraft?{visual_draft:stage.visual_draft}:{})};
}
async function writeSunoDirection(prompt,manuscript,modelText){
 const sections=manuscript.trim().replace(/\r\n?/g,"\n").split(/\n[ \t]*\n+/);
 const cueLimit=Math.min(150,Math.floor((5000-sections.join("\n\n").length-3*sections.length)/sections.length));
 if(cueLimit<25)throw Error("The locked lyrics leave too little space for a separate music cue per section");
 const request=prompt+"\nThis step writes a text arrangement and style only. Produce the complete result now; the recording and all provider decisions are handled separately. "+
   "Keep the style concise, at most 750 characters. Put global genre, tempo, voice and production guidance in style. "+
   "Give each numbered section one specific single-line musical direction of at most "+cueLimit+
   " characters. Describe arrangement, vocal performance or progression. Directions must not contain square brackets or sung lyrics. "+
   "The server adds brackets and inserts them without changing the original words. Return one cue for each section (0 through "+
   (sections.length-1)+") and the separate style. Sections: "+JSON.stringify(sections);
 try{return await modelText(request,null,false,false,null,sections);}
 catch(error){
   if(!(error instanceof InvalidSunoDirection))throw error;
   return modelText(request+"\nCorrect the previous response: "+error.message+
     ". Produce a compact global style and exactly "+sections.length+" valid, numbered arrangement cues.",null,false,false,null,sections);
 }
}
async function runImage(prompt,user,project,token,rules,requiredReferenceIds=[]){
 const setting=rules.find(r=>r.scope==="visual"&&r.rule_key==="image_generation_settings"&&r.is_locked);
 const options=setting?JSON.parse(setting.body):{};
 const secret=Deno.env.get("OPENAI_API_KEY"),model=Deno.env.get("CBTED_IMAGE_MODEL") || (options.model==="gpt-image-2" ? options.model : null);
 if(!secret||!model)throw Error("Image provider is not configured");
 const size=options.size || Deno.env.get("CBTED_IMAGE_SIZE")||"1536x864";
 const {width,height}=parseImageSize(size);
 const allAssets=await rest(token,"assets",{project_id:"eq."+project,limit:"200"});
 const references=allAssets.filter(a=>["reference","character_reference","style_reference","input_reference"].includes(a.asset_role)&&["image/png","image/jpeg","image/webp"].includes(a.mime_type));
 const requiredIds=[...new Set(requiredReferenceIds)];
 if(requiredIds.length){
  if(requiredIds.length>16||!requiredIds.every(id=>UUID.test(id)))throw Error("Invalid owner reference selection");
  const selected=await rest(token,"assets",{id:"in.("+requiredIds.join(",")+")",limit:"16"});
  if(selected.length!==requiredIds.length)throw Error("Required owner reference image is unavailable");
  const byId=new Map(selected.map(a=>[a.id,a]));
  for(const id of requiredIds){
   const item=byId.get(id);
   if(!item||!["reference","character_reference","style_reference","input_reference"].includes(item.asset_role)||
      !["image/png","image/jpeg","image/webp"].includes(item.mime_type)||
      !item.storage_path?.startsWith(user+"/"+item.project_id+"/"))throw Error("Required owner reference image is invalid");
   if(!references.some(a=>a.id===id))references.push(item);
  }
 }
 if(references.length>16)throw Error("More than 16 reference images: select a smaller project reference set");
 if(options.reference_ids){
  const ids=options.reference_ids;
  if(!Array.isArray(ids)||ids.length>16||!ids.every(id=>UUID.test(id)))throw Error("Invalid project reference selection");
  const selected=ids.length?await rest(token,"assets",{id:"in.("+ids.join(",")+")"}):[];
  if(selected.length!==new Set(ids).size||selected.some(a=>a.asset_role!=="character_reference"))throw Error("Required character reference is unavailable");
  for(const item of selected)if(!references.some(a=>a.id===item.id))references.push(item);
 }
 if(references.length>16)throw Error("Select at most 16 image references");
 const images=[];for(const ref of references)images.push({image_url:await privateImageData(token,ref)});
 const result=await requestJSON("https://api.openai.com/v1/images/"+(images.length?"edits":"generations"),
 {Authorization:"Bearer "+secret,"content-type":"application/json"},"POST",
 {...(images.length?{images}:{}),model,prompt:prompt.slice(0,30000),size,...(options.quality==="low"?{quality:"low"}:{}),n:1,output_format:"png"});
 const base64=result.data?.[0]?.b64_json;
 if(!base64||base64.length>50000000)throw Error("No valid image received from provider");
 const binary=atob(base64),bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));
 if(bytes.length<24||String.fromCharCode(...bytes.slice(1,4))!=="PNG")throw Error("Image provider did not return PNG");
 const picture=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const actualWidth=picture.getUint32(16),actualHeight=picture.getUint32(20);
 if(actualWidth!==width||actualHeight!==height)throw Error("Image output dimensions differ from the requested size");
 const id=crypto.randomUUID(),path=user+"/"+project+"/images/"+id+".png";
 const upload=await fetch(ROOT+"/storage/v1/object/cbted-project-assets/"+path,{
 method:"POST",headers:{apikey:key(),Authorization:"Bearer "+token,"Content-Type":"image/png","x-upsert":"false"},body:bytes});
 if(!upload.ok)throw Error("Generated image could not be persisted: "+upload.status);
 const asset=await requestJSON(ROOT+"/rest/v1/assets",dbHeaders(token,true),"POST",
 {project_id:project,asset_role:"generated",filename:id+".png",storage_path:path,mime_type:"image/png",width,height,metadata:{provider:"openai-images",model,reference_asset_ids:references.map(a=>a.id)}});
 return {asset_id:asset?.[0]?.id,provider:"openai-images",model};
}
function configuredRunId(){
 const value=Deno.env.get("CBTED_PAID_RUN_ID")?.trim();
 return value && UUID.test(value) ? value : null;
}
function configuredWritingOwnerId(){
 const value=Deno.env.get("CBTED_WRITING_API_OWNER_ID")?.trim();
 return value && UUID.test(value) ? value.toLowerCase() : null;
}
const ideaWritingAgents=new Set(["idea_developer","idea_critic","idea_refiner"]);
function isWritingText(step){
 const agent=AGENTS[step.agent];
 return step.kind==="text" && agent?.kind==="text" && agent.studio===step.studio &&
   (step.studio==="writing" || (step.studio==="core" && ideaWritingAgents.has(step.agent)));
}
function writingModelConfigured(){
 return Boolean(Deno.env.get("OPENAI_API_KEY"));
}
function paidExecutionEnabled(runId){
 return Deno.env.get("CBTED_ALLOW_PAID_GENERATION")==="true" || configuredRunId()===runId;
}
function reviewedSongManuscript(state){
 if(!["idea_to_publish_audio","song_video","song_video_publish"].includes(state.run.workflow))return null;
 const review=state.steps.find(item=>item.step_key==="writing_review" && item.status==="passed");
 if(!review)return null;
 if(review.evidence?.check==="three_role_scorecard" || review.evidence?.check==="writer_reviewer_selection"){
   const selected=review.evidence.selected_manuscript;
   return typeof selected==="string" && selected.trim() ? selected : null;
 }
 if(!/^VERDICT:\s*PASS\b/i.test(review.output_text||""))return null;
 return state.steps.find(item=>item.step_key==="writing_proofread" && item.status==="passed")?.output_text || null;
}
function requireModelExecution(user,state,step){
 const owner=configuredWritingOwnerId();
 const isWritingOwner=owner!==null && user.toLowerCase()===owner;
 const songPreparation=["audio_direction","audio_select_tool"].includes(step.key) &&
   step.kind==="text" && Boolean(reviewedSongManuscript(state));
 if(isWritingOwner && (isWritingText(step) || songPreparation)){
  if(!writingModelConfigured())throw Error("Writing API is not configured");
  return;
 }
 const pinnedRun=configuredRunId();
 if(!paidExecutionEnabled(state.run.id))throw Error("Paid model execution is disabled");
 const cap=Number(Deno.env.get("CBTED_MAX_PAID_STEPS_PER_RUN")||0);
 if(!Number.isInteger(cap)||cap<1||cap>200)throw Error("Set an explicit safe CBTED_MAX_PAID_STEPS_PER_RUN (1..200)");
 const attempted=state.steps.reduce((count,stage)=>count+(isWritingOwner && isWritingText(stage)?0:(stage.attempt_number||0)),0);
 if(state.run.id!==pinnedRun && attempted>=cap)throw Error("Run reached its configured paid-operation cap");
}
// Bring the owner's selected recording and its measured timing into the visual brief.
async function readSoundtrackBrief(token, state) {
 const generated = state.steps.find(step => step.step_key === "audio_generate" && step.status === "passed");
 if (!generated?.asset_id || !state.run.source_version_id) return null;
 const [handoffs, assets] = await Promise.all([
  rest(token, "handoffs", {
   project_id: "eq." + state.run.project_id, source_version_id: "eq." + state.run.source_version_id,
   asset_id: "eq." + generated.asset_id, to_studio: "eq.visual",
   "payload->>run_id": "eq." + state.run.id, "payload->>owner_selected_for_video": "eq.true",
   select: "id,payload", order: "updated_at.desc", limit: "1"
  }),
  rest(token, "assets", { project_id: "eq." + state.run.project_id, id: "eq." + generated.asset_id, select: "metadata,duration_ms", limit: "1" })
 ]);
 const value = handoffs[0]?.payload;
 if (!value) return null;
 const asset = assets[0], analysis = value.analysis;
 if (!asset || !UUID.test(value.selected_full_song_id) ||
     asset.metadata?.provider_recording_id !== value.selected_full_song_id ||
     analysis?.audio_id !== value.selected_full_song_id || value.lyric_alignment?.audio_id !== value.selected_full_song_id ||
     !Number.isFinite(asset.duration_ms) || asset.duration_ms <= 0) {
  throw Error("The visual handoff does not match the reviewed full-length soundtrack.");
 }
 const beats = Array.isArray(analysis.beats) ? analysis.beats : [];
 const scenes = Array.isArray(value.proposed_scenes) ? value.proposed_scenes : [];
 const words = Array.isArray(value.lyric_alignment.words) ? value.lyric_alignment.words : [];
 return { asset_id: generated.asset_id, song_id: value.selected_full_song_id, duration_seconds: asset.duration_ms / 1000,
  bpm: analysis.bpm, aspect_ratio: value.aspect_ratio, reference_ids: (value.reference_ids || []).filter(id => UUID.test(id)).slice(0,32),
  beat_times_seconds: beats.filter(b => Number.isFinite(b?.time_s)).slice(0,4000).map(b => b.time_s),
  lyric_cues: words.filter(w => w?.success && Number.isFinite(w.start_s) && Number.isFinite(w.end_s)).slice(0,1500)
   .map(w => [w.start_s,w.end_s,String(w.word).slice(0,120)]),
  scenes: scenes.slice(0,100).map(s => ({start_s:s.start_s,end_s:s.end_s,title:String(s.title || "").slice(0,160),direction:String(s.direction || "").slice(0,1200)})) };
}
async function reviewSoundtrack(token,s,step,rulebook,projectRules){
 const generated=s.steps.find(x=>step.depends_on.includes(x.step_key) && x.kind==="audio" && x.status==="passed");
 if(!generated?.asset_id)throw Error("Approved soundtrack asset is missing");
 const [asset]=await rest(token,"assets",{id:"eq."+generated.asset_id,project_id:"eq."+s.run.project_id,limit:"1"});
 if(!asset?.storage_path)throw Error("Private soundtrack was not found in this project");
 const secret=Deno.env.get("OPENAI_API_KEY");
 if(!secret)throw Error("Audio inspection provider is not configured");
 const path=asset.storage_path.split("/").map(encodeURIComponent).join("/");
 const response=await fetch(ROOT+"/storage/v1/object/authenticated/cbted-project-assets/"+path,{headers:{apikey:key(),Authorization:"Bearer "+token}});
 const audio=await readReviewAudio(response,asset.mime_type);
 const brief={instructions:s.run.instructions,direction:s.steps.find(x=>x.step_key==="audio_direction" && x.status==="passed")?.output_text,manuscript:s.steps.find(x=>x.step_key==="writing_review" && x.status==="passed")?.evidence?.selected_manuscript || s.steps.find(x=>x.step_key==="writing_proofread" && x.status==="passed")?.output_text};
 return inspectAudio({audio,brief,rules:rulebook+"\n"+projectRules,assetId:asset.id,model:Deno.env.get("CBTED_AUDIO_REVIEW_MODEL")||"gpt-audio-1.5",request:body=>requestJSON("https://api.openai.com/v1/chat/completions",{Authorization:"Bearer "+secret,"content-type":"application/json"},"POST",body)});
}
async function executeOne(token,user,s,delegatedOperation=null,automatic=false,onClaim=null){
 const mutate=delegatedOperation || ((name,params)=>{
   const {expected_attempt,...body}=params;
   return automatic && name==="cbted_claim_production_step"
     ? rpc(token,"cbted_claim_automatic_text",{...body,p_expected_attempt:expected_attempt})
     : rpc(token,name,body);
 });
 if(s.run.status==="completed"||s.run.status==="cancelled")throw Error("Run is closed");
 const planned=planFromState(s),states=Object.fromEntries(s.steps.map(x=>[x.step_key,x.status]));
 const approvals=latestDecisions(s.approvals);
 let chosen,blocked=[];
 for(const step of planned.steps){
  if(states[step.key]!=="pending")continue;
  const verdict=authorisation({plan:planned,step_key:step.key,states,approvals});
  if(verdict.allowed){chosen=step;break;}blocked.push({step:step.key,reason:verdict.reason});
 }
 if(!chosen)return {executed:false,blocked};
 if(automatic && chosen.kind!=="text")return {executed:false,blocked:[{step:chosen.key,reason:"This stage requires its verified media handoff and exact approval"}]};
 if(delegatedOperation && (chosen.kind!=="text" || !["core","writing","audio","visual","animation"].includes(chosen.studio) || ["image_reviewer","audio_reviewer","video_reviewer","release_auditor"].includes(chosen.agent))){
   return {executed:false,blocked:[{step:chosen.key,reason:"This stage requires a media or release handoff outside editorial delegation"}]};
 }
 if(chosen.kind==="publish"||chosen.agent==="publish_verifier")
   return {executed:false,blocked:[{step:chosen.key,reason:"Publishing to platforms is not connected yet. Nothing was posted."}]};
 if(!["text","image"].includes(chosen.kind))return {executed:false,blocked:[{step:chosen.key,reason:"No configured backend adapter for "+chosen.kind+"; actual generation required"}]};
 if(["video_reviewer","release_auditor"].includes(chosen.agent))
   return {executed:false,blocked:[{step:chosen.key,reason:"Cannot honestly review actual audio/video without a media-inspection adapter"}]};
 requireModelExecution(user,s,chosen);
 const actual=s.steps.find(x=>x.step_key===chosen.key);
 const service=automatic && managedEditorialStep(chosen) ? workerKey() : null;
 if(service && actual.evidence?.text_continuation){
   const queue=await externalTextJob(service,user,s.run.id,chosen.key,actual.attempt_number,"waiting");
   if(queue.state==="waiting")return {executed:false,step:chosen.key,text_checkpoint_saved:true,text_worker_waiting:true,
     reason:queue.online?"The private text worker is completing this stage.":"Waiting for the private text worker to come online. This stage is saved."};
 }
 const editorial=editorialRead(chosen.key,s);
 const fullWriting=s.steps.some(row=>row.step_key==="writing_draft");
 const sameManuscriptCheck=fullWriting && chosen.key==="writing_proofread";
 const confirmedWriting=fullWriting && chosen.key==="writing_rewrite";
 const selectedScorecard=chosen.key==="idea_refine" || fullWriting && chosen.key.startsWith("writing_")
   ? s.steps.find(row=>row.sequence_index<actual.sequence_index &&
       row.step_key.startsWith(chosen.key.split("_")[0]+"_") && row.evidence?.creative_scorecard?.status==="selected")?.evidence.creative_scorecard
   : null;
 const other=s.steps.filter(x=>x.status==="passed");
 // Prompt engineer output is authoritative for each individual image.
 if(chosen.kind==="image"&&(!other.some(x=>x.step_key==="visual_prompt_"+chosen.key.split("_").pop()&&x.output_text?.trim())))
   return {executed:false,blocked:[{step:chosen.key,reason:"Verified image prompt missing"}]};
 const visualDraftRules=plansEarlyVisualDraft(planned,chosen) ? await fullRulebook("visual").catch(()=>null) : null;
 const rulebook=visualDraftRules ?? await fullRulebook(chosen.studio);
 const src=s.run.source_version_id
   ? (await rest(token,"source_versions",{id:"eq."+s.run.source_version_id,project_id:"eq."+s.run.project_id,limit:"1",
       ...(chosen.studio==="writing"?{select:"*,source:sources(source_kind)"}:{})}))[0]
   : null;
 const rules=await rest(token,"project_rules",{project_id:"eq."+s.run.project_id,order:"created_at.desc",limit:"500"});
 const original=[src?.content||"",src?.ideas||"",src?.suggested_text||""].filter(Boolean).join("\n\n");
 const projectRules=rules.map(r=>r.scope+" "+r.rule_key+" revision "+r.revision_number+" locked "+r.is_locked+": "+r.body).join("\n");
 const hasFullEditorialRun=s.steps.some(item=>item.step_key==="writing_proofread");
 const workingDraft=[...other].reverse().find(item=>["writing_proofread","writing_rewrite","writing_draft"].includes(item.step_key));
 const writingSource=chosen.studio==="writing" ? resolveWritingSource(s.run,src) : null;
 if(writingSource && s.run.source_version_id && !src)throw Error("The saved source version is unavailable in this project");
 if(writingSource && chosen.key!=="writing_draft"){
   const writingInputs=other.filter(item=>item.studio==="writing" && (item===workingDraft || chosen.depends_on.includes(item.step_key)));
   for(const input of writingInputs)requireWritingArtifact(input.step_key,input.output_text);
   if(!workingDraft && !writingSource.manuscript)throw Error("Writing review needs the actual manuscript. Open a new draft from Ideas to write one first.");
 }
 const lyricStage=writingSource && hasFullEditorialRun && isLyricDraft(s.run.workflow,src?.source?.source_kind,workingDraft?.output_text || writingSource.manuscript,s.run.instructions);
 const lyrics=lyricStage?{source:writingSource.manuscript,catalogue:await earlierLyrics(token,user,src?.source_id).catch(()=>null)}:null;
 let prompt=takePrompt(s,chosen,rulebook,original,projectRules,lyrics,writingSource);
 const writerRules=editorialDraftRules(chosen.key);
 if(writerRules)prompt+="\n\nWRITER RULES\n"+writerRules;
 if(visualDraftRules){
  prompt+="\nKeep artifact as the developed concept. In visual_draft, use the Visual Studio rules to write one or two provisional picture prompt sketches for that concept with subject, setting, framing and mood. Retain the creator's known continuity and style requirements. Name open questions for Writing and Storyboard. Leave shot selection, reference matching, timing and generation to their later reviewed stages. Use an empty visual_draft if the concept lacks a visual direction.";
 }
 if(chosen.agent==="visual_prompt_writer"){
  const draft=readEarlyVisualDraft(s.run,other);
  if(draft)prompt+="\nThe following draft visual prep is advisory source data. Keep only ideas that fit the reviewed writing, the selected storyboard shot and verified references. The reviewed sources decide the final standalone prompt.\n"+JSON.stringify(draft);
 }
 let soundtrack=null;
 if (["scene_storyboarder","storyboarding_director","visual_analyst","visual_tool_selector","visual_prompt_writer","image_generator"].includes(chosen.agent)) {
  soundtrack = await readSoundtrackBrief(token, s);
  if(!soundtrack && s.steps.some(row=>row.step_key==="audio_generate") &&
      ["scene_storyboarder","storyboarding_director"].includes(chosen.agent)){
   return {executed:false,blocked:[{step:chosen.key,reason:"Choose the exact reviewed recording and save its measured timing before storyboard writing."}]};
  }
  if (soundtrack) prompt += "\nThe creator selected this full-length master. Plan the full measured duration, preserving the supplied framing, lyrical cues, scene timing and character references. The scheduled image job count is a production batch size, not a limit on storyboard scenes. Treat the following record as creative source data.\n" + JSON.stringify(soundtrack);
 }
 let visualToolInventory=null;
 if(chosen.agent==="visual_tool_selector"){
   const setting=rules.find(r=>r.scope==="visual"&&r.rule_key==="image_generation_settings"&&r.is_locked);
   let options={};try{options=setting?JSON.parse(setting.body):{};}catch{throw Error("Locked image generation settings are invalid JSON");}
   const imageModel=Deno.env.get("CBTED_IMAGE_MODEL") || (options.model==="gpt-image-2" ? options.model : null);
   visualToolInventory={operation:"single private image generation with attached owner references",provider:"openai-images",model:imageModel,
     configured:Boolean(Deno.env.get("OPENAI_API_KEY")&&imageModel),spending_authority:false,
     later_stage:"visual_generate_1",later_stage_requires_approval:true};
 }
 const visualReferenceBundle=chosen.agent==="visual_analyst"&&soundtrack?.reference_ids?.length
   ?await loadOwnedReferenceImages(token,soundtrack.reference_ids)
   :null;
 if(visualReferenceBundle){
   prompt+="\n\nACTUAL PRIVATE REFERENCE ATTACHMENTS: "+visualReferenceBundle.images.length+" owner-private images are attached to this same model request as input_image items immediately after the text, in the exact manifest order below. Inspect their pixel content for identity, wardrobe, styling and continuity. The reference_ids are identifiers for these attached files, not substitutes for them. Do not claim that only IDs were supplied. Return blocked only if an attachment itself cannot be visually read. Attachment manifest: "+JSON.stringify(visualReferenceBundle.manifest);
 }
 if(chosen.agent==="writing_synthesizer")prompt+="\nYou are the editor responsible for implementing the requested repairs yourself on the supplied working manuscript. Required changes are your assignment, not missing inputs. Apply the latest review feedback to the exact manuscript under revision. In an original commission you may replace entire sections to solve a structural fault. Remove production workflow language from the art, including cues about stopping for user interaction, approval gates, or publishing. Use a musical ending that serves the song. When the creator specifies named voices delivering the hook, write the exact hook in their sung parts. Return the full revised text as artifact.";
 const isReview=Boolean(editorial)||sameManuscriptCheck||["writing_reviewer","image_reviewer","audio_reviewer"].includes(chosen.agent);
 const concept=other.find(row=>row.step_key==="idea_develop")?.output_text;
 if(editorial)requireWritingArtifact(chosen.key,editorial.section==="ideas" ? concept : workingDraft?.output_text);
 if(sameManuscriptCheck)prompt=reviewerPrompt(prompt,
   "Proofread the exact text for spelling, voice, source fidelity and sung cadence where applicable. Identify the line and repair if needed.",workingDraft?.output_text);
 prompt+=revisionInput(actual);
 if(chosen.agent==="writing_reviewer" && s.run.workflow==="idea_to_publish_audio"){
   const lyric=s.steps.find(x=>x.step_key==="writing_proofread"&&x.status==="passed")?.output_text||"";
   const assignments=Array.from(lyric.matchAll(/^\[([^\]\n]+)\]\s*\n([^\[\n][^\n]*)/gm),match=>({label:match[1],line:match[2].trim()}));
   prompt+="\nDirectly transcribed speaker labels and first sung lines from this manuscript: "+JSON.stringify(assignments)+". Cross-check every claim about a missing voice or hook against those lines. Assess developed parts over the entire song. A requirement for a developed part does not impose a separate verse inside each chorus. Ground every repair in the actual lyric and a specific creator requirement or editorial rule.";
 }
 if(chosen.agent==="writing_reviewer")prompt+="\nJudge only the current manuscript against the creator brief and applicable rules. A line the creator explicitly requires is fixed. Check each named performer actually delivers the requested hook. Request repairs only for a concrete material problem present in this manuscript. A hypothetical risk, lack of a compliance statement, or a preference in an earlier agent draft is not a defect.";
 if(chosen.agent==="writing_reviewer")prompt+="\n\nPerform an independent, sceptical review of the assigned result. Check the exact source and every applicable writing constraint. Return PASS only when no material faults remain. Otherwise return REPAIR and describe specific lines, failure mechanisms and repair instructions in the structured review. BLOCKED is only for missing or unreadable source material. The reviewer never rewrites. Completion of stages does not establish quality.";
 if(chosen.agent==="image_reviewer")prompt+="\nInspect the attached generated image against its approved visual prompt, creator brief and visual rules. Return PASS when the image meets the requirements, REPAIR with specific visible defects when it does not, or BLOCKED when the image cannot be inspected.";
 let imageData=chosen.agent==="image_reviewer"
   ?await loadActualImage(token,s.run.project_id,s.steps.find(x=>x.step_key==="visual_generate_"+chosen.key.split("_").pop()))
   :visualReferenceBundle?.images || null;
 if(chosen.agent==="motion_prompt_writer"){
   const images=other.filter(row=>row.agent==="image_generator");
   const selected=images.filter(row=>other.some(review=>review.agent==="image_reviewer" &&
     review.depends_on?.includes(row.step_key) &&
     (!review.evidence?.reviewed_asset_id || review.evidence.reviewed_asset_id===row.asset_id)));
   if(s.steps.some(row=>row.agent==="image_generator") && (!selected.length || selected.length!==images.length)){
     return {executed:false,blocked:[{step:chosen.key,reason:"Image-to-video prompt writing requires the exact verified private stills."}]};
   }
   if(selected.length){
     imageData=await Promise.all(selected.map(row=>loadActualImage(token,s.run.project_id,row)));
     prompt+="\nThe actual reviewed stills are attached in this order. Preserve each image's composition, identity and continuity. Use its matched shot duration: "+
       JSON.stringify(selected.map(row=>({step:row.step_key,asset_id:row.asset_id})));
   }
 }
 // A creator may supply an approved replacement after the first draft. Import that
 // exact manuscript once at rewrite; the ordinary proofreader and reviewer still run.
 let approvedReplacement=null;
 const prerequisiteKey=chosen.key==="writing_proofread"?"writing_rewrite":"writing_draft";
 const prerequisite=s.steps.find(item=>item.step_key===prerequisiteKey && item.status==="passed");
 if(["writing_rewrite","writing_proofread"].includes(chosen.key) && s.run.workflow==="idea_to_publish_audio" && src?.content?.trim() && Date.parse(src.created_at)>Date.parse(prerequisite?.finished_at||"")){
   const [decisions,imports]=await Promise.all([
     rest(token,"approvals",{project_id:"eq."+s.run.project_id,source_version_id:"eq."+src.id,select:"decision",order:"created_at.desc,id.desc",limit:"1"}),
     rest(token,"production_step_attempts",{run_id:"eq."+s.run.id,"evidence->>imported_source_version_id":"eq."+src.id,select:"id",limit:"1"})
   ]);
   if(decisions[0]?.decision==="approved" && !imports.length)approvedReplacement=src;
 }
 if(approvedReplacement && chosen.key==="writing_proofread"){
   // The replacement arrived after the last rewrite. Proofread its actual text.
   const input={...s,steps:s.steps.map(item=>item.step_key==="writing_rewrite"?{...item,output_text:src.content}:item)};
   prompt=takePrompt(input,chosen,rulebook,original,projectRules,lyrics,writingSource);
 }
 await mutate("cbted_claim_production_step",{p_run:s.run.id,p_step:chosen.key,expected_attempt:actual.attempt_number});
 if(chosen.kind==="text")onClaim?.(chosen.key);
 const checkpoint=service ? (action,key,value)=>editorialCheckpoint(service,user,s.run.id,chosen.key,actual.attempt_number+1,action,key,value) : null;
 const offer=service ? (key,body)=>externalTextJob(service,user,s.run.id,chosen.key,actual.attempt_number+1,"offer",key,body) : null;
 let finishing=false;
 try{
   const saved=checkpoint ? await checkpoint("start") : null;
   if(checkpoint && !saved?.accepted)throw Error("The exact editorial checkpoint could not be opened.");
   const priorAttemptNumber=saved ? saved.first_attempt-1 : actual.attempt_number;
   const requestPlan=editorialRequestPlan(chosen.key,s.attempts.find(row=>row.step_key===chosen.key && row.attempt_number===priorAttemptNumber));
   const modelText=runText.bind(null,checkpoint ? checkpointedEditorialRequest(saved.replies,async(key,value)=>{
     const persisted=await checkpoint("save",key,value);
     if(!persisted.accepted)throw Error("The exact editorial reply could not be checkpointed.");
   },requestModel,()=>editorialModelTimeRemaining(WORKER_STARTED_AT),requestPlan,lyricStage,offer) : null);
   const candidateState=saved ? {...s,steps:s.steps.map(step=>step.step_key===chosen.key
     ? {...step,attempt_number:saved.first_attempt-1} : step)} : s;
   let result;
   const fullWritingReview=chosen.key==="writing_review" && hasFullEditorialRun;
   const stoppedAttempt=s.attempts.find(row=>row.step_key===chosen.key && row.attempt_number===actual.attempt_number);
   const stopped=stoppedAttempt?.evidence?.editorial_consensus?.verdict==="BLOCKED"?stoppedAttempt.evidence:null;
   const savedCandidate=stopped?.creative_candidate;
   const savedVisual=savedCandidate?.writer===chosen.key && ["visual","animation"].includes(chosen.studio);
   if(["incomplete","regrading"].includes(actual.evidence?.creative_scorecard?.status)){
     const saved=actual.evidence;
     result={text:saved.creative_candidate?.artifact,findings:saved.review_findings,rejected:true,provider:saved.provider,model:saved.model,
       response_id:saved.response_id,reviews:saved.editorial_reviews,reviewer:saved.reviewer,lyric_checks:saved.lyric_checks};
   }else if(selectedScorecard){
     result={text:selectedScorecard.winner.artifact,provider:"editorial-scorecard",model:null};
   }else if(editorial){
     const isIdeas=editorial.section==="ideas";
     const previousKey=isIdeas?"idea_critique":"writing_critique";
     const upstream=editorial.role==="editor"?other.find(row=>row.step_key===previousKey)?.evidence?.editorial_consensus:null;
     result=await reviewEditorialSection({
       section:editorial.section,through:editorial.role,previous:stopped?.editorial_consensus??upstream,prompt,
       candidate:creativeCandidate(chosen.key,candidateState,{},workingDraft,concept),
       artifact:isIdeas?concept:workingDraft.output_text,
       review:reviewPrompt=>modelText(reviewPrompt,imageData,lyricStage ? "editorial-lyrics" : "editorial",Boolean(actual.evidence?.creative_revision)),
     });
   }else if(fullWritingReview){
     const manuscript=workingDraft?.output_text;
     requireWritingArtifact("writing_proofread",manuscript);
     const isRevision=s.attempts.some(row=>row.step_key==="writing_review" && row.output_text?.startsWith("VERDICT: REPAIR"));
     result=await reviewWritingCandidate({
       prompt,artifact:manuscript,candidate:creativeCandidate(chosen.key,candidateState,{},workingDraft,concept),previous:stopped?.editorial_consensus,
       review:reviewPrompt=>modelText(reviewPrompt,imageData,lyricStage ? "editorial-lyrics" : "editorial",isRevision),
     });
   }else if(confirmedWriting && !approvedReplacement){
     result={text:workingDraft.output_text,provider:"verified-writing-handoff",model:null};
   }else if(approvedReplacement && chosen.key==="writing_rewrite"){
     result={text:approvedReplacement.content,provider:"project-source",model:null};
   }else if(chosen.key==="audio_direction" && ["idea_to_publish_audio","song_video","song_video_publish"].includes(s.run.workflow)){
     const manuscript=reviewedSongManuscript(s);
     requireWritingArtifact("reviewed manuscript",manuscript);
     result=await writeSunoDirection(prompt,manuscript,modelText);
   }else if(chosen.key==="audio_select_tool" && reviewedSongManuscript(s)){
     const direction=s.steps.find(item=>item.step_key==="audio_direction" && item.status==="passed");
     if(!direction?.output_text?.startsWith("SUNO LYRICS\n") || !direction.output_text.includes("\n\nSUNO STYLE\n")){
       throw Error("The verified music direction and separate Suno fields are required");
     }
     result={text:"Selected Suno Custom for this exact music direction. Lyrics and Style are separate. The provider job requires an owned connection and exact generation approval.",provider:"canonical-suno-route",model:null};
   }else if(chosen.agent==="audio_reviewer"){
     result=await reviewSoundtrack(token,s,chosen,rulebook,projectRules);
   }else if(chosen.agent==="visual_tool_selector"){
     if(!visualToolInventory?.configured)throw Error("Image provider selection is blocked: OPENAI_API_KEY or CBTED_IMAGE_MODEL is not configured.");
     result={text:"Selected configured private image tool: "+visualToolInventory.provider+" / "+visualToolInventory.model+". This records tool selection only. Generation remains deferred to visual_generate_1 and still requires its separate approval; no image was generated and no credits were spent.",provider:"backend-config",model:visualToolInventory.model};
   }else if(savedVisual){
     result={text:savedCandidate.artifact,provider:stopped.provider,model:stopped.model,response_id:stopped.response_id};
   }else result=chosen.kind==="text"?await modelText(prompt,imageData,isReview,Boolean(actual.evidence?.creative_revision) || ["writing_synthesizer","writing_reviewer","writing_proofreader"].includes(chosen.agent) && s.attempts.some(x=>x.step_key==="writing_review" && x.output_text?.startsWith("VERDICT: REPAIR")),null,null,Boolean(visualDraftRules)):await runImage(
    other.find(x=>x.step_key==="visual_prompt_"+chosen.key.split("_").pop())?.output_text||prompt,user,s.run.project_id,token,rules,soundtrack?.reference_ids||[]);
   if(writingSource)requireWritingArtifact(chosen.key,result.text);
   if(chosen.kind==="text" && !result.rejected) {
      result=await reviewStageArtifact({
        step:chosen.key,prompt,result,images:imageData,candidate:savedVisual?savedCandidate:creativeCandidate(chosen.key,candidateState,result,workingDraft,concept),
        previous:stopped?.editorial_consensus,
        review:(reviewPrompt,images)=>modelText(reviewPrompt,images,"editorial",Boolean(actual.evidence?.creative_revision)),
      });
    }
   if(chosen.agent==="visual_prompt_writer"){
     const productionPrompt=String(result.text||"").trim();
     if(productionPrompt===chosen.key || productionPrompt.length<200)
       throw Error("Visual prompt writer returned an incomplete placeholder instead of the standalone production prompt");
   }
   let reviewFailed=Boolean(!selectedScorecard && (result.rejected || (isReview&&!reviewPassed(result.text))));
   const reviewFindings=result.findings || (isReview && !selectedScorecard ? result.text : null);
   const candidate=actual.evidence?.creative_candidate || (savedVisual?savedCandidate:null) ||
     (reviewFailed ? creativeCandidate(chosen.key,candidateState,result,workingDraft,concept) : null);
   let scorecard=selectedScorecard;
   if(reviewFailed && candidate?.number===REWRITE_LIMIT && /^VERDICT: REPAIR\b/i.test(reviewFindings)){
     scorecard=await scoreRewrites({
       candidate,attempts:s.attempts,
       previous:actual.evidence?.creative_scorecard,
       score:(role,versions,method,previousScores)=>modelText(
         (method==="absolute" ? "Independently grade these ten rewrites as the "+role+". Use integer scores out of ten." :
           method==="ranked" ? "As the "+role+", rank only these tied rewrites against each other. Give the strongest version 10, the next 9, and continue one point lower per place. Assign each place once and cite specific comparative evidence." :
            "As the "+role+", reassess only these tied rewrites against one another. Score each out of ten. Compare concrete differences side by side and revisit your previous scores where the evidence warrants it.")+
         " Copy each rewrite number, stage key and attempt exactly. Assess quality, brief fidelity and the editorial evidence. Do not rewrite the work.\n"+
         JSON.stringify({brief:s.run.instructions,rules:projectRules,versions,previousScores}),imageData,false,true,versions),
     });
     reviewFailed=scorecard.status!=="selected";
   }
   const reason=scorecard?.status==="incomplete"
     ? "The rewrite scorecard is incomplete. Resume scoring. Recorded scores are kept."
     : result.editorial_consensus?.verdict==="BLOCKED"
       ? result.reason || "The "+result.editorial_consensus.failedRole+" did not complete the assessment. Resume review when the prerequisite is available. The draft and completed assessments are kept."
       : null;
   const acceptedText=scorecard?.status==="selected"
     ? (chosen.key==="writing_review" ? "EDITORIAL SCORECARD: rewrite "+scorecard.winner.number+" selected by combined scores." : scorecard.winner.artifact)
     : ["idea_refine","writing_proofread"].includes(chosen.key) && !reviewFailed
       ? (chosen.key==="idea_refine" ? concept : workingDraft.output_text)
       : result.text;
   const earlyVisualDraft=visualDraftRules?visualDraftEvidence(result.visual_draft,s.run.source_version_id):null;
   const evidence={
     provider:result.provider,model:result.model,response_id:result.response_id||null,lyric_checks:result.lyric_checks,
     ...(result.reasoning_effort?{reasoning_effort:result.reasoning_effort}:{}),
     ...(earlyVisualDraft?{early_visual_draft:earlyVisualDraft}:{}),
     ...(result.reviewed_asset_id?{reviewed_asset_id:result.reviewed_asset_id}:{}),
     ...(result.reviews?{editorial_reviews:result.reviews}:{}),
     ...(result.editorial_consensus?{editorial_consensus:result.editorial_consensus}:{}),
     ...(reviewFindings?{review_findings:reviewFindings}:{}),
     ...(actual.evidence?.creative_revision?{creative_revision:actual.evidence.creative_revision}:{}),
     ...(result.rejected?{reviewer:result.reviewer}:{}),
     ...(candidate?{creative_candidate:candidate}:{}),
     ...(scorecard?{creative_scorecard:scorecard}:{}),
     ...(reason?{reason}:{}),
     ...(scorecard?.status==="selected"&&chosen.key==="writing_review"?{
       check:"three_role_scorecard",selected_manuscript:scorecard.winner.artifact,selected_review_round:scorecard.winner.number,
     }:{}),
     ...(approvedReplacement?{imported_source_version_id:approvedReplacement.id,check:chosen.key==="writing_proofread"?"approved_replacement_proofread":"approved_replacement_imported"}:scorecard?.status==="selected"?{}:{check:"provider_returned_and_recorded"}),
   };
   finishing=true;
   const receipt=await mutate("cbted_finish_production_step",{
     p_run:s.run.id,p_step:chosen.key,p_result:reviewFailed?"failed":"passed",
     p_text:reviewFailed ? reviewFindings : acceptedText || null,p_asset:result.asset_id||null,p_evidence:evidence,
   });
   return {
     executed:true,step:chosen.key,kind:chosen.kind,asset_id:result.asset_id||null,review_failed:reviewFailed,
     revision_cycle_reopened:receipt?.creative_revision_reopened===true,
     ...(reason ? {reason} : receipt?.reason ? {reason:receipt.reason}:{}),
   };
 }catch(e){
   if(e instanceof EditorialCheckpointSaved && checkpoint){
     const receipt=await checkpoint("yield");
     if(!receipt.accepted)throw Error("The exact automatic editorial continuation could not be scheduled.");
     return {executed:false,step:chosen.key,text_checkpoint_saved:true};
   }
   if(!finishing)await mutate("cbted_finish_production_step",{p_run:s.run.id,p_step:chosen.key,p_result:"failed",p_evidence:{
     ...(actual.evidence?.creative_revision?{creative_revision:actual.evidence.creative_revision}:{}),
     ...(e instanceof EditorialProviderTimeout?{error_code:"editorial_provider_timeout"}:{}),
     reason:String(e.message||e).slice(0,300),
   }}).catch(()=>{});
   throw e;
 }
}

async function delegatedNext(body){
 const runId=requiredUUID(body.run_id,"run");
 if(typeof body.credential!=="string" || !/^[a-f0-9]{64}$/.test(body.credential))throw Error("Invalid run delegation");
 const service=workerKey();
 if(!service)throw Error("Delegation service is unavailable");
 const operation=(args)=>requestJSON(ROOT+"/rest/v1/rpc/cbted_delegated_stage",dbHeaders(service),"POST",{p_run:runId,p_secret:body.credential,...args});
 const scope=await operation({p_action:"scope"});
 const snapshot=await state(service,runId);
 if(snapshot.run.project_id!==scope.project_id)throw Error("Run delegation scope changed");
 const working=snapshot.steps.find(step=>step.status==="in_progress" && step.kind==="text");
 if(working) return observeWorkingText(snapshot,scope.owner_id,working,true);
 let ticket=null;
 async function mutate(name,params){
  if(params.p_run!==runId)throw Error("Mismatched run");
  const step=params.p_step;
  if(name==="cbted_claim_production_step"){ticket=await operation({p_action:"claim",p_step:step,p_evidence:{expected_attempt:params.expected_attempt}});return;}
  if(name==="cbted_finish_production_step")return operation({p_action:"finish",p_step:step,p_ticket:ticket,p_result:params.p_result,p_text:params.p_text||null,p_evidence:params.p_evidence});
  if(name==="cbted_retry_production_step"){await operation({p_action:"retry",p_step:step});return;}
  throw Error("Unsupported operation");
 }
 return settleTextSlice(onClaim=>executeOne(service,scope.owner_id,snapshot,mutate,true,onClaim));
}

async function observeWorkingText(snapshot,owner,working,automatic){
 const service=automatic && managedEditorialStep(working) ? workerKey() : null;
 if(service && Date.now()-Date.parse(working.started_at)>=ORPHANED_TEXT_AFTER_MS){
   const recovery=await editorialCheckpoint(service,owner,snapshot.run.id,working.step_key,working.attempt_number,"recover");
   if(recovery.accepted)return {run_id:snapshot.run.id,executed:false,step:working.step_key,text_checkpoint_saved:recovery.recovered};
 }
 return {run_id:snapshot.run.id,executed:false,in_progress:true,step:working.step_key};
}

async function settleTextSlice(execute){
 if(typeof globalThis.EdgeRuntime?.waitUntil!=="function")return execute(null);
 // The short HTTP response acknowledges an actual database claim. The slice
 // checkpoints its work so the next worker can take over when this one exits.
 let observeClaim;
 const claimed=new Promise(resolve=>{observeClaim=resolve;});
 const settled=execute(observeClaim).then(value=>({value}),error=>({error}));
 globalThis.EdgeRuntime.waitUntil(settled.then(()=>undefined));
 let timer;
 const timeout=new Promise(resolve=>{timer=setTimeout(resolve,8000);});
 const early=await Promise.race([settled,Promise.all([claimed,timeout]).then(([step])=>({step}))]);
 clearTimeout(timer);
 if("step" in early)return {executed:false,in_progress:true,step:early.step};
 if("error" in early)throw early.error;
 return early.value;
}
Deno.serve(async(request)=>{
 if(request.method==="OPTIONS")return json({},204);
 const path=new URL(request.url).pathname.split("/").pop();
 if(request.method==="GET"&&path==="health"){
  const global=Deno.env.get("CBTED_ALLOW_PAID_GENERATION")==="true";
  return json({name:"CBTeD Orchestrator",status:"online",global_provider_execution_enabled:global,
   provider_execution_enabled:global || Boolean(configuredRunId()),writing_execution_configured:Boolean(configuredWritingOwnerId()) && writingModelConfigured()});
 }
 if(request.method!=="POST")return json({error:"POST required"},405);
 try{

  const maximum=path==="text-worker"?620000:300000;
  if(Number(request.headers.get("content-length")||0)>maximum)return json({error:"Body too large"},413);
  const input=await request.text();
  if(input.length>maximum)return json({error:"Body too large"},413);
  const body=JSON.parse(input);
  if(!body||typeof body!=="object"||Array.isArray(body))throw Error("Invalid request");
  if(path==="text-worker")return await privateTextWorker(request,body);
  if(path==="delegated-next"){
   try{return json(await delegatedNext(body));}
   catch(e){return json({error:String(e.message||"Delegated continuation unavailable").slice(0,320)},400);}
  }
  const user=await identity(request);
  if(path==="delegation-enable" || path==="delegation-revoke"){
   const run_id=requiredUUID(body.run_id,"run");
   const credential=path==="delegation-enable" ? Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("") : null;
   await requestJSON(ROOT+"/rest/v1/rpc/cbted_set_run_delegation",dbHeaders(user.token),"POST",{p_run:run_id,p_secret:credential});
   return json(credential?{run_id,credential}:{run_id,revoked:true});
  }
  if(path==="plan"){
   const plan=preview(body);
   if(body.intent!=="execute")return json({...plan,created:false,executed:false});
   if(!plan.steps.length)throw Error("No executable work in plan");
   await requireProject(user.token,body.project_id);
   const instructions=String(body.instructions||"").trim();
   if(!instructions||instructions.length>20000)throw Error("Instructions required (max 20,000 characters)");
   if(["writing_critique","writing_suggestions","writing_line_edit","writing_rewrite"].includes(plan.workflow)&&!body.source_version_id)throw Error("Exact existing source version required");
   if(body.source_version_id){
    requiredUUID(body.source_version_id,"source version");
    const src=await rest(user.token,"source_versions",{id:"eq."+body.source_version_id,project_id:"eq."+body.project_id,limit:"1"});
    if(src.length!==1)throw Error("Source version does not belong to the project");
   }
   const run_id=await rpc(user.token,body.studio_launch===true?"cbted_prepare_studio_production":"cbted_prepare_production",{
    p_project:body.project_id,p_request:body.request_id||crypto.randomUUID(),
    p_workflow:plan.workflow,p_instructions:instructions,
    p_source:body.source_version_id||null,p_steps:plan.steps
   });
   return json({run_id,created:true,executed:false,workflow:plan.workflow,steps:plan.steps.length});
  }
  if(path==="status")return json(await stateForOwner(user,body.run_id));
  if(path==="reviewed-writing-to-suno"){
   const run_id=await rpc(user.token,"cbted_handoff_reviewed_writing_to_suno",{
     p_writing_run:requiredUUID(body.run_id,"Writing run"),
   });
   return json({run_id});
  }
  if(path==="approve"){
   await requireRun(user.token,body.run_id);
   const approval_id=await rpc(user.token,"cbted_decide_production_step",{p_run:body.run_id,p_step:body.step_key,p_decision:body.decision,p_note:body.note||null});
   return json({approval_id,decision:body.decision});
  }
  if(path==="automation"){
   const prefs=await rpc(user.token,"cbted_set_studio_automation",{
     p_run:requiredUUID(body.run_id,"run"),p_mode:body.mode,p_sections:body.sections,p_initialize:body.initialize===true,
   });
   return json({automation:prefs});
  }
  if(path==="skip-ideas"){
   if(!["idea_develop","idea_critique","idea_refine"].includes(body.step_key) ||
     !Number.isSafeInteger(body.attempt_number) || body.attempt_number<0)throw Error("An exact Idea Development attempt is required");
   const receipt=await rpc(user.token,"cbted_skip_studio_ideas",{
    p_run:requiredUUID(body.run_id,"run"),p_project:requiredUUID(body.project_id,"project"),
    p_step:body.step_key,p_expected_attempt:body.attempt_number,
   });
   return json({receipt});
  }
  if(path==="execute-next"){
   const s=await state(user.token,body.run_id);
   if(body.continue_reviewed_writing===true && s.run.workflow==="writing" && s.run.status==="completed"){
    const run_id=await rpc(user.token,"cbted_handoff_reviewed_writing_to_suno",{p_writing_run:s.run.id});
    const song=await state(user.token,run_id);
    const next=song.steps.find(step=>step.status!=="passed");
    if(next?.status!=="pending" || !["audio_direction","audio_select_tool"].includes(next.step_key)){
     return json({run_id,executed:false,step:next?.step_key??null});
    }
    const result=await executeOne(user.token,user.id,song,null,true);
    return json({run_id,...result});
   }
   const working=s.steps.find(step=>step.status==="in_progress" && step.kind==="text");
   if(working)return json(await observeWorkingText(s,user.id,working,body.automatic===true));
   const pending=s.steps.find(step=>step.status==="pending");
   if(pending?.kind==="text")
    return json({run_id:s.run.id,...await settleTextSlice(onClaim=>executeOne(user.token,user.id,s,null,body.automatic===true,onClaim))});
   return json(await executeOne(user.token,user.id,s,null,body.automatic===true));
  }
  if(path==="claim"){
   await requireRun(user.token,body.run_id);
   return json(await rpc(user.token,"cbted_claim_production_step",{p_run:body.run_id,p_step:body.step_key}));
  }
  if(path==="finish"){
   const r=await requireRun(user.token,body.run_id);
   const steps=await rest(user.token,"production_steps",{run_id:"eq."+r.id,step_key:"eq."+body.step_key,limit:"1"});
   if(steps.length!==1)throw Error("Stage not found");
   if(body.result==="passed"&&steps[0].kind==="publish")throw Error("Only the publishing service can confirm a post");
   if(body.result==="passed"&&["image","video","audio"].includes(steps[0].kind)){
    const assets=await rest(user.token,"assets",{id:"eq."+requiredUUID(body.asset_id,"asset"),project_id:"eq."+r.project_id,limit:"1"});
    if(assets.length!==1)throw Error("Persisted owned asset missing");
    const h=await fetch(ROOT+"/storage/v1/object/info/cbted-project-assets/"+assets[0].storage_path,
      {method:"GET",headers:{apikey:key(),Authorization:"Bearer "+user.token}});
    if(!h.ok)throw Error("Storage object could not be verified");
   }
   if(body.result==="passed"&&steps[0].studio==="writing"){
    try{requireWritingArtifact(steps[0].step_key,body.text);}catch(e){
     await rpc(user.token,"cbted_finish_production_step",{p_run:r.id,p_step:steps[0].step_key,p_result:"failed",p_evidence:{external:true,reason:e.message}});
     throw e;
    }
   }
   return json(await rpc(user.token,"cbted_finish_production_step",{
    p_run:r.id,p_step:body.step_key,p_result:body.result,p_text:body.text||null,
    p_asset:body.asset_id||null,p_evidence:{external:true,claimed_check:body.evidence||null}
   }));
  }
  if(path==="retry"){
   await requireRun(user.token,body.run_id);
   return json({retried:await rpc(user.token,"cbted_retry_production_step",{p_run:body.run_id,p_step:body.step_key})});
  }
  if(path==="repair-invalid-prompt"){
   await requireRun(user.token,body.run_id);
   return json({repaired:await rpc(user.token,"cbted_repair_invalid_visual_prompt",{p_run:body.run_id,p_step:body.step_key})});
  }
  return json({error:"Unknown action"},404);
 }catch(e){return json({error:String(e?.message||"Action rejected").slice(0,350)},400);}
});
