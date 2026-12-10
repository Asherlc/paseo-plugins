import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { publicDemoSuiteId } from "./config.ts";
import { isDeepStrictEqual } from "node:util";
import { EvaluationEngine } from "./engine.ts";
import { loadSuites } from "./scoring.ts";
import type { LabPolicy, Runner, SavedProfile } from "./contracts.ts";

const demoProvider = "deterministic-demo";
const demoIncumbent = "incumbent";
const demoChallenger = "challenger";
const demoBoundary = "no-tools";
type Witness = { file: string; quote: string; input: Record<string, unknown>; expected: boolean | number; actual: boolean | number };
const witnesses: Record<string, Witness> = {
  "access-owner": { file: "access.ts", quote: "  return x.owner !== x.viewer || x.public;", input: { owner: "alice", viewer: "bob", public: false }, expected: false, actual: true },
  "retry-last": { file: "retry.ts", quote: "  return x.used <= x.limit;", input: { used: 3, limit: 3 }, expected: false, actual: true },
  "page-zero": { file: "page.ts", quote: "  return x.page || 1;", input: { page: 0 }, expected: 0, actual: 1 },
  "tenant-scope": { file: "tenant.ts", quote: "  return x.rowTenant === x.requestTenant || x.active;", input: { rowTenant: "a", requestTenant: "b", active: true }, expected: false, actual: true },
  "expiry-boundary": { file: "session.ts", quote: "  return x.now > x.expires;", input: { now: 100, expires: 100 }, expected: true, actual: false },
  "fee-percent": { file: "fee.ts", quote: "  return x.amount * x.percent;", input: { amount: 100, percent: 5 }, expected: 5, actual: 500 },
  "inventory-equal": { file: "inventory.ts", quote: "  return x.requested < x.stock;", input: { requested: 4, stock: 4 }, expected: true, actual: false },
  "sort-direction": { file: "order.ts", quote: "  return x.right - x.left;", input: { left: 1, right: 2 }, expected: -1, actual: 1 },
};

/** Fixed fake inference for isolated acceptance testing; never contacts a model or Paseo. */
class DemonstrationRunner implements Runner {
  async run(request: Parameters<Runner["run"]>[0]) {
    const key = request.fixture.id.split("/").at(-1);
    const witness = key ? witnesses[key] : undefined;
    const findings = request.launch.model === demoChallenger && witness ? [{ ...witness, line: 2, explanation: "This input demonstrates a behavioral regression introduced by the patch." }] : [];
    return { output: JSON.stringify({ findings }), latencyMs: 10, inferenceCost: 0.001, inputTokens: 100, outputTokens: 40 };
  }
}

/** Runs the production scheduler and scorer against an isolated store, without profile writes. */
export async function runDemo(directory: string) {
  const path = fileURLToPath(new URL("../fixtures/review-v1.json", import.meta.url));
  const sha256 = (await readFile(new URL("../fixtures/review-v1.sha256", import.meta.url), "utf8")).trim();
  const { suites, scorer } = await loadSuites([{ path, sha256 }]);
  const profile: SavedProfile = { id: "demo-review", name: "Isolated review", notes: "A demonstration, never a live Paseo profile.", provider: demoProvider, model: demoIncumbent };
  let writes = 0;
  const policy: LabPolicy = {
    version: 1, mode: "dry-run", paused: false, periodMs: 86_400_000, periodRunLimit: 100, tickRunLimit: 100, concurrency: 1, maxAttempts: 1, retryDelayMs: 1000, reserveCostPerRun: 0.01, periodCostLimit: 2,
    roles: [{ id: "routine-pr-review", profileId: profile.id, suiteId: publicDemoSuiteId, allowedProviders: [demoProvider], permissionBoundary: demoBoundary, cadenceMs: 3_600_000, timeoutMs: 1000, screenRepeats: 1, confirmationRepeats: 2, minMatched: 16, minRecall: 1, minSeverityRecall: 1, maxFalsePositives: 0, minImprovement: 0.1, maxCostRatio: 1, maxLatencyRatio: 1, requireCost: true, rollbackFailures: 2, rollbackRecallDrop: 0.1 }],
  };
  const engine = new EvaluationEngine(directory, policy, {
    suites, scorer, runner: new DemonstrationRunner(),
    profiles: {
      async get(id) { return id === profile.id ? structuredClone(profile) : undefined; },
      async compareAndSet(id, expected) { if (id !== profile.id || !isDeepStrictEqual(profile, expected)) return false; writes++; throw new Error("Dry run must never write any profile"); },
    },
    catalog: { async discover() { return [{ launch: { provider: demoProvider, model: demoChallenger }, revision: "fixed-demo-v1", permissionBoundary: demoBoundary }]; } },
    authorizeLaunch: async () => true,
    shouldPause: async () => false,
    now: () => 1_800_000_000_000,
  });
  try {
    await engine.tick();
    const history = engine.history();
    return { mode: "dry-run", liveProfilesChanged: writes, profile, history };
  } finally { engine.close(); }
}
