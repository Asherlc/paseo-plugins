import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadReviewBench, mapReviewBenchScore, reviewBenchSchema, type ReviewBenchConfiguration } from "../server/reviewbench.ts";

const revision = "4055596a2bfa9e933a086e5311116f8b1c2b118a";
const publicReviewKey = "ardevd_jadx-collaboration_3-853179dc";
const secondReviewKey = "AntManThePro_TwistedsCommandCenter_13-78f6157e";
const judge: ReviewBenchConfiguration["judge"] = {
  provider: "openai", model: "gpt-5", apiKeyFile: "/tmp/reviewbench-judge-key", timeoutMs: 30_000, reserveUsd: 0.25,
};

function upstreamResult() {
  return {
    pr_count: 1,
    eval_config: { matcher_model: "openai/gpt-5", classifier_model: "openai/gpt-5" },
    per_pr: [{
      pr_key: publicReviewKey,
      metrics: {
        overall: { golden_tp_count: 7, golden_covered_count: 3, candidate_count: 4, matched_tp_count: 2, unmatched_tp_count: 1 },
        by_severity: {
          high: { golden_tp_count: 2, golden_covered_count: 1, candidate_count: 1, matched_tp_count: 1, unmatched_tp_count: 0 },
          medium: { golden_tp_count: 3, golden_covered_count: 2, candidate_count: 2, matched_tp_count: 1, unmatched_tp_count: 1 },
        },
      },
    }],
  };
}

test("uses upstream material and high-severity coverage, crediting judge-validated novel issues as signal", () => {
  assert.deepEqual(mapReviewBenchScore(upstreamResult(), publicReviewKey, judge, 4), {
    materialExpected: 5, materialFound: 3, materialRecall: 0.6, severityExpected: 2, severityFound: 1,
    severityRecall: 0.5, falsePositives: 1, uncertain: false,
  });
});

test("rejects scores from another PR, judge or candidate output", () => {
  const published = upstreamResult();
  assert.throws(() => mapReviewBenchScore(published, secondReviewKey, judge, 4), /submitted review/);
  assert.throws(() => mapReviewBenchScore(published, publicReviewKey, { ...judge, model: "gpt-other" }, 4), /different judge/);
  assert.throws(() => mapReviewBenchScore(published, publicReviewKey, judge, 2), /submitted review/);
});

test("requires the verified upstream revision, unique case IDs, and a scoring allowance", () => {
  const configuration = { id: "routine-pr-review", directory: "/tmp/reviewbench", revision, judge, cases: [
    { key: publicReviewKey, partition: "confirm" }, { key: secondReviewKey, partition: "confirm" },
  ] };
  assert.equal(reviewBenchSchema.safeParse(configuration).success, true);
  assert.equal(reviewBenchSchema.safeParse({ ...configuration, revision: "main" }).success, false);
  assert.equal(reviewBenchSchema.safeParse({ ...configuration, id: "../outside" }).success, false);
  assert.equal(reviewBenchSchema.safeParse({ ...configuration, cases: [configuration.cases[0], configuration.cases[0]] }).success, false);
  assert.equal(reviewBenchSchema.safeParse({ ...configuration, judge: { ...judge, reserveUsd: 0 } }).success, false);
});

const installedCheckout = process.env.PROFILE_LAB_REVIEWBENCH_CHECKOUT;
test("runs the real upstream scorer on a pinned public PR with network disabled", { skip: !installedCheckout }, async () => {
  if (!installedCheckout) return;
  const workspace = await mkdtemp(join(tmpdir(), "profile-lab-reviewbench-smoke-"));
  try {
    const apiKeyFile = join(workspace, "test-judge.key");
    await writeFile(apiKeyFile, "empty-findings-need-no-api-call", { mode: 0o600 });
    const configuration = reviewBenchSchema.parse({
      id: "public-review", directory: installedCheckout, revision, judge: { ...judge, apiKeyFile },
      cases: [{ key: publicReviewKey, partition: "confirm" }, { key: secondReviewKey, partition: "confirm" }],
    });
    const { suites, scorer } = await loadReviewBench(configuration, workspace);
    const [fixture] = suites[0].cases;
    assert.match(fixture.input, /diff --git/);
    assert.doesNotMatch(fixture.input, /golden_tp_count/);
    assert.deepEqual(await scorer.score(fixture, '{"findings":[]}'), {
      materialExpected: 5, materialFound: 0, materialRecall: 0, severityExpected: 4, severityFound: 0,
      severityRecall: 0, falsePositives: 0, uncertain: false,
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
