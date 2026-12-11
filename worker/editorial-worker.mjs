import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const MODEL = "gpt-5.4";
const PROVIDER = "https://api.openai.com/v1";
const LEASE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const REQUEST_FIELDS = new Set(["model", "reasoning", "store", "text", "input", "max_output_tokens"]);

export function workerConfig(env) {
  const origin = new URL(env.CBTED_DATABASE_URL ?? "");
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" ||
      origin.search || origin.hash || !/^[a-f0-9]{64}$/.test(env.CBTED_TEXT_WORKER_KEY ?? "") ||
      !env.CBTED_PUBLISHABLE_KEY || !env.OPENAI_API_KEY || !env.CBTED_WORKER_SPOOL) {
    throw Error("The worker needs its HTTPS project, publishable key, worker key, OpenAI credential and local spool folder.");
  }
  return {
    gateway: new URL("/functions/v1/cbted-orchestrator/text-worker", origin),
    publicKey: env.CBTED_PUBLISHABLE_KEY,
    workerKey: env.CBTED_TEXT_WORKER_KEY,
    openaiKey: env.OPENAI_API_KEY,
    spool: env.CBTED_WORKER_SPOOL,
  };
}

async function gateway(config, action, fields, request) {
  const response = await request(config.gateway, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { apikey: config.publicKey, "x-cbted-worker-key": config.workerKey, "content-type": "application/json" },
    body: JSON.stringify({ action, ...fields }),
  });
  if (!response.ok) throw Error(`The Studio work queue returned HTTP ${response.status}.`);
  const value = await response.json();
  if (value.authorized !== true) throw Error("Studio did not verify the worker credential.");
  return value;
}

export async function checkWorker(config, request = fetch) {
  const response = await request(`${PROVIDER}/models/${MODEL}`, {
    headers: { Authorization: `Bearer ${config.openaiKey}` },
    redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw Error(`OpenAI could not verify the worker's access to ${MODEL} (HTTP ${response.status}).`);
  const { enabled } = await gateway(config, "ping", {}, request);
  return { gateway: "verified", provider: "verified", enabled };
}

async function providerResult(config, body, request, deadline) {
  if (!body || body.model !== MODEL || body.store !== false || Object.keys(body).some(key => !REQUEST_FIELDS.has(key)) ||
      typeof body.text?.format?.schema !== "object" || !Array.isArray(body.input)) {
    return { error: "invalid_result" };
  }
  let response;
  try {
    response = await request(`${PROVIDER}/responses`, {
      method: "POST", redirect: "error", signal: deadline,
      headers: { Authorization: `Bearer ${config.openaiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return { error: deadline.aborted ? "timeout" : "connection" };
  }
  if (response.status === 401 || response.status === 403) return { error: "authorization" };
  if (response.status === 429) return { error: "rate_limit" };
  if (!response.ok) return { error: response.status === 408 ? "timeout" : "provider" };

  try {
    const payload = await response.json();
    if (typeof payload.id !== "string" || payload.status !== "completed" || !Array.isArray(payload.output)) {
      return { error: "invalid_result" };
    }
    const result = { response: { id: payload.id, status: payload.status, output: payload.output } };
    return Buffer.byteLength(JSON.stringify(result)) < 550_000 ? result : { error: "invalid_result" };
  } catch {
    return { error: deadline.aborted ? "timeout" : "invalid_result" };
  }
}

// A provider reply is written locally before sending its lease receipt. On an
// acknowledgement failure a restarted process can resend the saved reply.
export async function runWorkerTick(config, request = fetch, { deadline = () => AbortSignal.timeout(240_000) } = {}) {
  await mkdir(config.spool, { recursive: true, mode: 0o700 });
  const spool = await lstat(config.spool);
  if (!spool.isDirectory() || (spool.mode & 0o077)) throw Error("The worker spool folder must be private to its owner.");
  const files = await readdir(config.spool);
  for (const file of files.filter(name => name.endsWith(".json") && LEASE_ID.test(name.slice(0, -5)))) {
    const path = join(config.spool, file);
    const result = JSON.parse(await readFile(path, "utf8"));
    const receipt = await gateway(config, "finish", { lease: file.slice(0, -5), result }, request);
    if (receipt.accepted !== true && receipt.stale !== true) throw Error("Studio could not confirm this exact saved response.");
    await rm(path, { force: true });
  }

  const { job } = await gateway(config, "take", {}, request);
  if (!job) return false;
  if (!LEASE_ID.test(job.lease)) throw Error("Studio did not return a valid worker lease.");
  const path = join(config.spool, `${job.lease}.json`);
  const heartbeat = setInterval(() => { void gateway(config, "ping", {}, request).catch(() => {}); }, 25_000);
  heartbeat.unref();
  let result;
  try {
    result = await providerResult(config, job.request, request, deadline());
  } finally {
    clearInterval(heartbeat);
  }
  await writeFile(`${path}.tmp`, JSON.stringify(result), { flag: "wx", mode: 0o600, flush: true });
  await rename(`${path}.tmp`, path);
  const receipt = await gateway(config, "finish", { lease: job.lease, result }, request);
  if (receipt.accepted !== true && receipt.stale !== true) throw Error("Studio could not confirm the worker response.");
  await rm(path, { force: true });
  return true;
}

async function main() {
  const config = workerConfig(process.env);
  const health = await checkWorker(config);
  if (process.argv.includes("--check")) {
    process.stdout.write(JSON.stringify(health) + "\n");
    return;
  }
  const shutdown = new AbortController();
  process.on("SIGINT", () => shutdown.abort());
  process.on("SIGTERM", () => shutdown.abort());
  let wait = 5_000;
  while (!shutdown.signal.aborted) {
    try {
      wait = await runWorkerTick(config) ? 1_000 : Math.min(30_000, Math.max(5_000, wait * 1.5));
    } catch {
      console.error("Studio worker will retry the queue connection. No provider request will be replayed.");
      wait = 30_000;
    }
    if (!shutdown.signal.aborted) await pause(wait, undefined, { signal: shutdown.signal }).catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message === "Invalid URL" ? "Set the Studio database HTTPS URL." : error.message);
    process.exitCode = 1;
  });
}
