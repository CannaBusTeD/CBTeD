import assert from "node:assert/strict";
import test from "node:test";
import {
  RELEASE,
  RELEASE_REF,
  PROJECT_REF,
  PROJECT_URL,
  REPOSITORY,
  ReleaseFailure,
  extractLegacyKeys,
  failureReceipt,
  readPhase,
  runHosted,
} from "./run-hosted.mjs";

const NOW = 1_800_000_000_000;
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const key = (role, extra = {}) => `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ ref: PROJECT_REF, role, exp: NOW / 1000 + 300, ...extra })}.testsignature`;
const anon = key("anon");
const service = key("service_role");
const keys = () => [{ name: "anon", api_key: anon }, { name: "service_role", api_key: service }];
const env = () => ({
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: REPOSITORY,
  GITHUB_REF: RELEASE_REF,
  GITHUB_EVENT_NAME: "push",
  GITHUB_SHA: "a".repeat(40),
  SUPABASE_ACCESS_TOKEN: "test-management-credential",
});
const phase = (value = "preflight") => ({ release: RELEASE, phase: value });
const successful = () => ({
  ok: true,
  runId: "4c6a9bc0-77ce-4513-b88e-65a0e4902bea",
  checks: [{ name: "private_asset_bytes", passed: true }],
  cleanup: { complete: true, pending: [] },
  startedAt: new Date(NOW).toISOString(),
  finishedAt: new Date(NOW + 1000).toISOString(),
});

test("preflight masks returned keys and never invokes the acceptance harness", async () => {
  const output = [];
  let called = false;
  const report = await runHosted({
    env: env(), phaseFile: phase(), discover: async () => keys(), now: () => NOW,
    output: (text) => output.push(text),
    acceptance: async () => { called = true; return successful(); },
  });
  assert.equal(called, false);
  assert.equal(report.phase, "preflight");
  assert.equal(report.acceptance.executed, false);
  assert.equal(report.keyPreflight.authenticationVerified, false);
  assert.equal(report.ok, true);
  assert.deepEqual(output, [
    "::add-mask::test-management-credential\n",
    `::add-mask::${anon}\n`,
    `::add-mask::${service}\n`,
  ]);
  const serialized = JSON.stringify(report);
  for (const secret of [anon, service, env().SUPABASE_ACCESS_TOKEN]) assert.ok(!serialized.includes(secret));
});

test("local, unrelated, pull-request and changed-branch contexts fail before key access", async () => {
  for (const change of [
    { GITHUB_ACTIONS: "false" },
    { GITHUB_REPOSITORY: "CannaBusTeD/inclusive-video-chorus" },
    { GITHUB_REF: "refs/heads/main" },
    { GITHUB_REF: `${RELEASE_REF}-other` },
    { GITHUB_EVENT_NAME: "pull_request" },
  ]) {
    let accessed = false;
    const output = [];
    await assert.rejects(runHosted({
      env: { ...env(), ...change }, phaseFile: phase(),
      output: (text) => output.push(text),
      discover: async () => { accessed = true; return keys(); },
    }), { code: "release_context_denied" });
    assert.equal(accessed, false);
    assert.deepEqual(output, []);
  }
});

test("a missing management token stops before discovery or harness calls", async () => {
  let accessed = false;
  await assert.rejects(runHosted({
    env: { ...env(), SUPABASE_ACCESS_TOKEN: "" }, phaseFile: phase(),
    output: () => { throw new Error("must not output"); },
    discover: async () => { accessed = true; return keys(); },
  }), { code: "management_credential_unavailable" });
  assert.equal(accessed, false);
});

test("the source-controlled phase accepts no target, extra fields or unknown phase", async () => {
  for (const value of [
    null,
    { ...phase(), url: "https://different-project.supabase.co" },
    { ...phase(), phase: "deploy" },
    { ...phase(), release: "other-release" },
  ]) {
    assert.throws(() => readPhase(value), { code: "invalid_release_phase" });
    let accessed = false;
    await assert.rejects(runHosted({
      env: env(), phaseFile: value, output: () => {},
      discover: async () => { accessed = true; return keys(); },
    }), { code: "invalid_release_phase" });
    assert.equal(accessed, false);
  }
});

test("foreign-project, wrong-role and expired credentials fail closed after masking", () => {
  for (const bad of [
    key("service_role", { ref: "another-project" }),
    key("authenticated"),
    key("service_role", { exp: NOW / 1000 - 1 }),
    "redacted-value",
  ]) {
    const output = [];
    assert.throws(() => extractLegacyKeys([
      { name: "anon", api_key: anon },
      { name: "service_role", api_key: bad },
    ], (line) => output.push(line), NOW), ReleaseFailure);
    assert.ok(output.includes(`::add-mask::${bad}\n`));
  }
});

test("ambiguous key rows and new key-only formats do not silently select a service secret", () => {
  for (const response of [
    [...keys(), { name: "service_role", api_key: service }],
    [{ name: "default", type: "secret", api_key: "sb_secret_test" }],
    { unexpected: keys() },
  ]) assert.throws(() => extractLegacyKeys(response, () => {}, NOW), ReleaseFailure);
  assert.deepEqual(extractLegacyKeys({ api_keys: keys() }, () => {}, NOW), { anonKey: anon, serviceRoleKey: service });
});

test("installed verification passes only the fixed canonical URL and discovered keys", async () => {
  let received;
  const raw = successful();
  raw.internalSecret = service;
  raw.cleanup.debug = anon;
  const report = await runHosted({
    env: env(), phaseFile: phase("verify-installed"),
    discover: async () => keys(), output: () => {}, now: () => NOW,
    acceptance: async (config) => { received = config; return raw; },
  });
  assert.deepEqual(received, { url: PROJECT_URL, anonKey: anon, serviceRoleKey: service });
  assert.equal(report.acceptance.executed, true);
  assert.equal(report.ok, true);
  assert.deepEqual(report.acceptance.cleanup, { complete: true, pendingCount: 0, pending: [] });
  assert.ok(!JSON.stringify(report).includes(service));
  assert.ok(!JSON.stringify(report).includes(anon));
});

test("a failed check or incomplete cleanup cannot produce a successful release receipt", async () => {
  for (const raw of [
    { ...successful(), checks: [{ name: "scope_isolation", passed: false }] },
    { ...successful(), cleanup: { complete: false, pending: [{ kind: "auth-user", id: "2e7e1365-88b6-49df-b637-293e453fc0be" }] } },
    { ...successful(), ok: false },
  ]) {
    const report = await runHosted({
      env: env(), phaseFile: phase("verify-installed"),
      discover: async () => keys(), output: () => {}, now: () => NOW,
      acceptance: async () => raw,
    });
    assert.equal(report.ok, false);
  }
});

test("the repair receipt preserves only validated synthetic IDs and private fixture paths", async () => {
  const user = "2e7e1365-88b6-49df-b637-293e453fc0be";
  const project = "b046b5ed-ad19-4521-a54a-4f4d346c9ad0";
  const asset = "e55448d1-e862-4e16-a4cc-cc1e17683530";
  const expected = [
    { kind: "auth-user", id: user },
    { kind: "project", id: project, ownerId: user },
    { kind: "storage-object", id: `${user}/${project}/images/${asset}.png`, bucket: "cbted-project-assets" },
  ];
  const raw = { ...successful(), ok: false, cleanup: { complete: false, pending: expected.map((item) => ({ ...item, debug: service })) } };
  const report = await runHosted({
    env: env(), phaseFile: phase("verify-installed"),
    discover: async () => keys(), output: () => {}, now: () => NOW,
    acceptance: async () => raw,
  });
  assert.deepEqual(report.acceptance.cleanup.pending, expected);
  assert.equal(report.acceptance.runId, raw.runId);
  assert.ok(!JSON.stringify(report).includes(service));
});

test("a malformed recovery target is excluded instead of entering the artifact", async () => {
  for (const pending of [
    { kind: "auth-user", id: service },
    { kind: "storage-object", id: "existing-user/private-real-file.png", bucket: "cbted-project-assets" },
    { kind: "project", id: "b046b5ed-ad19-4521-a54a-4f4d346c9ad0", ownerId: anon },
  ]) {
    await assert.rejects(runHosted({
      env: env(), phaseFile: phase("verify-installed"),
      discover: async () => keys(), output: () => {}, now: () => NOW,
      acceptance: async () => ({ ...successful(), cleanup: { complete: false, pending: [pending] } }),
    }), { code: "invalid_cleanup_receipt" });
  }
});

test("the failure receipt never includes exception messages, stack, stdout or stderr", () => {
  const failure = new Error(`Sensitive response: ${service}`);
  failure.stdout = anon;
  failure.stderr = env().SUPABASE_ACCESS_TOKEN;
  const report = failureReceipt(failure);
  assert.equal(report.failure, "hosted_acceptance_failed");
  const serialized = JSON.stringify(report);
  for (const secret of [anon, service, env().SUPABASE_ACCESS_TOKEN]) assert.ok(!serialized.includes(secret));
  assert.equal(failureReceipt(new ReleaseFailure("project_key_discovery_failed")).failure, "project_key_discovery_failed");
});
