import { editorialRules } from "./editorial-rules/index.mjs";
import { EditorialCheckpointSaved, EditorialProviderTimeout, EditorialWorkerError } from "./editorial-execution.mjs";

const writingReviews = { writing_critique: "critic", writing_edit: "editor" };
const ideaReviews = { idea_critique: "critic", idea_refine: "editor" };
const stageCriteria = {
  story_storyboard: { section: "storyboard", detail: "Review the initial scene sequence against the exact approved source and available measured song timing." },
  animation_storyboard: { section: "storyboard", detail: "Review the animation storyboard against the approved storyboard, verified inputs and actual recording when supplied." },
  animation_motion_plan: { section: "video-prompts", detail: "Review the prompts against the exact stills and measured shot timing supplied for this stage." },
};

export function editorialDraftRules(step) {
  const section = { idea_develop: "ideas", writing_draft: "writing", writing_rewrite: "writing" }[step] ?? stageCriteria[step]?.section;
  return section ? editorialRules[section].writer : null;
}

export function editorialRead(step, state) {
  if (ideaReviews[step]) return { section: "ideas", role: ideaReviews[step] };
  if (writingReviews[step] && state.steps.some(row => row.step_key === "writing_draft")) {
    return { section: "writing", role: writingReviews[step] };
  }
  return null;
}

export const REWRITE_LIMIT = 10;
export const EDITORIAL_SCORE_FLOOR = 9;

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

export async function scoreRewrites({ candidate, attempts, previous, score }) {
  const versions = [...attempts.map(row => row.evidence?.creative_candidate), candidate]
    .filter(version => version?.writer === candidate.writer && version.number > 0);
  const ordered = Array.from({ length: REWRITE_LIMIT }, (_, index) => versions.find(
    version => version.number === index + 1,
  ));
  if (candidate.number !== REWRITE_LIMIT || ordered.some(version => !version)) {
    return { status: "incomplete", versions: ordered.filter(Boolean), scores: {} };
  }
  const scores = await ballots(ordered, previous?.scores, score, "absolute");
  if (roles.some(role => !scores[role])) return { status: "incomplete", versions: ordered, scores };
  const initial = grade(ordered, scores);
  const result = {
    status: "regrading", versions: ordered, scores, totals: initial.totals,
    rounds: [], leaders: initial.leaders.map(version => version.number), winner: null,
  };
  let leaders = initial.leaders;
  let stalled = false;
  for (const round of previous?.rounds ?? []) {
    const method = round.method ?? "relative";
    if (leaders.length === 1 || !roles.every(role => validScores(round.scores?.[role]?.entries, leaders, method))) break;
    const outcome = rankRound(leaders, round.scores, method);
    result.rounds.push(outcome.receipt);
    stalled = outcome.leaders.length === leaders.length;
    leaders = outcome.leaders;
  }
  result.leaders = leaders.map(version => version.number);
  if (leaders.length === 1) return { ...result, status: "selected", winner: leaders[0] };
  // Persist all thirty absolute scores before starting a relative round.
  if (!roles.every(role => validScores(previous?.scores?.[role]?.entries, ordered))) return result;
  const method = stalled ? "ranked" : "relative";
  const saved = (previous.pendingMethod ?? "relative") === method ? previous.pendingScores : undefined;
  const relative = await ballots(leaders, saved, score, method, result.rounds.at(-1)?.scores ?? scores);
  if (roles.some(role => !relative[role])) return { ...result, status: "incomplete", pendingScores: relative, pendingMethod: method };
  const outcome = rankRound(leaders, relative, method);
  result.rounds.push(outcome.receipt);
  result.leaders = outcome.leaders.map(version => version.number);
  return outcome.leaders.length === 1
    ? { ...result, status: "selected", winner: outcome.leaders[0] }
    : result;
}

function rankRound(versions, scores, method) {
  const { totals, leaders } = grade(versions, scores);
  const receipt = { method, scores, totals, combinedLeaders: leaders.map(version => version.number) };
  if (method !== "ranked" || leaders.length === 1) return { receipt, leaders };
  // All three ordered ballots count in the combined ranking above. If their
  // combined ranks still tie, the senior editor's strict ordering decides.
  const seniorChoice = scores.editor.entries
    .filter(entry => leaders.some(version => version.number === entry.rewrite))
    .sort((left, right) => right.score - left.score)[0];
  return {
    receipt: { ...receipt, resolution: "senior-editor-after-equal-combined-ranks", selectedRewrite: seniorChoice.rewrite },
    leaders: leaders.filter(version => version.number === seniorChoice.rewrite),
  };
}

async function ballots(versions, previous, score, method, lastRound) {
  const entries = [];
  for (const role of roles) {
    try {
      const saved = previous?.[role];
      if (validScores(saved?.entries, versions, method)) {
        entries.push([role, saved]);
        continue;
      }
      const priorEntries = lastRound?.[role]?.entries.filter(entry => versions.some(version => version.number === entry.rewrite));
      const receipt = await score(role, versions, method, priorEntries);
      if (validScores(receipt?.entries, versions, method)) entries.push([role, receipt]);
    } catch (error) {
      if (error instanceof EditorialCheckpointSaved) throw error;
      // The other valid receipts are still persisted with the attempt.
    }
  }
  return Object.fromEntries(entries);
}

function grade(versions, scores) {
  const totals = versions.map(version => roles.reduce((total, role) =>
    total + scores[role].entries.find(entry => entry.rewrite === version.number).score, 0));
  const highest = Math.max(...totals);
  return { totals, leaders: versions.filter((_, index) => totals[index] === highest) };
}

function validScores(entries, versions, method) {
  if (method === "ranked" && (!Array.isArray(entries) || new Set(entries.map(entry => entry?.score)).size !== versions.length ||
    entries.some(entry => !Number.isInteger(entry?.score) || entry.score < 11 - versions.length))) return false;
  return Array.isArray(entries) && entries.length === versions.length && versions.every(version =>
    entries.filter(entry => entry?.rewrite === version.number && entry.step === version.step &&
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
const scoredVerdict = "\nIndependently score this exact version from 0 to 10. A PASS requires at least 9/10 and no material fault. Any score below 9/10 must include specific evidence and a repair. Use a null score only when blocked by a missing prerequisite.";

export function reviewerPrompt(base, direction, artifact, scored = false) {
  return base + "\n\n" + direction + independentVerdict + (scored ? scoredVerdict : "") + "\n\nEXACT WORK UNDER REVIEW\n" + artifact;
}

function verdictFor(receipt) {
  const verdict = receipt?.text?.match(/^VERDICT: (PASS|REPAIR|BLOCKED)\s*\n\s*\S/)?.[1];
  const valid = Number.isInteger(receipt?.score) && receipt.score >= 0 && receipt.score <= 10;
  if (verdict === "BLOCKED" || !valid || !verdict) return "BLOCKED";
  return verdict === "REPAIR" || receipt.score < EDITORIAL_SCORE_FLOOR ? "REPAIR" : "PASS";
}

function versionLink(candidate) {
  if (!candidate) return null;
  const { writer, number, step, attempt } = candidate;
  return { writer, number, step, attempt };
}

function sameVersion(left, right) {
  return Boolean(left && right && left.writer === right.writer && left.number === right.number &&
    left.step === right.step && left.attempt === right.attempt);
}

export async function reviewEditorialSection({ section, prompt, artifact, candidate, review, through = "editor", previous }) {
  const version = versionLink(candidate);
  const saved = sameVersion(previous?.version, version) ? previous.receipts : {};
  const receipts = {};
  let failedRole = null;
  let verdict = "PASS";
  for (const role of roles) {
    let receipt = saved?.[role];
    if (verdictFor(receipt) !== "PASS") {
      try {
        receipt = await review(reviewerPrompt(prompt, "Act as the independent " + role + ". " + editorialRules[section][role], artifact, true));
      } catch (error) {
        if (error instanceof EditorialCheckpointSaved) throw error;
        receipt = error instanceof EditorialProviderTimeout || error instanceof EditorialWorkerError
          ? { text: "VERDICT: BLOCKED\n" + error.message, reason: error.message }
          : { text: "VERDICT: BLOCKED\nThe review provider did not return a completed assessment." };
      }
    }
    receipts[role] = receipt;
    verdict = verdictFor(receipt);
    if (verdict !== "PASS") {
      failedRole = role;
      break;
    }
    if (role === through) break;
  }
  const reviews = Object.fromEntries(roles.flatMap(role => [
    [role, receipts[role]?.text ?? null],
    [`${role}_score`, receipts[role]?.score ?? null],
    [`${role}_response_id`, receipts[role]?.response_id ?? null],
    [`${role}_lyric_checks`, receipts[role]?.lyric_checks ?? null],
  ]));
  const findings = "VERDICT: " + verdict + "\n\n" + Object.entries(receipts).map(([role, receipt]) =>
    role + (Number.isInteger(receipt?.score) ? " " + receipt.score + "/10" : "") + "\n" +
    (receipt?.text ?? "No completed assessment was received.")).join("\n\n");
  const last = Object.values(receipts).at(-1) ?? {};
  return {
    ...last, text: findings, findings, reviews,
    editorial_consensus: { version, receipts, through, verdict, failedRole },
    rejected: verdict !== "PASS", reviewer: failedRole,
  };
}

export function reviewWritingCandidate(input) {
  return reviewEditorialSection({ ...input, section: "writing" });
}

export async function reviewStageArtifact({ step, prompt, result, review, images, candidate, previous }) {
  const stage = stageCriteria[step];
  if (!stage) return result;
  const checks = await reviewEditorialSection({
    section: stage.section, prompt: prompt + "\n\n" + stage.detail, artifact: result.text, candidate, previous,
    review: assessment => review(assessment, images),
  });
  return {
    ...result, reviews: checks.reviews, editorial_consensus: checks.editorial_consensus,
    ...(checks.rejected ? { rejected: true, reviewer: checks.reviewer, findings: checks.findings } : {}),
  };
}
