# Image-to-Video Prompt Master Guide

## Scope and provenance
This is the **platform-neutral working adaptation** of the user's three-page image-to-video prompting guide. It retains the creative method: temporal change rather than static-image description, four motion vectors, chronological action, purposeful camera direction, audio direction, and continuity across extensions.

The original uploaded document includes some platform-specific technical claims, model names, and fixed ten-second segment examples. Those are **not universal engine guarantees**. This adaptation does not overwrite the original source; it distinguishes general prompting technique from capabilities that must be checked in the selected tool.

## Core principle: describe temporal change
An approved input image already establishes the static appearance, composition and environment. Prompt the **motion delta**: what starts moving, what changes, where the camera travels, how the atmosphere develops, and the final state.

Use the image as visual authority. Preserve identity, geometry and style through the supplied image and tool settings where supported. Do not assume any engine will preserve these perfectly.

## Four coordinated motion vectors
**Subject kinetics:** body movement, weight shifts, gestures, eye direction, expression, interaction, physical momentum.

**Camera trajectory:** static, push, pull, tracking, orbital drift, crane/pedestal or other meaningful movement. Describe direction, speed, timing and subject relationship.

**Atmospheric dynamics:** changes in wind, hair/fabric movement, shadows, light, particles, weather and environmental motion when appropriate.

**Acoustic direction:** synchronised Foley, ambience, speech or music only when requested and supported. An explicit `AUDIO:` section is the default writing convention for sound-capable tools. For silent tools, retain sound notes separately for editing rather than assuming the generator will render audio.

## Chronological prompt construction
Begin with the action that must occur immediately. Describe the evolving middle of the shot and finish with the intended end pose, camera state and atmosphere. Keep motion physically coherent with the input image. Do not repeatedly describe static wardrobe, faces, colours or props already visible unless a specific correction or provider limitation makes that necessary.

## Conversational motion prompts

A creator reported a more fluid result after using a short, conversational prompt for a seat-change action. This records feedback on one generated clip, not a benchmark or a guarantee of cut-free motion. Use this method as the starting point for comparable simple action shots, while preserving the creator's requested choreography.

- Give the shot one essential visible action. Write its beginning, movement and settling in simple chronological sentences.
- Let the actual starting image control geometry, identity, lighting and style. Spend the prompt on what changes.
- If another image is only a pose or position guide, use it only for that declared purpose. Do not let it introduce a new room, visual style or scene. Keep required endpoint controls distinct from optional guides.
- Make the camera serve the action with one understandable path. Describe smooth, continuous movement and include the creator's no-cuts instruction. For example: “Smooth transitions between every movement and frame. One continuous take, no cuts.” These words express intent; the returned clip still needs inspection.
- Give background performers concrete ongoing tasks where they are present. Carry the established soft breeze through visible hair, fabric or other suitable details.
- Describe who performs the action and what happens, without finger-by-finger hand anatomy or unnecessary technical micromanagement. Keep source-image anatomy checks and any explicitly required contact constraints separate and intact.
- Use relative pacing such as gradually, as they move, and once they settle. When the creator prefers duration in the generation settings, keep it there; add exact prompt timestamps only when a requested beat genuinely needs them.
- Keep future plot, unrelated reveals and incidental technical detail out of this clip.

The structured template below remains useful as an internal completeness check. For this method, deliver the motion prompt as concise conversational prose rather than turning each check into another instruction block.

## Camera and story
Select a purposeful camera path. A slow push-in can build intimacy or tension; an orbit reveals depth and relationships; tracking follows action; a locked-off shot allows the subject to dominate; a rise or crane movement changes scale and perspective. These are examples, not required effects.

## Optional extended sequence
The source guide illustrates a **three-segment, approximately thirty-second arc**, with an establishing dynamic, a developing shift and a resolution. This is a narrative pattern, not a universal duration requirement.

For a multi-segment task:
- Segment one: initial action, camera path, environment and sound direction.
- Segment two: continue from the **actual verified end frame/pose** of segment one; evolve action, camera and sound while preserving continuity.
- Segment three: continue from the **actual verified end frame/pose** of segment two; resolve movement, framing, atmosphere and sound.

Use the original guide's phrase `LOCK CONSISTENCY: Continue seamlessly from ending pose.` as a prompting technique when appropriate, while recognising that text alone cannot guarantee continuity.

## Prompt template for a single shot
```text
IMMEDIATE ACTION: [specific motion beginning in the first moments].
DEVELOPMENT: [how the subject's motion, emotion and interaction progress].
CAMERA: [purposeful movement, direction, speed and framing progression].
ENVIRONMENT: [relevant evolving lighting, weather, fabric, particles or shadows].
END STATE: [precise final action, pose, camera framing and motion].
AUDIO: [desired synchronised sounds/dialogue/ambience, if supported and requested].
```

The actual submission format may be plain prose if the chosen engine performs better with prose. Do not confuse a convenient template with a verified provider API requirement.

## Production settings are a separate responsibility
The prompting guide **does not** establish universal model menus, aspect-ratio selectors, clip lengths, audio controls, resolution options, upload interfaces, seed settings, extension endpoints or export procedures. These must be handled by a separate **image-to-video operating procedure** that checks the current tool and its supported options.

Before submission verify the approved image, correct image-to-video mode, selected provider/model, aspect ratio, crop behaviour, duration, output resolution, audio settings, reference images, camera controls, cost/credits and destination. After generation verify the actual returned clip, continuity and output dimensions. Do not invent controls absent from the chosen service.

## Boundaries
The same creative method applies across image-to-video tools, but exact syntax and engine features vary. Provider-specific details belong in separately maintained adapters, never in this general guide. The source guide is a prompting method, not a complete executable tool-operation manual.

## User-defined scene boundary
When a user supplies a set of visual references as framing guides, distinguish actual **start/end-frame controls** (only if supported and verified) from optional intermediate composition references. Intermediate references describe camera perspective, pose, lens and geography; they do not create edits. If the user requests a single take, use one continuous temporal motion instruction. Keep camera orbit direction and smooth in/out motion coherent, and do not insert events, future reveals or background plot information beyond this clip. Never guess provider input counts, credit costs or duration support: use the actual provider schema and disclose unverified controls.
