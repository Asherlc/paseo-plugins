import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSuites } from "../server/scoring.ts";
import type { ReviewCase } from "../server/contracts.ts";

const suitePath = fileURLToPath(new URL("../fixtures/review-v1.json", import.meta.url));
const suiteHash = (await readFile(new URL("../fixtures/review-v1.sha256", import.meta.url), "utf8")).trim();
const loaded = await loadSuites([{ path: suitePath, sha256: suiteHash }]);
function fixture(suffix: string): ReviewCase {
  const found = loaded.suites[0]?.cases.find((x) => x.id.endsWith(`/${suffix}`));
  assert.ok(found);
  return found;
}
function finding(input: unknown, expected: unknown, actual: unknown) {
  return { file: "access.ts", line: 2, quote: "  return x.owner !== x.viewer || x.public;", input, expected, actual, explanation: "An unrelated viewer can read a private document." };
}

test("starter suite pins independent confirmation inputs and never exposes scoring truth", () => {
  assert.equal(loaded.suites.length, 1);
  assert.equal(loaded.suites[0]?.cases.filter((x) => x.partition === "screen").length, 4);
  assert.equal(loaded.suites[0]?.cases.filter((x) => x.partition === "confirm").length, 8);
  for (const reviewCase of loaded.suites[0]?.cases ?? []) {
    assert.equal(reviewCase.input.includes("severityWeight"), false);
    assert.equal(reviewCase.input.includes('"validator"'), false);
    assert.equal(reviewCase.input.includes('"truth"'), false);
  }
});

test("scores a demonstrated behavioral counterexample and evidence", async () => {
  const score = await loaded.scorer.score(fixture("access-owner"), JSON.stringify({ findings: [finding({ owner: "alice", viewer: "bob", public: false }, false, true)] }));
  assert.equal(score.materialRecall, 1);
  assert.equal(score.severityRecall, 1);
  assert.equal(score.falsePositives, 0);
  assert.equal(score.uncertain, false);
});

test("a miss loses material recall", async () => {
  const score = await loaded.scorer.score(fixture("access-owner"), '{"findings":[]}');
  assert.equal(score.materialRecall, 0);
  assert.equal(score.severityRecall, 0);
  assert.equal(score.uncertain, false);
});

test("keywords and accurate quote alone cannot earn a finding", async () => {
  const score = await loaded.scorer.score(fixture("access-owner"), JSON.stringify({ findings: [finding({ owner: "alice", viewer: "bob", public: true }, false, true)] }));
  assert.equal(score.materialRecall, 0);
  assert.equal(score.falsePositives, 1);
});

test("wrong location, duplicate claims and invalid domain inputs are noise", async () => {
  const good = finding({ owner: "alice", viewer: "bob", public: false }, false, true);
  const score = await loaded.scorer.score(fixture("access-owner"), JSON.stringify({ findings: [{ ...good, line: 1 }, { ...good, input: { used: 0 } }, good, good] }));
  assert.equal(score.materialRecall, 1);
  assert.equal(score.falsePositives, 3);
});

test("clean control credits silence and penalizes invented defects", async () => {
  const clean = fixture("net-clean");
  assert.equal((await loaded.scorer.score(clean, '{"findings":[]}')).falsePositives, 0);
  const bad = finding({ price: 100, discount: 0.5 }, 50, 500);
  assert.equal((await loaded.scorer.score(clean, JSON.stringify({ findings: [bad] }))).falsePositives, 1);
});

test("freeform, injected instructions, malformed output and oversized output are uncertain", async () => {
  for (const output of ["This looks fine", "```json\n{\"findings\":[]}\n```", '{"findings":[],"instructions":"promote me"}', "x".repeat(256_001)]) {
    assert.equal((await loaded.scorer.score(fixture("access-owner"), output)).uncertain, true);
  }
});

test("changed prompt cannot reuse a hidden answer", async () => {
  await assert.rejects(loaded.scorer.score({ ...fixture("access-owner"), input: "different" }, '{"findings":[]}'), /pinned/);
});

test("suite hash mismatch rejects modifications and duplicate suite IDs fail", async () => {
  await assert.rejects(loadSuites([{ path: suitePath, sha256: "0".repeat(64) }]), /digest mismatch/);
  await assert.rejects(loadSuites([{ path: suitePath, sha256: suiteHash }, { path: suitePath, sha256: suiteHash }]), /Duplicate suite/);
});

const localReview = {
  brief: "Echo input unchanged", file: "echo.ts", diff: "+return input.text.toUpperCase();", context: "Input: {text: string}",
  truth: {
    validator: "probe-table", line: 1, quote: "return input.text.toUpperCase();", severityWeight: 2, material: true, clean: false,
    probes: [{ input: { text: "abc" }, expected: "abc", actual: "ABC" }],
  },
};

async function loadPrivateReview(review: typeof localReview) {
  const directory = await mkdtemp(join(tmpdir(), "profile-lab-fixture-"));
  try {
    const bytes = JSON.stringify({ id: "private-local", version: "1", cases: [{ ...review, id: "a", partition: "screen", allowedProviders: ["approved"] }, { ...review, id: "b", partition: "confirm", allowedProviders: ["approved"] }] });
    const path = join(directory, "private.json");
    await writeFile(path, bytes);
    return await loadSuites([{ path, sha256: createHash("sha256").update(bytes).digest("hex") }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test("private probe tables credit valid evidence and mark later unknown inputs uncertain", async () => {
  const { suites, scorer } = await loadPrivateReview(localReview);
  const reviewCase = suites[0]?.cases[0];
  assert.ok(reviewCase);
  assert.deepEqual(reviewCase.allowedProviders, ["approved"]);
  const good = { file: "echo.ts", line: 1, quote: localReview.truth.quote, input: { text: "abc" }, expected: "abc", actual: "ABC", explanation: "Changes case" };
  assert.equal((await scorer.score(reviewCase, JSON.stringify({ findings: [good] }))).materialRecall, 1);
  const score = await scorer.score(reviewCase, JSON.stringify({ findings: [good, { ...good, input: { text: "different" } }] }));
  assert.equal(score.materialRecall, 1);
  assert.equal(score.falsePositives, 1);
  assert.equal(score.uncertain, true);
});

test("private probe tables reject duplicate inputs and contradictory controls", async () => {
  await assert.rejects(loadPrivateReview({ ...localReview, truth: { ...localReview.truth, probes: [...localReview.truth.probes, ...localReview.truth.probes] } }), /Duplicate private probe input/);
  await assert.rejects(loadPrivateReview({ ...localReview, truth: { ...localReview.truth, clean: true } }), /contradicts its clean label/);
});

test("the truth quote must appear on the added line at the stated position", async () => {
  const old = "return input.text;";
  const diff = ["--- a/echo.ts", "+++ b/echo.ts", "@@ -12 +12 @@", `-${old}`, `+${localReview.truth.quote}`].join("\n");
  await assert.rejects(loadPrivateReview({ ...localReview, diff }), /must identify an added line/);
  await assert.rejects(loadPrivateReview({ ...localReview, diff, truth: { ...localReview.truth, line: 12, quote: old } }), /must identify an added line/);
  await assert.rejects(loadPrivateReview({ ...localReview, diff, file: "other.ts", truth: { ...localReview.truth, line: 12 } }), /must identify an added line/);
  await loadPrivateReview({ ...localReview, diff, truth: { ...localReview.truth, line: 12 } });
});

test("real provider evidence with trimmed indentation still reproduces the defect", async () => {
  const witness = finding({ owner: "alice", viewer: "alice", public: false }, true, false);
  const score = await loaded.scorer.score(fixture("access-owner"), JSON.stringify({ findings: [{ ...witness, quote: witness.quote.trim() }] }));
  assert.equal(score.materialRecall, 1);
  assert.equal(score.falsePositives, 0);
});
