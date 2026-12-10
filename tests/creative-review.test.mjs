import assert from "node:assert/strict";
import test from "node:test";
import { EDITORIAL_SCORE_FLOOR, editorialRead, reviewEditorialSection, reviewStageArtifact, reviewWritingCandidate, scoreRewrites } from "../supabase/functions/_shared/creative-review.mjs";

const version = number => ({
  writer: "writing_draft", step: "writing_draft", attempt: number + 1, number, artifact: "Exact draft " + number,
});
const history = Array.from({ length: 10 }, (_, number) => ({ evidence: { creative_candidate: version(number) } }));
const ballot = (versions, winningRewrite) => ({
  response_id: "synthetic",
  entries: versions.map(({ number, step, attempt }) => ({
    rewrite: number, step, attempt, score: number === winningRewrite ? 9 : 7, reason: "Synthetic editorial evidence",
  })),
});

test("no ballots before ten completed rewrites, even when the initial draft and some attempts exist", async () => {
  const scoring = await scoreRewrites({
    candidate: version(9), attempts: history.slice(0, 9),
    score: () => assert.fail("The writer, critic and editor must wait for rewrite ten"),
  });
  assert.equal(scoring.status, "incomplete");
  assert.equal(scoring.versions.length, 9);
});

test("a unique combined winner requires all thirty exact version scores and excludes the initial draft", async () => {
  const checked = [];
  const scoring = await scoreRewrites({
    candidate: version(10), attempts: history,
    score(role, versions) {
      checked.push(role);
      assert.deepEqual(versions.map(row => row.number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      return ballot(versions, role === "critic" ? 3 : 7);
    },
  });
  assert.deepEqual(checked, ["writer", "critic", "editor"]);
  assert.equal(scoring.status, "selected");
  assert.deepEqual(scoring.winner, version(7));
  assert.equal(Object.values(scoring.scores).flatMap(row => row.entries).length, 30);
});

test("a tie regrades only tied leaders and retains an interrupted ballot", async () => {
  const first = await scoreRewrites({
    candidate: version(10), attempts: history,
    score(role, versions) {
      if (role === "editor") throw Error("Synthetic interrupted response");
      return ballot(versions, role === "writer" ? 2 : 3);
    },
  });
  assert.equal(first.status, "incomplete");
  assert.deepEqual(Object.keys(first.scores), ["writer", "critic"]);
  const tied = await scoreRewrites({
    candidate: version(10), attempts: history, previous: first,
    score(role, versions) {
      assert.equal(role, "editor");
      return ballot(versions, null);
    },
  });
  assert.equal(tied.status, "regrading");
  assert.deepEqual(tied.leaders, [2, 3]);
  const resolved = await scoreRewrites({
    candidate: version(10), attempts: history, previous: tied,
    score(role, versions, method) {
      assert.equal(method, "relative");
      assert.deepEqual(versions.map(row => row.number), [2, 3]);
      return ballot(versions, role === "critic" ? 3 : 2);
    },
  });
  assert.deepEqual(resolved.winner, version(2));
});

test("an unchanged tie triggers strict relative ballots, and the senior editor resolves equal combined ranks", async () => {
  const candidate = version(10);
  const ranks = { writer: [2, 3, 4], critic: [3, 4, 2], editor: [4, 2, 3] };
  const calls = [];
  const score = (role, versions, method, prior) => {
    calls.push([role, method]);
    const receipt = ballot(versions, null);
    if (method === "absolute") receipt.entries.find(entry => entry.rewrite === ranks[role][0]).score = 9;
    else {
      assert.deepEqual(versions.map(item => item.number), [2, 3, 4]);
      assert.deepEqual(prior.map(item => item.rewrite), [2, 3, 4]);
      if (method === "ranked") for (const entry of receipt.entries) entry.score = 10 - ranks[role].indexOf(entry.rewrite);
    }
    return receipt;
  };
  const initial = await scoreRewrites({ candidate, attempts: history, score });
  const tied = await scoreRewrites({ candidate, attempts: history, previous: initial, score });
  assert.equal(tied.status, "regrading");
  const result = await scoreRewrites({ candidate, attempts: history, previous: tied, score });
  assert.equal(result.status, "selected");
  assert.deepEqual(result.winner, version(4));
  assert.deepEqual(result.rounds.at(-1).combinedLeaders, [2, 3, 4]);
  assert.equal(result.rounds.at(-1).resolution, "senior-editor-after-equal-combined-ranks");
  assert.deepEqual(calls.slice(-3), [["writer", "ranked"], ["critic", "ranked"], ["editor", "ranked"]]);
});

test("an invalid ordinal ballot preserves the other ballots and pauses automatic selection", async () => {
  const candidate = version(10);
  const score = (role, versions, method) => {
    const result = ballot(versions, method === "absolute" ? (role === "writer" ? 1 : role === "critic" ? 2 : null) : null);
    if (method === "ranked" && role !== "critic") result.entries.forEach((entry, n) => { entry.score = 10 - n; });
    return result;
  };
  const first = await scoreRewrites({ candidate, attempts: history, score });
  const relative = await scoreRewrites({ candidate, attempts: history, previous: first, score });
  const incomplete = await scoreRewrites({ candidate, attempts: history, previous: relative, score });
  assert.equal(incomplete.status, "incomplete");
  assert.equal(incomplete.pendingMethod, "ranked");
  assert.deepEqual(Object.keys(incomplete.pendingScores), ["writer", "editor"]);
  assert.equal(incomplete.winner, null);
  const resumed = await scoreRewrites({ candidate, attempts: history, previous: incomplete, score(role, versions, method) {
    assert.equal(role, "critic");
    assert.equal(method, "ranked");
    return { entries: ballot(versions, null).entries.map((entry, n) => ({ ...entry, score: 10 - n })) };
  } });
  assert.equal(resumed.winner.number, 1);
  assert.equal(Object.keys(resumed.rounds.at(-1).scores).length, 3);
});

const assess = (role, score = 9, verdict = "PASS", finding = "Fixture assessment") => ({
  text: `VERDICT: ${verdict}\n${finding}`, score, response_id: `fixture-${role}`,
});
const roleOf = prompt => prompt.match(/Act as the independent (writer|critic|editor)\./)?.[1];

test("ideas open the scored Writer and Critic reads, then the Editor reuses receipts for only that exact concept", async () => {
  const state = { steps: [{ step_key: "idea_develop" }] };
  assert.deepEqual(editorialRead("idea_critique", state), { section: "ideas", role: "critic" });
  assert.deepEqual(editorialRead("idea_refine", state), { section: "ideas", role: "editor" });
  const calls = [];
  const artifact = "Exact idea supplied to all three roles";
  const input = { section: "ideas", prompt: "The approved brief", artifact, candidate: version(3), review: async (prompt) => {
    assert.ok(prompt.endsWith(artifact));
    const role = roleOf(prompt);
    calls.push(role);
    return assess(role, EDITORIAL_SCORE_FLOOR);
  } };
  const critique = await reviewEditorialSection({ ...input, through: "critic" });
  assert.deepEqual(calls, ["writer", "critic"]);
  assert.equal(critique.reviews.editor_score, null);
  const editor = await reviewEditorialSection({ ...input, previous: critique.editorial_consensus });
  assert.deepEqual(calls, ["writer", "critic", "editor"]);
  assert.equal(editor.rejected, false);
  await reviewEditorialSection({ ...input, candidate: version(4), previous: critique.editorial_consensus });
  assert.deepEqual(calls.slice(3), ["writer", "critic", "editor"]);
});

test("a motion critic rejection returns the exact draft before opening the Editor folder", async () => {
  const calls = [];
  const result = await reviewStageArtifact({
    step: "animation_motion_plan", prompt: "Verified reference and timed scene", result: { text: "Tilt down to the shoes" },
    review(prompt) {
      assert.ok(prompt.includes("Tilt down to the shoes"));
      const role = roleOf(prompt);
      calls.push(role);
      return assess(role, role === "critic" ? 8 : 9, "PASS", role === "critic" ? "The tilt exceeds the shot duration." : "Moving feet maintain the subject.");
    },
  });
  assert.deepEqual(calls, ["writer", "critic"]);
  assert.equal(result.rejected, true);
  assert.equal(result.reviewer, "critic");
  assert.equal(result.text, "Tilt down to the shoes");
  assert.match(result.findings, /^VERDICT: REPAIR/);
  assert.match(result.findings, /The tilt exceeds the shot duration/);
  assert.equal(result.reviews.editor_response_id, null);
});

test("Writing only advances after the exact version gets nine or higher from all three roles", async () => {
  const artifact = "The same private fixture manuscript.";
  const calls = [];
  const result = await reviewWritingCandidate({
    prompt: "Preserve the approved brief.", artifact, candidate: version(2),
    review: async prompt => {
      const role = roleOf(prompt);
      calls.push(role);
      assert.ok(prompt.endsWith(artifact));
      return assess(role);
    },
  });
  assert.deepEqual(calls, ["writer", "critic", "editor"]);
  assert.match(result.text, /^VERDICT: PASS/);
  assert.equal(result.reviews.writer_score, 9);
  assert.equal(result.reviews.critic_response_id, "fixture-critic");
  assert.equal(result.reviews.editor_response_id, "fixture-editor");
  assert.deepEqual(result.editorial_consensus.version, { number: 2, writer: "writing_draft", step: "writing_draft", attempt: 3 });
});

test("an Editor rejection keeps prior assessments and returns to a full three-role pass on the rewrite", async () => {
  const calls = [];
  const check = (number, artifact) => reviewWritingCandidate({
    prompt: "The brief.", artifact, candidate: version(number), review: async prompt => {
      const role = roleOf(prompt);
      calls.push([number, role]);
      assert.ok(prompt.endsWith(artifact));
      return assess(role, role === "editor" && number === 1 ? 8 : 9, "PASS", role === "editor" ? "Opening stress crowds the hook." : "The action carries meaning.");
    },
  });
  const rejection = await check(1, "The actual draft");
  assert.equal(rejection.reviewer, "editor");
  assert.match(rejection.findings, /^VERDICT: REPAIR/);
  assert.match(rejection.findings, /action carries meaning/);
  assert.match(rejection.findings, /Opening stress crowds the hook/);
  const fixed = await check(2, "The actual rewritten draft");
  assert.equal(fixed.rejected, false);
  assert.deepEqual(calls, [[1,"writer"],[1,"critic"],[1,"editor"],[2,"writer"],[2,"critic"],[2,"editor"]]);
});

test("a missing numeric score or unavailable reviewer blocks the stage without opening later roles", async () => {
  const calls = [];
  const result = await reviewWritingCandidate({
    prompt: "The brief.", artifact: "An exact candidate.",
    review: async prompt => {
      const role = roleOf(prompt);
      calls.push(role);
      if (role === "critic") return { text: "VERDICT: PASS\nNo score was received." };
      return assess(role);
    },
  });
  assert.match(result.findings, /^VERDICT: BLOCKED/);
  assert.deepEqual(calls, ["writer", "critic"]);
  assert.equal(result.reviews.critic_score, null);
  assert.equal(result.reviews.editor_response_id, null);
});
