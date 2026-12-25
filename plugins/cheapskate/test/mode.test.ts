import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PROVIDER_PROTOCOL_VERSION, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { PaseoApi } from "../server/backend.ts";
import { createProvider, ownerEnvKey } from "../server/provider.ts";
import { chainSettings } from "../shared/settings.ts";

test("a live mode change keeps the turn running and carries the new mode into fallback", { timeout: 5000 }, (t) =>
  assertModeChanges(t, false));

test("a rejected OpenCode mode change keeps the Cursor options for the next fallback", { timeout: 5000 }, (t) =>
  assertModeChanges(t, true));

async function assertModeChanges(t: TestContext, startsOnCursor: boolean) {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-live-mode-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const ownerId = "owner-live-mode";
  const owner = {
    agent: { workspaceId: "workspace", metadata: {} },
    refresh: async () => owner,
    setMetadata: async () => {},
    timeline: { append: async () => {} },
  };
  type BackendEvent = { event:
    | { type: "turn_started" | "turn_completed"; turnId: string }
    | { type: "turn_failed"; turnId: string; error: string; code: string } };
  const launches: { id: string; provider: string; mode?: string }[] = [];
  const messages: string[] = [];
  let workerId: string;
  let nativeMode = "build";
  let nativeOptions: Record<string, unknown> = {};
  let failOptionChange = !startsOnCursor;
  let failModeChange = true;
  let archives = 0;
  let holdModeChange: PromiseWithResolvers<void> | undefined;
  const modeChangeStarted = Promise.withResolvers<void>();
  let turnStarted = Promise.withResolvers<(fail?: boolean) => void>();
  const backend = {
    get runtimeInfo() { return { modeId: nativeMode }; },
    get options() { return nativeOptions; },
    refresh: async () => ({}),
    archive: async () => { archives++; },
    async setOptions(patch: Record<string, unknown>) {
      if (failOptionChange) throw new Error("Backend refused option change.");
      nativeOptions = { ...nativeOptions, ...patch };
    },
    timeline: {
      subscribe(callback: (event: BackendEvent) => void) {
        listener = callback;
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    },
    async send(text: string) {
      messages.push(text);
      const turnId = String(messages.length);
      listener({ event: { type: "turn_started", turnId } });
      const provider = launches.at(-1)?.provider;
      if (provider === "cursor/default") {
        listener({ event: { type: "turn_failed", turnId, error: "Rate limited", code: "429" } });
      } else if (provider === "opencode/backup") {
        listener({ event: { type: "turn_completed", turnId } });
      } else {
        turnStarted.resolve((fail) => listener({ event: fail
          ? { type: "turn_failed", turnId, error: "Rate limited", code: "429" }
          : { type: "turn_completed", turnId } }));
      }
    },
  };
  let listener: (event: BackendEvent) => void;
  const paseo = {
    agents: { ref: (id: string) => id === ownerId ? owner : backend },
    config: { get: async () => ({ config: {} }) },
    providers: {
      listModels: async () => ({ models: [
        { id: "local", label: "Local" }, { id: "backup", label: "Backup" }, { id: "default", label: "Auto" },
      ] }),
      listModes: async (provider: string) => ({
        modes: provider === "cursor" ? [{ id: "agent", label: "Agent" }]
          : [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }],
      }),
      listControls: async () => ({
        options: {}, controls: [{ type: "toggle", key: "auto_accept", label: "Auto-accept", defaultValue: false }],
      }),
      snapshot: async () => ({ entries: [] }),
    },
    workspaces: { ref: () => ({ agents: {
      async create({ agentId, config }: { agentId: string; config: {
        provider: string; modeId?: string; options: Record<string, unknown>;
      } }) {
        launches.push({ id: agentId, provider: config.provider, mode: config.modeId });
        workerId = agentId;
        nativeMode = config.modeId ?? "build";
        nativeOptions = config.options;
        return Object.assign(backend, { id: agentId });
      },
    } }) },
  } as unknown as PaseoApi;
  const dependencies = {
    getPaseo: () => paseo,
    getPresets: async () => [{
      id: "cheapskate", name: "Cheapskate", ...chainSettings.parse({
        chain: startsOnCursor ? "cursor/default\nopencode/local\nopencode/backup" : "opencode/local\nopencode/backup",
        mappings: startsOnCursor ? ["opencode/local", "opencode/backup"].map((destination) => ({
          source: "cursor/default", sourceMode: "agent", destination, destinationMode: "build",
        })) : [],
      }),
    }],
    async setBackendMode(id: string, mode: string) {
      assert.equal(id, workerId);
      if (mode === "plan") assert.equal(nativeOptions.auto_accept, false);
      if (failModeChange) throw new Error("Backend refused mode change.");
      if (holdModeChange) {
        modeChangeStarted.resolve();
        await holdModeChange.promise;
      }
      nativeMode = mode;
    },
  };
  const connection = await createProvider(dependencies)
    .connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
  const events: ProviderEvent[] = [];
  let finished = Promise.withResolvers<string>();
  connection.onEvent((event) => {
    events.push(event);
    if (event.type === "session.turn" && event.state !== "started") finished.resolve(event.state);
  });
  const configure = (requestId: string, mode = "plan") => connection.send({
    type: "session.configure", sessionId: "session", requestId, changes: { mode },
  });
  const prompt = (id: string) => connection.send({
    type: "session.prompt", sessionId: "session",
    prompt: { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text: id }] } },
  });
  try {
    await connection.send({
      type: "session.open", requestId: "open", sessionId: "session", history: "skip",
      config: { cwd: home, env: { [ownerEnvKey]: ownerId }, mcpServers: {}, model: "cheapskate",
        mode: startsOnCursor ? "agent" : "build", persist: true, settings: {}, providerOptions: { auto_accept: true } },
    });
    await prompt("first");
    const complete = await turnStarted.promise;
    assert.equal(nativeOptions.auto_accept, true);
    if (startsOnCursor) {
      await configure("refused");
      assert.deepEqual(events.find((event) => event.type === "request.failed" && event.requestId === "refused"),
        { type: "request.failed", requestId: "refused", error: { message: "Backend refused mode change." } });
      assert.equal(nativeOptions.auto_accept, false);
      complete(true);
      assert.equal(await finished.promise, "completed");
      assert.deepEqual(launches.map(({ provider, mode }) => ({ provider, mode })), [
        { provider: "cursor/default", mode: "agent" },
        { provider: "opencode/local", mode: "build" },
        { provider: "opencode/backup", mode: "build" },
      ]);
      assert.equal(nativeOptions.auto_accept, true);
      return;
    }
    await configure("option-refused");
    assert.deepEqual(events.find((event) => event.type === "request.failed" && event.requestId === "option-refused"),
      { type: "request.failed", requestId: "option-refused", error: { message: "Backend refused option change." } });
    assert.equal(nativeMode, "build");
    assert.equal(nativeOptions.auto_accept, true);

    failOptionChange = false;
    await configure("refused");
    assert.deepEqual(events.find((event) => event.type === "request.failed" && event.requestId === "refused"),
      { type: "request.failed", requestId: "refused", error: { message: "Backend refused mode change." } });
    assert.equal(events.findLast((event) => event.type === "session.config")?.config.mode, "build");
    assert.equal(events.findLast((event) => event.type === "session.config")?.config.providerOptions?.auto_accept, false);

    failModeChange = false;
    await configure("apply");
    assert.deepEqual(events.find((event) => "requestId" in event && event.requestId === "apply"),
      { type: "request.completed", requestId: "apply" });
    assert.equal(events.findLast((event) => event.type === "session.config")?.config.mode, "plan");
    assert.equal(events.findLast((event) => event.type === "session.config")?.config.providerOptions?.auto_accept, false);
    assert.equal(events.filter((event) => event.type === "session.turn").length, 1);
    complete();
    assert.equal(await finished.promise, "completed");

    turnStarted = Promise.withResolvers();
    finished = Promise.withResolvers();
    await prompt("second");
    (await turnStarted.promise)();
    assert.equal(await finished.promise, "completed");
    assert.equal(launches.length, 1);
    assert.equal(messages.length, 2);

    turnStarted = Promise.withResolvers();
    finished = Promise.withResolvers();
    await prompt("third");
    const fail = await turnStarted.promise;
    holdModeChange = Promise.withResolvers();
    const switchDuringFailure = configure("during-failure", "build");
    await modeChangeStarted.promise;
    fail(true);
    await new Promise<void>(setImmediate);
    assert.equal(archives, 0, "fallback waits for the mode change before retiring its backend");
    holdModeChange.resolve();
    await switchDuringFailure;
    assert.equal(await finished.promise, "completed");
    assert.deepEqual(launches.map(({ provider, mode }) => ({ provider, mode })), [
      { provider: "opencode/local", mode: "build" },
      { provider: "opencode/backup", mode: "build" },
    ]);
    await connection.send({
      type: "session.configure", sessionId: "session", requestId: "enable",
      changes: { providerOptions: { auto_accept: true } },
    });
    assert.equal(events.findLast((event) => event.type === "session.config")?.config.providerOptions?.auto_accept, true);
    await configure("idle-plan");
    const idlePlan = events.findLast((event) => event.type === "session.config")?.config;
    assert.equal(idlePlan?.mode, "plan");
    assert.equal(idlePlan?.providerOptions?.auto_accept, false);
  } finally {
    holdModeChange?.resolve();
    await connection.close();
  }
}


test("mid-turn auto_accept toggle applies to the running backend and carries into fallback", { timeout: 5000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-auto-accept-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const ownerId = "owner-auto-accept";
  const owner = {
    agent: { workspaceId: "workspace", metadata: {} },
    refresh: async () => owner,
    setMetadata: async () => {},
    timeline: { append: async () => {} },
  };
  type BackendEvent = { event:
    | { type: "turn_started" | "turn_completed"; turnId: string }
    | { type: "turn_failed"; turnId: string; error: string; code: string } };
  const launches: { provider: string; options: Record<string, unknown> }[] = [];
  let archives = 0;
  let failOptionChange = false;
  let holdOptionChange: PromiseWithResolvers<void> | undefined;
  const optionChangeStarted = Promise.withResolvers<void>();
  let turnStarted = Promise.withResolvers<(fail?: boolean) => void>();
  let nativeOptions: Record<string, unknown> = {};
  let listener: (event: BackendEvent) => void = () => {};
  const backend = {
    get runtimeInfo() { return { modeId: "build" }; },
    get options() { return nativeOptions; },
    refresh: async () => ({}),
    archive: async () => { archives++; },
    async setOptions(patch: Record<string, unknown>) {
      if (holdOptionChange) { optionChangeStarted.resolve(); await holdOptionChange.promise; }
      if (failOptionChange) throw new Error("Backend refused option change.");
      nativeOptions = { ...nativeOptions, ...patch };
    },
    timeline: {
      subscribe(callback: (event: BackendEvent) => void) {
        listener = callback;
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
    },
    async send(_text: string) {
      const turnId = String(launches.length) + ":" + Math.random();
      listener({ event: { type: "turn_started", turnId } });
      const provider = launches.at(-1)?.provider;
      if (provider === "opencode/backup") {
        listener({ event: { type: "turn_completed", turnId } });
      } else {
        turnStarted.resolve((fail) => listener({ event: fail
          ? { type: "turn_failed", turnId, error: "Rate limited", code: "429" }
          : { type: "turn_completed", turnId } }));
      }
    },
  };
  const paseo = {
    agents: { ref: (id: string) => id === ownerId ? owner : backend },
    config: { get: async () => ({ config: {} }) },
    providers: {
      listModels: async () => ({ models: [{ id: "local", label: "Local" }, { id: "backup", label: "Backup" }] }),
      listModes: async () => ({ modes: [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }] }),
      listControls: async () => ({
        options: {}, controls: [{ type: "toggle", key: "auto_accept", label: "Auto-accept", defaultValue: false }],
      }),
      snapshot: async () => ({ entries: [] }),
    },
    workspaces: { ref: () => ({ agents: {
      async create({ agentId, config }: { agentId: string; config: { provider: string; modeId?: string; options: Record<string, unknown> } }) {
        launches.push({ provider: config.provider, options: { ...config.options } });
        nativeOptions = { ...config.options };
        return Object.assign(backend, { id: agentId });
      },
    } }) },
  } as unknown as PaseoApi;
  const connection = await createProvider({
    getPaseo: () => paseo,
    getPresets: async () => [{ id: "cheapskate", name: "Cheapskate", ...chainSettings.parse({ chain: "opencode/local\nopencode/backup" }) }],
  }).connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
  const events: ProviderEvent[] = [];
  let finished = Promise.withResolvers<string>();
  connection.onEvent((event) => {
    events.push(event);
    if (event.type === "session.turn" && event.state !== "started") finished.resolve(event.state);
  });
  const prompt = (id: string) => connection.send({
    type: "session.prompt", sessionId: "session",
    prompt: { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text: id }] } },
  });
  const configure = (requestId: string, changes: any) => connection.send({
    type: "session.configure", sessionId: "session", requestId, changes,
  });
  try {
    await connection.send({
      type: "session.open", requestId: "open", sessionId: "session", history: "skip",
      config: { cwd: home, env: { [ownerEnvKey]: ownerId }, mcpServers: {}, model: "cheapskate", mode: "build", persist: true, settings: {}, providerOptions: { auto_accept: false } },
    });

    await prompt("first");
    const completeFirst = await turnStarted.promise;
    await configure("on", { providerOptions: { auto_accept: true } });
    assert.deepEqual(events.find((e) => "requestId" in e && e.requestId === "on"), { type: "request.completed", requestId: "on" });
    assert.equal(nativeOptions.auto_accept, true);
    assert.equal(events.findLast((e) => e.type === "session.config")?.config.providerOptions?.auto_accept, true);
    assert.equal(events.filter((e) => e.type === "session.turn" && e.state === "started").length, 1);

    await configure("off", { providerOptions: { auto_accept: false } });
    assert.equal(nativeOptions.auto_accept, false);
    assert.equal(events.findLast((e) => e.type === "session.config")?.config.providerOptions?.auto_accept, false);

    await configure("mixed-settings", { mode: "plan", providerOptions: {}, settings: { permission: "deny" } });
    assert.deepEqual(events.find((e) => e.type === "request.failed" && e.requestId === "mixed-settings"),
      { type: "request.failed", requestId: "mixed-settings", error: { message: "Wait for the active Cheapskate operation to finish." } });
    await configure("mixed", { mode: "plan", providerOptions: { auto_accept: true } });
    assert.deepEqual(events.find((e) => e.type === "request.failed" && e.requestId === "mixed"),
      { type: "request.failed", requestId: "mixed", error: { message: "Wait for the active Cheapskate operation to finish." } });
    await configure("other", { providerOptions: { permission: "deny" } });
    assert.deepEqual(events.find((e) => e.type === "request.failed" && e.requestId === "other"),
      { type: "request.failed", requestId: "other", error: { message: "Wait for the active Cheapskate operation to finish." } });
    await configure("nullish", { providerOptions: { auto_accept: null } });
    assert.deepEqual(events.find((e) => e.type === "request.failed" && e.requestId === "nullish"),
      { type: "request.failed", requestId: "nullish", error: { message: "Wait for the active Cheapskate operation to finish." } });

    failOptionChange = true;
    const before = events.findLast((e) => e.type === "session.config")?.config.providerOptions?.auto_accept;
    await configure("fail", { providerOptions: { auto_accept: true } });
    assert.deepEqual(events.find((e) => e.type === "request.failed" && e.requestId === "fail"),
      { type: "request.failed", requestId: "fail", error: { message: "Backend refused option change." } });
    assert.equal(events.findLast((e) => e.type === "session.config")?.config.providerOptions?.auto_accept, before);
    assert.equal(nativeOptions.auto_accept, false);
    failOptionChange = false;

    // toggle in flight when backend fails is awaited before worker is archived, and fallback launches with new value
    holdOptionChange = Promise.withResolvers();
    const pendingToggle = configure("inflight", { providerOptions: { auto_accept: true } });
    await optionChangeStarted.promise;
    completeFirst(true); // fail active backend while toggle is in flight
    await new Promise<void>(setImmediate);
    assert.equal(archives, 0, "fallback waits for the pending option change before retiring its backend");
    holdOptionChange.resolve();
    await pendingToggle;
    assert.equal(await finished.promise, "completed");
    assert.deepEqual(launches.map(({ provider, options }) => ({ provider, auto_accept: options.auto_accept })), [
      { provider: "opencode/local", auto_accept: false },
      { provider: "opencode/backup", auto_accept: true },
    ]);
  } finally {
    holdOptionChange?.resolve();
    await connection.close();
  }
});
