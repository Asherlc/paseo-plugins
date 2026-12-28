import { createPaseoClient } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { mkdir, realpath, readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isOperatorPaused, readConfiguration } from "./config.ts";
import { preservesAuthorization } from "./permissions.ts";
import { EvaluationEngine } from "./engine.ts";
import { loadSuites } from "./scoring.ts";
import { loadReviewBench } from "./reviewbench.ts";
import { loadPublishedReviewEvidence } from "./published.ts";
import { PaseoToCatalogAdapter, PaseoToProfileStoreAdapter, PaseoToRunnerAdapter, registerEvaluationIsolation } from "./paseo.ts";

/** A timer owns no host UI and starts without waiting for a human agent turn. */
export class EvaluationService {
  #server: PluginServerContext;
  #root: string;
  #timer?: ReturnType<typeof setInterval>;
  #active?: Promise<void>;
  #stopped = false;
  #publishedDiagnostics = new Set<string>();
  constructor(server: PluginServerContext, root: string) { this.#server = server; this.#root = resolve(root); }
  start() {
    if (this.#timer) return;
    const poll = () => {
      if (this.#active || this.#stopped) return;
      this.#active = this.#tick().catch(error => console.error("Profile Lab tick failed:", error instanceof Error ? error.message : String(error)))
        .finally(() => { this.#active = undefined; });
    };
    this.#timer = setInterval(poll, 30_000);
    poll();
  }
  async stop() { this.#stopped = true; clearInterval(this.#timer); await this.#active; }
  async #tick() {
    const configurationPath = join(this.#root, "config.json");
    // Read policy on every tick, including pause and provider approvals. Invalid input stops work.
    const configuration = await readConfiguration(configurationPath);
    if (configuration.policy.paused || await isOperatorPaused(this.#root)) return;
    const stateRoot = join(this.#root, "state");
    const runRoot = join(this.#root, "runs");
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    await mkdir(runRoot, { recursive: true, mode: 0o700 });
    const sources = configuration.suites.map(source => ({ ...source, path: resolve(this.#root, source.path) }));
    const [local, benchmarks, published] = await Promise.all([
      loadSuites(sources),
      Promise.all(configuration.reviewBench.map(benchmark => loadReviewBench({
        ...benchmark, directory: resolve(this.#root, benchmark.directory),
        judge: { ...benchmark.judge, apiKeyFile: resolve(this.#root, benchmark.judge.apiKeyFile) },
      }, join(stateRoot, "reviewbench", benchmark.id)))),
      loadPublishedReviewEvidence(configuration.publishedScores, {
        cacheDirectory: join(stateRoot, "published"), baseDirectory: this.#root,
      }),
    ]);
    for (const diagnostic of published.diagnostics) {
      if (!this.#publishedDiagnostics.has(diagnostic)) console.warn("Profile Lab published evidence:", diagnostic);
    }
    this.#publishedDiagnostics = new Set(published.diagnostics);
    const suites = [...local.suites, ...benchmarks.flatMap(benchmark => benchmark.suites)];
    if (new Set(suites.map(suite => suite.id)).size !== suites.length) throw new Error("Confirmation suite IDs must be unique");
    for (const role of configuration.policy.roles) {
      if (!suites.some(suite => suite.id === role.suiteId)) throw new Error(`Missing confirmation suite ${role.suiteId} for ${role.id}`);
    }
    const caseScorers = new Map([...benchmarks, local].flatMap(benchmark =>
      benchmark.suites.flatMap(suite => suite.cases.map(fixture => [fixture.id, benchmark.scorer] satisfies [string, typeof benchmark.scorer]))));
    const daemonHome = process.env.PASEO_HOME || join(homedir(), ".paseo");
    const managedRoot = join(daemonHome, "workspaces");
    const protectedPaths = [runRoot, stateRoot, configurationPath, join(daemonHome, "config.json"), join(daemonHome, "daemon-keypair.json"), join(daemonHome, "runtime"), ...configuration.protectedPaths.map(path => resolve(this.#root, path)), ...await Promise.all(sources.map(async source => dirname(await realpath(source.path)))), ...benchmarks.flatMap(benchmark => benchmark.protectedPaths)];
    const removeIsolation = registerEvaluationIsolation(this.#server, { protectedPaths, managedRoot, daemonPort: Number(new URL(configuration.endpoint).port || 80) });
    const password = configuration.passwordEnv ? process.env[configuration.passwordEnv] : undefined;
    if (configuration.passwordEnv && !password) { removeIsolation(); throw new Error("Configured daemon password environment variable is missing"); }
    const client = createPaseoClient({ url: configuration.endpoint, password, capabilities: { projectless_workspaces: true }, connectTimeoutMs: 10_000 });
    const runner = new PaseoToRunnerAdapter(client, { runRoot });
    let engine: EvaluationEngine | undefined;
    try {
      await client.connect();
      const expectedHost = (await readFile(join(daemonHome, "server-id"), "utf8")).trim();
      const directory = await client.hosts.list();
      if (!expectedHost || directory.self.serverId !== expectedHost) throw new Error("Evaluation endpoint must be the daemon hosting this plugin and its isolation hooks");
      engine = new EvaluationEngine(stateRoot, configuration.policy, {
        profiles: new PaseoToProfileStoreAdapter(client), catalog: new PaseoToCatalogAdapter(client, { challengers: configuration.challengers, cwd: runRoot }),
        runner, suites,
        publishedEvidence: {
          compare: (incumbent, challenger) => published.compare(incumbent, challenger),
          canReplaceScreening: published.diagnostics.length === 0,
        },
        scorer: {
          async score(fixture, output) {
            const scorer = caseScorers.get(fixture.id);
            if (!scorer) throw new Error("No scorer for the pinned fixture");
            return scorer.score(fixture, output);
          },
        },
        authorizeLaunch: async (source, destination) => {
          const { config } = await client.config.get();
          const family = (provider: string) => { const extended = config.providers?.[provider]?.extends; return typeof extended === "string" ? extended : provider; };
          return preservesAuthorization(source, destination, family(source.provider), family(destination.provider));
        },
        shouldPause: async () => this.#stopped || await isOperatorPaused(this.#root) || !isDeepStrictEqual(configuration, await readConfiguration(configurationPath)),
      });
      await engine.tick();
    } finally {
      try {
        engine?.close();
      } finally {
        try { await runner.close(); } finally {
          try { await client.close(); } finally { removeIsolation(); }
        }
      }
    }
  }
}
