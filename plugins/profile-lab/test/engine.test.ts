import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { EvaluationEngine, launchOf } from "../server/engine.ts";
import type { Candidate, EngineDependencies, EvaluationScore, LabPolicy, Launch, RolePolicy, RunRequest, SavedProfile, Suite } from "../server/contracts.ts";
import type { PublishedReviewComparison } from "../server/published.ts";

const role: RolePolicy = { id: "routine-review", profileId: "review", suiteId: "review-v1", allowedProviders: ["codex", "claude"], permissionBoundary: "review-readonly", cadenceMs: 1000, timeoutMs: 100, screenRepeats: 1, confirmationRepeats: 2, minMatched: 6, minRecall: .9, minSeverityRecall: .9, maxFalsePositives: .1, minImprovement: .1, maxCostRatio: 1.2, maxLatencyRatio: 2, requireCost: true, rollbackFailures: 2, rollbackRecallDrop: .1 };
const policy: LabPolicy = { version: 1, mode: "automatic", paused: false, periodMs: 100_000, periodRunLimit: 1000, tickRunLimit: 100, concurrency: 1, maxAttempts: 2, retryDelayMs: 1, reserveCostPerRun: .1, periodCostLimit: 1000, roles: [role] };
const suite: Suite = { id: "review-v1", version: "1", cases: [
  { id: "s1", input: "public regression", partition: "screen" },
  { id: "s2", input: "public control", partition: "screen" },
  { id: "c1", input: "public confirmation one", partition: "confirm" },
  { id: "c2", input: "public confirmation two", partition: "confirm" },
  { id: "c3", input: "public confirmation control", partition: "confirm" },
] };
const incumbent: SavedProfile = { id: "review", name: "Routine review", notes: "Human note", provider: "codex", model: "old", modeId: "plan", systemPrompt: "Review carefully", options: { sandbox: "readonly" }, unrelated: "preserve" };
const launch: Launch = { provider: "claude", model: "new", modeId: "plan", systemPrompt: "Review carefully", options: { sandbox: "readonly" } };
function harness(overrides: Partial<LabPolicy> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "profile-lab-engine-"));
  let clock = 10_000;
  let current: SavedProfile = structuredClone(incumbent);
  let candidates: Candidate[] = [{ launch, revision: "catalog-v1", permissionBoundary: role.permissionBoundary }];
  let quality: (request: RunRequest) => string = request => request.launch.model === "new" ? "good" : "weak";
  let cost: number | undefined = .1;
  let profileDeleted = false;
  let editDuringCAS = false;
  let crashAfterCAS = false;
  let calls = 0;
  let changes = 0;
  const dependencies: EngineDependencies = {
    now: () => clock,
    suites: [suite],
    authorizeLaunch: async () => true,
    shouldPause: async () => false,
    profiles: {
      get: async () => profileDeleted ? undefined : structuredClone(current),
      compareAndSet: async (_id, expected, replacement) => {
        if (editDuringCAS) current.notes = "Concurrent human note";
        if (!isDeepStrictEqual(current, expected)) return false;
        current = { ...current, ...replacement };
        for (const key of ["modeId", "thinkingOptionId", "featureValues", "systemPrompt", "options"]) if (!Object.hasOwn(replacement, key)) delete current[key];
        changes++;
        if (crashAfterCAS) { crashAfterCAS = false; throw new Error("connection lost after patch"); }
        return true;
      },
    },
    catalog: { discover: async () => structuredClone(candidates) },
    runner: { run: async request => { calls++; return { output: quality(request), latencyMs: 10, inferenceCost: cost }; } },
    scorer: { score: async (_fixture, output): Promise<EvaluationScore> => ({ materialRecall: output === "good" ? 1 : .5, severityRecall: 1, falsePositives: 0, uncertain: output === "uncertain" }) },
  };
  const settings = { ...policy, ...overrides };
  let engine = new EvaluationEngine(directory, settings, dependencies);
  return {
    get engine() { return engine; }, get calls() { return calls; }, get changes() { return changes; }, get current() { return current; },
    advance(ms = 1000) { clock += ms; },
    candidates(value: Candidate[]) { candidates = value; }, quality(value: typeof quality) { quality = value; }, missingCost() { cost = undefined; },
    suite(value: Suite) { dependencies.suites = [value]; },
    publishedEvidence(value: NonNullable<EngineDependencies["publishedEvidence"]>) { dependencies.publishedEvidence = value; },
    scorer(value: EngineDependencies["scorer"]) { dependencies.scorer = value; },
    pauseCheck(value: NonNullable<EngineDependencies["shouldPause"]>) { dependencies.shouldPause = value; },
    humanEdit() { current.notes = "Human changed this"; }, deleteProfile() { profileDeleted = true; },
    race() { editDuringCAS = true; }, crashAfterCAS() { crashAfterCAS = true; },
    restart(next = settings) { engine.close(); engine = new EvaluationEngine(directory, next, dependencies); },
    database() { return new DatabaseSync(join(directory, "evaluations.sqlite")); },
    cleanup() { engine.close(); rmSync(directory, { recursive: true, force: true }); }, directory,
  };
}

const upstreamSuite: Suite = { ...suite, source: "upstream", scoringCostPerReview: .125 };
const upstreamConfirmationSuite: Suite = { ...upstreamSuite, cases: upstreamSuite.cases.filter(item => item.partition === "confirm") };
const publishedRole: RolePolicy = { ...role, publishedScreening: { minScoreDelta: .08 }, maxCandidatesPerDiscovery: 1 };
function publishedComparison(revision = "published-v1"): PublishedReviewComparison {
  return {
    verdict: "favorable", priority: 2,
    comparisons: [{
      source: "Published review evaluation", url: "https://example.test/benchmark", revision, harness: "Shared review harness",
      metric: "f2", pullRequests: 50, repeats: 3,
      incumbent: { model: "old", score: .5, recall: .6, precision: .4, costPerReview: .1 },
      challenger: { model: "new", score: .65, recall: .73, precision: .52, costPerReview: .08 },
    }],
  };
}

test("published screening runs actual paired confirmation and keeps the incumbent when local evidence ties", async () => {
  const h = harness({ roles: [publishedRole], tickRunLimit: 6 });
  try {
    h.suite(upstreamSuite);
    h.quality(() => "good");
    h.publishedEvidence({ compare: () => publishedComparison(), canReplaceScreening: true });
    await h.engine.tick();
    assert.equal(h.calls, 6);
    assert.equal(h.changes, 0);
    assert.equal(h.engine.history().rounds[0]?.screening, "published");
    assert.ok(h.engine.history().jobs.every(job => job.phase === "confirm"));
    h.restart();
    await h.engine.tick();
    assert.equal(h.calls, 12);
    assert.equal(h.changes, 0);
    const state = h.engine.history();
    assert.equal(state.rounds[0]?.publishedEvidence?.sources[0]?.revision, "published-v1");
    assert.equal(state.rounds[0]?.publishedEvidence?.sources[0]?.challengerCost, .08);
    assert.ok(state.audit.some(event => event.action === "published-screening"));
    assert.ok(state.audit.some(event => event.action === "held" && event.reason.includes("tie")));
  } finally { h.cleanup(); }
});

test("skipping screening requires upstream data, a healthy published source and clear comparable evidence", async () => {
  const overlapping = publishedComparison();
  const row = overlapping.comparisons[0];
  assert.ok(row);
  row.incumbent.scoreInterval = [.42, .62];
  row.challenger.scoreInterval = [.61, .78];
  const variants = [
    { testSuite: suite, evidence: publishedComparison(), available: true },
    { testSuite: upstreamSuite, evidence: publishedComparison(), available: false },
    { testSuite: upstreamSuite, evidence: { ...publishedComparison(), verdict: "conflicting" }, available: true },
    { testSuite: upstreamSuite, evidence: overlapping, available: true },
  ] satisfies { testSuite: Suite; evidence: PublishedReviewComparison; available: boolean }[];
  for (const { testSuite, evidence, available } of variants) {
    const h = harness({ roles: [publishedRole], tickRunLimit: 1 });
    try {
      h.suite(testSuite);
      h.publishedEvidence({ compare: () => evidence, canReplaceScreening: available });
      await h.engine.tick();
      assert.equal(h.engine.history().jobs[0]?.phase, "screen");
      assert.equal(h.changes, 0);
    } finally { h.cleanup(); }
  }
});

test("a capped roster starts with favorable evidence and skips unchanged completed comparisons on subsequent cadence", async () => {
  const h = harness({ roles: [publishedRole] });
  try {
    h.suite(upstreamConfirmationSuite);
    h.quality(() => "good");
    h.candidates([
      { launch: { ...launch, model: "unranked" }, revision: "catalog-v1", permissionBoundary: role.permissionBoundary },
      { launch, revision: "catalog-v1", permissionBoundary: role.permissionBoundary },
    ]);
    let revision = "one";
    h.publishedEvidence({ compare: (_incumbent, candidate) => candidate.model === "new" ? publishedComparison(revision) : { verdict: "unmatched", comparisons: [], priority: 0 } });
    await h.engine.tick();
    assert.equal(h.calls, 12);
    assert.deepEqual(h.engine.history().rounds.map(round => round.candidate.launch.model), ["new"]);
    assert.ok(h.engine.history().audit.some(event => event.action === "confirmation-only"));
    revision = "two";
    h.restart();
    h.advance();
    await h.engine.tick();
    assert.deepEqual(h.engine.history().rounds.map(round => round.candidate.launch.model), ["new", "unranked"]);
    h.advance();
    await h.engine.tick();
    assert.equal(h.calls, 24);
    assert.equal(h.changes, 0);
  } finally { h.cleanup(); }
});

test("upstream score budget reserves separate reviewer and judge calls before dispatch", async () => {
  for (const limits of [{ periodRunLimit: 1 }, { periodCostLimit: .2 }]) {
    const h = harness({ ...limits, roles: [publishedRole] });
    try {
      h.suite(upstreamConfirmationSuite);
      await h.engine.tick();
      assert.equal(h.calls, 0);
      assert.equal(h.engine.history().reservations.length, 0);
    } finally { h.cleanup(); }
  }
});

test("committee judge runs once per merged review and waits for the next budget period without rerunning reviews", async () => {
  const h = harness({ periodRunLimit: 36, roles: [{ ...publishedRole, referenceCommittee: [{ ...launch, model: "glm" }, { ...launch, model: "deepseek" }] }] });
  try {
    h.suite(upstreamConfirmationSuite);
    h.quality(() => JSON.stringify({ findings: [] }));
    let judged = 0;
    h.scorer({ score: async () => { judged++; return { materialRecall: 1, severityRecall: 1, falsePositives: 0, uncertain: false }; } });
    await h.engine.tick();
    assert.equal(h.calls, 24);
    assert.equal(judged, 12);
    assert.equal(h.engine.history().reservations.filter(reservation => reservation.kind === "judge").length, 12);
    assert.equal(h.engine.history().rounds[0]?.status, "confirm");
    h.restart();
    h.advance(policy.periodMs + 1);
    await h.engine.tick();
    assert.equal(h.calls, 24);
    assert.equal(judged, 18);
    assert.equal(h.engine.history().jobs.filter(job => job.side === "aggregate").length, 6);
    assert.equal(h.changes, 0);
  } finally { h.cleanup(); }
});

test("a transient committee judge failure retries the aggregate without rerunning reviewers", async () => {
  const h = harness({ roles: [{ ...publishedRole, referenceCommittee: [{ ...launch, model: "glm" }, { ...launch, model: "deepseek" }] }] });
  try {
    h.suite(upstreamConfirmationSuite);
    h.quality(request => request.launch.model === "glm" ? '{"findings":[{"defect":"committee"}]}' : '{"findings":[]}');
    let failed = false;
    h.scorer({
      async score(_fixture, output) {
        if (!failed && output.includes("committee")) {
          failed = true;
          throw new Error("Judge temporarily unavailable");
        }
        return { materialRecall: 1, severityRecall: 1, falsePositives: 0, uncertain: false };
      },
    });
    await h.engine.tick();
    assert.equal(h.calls, 24);
    assert.equal(h.engine.history().rounds[0]?.status, "confirm");
    h.restart();
    h.advance(policy.retryDelayMs);
    await h.engine.tick();
    assert.equal(h.calls, 24);
    const state = h.engine.history();
    const retried = state.jobs.find(job => job.side === "aggregate" && job.attempts.length === 2);
    assert.equal(retried?.status, "completed");
    assert.match(retried?.attempts[0]?.error ?? "", /Judge temporarily unavailable/);
    assert.equal(state.reservations.filter(reservation => reservation.kind === "judge").length, 19);
  } finally { h.cleanup(); }
});

test("discovers, screens, independently confirms, automatically promotes and preserves saved fields", async () => {
  const h = harness(); try {
    await h.engine.tick();
    assert.equal(h.current.model, "new"); assert.equal(h.changes, 1); assert.equal(h.calls, 16);
    assert.equal(h.current.notes, incumbent.notes); assert.equal(h.current.id, incumbent.id); assert.equal(h.current.unrelated, "preserve");
    const state = h.engine.history(); assert.equal(state.jobs.filter(job => job.phase === "screen").length, 4); assert.equal(state.jobs.filter(job => job.phase === "confirm").length, 12);
    assert.ok(state.audit.some(entry => entry.action === "promoted"));
    await h.engine.tick(); assert.equal(h.calls, 16); assert.equal(h.changes, 1);
    h.restart(); await h.engine.tick(); assert.equal(h.changes, 1);
  } finally { h.cleanup(); }
});
test("ties and missing required metrics retain incumbent", async () => {
  for (const variant of ["tie", "cost"]) { const h = harness(); try {
    if (variant === "tie") h.quality(() => "good"); else h.missingCost();
    await h.engine.tick(); assert.equal(h.changes, 0); assert.equal(h.current.model, "old");
    assert.ok(h.engine.history().audit.some(entry => entry.action === "held"));
  } finally { h.cleanup(); } }
});
test("pause and provider/permission boundaries prevent execution", async () => {
  const paused = harness({ paused: true }); try { await paused.engine.tick(); assert.equal(paused.calls, 0); } finally { paused.cleanup(); }
  const h = harness(); try {
    h.candidates([{ launch: { ...launch, provider: "unapproved" }, revision: "1", permissionBoundary: role.permissionBoundary }, { launch, revision: "2", permissionBoundary: "full-access" }]);
    await h.engine.tick(); assert.equal(h.calls, 0);
  } finally { h.cleanup(); }
});
test("per-tick/rolling run and cost reservations survive restart", async () => {
  const h = harness({ tickRunLimit: 1, periodRunLimit: 2, reserveCostPerRun: .2, periodCostLimit: .4 }); try {
    await h.engine.tick(); assert.equal(h.calls, 1); h.restart(); await h.engine.tick(); assert.equal(h.calls, 2); await h.engine.tick(); assert.equal(h.calls, 2);
    assert.equal(h.engine.history().reservations.length, 2); assert.equal(h.changes, 0);
  } finally { h.cleanup(); }
});
test("human edit while queued and at compare-and-set are preserved", async () => {
  const queued = harness({ tickRunLimit: 1 }); try { await queued.engine.tick(); queued.humanEdit(); await queued.engine.tick(); assert.equal(queued.calls, 1); assert.equal(queued.current.notes, "Human changed this"); } finally { queued.cleanup(); }
  const race = harness(); try { race.race(); await race.engine.tick(); assert.equal(race.changes, 0); assert.equal(race.current.notes, "Concurrent human note"); } finally { race.cleanup(); }
});
test("deleting the saved profile holds an active comparison without launching more reviews", async () => {
  const h = harness({ tickRunLimit: 1 });
  try {
    await h.engine.tick();
    h.deleteProfile();
    await h.engine.tick();
    assert.equal(h.calls, 1);
    assert.equal(h.changes, 0);
    assert.equal(h.engine.history().rounds[0]?.status, "held");
  } finally { h.cleanup(); }
});
test("pending mutation reconciles after crash without applying twice", async () => {
  const h = harness(); try {
    h.crashAfterCAS(); await assert.rejects(h.engine.tick(), /connection lost/); assert.equal(h.changes, 1);
    h.restart(); await h.engine.tick(); assert.equal(h.changes, 1); assert.equal(h.engine.history().rounds[0]?.status, "monitor");
  } finally { h.cleanup(); }
});
test("confirmed quality regression rolls back after two independent monitor batches", async () => {
  const h = harness(); try {
    await h.engine.tick(); h.quality(request => request.launch.model === "new" ? "weak" : "good");
    h.advance(); await h.engine.tick(); assert.equal(h.current.model, "new");
    h.advance(); await h.engine.tick(); assert.equal(h.current.model, "old"); assert.equal(h.changes, 2);
    assert.ok(h.engine.history().audit.some(entry => entry.action === "rolled-back"));
  } finally { h.cleanup(); }
});
test("dry-run preserves a pending rollback without writing and automatic mode resumes it", async () => {
  const h = harness();
  try {
    await h.engine.tick();
    h.quality(request => request.launch.model === "new" ? "weak" : "good");
    h.advance();
    await h.engine.tick();
    h.restart({ ...policy, mode: "dry-run" });
    h.advance();
    await h.engine.tick();
    assert.equal(h.engine.history().rounds[0]?.status, "rolling-back");
    h.restart({ ...policy, mode: "dry-run" });
    await h.engine.tick();
    assert.equal(h.engine.history().rounds[0]?.status, "rolling-back");
    assert.equal(h.current.model, "new");
    assert.equal(h.changes, 1);
    h.restart();
    await h.engine.tick();
    assert.equal(h.engine.history().rounds[0]?.status, "done");
    assert.equal(h.current.model, "old");
    assert.equal(h.changes, 2);
  } finally { h.cleanup(); }
});
test("retries authentication/quota failures boundedly and automatically rolls back repeated operational failures", async () => {
  const h = harness({ retryDelayMs: .01 }); try {
    await h.engine.tick(); h.quality(request => { if (request.launch.model === "new") throw new Error("quota exhausted"); return "good"; });
    for (let batch = 0; batch < 2; batch++) { h.advance(); for (let retry = 0; retry < 8; retry++) { await h.engine.tick(); h.advance(1); } }
    assert.equal(h.current.model, "old"); assert.equal(h.changes, 2);
    assert.ok(h.engine.history().jobs.some(job => job.attempts.length === 2 && job.status === "failed"));
  } finally { h.cleanup(); }
});
test("uncertain screening gets confirmation but cannot promote uncertain confirmation", async () => {
  const h = harness(); try {
    h.quality(() => "uncertain"); await h.engine.tick();
    assert.equal(h.changes, 0); assert.ok(h.engine.history().jobs.some(job => job.phase === "confirm"));
  } finally { h.cleanup(); }
});
test("dry-run executes evaluation and records decision without mutating profiles", async () => {
  const h = harness({ mode: "dry-run" }); try { await h.engine.tick(); assert.equal(h.calls, 16); assert.equal(h.changes, 0); assert.ok(h.engine.history().audit.some(entry => entry.reason.includes("Dry run"))); } finally { h.cleanup(); }
});
test("new catalog revisions are queued on later cadence", async () => {
  const h = harness(); try {
    h.quality(() => "good"); await h.engine.tick(); assert.equal(h.calls, 4);
    h.candidates([{ launch, revision: "catalog-v2", permissionBoundary: role.permissionBoundary }]); h.advance(); await h.engine.tick();
    assert.equal(h.calls, 8); assert.equal(h.engine.history().rounds.length, 2);
  } finally { h.cleanup(); }
});
test("state directory cannot be opened by a second live engine", () => {
  const h = harness(); try { assert.throws(() => new EvaluationEngine(h.directory, policy, { profiles: { get: async () => incumbent, compareAndSet: async () => false }, catalog: { discover: async () => [] }, runner: { run: async () => ({ output: "", latencyMs: 1 }) }, scorer: { score: async () => ({ materialRecall: 1, severityRecall: 1, falsePositives: 0, uncertain: false }) }, suites: [suite], authorizeLaunch: async () => true, shouldPause: async () => false }), /live scheduler/); } finally { h.cleanup(); }
});
test("launch snapshot includes harness settings but excludes unrelated saved metadata", () => {
  assert.deepEqual(launchOf(incumbent), { provider: "codex", model: "old", modeId: "plan", systemPrompt: "Review carefully", options: { sandbox: "readonly" } });
});

test("interrupted attempts retain reservations and retry with a new persisted attempt", async () => {
  const h = harness({ tickRunLimit: 1 }); try {
    await h.engine.tick();
    const interrupted = h.engine.history();
    const job = interrupted.jobs[0]; assert.ok(job); job.status = "running";
    const attempt = job.attempts[0]; assert.ok(attempt); delete attempt.finishedAt; delete attempt.result; delete attempt.score;
    h.engine.close();
    const database = h.database(); database.prepare("UPDATE engine SET state=? WHERE id=1").run(JSON.stringify(interrupted)); database.close();
    h.restart();
    assert.equal(h.engine.history().jobs[0]?.attempts[0]?.error, "Scheduler interrupted; remote outcome and spend unknown");
    h.advance(2); await h.engine.tick();
    assert.equal(h.engine.history().jobs[0]?.attempts.length, 2);
    assert.equal(h.engine.history().reservations.length, 2);
  } finally { h.cleanup(); }
});
test("unapproved incumbent and private fixture provider restrictions prevent evaluation", async () => {
  const h = harness({ roles: [{ ...role, allowedProviders: ["claude"] }] }); try { await h.engine.tick(); assert.equal(h.calls, 0); } finally { h.cleanup(); }
});

test("Opus challenger must beat the matched committee union as well as the incumbent", async () => {
  const committee = [{ ...launch, model: "committee-glm" }, { ...launch, model: "committee-deepseek" }];
  for (const referenceIsStrong of [true, false]) {
    const h = harness({ roles: [{ ...role, referenceCommittee: committee }] }); try {
      h.quality(request => JSON.stringify({ findings: request.launch.model === "new" ? [{ defect: "partial" }] : referenceIsStrong && request.launch.model.startsWith("committee") ? [{ defect: "material" }] : [] }));
      h.scorer({ score: async (_fixture, output) => {
        const found = output.includes("material");
        return { materialRecall: found ? 1 : output.includes("partial") ? .95 : .5, severityRecall: 1, falsePositives: 0, uncertain: false };
      } });
      await h.engine.tick();
      assert.equal(h.changes, referenceIsStrong ? 0 : 1);
      const jobs = h.engine.history().jobs;
      assert.ok(jobs.some(job => job.side === "reference"));
      const aggregate = jobs.find(job => job.side === "aggregate"); assert.ok(aggregate);
      assert.equal(aggregate.attempts[0]?.result?.inferenceCost, .2);
      assert.equal(aggregate.attempts[0]?.result?.latencyMs, 20);
      if (referenceIsStrong) assert.deepEqual(JSON.parse(aggregate.attempts[0]?.result?.output ?? "null"), { findings: [{ defect: "material" }] });
    } finally { h.cleanup(); }
  }
});
test("committee jobs independently reserve budgets and resume without rerunning completed members", async () => {
  const h = harness({ tickRunLimit: 3, roles: [{ ...role, referenceCommittee: [{ ...launch, model: "glm" }, { ...launch, model: "deepseek" }] }] }); try {
    h.quality(() => JSON.stringify({ findings: [] }));
    await h.engine.tick();
    assert.equal(h.calls, 3); assert.equal(h.engine.history().reservations.length, 3);
    const finishedReference = h.engine.history().jobs.find(job => job.side === "reference" && job.status === "completed"); assert.ok(finishedReference);
    h.restart(); await h.engine.tick();
    assert.equal(h.calls, 6); assert.equal(h.engine.history().jobs.find(job => job.id === finishedReference.id)?.attempts.length, 1);
  } finally { h.cleanup(); }
});
test("pause changes are observed between dispatches and before promotion", async () => {
  const h = harness(); try {
    h.pauseCheck(async () => h.calls >= 1); await h.engine.tick(); assert.equal(h.calls, 1); assert.equal(h.changes, 0);
    h.pauseCheck(async () => h.calls >= 16); await h.engine.tick(); assert.equal(h.calls, 16); assert.equal(h.changes, 0);
    h.pauseCheck(async () => false); await h.engine.tick(); assert.equal(h.changes, 1);
  } finally { h.cleanup(); }
});

test("repeated asymmetric unusable review outputs automatically roll back", async () => {
  const h = harness(); try {
    await h.engine.tick();
    h.quality(request => request.launch.model === "new" ? "uncertain" : "good");
    h.advance(); await h.engine.tick(); assert.equal(h.current.model, "new");
    h.advance(); await h.engine.tick(); assert.equal(h.current.model, "old");
  } finally { h.cleanup(); }
});
test("authorization callback rejects an elevated candidate or committee before scheduling", async () => {
  const h = harness({ roles: [{ ...role, referenceCommittee: [{ ...launch, model: "glm" }, { ...launch, model: "deepseek" }] }] }); try {
    // A production host resolves native provider families and checks actual controls here.
    h.engine.close();
    const replacement = new EvaluationEngine(h.directory, { ...policy, roles: [{ ...role, referenceCommittee: [{ ...launch, model: "glm" }, { ...launch, model: "deepseek" }] }] }, {
      profiles: { get: async () => incumbent, compareAndSet: async () => false },
      catalog: { discover: async () => [{ launch, revision: "one", permissionBoundary: role.permissionBoundary }] },
      runner: { run: async () => { throw new Error("Should never launch"); } },
      scorer: { score: async () => ({ materialRecall: 1, severityRecall: 1, falsePositives: 0, uncertain: false }) },
      suites: [suite], now: () => 10000, authorizeLaunch: async () => false, shouldPause: async () => false,
    });
    try { await replacement.tick(); assert.equal(replacement.history().jobs.length, 0); assert.ok(replacement.history().audit.some(entry => entry.action === "permission-blocked")); } finally { replacement.close(); }
  } finally { h.cleanup(); }
});
