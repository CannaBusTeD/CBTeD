# CBTeD controlled production architecture

## Production topology
- **GitHub**: sole tracked source for controller code, agents, migrations, MCP bridge and tests.
- **Supabase**: authenticated project state, append-only approval decisions, atomic stage transitions, private assets and Edge Functions.
- **ChatGPT CBTeD MCP**: project-facing interface. It may prepare and inspect runs. Actual creative work in a native ChatGPT tool must still begin with a successful stage claim and be recorded only after a real output. The server cannot intercept arbitrary native ChatGPT tools, so those tools are not claimed as technically blocked.
- **Controlled backend executor**: can enforce stages for all calls it owns, including OpenAI text and image calls when credentials and explicit paid-execution flag are supplied.

## Agent roster
Writing: author > critic > editor > synthetic-language-pattern auditor > synthesizer > proofreader > reviewer.
Visual: analyst > tool selector > prompt writer > one image generator > actual-image reviewer for each separate image.
Audio: musical director > audio tool selector > audio generator > audio review.
Animation: storyboard > motion prompt > video tool selector > one video generator > actual-video reviewer for each clip > assembly > final release audit.
Idea: idea developer > idea critic > idea refiner.
Story storyboard: scene storyboarder (one scene per planned image).
Publish: publish planner > publisher > publish verifier.
The language auditor flags formulaic phrasing but cannot determine human or AI authorship reliably.

## Editorial handoff folders

The executor opens role rules from `supabase/functions/_shared/editorial-rules/`. The `ideas`, `writing`, `storyboard` and `video-prompts` folders each contain `writer/rules.mjs`, `critic/rules.mjs` and `editor/rules.mjs`. The writer creates the work and reads it against the brief, the critic checks specific problems, and the editor makes the senior editorial judgment. Project rules and the pinned studio rulebook still apply.

An ordinary editorial pass requires all three roles to mark the same exact version as passing and each give it at least 9 out of 10. A failed read sends that version and the cited repairs back to the writer before any later role reads it. A provider or prerequisite failure saves the draft and completed reads for recovery. It does not consume a creative rewrite.

The initial draft is separate from the ten rewrites. Only after rejection of rewrite ten do all three roles score every rewrite. The scorecard persists 30 version-linked scores with reasons. A combined tie reopens only the tied leaders for relative scoring. If the tie does not shrink, all three submit strict relative rankings. A remaining combined tie is resolved by the senior editor's recorded ranking. An incomplete ballot can be resumed, and the scorecard records the evidence for each round.

## Idea to publish workflow (`idea_to_publish`)
One run takes an idea all the way to the platforms, in this order:
1. Craft the idea: `idea_develop` > `idea_critique` > `idea_refine`.
2. Write it: the seven writing stages. `writing_draft` needs the creator's explicit approval, which is the "approve the idea" moment.
3. Storyboard it: `story_storyboard` breaks the approved writing into one scene per planned image.
4. Images: `visual_analysis` > `visual_select_tool` > for each image: prompt > generate (approval) > review.
5. Motion storyboard: `animation_storyboard` > `animation_motion_plan` > `animation_select_tool`.
6. Video: for each clip: generate (approval) > review, then `animation_assembly` (approval) and `release_audit`.
7. Publish: `publish_plan` (per-platform titles, descriptions, privacy, schedule, AI disclosure) > `publish_send` (approval) > `publish_verify`.

For runs with a visual branch, Idea Development drafts picture prompt sketches in the same text request as the concept. The sketches are stored as draft evidence beside the developing idea and are available while Writing continues. The image prompt writer consults sketches from the same run and source version once the reviewed storyboard is ready. The reviewed writing, selected shot and verified references govern the production prompt. Media generation still uses its existing approval.

It does not generate music. Existing workflows are unchanged.
`publish_send` uses the new step kind `publish` in the new studio `publish`. Like media, it always needs its own approval.
Until the publishing service exists, publishing fails closed in three places: the orchestrator refuses to run `publish_send` or `publish_verify`; its external finish route refuses to mark a publish stage passed; and `cbted_finish_production_step` refuses `passed` for any publish stage, whoever calls it.

## Two distinct instructions
- **Plan**: preview the deterministic stages without database mutation or generation.
- **Execute**: register an owned production run. Registration still does not run any generator. Every stage must be explicitly claimed; claim checks required predecessors, locked-rule snapshot, current state and any required step approval. Production creation also verifies that the complete submitted stage graph exactly matches the database's canonical stage sequence for the selected workflow and requested media count. A caller cannot silently omit editorial, proofreading or verification stages.

## Production safety
- Project ownership derives from Supabase Authentication; database transitions are atomic and refuse access to other owners.
- App roles have read-only table privileges. All writes flow through narrow, explicitly granted functions that separately check owner identity.
- Media stage approval is required individually. Revocation supersedes prior approval, and a failed stage blocks advancement.
- Each media output must have an owned asset metadata record **and a real object in the private Supabase Storage bucket** before a stage can pass. The backend external-completion route also checks the object exists. The image reviewer reads the actual private generated image rather than judging only its prompt.
- Passing a production stage means the operation returned a recorded result, not that an external judge proved artistic quality. The next dedicated review agent covers quality.
- Paid API calls are **disabled by default**. They require `OPENAI_API_KEY`, `CBTED_ALLOW_PAID_GENERATION=true`, an explicit per-run paid-call cap `CBTED_MAX_PAID_STEPS_PER_RUN`, and configured `CBTED_TEXT_MODEL` / `CBTED_IMAGE_MODEL` where appropriate. This is an operation cap, not a guaranteed monetary spending limit.
- Video and audio backend adapters have not been connected to generation providers; these stages block rather than pretend completion.
- Completing a studio's rules and actual source selection is a prerequisite for generation. The executor retrieves the full pinned rulebook from CBTeD MCP and fails closed if the context exceeds its maximum size rather than silently truncating the rules.
- One `execute-next` request runs at most one stage. No hidden batch execution.

## API endpoints
POST /functions/v1/cbted-orchestrator/plan with {workflow,intent,project_id,instructions,source_version_id,image_count,video_count}. Intent `plan` previews; `execute` registers a run.
POST /status {run_id}; /approve {run_id,step_key,decision}; /claim {run_id,step_key}; /finish {run_id,step_key,result,text,asset_id}; /retry {run_id,step_key}; /execute-next {run_id}. All POST paths require a real Supabase user bearer.
GET /health reports service status (not user data).

## Deployment checklist
1. Review and merge the feature PR after GitHub Actions syntax and behaviour tests succeed. Its browser Production Controller is in `app/production.html`, linked from `app/index.html`, and uses the existing Supabase browser login.
2. Both production migrations have already been applied to the live CBTeD Supabase project: `20261103131357_create_cbted_production_controller.sql` and `20261103132458_require_existing_private_asset_for_media.sql`. Do not reapply them to the same database.
3. The GitHub deployment secret `SUPABASE_ACCESS_TOKEN` is configured (18 November 2026). Review who can approve the `cbted-production` environment.
4. GitHub-to-Supabase deployment is operational. A merge to `main` touching `supabase/functions/**` runs `deploy-cbted-backend.yml`, which deploys `cbted-orchestrator`, `cbted-mcp` and `cbted-external-review` with `--yes`. It can also be started by hand with workflow_dispatch. Do not hand-deploy these functions any more.
5. Test an authenticated owner preparing a disposable run, inspecting status, blocked claim, explicit approval, real output and stage advancement. Test a second account denied access.
6. Configure provider credentials only after checking costs and terms. Keep live paid generation off until the separate approval workflow is proven.

## Limits
This is an orchestration foundation, not a fully autonomous video-production service. Supabase does not grant control over ChatGPT-native image/video invocations, and model API accounts, production audio/video tools, video assembly, proper monetary budget limits and user acceptance tests still need integration. No finished audio/video claims are permitted without actual assets.

## Verification record, 3 November 2026
- The 23-agent deterministic planner parsed and passed local isolated tests covering intent isolation, dependency checks, per-unit counts and revoked approvals. GitHub Actions also reported passing orchestration/MCP tests.
- Supabase applied the two production migrations successfully and reports the new tables and production RPCs. A rollback-only owner-impersonation test exercised dependency, missing approval, missing media and retry behaviour without an error response.
- `cbted-mcp` authenticated account access was confirmed by successfully listing real CBTeD project records; core master-rule retrieval succeeded.
- The orchestrator and MCP Edge Functions were manually deployed. Live browser UI, paid creative calls, multimodal image judgement, second-user denial and complete media assembly remain unverified.
- Supabase security advisor emits an intentional WARNING for authenticated, ownership-checked `SECURITY DEFINER` RPCs; those functions have explicit `auth.uid()`/owner checks but need a dedicated security review. The project also reports an unrelated existing leaked-password-protection warning.

## Mandatory canonical graph validation

The production creation RPC now recomputes the authoritative stage graph independently of the browser or model, then rejects any plan whose ordered keys, agent roles, dependencies, output types or approval flags differ. Migration `20261103134741_enforce_canonical_production_plan.sql` installs `cbted_canonical_plan` and updates `cbted_prepare_production`. Both helpers are denied direct execution by ordinary client roles. A rollback-only Supabase test confirmed that a one-step image plan is rejected and that the full 2-image plan can advance only after prerequisite stages and explicit approval. This is a structural guard: it does not magically interpret whether the user's natural-language request was understood correctly, so user-visible previews and tests remain necessary.

## Verification record, 18 November 2026 (idea to publish, feature branch)
- Migration `20261118024113_idea_to_publish_workflow.sql` is the live definitions of `cbted_canonical_plan`, `cbted_prepare_production` and `cbted_finish_production_step`, checked byte for byte against the live database by checksum, with additions only.
- It was applied to the live database on 18 November 2026, with Ted's approval. The file is named after the version Supabase recorded. Live checks after applying:
  - The fingerprint of all 445 valid existing-workflow plans was unchanged.
  - The 400 idea-to-publish plans, the three function bodies and the three constraints matched the locally tested versions by checksum.
  - A rollback-only owner test on live confirmed registration (26 stages), the idea approval gate, the publishing approval gate and fail-closed publishing. It saved nothing.
- `cbted-orchestrator` was deployed as version 5 from this branch. The deployed files were read back and matched GitHub byte for byte.
- The first deploy from GitHub with the new secret (run 44283969795) failed safely. The current Supabase CLI requires `--yes` when a run cannot ask for confirmation, and the CLI reported "Nothing was changed". PR #8 added `--yes`. Run 44284390636 then deployed `cbted-orchestrator` v6, `cbted-mcp` v10 and `cbted-external-review` v3 from commit `0e34af2`.
- Every deployed `cbted-mcp` file was read back and matched GitHub byte for byte. The connector now offers `idea_to_publish`.
- Before that deploy, the live `cbted-mcp` v9 and `cbted-external-review` v2 were also compared with GitHub. They matched, apart from the one intended enum line, so the first automatic deploy changed nothing else.
- `tests/sql/run-check.sh` rebuilt that live schema in a throwaway local PostgreSQL 16 database and applied the migration. Results:
  - All 4,761 other inputs gave identical results before and after. These cover the eight existing workflows plus an unknown workflow name, at every image and clip count from -1 to 21.
  - The database plans matched the JavaScript planner for all 528 checked plans, including all 400 idea-to-publish image and clip counts.
  - All 28 permission and approval scenarios behaved correctly.
  - The check was proven to fail when the migration was deliberately broken.
- Fixed three escaping bugs in the orchestrator. They had never run, because no production run had ever been created.
  - The image size check could never match, so every image generation would have failed.
  - The review verdict check could never match, so every review would have failed, even a real PASS.
  - The review instruction contained a literal `\n`.
  - The checks now live in `production.mjs` (`parseImageSize`, `reviewPassed`) with tests.

## Database migration history reconciliation

The three production migration filenames have been aligned to the versions that Supabase actually recorded when they were applied: `20261103131357`, `20261103132458` and `20261103134741`. Do not recreate or reapply these migrations. Earlier foundation migrations still need a separate history audit against all recorded SQL files before enabling unattended `supabase db push`. Until then, GitHub Actions may validate and deploy Edge Functions, but database migrations must be managed and verified explicitly. The workflow's `SUPABASE_ACCESS_TOKEN` is not configured or tested by this change.
