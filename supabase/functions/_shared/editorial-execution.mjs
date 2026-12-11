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
export function checkpointedEditorialRequest(saved, persist, send, timeoutMs = MAX_REQUEST_MS, {
  efforts = EDITORIAL_EFFORTS,
  maxOutputTokens,
} = {}) {
  let submitted = false;
  return async function request(body) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body)));
    const key = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const previous = saved[key];
    if (previous?.response) return { response: previous.response, effort: previous.effort };
    if (submitted) throw new EditorialCheckpointSaved();
    const timeouts = previous?.timeouts ?? Number(previous?.timed_out === true);
    const effort = efforts[timeouts];
    if (!effort) throw new EditorialProviderTimeout();
    const available = typeof timeoutMs === "function" ? timeoutMs() : timeoutMs;
    if (typeof timeoutMs === "function" && available < (timeouts || effort === "low" ? 70_000 : 35_000)) {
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
      if (timeouts + 1 === efforts.length) throw new EditorialProviderTimeout();
      await persist(key, { timeouts: timeouts + 1, effort });
      throw new EditorialCheckpointSaved();
    }
    const reply = { id: response.id, status: response.status, output: response.output };
    await persist(key, { response: reply, effort });
    return { response: reply, effort };
  };
}
