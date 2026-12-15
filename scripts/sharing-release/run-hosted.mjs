/**
 * One fixed approved release, one existing GitHub environment, no CLI inputs.
 * The management credential and discovered keys stay inside this process.
 * CLI stderr/stdout are captured, never echoed or included in an Error report.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

export const RELEASE = "project-section-sharing-20261215";
export const PROJECT_REF = "dmzzyfiwtosxtyekpbfi";
export const PROJECT_URL = `https://${PROJECT_REF}.supabase.co`;
export const REPOSITORY = "CannaBusTeD/CBTeD";
export const RELEASE_REF = `refs/heads/release/${RELEASE}`;

const execFileAsync = promisify(execFile);
const SAFE_CODE = /^[a-z][a-z0-9_]{2,79}$/;
const SAFE_CHECK = /^[A-Za-z0-9][A-Za-z0-9_.:,' /()-]{0,159}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const FIXTURE_IMAGE_PATH = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/images\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.png$/i;

export class ReleaseFailure extends Error {
  constructor(code) {
    super(SAFE_CODE.test(code) ? code : "release_failed");
    this.name = "ReleaseFailure";
    this.code = this.message;
  }
}

export function readPhase(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "phase,release" ||
    value.release !== RELEASE ||
    (value.phase !== "preflight" && value.phase !== "verify-installed")
  ) {
    throw new ReleaseFailure("invalid_release_phase");
  }
  return value.phase;
}

export function requireReleaseContext(env) {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== REPOSITORY ||
    env.GITHUB_REF !== RELEASE_REF ||
    env.GITHUB_EVENT_NAME !== "push"
  ) {
    throw new ReleaseFailure("release_context_denied");
  }
  if (!env.SUPABASE_ACCESS_TOKEN || /[\r\n]/.test(env.SUPABASE_ACCESS_TOKEN)) {
    throw new ReleaseFailure("management_credential_unavailable");
  }
}

function maskValue(value, output) {
  // GitHub interprets this workflow command without disclosing the value in logs.
  // Context validation guarantees this command is never printed in a local run.
  const escaped = value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  output(`::add-mask::${escaped}\n`);
}

function maskDiscoveredValues(value, output, depth = 0) {
  if (!value || typeof value !== "object" || depth > 8) return;
  for (const [key, nested] of Object.entries(value)) {
    if (/^(api_key|key|value|access_token|refresh_token|service_role_key)$/i.test(key) && typeof nested === "string") {
      maskValue(nested, output);
    } else if (nested && typeof nested === "object") {
      maskDiscoveredValues(nested, output, depth + 1);
    }
  }
}

function verifyLegacyJwt(key, role, now) {
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) {
    throw new ReleaseFailure("legacy_project_keys_unavailable");
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString("utf8"));
  } catch {
    throw new ReleaseFailure("invalid_project_key_claims");
  }
  // This is a provenance/scope preflight, not signature-based authentication.
  // The trusted CLI fetch supplies these keys; actual API calls verify them later.
  if (
    claims.ref !== PROJECT_REF ||
    claims.role !== role ||
    typeof claims.exp !== "number" ||
    claims.exp <= Math.floor(now / 1000)
  ) {
    throw new ReleaseFailure("unexpected_project_key_claims");
  }
  return key;
}

export function extractLegacyKeys(value, output, now = Date.now()) {
  // Register every returned key before inspecting or using any of them.
  maskDiscoveredValues(value, output);
  const rows = Array.isArray(value)
    ? value
    : Array.isArray(value?.api_keys)
      ? value.api_keys
      : Array.isArray(value?.data)
        ? value.data
        : null;
  if (!rows) throw new ReleaseFailure("unexpected_key_discovery_format");
  const pick = (name) => {
    const matches = rows.filter((row) => row && typeof row === "object" && row.name === name);
    if (matches.length !== 1) throw new ReleaseFailure("legacy_project_keys_unavailable");
    return verifyLegacyJwt(matches[0].api_key, name, now);
  };
  return { anonKey: pick("anon"), serviceRoleKey: pick("service_role") };
}

async function discoverKeys(env) {
  try {
    const { stdout } = await execFileAsync(
      "supabase",
      ["projects", "api-keys", `--remote=${PROJECT_REF}`, "--reveal", "--output", "json", "--log-level", "none"],
      {
        env,
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 1_048_576,
        windowsHide: true,
      },
    );
    return JSON.parse(stdout);
  } catch {
    // Error objects from child_process can contain secret stdout/stderr.
    // Do not retain, log, wrap, or return that object.
    throw new ReleaseFailure("project_key_discovery_failed");
  }
}

function safeAcceptance(result) {
  if (!result || typeof result !== "object" || !Array.isArray(result.checks) || !UUID.test(result.runId ?? "")) {
    throw new ReleaseFailure("invalid_acceptance_receipt");
  }
  const checks = result.checks.map((check) => {
    if (!SAFE_CHECK.test(check?.name ?? "") || typeof check?.passed !== "boolean") {
      throw new ReleaseFailure("invalid_acceptance_receipt");
    }
    return { name: check.name, passed: check.passed };
  });
  if (!result.cleanup || typeof result.cleanup.complete !== "boolean" || !Array.isArray(result.cleanup.pending)) {
    throw new ReleaseFailure("invalid_cleanup_receipt");
  }
  const pending = result.cleanup.pending.map((item) => {
    if (item?.kind === "storage-object" && FIXTURE_IMAGE_PATH.test(item.id ?? "") && item.bucket === "cbted-project-assets") {
      return { kind: item.kind, id: item.id, bucket: item.bucket };
    }
    if (item?.kind === "project" && UUID.test(item.id ?? "") && UUID.test(item.ownerId ?? "")) {
      return { kind: item.kind, id: item.id, ownerId: item.ownerId };
    }
    if (item?.kind === "auth-user" && UUID.test(item.id ?? "")) {
      return { kind: item.kind, id: item.id };
    }
    throw new ReleaseFailure("invalid_cleanup_receipt");
  });
  const dates = [result.startedAt, result.finishedAt];
  if (dates.some((value) => typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) || !Number.isFinite(Date.parse(value)))) {
    throw new ReleaseFailure("invalid_acceptance_receipt");
  }
  return {
    ok: result.ok === true && checks.every((check) => check.passed) && result.cleanup.complete,
    runId: result.runId,
    checks,
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    cleanup: { complete: result.cleanup.complete, pendingCount: pending.length, pending },
  };
}

export async function runHosted({
  env = process.env,
  phaseFile,
  discover = discoverKeys,
  acceptance,
  output = (text) => process.stdout.write(text),
  now = () => Date.now(),
} = {}) {
  requireReleaseContext(env);
  const phase = readPhase(phaseFile);
  maskValue(env.SUPABASE_ACCESS_TOKEN, output);
  const keys = extractLegacyKeys(await discover(env), output, now());
  const receipt = {
    release: RELEASE,
    phase,
    projectRef: PROJECT_REF,
    commit: /^[0-9a-f]{40}$/i.test(env.GITHUB_SHA ?? "") ? env.GITHUB_SHA : null,
    recordedAt: new Date(now()).toISOString(),
    keyPreflight: {
      passed: true,
      canonicalRefMatched: true,
      anonRolePresent: true,
      serviceRolePresent: true,
      authenticationVerified: false,
    },
  };
  if (phase === "preflight") {
    return { ...receipt, ok: true, acceptance: { executed: false } };
  }
  const runner = acceptance ?? (await import("./http-acceptance.ts")).runSharingHttpAcceptance;
  const result = await runner({ url: PROJECT_URL, ...keys });
  const safe = safeAcceptance(result);
  return { ...receipt, ok: safe.ok, acceptance: { executed: true, ...safe } };
}

export function failureReceipt(error) {
  return {
    release: RELEASE,
    projectRef: PROJECT_REF,
    ok: false,
    failure: error instanceof ReleaseFailure ? error.code : "hosted_acceptance_failed",
    recordedAt: new Date().toISOString(),
  };
}

async function main() {
  let receipt;
  try {
    const phasePath = new URL("./release-phase.json", import.meta.url);
    const phaseFile = JSON.parse(await readFile(phasePath, "utf8"));
    receipt = await runHosted({ phaseFile });
  } catch (error) {
    receipt = failureReceipt(error);
  }
  const path = resolve("release-checks/hosted-sharing-acceptance.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  process.exitCode = receipt.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fileURLToPath(pathToFileURL(resolve(process.argv[1])))) {
  await main();
}
