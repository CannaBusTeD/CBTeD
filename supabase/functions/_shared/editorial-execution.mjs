export class EditorialCheckpointSaved extends Error {}
export class EditorialProviderTimeout extends Error {
  constructor() {
    super("The OpenAI text request timed out again while completing this stage.");
  }
}

export const ORPHANED_TEXT_AFTER_MS = 7 * 60 * 1000;
const MAX_REQUEST_MS = 85_000;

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
export function checkpointedEditorialRequest(saved, persist, send, timeoutMs = MAX_REQUEST_MS) {
  let submitted = false;
  return async function request(body) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body)));
    const key = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const previous = saved[key];
    if (previous?.response) return { response: previous.response, effort: previous.effort };
    if (submitted) throw new EditorialCheckpointSaved();
    const available = typeof timeoutMs === "function" ? timeoutMs() : timeoutMs;
    if (typeof timeoutMs === "function" && available < (previous?.timed_out ? 70_000 : 35_000)) {
      throw new EditorialCheckpointSaved();
    }
    submitted = true;
    const effort = previous?.timed_out ? "medium" : "high";
    const signal = AbortSignal.timeout(available);
    let response;
    try {
      response = await send({ ...body, reasoning: { effort } }, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      if (previous?.timed_out) throw new EditorialProviderTimeout();
      await persist(key, { timed_out: true, effort });
      throw new EditorialCheckpointSaved();
    }
    const reply = { id: response.id, status: response.status, output: response.output };
    await persist(key, { response: reply, effort });
    return { response: reply, effort };
  };
}
