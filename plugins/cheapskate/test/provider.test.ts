import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { PROVIDER_PROTOCOL_VERSION, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { PaseoApi } from "../server/backend.ts";
import { createCheckpoint } from "../server/checkpoint.ts";
import { createProvider, ownerEnvKey } from "../server/provider.ts";
import { createUsageStore } from "../server/usage.ts";
import type { Receipt } from "../shared/receipt.ts";
import { chainSettings } from "../shared/settings.ts";

test("a profile lookup can discover OpenCode Auto-accept before an agent exists", async () => {
  const provider = createProvider({
    getPaseo: () => undefined,
    getPresets: async () => [{
      id: "cheapskate",
      name: "Cheapskate",
      chain: "opencode/opencode/hy4-flash-free",
      billing: "free-only",
      costs: { "opencode/opencode/hy4-flash-free": "free" },
      overload: false,
      autoReturn: false,
    }],
  });
  const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));

  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "profile-lookup",
      history: "skip",
      config: {
        cwd: process.cwd(), env: {}, mcpServers: {}, model: "cheapskate", mode: "build",
        persist: true, settings: {}, providerOptions: { auto_accept: true },
      },
    });

    const opened = events.find((event) => event.type === "session.opened");
    assert.ok(opened, JSON.stringify(events));
    assert.equal(opened.persistence, undefined);
    const config = events.find((event) => event.type === "session.config")?.config;
    assert.ok(config?.controls?.some((control) => control.type === "toggle" && control.key === "auto_accept"));
    assert.equal(config?.providerOptions?.auto_accept, true);

    await connection.send({ type: "session.close", requestId: "close", sessionId: "profile-lookup" });
    assert.ok(events.some((event) => event.type === "session.closed"));
  } finally {
    await connection.close();
  }
});

test("the catalog offers native modes from eligible fallbacks without changing the default", async () => {
  const modes: Record<string, { id: string; label: string; isUnattended?: boolean }[]> = {
    cursor: [{ id: "agent", label: "Agent" }, { id: "plan", label: "Cursor Plan" }],
    opencode: [{ id: "build", label: "Build", isUnattended: true }, { id: "plan", label: "OpenCode Plan" }],
    named: [{ id: "named-build", label: "Named Build", isUnattended: true }],
    codex: [{ id: "full-access", label: "Full Access" }],
  };
  const paseo = {
    config: { get: async () => ({ config: {} }) },
    providers: {
      listModels: async () => ({ models: [{ id: "default", label: "Auto" }] }),
      listModes: async (provider: string) => ({ modes: modes[provider] }),
      listControls: async () => ({}),
      snapshot: async () => ({ entries: [{ provider: "cursor", defaultModeId: "agent" }] }),
    },
  } as unknown as PaseoApi;
  const provider = createProvider({ getPaseo: () => paseo, getPresets: async () => [{
    id: "cheapskate", name: "Cheapskate", ...chainSettings.parse({
      chain: "cursor/default\nopencode/free\ncodex/paid",
      billing: "free-only", costs: { "cursor/default": "free", "opencode/free": "free", "codex/paid": "paid" },
    }),
  }, { id: "chain-named", name: "Named", ...chainSettings.parse({ chain: "named/default" }) }] });
  const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({ type: "catalog", requestId: "catalog" });
    const catalog = events.find((event) => event.type === "catalog")?.catalog;
    assert.equal(catalog?.defaultMode, "agent");
    assert.deepEqual(catalog?.modes?.map(({ id, label }) => [id, label]), [
      ["agent", "Agent"], ["plan", "Cursor Plan"], ["named-build", "Named Build"], ["build", "Build"],
    ]);
    assert.notEqual(catalog?.modes?.find(({ id }) => id === "build")?.isUnattended, true);
    assert.notEqual(catalog?.modes?.find(({ id }) => id === "named-build")?.isUnattended, true);
  } finally {
    await connection.close();
  }
});

test("an explicit OpenCode build mode skips an incompatible Cursor primary", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: false, requestedMode: "build" }));

test("an explicit OpenCode build mode honors a saved mapping to the Cursor primary", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: false, requestedMode: "build", mapToCursor: true }));

test("an explicit OpenCode build mode recovers when the fallback workspace catalog times out", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: false, requestedMode: "build", coldStart: true }));

test("a new session rejects an explicit mode absent from its chain", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: false, requestedMode: "default" }));

test("a failed primary catalog read cannot reinterpret a shared mode ID on another provider", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: false, requestedMode: "build", primaryRead: "unavailable" }));

test("a retired model whose provider lacks the requested mode does not stop the search", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: false, requestedMode: "build", retiredModes: ["y"] }));

test("a retired model whose provider offers the requested mode cannot be reinterpreted on another provider", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: false, requestedMode: "build", retiredModes: ["build"] }));

test("a resumed session still handles a legacy default after its initial catalog read fails", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: false, requestedMode: "default", primaryRead: "retry", persistence: true }));

test("Cursor's plan notice falls through on the same turn using an explicit mode mapping", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: "plan to continue", fallsThrough: true }));

test("a Cursor answer starting with the plan notice stays on Cursor", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: "plan to continue is a message you might see.", fallsThrough: false }));

test("the Cursor plan notice in reasoning alone stays on Cursor", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: false }));

test("a switch from Cursor uses older projected history and forwards the current request once", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: "plan to continue", fallsThrough: true, history: "timeline" }));

test("a switch retains a saved requirement evicted from the replay buffer", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: "plan to continue", fallsThrough: true, history: "checkpoint" }));

test("a new archive can recover earlier history from a legacy session", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: "plan to continue", fallsThrough: true, history: "legacy" }));

test("Cursor out-of-usage failure after tool activity falls through", { timeout: 5000 }, (t) =>
  assertCursorRouting(t, { lastChunk: null, fallsThrough: true, outOfUsageAfterTool: true }));

async function assertCursorRouting(t: TestContext, {
  lastChunk, fallsThrough, history, requestedMode, mapToCursor, coldStart, primaryRead, outOfUsageAfterTool, persistence, retiredModes,
}: {
  lastChunk: string | null;
  fallsThrough: boolean;
  history?: "timeline" | "checkpoint" | "legacy";
  requestedMode?: "build" | "default";
  mapToCursor?: boolean;
  coldStart?: boolean;
  primaryRead?: "unavailable" | "retry";
  outOfUsageAfterTool?: boolean;
  persistence?: boolean;
  retiredModes?: string[];
}) {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-mapping-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const checkpoint = createCheckpoint("owner-mapping");
  if (history === "checkpoint" || history === "legacy") {
    await checkpoint.write({ items: [
      { type: "user_message", id: "original",
        text: history === "legacy" ? "Keep the saved follow-up requirement" : "Keep the original requirement" },
      ...Array.from({ length: 299 }, (_, index) => ({
        type: "reasoning" as const, id: `previous-${index}`, text: "Earlier reasoning",
      })),
    ] });
  }
  const sourceSelection = "cursor/default";
  if (primaryRead === "retry") await checkpoint.write({ items: [], lastSelection: sourceSelection });
  const destSelection = requestedMode === "build" ? "opencode/dest-model" : "other_provider/dest-model";
  const models: Record<string, { id: string; label: string; modes: string[] }> = {
    cursor: { id: "default", label: "Auto", modes: primaryRead === "unavailable" ? ["agent", "build"] : ["agent"] },
    other_provider: { id: "dest-model", label: "Dest", modes: retiredModes ?? ["y"] },
    opencode: { id: "dest-model", label: "Dest", modes: ["build"] },
  };
  const receipts: Receipt[] = [];
  const sends: Array<{ text: string; attachments?: unknown }> = [];
  const owner = {
    agent: { workspaceId: "workspace", metadata: {} },
    refresh: async () => owner,
    setMetadata: async () => {},
    timeline: {
      append: async ({ data }: { data: Receipt }) => { receipts.push(data); },
      ...((history === "timeline" || history === "legacy") && { refetch: async ({ direction }: { direction: string }) => ({
        epoch: "epoch", hasOlder: direction === "tail", startCursor: { epoch: "epoch", seq: 2 },
        entries: direction === "tail" ? [
          ...Array.from({ length: 19 }, (_, index) => ({ seqStart: index + 2,
            item: { type: "assistant_message", text: `Prior progress ${index}` } })),
          { seqStart: 21, item: { type: "user_message", text: "Hello", clientMessageId: "message" } },
        ] : [{ seqStart: 1, item: { type: "user_message", text: "Keep the original requirement" } }],
      }) }),
    },
  };
  const launches: { provider: string; modeId: string; options: unknown; toolPolicy: unknown }[] = [];
  const toolPolicy = { preapproved: [{ kind: "mcp" as const, server: "test", tool: "read" }] };
  type BackendEvent = { event:
    | { type: "turn_started" | "turn_completed"; turnId: string }
    | { type: "turn_failed"; turnId: string; error: string; code?: string }
    | { type: "timeline"; turnId: string; item:
      | { type: "assistant_message"; text: string; messageId: string }
      | { type: "reasoning"; text: string }
      | { type: "tool_call"; callId: string; name: string; status: "completed";
          error: null; detail: { type: "plain_text"; text: string } } }
  };
  let refreshed = !coldStart;
  let primaryReads = 0;
  const paseo = {
    agents: { ref: (id: string) => id === "owner-mapping" ? owner : { refresh: async () => null } },
    config: { get: async () => ({ config: { providers: { cursor: { extends: "acp" } } } }) },
    providers: {
      listModels: async (provider: string) => ({
        models: [{ id: models[provider].id, label: models[provider].label }],
      }),
      listModes: async (provider: string) => {
        if (provider === "cursor") {
          primaryReads++;
          if (primaryRead === "unavailable" || (primaryRead === "retry" && primaryReads === 1)) {
            return { error: "Cursor catalog unavailable" };
          }
        }
        if (provider === "opencode" && !refreshed) return { error: `OpenCode location ${home} did not activate within 30000ms` };
        return { modes: models[provider].modes.map((id) => ({ id, label: id })) };
      },
      refresh: async ({ providers }: { providers: string[] }) => {
        assert.deepEqual(providers, ["opencode"]);
        refreshed = true;
      },
      listControls: async ({ provider }: { provider: string }) => ({ options: provider === destSelection ? { permission: "ask" } : {} }),
      snapshot: async () => ({ entries: [{ provider: "cursor", defaultModeId: "agent" }] }),
    },
    workspaces: { ref: () => ({
      agents: { create: async ({ agentId, config }: { agentId: string; config: {
        provider: string; modeId: string; options: unknown; toolPolicy: unknown;
      } }) => {
        launches.push({ provider: config.provider, modeId: config.modeId, options: config.options, toolPolicy: config.toolPolicy });
        let listener: (value: BackendEvent) => void;
        return {
          id: agentId,
          refresh: async () => null,
          timeline: { subscribe: (callback: typeof listener) => {
            listener = callback;
            return Object.assign(() => {}, { ready: Promise.resolve() });
          } },
          send: async (text: string, { attachments }: { attachments?: unknown }) => {
            sends.push({ text, attachments });
            listener({ event: { type: "turn_started", turnId: agentId } });
            const isCursor = config.provider === sourceSelection;
            if (isCursor && outOfUsageAfterTool) {
              listener({ event: { type: "timeline", turnId: agentId,
                item: { type: "assistant_message", text: "Earlier answer", messageId: `${agentId}-earlier` } } });
              listener({ event: { type: "timeline", turnId: agentId,
                item: { type: "tool_call", callId: "synthetic-call", name: "read_fixture",
                  status: "completed", error: null, detail: { type: "plain_text", text: "Fixture operation" } } } });
              listener({ event: { type: "turn_failed", turnId: agentId,
                error: "Internal error: Increase limits for faster responses You're out of usage. Switch to Auto, or increase your limit to continue.", code: "-32603" } });
              return;
            }
            if (isCursor) {
              listener({ event: { type: "timeline", turnId: agentId,
                item: { type: "reasoning", text: "Upgrade your plan to continue" } } });
            }
            const chunks = !isCursor ? ["Fallback answer"] : lastChunk === null ? [] : ["\n\nUpgrade your ", lastChunk];
            for (const text of chunks) {
              listener({ event: { type: "timeline", turnId: agentId,
                item: { type: "assistant_message", text, messageId: agentId } } });
            }
            listener({ event: { type: "turn_completed", turnId: agentId } });
          },
        };
      } },
    }) },
  } as unknown as PaseoApi;
  const provider = createProvider({
    getPaseo: () => paseo,
    getPresets: async () => [{
      id: "cheapskate", name: "Cheapskate",
      ...chainSettings.parse({
        chain: [sourceSelection, ...(retiredModes ? ["other_provider/retired-model"] : []), destSelection].join("\n"),
        mappings: mapToCursor
          ? [{ source: destSelection, sourceMode: "build", destination: sourceSelection, destinationMode: "agent" }]
          : [{ source: sourceSelection, sourceMode: "agent", destination: destSelection, destinationMode: "y" }],
      }),
    }],
  });
  const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
  const finished = Promise.withResolvers<Extract<ProviderEvent, { type: "session.turn" }>>();
  const replies: string[] = [];
  connection.onEvent((event) => {
    if (event.type === "timeline.item" && event.item.type === "assistant_message") replies.push(event.item.text);
    if (event.type === "session.turn" && event.state !== "started") finished.resolve(event);
  });
  try {
    await connection.send({
      type: "session.open", requestId: "open", sessionId: "session", history: "skip",
      ...(persistence ? { persistence: { version: 1, data: "owner-mapping" } } : {}),
      config: {
        cwd: home, env: { [ownerEnvKey]: "owner-mapping" }, mcpServers: {}, model: "cheapskate",
        mode: requestedMode ?? "agent", persist: true, settings: {},
        providerOptions: requestedMode === "build" ? { auto_accept: true } : {}, toolPolicy,
      },
    });
    await connection.send({
      type: "session.prompt", sessionId: "session",
      prompt: {
        clientMessageId: "message", delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello" },
          ...(history ? [{ type: "text" as const, mimeType: "text/plain" as const, text: "note" }] : [])] },
      },
    });
    const outcome = await finished.promise;
    const missingMode = requestedMode === "default" && primaryRead !== "retry";
    if (primaryRead === "unavailable" || missingMode) {
      assert.equal(outcome.state, "failed");
      assert.match(outcome.error?.message ?? "", primaryRead === "unavailable"
        ? /Cursor catalog unavailable/ : /offers permission mode default/);
      assert.deepEqual(launches, []);
      return;
    }
    if (retiredModes?.includes("build")) {
      assert.equal(outcome.state, "failed");
      assert.match(outcome.error?.message ?? "", /did not list the configured model other_provider\/retired-model/);
      assert.deepEqual(launches, []);
      return;
    }
    assert.equal(outcome.state, "completed", outcome.error?.message);
    if (requestedMode === "build" && !mapToCursor) {
      assert.deepEqual(launches, [
        { provider: destSelection, modeId: "build", options: { permission: "ask", auto_accept: true }, toolPolicy },
      ]);
      assert.deepEqual(receipts[0]?.steps.map(({ result }) => result),
        ["permissions", ...(retiredModes ? ["unavailable"] : []), "answered"]);
      return;
    }
    assert.deepEqual(launches, [
      { provider: sourceSelection, modeId: "agent", options: {}, toolPolicy },
      ...(fallsThrough ? [{ provider: destSelection, modeId: "y", options: { permission: "ask" }, toolPolicy }] : []),
    ], "the fallback uses the saved explicit mode, its own provider defaults, and the original tool policy");
    assert.deepEqual(receipts[0]?.steps.map(({ result }) => result), fallsThrough ? ["limit", "answered"] : ["answered"]);
    if (history) {
      assert.match(sends[1].text, /Keep the original requirement/);
      assert.equal(sends[1].text.match(/Hello/g)?.length, 1);
      assert.deepEqual(sends[1].attachments, [{ type: "text", mimeType: "text/plain", text: "note" }]);
    }
    if (history === "checkpoint") {
      const persisted = await checkpoint.read();
      assert.equal(persisted.items.some(({ id }) => id === "original"), false);
      assert.equal(persisted.handoff?.entries[0].text, "Keep the original requirement");
    }
    if (history === "legacy") assert.match(sends[1].text, /Keep the saved follow-up requirement/);
    if (fallsThrough) assert.deepEqual(replies, outOfUsageAfterTool ? ["Earlier answer", "Fallback answer"] : ["Fallback answer"]);
    else assert.equal(replies.at(-1), lastChunk === null ? undefined : `\n\nUpgrade your ${lastChunk}`);
  } finally {
    await connection.close();
  }
}

test("a turn recovers from a timed-out workspace OpenCode catalog", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-catalog-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const cwd = join(home, "worktree");
  const backend = "opencode/opencode/hy4-flash-free";
  const timeout = `OpenCode location ${cwd} did not activate within 30000ms`;
  const cases = [
    { name: "refreshes the scoped catalog and uses the requested controls", error: timeout, recovers: true, refresh: true, pauseAt: null },
    { name: "stops after one refresh if the timeout persists", error: timeout, recovers: false, refresh: true, pauseAt: null },
    { name: "leaves unrelated errors alone", error: "OpenCode is disabled", recovers: false, refresh: false, pauseAt: null },
    { name: "cancels when the interrupted retry fails", error: timeout, recovers: false, refresh: true, pauseAt: "retry" },
    { name: "cancels before launching an agent if interrupted while saving", error: timeout, recovers: true, refresh: true, pauseAt: "checkpoint" },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, { timeout: 5000 }, async (t) => {
      const refreshes: unknown[] = [];
      const launches: unknown[] = [];
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      if (scenario.pauseAt === "checkpoint") {
        const writeFile = fs.writeFile;
        let firstWrite = true;
        t.mock.method(fs, "writeFile", async (...args: Parameters<typeof writeFile>) => {
          if (firstWrite) {
            firstWrite = false;
            paused.resolve();
            await resume.promise;
          }
          return writeFile(...args);
        });
        syncBuiltinESMExports();
      }
      const refresh = async (options: unknown) => { refreshes.push(options); };
      const owner = {
        agent: { workspaceId: "workspace", metadata: {} },
        refresh: async () => owner,
        setMetadata: async () => {},
        timeline: { append: async () => {} },
      };
      type BackendEvent = { event: { type: "turn_started" | "turn_completed"; turnId: string } };
      const paseo = {
        agents: { ref: (id: string) => id === scenario.name ? owner : { refresh: async () => null } },
        config: { get: async () => ({ config: {} }) },
        providers: {
          listModels: async () => {
            if (refreshes.length && scenario.pauseAt === "retry") {
              paused.resolve();
              await resume.promise;
            }
            return scenario.recovers && refreshes.length
              ? { models: [{ id: "opencode/hy4-flash-free", label: "Hy4 Flash Free" }] }
              : { error: scenario.error };
          },
          listModes: async () => ({ modes: [{ id: "build", label: "Build" }] }),
          listControls: async () => ({ options: { auto_accept: false } }),
          snapshot: async () => ({ entries: [] }),
          refresh,
        },
        workspaces: { ref: () => ({
          agents: { create: async ({ agentId, config }: { agentId: string; config: unknown }) => {
            launches.push(config);
            let listener: (value: BackendEvent) => void;
            return {
              id: agentId,
              refresh: async () => null,
              timeline: { subscribe: (callback: typeof listener) => {
                listener = callback;
                return Object.assign(() => {}, { ready: Promise.resolve() });
              } },
              send: async () => {
                listener({ event: { type: "turn_started", turnId: "backend-turn" } });
                listener({ event: { type: "turn_completed", turnId: "backend-turn" } });
              },
            };
          } },
        }) },
      } as unknown as PaseoApi;
      const provider = createProvider({
        getPaseo: () => paseo,
        getPresets: async () => [{
          id: "cheapskate", name: "Cheapskate", chain: backend, billing: "free-only",
          costs: { [backend]: "free" }, overload: false, autoReturn: false,
        }],
      });
      const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
      const finished = Promise.withResolvers<Extract<ProviderEvent, { type: "session.turn" }>>();
      connection.onEvent((event) => {
        if (event.type === "session.turn" && event.state !== "started") finished.resolve(event);
      });
      try {
        await connection.send({
          type: "session.open", requestId: "open", sessionId: "session", history: "skip",
          config: {
            cwd, env: { [ownerEnvKey]: scenario.name }, mcpServers: {}, model: "cheapskate",
            mode: "build", persist: true, settings: {}, providerOptions: { auto_accept: true },
          },
        });
        assert.deepEqual(refreshes, []);
        await connection.send({
          type: "session.prompt", sessionId: "session",
          prompt: {
            clientMessageId: "message", delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Hello" }] },
          },
        });
        if (scenario.pauseAt) {
          await paused.promise;
          const interrupted = connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
          resume.resolve();
          await interrupted;
        }
        const outcome = await finished.promise;
        const expected = scenario.pauseAt ? "canceled" : scenario.recovers ? "completed" : "failed";
        assert.equal(outcome.state, expected);
        assert.equal(outcome.error?.message, expected === "failed" ? scenario.error : undefined);
        assert.deepEqual(refreshes, scenario.refresh ? [{ cwd, providers: ["opencode"] }] : []);
        assert.deepEqual(launches.map((launch) => {
          const { provider, modeId, options } = launch as { provider: string; modeId: string; options: unknown };
          return { provider, modeId, options };
        }), expected === "completed" ? [{ provider: backend, modeId: "build", options: { auto_accept: true } }] : []);
      } finally {
        resume.resolve();
        try {
          await connection.close();
        } finally {
          if (scenario.pauseAt === "checkpoint") {
            t.mock.restoreAll();
            syncBuiltinESMExports();
          }
        }
      }
    });
  }
});

async function switchedInHarness(t: TestContext, options: {
  name: string;
  checkpoint: Record<string, unknown>;
  persistence?: boolean;
}) {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-switchin-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const ownerId = options.name;
  const checkpoint = createCheckpoint(ownerId);
  await checkpoint.write({ items: [], ...options.checkpoint });

  const archived: string[] = [];
  const launches: { provider: string; modeId: string }[] = [];
  const created = new Map<string, unknown>();
  const owner = {
    agent: { workspaceId: "workspace", metadata: {} },
    refresh: async () => owner,
    setMetadata: async () => {},
    timeline: { append: async () => {} },
  };
  type BackendEvent = { event: { type: "turn_started" | "turn_completed"; turnId: string } };
  const makeWorker = (agentId: string, modeId: string) => {
    let listener: (value: BackendEvent) => void;
    const agent = {
      id: agentId, runtimeInfo: { modeId }, controls: [],
      refresh: async () => agent,
      archive: async () => { archived.push(agentId); },
      timeline: { subscribe: (cb: typeof listener) => { listener = cb; return Object.assign(() => {}, { ready: Promise.resolve() }); } },
      send: async () => {
        listener({ event: { type: "turn_started", turnId: agentId } });
        listener({ event: { type: "turn_completed", turnId: agentId } });
      },
    };
    created.set(agentId, agent);
    return agent;
  };
  const existingWorker = (options.checkpoint.worker as { id?: string; config?: { mode?: string } } | undefined);
  if (existingWorker?.id) makeWorker(existingWorker.id, existingWorker.config?.mode ?? "agent");
  const paseo = {
    agents: { ref: (id: string) => {
      if (id === ownerId) return owner;
      return created.get(id) ?? {
        refresh: async () => ({ agent: { archivedAt: undefined } }),
        archivedAt: undefined,
        archive: async () => { archived.push(id); },
      };
    } },
    config: { get: async () => ({ config: { providers: { cursor: { extends: "acp" } } } }) },
    providers: {
      listModels: async (provider: string) => ({ models: [{ id: provider === "cursor" ? "default" : "gpt-6-luna", label: provider }] }),
      listModes: async (provider: string) => ({
        modes: provider === "cursor"
          ? [{ id: "agent", label: "Agent" }]
          : [{ id: "auto", label: "Auto" }, { id: "auto-review", label: "Review" }, { id: "full-access", label: "Full Access" }],
      }),
      listControls: async () => ({ options: {} }),
      snapshot: async () => ({ entries: [{ provider: "cursor", defaultModeId: "agent" }] }),
    },
    workspaces: { ref: () => ({
      agents: { create: async ({ agentId, config }: { agentId: string; config: { provider: string; modeId: string } }) => {
        launches.push({ provider: config.provider, modeId: config.modeId });
        return makeWorker(agentId, config.modeId);
      } },
    }) },
  } as unknown as PaseoApi;

  const provider = createProvider({
    getPaseo: () => paseo,
    getPresets: async () => [{
      id: "cheapskate", name: "Cheapskate",
      ...chainSettings.parse({ chain: "cursor/default\ncodex/gpt-6-luna" }),
    }],
  });
  const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
  const events: ProviderEvent[] = [];
  let pending = Promise.withResolvers<Extract<ProviderEvent, { type: "session.turn" }>>();
  connection.onEvent((event) => {
    events.push(event);
    if (event.type === "session.turn" && event.state !== "started") {
      pending.resolve(event);
      pending = Promise.withResolvers();
    }
  });
  await connection.send({
    type: "session.open", requestId: "open", sessionId: "session", history: "skip",
    ...(options.persistence ? { persistence: { version: 1, data: ownerId } } : {}),
    config: {
      cwd: home, env: { [ownerEnvKey]: ownerId }, mcpServers: {}, model: "cheapskate",
      mode: "agent", persist: true, settings: {}, providerOptions: {},
    },
  });
  const prompt = async (id: string) => {
    await connection.send({
      type: "session.prompt", sessionId: "session",
      prompt: { clientMessageId: id, delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello" }] } },
    });
    return pending.promise;
  };
  return { connection, events, launches, archived, prompt };
}

test("a switched-in session ignores a stale backend permission source", { timeout: 5000 }, async (t) => {
  const h = await switchedInHarness(t, { name: "owner-switchin", checkpoint: { lastSelection: "codex/gpt-6-luna" } });
  try {
    const config = h.events.find((event) => event.type === "session.config")?.config;
    assert.ok(config?.modes?.some((mode) => mode.id === "agent"), "switched-in open should expose Cursor modes");
    assert.deepEqual((await createCheckpoint("owner-switchin").read()).lastSelection, undefined,
      "switch-in should clear stale routing state so a later resume does not restore the old source");
    const outcome = await h.prompt("message-1");
    assert.equal(outcome.state, "completed", outcome.error?.message);
    assert.deepEqual(h.launches, [{ provider: "cursor/default", modeId: "agent" }]);
    const outcome2 = await h.prompt("message-2");
    assert.equal(outcome2.state, "completed", outcome2.error?.message);
    assert.deepEqual(h.launches, [{ provider: "cursor/default", modeId: "agent" }], "second turn should reuse the same worker");
  } finally {
    await h.connection.close();
  }
});

test("a switched-in session replaces a saved worker even when it matches", { timeout: 5000 }, async (t) => {
  const h = await switchedInHarness(t, {
    name: "owner-switchin-match",
    checkpoint: {
      lastSelection: "cursor/default",
      worker: { id: "old-worker", selection: "cursor/default", inFlight: false, config: { mode: "agent", options: {} } },
    },
  });
  try {
    const outcome = await h.prompt("message");
    assert.equal(outcome.state, "completed", outcome.error?.message);
    assert.deepEqual(h.archived, ["old-worker"]);
    assert.deepEqual(h.launches, [{ provider: "cursor/default", modeId: "agent" }]);
  } finally {
    await h.connection.close();
  }
});

test("a switched-in session archives a saved idle worker from the previous provider", { timeout: 5000 }, async (t) => {
  const h = await switchedInHarness(t, {
    name: "owner-switchin-worker",
    checkpoint: {
      lastSelection: "codex/gpt-6-luna",
      worker: { id: "old-worker", selection: "codex/gpt-6-luna", inFlight: false, config: { mode: "auto", options: {} } },
    },
  });
  try {
    const outcome = await h.prompt("message");
    assert.equal(outcome.state, "completed", outcome.error?.message);
    assert.deepEqual(h.launches.map((l) => l.provider), ["cursor/default"]);
    assert.deepEqual(h.archived, ["old-worker"]);
  } finally {
    await h.connection.close();
  }
});

test("a resumed session with persistence keeps the saved permission source behavior", { timeout: 5000 }, async (t) => {
  const h = await switchedInHarness(t, {
    name: "owner-resume-persist",
    checkpoint: { lastSelection: "codex/gpt-6-luna" },
    persistence: true,
  });
  try {
    const outcome = await h.prompt("message");
    assert.equal(outcome.state, "failed");
    assert.match(outcome.error?.message ?? "", /No available backend in this chain offers permission mode agent/);
    assert.deepEqual(h.launches, []);
  } finally {
    await h.connection.close();
  }
});

test("provider failures advance the chain and preserve failure safeguards", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-tool-grammar-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  for (const scenario of [
    "grammar fallback", "grammar exhaustion", "compaction fallback", "masked rate limit",
    "same-model rate limit", "stale rate limit", "provider 403", "ordinary failure",
    "ordinary exhaustion", "startup failure", "registered startup failure", "send rejection",
    "timeout send rejection", "send rejection after start", "tool progress failure",
    "disconnect then send rejection", "wrong backend ID", "wrong backend mode", "silent timeout fallback",
  ]) {
    const staleRate = scenario === "stale rate limit";
    const masked = scenario.endsWith("rate limit");
    const sameModel = scenario === "same-model rate limit";
    const startupFailure = scenario === "startup failure" || scenario === "registered startup failure";
    const registeredStartupFailure = scenario === "registered startup failure";
    const sendRejectionAfterStart = scenario === "send rejection after start";
    const toolProgressFailure = scenario === "tool progress failure";
    const timeoutSendRejection = scenario === "timeout send rejection";
    const wrongBackend = scenario === "wrong backend ID" || scenario === "wrong backend mode";
    const silentTimeout = scenario === "silent timeout fallback";
    const ordinary = scenario === "ordinary failure" || scenario === "ordinary exhaustion" || startupFailure
      || scenario === "send rejection" || toolProgressFailure;
    const provider403 = scenario === "provider 403";
    const hasFallback = !scenario.endsWith("exhaustion");
    const willFallback = hasFallback && !wrongBackend && !sendRejectionAfterStart
      && scenario !== "disconnect then send rejection" && !timeoutSendRejection && !toolProgressFailure;
    const compaction = scenario === "compaction fallback";
    const reason = compaction ? "compaction" : "tool-grammar";
    const description = compaction ? "could not finish compacting its conversation" : "exceeded its tool-call grammar limit";
    await t.test(scenario, { timeout: 5000 }, async (subtest) => {
      if (silentTimeout) subtest.mock.timers.enable({ apis: ["setTimeout"] });
      process.env.PASEO_HOME = join(home, scenario);
      const usageStore = createUsageStore();
      const headline = "Upstream error from Recursive: Failed to compile structural_tag grammar:";
      const dump = '   1 | start: <[150010]> "device-picker_list_devices"';
      const models = [
        { provider: "opencode", id: "opencode/hy4-flash-free", label: "Hy4 Flash Free", failure: { error: "Rate limit exceeded" } },
        { provider: "openrouter", id: "openrouter/free", label: "Free Models Router", failure: compaction
          ? { error: "Compaction summary reached the output token limit" } : hasFallback
          ? { error: `${headline} at 1(99197): initial lexer configuration (grammar) too big (limit for this grammar: 1000000)\n${dump}` }
          : { error: `${headline}\n${dump}`, diagnostic: "initial lexer configuration (grammar)\nis too large" } },
        { provider: "alt", id: "alt/free", label: "Another Free Model" },
      ];
      const chain = models.map(({ provider, id }) => `${provider}/${id}`);
      const route = masked || provider403 || ordinary || silentTimeout
        ? [chain[0]!, "alt/alt/free"]
        : hasFallback ? chain : chain.slice(0, 2);
      const syntheticFailures = new Map<string, { error: string; diagnostic?: string }>();
      if (masked) syntheticFailures.set(chain[0]!, { error: "Provider returned error", diagnostic: "Retry-After: 3600" });
      else if (provider403) syntheticFailures.set(chain[0]!, {
        error: "HTTP 403 synthetic restriction", diagnostic: "private synthetic diagnostic",
      });
      else if (ordinary) syntheticFailures.set(chain[0]!, {
        error: "Synthetic provider turn failed", diagnostic: "private synthetic diagnostic",
      });
      if (scenario === "ordinary exhaustion") syntheticFailures.set("alt/alt/free", {
        error: "Synthetic fallback provider turn failed",
      });
      const ownerId = `owner-${hasFallback}`;
      const attempts: string[] = [];
      const receipts: Receipt[] = [];
      const changes: unknown[] = [];
      type RegisteredWorker = {
        id: string; archivedAt?: string; refresh(): Promise<unknown>; archive(): Promise<void>;
      };
      const registeredWorkers = new Map<string, RegisteredWorker>();
      const createdAgentIds: string[] = [];
      const firstSendStarted = Promise.withResolvers<void>();
      let reloadCount = 0;
      const archivedWorkerIds: string[] = [];
      const owner = {
        agent: { workspaceId: "workspace", metadata: {} },
        refresh: async () => owner,
        setMetadata: async (metadata: unknown) => { changes.push(metadata); },
        timeline: { append: async ({ data }: { data: Receipt }) => { receipts.push(data); } },
      };
      const sessionId = "ses_test";
      const cliDir = masked ? await mkdtemp(join(home, "bin-")) : undefined;
      if (cliDir && process.platform === "win32") {
        await fs.writeFile(join(cliDir, "opencode.cmd"), [
          "@echo off",
          'if not "%*"=="session export ses_test --sanitize" exit /b 1',
          'type "%CHEAPSKATE_TEST_EXPORT%"',
        ].join("\r\n"));
      } else if (cliDir) {
        await fs.writeFile(join(cliDir, "opencode"), [
          "#!/bin/sh",
          '[ "$*" = "session export ses_test --sanitize" ] || exit 1',
          'cat "$CHEAPSKATE_TEST_EXPORT"',
        ].join("\n"), { mode: 0o700 });
      }
      type BackendEvent = { event: {
        type: "turn_started" | "turn_completed" | "turn_failed" | "turn_canceled" | "subscription_restored" | "timeline"; turnId?: string;
        error?: string; diagnostic?: string;
        usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
        item?: {
          type: "tool_call"; callId: string; name: string; status: "completed";
          error: null; detail: { type: "plain_text"; text: string };
        };
      } };
      const paseo = {
        agents: { ref: (id: string) => id === ownerId ? owner : registeredWorkers.get(id) ?? { refresh: async () => null } },
        config: { get: async () => ({ config: { providers: {
          openrouter: { extends: "opencode" }, alt: { extends: "opencode" },
        } } }) },
        providers: {
          listModels: async (provider: string) => ({
            models: models.filter((model) => model.provider === provider).map(({ id, label }) => ({ id, label })),
          }),
          listModes: async () => ({ modes: [{ id: "build", label: "Build" }] }),
          listControls: async () => ({ options: { auto_accept: false } }),
          snapshot: async () => ({ entries: [] }),
        },
        workspaces: { ref: () => ({
          agents: { create: async ({ agentId, config }: { agentId: string; config: { provider: string } }) => {
            const { provider } = config;
            attempts.push(provider);
            createdAgentIds.push(agentId);
            if (startupFailure && provider === chain[0]) {
              if (registeredStartupFailure) {
                const handle: RegisteredWorker = {
                  id: agentId,
                  archivedAt: undefined as string | undefined,
                  refresh: async () => handle,
                  archive: async () => { archivedWorkerIds.push(agentId); },
                };
                registeredWorkers.set(agentId, handle);
              }
              throw new Error("Synthetic provider startup failure");
            }
            if (registeredStartupFailure && provider === "alt/alt/free") {
              assert.deepEqual(archivedWorkerIds, [createdAgentIds[0]], "archive the failed registered worker before fallback startup");
            }
            const failure = syntheticFailures.get(provider)
              ?? models.find((entry) => `${entry.provider}/${entry.id}` === provider)?.failure;
            let listener: (value: BackendEvent) => void;
            return {
              id: scenario === "wrong backend ID" && provider === chain[0] ? "unexpected-agent" : agentId,
              runtimeInfo: {
                ...(scenario === "wrong backend mode" && provider === chain[0] ? { modeId: "plan" } : {}),
              } as { sessionId?: string; modeId?: string },
              async refresh() {
                this.runtimeInfo.sessionId = sessionId;
                return { agent: this, project: null };
              },
              timeline: { subscribe: (callback: typeof listener) => {
                listener = callback;
                return Object.assign(() => {}, { ready: Promise.resolve() });
              } },
              reload: async () => {
                reloadCount++;
                if (silentTimeout && provider === chain[0]) listener({ event: { type: "turn_canceled", turnId: agentId } });
                return {};
              },
              send: async () => {
                if (scenario === "send rejection" && provider === chain[0]) {
                  throw new Error("Synthetic provider send rejection");
                }
                if (timeoutSendRejection && provider === chain[0]) {
                  const timeout = new Error("Synthetic daemon request timed out") as Error & { code: string };
                  timeout.code = "DAEMON_REQUEST_TIMEOUT";
                  throw timeout;
                }
                if (scenario === "disconnect then send rejection" && provider === chain[0]) {
                  listener({ event: { type: "subscription_restored" } });
                  throw new Error("Synthetic send rejection after timeline disconnect");
                }
                listener({ event: { type: "turn_started", turnId: agentId } });
                if (sendRejectionAfterStart && provider === chain[0]) {
                  throw new Error("Synthetic provider send rejection after start");
                }
                if (silentTimeout && provider === chain[0]) {
                  firstSendStarted.resolve();
                  return;
                }
                if (toolProgressFailure && provider === chain[0]) {
                  listener({ event: { type: "timeline", turnId: agentId,
                    item: {
                      type: "tool_call", callId: "synthetic-call", name: "read_fixture",
                      status: "completed", error: null, detail: { type: "plain_text", text: "Fixture operation" },
                    } } });
                  listener({ event: { type: "turn_failed", turnId: agentId,
                    error: "Synthetic provider failed after tool activity" } });
                  return;
                }
                if (masked && provider === chain[0]) {
                  const completed = staleRate ? 1 : Date.now();
                  await fs.writeFile(join(cliDir!, "export.json"), JSON.stringify({
                    info: { id: sessionId },
                    messages: [
                      { type: "assistant", time: { completed },
                        model: sameModel ? { providerID: "opencode", id: "hy4-flash-free" }
                          : { providerID: "openrouter", id: "openrouter/free" },
                        error: { type: "provider.rate-limit", status: 429, response: { body: dump } } },
                      { type: "idle", outcome: "failed", time: { created: completed },
                        error: { type: "provider.rate-limit", status: 429 } },
                    ],
                  }));
                }
                listener({ event: failure
                  ? { type: "turn_failed", turnId: agentId, ...failure }
                  : { type: "turn_completed", turnId: agentId,
                    usage: { inputTokens: 12, cachedInputTokens: 4, outputTokens: 7 } } });
              },
            };
          } },
        }) },
      } as unknown as PaseoApi;
      const provider = createProvider({
        getPaseo: () => paseo,
        usage: usageStore,
        getPresets: async () => [{
          id: "cheapskate", name: "Cheapskate", chain: route.join("\n"), billing: "free-only",
          costs: Object.fromEntries(route.map((selection) => [selection, "free"])),
          overload: false, autoReturn: false,
        }],
      });
      const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
      const events: ProviderEvent[] = [];
      const finished = Promise.withResolvers<Extract<ProviderEvent, { type: "session.turn" }>>();
      connection.onEvent((event) => {
        events.push(event);
        if (event.type === "session.turn" && event.state !== "started") finished.resolve(event);
      });

      try {
        await connection.send({
          type: "session.open", requestId: "open", sessionId: "session", history: "skip",
          config: {
            cwd: home, env: { [ownerEnvKey]: ownerId, ...(cliDir && {
              PATH: [cliDir, process.env.PATH].join(delimiter), CHEAPSKATE_TEST_EXPORT: join(cliDir, "export.json"),
            }) }, mcpServers: {}, model: "cheapskate",
            mode: "build", persist: true, settings: {}, providerOptions: { auto_accept: true },
          },
        });
        await connection.send({
          type: "session.prompt", sessionId: "session",
          prompt: {
            clientMessageId: "message", delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Hello" }] },
          },
        });

        if (silentTimeout) {
          await firstSendStarted.promise;
          await setImmediate();
          subtest.mock.timers.tick(60_000);
          await setImmediate();
        }

        const outcome = await finished.promise;
        assert.equal(outcome.state, willFallback ? "completed" : "failed");
        if (silentTimeout) {
          assert.deepEqual(attempts, route);
          assert.equal(reloadCount, 1);
          assert.deepEqual(receipts[0]?.steps.map(({ result }) => result), ["failed", "answered"]);
          assert.ok(events.some((event) => event.type === "timeline.item" && event.item.type === "notification"
            && /silent and timed out.*Trying/i.test(event.item.message)));
          assert.equal(outcome.error, undefined);
          return;
        }
        if (toolProgressFailure) {
          assert.deepEqual(attempts, [chain[0]]);
          assert.deepEqual(receipts[0]?.steps.map(({ result }) => result), ["failed"]);
          assert.match(outcome.error?.message ?? "", /check.*prior work/i);
          assert.ok(events.some((event) => event.type === "timeline.item" && event.item.type === "tool_call"));
          assert.deepEqual(usageStore.summary().rows, []);
          return;
        }
        if (staleRate || provider403 || ordinary) {
          assert.deepEqual(attempts, route);
          assert.deepEqual(receipts[0]?.steps.map(({ result }) => result), hasFallback ? ["failed", "answered"] : ["failed", "failed"]);
          assert.equal(receipts[0]?.steps[0]?.resetAt, undefined);
          assert.equal(JSON.stringify(receipts).includes("Retry-After"), false);
          assert.equal(JSON.stringify(events).includes("private synthetic diagnostic"), false);
          assert.equal(JSON.stringify(events).includes("synthetic restriction"), false);
          if (staleRate) assert.equal(JSON.stringify(events).includes("hit a provider limit"), false);
          if (hasFallback) {
            assert.deepEqual(changes.at(-1), {
              "cheapskate.activeRoute": {
                selection: "alt/alt/free", label: "alt · Another Free Model",
                change: { reason: "unavailable", from: "opencode · Hy4 Flash Free" },
              },
            });
            assert.equal(outcome.error, undefined);
            assert.deepEqual(usageStore.summary().rows, [{
              providerId: "alt", modelId: "alt/free", inputTokens: 12,
              cachedInputTokens: 4, outputTokens: 7, completedTurns: 1, incompleteTurns: 0,
            }], "only the answering backend records usage");
            if (registeredStartupFailure) assert.deepEqual(archivedWorkerIds, [createdAgentIds[0]]);
            if (scenario === "startup failure") assert.deepEqual(archivedWorkerIds, []);
          } else assert.deepEqual(usageStore.summary().rows, []);
          return;
        }
        if (wrongBackend || sendRejectionAfterStart || scenario === "disconnect then send rejection" || timeoutSendRejection) {
          assert.deepEqual(attempts, [chain[0]]);
          assert.deepEqual(receipts[0]?.steps.map(({ result }) => result), ["failed"]);
          assert.match(outcome.error?.message ?? "", /Paseo did not honor|instead of build|send rejection after start|lost the backend timeline|timed out before delivery could be confirmed/i);
          assert.deepEqual(usageStore.summary().rows, []);
          return;
        }
        if (masked) {
          assert.deepEqual(attempts, route);
          assert.deepEqual(receipts[0]?.steps.map(({ result }) => result), ["limit", "answered"]);
          const label = sameModel ? "opencode · Hy4 Flash Free" : "openrouter/openrouter/free";
          assert.equal(receipts[0]?.steps[0]?.label, label);
          const resetAt = receipts[0]?.steps[0]?.resetAt;
          if (sameModel) assert.ok(resetAt && resetAt > Date.now());
          else assert.equal(resetAt, undefined);
          assert.ok(events.some((event) => event.type === "timeline.item" && event.item.type === "notification"
            && event.item.message.includes(label + " hit a provider limit")));
          assert.equal(JSON.stringify(events).includes("device-picker_list_devices"), false);
          return;
        }
        assert.deepEqual(attempts, route);
        assert.equal(JSON.stringify(events).includes("device-picker_list_devices"), false, "tool grammar leaked into provider events");
        assert.deepEqual(receipts[0]?.steps.map(({ result }) => result),
          hasFallback ? ["limit", reason, "answered"] : ["limit", reason]);
        assert.equal(receipts[0]?.steps[1]?.resetAt, undefined);
        if (hasFallback) {
          assert.equal(outcome.error, undefined);
          assert.deepEqual(changes.at(-1), {
            "cheapskate.activeRoute": {
              selection: "alt/alt/free", label: "alt · Another Free Model",
              change: { reason, from: "openrouter · Free Models Router" },
            },
          });
          assert.ok(events.some((event) => event.type === "timeline.item" && event.item.type === "notification"
            && event.item.message.includes(`Free Models Router ${description}`)));
          assert.deepEqual(usageStore.summary().rows, [{
            providerId: "alt", modelId: "alt/free",
            inputTokens: 12, cachedInputTokens: 4, outputTokens: 7,
            completedTurns: 1, incompleteTurns: 0,
          }], "only the answering provider/model records usage");
          const reopened = createUsageStore();
          assert.deepEqual(reopened.summary().rows, usageStore.summary().rows, "usage is host-local and persists");
          reopened.close();
        } else {
          assert.match(outcome.error?.message ?? "", /Free Models Router exceeded its tool-call grammar limit/);
          assert.deepEqual(usageStore.summary().rows, [], "a turn with no answer records no usage");
        }
      } finally {
        await connection.close();
        usageStore.close();
      }
    });
  }
});

test("usage tallies explicit turns, misses stale snapshots, and survives a canceled refresh", { timeout: 10000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-usage-integration-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const usageStore = createUsageStore();
  const ownerId = "usage-integration-owner";
  const usage = { inputTokens: 20, cachedInputTokens: 3, outputTokens: 9 };
  const completions: { usage?: typeof usage; blockRefresh?: boolean }[] = [
    { usage }, { usage }, {}, { usage, blockRefresh: true },
  ];
  const refreshStarted = Promise.withResolvers<void>();
  const releaseRefresh = Promise.withResolvers<void>();
  let turn = 0;
  let gateRefresh = false;
  const owner = {
    agent: { workspaceId: "workspace", metadata: {} },
    refresh: async () => owner,
    setMetadata: async () => {},
    timeline: { append: async () => {} },
  };
  type BackendEvent = { event: {
    type: "turn_started" | "turn_completed"; turnId: string;
    usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number };
  } };
  let listener: (value: BackendEvent) => void;
  const backend = {
    lastUsage: usage,
    refresh: async () => {
      if (gateRefresh) {
        gateRefresh = false;
        refreshStarted.resolve();
        await releaseRefresh.promise;
      }
      return {};
    },
    archive: async () => {},
    timeline: { subscribe: (callback: typeof listener) => {
      listener = callback;
      return Object.assign(() => {}, { ready: Promise.resolve() });
    } },
    send: async () => {
      const index = turn++;
      const turnId = `backend-${index}`;
      const report = completions[index];
      listener({ event: { type: "turn_started", turnId } });
      listener({ event: { type: "turn_completed", turnId, ...(report.usage ? { usage: report.usage } : {}) } });
      if (report.blockRefresh) gateRefresh = true;
    },
  };
  const paseo = {
    agents: { ref: (id: string) => id === ownerId ? owner : { ...backend, id } },
    config: { get: async () => ({ config: {} }) },
    providers: {
      listModels: async () => ({ models: [{ id: "hy4", label: "Hy4" }] }),
      listModes: async () => ({ modes: [{ id: "build", label: "Build" }] }),
      listControls: async () => ({ options: {} }),
      snapshot: async () => ({ entries: [] }),
    },
    workspaces: { ref: () => ({ agents: { create: async ({ agentId }: { agentId: string }) => ({
      ...backend, id: agentId,
    }) } }) },
  } as unknown as PaseoApi;
  const provider = createProvider({
    getPaseo: () => paseo,
    usage: usageStore,
    getPresets: async () => [{
      id: "cheapskate", name: "Cheapskate", chain: "opencode/hy4", billing: "free-only",
      costs: { "opencode/hy4": "free" }, overload: false, autoReturn: false,
    }],
  });
  const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
  let pending = Promise.withResolvers<string>();
  connection.onEvent((event) => {
    if (event.type === "session.turn" && event.state !== "started") pending.resolve(event.state);
  });
  function prompt(messageId: string) {
    pending = Promise.withResolvers<string>();
    return connection.send({
      type: "session.prompt", sessionId: "session",
      prompt: {
        clientMessageId: messageId, delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: messageId }] },
      },
    }).then(() => pending.promise);
  }
  try {
    await connection.send({
      type: "session.open", requestId: "open", sessionId: "session", history: "skip",
      config: {
        cwd: home, env: { [ownerEnvKey]: ownerId }, mcpServers: {}, model: "cheapskate",
        mode: "build", persist: true, settings: {}, providerOptions: {},
      },
    });
    for (const messageId of ["one", "two", "three"]) {
      assert.equal(await prompt(messageId), "completed");
    }
    assert.deepEqual(usageStore.summary().rows, [{
      providerId: "opencode", modelId: "hy4",
      inputTokens: 40, cachedInputTokens: 6, outputTokens: 18,
      completedTurns: 3, incompleteTurns: 1,
    }], "explicit usage is attributed each turn while an unchanged snapshot is missing");

    const fourth = prompt("four");
    await refreshStarted.promise;
    const tallied = [{
      providerId: "opencode", modelId: "hy4",
      inputTokens: 60, cachedInputTokens: 9, outputTokens: 27,
      completedTurns: 4, incompleteTurns: 1,
    }];
    assert.deepEqual(usageStore.summary().rows, tallied, "the completed backend is tallied before its refresh settles");
    const interrupted = connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
    releaseRefresh.resolve();
    await interrupted;
    assert.equal(await fourth, "canceled");
    assert.deepEqual(usageStore.summary().rows, tallied, "a canceled parent does not drop or duplicate the backend tally");
  } finally {
    releaseRefresh.resolve();
    await connection.close();
    usageStore.close();
  }
});

async function setupKeepSessionHarness(t: TestContext, options: {
  name: string;
  mode?: string;
  thinking?: string;
  options?: Record<string, unknown>;
  controls?: {
    options?: Record<string, unknown>;
    controls?: unknown[];
    thinkingOptions?: { id: string; label: string }[];
    defaultThinking?: string;
    modes?: { id: string; label: string }[];
    defaultMode?: string;
  };
  runtime?: {
    modeId?: string | null;
    thinkingOptionId?: string | null;
    status?: string | null;
    archived?: boolean;
    lastUsage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | null;
  };
  stopBackendAgent?: (id: string) => Promise<void> | void;
  setBackendMode?: (id: string, mode: string) => Promise<void> | void;
  setBackendThinking?: (id: string, thinking: string) => Promise<void> | void;
  send?: (ctx: { worker: any; turnId: string; sendCount: number; text: string; emit: (event: any) => void }) => Promise<void> | void;
  usageStore?: ReturnType<typeof createUsageStore>;
  presets?: any[];
}) {
  const home = await mkdtemp(join(tmpdir(), `cheapskate-${options.name}-`));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const ownerId = `owner-${options.name}`;
  const archived: string[] = [];
  const stopCalls: string[] = [];
  const launches: string[] = [];
  const sends: string[] = [];
  const modeCalls: Array<{ id: string; mode: string }> = [];
  const thinkingCalls: Array<{ id: string; thinking: string }> = [];
  const optionCalls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const owner = {
    agent: { workspaceId: "workspace", metadata: {} },
    refresh: async () => owner,
    setMetadata: async () => {},
    timeline: { append: async () => {}, refetch: async () => ({ epoch: "e", hasOlder: false, entries: [
      { seqStart: 1, item: { type: "user_message", text: "first", clientMessageId: "msg1" } },
    ] }) },
  };
  type BackendEvent = { event: { type: string; turnId?: string; item?: unknown; usage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number } } };
  let listener: (value: BackendEvent) => void = () => {};
  let sendCount = 0;
  const sendWaiters: Array<() => void> = [];
  const waitForSend = async (count = 1) => {
    while (sendCount < count) await new Promise<void>((resolve) => sendWaiters.push(resolve));
  };
  const makeWorker = (id: string, config?: { modeId?: string; thinkingOptionId?: string | null; options?: Record<string, unknown> }) => {
    const thinkingOverride = options.runtime && "thinkingOptionId" in options.runtime ? options.runtime.thinkingOptionId : undefined;
    const modeOverride = options.runtime && "modeId" in options.runtime ? options.runtime.modeId : undefined;
    const worker: any = {
      id,
      status: options.runtime?.status ?? "idle",
      archivedAt: options.runtime?.archived ? "x" : undefined,
      runtimeInfo: {
        // config (what the provider asked for) wins over a mode override so a freshly
        // created worker reports the mode it was created with.
        modeId: config?.modeId ?? (modeOverride === undefined ? "build" : modeOverride),
        // An explicit null override means "provider does not report thinking" and must stick.
        thinkingOptionId: thinkingOverride === null
          ? null
          : (config && "thinkingOptionId" in config ? config.thinkingOptionId : (thinkingOverride === undefined ? (options.thinking ?? "low") : thinkingOverride)),
      },
      options: { ...(config?.options ?? options.options ?? { auto_accept: false }) },
      lastUsage: options.runtime?.lastUsage === undefined ? null : options.runtime.lastUsage,
      refresh: async () => ({ agent: worker, project: null }),
      archive: async () => { archived.push(worker.id); },
      timeline: { subscribe: (cb: typeof listener) => { listener = cb; return Object.assign(() => {}, { ready: Promise.resolve() }); } },
      send: async (text: string) => {
        sendCount++; sends.push(text);
        const waiters = sendWaiters.splice(0);
        for (const resolve of waiters) resolve();
        const turnId = `t${sendCount}`;
        if (options.send) return options.send({ worker, turnId, sendCount, text, emit: (event) => listener({ event }) });
        listener({ event: { type: "turn_started", turnId } });
        listener({ event: { type: "timeline", turnId, item: { type: "assistant_message", text: "ok", messageId: "m" + sendCount } } });
        listener({ event: { type: "turn_completed", turnId } });
        return;
      },
      setOptions: async (patch: Record<string, unknown>) => { optionCalls.push({ id: worker.id, patch }); Object.assign(worker.options, patch); },
    };
    return worker;
  };
  const workers = new Map<string, any>();
  const controls = options.controls ?? {};
  const paseo = {
    agents: { ref: (id: string) => id === ownerId ? owner : workers.get(id) ?? { refresh: async () => null } },
    config: { get: async () => ({ config: {} }) },
    providers: {
      listModels: async () => ({ models: [{ id: "m", label: "M", thinkingOptions: controls.thinkingOptions ?? [{ id: "low", label: "Low" }, { id: "high", label: "High" }], defaultThinkingOptionId: controls.defaultThinking ?? "low" }, { id: "m1", label: "M1" }, { id: "m2", label: "M2" }] }),
      listModes: async () => ({ modes: controls.modes ?? [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }] }),
      listControls: async () => ({ options: controls.options ?? { auto_accept: false, permission: "ask" }, controls: controls.controls ?? [{ type: "toggle", key: "auto_accept", label: "Auto-accept", defaultValue: false }] }),
      snapshot: async () => ({ entries: [{ provider: "opencode", defaultModeId: controls.defaultMode ?? "build" }] }),
    },
    workspaces: { ref: () => ({ agents: { create: async ({ agentId, config }: { agentId: string; config: any }) => {
      launches.push(agentId);
      const w = makeWorker(agentId, config);
      workers.set(agentId, w);
      return w;
    } } }) },
  } as unknown as PaseoApi;

  const provider = createProvider({
    getPaseo: () => paseo,
    usage: options.usageStore,
    stopBackendAgent: async (id: string) => {
      stopCalls.push(id);
      if (options.stopBackendAgent) return options.stopBackendAgent(id);
    },
    setBackendMode: async (id: string, mode: string) => {
      modeCalls.push({ id, mode });
      if (options.setBackendMode) return options.setBackendMode(id, mode);
      for (const w of workers.values()) w.runtimeInfo.modeId = mode;
    },
    setBackendThinking: async (id: string, thinking: string) => {
      thinkingCalls.push({ id, thinking });
      if (options.setBackendThinking) return options.setBackendThinking(id, thinking);
      for (const w of workers.values()) w.runtimeInfo.thinkingOptionId = thinking;
    },
    getPresets: async () => options.presets ?? [{
      id: "cheapskate", name: "Cheapskate", chain: "opencode/m", billing: "free-only",
      costs: { "opencode/m": "free" }, overload: false, autoReturn: false,
    }],
  });
  const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
  const events: ProviderEvent[] = [];
  let pending = Promise.withResolvers<Extract<ProviderEvent, { type: "session.turn" }>>();
  connection.onEvent((event) => {
    events.push(event);
    if (event.type === "session.turn" && event.state !== "started") { pending.resolve(event); pending = Promise.withResolvers(); }
  });
  await connection.send({
    type: "session.open", requestId: "open", sessionId: "session", history: "skip",
    config: { cwd: home, env: { [ownerEnvKey]: ownerId }, mcpServers: {}, model: (options.presets?.[0]?.id ?? "cheapskate"), mode: options.mode ?? "build", thinkingOption: options.thinking ?? "low", persist: true, settings: {}, providerOptions: options.options ?? { auto_accept: false } },
  });
  const prompt = async (id: string, text = id) => {
    const turn = pending.promise;
    await connection.send({ type: "session.prompt", sessionId: "session", prompt: { clientMessageId: id, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } } });
    return turn;
  };
  const interrupt = () => connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
  const configure = (changes: any) => connection.send({ type: "session.configure", requestId: "cfg", sessionId: "session", changes });
  const waitForTurn = () => pending.promise;
  const worker = () => [...workers.values()][0];
  return { connection, events, archived, stopCalls, launches, sends, modeCalls, thinkingCalls, optionCalls, prompt, interrupt, configure, waitForTurn, waitForSend, worker, ownerId };
}

test("stop after output keeps the worker and reuses the native session", { timeout: 5000 }, async (t) => {
  const usageStore = createUsageStore();
  t.after(() => usageStore.close());
  const h = await setupKeepSessionHarness(t, {
    name: "stop-keep",
    options: { auto_accept: true },
    runtime: { lastUsage: { inputTokens: 99, cachedInputTokens: 1, outputTokens: 2 }, status: "running" },
    usageStore,
    send: async ({ turnId, sendCount, emit }) => {
      emit({ type: "turn_started", turnId });
      if (sendCount === 1) {
        emit({ type: "timeline", turnId, item: { type: "assistant_message", text: "partial", messageId: "m1" } });
        return; // interrupt aborts runBackend
      }
      // Second turn reports no usage and the agent's lastUsage is unchanged.
      emit({ type: "timeline", turnId, item: { type: "assistant_message", text: "done", messageId: "m2" } });
      emit({ type: "turn_completed", turnId });
      return;
    },
  });
  try {
    const turnPromise = h.waitForTurn();
    const sendPromise = h.connection.send({ type: "session.prompt", sessionId: "session", prompt: { clientMessageId: "msg1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "first" }] } } });
    await h.waitForSend(1);
    h.worker().refresh = async () => { h.worker().status = "idle"; return { agent: h.worker(), project: null }; };
    await h.interrupt();
    const outcome = await turnPromise;
    await sendPromise;
    assert.equal(outcome.state, "canceled");
    const workerId = h.launches[0];
    assert.ok(workerId);
    assert.deepEqual(h.stopCalls, [workerId]);
    assert.deepEqual(h.archived, []);
    assert.equal(h.launches.length, 1);
    assert.deepEqual(h.sends, ["first"]);

    const outcome2 = await h.prompt("msg2", "second");
    assert.equal(outcome2.state, "completed");
    assert.deepEqual(h.launches, [workerId], "no new agent created");
    assert.deepEqual(h.sends, ["first", "second"]);
    // The stopped turn was canceled before completion so it recorded no usage.
    // The later turn reported no usage and the worker snapshot was unchanged, so the
    // stale 99/1/2 snapshot must NOT be credited again; it is counted as missing.
    assert.deepEqual(usageStore.summary().rows, [{
      providerId: "opencode", modelId: "m", inputTokens: null, cachedInputTokens: null, outputTokens: null, completedTurns: 1, incompleteTurns: 1,
    }]);
  } finally {
    await h.connection.close();
  }
});

test("stop before output archives and hands off on the next turn", { timeout: 5000 }, async (t) => {
  const h = await setupKeepSessionHarness(t, {
    name: "stop-noout",
    options: {},
    send: async ({ turnId, sendCount, emit }) => {
      emit({ type: "turn_started", turnId });
      if (sendCount === 1) return; // no output, interrupted
      emit({ type: "timeline", turnId, item: { type: "assistant_message", text: "ok", messageId: "m2" } });
      emit({ type: "turn_completed", turnId });
      return;
    },
  });
  try {
    const turnPromise = h.waitForTurn();
    const sendPromise = h.connection.send({ type: "session.prompt", sessionId: "session", prompt: { clientMessageId: "msg1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "first" }] } } });
    await h.waitForSend(1);
    await h.interrupt();
    const outcome = await turnPromise;
    await sendPromise;
    assert.equal(outcome.state, "canceled");
    assert.deepEqual(h.stopCalls, [], "no stop when no meaningful output");
    assert.equal(h.archived.length, 1);
    const workerId = h.launches[0];
    assert.ok(workerId);
    assert.equal(h.launches.length, 1);

    const outcome2 = await h.prompt("msg2", "second");
    assert.equal(outcome2.state, "completed");
    assert.equal(h.launches.length, 2, "new agent created");
    assert.notEqual(h.launches[1], workerId);
    assert.match(h.sends[1], /<recent_conversation>/, "handoff included");
    assert.match(h.sends[1], /second$/);
  } finally {
    await h.connection.close();
  }
});

test("stop dependency throws or status not idle after stop archives the worker", { timeout: 5000 }, async (t) => {
  for (const scenario of ["throws", "running"] as const) {
    await t.test(scenario, async (t) => {
      const h = await setupKeepSessionHarness(t, {
        name: `stop-${scenario}`,
        options: {},
        runtime: { status: scenario === "running" ? "running" : "idle" },
        stopBackendAgent: async () => { if (scenario === "throws") throw new Error("stop failed"); },
        send: async ({ turnId, sendCount, emit }) => {
          emit({ type: "turn_started", turnId });
          if (sendCount === 1) {
            emit({ type: "timeline", turnId, item: { type: "assistant_message", text: "partial", messageId: "m1" } });
            return;
          }
          emit({ type: "timeline", turnId, item: { type: "assistant_message", text: "ok", messageId: "m2" } });
          emit({ type: "turn_completed", turnId });
          return;
        },
      });
      try {
        const turnPromise = h.waitForTurn();
        const sendPromise = h.connection.send({ type: "session.prompt", sessionId: "session", prompt: { clientMessageId: "msg1", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "first" }] } } });
        await h.waitForSend(1);
        if (scenario === "running") h.worker().refresh = async () => ({ agent: h.worker(), project: null });
        await h.interrupt();
        const outcome = await turnPromise;
        await sendPromise;
        assert.equal(outcome.state, "canceled");
        assert.equal(h.archived.length, 1);
        const outcome2 = await h.prompt("msg2", "second");
        assert.equal(outcome2.state, "completed");
        assert.equal(h.launches.length, 2, "new agent after unsafe stop");
        assert.match(h.sends[1], /<recent_conversation>/);
      } finally {
        await h.connection.close();
      }
    });
  }
});

test("in-place settings update keeps worker and avoids handoff", { timeout: 5000 }, async (t) => {
  const order: string[] = [];
  const h = await setupKeepSessionHarness(t, {
    name: "inplace",
    options: { auto_accept: true, permission: "ask" },
    thinking: "low",
    runtime: { modeId: "build", thinkingOptionId: "low" },
    setBackendMode: async (_id, mode) => { order.push("mode"); h.worker().runtimeInfo.modeId = mode; },
    setBackendThinking: async (_id, thinking) => { order.push("thinking"); h.worker().runtimeInfo.thinkingOptionId = thinking; },
  });
  try {
    const out1 = await h.prompt("msg1", "first");
    assert.equal(out1.state, "completed");
    const workerId = h.launches[0];
    assert.ok(workerId);
    const w = h.worker();
    const orig = w.setOptions.bind(w);
    w.setOptions = async (patch: Record<string, unknown>) => { order.push("options"); return orig(patch); };

    // Leaving OpenCode's build mode turns auto_accept off.
    await h.configure({ mode: "plan", thinkingOption: "high" });
    const out2 = await h.prompt("msg2", "second");
    assert.equal(out2.state, "completed");
    assert.deepEqual(h.launches, [workerId], "reused worker");
    assert.deepEqual(h.archived, []);
    assert.deepEqual(h.optionCalls, [{ id: workerId, patch: { auto_accept: false } }]);
    assert.deepEqual(h.modeCalls, [{ id: workerId, mode: "plan" }]);
    assert.deepEqual(h.thinkingCalls, [{ id: workerId, thinking: "high" }]);
    assert.deepEqual(order, ["options", "mode", "thinking"], "options applied before mode and thinking");
    assert.deepEqual(h.sends, ["first", "second"]);
    assert.doesNotMatch(h.sends[1], /<recent_conversation>/);
  } finally {
    await h.connection.close();
  }
});

test("in-place update failure or verification mismatch archives and starts fresh", { timeout: 5000 }, async (t) => {
  for (const scenario of ["throws", "mismatch"] as const) {
    await t.test(scenario, async (t) => {
      const h = await setupKeepSessionHarness(t, {
        name: `inplace-${scenario}`,
        options: { auto_accept: false },
        thinking: "low",
        runtime: { modeId: "build", thinkingOptionId: "low" },
        setBackendMode: async (_id, _mode) => {
          if (scenario === "throws") throw new Error("boom");
          // mismatch: leave runtime reporting build
          const worker = h.worker();
          worker.runtimeInfo.modeId = "build";
        },
      });
      try {
        await h.prompt("msg1", "first");
        await h.configure({ mode: "plan" });
        const out2 = await h.prompt("msg2", "second");
        assert.equal(out2.state, "completed");
        assert.equal(h.archived.length, 1);
        assert.equal(h.launches.length, 2);
        assert.match(h.sends[1], /<recent_conversation>/);
      } finally {
        await h.connection.close();
      }
    });
  }
});

test("interrupt during in-place verification archives worker and hands off", { timeout: 5000 }, async (t) => {
  const refreshStarted = Promise.withResolvers<void>();
  const releaseRefresh = Promise.withResolvers<void>();
  const h = await setupKeepSessionHarness(t, {
    name: "interrupt-inplace-verify",
    options: { auto_accept: false },
    thinking: "low",
    runtime: { modeId: "build", thinkingOptionId: "low" },
    setBackendThinking: async (_id, thinking) => {
      const w = h.worker();
      w.runtimeInfo.thinkingOptionId = thinking;
      w.refresh = async () => {
        refreshStarted.resolve();
        await releaseRefresh.promise;
        return { agent: w, project: null };
      };
    },
  });
  try {
    const out1 = await h.prompt("msg1", "first");
    assert.equal(out1.state, "completed");
    const firstWorker = h.launches[0];
    assert.ok(firstWorker);

    await h.configure({ thinkingOption: "high" });

    const turn2 = h.waitForTurn();
    const send2 = h.connection.send({
      type: "session.prompt", sessionId: "session",
      prompt: { clientMessageId: "msg2", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "second" }] } },
    });
    await refreshStarted.promise;
    const interruptPromise = h.interrupt();
    releaseRefresh.resolve();
    await interruptPromise;
    const out2 = await turn2;
    await send2;

    assert.equal(out2.state, "canceled");
    assert.deepEqual(h.archived, [firstWorker]);
    assert.deepEqual(h.sends, ["first"], "msg2 must not be sent to the kept worker");

    const out3 = await h.prompt("msg3", "third");
    assert.equal(out3.state, "completed");
    assert.equal(h.launches.length, 2);
    assert.notEqual(h.launches[1], firstWorker);
    assert.match(h.sends[1], /<recent_conversation>/);
    assert.match(h.sends[1], /third$/);
  } finally {
    releaseRefresh.resolve();
    await h.connection.close();
  }
});

test("removed option between turns archives instead of guessing reset", { timeout: 5000 }, async (t) => {
  const h = await setupKeepSessionHarness(t, {
    name: "removed-opt",
    options: { auto_accept: true, custom_flag: "on" },
    controls: { options: { auto_accept: false }, controls: [{ type: "toggle", key: "auto_accept", label: "Auto-accept", defaultValue: false }] },
    runtime: { modeId: "build", thinkingOptionId: "low" },
  });
  try {
    await h.prompt("msg1", "first");
    // Remove an option key that has no default in controls (custom_flag).
    await h.configure({ providerOptions: { custom_flag: null } });
    const out2 = await h.prompt("msg2", "second");
    assert.equal(out2.state, "completed");
    assert.deepEqual(h.optionCalls, [], "setOptions must not be called for removed key");
    assert.equal(h.archived.length, 1);
    assert.equal(h.launches.length, 2);
    assert.match(h.sends[1], /<recent_conversation>/);
  } finally {
    await h.connection.close();
  }
});

test("in-place update keeps session when thinking is not reported", { timeout: 5000 }, async (t) => {
  const h = await setupKeepSessionHarness(t, {
    name: "inplace-null-thinking",
    options: { auto_accept: false },
    thinking: "low",
    runtime: { modeId: "build", thinkingOptionId: null },
    setBackendThinking: async () => { /* provider does not report thinking; leave null */ },
  });
  try {
    await h.prompt("msg1", "first");
    await h.configure({ thinkingOption: "high" });
    const out2 = await h.prompt("msg2", "second");
    assert.equal(out2.state, "completed");
    assert.deepEqual(h.archived, []);
    assert.equal(h.launches.length, 1);
    const workerId = h.launches[0];
    assert.deepEqual(h.thinkingCalls, [{ id: workerId, thinking: "high" }]);
    assert.doesNotMatch(h.sends[1], /<recent_conversation>/);
  } finally {
    await h.connection.close();
  }
});

test("changing backend or chain still archives the worker", { timeout: 5000 }, async (t) => {
  const h = await setupKeepSessionHarness(t, {
    name: "change-backend",
    options: {},
    thinking: "low",
    runtime: { modeId: "build", thinkingOptionId: "low" },
    presets: [
      { id: "a", name: "A", chain: "opencode/m1", billing: "free-only", costs: { "opencode/m1": "free" }, overload: false, autoReturn: false },
      { id: "b", name: "B", chain: "opencode/m2", billing: "free-only", costs: { "opencode/m2": "free" }, overload: false, autoReturn: false },
    ],
  });
  try {
    const out1 = await h.prompt("msg1", "first");
    assert.equal(out1.state, "completed");
    const firstWorker = h.launches[0];
    assert.ok(firstWorker);

    await h.configure({ model: "b" });
    const out2 = await h.prompt("msg2", "second");
    assert.equal(out2.state, "completed");
    assert.deepEqual(h.archived, [firstWorker]);
    assert.equal(h.launches.length, 2);
    assert.notEqual(h.launches[1], firstWorker);
    assert.match(h.sends[1], /<recent_conversation>/);
  } finally {
    await h.connection.close();
  }
});

type SteerBackendEvent = { event:
  | { type: "turn_started" | "turn_completed" | "turn_canceled"; turnId: string }
  | { type: "turn_failed"; turnId: string; error: string; code?: string; diagnostic?: string }
  | { type: "subscription_restored" } };

async function startSteerSession(t: TestContext, options: {
  chain: string;
  mode?: string;
  mappings?: { source: string; sourceMode: string; destination: string; destinationMode: string }[];
  timeline?: { append?: (...args: unknown[]) => Promise<void> | void; refetch?: () => Promise<unknown> };
}) {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-steer-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const ownerId = "owner-steer";
  const owner = {
    agent: { workspaceId: "workspace", metadata: {} as Record<string, unknown> },
    refresh: async () => owner,
    setMetadata: async (patch: Record<string, unknown>) => { Object.assign(owner.agent.metadata, patch); },
    timeline: { append: async () => {}, refetch: async () => ({ entries: [], hasOlder: false, startCursor: null }), ...(options.timeline ?? {}) },
  };
  const sends: Array<{ provider: string; text: string; options?: unknown }> = [];
  const listeners = new Map<string, (value: SteerBackendEvent) => void>();
  const started = new Map<string, string[]>();
  const turnCounts = new Map<string, number>();
  const deferredSends = new Map<string, PromiseWithResolvers<void>>();
  const sendGates = new Map<string, PromiseWithResolvers<void>>();
  const steerFailures = new Map<string, Error>();
  const created: Array<{ provider: string; id: string }> = [];
  const archived: string[] = [];
  let createGate: PromiseWithResolvers<void> | undefined;
  let createBlocked = false;

  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 4000;
    while (!predicate()) {
      if (t.signal.aborted) throw new Error("test aborted");
      if (Date.now() > deadline) throw new Error("waitFor timeout");
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  };
  const pushStarted = (provider: string, turnId: string) => {
    const queue = started.get(provider) ?? [];
    queue.push(turnId);
    started.set(provider, queue);
  };

  const makeAgent = (provider: string, id: string, modeId: string) => {
    const agent = {
      id,
      runtimeInfo: { modeId, sessionId: `ses_${provider.replaceAll("/", "_")}` },
      options: {} as Record<string, unknown>,
      controls: [] as unknown[],
      lastUsage: undefined as unknown,
      refresh: async () => ({ agent: { status: "idle", runtimeInfo: { sessionId: `ses_${provider.replaceAll("/", "_")}` }, cwd: home } }),
      archive: async () => { archived.push(id); },
      timeline: { subscribe: (cb: (value: SteerBackendEvent) => void) => { listeners.set(provider, cb); return Object.assign(() => {}, { ready: Promise.resolve() }); } },
      send: async (text: string, sendOptions?: unknown) => {
        const gate = sendGates.get(provider);
        if (gate) { sendGates.delete(provider); await gate.promise; }
        sends.push({ provider, text, options: sendOptions });
        const behavior = (sendOptions as { activeTurnBehavior?: string } | undefined)?.activeTurnBehavior;
        if (behavior === "steer") {
          const deferred = deferredSends.get(provider);
          if (deferred) { deferredSends.delete(provider); await deferred.promise; }
          const failure = steerFailures.get(provider);
          if (failure) { steerFailures.delete(provider); throw failure; }
          return {};
        }
        const n = (turnCounts.get(provider) ?? 0) + 1;
        turnCounts.set(provider, n);
        const turnId = `${id}-${n}`;
        listeners.get(provider)?.({ event: { type: "turn_started", turnId } });
        pushStarted(provider, turnId);
        return {};
      },
      setOptions: async (patch: Record<string, unknown>) => { Object.assign(agent.options, patch); },
    };
    return agent;
  };

  const agents = new Map<string, ReturnType<typeof makeAgent>>();
  const paseo = {
    agents: { ref: (id: string) => id === ownerId ? owner : [...agents.values()].find((a) => a.id === id) ?? { refresh: async () => null, archive: async () => {} } },
    config: { get: async () => ({ config: {} }) },
    providers: {
      listModels: async () => ({ models: [{ id: "default", label: "M" }, { id: "gpt", label: "M" }, { id: "local", label: "M" }, { id: "backup", label: "M" }] }),
      listModes: async (provider: string) => ({ modes: provider === "cursor" ? [{ id: "agent", label: "Agent" }, { id: "plan", label: "Plan" }] : [{ id: "build", label: "Build" }, { id: "auto", label: "Auto" }] }),
      listControls: async () => ({ options: {} }),
      snapshot: async () => ({ entries: [] }),
    },
    workspaces: { ref: () => ({ agents: { create: async ({ agentId, config }: { agentId: string; config: { provider: string; modeId?: string } }) => {
      if (createGate) { const gate = createGate; createGate = undefined; createBlocked = true; await gate.promise; createBlocked = false; }
      const agent = makeAgent(config.provider, agentId, config.modeId ?? "build");
      agents.set(config.provider, agent);
      created.push({ provider: config.provider, id: agentId });
      return agent;
    } } }) },
  } as unknown as PaseoApi;

  const provider = createProvider({
    getPaseo: () => paseo,
    getPresets: async () => [{ id: "cheapskate", name: "Cheapskate", ...chainSettings.parse({ chain: options.chain, ...(options.mappings ? { mappings: options.mappings } : {}) }) }],
  });
  const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
  const events: ProviderEvent[] = [];
  let finished = Promise.withResolvers<Extract<ProviderEvent, { type: "session.turn" } & { state: string }>>();
  connection.onEvent((event) => {
    events.push(event);
    if (event.type === "session.turn" && event.state !== "started") finished.resolve(event as Extract<ProviderEvent, { type: "session.turn" } & { state: string }>);
  });
  await connection.send({
    type: "session.open", requestId: "open", sessionId: "session", history: "skip",
    config: { cwd: home, env: { [ownerEnvKey]: ownerId }, mcpServers: {}, model: "cheapskate", mode: options.mode ?? "build", persist: true, settings: {}, providerOptions: {} },
  });

  const waitStarted = async (providerName: string) => {
    await waitFor(() => (started.get(providerName)?.length ?? 0) > 0);
    return started.get(providerName)!.shift()!;
  };
  const emit = (providerName: string, event: SteerBackendEvent["event"]) => {
    const listener = listeners.get(providerName);
    if (!listener) throw new Error(`no listener for ${providerName}`);
    listener({ event });
  };

  return {
    home, ownerId, sends, events, connection, created, archived, paseo,
    prompt: (clientMessageId: string, text: string, delivery: "auto" | "steer" = "auto") => connection.send({
      type: "session.prompt", sessionId: "session",
      prompt: { clientMessageId, delivery, input: { type: "message", content: [{ type: "text", text }] } },
    }),
    waitStarted,
    waitFor,
    emit,
    deferSteer: (providerName: string) => { const d = Promise.withResolvers<void>(); deferredSends.set(providerName, d); return d; },
    holdCreate: () => { const d = Promise.withResolvers<void>(); createGate = d; createBlocked = false; return d; },
    wasCreateBlocked: () => createBlocked,
    holdNextSend: (providerName: string) => { const d = Promise.withResolvers<void>(); sendGates.set(providerName, d); return d; },
    failSteer: (providerName: string, error: Error) => { steerFailures.set(providerName, error); },
    finished: () => finished.promise,
    resetFinished: () => { finished = Promise.withResolvers(); },
  };
}

test("an OpenCode steer reaches the running agent and completes once", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "opencode/gpt" });
  try {
    await s.prompt("m1", "first");
    const backendTurnId = await s.waitStarted("opencode/gpt");
    const promptResult = s.events.find((event): event is Extract<ProviderEvent, { type: "session.prompt_result" }> =>
      event.type === "session.prompt_result" && event.clientMessageId === "m1");
    assert.ok(promptResult && promptResult.result.type === "turn");
    const turnId = promptResult.result.type === "turn" ? promptResult.result.turnId : "";
    await s.prompt("m2", "second", "steer");
    await s.waitFor(() => s.sends.length >= 2);
    assert.equal(s.sends[1]?.text, "second");
    assert.deepEqual((s.sends[1]?.options as { activeTurnBehavior?: string })?.activeTurnBehavior, "steer");
    const steerResult = s.events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "m2");
    assert.deepEqual(steerResult && "result" in steerResult ? steerResult.result : undefined, { type: "steer", turnId });
    s.emit("opencode/gpt", { type: "turn_completed", turnId: backendTurnId });
    const outcome = await s.finished();
    assert.equal(outcome.state, "completed");
    assert.equal(s.sends.length, 2, "steered message must not be resent at end");
    assert.equal(s.events.filter((event) => event.type === "session.turn" && event.state === "completed").length, 1);
  } finally {
    await s.connection.close();
  }
});

test("a non-steerable backend holds mid-turn messages and sends them in order as one follow-up", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "cursor/default", mode: "agent" });
  try {
    await s.prompt("m1", "first");
    const turnId = await s.waitStarted("cursor/default");
    await s.prompt("m2", "second", "steer");
    await s.prompt("m3", "third", "steer");
    await s.waitFor(() => s.events.some((event) => event.type === "session.notice" && "notice" in event && event.notice.title.includes("when it finishes")));
    assert.deepEqual(s.sends.map((send) => send.text), ["first"], "held messages must not be sent while Cursor runs");
    s.emit("cursor/default", { type: "turn_completed", turnId });
    const turnId2 = await s.waitStarted("cursor/default");
    assert.deepEqual(s.sends.map((send) => send.text), ["first", "second\n\nthird"]);
    s.emit("cursor/default", { type: "turn_completed", turnId: turnId2 });
    const outcome = await s.finished();
    assert.equal(outcome.state, "completed");
    assert.equal(s.events.filter((event) => event.type === "session.turn" && event.state === "completed").length, 1);
  } finally {
    await s.connection.close();
  }
});

test("Stop during a running prompt with no steered messages leaves held empty and does not repeat stopped text", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "opencode/gpt" });
  try {
    await s.prompt("m1", "first");
    await s.waitStarted("opencode/gpt");
    await s.connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
    const stopped = await s.finished();
    assert.equal(stopped.state, "canceled");
    s.resetFinished();
    await s.prompt("m2", "second");
    const turnId2 = await s.waitStarted("opencode/gpt");
    const secondSend = s.sends.find((send) => send.text.includes("second"));
    assert.ok(secondSend);
    const latest = secondSend.text.includes("Latest user message:") ? secondSend.text.split("Latest user message:").at(-1)! : secondSend.text;
    assert.equal(latest.includes("first"), false, "stopped prompt text must not be repeated in next prompt latest-message part");
    assert.equal(s.sends.filter((send) => send.text === "first").length, 1);
    s.emit("opencode/gpt", { type: "turn_completed", turnId: turnId2 });
    assert.equal((await s.finished()).state, "completed");
  } finally {
    await s.connection.close();
  }
});

test("a disconnect while a steer send is pending settles the turn", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "opencode/gpt" });
  try {
    await s.prompt("m1", "first");
    await s.waitStarted("opencode/gpt");
    const deferred = s.deferSteer("opencode/gpt");
    const steer = s.prompt("m2", "second", "steer");
    await s.waitFor(() => s.sends.length >= 2);
    s.emit("opencode/gpt", { type: "subscription_restored" });
    deferred.resolve();
    await steer;
    const outcome = await s.finished();
    assert.equal(outcome.state, "failed");
    if (outcome.state === "failed") {
      assert.match(outcome.error?.message ?? "", /lost the backend timeline|delivery could not be confirmed|before delivery/i);
    }
  } finally {
    await s.connection.close();
  }
});

test("fallback after held steer keeps instruction once and excludes it from transcript", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, {
    chain: "cursor/default\nopencode/gpt",
    mode: "agent",
    mappings: [{ source: "cursor", sourceMode: "agent", destination: "opencode", destinationMode: "build" }],
  });
  try {
    await s.prompt("m1", "first");
    const cursorTurn = await s.waitStarted("cursor/default");
    await s.prompt("m2", "held", "steer");
    await s.waitFor(() => s.events.some((event) => event.type === "session.notice" && "notice" in event && event.notice.title.includes("when it finishes")));
    s.emit("cursor/default", { type: "turn_failed", turnId: cursorTurn, error: "Rate limited", code: "429" });
    const backupTurn = await s.waitStarted("opencode/gpt");
    const backupSend = [...s.sends].reverse().find((send) => send.provider === "opencode/gpt");
    assert.ok(backupSend);
    const text = backupSend.text;
    const latest = text.includes("Latest user message:") ? text.split("Latest user message:").at(-1)! : text;
    assert.equal(latest.match(/first/g)?.length, 1);
    assert.equal(latest.match(/held/g)?.length, 1);
    assert.match(latest, /first[\s\S]*held/);
    const transcript = text.includes("<recent_conversation>") ? text.split("<recent_conversation>")[1]?.split("</recent_conversation>")[0] ?? "" : "";
    assert.equal(transcript.includes("held"), false);
    s.emit("opencode/gpt", { type: "turn_completed", turnId: backupTurn });
    assert.equal((await s.finished()).state, "completed");
  } finally {
    await s.connection.close();
  }
});

test("fallback after delivered steer does not duplicate the steered instruction", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "opencode/local\nopencode/backup" });
  try {
    await s.prompt("m1", "first");
    const localTurn = await s.waitStarted("opencode/local");
    await s.prompt("m2", "steered", "steer");
    await s.waitFor(() => s.sends.length >= 2);
    s.emit("opencode/local", { type: "turn_failed", turnId: localTurn, error: "Rate limited", code: "429" });
    const backupTurn = await s.waitStarted("opencode/backup");
    const backupSend = [...s.sends].reverse().find((send) => send.provider === "opencode/backup");
    assert.ok(backupSend);
    const text = backupSend.text;
    const latest = text.includes("Latest user message:") ? text.split("Latest user message:").at(-1)! : text;
    assert.equal(latest.match(/first/g)?.length, 1);
    assert.equal(latest.match(/steered/g)?.length, 1);
    assert.match(latest, /first[\s\S]*steered/);
    const transcript = text.includes("<recent_conversation>") ? text.split("<recent_conversation>")[1]?.split("</recent_conversation>")[0] ?? "" : "";
    assert.equal(transcript.includes("steered"), false);
    s.emit("opencode/backup", { type: "turn_completed", turnId: backupTurn });
    assert.equal((await s.finished()).state, "completed");
  } finally {
    await s.connection.close();
  }
});

test("a definite steer failure falls back to holding the message", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "opencode/gpt" });
  try {
    await s.prompt("m1", "first");
    const turnId = await s.waitStarted("opencode/gpt");
    s.failSteer("opencode/gpt", new Error("nope"));
    await s.prompt("m2", "second", "steer");
    await s.waitFor(() => s.sends.length >= 3 && s.events.some((event) => event.type === "session.notice" && "notice" in event && event.notice.title.includes("when it finishes")));
    assert.deepEqual(s.sends.map((send) => send.text), ["first", "second", "second"]);
    assert.equal((s.sends[1]?.options as { activeTurnBehavior?: string } | undefined)?.activeTurnBehavior, "steer");
    assert.notEqual((s.sends[2]?.options as { activeTurnBehavior?: string } | undefined)?.activeTurnBehavior, "steer");
    s.emit("opencode/gpt", { type: "turn_completed", turnId });
    const turnId2 = await s.waitStarted("opencode/gpt");
    s.emit("opencode/gpt", { type: "turn_completed", turnId: turnId2 });
    assert.equal((await s.finished()).state, "completed");
  } finally {
    await s.connection.close();
  }
});

test("stop with a held message keeps it for the next prompt and after reopen", { timeout: 5000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "cheapskate-reopen-"));
  const previousHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const ownerId = "owner-reopen";
  const make = async (sessionId: string) => {
    const owner = {
      agent: { workspaceId: "workspace", metadata: {} as Record<string, unknown> },
      refresh: async () => owner,
      setMetadata: async () => {},
      timeline: { append: async () => {}, refetch: async () => ({ entries: [], hasOlder: false, startCursor: null }) },
    };
    const sends: Array<{ provider: string; text: string; options?: unknown }> = [];
    const listeners = new Map<string, (value: SteerBackendEvent) => void>();
    const started = new Map<string, string[]>();
    const turnCounts = new Map<string, number>();
    const created: Array<{ provider: string; id: string }> = [];
    const waitFor = async (predicate: () => boolean) => {
      while (!predicate()) {
        if (t.signal.aborted) throw new Error("test aborted");
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    };
    const pushStarted = (provider: string, turnId: string) => {
      const queue = started.get(provider) ?? [];
      queue.push(turnId);
      started.set(provider, queue);
    };
    const makeAgent = (provider: string, id: string, modeId: string) => ({
      id,
      runtimeInfo: { modeId, sessionId: `ses_${provider.replaceAll("/", "_")}` },
      options: {} as Record<string, unknown>,
      controls: [] as unknown[],
      lastUsage: undefined as unknown,
      refresh: async () => ({ agent: { status: "idle", runtimeInfo: { sessionId: `ses_${provider.replaceAll("/", "_")}` }, cwd: home } }),
      archive: async () => {},
      timeline: { subscribe: (cb: (value: SteerBackendEvent) => void) => { listeners.set(provider, cb); return Object.assign(() => {}, { ready: Promise.resolve() }); } },
      send: async (text: string, sendOptions?: unknown) => {
        sends.push({ provider, text, options: sendOptions });
        const behavior = (sendOptions as { activeTurnBehavior?: string } | undefined)?.activeTurnBehavior;
        if (behavior === "steer") return {};
        const n = (turnCounts.get(provider) ?? 0) + 1;
        turnCounts.set(provider, n);
        const turnId = `${id}-${n}`;
        listeners.get(provider)?.({ event: { type: "turn_started", turnId } });
        pushStarted(provider, turnId);
        return {};
      },
      setOptions: async () => {},
    });
    const agents = new Map<string, ReturnType<typeof makeAgent>>();
    const paseo = {
      agents: { ref: (id: string) => id === ownerId ? owner : [...agents.values()].find((a) => a.id === id) ?? { refresh: async () => null, archive: async () => {} } },
      config: { get: async () => ({ config: {} }) },
      providers: {
        listModels: async () => ({ models: [{ id: "default", label: "M" }] }),
        listModes: async () => ({ modes: [{ id: "agent", label: "Agent" }, { id: "plan", label: "Plan" }] }),
        listControls: async () => ({ options: {} }),
        snapshot: async () => ({ entries: [] }),
      },
      workspaces: { ref: () => ({ agents: { create: async ({ agentId, config }: { agentId: string; config: { provider: string; modeId?: string } }) => {
        const agent = makeAgent(config.provider, agentId, config.modeId ?? "agent");
        agents.set(config.provider, agent);
        created.push({ provider: config.provider, id: agentId });
        return agent;
      } } }) },
    } as unknown as PaseoApi;
    const provider = createProvider({
      getPaseo: () => paseo,
      getPresets: async () => [{ id: "cheapskate", name: "Cheapskate", ...chainSettings.parse({ chain: "cursor/default" }) }],
    });
    const connection = await provider.connect({ versions: [PROVIDER_PROTOCOL_VERSION], capabilities: [] });
    const events: ProviderEvent[] = [];
    let finished = Promise.withResolvers<Extract<ProviderEvent, { type: "session.turn" } & { state: string }>>();
    connection.onEvent((event) => {
      events.push(event);
      if (event.type === "session.turn" && event.state !== "started") finished.resolve(event as Extract<ProviderEvent, { type: "session.turn" } & { state: string }>);
    });
    await connection.send({
      type: "session.open", requestId: "open", sessionId, history: "skip",
      config: { cwd: home, env: { [ownerEnvKey]: ownerId }, mcpServers: {}, model: "cheapskate", mode: "agent", persist: true, settings: {}, providerOptions: {} },
    });
    return {
      sends, events, connection,
      prompt: (clientMessageId: string, text: string, delivery: "auto" | "steer" = "auto") => connection.send({
        type: "session.prompt", sessionId,
        prompt: { clientMessageId, delivery, input: { type: "message", content: [{ type: "text", text }] } },
      }),
      waitStarted: async (providerName: string) => { await waitFor(() => (started.get(providerName)?.length ?? 0) > 0); return started.get(providerName)!.shift()!; },
      waitFor,
      emit: (providerName: string, event: SteerBackendEvent["event"]) => { const listener = listeners.get(providerName); if (!listener) throw new Error(`no listener for ${providerName}`); listener({ event }); },
      finished: () => finished.promise,
      resetFinished: () => { finished = Promise.withResolvers(); },
    };
  };

  const s = await make("session");
  try {
    await s.prompt("m1", "first");
    const turnId = await s.waitStarted("cursor/default");
    await s.prompt("m2", "held", "steer");
    await s.waitFor(() => s.events.some((event) => event.type === "session.notice" && "notice" in event && event.notice.title.includes("when it finishes")));
    await s.connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
    s.emit("cursor/default", { type: "turn_canceled", turnId });
    const stopped = await s.finished();
    assert.equal(stopped.state, "canceled");
    assert.deepEqual(s.sends.map((send) => send.text), ["first"]);
    await s.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
  } finally {
    await s.connection.close();
  }

  const reopened = await make("session");
  try {
    reopened.resetFinished();
    await reopened.prompt("m3", "third");
    const turnId2 = await reopened.waitStarted("cursor/default");
    const second = reopened.sends.at(-1)?.text ?? "";
    const latest = second.includes("Latest user message:") ? second.split("Latest user message:").at(-1)! : second;
    assert.match(latest, /held[\s\S]*third/);
    assert.equal(latest.match(/held/g)?.length, 1);
    reopened.emit("cursor/default", { type: "turn_completed", turnId: turnId2 });
    assert.equal((await reopened.finished()).state, "completed");
  } finally {
    await reopened.connection.close();
  }
});

test("a steer arriving while finish awaits is sent and the turn stays open", { timeout: 5000 }, async (t) => {
  const appendGate = Promise.withResolvers<void>();
  let appendCalls = 0;
  const s = await startSteerSession(t, {
    chain: "opencode/gpt",
    timeline: { append: async () => { appendCalls++; await appendGate.promise; } },
  });
  try {
    await s.prompt("m1", "first");
    const turnId = await s.waitStarted("opencode/gpt");
    s.emit("opencode/gpt", { type: "turn_completed", turnId });
    await s.waitFor(() => appendCalls > 0);
    await s.prompt("m2", "late", "steer");
    assert.equal(s.sends.filter((send) => send.text === "late").length, 0);
    assert.equal(s.events.some((event) => event.type === "session.turn" && event.state !== "started"), false);
    appendGate.resolve();
    const turnId2 = await s.waitStarted("opencode/gpt");
    s.emit("opencode/gpt", { type: "turn_completed", turnId: turnId2 });
    const outcome = await s.finished();
    assert.equal(outcome.state, "completed");
    assert.deepEqual(s.sends.map((send) => send.text), ["first", "late"]);
  } finally {
    appendGate.resolve();
    await s.connection.close();
  }
});

test("stop before the opening message is sent does not hold the opening text", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "opencode/gpt" });
  try {
    const gate = s.holdCreate();
    const p = s.prompt("m1", "first");
    await s.waitFor(() => s.wasCreateBlocked());
    // Interrupt while worker creation is blocked (opening message not sent).
    await s.connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
    gate.resolve();
    await p;
    const stopped = await s.finished();
    assert.equal(stopped.state, "canceled");
    assert.equal(s.sends.length, 0, "opening message must not be sent after stop");
    await s.waitFor(() => s.created.length === 1);
    await s.waitFor(() => s.archived.includes(s.created[0]!.id));

    s.resetFinished();
    await s.prompt("m2", "second");
    const turnId2 = await s.waitStarted("opencode/gpt");
    const second = s.sends.at(-1)?.text ?? "";
    const latest = second.includes("Latest user message:") ? second.split("Latest user message:").at(-1)! : second;
    assert.equal(latest.includes("first"), false);
    s.emit("opencode/gpt", { type: "turn_completed", turnId: turnId2 });
    assert.equal((await s.finished()).state, "completed");
  } finally {
    await s.connection.close();
  }
});

test("backend completes while a steer send is pending: refresh says idle settles once", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "opencode/gpt" });
  try {
    await s.prompt("m1", "first");
    const turnId = await s.waitStarted("opencode/gpt");
    const deferred = s.deferSteer("opencode/gpt");
    await s.prompt("m2", "second", "steer");
    await s.waitFor(() => s.sends.length >= 2);
    s.emit("opencode/gpt", { type: "turn_completed", turnId });
    deferred.resolve();
    const outcome = await s.finished();
    assert.equal(outcome.state, "completed");
    assert.equal(s.events.filter((event) => event.type === "session.turn" && event.state === "completed").length, 1);
  } finally {
    await s.connection.close();
  }
});

test("backend completes while a steer send is pending: new turn_started keeps turn open", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "opencode/gpt" });
  try {
    await s.prompt("m1", "first");
    const turnId = await s.waitStarted("opencode/gpt");
    const deferred = s.deferSteer("opencode/gpt");
    await s.prompt("m2", "second", "steer");
    await s.waitFor(() => s.sends.length >= 2);
    // Backend reports completed for first turn while steer send is pending.
    s.emit("opencode/gpt", { type: "turn_completed", turnId });
    // New turn starts before the pending steer resolves.
    s.emit("opencode/gpt", { type: "turn_started", turnId: `${s.created[0]!.id}-2` });
    deferred.resolve();
    await s.waitFor(() => s.sends.filter((send) => (send.options as { activeTurnBehavior?: string } | undefined)?.activeTurnBehavior === "steer").length === 1);
    let settled = false;
    void s.finished().then(() => { settled = true; });
    await new Promise<void>((r) => setTimeout(r, 0));
    assert.equal(settled, false, "turn must stay open for the new active turn");
    s.emit("opencode/gpt", { type: "turn_completed", turnId: `${s.created[0]!.id}-2` });
    const outcome = await s.finished();
    assert.equal(outcome.state, "completed");
  } finally {
    await s.connection.close();
  }
});

test("steer with no running turn is rejected", { timeout: 5000 }, async (t) => {
  const s = await startSteerSession(t, { chain: "opencode/gpt" });
  try {
    await s.prompt("m1", "hi", "steer");
    const result = s.events.find((event): event is Extract<ProviderEvent, { type: "session.prompt_result" }> =>
      event.type === "session.prompt_result" && event.clientMessageId === "m1");
    assert.ok(result && result.result.type === "failed");
    if (result?.result.type === "failed") assert.match(result.result.error.message, /running/);
  } finally {
    await s.connection.close();
  }
});
