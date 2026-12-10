import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadPublishedReviewEvidence, publishedSourcesSchema } from "../server/published.ts";

const sonnet = { provider: "claude", model: "claude-sonnet-5-5", modeId: "plan" };
const glm = { provider: "opencode", model: "fireworks-ai/glm-5.3", modeId: "plan", thinkingOptionId: "high" };
const now = Date.parse("2026-12-10T00:00:00Z");
const date = "2026-12-04T01:15:54.864Z";
const day = 86_400_000;
const kodusModels = { "claude/claude-sonnet-5-5": "claude-sonnet-5.5", "opencode/fireworks-ai/glm-5.3": "glm-5.3" };
const ironbeeModels = { "claude/claude-sonnet-5-5": "claude-sonnet-5.5@low", "opencode/fireworks-ai/glm-5.3": "glm-5.3@default" };
const row = { mode: "balanced", recall: 35, precision: 76, pullRequests: 30, bugsTotal: 236, costBasis: "api", accessPath: "api", runAt: date };
const kodus = JSON.stringify({ generatedAt: date, measuredOn: { pullRequests: 30, confirmedBugs: 236, goldSet: "gold-v7" }, models: [
  { ...row, id: "glm-5.3", f2: 40.6, costPerPR: 1.1707 },
  { ...row, id: "claude-sonnet-5.5", f2: 32.3, costPerPR: 0.5416 },
  { ...row, id: "glm-5.3", mode: "heavy", f2: 90, costPerPR: 10 },
  { ...row, id: "claude-sonnet-5.5", pullRequests: 10, f2: 98, costPerPR: 0.05 },
] });
const ironbee = [
  "model,tier,route,repeats,prs,f2,recall,precision,f2_ci_low,f2_ci_high,cost_per_pr,cost_uncached_per_pr",
  "claude-sonnet-5.5,low,bedrock-anthropic,3,150,0.644,0.715,0.460,0.605,0.682,0.142,0.142",
  "glm-5.3,default,openrouter,3,150,0.553,0.652,0.344,0.51,0.59,0.102,0.106",
  "glm-5.3,default,openrouter,3,15,0.99,0.99,0.99,0.98,0.999,0.413,0.415",
].join("\r\n");
const hash = (body: string) => createHash("sha256").update(body).digest("hex");

test("reads pinned published results, compares within one harness and retains contradictory results and costs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "profile-lab-published-"));
  try {
    const kodusSnapshot = `\uFEFF${kodus}`;
    const ironbeeSnapshot = `\uFEFF${ironbee}`;
    await writeFile(join(directory, "kodus.json"), kodusSnapshot);
    await writeFile(join(directory, "ironbee.csv"), ironbeeSnapshot);
    const sources = publishedSourcesSchema.parse([
      { kind: "kodus", models: kodusModels, snapshot: { path: "kodus.json", sha256: hash(kodusSnapshot) } },
      { kind: "ironbee", models: ironbeeModels, snapshot: { path: "ironbee.csv", sha256: hash(ironbeeSnapshot) } },
    ]);
    const evidence = await loadPublishedReviewEvidence(sources, {
      cacheDirectory: directory, baseDirectory: directory, fetcher: async () => { throw new Error("Pinned snapshots must not fetch"); },
    });
    assert.deepEqual(evidence.diagnostics, []);
    const { verdict, costVerdict, priority, comparisons } = evidence.compare(sonnet, glm);
    assert.equal(verdict, "conflicting");
    assert.equal(costVerdict, "conflicting");
    assert.equal(priority, 1);
    assert.equal(comparisons.length, 2);
    const [kodusResult, ironbeeResult] = comparisons;
    assert.equal(kodusResult.challenger.score, 0.406);
    assert.equal(kodusResult.challenger.costPerReview, 1.1707);
    assert.equal(kodusResult.incumbent.score.toFixed(3), "0.323");
    assert.equal(ironbeeResult.incumbent.score, 0.644);
    assert.equal(ironbeeResult.challenger.effort, "default");
    assert.equal(ironbeeResult.challenger.uncachedCostPerReview, 0.106);
    assert.deepEqual(ironbeeResult.challenger.scoreInterval, [0.51, 0.59]);
    assert.equal(evidence.compare({ ...sonnet, provider: "other-claude" }, glm).verdict, "unmatched");
    assert.equal(evidence.compare(sonnet, { ...glm, model: `${glm.model}-new` }).verdict, "unmatched");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("refresh gets only the public URL, reuses valid cache and excludes data after the fallback expires", async () => {
  const directory = await mkdtemp(join(tmpdir(), "profile-lab-published-"));
  try {
    const sources = publishedSourcesSchema.parse([{ kind: "kodus", models: kodusModels }]);
    const requests: string[] = [];
    let unavailable = false;
    let clock = now;
    const options = {
      cacheDirectory: directory, baseDirectory: directory, now: () => clock,
      fetcher: async (url: URL | Request | string, init?: RequestInit) => {
        requests.push(String(url));
        assert.equal(init?.redirect, "error");
        assert.equal(init?.body, undefined);
        assert.equal(init?.headers, undefined);
        if (unavailable) throw new Error("offline");
        return new Response(kodus);
      },
    };
    const fresh = await loadPublishedReviewEvidence(sources, options);
    assert.equal(fresh.compare(sonnet, glm).verdict, "favorable");
    assert.equal(fresh.compare(glm, sonnet).verdict, "unfavorable");
    unavailable = true;
    await loadPublishedReviewEvidence(sources, options);
    assert.deepEqual(requests, ["https://codereviewbench.com/api/leaderboard.json"]);
    clock += day;
    const fallback = await loadPublishedReviewEvidence(sources, options);
    assert.equal(fallback.compare(sonnet, glm).verdict, "favorable");
    assert.match(fallback.diagnostics[0], /last verified response/);
    clock += 7 * day;
    const expired = await loadPublishedReviewEvidence(sources, options);
    assert.equal(expired.compare(sonnet, glm).verdict, "unmatched");
    assert.match(expired.diagnostics[0], /offline/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a corrupt snapshot or invalid source does not contribute evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "profile-lab-published-"));
  try {
    await writeFile(join(directory, "kodus.json"), "{}");
    const sources = publishedSourcesSchema.parse([{ kind: "kodus", models: kodusModels, snapshot: { path: "kodus.json", sha256: hash(kodus) } }]);
    const result = await loadPublishedReviewEvidence(sources, {
      baseDirectory: directory, cacheDirectory: directory, fetcher: async () => { throw new Error("Pinned snapshots must not fetch"); },
    });
    assert.match(result.diagnostics[0], /SHA-256/);
    assert.equal(result.compare(sonnet, glm).verdict, "unmatched");
    assert.equal(publishedSourcesSchema.safeParse([{ kind: "ironbee", models: kodusModels }]).success, false);
    assert.equal(publishedSourcesSchema.safeParse([...sources, ...sources]).success, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("inverted confidence intervals do not contribute published evidence", async () => {
  const directory = await mkdtemp(join(tmpdir(), "profile-lab-published-"));
  try {
    const invalid = ironbee.replace(",0.605,0.682,", ",0.682,0.605,");
    await writeFile(join(directory, "ironbee.csv"), invalid);
    const sources = publishedSourcesSchema.parse([{ kind: "ironbee", models: ironbeeModels, snapshot: { path: "ironbee.csv", sha256: hash(invalid) } }]);
    const result = await loadPublishedReviewEvidence(sources, {
      baseDirectory: directory, cacheDirectory: directory, fetcher: async () => { throw new Error("Pinned snapshots must not fetch"); },
    });
    assert.match(result.diagnostics[0], /Inverted confidence interval/);
    assert.equal(result.compare(sonnet, glm).verdict, "unmatched");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("remote results with an expired publication date do not influence the queue", async () => {
  const directory = await mkdtemp(join(tmpdir(), "profile-lab-published-"));
  try {
    const sources = publishedSourcesSchema.parse([{ kind: "kodus", models: kodusModels }]);
    const result = await loadPublishedReviewEvidence(sources, {
      baseDirectory: directory, cacheDirectory: directory, now: () => now + 181 * day,
      fetcher: async () => new Response(kodus),
    });
    assert.match(result.diagnostics[0], /timestamp/);
    assert.equal(result.compare(sonnet, glm).verdict, "unmatched");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("within-board price changes resolve quality ties without overtaking a better quality verdict", async () => {
  const directory = await mkdtemp(join(tmpdir(), "profile-lab-published-"));
  try {
    const sources = publishedSourcesSchema.parse([{ kind: "kodus", models: {
      ...kodusModels, "opencode/cheap": "cheap", "opencode/pricier": "pricier",
      "opencode/tied": "tied", "opencode/other-billing": "other-billing",
    } }]);
    const body = JSON.stringify({
      generatedAt: date, measuredOn: { pullRequests: 30, confirmedBugs: 236, goldSet: "gold-v7" },
      models: [
        { ...row, id: "claude-sonnet-5.5", f2: 32, costPerPR: 1 },
        { ...row, id: "cheap", f2: 40, costPerPR: 0.5 },
        { ...row, id: "pricier", f2: 40, costPerPR: 2 },
        { ...row, id: "tied", f2: 32, costPerPR: 0.01 },
        { ...row, id: "other-billing", f2: 40, costPerPR: 0.01, costBasis: "subscription" },
      ],
    });
    const evidence = await loadPublishedReviewEvidence(sources, {
      baseDirectory: directory, cacheDirectory: directory, now: () => now,
      fetcher: async () => new Response(body),
    });
    const compare = (model: string) => evidence.compare(sonnet, { provider: "opencode", model });
    const cheap = compare("cheap");
    const expensive = compare("pricier");
    const tied = compare("tied");
    const differentBilling = compare("other-billing");
    assert.equal(cheap.verdict, "favorable");
    assert.equal(cheap.costVerdict, "cheaper");
    assert.equal(expensive.verdict, "favorable");
    assert.equal(expensive.costVerdict, "pricier");
    assert.equal(tied.verdict, "tied");
    assert.equal(differentBilling.costVerdict, "unavailable");
    assert.ok(cheap.priority > differentBilling.priority);
    assert.ok(differentBilling.priority > expensive.priority);
    assert.ok(expensive.priority > tied.priority);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
