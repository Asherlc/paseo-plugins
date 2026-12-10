import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Candidate, EngineDependencies, EvaluationScore, LabPolicy, Launch, RolePolicy, SavedProfile, Suite } from "./contracts.ts";
import type { PublishedReviewComparison } from "./published.ts";

const launchSchema = z.object({ provider: z.string(), model: z.string(), modeId: z.string().optional(), thinkingOptionId: z.string().optional(), featureValues: z.record(z.string(), z.unknown()).optional(), systemPrompt: z.string().optional(), options: z.record(z.string(), z.unknown()).optional() });
const profileSchema = launchSchema.extend({ id: z.string(), name: z.string().optional(), notes: z.string().optional() }).loose();
const scoreSchema = z.object({ materialRecall: z.number().min(0).max(1), severityRecall: z.number().min(0).max(1), falsePositives: z.number().nonnegative(), uncertain: z.boolean(), materialExpected: z.number().nonnegative().optional(), materialFound: z.number().nonnegative().optional(), severityExpected: z.number().nonnegative().optional(), severityFound: z.number().nonnegative().optional() });
const resultSchema = z.object({ output: z.string().max(2_000_000), latencyMs: z.number().nonnegative(), inferenceCost: z.number().nonnegative().optional(), allowanceCost: z.number().nonnegative().optional(), inputTokens: z.number().nonnegative().optional(), outputTokens: z.number().nonnegative().optional() });
const attemptSchema = z.object({ startedAt: z.number(), finishedAt: z.number().optional(), error: z.string().optional(), result: resultSchema.optional(), score: scoreSchema.optional() });
const jobSchema = z.object({ id: z.string(), roundId: z.string(), fixtureId: z.string(), phase: z.enum(["screen", "confirm", "monitor"]), side: z.enum(["incumbent", "challenger", "reference", "aggregate"]), memberIndex: z.number().int().nonnegative().optional(), repeat: z.number(), status: z.enum(["queued", "running", "completed", "failed"]), readyAt: z.number(), attempts: z.array(attemptSchema) });
const publishedPlanSchema = z.object({
  verdict: z.enum(["favorable", "conflicting", "unfavorable", "tied", "unmatched"]),
  priority: z.number(),
  sources: z.array(z.object({
    source: z.string(), revision: z.string(), url: z.string(), harness: z.string(),
    incumbentScore: z.number(), challengerScore: z.number(),
    incumbentRecall: z.number(), challengerRecall: z.number(),
    incumbentPrecision: z.number(), challengerPrecision: z.number(),
    incumbentCost: z.number().optional(), challengerCost: z.number().optional(),
    incumbentCostBasis: z.string().optional(), challengerCostBasis: z.string().optional(),
  })),
});
const roundSchema = z.object({
  id: z.string(), roleId: z.string(), policyHash: z.string(), suiteHash: z.string(),
  candidate: z.object({ launch: launchSchema, revision: z.string(), permissionBoundary: z.string() }),
  incumbent: profileSchema,
  status: z.enum(["screen", "confirm", "promoting", "monitor", "rolling-back", "done", "held"]),
  changedProfile: profileSchema.optional(), monitorDue: z.number().optional(), monitorIndex: z.number().default(0),
  regressionCount: z.number().default(0), failureCount: z.number().default(0),
  publishedEvidence: publishedPlanSchema.optional(), planKey: z.string().optional(),
  screening: z.enum(["local", "published", "confirmation-only"]).optional(), completedComparison: z.boolean().optional(),
});
const auditSchema = z.object({ at: z.number(), roundId: z.string().optional(), action: z.string(), reason: z.string() });
const reservationSchema = z.object({ at: z.number(), cost: z.number(), kind: z.enum(["review", "judge"]).optional() });
const stateSchema = z.object({ version: z.literal(1), nextDiscovery: z.record(z.string(), z.number()), rounds: z.array(roundSchema), jobs: z.array(jobSchema), reservations: z.array(reservationSchema), audit: z.array(auditSchema) });
type State = z.infer<typeof stateSchema>;
type Round = z.infer<typeof roundSchema>;
type Job = z.infer<typeof jobSchema>;
type Reservation = z.infer<typeof reservationSchema>;
type PublishedPlan = z.infer<typeof publishedPlanSchema>;
type ScoreSummary = EvaluationScore & { count: number; cost?: number; latency: number; failures: number };
const phasePriority: Record<Job["phase"], number> = { screen: 0, confirm: 1, monitor: 2 };
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
};
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const equal = (a: unknown, b: unknown) => a === undefined || b === undefined ? a === b : hash(a) === hash(b);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** One durable host-local scheduler. All external changes have a saved intent and an exact snapshot. */
export class EvaluationEngine {
  #database: DatabaseSync;
  #state: State;
  #policy: LabPolicy;
  #dependencies: EngineDependencies;
  #busy = false;
  #closed = false;
  #owner = crypto.randomUUID();
  constructor(directory: string, policy: LabPolicy, dependencies: EngineDependencies) {
    this.#policy = structuredClone(policy);
    this.#dependencies = dependencies;
    validatePolicy(policy);
    for (const role of policy.roles) {
      const suite = this.#suite(role);
      validateSuite(suite);
      const screenCount = suite.cases.filter(fixture => fixture.partition === "screen").length;
      if ((suite.cases.length - screenCount) * role.confirmationRepeats <= screenCount * role.screenRepeats) {
        throw new Error(`Confirmation for ${role.id} must contain more independent runs than screening`);
      }
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, "evaluations.sqlite");
    this.#database = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.#database.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS engine (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS owner (id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL, token TEXT NOT NULL)");
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const owner = this.#database.prepare("SELECT pid FROM owner WHERE id=1").get();
      if (owner) {
        const pid = z.number().int().positive().parse(owner.pid);
        let alive = true;
        try { process.kill(pid, 0); } catch (error) { if (error instanceof Error && "code" in error && error.code === "ESRCH") alive = false; }
        if (alive) throw new Error("Profile Lab already has a live scheduler for this state directory");
      }
      this.#database.prepare("INSERT OR REPLACE INTO owner VALUES(1,?,?)").run(process.pid, this.#owner);
      this.#database.exec("COMMIT");
    } catch (error) { this.#database.exec("ROLLBACK"); this.#database.close(); throw error; }
    const row = this.#database.prepare("SELECT state FROM engine WHERE id=1").get();
    this.#state = row ? stateSchema.parse(JSON.parse(z.string().parse(row.state))) : { version: 1, nextDiscovery: {}, rounds: [], jobs: [], reservations: [], audit: [] };
    for (const job of this.#state.jobs.filter(job => job.status === "running")) {
      const attempt = job.attempts.at(-1);
      if (attempt) { attempt.finishedAt = this.#now(); attempt.error = "Scheduler interrupted; remote outcome and spend unknown"; }
      job.status = job.side !== "aggregate" && job.attempts.length < policy.maxAttempts ? "queued" : "failed";
      job.readyAt = this.#now() + policy.retryDelayMs;
      this.#audit("interrupted", `Retained spend reservation for interrupted job ${job.id}`, job.roundId);
    }
    this.#save();
  }
  history() { return structuredClone(this.#state); }
  async tick(): Promise<void> {
    if (this.#closed || this.#busy || this.#policy.paused) return;
    this.#busy = true;
    try {
      await this.#reconcile();
      await this.#discover();
      let launched = 0;
      while (launched < this.#policy.tickRunLimit) {
        if (await this.#dependencies.shouldPause()) break;
        await this.#advance();
        const job = this.#nextJob();
        if (!job) break;
        launched++;
        await this.#run(job);
      }
      await this.#advance();
    } finally { this.#save(); this.#busy = false; }
  }
  close() {
    if (this.#busy) throw new Error("Wait for the active tick before closing Profile Lab");
    if (this.#closed) return;
    this.#closed = true;
    this.#database.prepare("DELETE FROM owner WHERE token=?").run(this.#owner);
    this.#database.close();
  }
  #now() { return this.#dependencies.now?.() ?? Date.now(); }
  #save() { this.#database.prepare("INSERT OR REPLACE INTO engine VALUES(1,?)").run(JSON.stringify(this.#state)); }
  #audit(action: string, reason: string, roundId?: string) { this.#state.audit.push({ at: this.#now(), roundId, action, reason }); }
  #role(round: Round) { return this.#policy.roles.find(role => role.id === round.roleId); }
  #suite(role: RolePolicy) { const suite = this.#dependencies.suites.find(suite => suite.id === role.suiteId); if (!suite) throw new Error(`Missing suite ${role.suiteId}`); return suite; }
  #canReserve(costs: number[]) {
    const reservations = this.#state.reservations.filter(entry => entry.at > this.#now() - this.#policy.periodMs);
    const spent = reservations.reduce((total, entry) => total + entry.cost, 0);
    const requested = costs.reduce((total, cost) => total + cost, 0);
    return reservations.length + costs.length <= this.#policy.periodRunLimit && spent + requested <= this.#policy.periodCostLimit;
  }
  #judgeCost(suite: Suite, side: Job["side"]) {
    return side === "reference" ? undefined : suite.scoringCostPerReview;
  }
  #nextJob(): Job | undefined {
    const rounds = new Map(this.#state.rounds.map(round => [round.id, round]));
    const now = this.#now();
    const queued = this.#state.jobs.filter(job => job.side !== "aggregate" && job.status === "queued" && job.readyAt <= now && rounds.get(job.roundId)?.status === job.phase);
    queued.sort((a, b) => phasePriority[b.phase] - phasePriority[a.phase]
      || (rounds.get(b.roundId)?.publishedEvidence?.priority ?? 0) - (rounds.get(a.roundId)?.publishedEvidence?.priority ?? 0));
    return queued.find(job => {
      const round = rounds.get(job.roundId);
      const role = round && this.#role(round);
      if (!role) return false;
      const judge = this.#judgeCost(this.#suite(role), job.side);
      return this.#canReserve(judge === undefined ? [this.#policy.reserveCostPerRun] : [this.#policy.reserveCostPerRun, judge]);
    });
  }
  async #discover() {
    for (const role of this.#policy.roles) {
      if ((this.#state.nextDiscovery[role.id] ?? 0) > this.#now()) continue;
      if (this.#state.rounds.some(round => round.roleId === role.id && !["done", "held", "monitor"].includes(round.status))) continue;
      const incumbent = await this.#dependencies.profiles.get(role.profileId);
      if (!incumbent) { this.#audit("discovery-skipped", `Saved profile ${role.profileId} is missing`); continue; }
      if (!role.allowedProviders.includes(incumbent.provider) || role.referenceCommittee?.some(member => !role.allowedProviders.includes(member.provider))) { this.#audit("provider-blocked", `Incumbent provider ${incumbent.provider} is not approved`); continue; }
      const incumbentLaunch = launchOf(incumbent);
      const committeeApprovals = await Promise.all((role.referenceCommittee ?? []).map(member => this.#dependencies.authorizeLaunch(incumbentLaunch, member)));
      if (committeeApprovals.includes(false)) { this.#audit("permission-blocked", "Reference committee would cross the incumbent authorization boundary"); continue; }
      const suite = this.#suite(role);
      const screenCount = suite.cases.filter(fixture => fixture.partition === "screen").length;
      let candidates: Candidate[];
      try { candidates = await this.#dependencies.catalog.discover(role, incumbent); }
      catch (error) { this.#audit("catalog-error", errorText(error)); this.#state.nextDiscovery[role.id] = this.#now() + this.#policy.retryDelayMs; continue; }
      this.#state.nextDiscovery[role.id] = this.#now() + role.cadenceMs;
      const policyHash = hash(role);
      const suiteHash = hash(suite);
      const attemptedPlans = new Map<string, number>();
      for (const existing of this.#state.rounds) {
        if (existing.planKey) attemptedPlans.set(existing.planKey, (attemptedPlans.get(existing.planKey) ?? 0) + 1);
      }
      const plans = candidates
        .filter(candidate => role.allowedProviders.includes(candidate.launch.provider) && candidate.permissionBoundary === role.permissionBoundary && !equal(candidate.launch, incumbentLaunch))
        .map(candidate => {
          const comparison = this.#dependencies.publishedEvidence?.compare(incumbentLaunch, candidate.launch);
          const publishedEvidence = comparison && publishedPlan(comparison);
          // A feed refresh can change its revision without changing either model's results.
          const relevantScores = publishedEvidence?.sources.map(({ revision: _revision, ...scores }) => scores);
          const screening: NonNullable<Round["screening"]> = screenCount === 0 ? "confirmation-only"
            : suite.source === "upstream" && this.#dependencies.publishedEvidence?.canReplaceScreening && publishedSupportsConfirmation(role, comparison) ? "published" : "local";
          const planKey = hash([this.#policy.mode, policyHash, suiteHash, candidate, incumbent, screening, relevantScores]);
          return { candidate, publishedEvidence, screening, planKey };
        })
        .sort((a, b) => {
          const opportunities = role.maxCandidatesPerDiscovery === undefined ? 0 : (attemptedPlans.get(a.planKey) ?? 0) - (attemptedPlans.get(b.planKey) ?? 0);
          return opportunities || (b.publishedEvidence?.priority ?? 0) - (a.publishedEvidence?.priority ?? 0);
        });
      let queued = 0;
      for (const { candidate, publishedEvidence, screening, planKey } of plans) {
        if (role.maxCandidatesPerDiscovery !== undefined && queued >= role.maxCandidatesPerDiscovery) break;
        if (!await this.#dependencies.authorizeLaunch(incumbentLaunch, candidate.launch)) { this.#audit("permission-blocked", "Challenger would cross the incumbent authorization boundary"); continue; }
        if (suite.cases.some(fixture => fixture.allowedProviders && (!fixture.allowedProviders.includes(candidate.launch.provider) || !fixture.allowedProviders.includes(incumbent.provider) || role.referenceCommittee?.some(member => !fixture.allowedProviders?.includes(member.provider))))) { this.#audit("provider-blocked", `Suite provider approval excludes ${candidate.launch.provider} or ${incumbent.provider}`); continue; }
        const phase = screening === "local" ? "screen" : "confirm";
        const id = hash([planKey, Math.floor(this.#now() / role.cadenceMs)]);
        if (this.#state.rounds.some(existing => existing.id === id ||
          suite.source === "upstream" && existing.planKey === planKey && (existing.completedComparison || existing.status === "done"))) continue;
        const round: Round = { id, roleId: role.id, policyHash, suiteHash, candidate, incumbent, status: phase, screening, publishedEvidence, planKey, monitorIndex: 0, regressionCount: 0, failureCount: 0 };
        this.#state.rounds.push(round);
        this.#enqueue(round, role, suite, phase);
        queued++;
        this.#audit("discovered", `Queued ${candidate.launch.provider}/${candidate.launch.model} revision ${candidate.revision} for role ${role.id}`, round.id);
        if (publishedEvidence?.sources.length) this.#audit("published-evidence", `Published comparison ${publishedEvidence.verdict}: ${publishedEvidence.sources.map(source => `${source.source} (${source.revision}, ${source.url}) F2 ${source.incumbentScore} → ${source.challengerScore}`).join("; ")}`, round.id);
        if (screening === "published") this.#audit("published-screening", "Comparable published scores cleared the screening threshold; queued matched local confirmation", round.id);
        if (screening === "confirmation-only") this.#audit("confirmation-only", "Queued matched local confirmation on the configured upstream suite", round.id);
      }
      this.#save();
    }
  }
  #enqueue(round: Round, role: RolePolicy, suite: Suite, phase: Job["phase"]) {
    const repeats = phase === "screen" ? role.screenRepeats : role.confirmationRepeats;
    const fixtures = suite.cases.filter(fixture => fixture.partition === (phase === "screen" ? "screen" : "confirm"));
    for (let repeat = 0; repeat < repeats; repeat++) for (const fixture of fixtures) {
      const arms: { side: Job["side"]; memberIndex?: number }[] = [{ side: "incumbent" }, { side: "challenger" }];
      if (phase !== "monitor") role.referenceCommittee?.forEach((_member, memberIndex) => arms.push({ side: "reference", memberIndex }));
      for (const arm of arms) {
        const id = hash([round.id, phase, phase === "monitor" ? round.monitorIndex : 0, fixture.id, repeat, arm.side, arm.memberIndex]);
        if (!this.#state.jobs.some(job => job.id === id)) this.#state.jobs.push({ id, roundId: round.id, fixtureId: fixture.id, phase, ...arm, repeat, status: "queued", readyAt: this.#now(), attempts: [] });
      }
    }
  }

  async #run(job: Job) {
    const round = this.#state.rounds.find(round => round.id === job.roundId);
    if (!round) throw new Error("Missing round");
    const role = this.#role(round);
    if (!role) return;
    const current = await this.#dependencies.profiles.get(role.profileId);
    const expected = round.status === "monitor" ? round.changedProfile : round.incumbent;
    if (!equal(current, expected)) { this.#hold(round, "Human or concurrent profile edit detected; no further changes"); return; }
    const suite = this.#suite(role);
    const fixture = suite.cases.find(fixture => fixture.id === job.fixtureId);
    if (!fixture) { this.#hold(round, "Pinned fixture disappeared"); return; }
    job.status = "running";
    const attempt: z.infer<typeof attemptSchema> = { startedAt: this.#now() };
    job.attempts.push(attempt);
    const reservation: Reservation = { at: this.#now(), cost: this.#policy.reserveCostPerRun, kind: "review" };
    this.#state.reservations.push(reservation);
    const judgeCost = this.#judgeCost(suite, job.side);
    if (judgeCost !== undefined) this.#state.reservations.push({ at: this.#now(), cost: judgeCost, kind: "judge" });
    this.#save();
    try {
      const launch = job.side === "incumbent" ? launchOf(round.incumbent) : job.side === "reference" && job.memberIndex !== undefined ? role.referenceCommittee?.[job.memberIndex] : round.candidate.launch;
      if (!launch) throw new Error("Reference committee member is missing");
      const result = resultSchema.parse(await this.#dependencies.runner.run({ jobId: job.id, attempt: job.attempts.length, fixture, launch, timeoutMs: role.timeoutMs }));
      attempt.result = result;
      // Unknown usage retains the full reservation. Known overages reduce future allowance.
      reservation.cost = Math.max(reservation.cost, result.inferenceCost ?? 0);
      // An upstream judge scores the merged committee review once. Each member still reserves and records its inspection cost.
      if (job.side !== "reference" || suite.source !== "upstream") attempt.score = scoreSchema.parse(await this.#dependencies.scorer.score(fixture, result.output));
      job.status = "completed";
    } catch (error) {
      attempt.error = errorText(error);
      job.status = job.attempts.length < this.#policy.maxAttempts ? "queued" : "failed";
      job.readyAt = this.#now() + this.#policy.retryDelayMs;
      this.#audit("run-error", `${job.id} attempt ${job.attempts.length}: ${attempt.error}`, round.id);
    } finally { attempt.finishedAt = this.#now(); this.#save(); }
  }
  async #advance() {
    for (const round of this.#state.rounds) {
      if (!["screen", "confirm", "monitor"].includes(round.status)) continue;
      const role = this.#role(round);
      if (!role || hash(role) !== round.policyHash || hash(this.#suite(role)) !== round.suiteHash) { this.#hold(round, "Role policy or pinned suite changed"); continue; }
      const phase = round.status === "screen" ? "screen" : round.status === "confirm" ? "confirm" : "monitor";
      let jobs = this.#state.jobs.filter(job => job.roundId === round.id && job.phase === phase);
      if (phase === "monitor") {
        if (round.monitorDue !== undefined) {
          if (this.#now() < round.monitorDue) continue;
          round.monitorDue = undefined;
          round.monitorIndex++;
          this.#enqueue(round, role, this.#suite(role), "monitor");
        }
        const perBatch = this.#suite(role).cases.filter(fixture => fixture.partition === "confirm").length * role.confirmationRepeats * 2;
        jobs = this.#state.jobs.filter(job => job.roundId === round.id && job.phase === "monitor").slice(-perBatch);
      }
      if (!jobs.length || jobs.some(job => ["queued", "running"].includes(job.status))) continue;
      const incumbent = summarize(jobs.filter(job => job.side === "incumbent"));
      const challenger = summarize(jobs.filter(job => job.side === "challenger"));
      if (phase === "monitor") {
        round.failureCount = challenger.failures > incumbent.failures || (challenger.uncertain && !incumbent.uncertain) ? round.failureCount + 1 : 0;
        const regression = !challenger.uncertain && !incumbent.uncertain && challenger.count >= role.minMatched && incumbent.count >= role.minMatched && (incumbent.materialRecall - challenger.materialRecall >= role.rollbackRecallDrop || incumbent.severityRecall - challenger.severityRecall >= role.rollbackRecallDrop || challenger.falsePositives > role.maxFalsePositives);
        round.regressionCount = regression ? round.regressionCount + 1 : 0;
        if (round.failureCount >= role.rollbackFailures || round.regressionCount >= 2) { await this.#change(round, role, true); continue; }
        round.monitorDue = this.#now() + role.cadenceMs;
        this.#audit("monitor", `Matched monitoring: regression batches ${round.regressionCount}, operational failure batches ${round.failureCount}`, round.id);
      } else {
        const reference = role.referenceCommittee?.length ? await this.#committee(round, role, jobs) : undefined;
        if (role.referenceCommittee?.length && !reference) continue;
        const incumbentVerdict = promotionVerdict(incumbent, challenger, role, phase === "confirm");
        const referenceVerdict = reference ? promotionVerdict(reference, challenger, role, phase === "confirm") : undefined;
        const verdict = incumbentVerdict ?? (referenceVerdict ? `Reference committee: ${referenceVerdict}` : undefined);
        const uncertain = incumbent.uncertain || challenger.uncertain || reference?.uncertain;
        if (verdict && !(phase === "screen" && uncertain)) {
          const completedComparison = !uncertain && !incumbent.failures && !challenger.failures && !reference?.failures;
          this.#hold(round, verdict, completedComparison);
          continue;
        }
        if (phase === "screen") { round.status = "confirm"; this.#enqueue(round, role, this.#suite(role), "confirm"); this.#audit("confirmation", "Screening improved; queued larger independent confirmation partition", round.id); }
        else await this.#change(round, role, false);
      }
      this.#save();
    }
  }
  async #committee(round: Round, role: RolePolicy, jobs: Job[]): Promise<ScoreSummary | undefined> {
    const groups = new Map<string, Job[]>();
    for (const job of jobs.filter(job => job.side === "reference")) {
      const key = hash([round.id, job.phase, job.fixtureId, job.repeat]);
      const group = groups.get(key) ?? [];
      group.push(job); groups.set(key, group);
    }
    const aggregates: Job[] = [];
    const suite = this.#suite(role);
    for (const [key, members] of groups) {
      const cached = this.#state.jobs.find(job => job.id === key);
      const first = members[0];
      if (!first) continue;
      const aggregate: Job = cached ?? { ...first, id: key, side: "aggregate", memberIndex: undefined, attempts: [], status: "failed" };
      if (!cached) this.#state.jobs.push(aggregate);
      aggregates.push(aggregate);
      if (aggregate.status === "completed" || aggregate.attempts.length >= this.#policy.maxAttempts) continue;
      const fixture = suite.cases.find(fixture => fixture.id === first.fixtureId);
      if (!fixture || members.length !== role.referenceCommittee?.length || members.some(member => member.status !== "completed")) continue;
      const judge = this.#judgeCost(suite, "aggregate");
      if (aggregate.readyAt > this.#now() || (judge !== undefined && !this.#canReserve([judge])) || await this.#dependencies.shouldPause()) return undefined;
      const attempt: z.infer<typeof attemptSchema> = { startedAt: this.#now() };
      aggregate.attempts.push(attempt);
      aggregate.status = "running";
      try {
        const findings = new Map<string, unknown>();
        for (const member of members) {
          const result = member.attempts.at(-1)?.result;
          if (!result) throw new Error("Missing committee output");
          const response = z.object({ findings: z.array(z.unknown()).max(100) }).parse(JSON.parse(result.output));
          for (const finding of response.findings) findings.set(hash(finding), finding);
        }
        const output = JSON.stringify({ findings: [...findings.values()] });
        const attempts = members.flatMap(member => member.attempts);
        const sumMetric = (metric: "inferenceCost" | "allowanceCost" | "inputTokens" | "outputTokens") => attempts.every(attempt => attempt.result?.[metric] !== undefined) ? attempts.reduce((total, attempt) => total + (attempt.result?.[metric] ?? 0), 0) : undefined;
        const result = { output, latencyMs: attempts.reduce((total, attempt) => total + (attempt.result?.latencyMs ?? Math.max(0, (attempt.finishedAt ?? attempt.startedAt) - attempt.startedAt)), 0), inferenceCost: sumMetric("inferenceCost"), allowanceCost: sumMetric("allowanceCost"), inputTokens: sumMetric("inputTokens"), outputTokens: sumMetric("outputTokens") };
        if (judge !== undefined) this.#state.reservations.push({ at: this.#now(), cost: judge, kind: "judge" });
        this.#save();
        attempt.score = scoreSchema.parse(await this.#dependencies.scorer.score(fixture, output));
        attempt.result = result;
        aggregate.status = "completed";
      } catch (error) {
        attempt.error = `Committee aggregation: ${errorText(error)}`;
        aggregate.status = "failed";
        aggregate.readyAt = this.#now() + this.#policy.retryDelayMs;
        this.#audit("run-error", `${aggregate.id} attempt ${aggregate.attempts.length}: ${attempt.error}`, round.id);
      } finally {
        attempt.finishedAt = this.#now();
        this.#save();
      }
      if (aggregate.status === "failed" && aggregate.attempts.length < this.#policy.maxAttempts) return undefined;
    }
    this.#save();
    return summarize(aggregates);
  }
  #hold(round: Round, reason: string, completedComparison = false) { round.status = "held"; round.completedComparison = completedComparison; this.#audit("held", reason, round.id); this.#save(); }
  async #change(round: Round, role: RolePolicy, rollback: boolean) {
    if (await this.#dependencies.shouldPause()) return;
    if (!rollback && this.#policy.mode === "dry-run") { this.#hold(round, "Dry run: sufficient evidence; saved profile would change in automatic mode", true); return; }
    round.status = rollback ? "rolling-back" : "promoting";
    const qualifyingEvidence = round.screening === "published" ? "Published screening and matched local confirmation"
      : round.screening === "confirmation-only" ? "Matched upstream confirmation" : "Matched screening and independent confirmation";
    this.#audit(rollback ? "rollback-intent" : "promotion-intent", rollback ? "Confirmed regression or operational failure threshold crossed; restore incumbent snapshot" : `${qualifyingEvidence} passed recall, severity, noise, latency and cost policy`, round.id);
    this.#save();
    await this.#applyIntent(round, role);
  }
  async #applyIntent(round: Round, role: RolePolicy) {
    if (this.#policy.mode === "dry-run" || await this.#dependencies.shouldPause()) return;
    const rollback = round.status === "rolling-back";
    const before = rollback ? round.changedProfile : round.incumbent;
    if (!before) { this.#hold(round, "Missing profile snapshot"); return; }
    const targetLaunch = rollback ? launchOf(round.incumbent) : round.candidate.launch;
    const target: SavedProfile = { ...before, ...targetLaunch };
    // Optional launch members must be removed when absent in destination.
    for (const key of ["modeId", "thinkingOptionId", "featureValues", "systemPrompt", "options"]) if (!Object.hasOwn(targetLaunch, key)) delete target[key];
    const current = await this.#dependencies.profiles.get(role.profileId);
    let applied = equal(current, target);
    if (!applied && equal(current, before)) applied = await this.#dependencies.profiles.compareAndSet(role.profileId, before, targetLaunch);
    if (!applied) { this.#hold(round, "Profile changed concurrently; abandoned pending change"); return; }
    if (rollback) { round.status = "done"; this.#audit("rolled-back", "Restored the previous launched profile after confirmed regressions; kept profile ID and notes", round.id); }
    else { round.changedProfile = target; round.status = "monitor"; round.monitorDue = this.#now() + role.cadenceMs; this.#audit("promoted", "Saved profile now uses the independently confirmed challenger; automatic monitoring enabled", round.id); }
    this.#save();
  }
  async #reconcile() {
    for (const round of this.#state.rounds) {
      if (!["promoting", "rolling-back"].includes(round.status)) continue;
      const role = this.#role(round);
      if (!role || hash(role) !== round.policyHash || (round.status === "promoting" && this.#policy.mode !== "automatic")) { this.#hold(round, "Policy changed while a profile change was pending"); continue; }
      await this.#applyIntent(round, role);
    }
  }
}

export function launchOf(profile: SavedProfile): Launch {
  return { provider: profile.provider, model: profile.model, ...(profile.modeId === undefined ? {} : { modeId: profile.modeId }), ...(profile.thinkingOptionId === undefined ? {} : { thinkingOptionId: profile.thinkingOptionId }), ...(profile.featureValues === undefined ? {} : { featureValues: profile.featureValues }), ...(profile.systemPrompt === undefined ? {} : { systemPrompt: profile.systemPrompt }), ...(profile.options === undefined ? {} : { options: profile.options }) };
}
function publishedPlan(comparison: PublishedReviewComparison): PublishedPlan {
  return {
    verdict: comparison.verdict,
    priority: comparison.priority,
    sources: comparison.comparisons.map(pair => ({
      source: pair.source, revision: pair.revision, url: pair.url, harness: pair.harness,
      incumbentScore: pair.incumbent.score, challengerScore: pair.challenger.score,
      incumbentRecall: pair.incumbent.recall, challengerRecall: pair.challenger.recall,
      incumbentPrecision: pair.incumbent.precision, challengerPrecision: pair.challenger.precision,
      incumbentCost: pair.incumbent.costPerReview, challengerCost: pair.challenger.costPerReview,
      incumbentCostBasis: pair.incumbent.costBasis, challengerCostBasis: pair.challenger.costBasis,
    })),
  };
}
function publishedSupportsConfirmation(role: RolePolicy, comparison: PublishedReviewComparison | undefined): boolean {
  const screening = role.publishedScreening;
  if (!screening || role.referenceCommittee?.length || comparison?.verdict !== "favorable" || !comparison.comparisons.length) return false;
  return comparison.comparisons.every(({ incumbent, challenger }) => {
    const intervalSupportsImprovement = !incumbent.scoreInterval || !challenger.scoreInterval || challenger.scoreInterval[0] > incumbent.scoreInterval[1];
    return challenger.score - incumbent.score >= screening.minScoreDelta && challenger.recall >= incumbent.recall && intervalSupportsImprovement;
  });
}
function summarize(jobs: Job[]): ScoreSummary {
  const successes = jobs.flatMap(job => { const attempt = job.attempts.at(-1); return job.status === "completed" && attempt?.score && attempt.result ? [{ score: attempt.score, result: attempt.result }] : []; });
  const count = successes.length;
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  const recall = (kind: "material" | "severity") => {
    const expected = successes.map(run => kind === "material" ? run.score.materialExpected : run.score.severityExpected);
    const found = successes.map(run => kind === "material" ? run.score.materialFound : run.score.severityFound);
    if (expected.every(value => value !== undefined) && found.every(value => value !== undefined)) {
      const denominator = expected.reduce<number>((total, value) => total + (value ?? 0), 0);
      const numerator = found.reduce<number>((total, value) => total + (value ?? 0), 0);
      return denominator > 0 ? numerator / denominator : 1;
    }
    return mean(successes.map(run => kind === "material" ? run.score.materialRecall : run.score.severityRecall));
  };
  // An aggregate's successful result already includes all member attempts. Judge retries are tracked separately.
  const reviewAttempts = jobs.map(job => job.side === "aggregate" ? job.attempts.filter(attempt => attempt.result !== undefined) : job.attempts);
  const latency = mean(reviewAttempts.map(attempts => attempts.reduce((total, attempt) => total + (attempt.result?.latencyMs ?? Math.max(0, (attempt.finishedAt ?? attempt.startedAt) - attempt.startedAt)), 0)));
  const cost = reviewAttempts.every(attempts => attempts.every(attempt => attempt.result?.inferenceCost !== undefined))
    ? mean(reviewAttempts.map(attempts => attempts.reduce((total, attempt) => total + (attempt.result?.inferenceCost ?? 0), 0)))
    : undefined;
  return { count, failures: jobs.length - count, materialRecall: recall("material"), severityRecall: recall("severity"), falsePositives: mean(successes.map(run => run.score.falsePositives)), uncertain: successes.some(run => run.score.uncertain), latency, cost };
}
function promotionVerdict(incumbent: ScoreSummary, challenger: ScoreSummary, role: RolePolicy, confirmation: boolean): string | undefined {
  if (incumbent.failures || challenger.failures) return "Operational failures make the comparison incomplete";
  if (incumbent.uncertain || challenger.uncertain) return "Scoring uncertainty requires more independent evidence; incumbent retained";
  if (incumbent.count !== challenger.count || (confirmation && challenger.count < role.minMatched)) return "Insufficient matched sample";
  if (challenger.materialRecall < role.minRecall || challenger.materialRecall < incumbent.materialRecall || challenger.severityRecall < role.minSeverityRecall || challenger.severityRecall < incumbent.severityRecall) return "Challenger did not meet material and severity recall gates";
  if (challenger.falsePositives > role.maxFalsePositives || challenger.falsePositives > incumbent.falsePositives) return "Challenger added review noise";
  if (challenger.latency > incumbent.latency * role.maxLatencyRatio) return "Challenger exceeded the latency tradeoff";
  if (role.requireCost && (incumbent.cost === undefined || challenger.cost === undefined)) return "Missing cost telemetry; incumbent retained";
  if (incumbent.cost !== undefined && challenger.cost !== undefined && challenger.cost > incumbent.cost * role.maxCostRatio) return "Challenger exceeded the cost tradeoff";
  const qualityGain = challenger.materialRecall - incumbent.materialRecall;
  const costGain = incumbent.cost !== undefined && challenger.cost !== undefined && incumbent.cost > 0 ? (incumbent.cost - challenger.cost) / incumbent.cost : 0;
  if (qualityGain < role.minImprovement && costGain < role.minImprovement) return "Ambiguous evidence or tie; incumbent retained";
  return undefined;
}
function validatePolicy(policy: LabPolicy) {
  const positive = [policy.periodMs, policy.periodRunLimit, policy.tickRunLimit, policy.concurrency, policy.maxAttempts, policy.reserveCostPerRun, policy.periodCostLimit];
  if (positive.some(value => !Number.isFinite(value) || value <= 0) || !Number.isInteger(policy.maxAttempts)) throw new Error("Invalid positive budget or scheduler policy");
  if (policy.concurrency !== 1) throw new Error("Profile Lab runs one review at a time");
  if (policy.reserveCostPerRun > policy.periodCostLimit) throw new Error("Per-run reservation exceeds the period cost limit");
  const ids = new Set<string>();
  for (const role of policy.roles) {
    if (ids.has(role.id)) throw new Error("Duplicate role ID"); ids.add(role.id);
    if (![role.cadenceMs, role.timeoutMs, role.screenRepeats, role.confirmationRepeats, role.minMatched, role.rollbackFailures, role.rollbackRecallDrop, role.minImprovement].every(value => Number.isFinite(value) && value > 0)) throw new Error(`Invalid role policy ${role.id}`);
    if (!role.allowedProviders.length) throw new Error("Role needs approved providers");
    if (role.referenceCommittee && role.referenceCommittee.length < 2) throw new Error("Reference committee needs at least two approved members");
    if (role.maxCandidatesPerDiscovery !== undefined && (!Number.isInteger(role.maxCandidatesPerDiscovery) || role.maxCandidatesPerDiscovery < 1)) throw new Error("Role discovery cap must be a positive integer");
    if (role.publishedScreening && !(role.publishedScreening.minScoreDelta > 0 && role.publishedScreening.minScoreDelta <= 1)) throw new Error("Published screening score delta must be a fraction between zero and one");
  }
}
function validateSuite(suite: Suite) {
  const screen = suite.cases.filter(fixture => fixture.partition === "screen");
  const confirm = suite.cases.filter(fixture => fixture.partition === "confirm");
  if ((!screen.length && suite.source !== "upstream") || confirm.length <= screen.length || confirm.length < 2 || new Set(suite.cases.map(fixture => fixture.id)).size !== suite.cases.length) throw new Error("Suite needs unique IDs and a larger independent confirmation partition");
  if (suite.source === "upstream" && (suite.scoringCostPerReview === undefined || !Number.isFinite(suite.scoringCostPerReview) || suite.scoringCostPerReview <= 0)) throw new Error("Upstream suite requires a positive judge cost reservation");
}
