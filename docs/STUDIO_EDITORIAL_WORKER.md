# Private Studio editorial worker

Supabase keeps the project, permissions, stage claims, exact drafts, scores, approvals and job receipts. The short Studio gateway prepares model requests and checks their results against the existing workflow. The private worker runs the long OpenAI text request outside Supabase. It uses the same approved GPT-5.4 model, inputs, structured output and `store:false` setting. The writer, critic, editor, scoring and media approvals stay in the canonical workflow.

This worker handles eligible **Automatic** text stages, including the text handoff into music and visual work. The existing manual and specialised media routes remain available. The worker cannot generate Suno takes or images, inspect an audio master, choose a take, spend a media quote or publish.

## Host and credentials

Use an always-on owner-controlled iMac or another owner-controlled machine with Node.js 22 or later. It needs outbound HTTPS to the canonical project and OpenAI. It has no listening port. The UGREEN renderer has its own job and does not need to share its signing key.

1. Create a protected local folder and a regular `worker.env` file with mode `0600`. On macOS the installer uses `~/Library/Application Support/CBTeD Studio Worker/worker.env`. Keep the file and the spool outside iCloud Drive and shared NAS folders.
2. Supply `CBTED_DATABASE_URL`, the canonical project's `CBTED_PUBLISHABLE_KEY`, an independent 32-byte random hexadecimal `CBTED_TEXT_WORKER_KEY`, the OpenAI project credential `OPENAI_API_KEY`, and an absolute private `CBTED_WORKER_SPOOL` folder. Store the raw worker key only on the chosen host. The DB record needs its SHA-256 hexadecimal digest.
3. Through the normal authorised database operator path, register the exact creative owner's UUID and the key digest in `public.studio_text_workers` with `enabled=false`. The protected table stores the digest and heartbeat only. The worker cannot access the Supabase service role or a browser's sign-in token.
4. Verify both credentials without generation. On macOS run `sh worker/install-editorial-macos.sh` while signed into that Mac. It runs the check before installing the per-user LaunchAgent. On another host run `node --env-file=/path/to/worker.env worker/editorial-worker.mjs --check`, then supervise the same command without `--check`.
5. Verify a recent heartbeat for that exact owner, confirm the website and gateway are on the matching release, then set `enabled=true` for that owner. Run a bounded owned validation with the creator's approval before treating the switch as complete. Until then Studio keeps its existing hosted continuation.

## Resume or roll back

- While the worker is offline, the eligible stage and outstanding request stay saved. An open Studio page continues when it observes the reply. Closed-browser progression uses the existing run-specific background option.
- A completed model reply is kept in the private local spool until Supabase confirms its exact lease. A lost acknowledgement retries delivery of the reply. A worker interruption with an unknown result becomes a recoverable stage error and leaves the exact attempt in history for inspection before an owner retry.
- If the host must be replaced, disable the worker for the owner first. Drain or reconcile its outstanding request and use the normal exact-stage retry if needed. Rotate the dedicated worker key before another machine takes over. Keep previous drafts, approvals and assets in the same run.
- If OpenAI rejects the credential or reports a limit, the current stage records that reason. Fix the worker connection or wait for the provider limit to reset and retry that stage. Use the same project and run.

Before enabling, the backend, saved queue and Studio observer can be tested with simulated provider replies and an isolated database. A deployed route, passing tests or a worker heartbeat alone does not establish a completed live handoff.
