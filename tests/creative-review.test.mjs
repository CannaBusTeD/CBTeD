import assert from "node:assert/strict";
import test from "node:test";
import { reviewStageArtifact, scoreRewrites } from "../supabase/functions/_shared/creative-review.mjs";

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

test("persistent relative ties deliver complete ballots to the senior editor", async () => {
  const candidate = version(10);
  const score = (role, versions, method, evidence) => {
    if (method === "adjudication") {
      assert.equal(role, "editor");
      assert.equal(evidence.rounds.length, 3);
      return ballot(versions, 3);
    }
    if (method === "absolute") {
      const receipt = ballot(versions, role === "writer" ? 2 : 3);
      if (role === "editor") receipt.entries[1].score = 9;
      return receipt;
    }
    // Three relative rankings whose score gaps cancel out.
    return {entries: versions.map(row=>({
      rewrite:row.number,step:row.step,attempt:row.attempt,reason:"Exact comparative evidence",
      score: row.number===2 ? (role==="editor"?6:9) : (role==="editor"?10:7),
    }))};
  };
  let previous;
  for(let i=0;i<5;i++) previous=await scoreRewrites({candidate,attempts:history,previous,score});
  assert.equal(previous.status,"selected");
  assert.equal(previous.winner.number,3);
  assert.equal(previous.rounds.length,3);
  assert.ok(previous.adjudication);
});

test("a motion critic rejection returns the actual work before the editor receives it", async () => {
  const result = await reviewStageArtifact({
    step: "animation_motion_plan", prompt: "Verified reference and timed scene", result: { text: "Tilt down to the shoes" },
    review(prompt) {
      assert.ok(prompt.includes("Tilt down to the shoes"));
      assert.ok(prompt.includes("Act as the critic"));
      return { text: "VERDICT: REPAIR\nThe tilt exceeds the shot duration." };
    },
  });
  assert.equal(result.rejected, true);
  assert.equal(result.reviewer, "critic");
  assert.equal(result.text, "Tilt down to the shoes");
  assert.equal(result.reviews.editor, undefined);
});
