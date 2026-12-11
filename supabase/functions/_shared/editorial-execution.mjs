export class EditorialCheckpointSaved extends Error {}
const EDITORIAL_TIMEOUT_MESSAGE = "The OpenAI text request timed out again while completing this stage.";
export class EditorialProviderTimeout extends Error {
  constructor() {
    super(EDITORIAL_TIMEOUT_MESSAGE);
  }
}

export const ORPHANED_TEXT_AFTER_MS = 7 * 60 * 1000;
const MAX_REQUEST_MS = 85_000;
const EDITORIAL_EFFORTS = ["high", "medium", "low"];
const EFFORT_ORDER = [...EDITORIAL_EFFORTS, "none"];
const LYRIC_REVIEW_PLAN = { efforts: ["low", "none"], maxOutputTokens: 6_000 };

export function editorialRequestPlan(step, priorAttempt) {
  if (step !== "writing_draft") return undefined;
  const evidence = priorAttempt?.evidence;
  const afterTimeout = evidence?.error_code === "editorial_provider_timeout" || evidence?.reason === EDITORIAL_TIMEOUT_MESSAGE;
  return { efforts: afterTimeout ? ["low"] : ["medium", "low"], maxOutputTokens: 9_000 };
}

export function editorialModelTimeRemaining(workerStartedAt, now = Date.now()) {
  // Supabase can reuse an isolate for multiple requests. Keep time for a
  // checkpoint and the canonical stage update before its 150s hosted limit.
  return Math.max(0, Math.min(MAX_REQUEST_MS, 125_000 - (now - workerStartedAt)));
}

export function managedEditorialStep(step) {
  return step?.kind === "text" && !["audio_reviewer", "image_reviewer", "video_reviewer", "release_auditor", "publish_verifier"].includes(step.agent);
}

// Each worker makes at most one fresh Responses call. Completed replies are
// stored in CBTeD's private database and can be replayed by the next worker.
export function checkpointedEditorialRequest(saved, persist, send, timeoutMs = MAX_REQUEST_MS, draftPlan, lyricStage = false) {
  let submitted = false;
  return async function request(body, scoredReview = false) {
    const { efforts = EDITORIAL_EFFORTS, maxOutputTokens } = lyricStage && scoredReview ? LYRIC_REVIEW_PLAN : draftPlan ?? {};
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body)));
    const key = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const previous = saved[key];
    if (previous?.response) return { response: previous.response, effort: previous.effort };
    if (submitted) throw new EditorialCheckpointSaved();
    const previousRank = EFFORT_ORDER.indexOf(previous?.effort);
    const effort = efforts.find(level => EFFORT_ORDER.indexOf(level) > previousRank);
    if (!effort) throw new EditorialProviderTimeout();
    const available = typeof timeoutMs === "function" ? timeoutMs() : timeoutMs;
    if (typeof timeoutMs === "function" && available < (previous || effort === "low" ? 70_000 : 35_000)) {
      throw new EditorialCheckpointSaved();
    }
    submitted = true;
    const signal = AbortSignal.timeout(available);
    let response;
    try {
      const request = { ...body, reasoning: { effort } };
      if (maxOutputTokens) request.max_output_tokens = Math.min(body.max_output_tokens, maxOutputTokens);
      response = await send(request, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      if (effort === efforts.at(-1)) throw new EditorialProviderTimeout();
      await persist(key, { timed_out: true, effort });
      throw new EditorialCheckpointSaved();
    }
    const reply = { id: response.id, status: response.status, output: response.output };
    await persist(key, { response: reply, effort });
    return { response: reply, effort };
  };
}
