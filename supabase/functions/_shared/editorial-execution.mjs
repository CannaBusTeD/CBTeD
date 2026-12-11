export class EditorialCheckpointSaved extends Error {}
export class EditorialProviderTimeout extends Error {
  constructor() {
    super("The OpenAI text request timed out again while completing this stage.");
  }
}

export const ORPHANED_TEXT_AFTER_MS = 7 * 60 * 1000;

export function managedEditorialStep(step) {
  return step?.kind === "text" && !["audio_reviewer", "image_reviewer", "video_reviewer", "release_auditor", "publish_verifier"].includes(step.agent);
}

// Each worker makes at most one fresh Responses call. Completed replies are
// stored in CBTeD's private database and can be replayed by the next worker.
export function checkpointedEditorialRequest(saved, persist, send, timeoutMs = 85_000) {
  let submitted = false;
  return async function request(body) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(body)));
    const key = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    const previous = saved[key];
    if (previous?.response) return { response: previous.response, effort: previous.effort };
    if (submitted) throw new EditorialCheckpointSaved();
    submitted = true;
    const effort = previous?.timed_out ? "medium" : "high";
    const signal = AbortSignal.timeout(timeoutMs);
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
