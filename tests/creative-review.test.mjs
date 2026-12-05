import assert from "node:assert/strict";
import test from "node:test";
import { reviewStageArtifact, reviewWritingCandidate, scoreRewrites } from "../supabase/functions/_shared/creative-review.mjs";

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

test("a tie can take more than three rounds and still needs all three roles", async () => {
  const candidate = version(10);
  let resolve = false;
  const score = (role, versions, method, previousScores) => {
    if (method === "absolute") {
      const receipt = ballot(versions, role === "writer" ? 2 : 3);
      if (role === "editor") receipt.entries[1].score = 9;
      return receipt;
    }
    assert.equal(method, "relative");
    assert.deepEqual(versions.map(row => row.number), [2, 3]);
    assert.deepEqual(previousScores.map(entry => entry.rewrite), [2, 3]);
    return ballot(versions, resolve && role !== "critic" ? 3 : null);
  };
  let previous;
  for (let round = 0; round <= 5; round++) {
    previous = await scoreRewrites({ candidate, attempts: history, previous, score });
    assert.equal(previous.status, "regrading");
    assert.equal(previous.winner, null);
    assert.equal(previous.rounds.length, round);
  }
  resolve = true;
  const resolved = await scoreRewrites({ candidate, attempts: history, previous, score });
  assert.equal(resolved.status, "selected");
  assert.equal(resolved.winner.number, 3);
  assert.equal(resolved.rounds.length, 6);
  assert.deepEqual(Object.keys(resolved.rounds.at(-1).scores), ["writer", "critic", "editor"]);
});

test("a motion critic rejection returns the actual work with both exact assessments", async () => {
  const result = await reviewStageArtifact({
    step: "animation_motion_plan", prompt: "Verified reference and timed scene", result: { text: "Tilt down to the shoes" },
    review(prompt) {
      assert.ok(prompt.includes("Tilt down to the shoes"));
      return prompt.includes("Act as the critic")
        ? { text: "VERDICT: REPAIR\nThe tilt exceeds the shot duration." }
        : { text: "VERDICT: PASS\nThe action and subject match the reference." };
    },
  });
  assert.equal(result.rejected, true);
  assert.equal(result.text, "Tilt down to the shoes");
  assert.match(result.findings, /The tilt exceeds the shot duration/);
  assert.match(result.findings, /The action and subject match the reference/);
});

test("the exact Writing candidate passes only after independent critic and editor agreement", async () => {
  const artifact = "The same private fixture manuscript.";
  const calls = [];
  const result = await reviewWritingCandidate({
    prompt: "Preserve the approved brief.", artifact,
    review: async prompt => {
      calls.push(prompt);
      assert.ok(prompt.endsWith(artifact));
      return { text: "VERDICT: PASS\nIndependent finding", response_id: "review-" + calls.length };
    },
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /independent critic/);
  assert.match(calls[1], /independent editor/);
  assert.match(result.text, /^VERDICT: PASS/);
  assert.equal(result.reviews.critic_response_id, "review-1");
  assert.equal(result.reviews.editor_response_id, "review-2");
});

test("a Writing rejection preserves both assessments and an incomplete review blocks selection", async () => {
  const input = { prompt: "The brief.", artifact: "An exact candidate." };
  const rejection = await reviewWritingCandidate({
    ...input, review: async prompt => prompt.includes("independent critic")
      ? { text: "VERDICT: PASS\nThe action carries the meaning." }
      : { text: "VERDICT: REPAIR\nRevise the repeated opening." },
  });
  assert.equal(rejection.rejected, true);
  assert.match(rejection.findings, /^VERDICT: REPAIR/);
  assert.match(rejection.findings, /action carries the meaning/);
  assert.match(rejection.findings, /repeated opening/);
  const incomplete = await reviewWritingCandidate({
    ...input, review: async prompt => {
      if (prompt.includes("independent editor")) throw Error("No receipt");
      return { text: "VERDICT: REPAIR\nRevise the repeated opening.", response_id: "critic-only" };
    },
  });
  assert.match(incomplete.findings, /^VERDICT: BLOCKED/);
  assert.equal(incomplete.reviews.critic_response_id, "critic-only");
  assert.equal(incomplete.reviews.editor_response_id, null);
});
