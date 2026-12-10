import type { PublishedReviewComparison } from "./published.ts";

export type Launch = {
  provider: string;
  model: string;
  modeId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  systemPrompt?: string;
  options?: Record<string, unknown>;
};
export type SavedProfile = Launch & { id: string; name?: string; notes?: string; [key: string]: unknown };
export type Candidate = { launch: Launch; revision: string; permissionBoundary: string };
export type ReviewCase = { id: string; input: string; partition: "screen" | "confirm"; allowedProviders?: string[] };
export type Suite = {
  id: string;
  version: string;
  cases: ReviewCase[];
  source?: "upstream";
  /** Cost allowance reserved before an upstream scoring request. */
  scoringCostPerReview?: number;
};
export type EvaluationScore = { materialRecall: number; severityRecall: number; falsePositives: number; uncertain: boolean; materialExpected?: number; materialFound?: number; severityExpected?: number; severityFound?: number };
export type RunResult = {
  output: string;
  latencyMs: number;
  inferenceCost?: number;
  allowanceCost?: number;
  inputTokens?: number;
  outputTokens?: number;
};
export type RunRequest = { jobId: string; attempt: number; launch: Launch; fixture: ReviewCase; timeoutMs: number };
export interface Runner { run(request: RunRequest): Promise<RunResult> }
export interface ProfileStore {
  get(id: string): Promise<SavedProfile | undefined>;
  /** Compare the entire saved profile, preserve its ID, notes and unrelated fields. */
  compareAndSet(id: string, expected: SavedProfile, launch: Launch): Promise<boolean>;
}
export interface Catalog { discover(role: RolePolicy, incumbent: SavedProfile): Promise<Candidate[]> }
export interface Scorer { score(fixture: ReviewCase, output: string): Promise<EvaluationScore> }
export type RolePolicy = {
  id: string;
  profileId: string;
  suiteId: string;
  allowedProviders: string[];
  referenceCommittee?: Launch[];
  permissionBoundary: string;
  cadenceMs: number;
  timeoutMs: number;
  screenRepeats: number;
  /** Allow consistent, comparable published results to replace screening for upstream suites. */
  publishedScreening?: { minScoreDelta: number };
  maxCandidatesPerDiscovery?: number;
  confirmationRepeats: number;
  minMatched: number;
  minRecall: number;
  minSeverityRecall: number;
  maxFalsePositives: number;
  minImprovement: number;
  maxCostRatio: number;
  maxLatencyRatio: number;
  requireCost: boolean;
  rollbackFailures: number;
  rollbackRecallDrop: number;
};
export type LabPolicy = {
  version: 1;
  mode: "automatic" | "dry-run";
  paused: boolean;
  periodMs: number;
  periodRunLimit: number;
  tickRunLimit: number;
  concurrency: number;
  maxAttempts: number;
  retryDelayMs: number;
  /** Reservation charged before execution, even when metrics are absent. */
  reserveCostPerRun: number;
  periodCostLimit: number;
  roles: RolePolicy[];
};
export type EngineDependencies = {
  profiles: ProfileStore;
  catalog: Catalog;
  runner: Runner;
  scorer: Scorer;
  suites: Suite[];
  publishedEvidence?: {
    compare(incumbent: Launch, challenger: Launch): PublishedReviewComparison;
    canReplaceScreening?: boolean;
  };
  now?: () => number;
  shouldPause?: () => Promise<boolean>;
  authorizeLaunch?: (source: Launch, destination: Launch) => Promise<boolean>;
};
