const originalWorkflows = new Set([
  "writing", "song_video", "song_video_publish", "idea_to_publish", "idea_to_publish_audio",
]);

function present(value) {
  return typeof value === "string" && value.trim() ? value : null;
}

export function resolveWritingSource(run, version) {
  const canDraft = originalWorkflows.has(run.workflow);
  const ideaSource = version?.source?.source_kind === "idea";
  const content = present(version?.content);
  const ideas = present(version?.ideas);
  const suggestions = present(version?.suggested_text);
  const manuscript = ideaSource && canDraft ? null : content;
  const creatorSource = [
    content && (manuscript ? "Creator source text:\n" : "Creator idea notes:\n") + content,
    ideas && "Creator ideas and optional fragments:\n" + ideas,
    suggestions && "Optional suggestions:\n" + suggestions,
  ].filter(Boolean).join("\n\n");

  return {
    creatorSource,
    manuscript,
    commissionedOriginal: canDraft && (!run.source_version_id || ideaSource || (!manuscript && !!ideas)),
  };
}

const stageReference = /^(?:(?:writing|language)[_-][a-z0-9_-]+|(?:draft|manuscript|artifact|output)\s+(?:id|ref(?:erence)?):\s*[\w-]+)(?:\s*\([^()]+\))?[.:]?$/i;
const heading = /^(?:verse|pre[- ]?chorus|post[- ]?chorus|chorus|refrain|bridge|intro|outro)(?:\s+\d+)?[.:]?$/i;
const placeholder = /^(?:(?:first|working|revised|proofread|exact|complete|writing) )?(?:manuscript|lyrics?|draft|placeholder|critique|language audit|recommendations)(?:\s*\([^()]+\))?[.:]?$/i;

export function hasWritingArtifact(text) {
  if (typeof text !== "string") return false;
  return text.split(/\r?\n/).some(line => {
    const value = line.trim().replace(/^[*_\x60"'“‘[\s]+|[*_\x60"'”’\]\s]+$/g, "");
    return /[\p{L}\p{N}]/u.test(value) &&
      !/^#{1,6}\s|^VERDICT:\s*(?:PASS|REPAIR|BLOCKED)\s*$/i.test(value) &&
      !stageReference.test(value) && !heading.test(value) && !placeholder.test(value);
  });
}

export function requireWritingArtifact(stepKey, text) {
  if (hasWritingArtifact(text)) return;
  throw Error(stepKey.replaceAll("_", " ") + " needs the actual text. The result was empty or contained only a label or placeholder.");
}
