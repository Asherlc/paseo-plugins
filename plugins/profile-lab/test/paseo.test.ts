import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { PaseoApi } from "@getpaseo/client";
import { PaseoToProfileStoreAdapter, PaseoToCatalogAdapter } from "../server/paseo.ts";
import type { SavedProfile, RolePolicy } from "../server/contracts.ts";

function configHost(profiles: SavedProfile[]) {
  let config: Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"] = { mcp: { injectIntoAgents: false }, browserTools: { enabled: false }, providers: {}, metadataGeneration: { providers: [] }, autoArchiveAfterMerge: false, enableTerminalAgentHooks: false, appendSystemPrompt: "Configured host prompt", agentProfiles: profiles.map(profile => ({ ...profile, name: profile.name ?? profile.id })) };
  let reads = 0;
  let patches = 0;
  let onRead: ((read: number) => void) | undefined;
  const host = {
    config: {
      async get() { reads++; onRead?.(reads); return { requestId: "config", config: structuredClone(config) }; },
      async patch(patch: Parameters<PaseoApi["config"]["patch"]>[0]) {
        patches++; config = { ...config, ...(patch.agentProfiles ? { agentProfiles: patch.agentProfiles } : {}) }; return { requestId: "patch", config: structuredClone(config) };
      },
    },
  };
  return { host, config: () => config, patches: () => patches,
    change(profile: SavedProfile) { config.agentProfiles = config.agentProfiles?.map(current => current.id === profile.id ? { ...profile, name: profile.name ?? profile.id } : current); },
    onRead(callback: (read: number) => void) { onRead = callback; },
  };
}
const incumbent: SavedProfile = { id: "review", name: "Review", notes: "Human notes", icon: "eye", provider: "claude", model: "sonnet", modeId: "plan", thinkingOptionId: "high", options: { speed: "standard" }, systemPrompt: "Review carefully" };

test("supported config patch changes launch only and clears omitted launch settings", async () => {
  const unrelated = { ...incumbent, id: "other", notes: "Private unrelated" };
  const fake = configHost([incumbent, unrelated]);
  const store = new PaseoToProfileStoreAdapter(fake.host);
  assert.equal(await store.compareAndSet(incumbent.id, incumbent, { provider: "codex", model: "sol", modeId: "auto", systemPrompt: incumbent.systemPrompt }), true);
  const changed = await store.get(incumbent.id);
  assert.equal(changed?.id, incumbent.id);
  assert.equal(changed?.notes, incumbent.notes);
  assert.equal(changed?.icon, incumbent.icon);
  assert.equal(changed?.thinkingOptionId, undefined);
  assert.equal(changed?.options, undefined);
  assert.equal(changed?.systemPrompt, incumbent.systemPrompt);
  assert.deepEqual(await store.get("other"), unrelated);
  assert.equal(fake.patches(), 1);
});

test("a concurrent edit to managed notes aborts promotion", async () => {
  const fake = configHost([incumbent]);
  fake.onRead(read => { if (read === 2) fake.change({ ...incumbent, notes: "Human changed this" }); });
  const store = new PaseoToProfileStoreAdapter(fake.host);
  assert.equal(await store.compareAndSet(incumbent.id, incumbent, { provider: "claude", model: "opus" }), false);
  assert.equal(fake.patches(), 0);
  assert.equal((await store.get("review"))?.notes, "Human changed this");
});

test("latest unrelated edits are preserved in profile array replacement", async () => {
  const other = { ...incumbent, id: "other" };
  const fake = configHost([incumbent, other]);
  fake.onRead(read => { if (read === 2) fake.change({ ...other, notes: "New unrelated notes" }); });
  const store = new PaseoToProfileStoreAdapter(fake.host);
  assert.equal(await store.compareAndSet(incumbent.id, incumbent, { provider: "claude", model: "opus" }), true);
  assert.equal((await store.get("other"))?.notes, "New unrelated notes");
});

function catalogHost() {
  const fake = configHost([incumbent]);
  let refreshed = 0;
  let revision = "first";
  const unsupported = async () => { throw new Error("unused"); };
  const providers: PaseoApi["providers"] = {
    async refresh() { refreshed++; return { requestId: "refresh", acknowledged: true }; },
    async snapshot() { return { requestId: "snapshot", entries: [{ provider: "claude", label: "Claude", enabled: true, status: "ready" }], generatedAt: "2026-12-10" }; },
    async listModels() { return { fetchedAt: "2026-12-10", requestId: "models", provider: "claude", models: [{ provider: "claude", id: "sonnet-v1", label: revision, isSelectable: true }, { provider: "claude", id: "sonnet-v2", label: "Next", isSelectable: true }, { provider: "claude", id: "unapproved", label: "Different", isSelectable: true }] }; },
    async listModes() { return { fetchedAt: "2026-12-10", requestId: "modes", provider: "claude", modes: [{ id: "plan", label: "Plan" }] }; },
    async listControls() { return { fetchedAt: "2026-12-10", requestId: "controls", provider: "claude", controls: [], options: {} }; },
    listFeatures: unsupported, listAvailable: unsupported, waitForReady: unsupported,
    diagnostic: unsupported, listUsage: unsupported, subscribe: () => () => {},
  };
  return { host: { ...fake.host, providers }, refreshed: () => refreshed, revise: () => { revision = "changed"; } };
}
const role: RolePolicy = { id: "routine-review", profileId: "review", suiteId: "reviews", allowedProviders: ["claude"], permissionBoundary: "read-only", cadenceMs: 1000, timeoutMs: 1000, screenRepeats: 1, confirmationRepeats: 2, minMatched: 2, minRecall: 1, minSeverityRecall: 1, maxFalsePositives: 0, minImprovement: 0.1, maxCostRatio: 2, maxLatencyRatio: 2, requireCost: false, rollbackFailures: 3, rollbackRecallDrop: 0.1 };

test("catalog discovers new selectable versions within explicit provider/mode scope", async () => {
  const fake = catalogHost();
  const catalog = new PaseoToCatalogAdapter(fake.host, { challengers: { [role.id]: [{ provider: "claude", modelPrefix: "sonnet-", modeId: "plan", permissionBoundary: "read-only" }] } });
  const before = await catalog.discover(role, incumbent);
  assert.deepEqual(before.map(candidate => candidate.launch.model), ["sonnet-v1", "sonnet-v2"]);
  assert.equal(before[0].launch.systemPrompt, incumbent.systemPrompt);
  assert.equal((await catalog.discover(role, incumbent))[0].revision, before[0].revision);
  fake.revise();
  const after = await catalog.discover(role, incumbent);
  assert.notEqual(before[0].revision, after[0].revision);
  assert.equal(fake.refreshed(), 3);
});

test("catalog refuses unapproved providers or permission mappings", async () => {
  const fake = catalogHost();
  const catalog = new PaseoToCatalogAdapter(fake.host, { challengers: { [role.id]: [{ provider: "claude", modeId: "plan", permissionBoundary: "full-access" }, { provider: "unapproved-provider", modeId: "plan", permissionBoundary: "read-only" }] } });
  assert.deepEqual(await catalog.discover(role, incumbent), []);
  assert.equal(fake.refreshed(), 0);
});

// These tests execute the production launch adapter, including its SDK wire identity,
// rather than substituting an engine-level deterministic runner.
import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { PaseoToRunnerAdapter, type EvaluationRuntime, type EvaluationWorkspace } from "../server/paseo.ts";
import type { RunRequest } from "../server/contracts.ts";

async function runnerFixture(context: TestContext, status: "idle" | "timeout" | "error" = "idle", refreshError = false) {
  const root = await mkdtemp(join(tmpdir(), "profile-lab-adapter-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const workspaceId = "wks_test";
  let created: Parameters<EvaluationWorkspace["agents"]["create"]>[0] | undefined;
  let archived = 0;
  let workspaceArchived = 0;
  const agent = {
    id: "8ae620fb-004b-89c1-8d05-e5f7db30d231", workspaceId,
    lastUsage: { totalCostUsd: 0.04, inputTokens: 100, outputTokens: 20 },
    async refresh() { if (refreshError) throw new Error("Connection outcome unknown"); return true; },
    async archive() { archived++; return { archivedAt: "2026-12-10" }; },
    async run(input: string) { assert.equal(input, runRequest.fixture.input); return { status, final: null, error: status === "error" ? "Quota exhausted" : null, lastMessage: "{\"findings\":[]}" }; },
  };
  const workspace: EvaluationWorkspace = {
    id: workspaceId, projectId: null,
    agents: { async create(options) {
      z.uuid().parse(options.agentId);
      assert.ok(!("cwd" in options));
      created = options;
      return agent;
    } },
  };
  const runtime: EvaluationRuntime = {
    agents: { ref: () => agent },
    workspaces: {
      async create(options) {
        assert.deepEqual(options.source, { kind: "managed_directory" });
        assert.equal(options.background, true);
        return workspace;
      },
      async archive(id) {
        assert.equal(id, workspaceId);
        workspaceArchived++;
        return { requestId: "archive", workspaceId, archivedAt: "2026-12-10", error: null };
      },
    },
  };
  return { root, runtime, workspace, runner: new PaseoToRunnerAdapter(runtime, { runRoot: root }), created: () => created, archived: () => archived, workspaceArchived: () => workspaceArchived };
}
const runRequest: RunRequest = { jobId: "fixture-matched-run", attempt: 1,
  launch: { provider: "claude", model: "sonnet", modeId: "plan", thinkingOptionId: "high", systemPrompt: "Review carefully", options: { fast_mode: false } },
  fixture: { id: "clean", input: "Pinned diff and original brief", partition: "screen" }, timeoutMs: 1000 };

test("production runner uses SDK-valid stable UUIDs and full launch, records usage, archives session", async context => {
  const fixture = await runnerFixture(context);
  const result = await fixture.runner.run(runRequest);
  const created = fixture.created();
  assert.ok(created?.agentId);
  assert.equal(created.idempotencyKey, created.agentId);
  assert.equal(created.config.provider, "claude/sonnet");
  assert.equal(created.config.systemPrompt, runRequest.launch.systemPrompt);
  assert.deepEqual(created.config.options, runRequest.launch.options);
  assert.equal(created.background, true);
  assert.equal(await readFile(join(fixture.root, created.agentId, "REVIEW_INPUT.md"), "utf8"), runRequest.fixture.input);
  assert.equal(result.inferenceCost, 0.04);
  assert.equal(result.inputTokens, 100);
  assert.equal(result.outputTokens, 20);
  assert.equal(fixture.archived(), 1);
  assert.equal(fixture.workspaceArchived(), 1);
  await fixture.runner.run(runRequest);
  assert.equal(fixture.created()?.agentId, created.agentId);
  assert.equal(fixture.workspaceArchived(), 2);
});

test("runner archives the managed workspace when agent creation fails", async context => {
  const fixture = await runnerFixture(context);
  fixture.workspace.agents.create = async () => { throw new Error("Provider unavailable"); };
  await assert.rejects(fixture.runner.run(runRequest), /Provider unavailable/);
  assert.equal(fixture.workspaceArchived(), 1);
  await fixture.runner.close();
  assert.equal(fixture.workspaceArchived(), 1);
});

test("runner reports blocked cleanup and retries without force on close", async context => {
  const fixture = await runnerFixture(context);
  const archive = fixture.runtime.workspaces.archive;
  fixture.runtime.workspaces.archive = async (id, options) => {
    assert.equal(id, fixture.workspace.id);
    assert.equal(options, undefined);
    return { requestId: "blocked", workspaceId: fixture.workspace.id, archivedAt: null, error: null };
  };
  await assert.rejects(fixture.runner.run(runRequest), /archive blocked/);
  fixture.runtime.workspaces.archive = archive;
  await fixture.runner.close();
  assert.equal(fixture.workspaceArchived(), 1);
});

test("runner refuses to use or archive a project-owned workspace", async context => {
  const fixture = await runnerFixture(context);
  fixture.workspace.projectId = "prj_unrelated";
  await assert.rejects(fixture.runner.run(runRequest), /projectless/);
  assert.equal(fixture.created(), undefined);
  assert.equal(fixture.workspaceArchived(), 0);
});

test("runner rejects symlink input and preserves the linked file", async context => {
  const fixture = await runnerFixture(context);
  await fixture.runner.run(runRequest);
  const created = fixture.created();
  assert.ok(created?.agentId);
  const input = join(fixture.root, created.agentId, "REVIEW_INPUT.md");
  const unrelated = join(fixture.root, "test-fixture.txt");
  await writeFile(unrelated, "Unrelated fixture");
  await unlink(input);
  await symlink(unrelated, input);
  await assert.rejects(fixture.runner.run(runRequest), { code: "ELOOP" });
  assert.equal(await readFile(unrelated, "utf8"), "Unrelated fixture");
  assert.equal(fixture.archived(), 1);
  assert.equal(fixture.workspaceArchived(), 1);
});

for (const status of ["timeout", "error"] satisfies ("timeout" | "error")[]) {
  test(`production runner closes ${status} provider session without waiting for a person`, async context => {
    const fixture = await runnerFixture(context, status);
    await assert.rejects(fixture.runner.run(runRequest), new RegExp(status));
    assert.equal(fixture.archived(), 1);
    assert.equal(fixture.workspaceArchived(), 1);
  });
}

test("unknown prior-attempt state prevents another inference launch", async context => {
  const fixture = await runnerFixture(context, "idle", true);
  await assert.rejects(fixture.runner.run({ ...runRequest, attempt: 2 }), /Connection outcome unknown/);
  assert.equal(fixture.created(), undefined);
});
