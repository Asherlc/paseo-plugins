import { createPaseoClient } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { mkdir, realpath, readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readConfiguration } from "./config.ts";
import { preservesAuthorization } from "./permissions.ts";
import { EvaluationEngine } from "./engine.ts";
import { loadSuites } from "./scoring.ts";
import { PaseoToCatalogAdapter, PaseoToProfileStoreAdapter, PaseoToRunnerAdapter, registerEvaluationIsolation } from "./paseo.ts";

/** A timer owns no host UI and starts without waiting for a human agent turn. */
export class EvaluationService {
  #server: PluginServerContext;
  #root: string;
  #timer?: ReturnType<typeof setInterval>;
  #active?: Promise<void>;
  #stopped = false;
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
    if (configuration.policy.paused) return;
    const stateRoot = join(this.#root, "state");
    const runRoot = join(this.#root, "runs");
    await mkdir(stateRoot, { recursive: true, mode: 0o700 });
    await mkdir(runRoot, { recursive: true, mode: 0o700 });
    const sources = configuration.suites.map(source => ({ ...source, path: resolve(this.#root, source.path) }));
    const loaded = await loadSuites(sources);
    const daemonHome = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
    const protectedPaths = [stateRoot, configurationPath, join(daemonHome, "config.json"), join(daemonHome, "daemon-keypair.json"), join(daemonHome, "runtime"), ...configuration.protectedPaths.map(path => resolve(this.#root, path)), ...await Promise.all(sources.map(async source => dirname(await realpath(source.path))))];
    const removeIsolation = registerEvaluationIsolation(this.#server, { protectedPaths, runRoot, daemonPort: Number(new URL(configuration.endpoint).port || 80) });
    const password = configuration.passwordEnv ? process.env[configuration.passwordEnv] : undefined;
    if (configuration.passwordEnv && !password) { removeIsolation(); throw new Error("Configured daemon password environment variable is missing"); }
    const client = createPaseoClient({ url: configuration.endpoint, password, connectTimeoutMs: 10_000 });
    const runner = new PaseoToRunnerAdapter(client, { runRoot });
    let engine: EvaluationEngine | undefined;
    try {
      await client.connect();
      const expectedHost = (await readFile(join(daemonHome, "server-id"), "utf8")).trim();
      const directory = await client.hosts.list();
      if (!expectedHost || directory.self.serverId !== expectedHost) throw new Error("Evaluation endpoint must be the daemon hosting this plugin and its isolation hooks");
      engine = new EvaluationEngine(stateRoot, configuration.policy, {
        profiles: new PaseoToProfileStoreAdapter(client), catalog: new PaseoToCatalogAdapter(client, { challengers: configuration.challengers, cwd: runRoot }),
        runner, ...loaded,
        authorizeLaunch: async (source, destination) => {
          const { config } = await client.config.get();
          const family = (provider: string) => { const extended = config.providers?.[provider]?.extends; return typeof extended === "string" ? extended : provider; };
          return preservesAuthorization(source, destination, family(source.provider), family(destination.provider));
        },
        shouldPause: async () => this.#stopped || !isDeepStrictEqual(configuration, await readConfiguration(configurationPath)),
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
