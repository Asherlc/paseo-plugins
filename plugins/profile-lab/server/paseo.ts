import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { PaseoApi, PaseoWorkspaceAgentCreateOptions, PaseoWorkspaceCreateOptions } from "@getpaseo/client";
import type { PluginServerContext, PluginLaunchWrap } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { Candidate, Catalog, Launch, ProfileStore, RolePolicy, RunRequest, RunResult, Runner, SavedProfile } from "./contracts.ts";

const profileSchema = z.looseObject({
  id: z.string().min(1), provider: z.string().min(1), model: z.string().min(1),
  name: z.string().optional(), notes: z.string().optional(), modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(), featureValues: z.record(z.string(), z.unknown()).optional(),
  options: z.record(z.string(), z.unknown()).optional(), systemPrompt: z.string().optional(),
});
const launchKeys = ["provider", "model", "modeId", "thinkingOptionId", "featureValues", "options", "systemPrompt"];
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const evaluationMarker = "profile-lab.evaluation";
const evaluationInputFilename = "REVIEW_INPUT.md";
const evaluationAgentId = (jobId: string, attempt: number) => {
  const identity = digest(`${jobId}:${attempt}`);
  return `${identity.slice(0, 8)}-${identity.slice(8, 12)}-8${identity.slice(13, 16)}-8${identity.slice(17, 20)}-${identity.slice(20, 32)}`;
};

/** Uses the supported administrative config API; never edits daemon files directly. */
export class PaseoToProfileStoreAdapter implements ProfileStore {
  #config: PaseoApi["config"];
  constructor(paseo: Pick<PaseoApi, "config">) { this.#config = paseo.config; }
  async get(id: string): Promise<SavedProfile | undefined> {
    const { config } = await this.#config.get();
    const profile = config.agentProfiles?.find(profile => profile.id === id);
    return profile ? profileSchema.parse(profile) : undefined;
  }
  async compareAndSet(id: string, expected: SavedProfile, launch: Launch): Promise<boolean> {
    // Check immediately before mutation, including notes and unknown human fields.
    const before = await this.get(id);
    if (!isDeepStrictEqual(before, expected)) return false;
    const { config } = await this.#config.get();
    const profiles = config.agentProfiles ?? [];
    const current = profiles.find(profile => profile.id === id);
    if (!isDeepStrictEqual(current, expected)) return false;
    const updated: Record<string, unknown> = { ...current };
    for (const key of launchKeys) delete updated[key];
    Object.assign(updated, launch);
    const parsed = profileSchema.parse(updated);
    if (!parsed.name) throw new Error("Managed profiles must have a name");
    const replacement = { ...parsed, name: parsed.name };
    const response = await this.#config.patch({ agentProfiles: profiles.map(profile => profile.id === id ? replacement : profile) });
    if (!isDeepStrictEqual(response.config.agentProfiles?.find(profile => profile.id === id), replacement)) {
      throw new Error("Profile update response disagrees with intended settings; retaining human state");
    }
    const observed = await this.get(id);
    if (!isDeepStrictEqual(observed, replacement)) throw new Error("Concurrent profile edit after update; retaining human state");
    return true;
  }
}

export type ChallengerTemplate = {
  provider: string;
  /** Omit to discover every selectable model from this approved provider. */
  model?: string;
  /** Optional literal model-ID prefix; never interpreted as code or a regular expression. */
  modelPrefix?: string;
  modeId: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  options?: Record<string, unknown>;
  permissionBoundary: string;
};
export type CatalogOptions = { challengers: Record<string, ChallengerTemplate[]>; cwd?: string };

/** Explicit provider/mode templates authorize a role; model versions are discovered automatically. */
export class PaseoToCatalogAdapter implements Catalog {
  #paseo: Pick<PaseoApi, "providers" | "config">;
  #options: CatalogOptions;
  constructor(paseo: Pick<PaseoApi, "providers" | "config">, options: CatalogOptions) {
    this.#paseo = paseo; this.#options = options;
  }
  async discover(role: RolePolicy, incumbent: SavedProfile): Promise<Candidate[]> {
    const templates = this.#options.challengers[role.id] ?? [];
    const approved = templates.filter(template => role.allowedProviders.includes(template.provider)
      && template.permissionBoundary === role.permissionBoundary);
    const providers = [...new Set(approved.map(template => template.provider))];
    if (!providers.length) return [];
    await this.#paseo.providers.refresh({ providers, cwd: this.#options.cwd });
    const [{ entries }, { config }] = await Promise.all([
      this.#paseo.providers.snapshot({ cwd: this.#options.cwd }), this.#paseo.config.get(),
    ]);
    const candidates: Candidate[] = [];
    for (const template of approved) {
      const provider = entries.find(entry => entry.provider === template.provider);
      if (!provider || provider.enabled === false) continue;
      const [catalog, modeCatalog] = await Promise.all([
        this.#paseo.providers.listModels(template.provider, { cwd: this.#options.cwd }),
        this.#paseo.providers.listModes(template.provider, { cwd: this.#options.cwd }),
      ]);
      if (catalog.error || modeCatalog.error) throw new Error(catalog.error || modeCatalog.error || "Catalog discovery failed");
      if (!modeCatalog.modes?.some(mode => mode.id === template.modeId)) continue;
      for (const model of catalog.models ?? []) {
        if (model.isSelectable === false || (template.model && template.model !== model.id)
          || (template.modelPrefix && !model.id.startsWith(template.modelPrefix))) continue;
        if (template.thinkingOptionId && !model.thinkingOptions?.some(option => option.id === template.thinkingOptionId)) continue;
        const launch: Launch = {
          provider: template.provider, model: model.id, modeId: template.modeId,
          ...(template.thinkingOptionId ? { thinkingOptionId: template.thinkingOptionId } : {}),
          ...(template.featureValues ? { featureValues: template.featureValues } : {}),
          ...(template.options ? { options: template.options } : {}),
          ...(incumbent.systemPrompt !== undefined ? { systemPrompt: incumbent.systemPrompt } : {}),
        };
        // Hash effective controls and installed provider config without storing credentials.
        const controls = await this.#paseo.providers.listControls({
          provider: `${launch.provider}/${launch.model}`, cwd: this.#options.cwd ?? process.cwd(),
          modeId: launch.modeId, thinkingOptionId: launch.thinkingOptionId,
        });
        if (controls.error) throw new Error(`Could not read controls for ${launch.provider}/${launch.model}: ${controls.error}`);
        candidates.push({ launch, permissionBoundary: template.permissionBoundary,
          revision: digest({ model, provider, controls: controls.controls, options: controls.options, providerConfig: config.providers?.[template.provider], launch }) });
      }
    }
    return candidates;
  }
}

export type RunnerOptions = { runRoot: string };
type EvaluationAgent = Pick<ReturnType<PaseoApi["agents"]["ref"]>, "id" | "workspaceId" | "lastUsage" | "run" | "archive"> & {
  refresh(): Promise<unknown>;
};
export interface EvaluationWorkspace {
  id: string;
  projectId: string | null;
  agents: { create(options: PaseoWorkspaceAgentCreateOptions): Promise<EvaluationAgent> };
}
export interface EvaluationRuntime {
  agents: {
    ref(id: string): EvaluationAgent;
  };
  workspaces: Pick<PaseoApi["workspaces"], "archive"> & {
    create(options: PaseoWorkspaceCreateOptions): Promise<EvaluationWorkspace>;
  };
}

function alreadyExists(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

async function canonicalRunRoot(root: string) {
  if (!(await lstat(root)).isDirectory()) throw new Error("Evaluation run root must be a real directory");
  return realpath(root);
}

async function pinEvaluationInput(root: string, agentId: string, input: string) {
  const runRoot = await canonicalRunRoot(root);
  const cwd = join(runRoot, agentId);
  try { await mkdir(cwd, { mode: 0o700 }); } catch (error) { if (!alreadyExists(error)) throw error; }
  if (!(await lstat(cwd)).isDirectory() || await realpath(cwd) !== cwd) {
    throw new Error("Evaluation directory must be a real child of the run root");
  }
  const inputPath = join(cwd, evaluationInputFilename);
  let inputFile;
  try {
    inputFile = await open(inputPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if (!alreadyExists(error)) throw error;
    // A repeated creation request must reuse its original directory and leave its input intact.
    const existing = await open(inputPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await existing.stat();
      if (!stats.isFile() || stats.nlink !== 1 || stats.size !== Buffer.byteLength(input) || await existing.readFile("utf8") !== input) {
        throw new Error("Existing evaluation input differs from the pinned fixture");
      }
    } finally { await existing.close(); }
    return;
  }
  try { await inputFile.writeFile(input); } finally { await inputFile.close(); }
}

/** Fresh daemon sessions, durable job identity, no scoring files copied into workspaces. */
export class PaseoToRunnerAdapter implements Runner {
  #paseo: EvaluationRuntime;
  #runRoot: string;
  #active = new Map<string, EvaluationAgent | undefined>();
  constructor(paseo: EvaluationRuntime, options: RunnerOptions) {
    this.#paseo = paseo; this.#runRoot = resolve(options.runRoot);
  }
  async run(request: RunRequest): Promise<RunResult> {
    const started = Date.now();
    const identity = digest(request.jobId);
    // Every attempt gets a deterministic ID before creation. An unknown create outcome is
    // recoverable without creating a second session; retries first archive previous attempts.
    for (let attempt = 1; attempt < request.attempt; attempt++) {
      const id = evaluationAgentId(request.jobId, attempt);
      const previous = this.#paseo.agents.ref(id);
      const observed = await previous.refresh();
      if (!observed) continue;
      await this.#archive(previous.workspaceId, previous);
    }
    const agentId = evaluationAgentId(request.jobId, request.attempt);
    // Keep the pinned input in plugin storage. The agent receives it in the prompt,
    // leaving the disposable workspace empty so normal archive needs no force.
    await pinEvaluationInput(this.#runRoot, agentId, request.fixture.input);
    // A bare cwd registers a permanent project, even for a background agent.
    const workspace = await this.#paseo.workspaces.create({
      source: { kind: "managed_directory" }, background: true,
    });
    if (workspace.projectId !== null) throw new Error("Evaluation requires a projectless workspace");
    this.#active.set(workspace.id, undefined);
    try {
      const agent = await workspace.agents.create({
        agentId, idempotencyKey: agentId, background: true,
        title: `Profile evaluation ${identity.slice(0, 8)}`,
        metadata: { [evaluationMarker]: true },
        config: {
          provider: `${request.launch.provider}/${request.launch.model}`,
          modeId: request.launch.modeId, thinkingOptionId: request.launch.thinkingOptionId,
          featureValues: request.launch.featureValues,
          options: request.launch.options, systemPrompt: request.launch.systemPrompt,
          toolPolicy: { preapproved: [] },
        },
      });
      this.#active.set(workspace.id, agent);
      const outcome = await agent.run(request.fixture.input, { timeoutMs: request.timeoutMs });
      if (outcome.status !== "idle" || outcome.error) throw new Error(`Evaluation ${outcome.status}: ${outcome.error ?? "provider did not complete"}`);
      if (!outcome.lastMessage) throw new Error("Evaluation completed without an assistant finding document");
      const usage = agent.lastUsage;
      return { output: outcome.lastMessage, latencyMs: Date.now() - started,
        ...(usage?.totalCostUsd !== undefined ? { inferenceCost: usage.totalCostUsd } : {}),
        ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      };
    } finally {
      // Archive closes the provider process, including timed-out turns. Never silently start
      // another attempt when cleanup failed: engine sees this attempt as failed.
      await this.#archive(workspace.id, this.#active.get(workspace.id));
    }
  }
  async #archive(workspaceId: string | null, agent?: EvaluationAgent) {
    try { await agent?.archive(); } finally {
      if (workspaceId) {
        const result = await this.#paseo.workspaces.archive(workspaceId);
        if (result.error || !result.archivedAt) throw new Error(`Could not archive evaluation workspace: ${result.error ?? "archive blocked"}`);
      }
    }
    if (workspaceId) this.#active.delete(workspaceId);
  }
  async close() {
    const outcomes = await Promise.allSettled([...this.#active].map(([id, agent]) => this.#archive(id, agent)));
    const failures = outcomes.flatMap(outcome => outcome.status === "rejected" ? [outcome.reason] : []);
    if (failures.length) throw new AggregateError(failures, "Could not close all evaluation sessions");
  }
}

/** OS isolation protects hidden truth even from native tools that never request permission. */
export function evaluationSandboxProfile(protectedPaths: string[], daemonPort = 6767, workspace?: { root: string; cwd: string }) {
  if (!Number.isInteger(daemonPort) || daemonPort < 1 || daemonPort > 65535) throw new Error("Invalid daemon port for isolation");
  return ["(version 1)", "(allow default)",
    ...protectedPaths.map(path => `(deny file-read* file-write* (subpath ${JSON.stringify(path)}))`),
    ...(workspace ? [`(deny file-read* file-write* (require-all (subpath ${JSON.stringify(workspace.root)}) (require-not (subpath ${JSON.stringify(workspace.cwd)}))))`] : []),
    // macOS resolves HTTPS provider names through this system-owned Unix socket.
    // Keep every other Unix endpoint (including the daemon API) inaccessible.
    '(deny network* (require-all (require-any (remote unix-socket) (local unix-socket)) (require-not (literal "/private/var/run/mDNSResponder"))))',
    '(deny network-outbound (remote ip "localhost:*"))',
    `(deny network-outbound (remote tcp "*:${daemonPort}"))`,
    '(deny appleevent-send)',
  ].join("\n");
}

export function registerEvaluationIsolation(server: PluginServerContext, options: { protectedPaths: string[]; managedRoot: string; daemonPort?: number }) {
  const unhookPermission = server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    if (agent.metadata[evaluationMarker] !== true) return;
    await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: "deny", message: "Unattended evaluation refuses permission requests." } });
  });
  const unhookOpen = server.addHook("agent.open.before", async ({ request }) => {
    if (request.metadata[evaluationMarker] !== true) return;
    if (process.platform !== "darwin") throw new Error("Profile evaluation requires macOS sandbox-exec isolation on this host");
    const cwd = await realpath(request.cwd);
    const managedRoot = await canonicalRunRoot(options.managedRoot);
    if (!cwd.startsWith(managedRoot + sep)) throw new Error("Evaluation directory is outside the managed workspace root");
    const paths = await Promise.all(options.protectedPaths.map(path => realpath(path)));
    if (paths.some(path => cwd === path || cwd.startsWith(path + sep))) throw new Error("Evaluation workspace overlaps hidden scoring truth");
    const profile = evaluationSandboxProfile(paths, options.daemonPort, { root: managedRoot, cwd });
    const wrap: PluginLaunchWrap = ["/usr/bin/sandbox-exec", "-p", profile];
    return { ...request, tools: [], mcpServers: {}, wrap };
  });
  return () => { unhookOpen(); unhookPermission(); };
}
