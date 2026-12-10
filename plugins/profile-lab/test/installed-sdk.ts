/** Opt-in smoke test. The isolated daemon must be seeded with exactly these test IDs. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaseoClient } from "@getpaseo/client";
import { PaseoToProfileStoreAdapter } from "../server/paseo.ts";
import { EvaluationEngine } from "../server/engine.ts";
import type { LabPolicy } from "../server/contracts.ts";

if (process.env.PROFILE_LAB_ISOLATED_SDK_TEST !== "1") throw new Error("Explicit isolated-test opt-in required");
const endpoint = process.env.PROFILE_LAB_TEST_ENDPOINT;
if (!endpoint) throw new Error("Set PROFILE_LAB_TEST_ENDPOINT to the isolated daemon WebSocket URL");
const client = createPaseoClient({ url: endpoint, connectTimeoutMs: 5000 });
await client.connect();
try {
  const { config } = await client.config.get();
  const profiles = config.agentProfiles;
  assert.equal(profiles?.length, 2, "Refusing to mutate a daemon without the exact isolated test profiles");
  assert.ok(profiles?.every(profile => profile.id.startsWith("profile-lab-isolated-")));
  const store = new PaseoToProfileStoreAdapter(client);
  const before = await store.get("profile-lab-isolated-integration");
  assert.ok(before);
  const other = await store.get("profile-lab-isolated-other");
  assert.ok(other);
  let clock = Date.now();
  let degraded = false;
  const policy: LabPolicy = {
    version: 1, mode: "automatic", paused: false, periodMs: 86400000, periodRunLimit: 200,
    tickRunLimit: 100, concurrency: 1, maxAttempts: 1, retryDelayMs: 1, reserveCostPerRun: 0.01, periodCostLimit: 10,
    roles: [{ id: "sdk-smoke", profileId: before.id, suiteId: "sdk-fixtures", allowedProviders: ["codex"],
      permissionBoundary: "isolated", cadenceMs: 1000, timeoutMs: 1000, screenRepeats: 1, confirmationRepeats: 2,
      minMatched: 4, minRecall: 0.9, minSeverityRecall: 0.9, maxFalsePositives: 0, minImprovement: 0.1,
      maxCostRatio: 2, maxLatencyRatio: 2, requireCost: true, rollbackFailures: 2, rollbackRecallDrop: 0.1 }],
  };
  const state = await mkdtemp(join(tmpdir(), "profile-lab-sdk-state-"));
  const engine = new EvaluationEngine(state, policy, {
    profiles: store, now: () => clock,
    authorizeLaunch: async (source, destination) => source.provider === destination.provider,
    shouldPause: async () => false,
    catalog: { async discover() { return [{ launch: { provider: "codex", model: "isolated-challenger", modeId: "auto" }, revision: "test-v1", permissionBoundary: "isolated" }]; } },
    suites: [{ id: "sdk-fixtures", version: "1", cases: [{ id: "s", input: "s", partition: "screen" }, { id: "c1", input: "c1", partition: "confirm" }, { id: "c2", input: "c2", partition: "confirm" }] }],
    runner: { async run(request) { return { output: request.launch.model === "isolated-challenger" ? degraded ? "0" : "1" : "0.5", latencyMs: 1, inferenceCost: 0.001 }; } },
    scorer: { async score(_fixture, output) { return { materialRecall: Number(output), severityRecall: Number(output), falsePositives: 0, uncertain: false }; } },
  });
  try {
    await engine.tick();
    assert.equal((await store.get(before.id))?.model, "isolated-challenger");
    assert.equal((await store.get(before.id))?.notes, before.notes);
    assert.deepEqual(await store.get("profile-lab-isolated-other"), other);
    degraded = true;
    for (let batch = 0; batch < 2; batch++) { clock += 1001; await engine.tick(); }
    assert.deepEqual(await store.get(before.id), before);
    const history = engine.history();
    assert.ok(history.audit.some(entry => entry.action === "promoted"));
    assert.ok(history.audit.some(entry => entry.action === "rolled-back"));
    const report = { endpoint, promoted: true, rolledBack: true, notesPreserved: true, unrelatedProfilePreserved: true, stateDirectory: state, audit: history.audit };
    console.log(JSON.stringify(report));
  } finally { engine.close(); await rm(state, { recursive: true, force: true }); }
} finally { await client.close(); }
