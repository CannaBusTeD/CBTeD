const writingReviews = {
  writing_critique: "Act as the critic. Find exact repetitions, clichés, formulaic phrasing, narrative gaps and any stage-specific fault. Cite the actual words and explain how they fail.",
  writing_edit: "Act as the editor after the critic. Judge the actual draft as a whole, including movement, structure, repetition, audience and, for lyrics, sung cadence and breath. Report concrete repairs without rewriting.",
};

const ideaReviews = {
  idea_critique: "Act as the critic of the developed concept. Find generic AI tropes, unsupported assumptions, unclear hooks and contradictions. Cite the actual wording.",
  idea_refine: "Act as the editor after the critic. Judge whether the exact developed concept fulfils the creator's brief as a whole and can be carried forward by the writer. Return a verdict without replacing the concept.",
};

const stageCriteria = {
  story_storyboard: "Check the actual scene sequence for continuity, visual sameness, source fidelity and coverage of the selected recording's measured timing when supplied.",
  animation_storyboard: "Check the actual sequence, inputs, shot continuity, camera and timing against the approved storyboard and real recording when supplied.",
  animation_motion_plan: "Check each image-to-video prompt against the verified still and shot timing. Check feasible motion, framing, continuity, camera movement and drift from the approved image.",
};

export const reviewDirection = (step, state) =>
  ideaReviews[step] || (state.steps.some(row => row.step_key === "writing_draft") ? writingReviews[step] : null);

export const REWRITE_LIMIT = 10;

export function creativeCandidate(key, state, result, manuscript, concept) {
  let writer;
  let artifact;
  if (ideaReviews[key]) {
    writer = state.steps.find(row => row.step_key === "idea_develop");
    artifact = concept;
  } else if (writingReviews[key] || ["writing_review", "writing_proofread"].includes(key)) {
    writer = state.steps.find(row => row.step_key === "writing_draft") ??
      state.steps.find(row => row.step_key === "writing_rewrite");
    artifact = manuscript?.output_text;
  } else if (stageCriteria[key]) {
    writer = state.steps.find(row => row.step_key === key);
    artifact = result.text;
  }
  if (!writer || !artifact) return null;
  const version = manuscript && key.startsWith("writing_") ? manuscript : writer;
  return {
    writer: writer.step_key,
    number: writer.evidence?.creative_revision?.number ?? 0,
    step: version.step_key,
    attempt: version.attempt_number + Number(Boolean(stageCriteria[key])),
    artifact,
  };
}

const roles = ["writer", "critic", "editor"];
const maximumRelativeRounds = 3;

export async function scoreRewrites({ candidate, attempts, previous, score }) {
  const versions = [...attempts.map(row => row.evidence?.creative_candidate), candidate]
    .filter(version => version?.writer === candidate.writer && version.number > 0);
  const ordered = Array.from({ length: REWRITE_LIMIT }, (_, index) => versions.find(
    version => version.number === index + 1,
  ));
  if (candidate.number !== REWRITE_LIMIT || ordered.some(version => !version)) {
    return { status: "incomplete", versions: ordered.filter(Boolean), scores: {} };
  }
  const scores = await ballots(ordered, previous?.scores, score, false);
  if (roles.some(role => !scores[role])) return { status: "incomplete", versions: ordered, scores };
  const initial = grade(ordered, scores);
  const result = {
    status: "regrading", versions: ordered, scores, totals: initial.totals,
    rounds: [], leaders: initial.leaders.map(version => version.number), winner: null,
  };
  let leaders = initial.leaders;
  for (const round of previous?.rounds ?? []) {
    if (!roles.every(role => validScores(round.scores?.[role]?.entries, leaders, true))) break;
    const graded = grade(leaders, round.scores);
    result.rounds.push({ scores: round.scores, totals: graded.totals });
    leaders = graded.leaders;
  }
  if (leaders.length === 1) return { ...result, status: "selected", winner: leaders[0] };
  result.leaders = leaders.map(version => version.number);
  // Regrade in another claimed tick. Each fully recorded round only compares the
  // current tied leaders. A fixed adjudication boundary prevents endless same-score calls.
  if (!previous?.scores || previous.status === "incomplete" && !previous.rounds && !previous.pendingScores) return result;
  if (result.rounds.length < maximumRelativeRounds) {
    const relative = await ballots(leaders, previous.pendingScores, score, true);
    if (roles.some(role => !relative[role])) return { ...result, status: "incomplete", pendingScores: relative };
    const graded = grade(leaders, relative);
    result.rounds.push({ scores: relative, totals: graded.totals });
    return graded.leaders.length === 1
      ? { ...result, status: "selected", winner: graded.leaders[0], leaders: graded.leaders.map(version => version.number) }
      : { ...result, leaders: graded.leaders.map(version => version.number) };
  }
  try {
    const adjudication = await score("editor", leaders, "adjudication", { initial: scores, rounds: result.rounds });
    if (validScores(adjudication?.entries, leaders, true)) {
      const highest = Math.max(...adjudication.entries.map(entry => entry.score));
      return {
        ...result, status: "selected", adjudication,
        winner: leaders.find(version => adjudication.entries.some(entry => entry.rewrite === version.number && entry.score === highest)),
      };
    }
  } catch {
    // A real provider or proof failure remains resumable on the same last claims.
  }
  return { ...result, status: "incomplete" };
}

async function ballots(versions, previous, score, relative) {
  const result = {};
  for (const role of roles) {
    try {
      const saved = previous?.[role];
      const receipt = validScores(saved?.entries, versions, relative) ? saved : await score(role, versions, relative ? "relative" : "absolute");
      if (validScores(receipt?.entries, versions, relative)) result[role] = receipt;
    } catch {
      // Persist successfully returned ballots with the attempt.
    }
  }
  return result;
}

function grade(versions, scores) {
  const totals = versions.map(version => roles.reduce((total, role) =>
    total + scores[role].entries.find(entry => entry.rewrite === version.number).score, 0));
  const highest = Math.max(...totals);
  return { totals, leaders: versions.filter((_, index) => totals[index] === highest) };
}

function validScores(entries, versions, relative = false) {
  return Array.isArray(entries) && entries.length === versions.length &&
    (!relative || new Set(entries.map(entry => entry.score)).size === versions.length) && versions.every(version =>
    entries.filter(entry => entry.rewrite === version.number && entry.step === version.step &&
      entry.attempt === version.attempt && typeof entry.reason === "string" && entry.reason.trim() && Number.isInteger(entry.score) && entry.score >= 0 && entry.score <= 10).length === 1,
  );
}

export function revisionInput(step) {
  const revision = step?.evidence?.creative_revision;
  if (!revision?.artifact || !revision.findings) return "";
  return "\n\nThe " + revision.reviewer + " rejected this exact working version. Revise the actual artifact using the specific evidence. Preserve the brief and all locked requirements.\n" +
    "BEGIN EXACT PREVIOUS ARTIFACT\n" + revision.artifact + "\nEND EXACT PREVIOUS ARTIFACT\n" + revision.findings;
}

const independentVerdict = "\nReturn PASS only when no material problem remains. Return REPAIR for concrete problems, with exact evidence and an actionable change for each. Use BLOCKED for an unavailable prerequisite. Do not rewrite the work.";

export function reviewerPrompt(base, direction, artifact) {
  return base + "\n\n" + direction + independentVerdict + "\n\nEXACT WORK UNDER REVIEW\n" + artifact;
}

export async function reviewStageArtifact({ step, prompt, result, review, images }) {
  const criteria = stageCriteria[step];
  if (!criteria) return result;
  const critic = await review(reviewerPrompt(prompt, "Act as the critic. Identify formulaic AI imagery or phrasing and concrete execution problems. " + criteria, result.text), images);
  const reviews = { critic: critic.text, critic_response_id: critic.response_id };
  if (!/^VERDICT: PASS\b/.test(critic.text)) {
    return { ...result, rejected: true, findings: critic.text, reviewer: "critic", reviews };
  }
  const editor = await review(reviewerPrompt(prompt, "Act as the editor. Independently judge the work as a whole. " + criteria, result.text), images);
  reviews.editor = editor.text;
  reviews.editor_response_id = editor.response_id;
  return /^VERDICT: PASS\b/.test(editor.text)
    ? { ...result, reviews }
    : { ...result, rejected: true, findings: editor.text, reviewer: "editor", reviews };
}
