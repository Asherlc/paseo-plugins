import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { execCommand } from "@getpaseo/plugin/server";
import {
  PROVIDER_PROTOCOL_VERSION,
  negotiateProviderCapabilities,
  type ProviderCatalog,
  type ProviderConfigChanges,
  type ProviderError,
  type ProviderEvent,
  type ProviderInput,
  type ProviderModel,
  type ProviderPrompt,
  type ProviderRegistration,
  type ProviderSessionConfig,
  type ProviderTimelineItem,
  type ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { billingDecision, defaultModel, eligibleBackends, parseChain, primarySelection, providerId, type Preset } from "../shared/settings.ts";
import { activeRoute, activeRouteKey, handledPrimaryKey, primaryRequestKey, quotaResetsKey, type RouteChange } from "../shared/route-status.ts";
import { receiptKind, receiptSchema, type Receipt, type RouteStep } from "../shared/receipt.ts";
import { parseMessage, runBackend, type Message, type PaseoApi } from "./backend.ts";
import { createCheckpoint, type Checkpoint, type WorkerState } from "./checkpoint.ts";
import { closestThinking, isOpenCodeBuildMode, readControls, resolveBackendPermissions, UnlistedModelError, type BackendControls, type Options } from "./controls.ts";
import type { UsageStore } from "./usage.ts";
import { prepareHandoff, rememberHandoff } from "./handoff.ts";
import { classifyFailure, providerResetAt, startingBackend } from "./routing.ts";

export const ownerEnvKey = "CHEAPSKATE_OWNER_AGENT_ID";
const baseModel = { id: defaultModel.id, label: defaultModel.name, isDefault: true };

async function readOpenCodeRateLimit(
  sessionId: string | null | undefined, startedAt: number,
  cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
) {
  if (signal.aborted || !sessionId || !/^ses_[a-zA-Z0-9_-]+$/.test(sessionId)) return;
  try {
    const { stdout } = await execCommand("opencode", ["session", "export", sessionId, "--sanitize"], {
      cwd, env: { ...process.env, ...env }, signal, timeout: 3000, maxBuffer: 8 * 1024 * 1024,
    });
    if (signal.aborted) return;
    const { info, messages } = JSON.parse(stdout) as {
      info?: { id?: unknown };
      messages?: {
        type?: string; outcome?: string; time?: { completed?: number; created?: number };
        error?: { type?: string; status?: number };
        model?: { providerID?: string; id?: string };
      }[];
    };
    if (info?.id !== sessionId || !Array.isArray(messages)) return;
    const assistant = messages.findLast((message) => message?.type === "assistant");
    const terminal = messages.at(-1);
    const completed = assistant?.time?.completed;
    const ended = terminal?.time?.created;
    if (typeof completed !== "number" || !Number.isFinite(completed) || completed < startedAt
      || typeof ended !== "number" || !Number.isFinite(ended) || ended < completed
      || assistant?.error?.type !== "provider.rate-limit" || assistant.error.status !== 429
      || terminal?.type !== "idle" || terminal.outcome !== "failed"
      || terminal.error?.type !== assistant.error.type || terminal.error.status !== assistant.error.status) return;
    const { providerID, id } = assistant.model ?? {};
    const model = typeof providerID === "string" && /^[a-zA-Z0-9_-]{1,60}$/.test(providerID)
      && typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,178}$/.test(id)
      ? providerID + "/" + id : undefined;
    return { model };
  } catch {
    // Export is best-effort. Keep the original failure if confirmation is unavailable.
    return;
  }
}

function nativeModel(model: ProviderModel, backend?: BackendControls): ProviderModel {
  if (!backend) return model;
  return {
    ...model, thinkingOptions: [...backend.thinking], defaultThinkingOptionId: backend.defaultThinking,
  };
}

function presetModel({ id, name }: Pick<Preset, "id" | "name">): ProviderModel {
  return id === defaultModel.id ? baseModel : { id, label: name };
}

async function catalog(presets: Preset[], paseo?: PaseoApi, cwd?: string): Promise<ProviderCatalog> {
  const primaries = new Map<string, Promise<BackendControls | undefined>>();
  const backends = await Promise.all(presets.map(async (preset) => {
    const primary = primarySelection(preset);
    if (!paseo || !primary) return undefined;
    let backend = primaries.get(primary);
    if (!backend) {
      backend = readControls(paseo, primary, cwd).catch(() => undefined);
      primaries.set(primary, backend);
    }
    return backend;
  }));
  const primary = backends[0];
  const modes = new Map(primary?.modes.map((mode) => [mode.id, mode]));
  const additionalModes = backends.slice(1).flatMap((backend) => backend?.modes ?? []);
  if (paseo) {
    const primaryProviders = new Set(backends.map((backend) => backend?.id));
    const providers = new Set(presets.flatMap(eligibleBackends).map((selection) => selection.split("/", 1)[0]));
    const fallbackModes = await Promise.all([...providers].filter((id) => !primaryProviders.has(id)).map(async (id) => {
      const result = await paseo.providers.listModes(id, { cwd }).catch(() => undefined);
      return result?.error ? [] : result?.modes ?? [];
    }));
    additionalModes.push(...fallbackModes.flat());
  }
  for (const { id, label, description } of additionalModes) {
    // Only the default chain's primary determines unattended creation eligibility.
    if (!modes.has(id)) modes.set(id, { id, label, description });
  }
  return {
    models: presets.length ? presets.map((preset, index) => nativeModel(presetModel(preset), backends[index])) : [baseModel],
    modes: [...modes.values()], thinkingOptions: primary?.thinking,
    defaultModel: defaultModel.id,
    defaultMode: primary?.defaultMode,
    defaultThinkingOption: primary?.defaultThinking,
  };
}

type Selection = { mode?: string; thinking?: string; options: Options };

const supported = ["prompt.message", "prompt.image", "prompt.steer", "permission", "permission.tool_policy", "session.configure", "session.persistence"];
const historyLimit = 300;
const steerableFamilies = new Set(["claude", "codex", "opencode"]);

function steerableBackend(backend: BackendControls) {
  return steerableFamilies.has(backend.family);
}

function mergeMessages(messages: Message[]): Message {
  const text = messages.map(({ text }) => text).filter(Boolean).join("\n\n");
  const images = messages.flatMap(({ images }) => images ?? []);
  const attachments = messages.flatMap(({ attachments }) => attachments ?? []);
  return {
    text,
    images: images.length ? images : undefined,
    attachments: attachments.length ? attachments : undefined,
  };
}

type Dependencies = {
  getPresets(): Promise<Preset[]>;
  getPaseo(): PaseoApi | undefined;
  setBackendMode?(agentId: string, mode: string): Promise<void>;
  stopBackendAgent?(agentId: string): Promise<void>;
  setBackendThinking?(agentId: string, thinking: string): Promise<void>;
  usage?: UsageStore;
};

async function runPaseoCli(command: string, ...args: string[]) {
  const home = process.env.PASEO_HOME;
  const commandArgs = [command, ...(home ? ["--home", home] : []), ...args];
  await execCommand(process.env.PASEO_CLI || "paseo", ["agent", ...commandArgs], { timeout: 10_000 });
}

async function setBackendMode(agentId: string, mode: string) {
  // The plugin SDK can read the backend agent, but mode changes use the Paseo CLI.
  await runPaseoCli("mode", agentId, "--", mode);
}

async function stopBackendAgent(agentId: string) {
  await runPaseoCli("stop", agentId);
}

async function setBackendThinking(agentId: string, thinking: string) {
  await runPaseoCli("update", "--thinking", thinking, agentId);
}

async function canKeepWorker(agent: ReturnType<PaseoApi["agents"]["ref"]>) {
  const refreshed = await agent.refresh().catch(() => null);
  if (!refreshed || agent.archivedAt || agent.status !== "idle") return null;
  return agent;
}

async function readPermissionSource(
  eligible: string[], preferred: string, mode: string | undefined,
  read: (selection: string) => Promise<BackendControls | undefined>,
): Promise<{ source?: BackendControls; error?: unknown }> {
  let source: BackendControls | undefined;
  try {
    source = await read(preferred);
  } catch (error) {
    // Do not reinterpret a failed primary/preferred read.
    return { error };
  }
  if (!source || !mode || source.modes.some(({ id }) => id === mode)) return { source };
  for (const selection of eligible) {
    if (selection === preferred) continue;
    try {
      const backend = await read(selection);
      if (!backend || backend.modes.some(({ id }) => id === mode)) return { source: backend };
    } catch (error) {
      // A retired model still reports its provider's modes. Any other failed read
      // cannot tell us whether this mode ID belongs to this backend.
      if (error instanceof UnlistedModelError && !error.modes.some(({ id }) => id === mode)) continue;
      return { error };
    }
  }
  return { source };
}

async function profileConfig(config: ProviderSessionConfig, dependencies: Dependencies) {
  const model = config.model ?? defaultModel.id;
  const presets = await dependencies.getPresets();
  const preset = presets.find(({ id }) => id === model);
  const eligible = preset ? eligibleBackends(preset) : [];
  const selection = eligible[0];
  const paseo = dependencies.getPaseo();
  const options = { ...config.providerOptions } as Options;
  const backend = paseo && selection
    ? (await readPermissionSource(eligible, selection, config.mode,
      (selection) => readControls(paseo, selection, config.cwd, options))).source
    : undefined;
  return {
    model,
    models: presets.map(presetModel),
    mode: config.mode ?? backend?.defaultMode,
    thinkingOption: config.thinkingOption ?? backend?.defaultThinking,
    modes: backend?.modes ?? [],
    thinkingOptions: backend?.thinking ?? [],
    // Paseo can ask for profile controls before any hook or RPC has supplied the SDK.
    controls: backend?.controls ?? (selection?.startsWith("opencode/")
      ? [{ type: "toggle" as const, key: "auto_accept", label: "Auto-accept", defaultValue: false }]
      : []),
    providerOptions: { ...backend?.options, ...options },
  };
}

function toError(error: unknown): ProviderError {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code : undefined;
  return { message: error instanceof Error ? error.message : String(error), ...(code && { code }) };
}

export function createProvider(dependencies: Dependencies): ProviderRegistration {
  return {
    id: providerId,
    label: "Cheapskate",
    icon: "icon.svg",
    description: "Follow an ordered chain of models using your existing Paseo providers.",
    async getCatalogCacheKey(options) {
      const presets = await dependencies.getPresets().catch(() => []);
      return JSON.stringify({
        presets: presets.map((preset) => [preset.id, preset.name, eligibleBackends(preset)]),
        ready: Boolean(dependencies.getPaseo()),
        cwd: options.scope === "workspace" ? options.cwd : undefined,
      });
    },
    async connect(request) {
      if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION)) throw new Error("Unsupported Paseo provider protocol.");
      const capabilities = negotiateProviderCapabilities(request.capabilities, supported);
      const sessions = new Map<string, Session>();
      const listeners = new Set<(event: ProviderEvent) => void>();
      const emit = (event: ProviderEvent) => listeners.forEach((listener) => listener(event));

      return {
        version: PROVIDER_PROTOCOL_VERSION,
        capabilities,
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async close() {
          await Promise.all([...sessions.values()].map((session) => session.interrupt()));
          sessions.clear();
          listeners.clear();
        },
        async send(input) {
          try {
            switch (input.type) {
              case "catalog": {
                const paseo = dependencies.getPaseo();
                const presets = await dependencies.getPresets().catch(() => []);
                emit({ type: "catalog", requestId: input.requestId, catalog: await catalog(presets, paseo, input.cwd) });
                return;
              }
              case "session.open": {
                const owner = input.config.env[ownerEnvKey];
                if (!owner && (input.persistence || input.history !== "skip")) {
                  throw new Error("Paseo did not supply the owner of this Cheapskate session.");
                }
                if (input.persistence && (input.persistence.version !== 1 || input.persistence.data !== owner)) {
                  throw new Error("Cheapskate session history belongs to another agent.");
                }
                const session = owner ? new Session(input.sessionId, owner, input.config, dependencies, emit) : undefined;
                const preview = session ? undefined : await profileConfig(input.config, dependencies);
                if (session) {
                  // Only a new chat or a provider switch opens without persistence. After a switch, the old worker has missed messages and its backend must not decide the permission modes.
                  await session.restore(!input.persistence);
                  sessions.set(input.sessionId, session);
                }
                emit({
                  type: "session.opened", requestId: input.requestId, sessionId: input.sessionId,
                  capabilities, cwd: input.config.cwd, restoration: "core",
                  persistence: owner && input.config.persist ? { version: 1, data: owner } : undefined,
                });
                if (preview) emit({ type: "session.config", sessionId: input.sessionId, config: preview });
                session?.publishConfig();
                if (input.history === "replay") session?.replay();
                emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
                return;
              }
              case "session.prompt":
                getSession(input).prompt(input.prompt);
                return;
              case "session.permission":
                await getSession(input).permission(input);
                return;
              case "session.configure":
                await getSession(input).configure(input.changes);
                break;
              case "session.interrupt":
                await getSession(input).interrupt();
                break;
              case "session.close":
                await sessions.get(input.sessionId)?.interrupt();
                sessions.delete(input.sessionId);
                emit({ type: "session.closed", sessionId: input.sessionId });
                break;
              default:
                throw new Error("Cheapskate does not support this provider operation.");
            }
            emit({ type: "request.completed", requestId: input.requestId });
          } catch (error) {
            if (input.type === "session.prompt") {
              emit({
                type: "session.prompt_result", sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId,
                result: { type: "failed", error: toError(error) },
              });
            } else if (input.type === "session.permission") {
              emit({
                type: "session.notice", sessionId: input.sessionId,
                notice: { id: "permission-error", severity: "error", title: toError(error).message },
              });
            } else {
              emit({ type: "request.failed", requestId: input.requestId, error: toError(error) });
            }
          }
        },
      };

      function getSession({ sessionId }: { sessionId: string }) {
        const session = sessions.get(sessionId);
        if (!session) throw new Error("Cheapskate session is closed.");
        return session;
      }
    },
  };
}

// Only steered prompts are held after Stop. The message that opened the turn is not sent again.
type TurnPrompt = { clientMessageId: string; message: Message; delivered: boolean; steered: boolean };

type Turn = {
  id: string;
  prompts: TurnPrompt[];
  stop: AbortController;
  done: Promise<void>;
  attemptId?: string;
  activeBackend?: {
    controls: BackendControls;
    applyMode(mode: string): Promise<void>;
    applyAutoAccept(value: boolean): Promise<void>;
    pendingChange?: Promise<void>;
    steer?: (message: Message) => Promise<boolean>;
  };
  billing?: { id: string; resolve(allowed: boolean): void };
  receipt: Omit<Receipt, "state">;
  previousLimits?: unknown;
  chain?: string[];
};

function step(turn: Turn, label: string, result: RouteStep["result"], resetAt?: number) {
  if (turn.receipt.steps.length >= 40) {
    turn.receipt.omitted++;
  } else {
    turn.receipt.steps.push({ label: label.slice(0, 240), result, resetAt });
  }
}

class Session {
  private id: string;
  private owner: string;
  private config: ProviderSessionConfig;
  private dependencies: Dependencies;
  private emit: (event: ProviderEvent) => void;
  private checkpoint;
  private state: Checkpoint = { items: [] };
  private turn?: Turn;
  private backend?: BackendControls;
  private selected: Selection;
  private modelId: string;
  private models: ProviderModel[] = [baseModel];
  private configuring = false;

  constructor(
    id: string,
    owner: string,
    config: ProviderSessionConfig,
    dependencies: Dependencies,
    emit: (event: ProviderEvent) => void,
  ) {
    this.id = id;
    this.owner = owner;
    this.config = config;
    this.dependencies = dependencies;
    this.emit = emit;
    this.checkpoint = createCheckpoint(owner);
    this.modelId = config.model ?? defaultModel.id;
    this.selected = {
      mode: config.mode,
      thinking: config.thinkingOption,
      options: { ...config.providerOptions } as Options,
    };
  }

  async restore(startFresh = false) {
    this.state = await this.checkpoint.read();
    if (startFresh && (this.state.lastSelection || this.state.worker)) {
      this.state.lastSelection = undefined;
      if (this.state.worker) await this.archiveWorker(this.requirePaseo());
      await this.save();
    }
    const paseo = this.dependencies.getPaseo();
    const presets = await this.dependencies.getPresets().catch(() => []);
    this.models = presets.length ? presets.map(presetModel) : [baseModel];
    const preset = presets.find(({ id }) => id === this.modelId);
    const previousSelection = this.state.lastSelection ?? this.state.worker?.selection;
    const eligible = !previousSelection && preset ? eligibleBackends(preset) : [];
    const selection = previousSelection ?? eligible[0];
    if (paseo && selection) {
      this.backend = (await readPermissionSource(eligible, selection, this.selected.mode,
        (selection) => readControls(paseo, selection, this.config.cwd, this.selected.options))).source;
      if (this.backend) {
        this.normalizeLegacyDefault(this.backend);
        if (this.selected.thinking === "auto" && !this.backend.thinking.some(({ id }) => id === "auto")) this.selected.thinking = undefined;
      }
    }
  }

  private normalizeLegacyDefault(backend: BackendControls) {
    // Old checkpoints may have used "default" as a placeholder for an already chosen backend.
    if ((this.state.lastSelection || this.state.worker) && this.selected.mode === "default"
      && this.state.worker?.config?.mode !== "default" && !backend.modes.some(({ id }) => id === "default")) {
      this.selected.mode = undefined;
    }
  }

  publishConfig() {
    const models = this.models.some(({ id }) => id === this.modelId)
      ? this.models : [...this.models, { id: this.modelId, label: this.modelId }];
    this.emit({
      type: "session.config", sessionId: this.id,
      config: {
        model: this.modelId,
        models: models.map((model) => model.id === this.modelId ? nativeModel(model, this.backend) : model),
        modes: this.backend?.modes ?? [], thinkingOptions: this.backend?.thinking ?? [],
        mode: this.selected.mode ?? this.backend?.defaultMode,
        thinkingOption: this.selected.thinking ?? this.backend?.defaultThinking,
        controls: this.backend?.controls ?? [],
        providerOptions: { ...this.backend?.options, ...this.selected.options },
      },
    });
  }

  async configure(changes: ProviderConfigChanges) {
    if (this.configuring) throw new Error("Wait for the active Cheapskate operation to finish.");
    if (this.turn) {
      const providerOptions = changes.providerOptions;
      const settings = changes.settings;
      if (providerOptions && Object.keys(providerOptions).length > 0 && settings && Object.keys(settings).length > 0) {
        throw new Error("Wait for the active Cheapskate operation to finish.");
      }
      const options = { ...providerOptions, ...settings };
      const keys = Object.keys(options);
      const isAutoAcceptOnly = changes.mode === undefined && changes.model === undefined
        && changes.thinkingOption === undefined
        && keys.length === 1 && keys[0] === "auto_accept" && typeof options.auto_accept === "boolean";
      const isModeOnly = changes.mode !== undefined && changes.model === undefined
        && changes.thinkingOption === undefined && keys.length === 0;
      if (!isAutoAcceptOnly && !isModeOnly) {
        throw new Error("Wait for the active Cheapskate operation to finish.");
      }
      const active = this.turn.activeBackend;
      if (!active || this.turn.stop.signal.aborted) {
        throw new Error("Cheapskate is between backend attempts. Try changing it when a backend is running.");
      }
      this.configuring = true;
      try {
        if (isAutoAcceptOnly) {
          const controls = this.backend?.controls ?? active.controls.controls;
          if (!controls.some((control) => control.type === "toggle" && control.key === "auto_accept")) {
            throw new Error("The current backend does not support auto_accept toggling.");
          }
          active.pendingChange = active.applyAutoAccept(options.auto_accept as boolean);
          await active.pendingChange;
        } else {
          const mode = changes.mode ?? active.controls.defaultMode;
          if (!mode || !active.controls.modes.some(({ id }) => id === mode)) {
            throw new Error(`The current backend does not offer permission mode ${mode ?? "default"}.`);
          }
          active.pendingChange = active.applyMode(mode);
          await active.pendingChange;
        }
      } finally {
        this.configuring = false;
      }
      return;
    }
    const paseo = this.requirePaseo();
    const backend = this.backend;
    if (!backend) throw new Error("Configure an available backend first.");
    this.configuring = true;
    try {
      const modelId = changes.model ?? this.modelId;
      if (modelId !== this.modelId) {
        const presets = await this.dependencies.getPresets();
        if (!presets.some(({ id, chain }) => id === modelId && parseChain(chain).length)) {
          throw new Error("Choose a Cheapskate chain with at least one backend.");
        }
        this.models = presets.map(presetModel);
      }
      const mode = changes.mode === undefined ? this.selected.mode : changes.mode ?? backend.defaultMode;
      const thinking = changes.thinkingOption === undefined
        ? this.selected.thinking
        : changes.thinkingOption ?? backend.defaultThinking;
      if (changes.mode && !backend.modes.some(({ id }) => id === mode)) {
        throw new Error(`The current backend does not offer permission mode ${mode}.`);
      }
      if (changes.thinkingOption && !backend.thinking.some(({ id }) => id === thinking)) {
        throw new Error(`The current backend does not offer thinking level ${thinking}.`);
      }
      const options = { ...this.selected.options };
      for (const [key, value] of Object.entries(changes.providerOptions ?? changes.settings ?? {})) {
        if (value === null) delete options[key];
        else options[key] = value;
      }
      if (changes.mode !== undefined && mode && backend.family === "opencode"
        && isOpenCodeBuildMode(this.selected.mode ?? backend.defaultMode) && !isOpenCodeBuildMode(mode)
        && (options.auto_accept ?? backend.options.auto_accept) === true) {
        options.auto_accept = false;
      }
      const next = await readControls(paseo, backend.selection, this.config.cwd, options);
      this.modelId = modelId;
      this.selected = { mode, thinking, options };
      this.backend = next;
      this.publishConfig();
    } finally {
      this.configuring = false;
    }
  }

  private requirePaseo() {
    const paseo = this.dependencies.getPaseo();
    if (!paseo) throw new Error("Cheapskate could not connect to its Paseo host.");
    return paseo;
  }

  replay() {
    for (const item of this.state.items) this.emit({ type: "timeline.item", sessionId: this.id, item });
  }

  private async save() {
    await this.checkpoint.write(this.state);
  }

  private record(item: ProviderTimelineItem) {
    const index = this.state.items.findIndex((previous) => previous.id === item.id);
    if (index < 0) this.state.items.push(item);
    else this.state.items[index] = item;
    const evicted = this.state.items.length > historyLimit ? this.state.items.shift() : undefined;
    if (evicted) this.state.handoff = rememberHandoff(this.state.handoff, evicted);
    this.emit({ type: "timeline.item", sessionId: this.id, item });
  }

  private isCurrentPrompt = (clientMessageId: string | undefined) => {
    if (!clientMessageId) return false;
    return this.turn?.prompts.some((prompt) => prompt.clientMessageId === clientMessageId) ?? false;
  };

  private heldPromptNotice(backend?: BackendControls) {
    const who = backend ? `${backend.label} can't take messages mid-turn.` : "Cheapskate can't take messages mid-turn yet.";
    return {
      id: `held:${randomUUID()}`,
      severity: "info" as const,
      title: `${who} Cheapskate will send yours when it finishes.`,
    };
  }

  private steerQueue: Promise<void> = Promise.resolve();
  private heldNoticeTurnId?: string;

  private emitHeldNotice(turn: Turn, backend: BackendControls) {
    if (this.heldNoticeTurnId === turn.id) return;
    this.heldNoticeTurnId = turn.id;
    this.emit({ type: "session.notice", sessionId: this.id, notice: this.heldPromptNotice(backend) });
  }

  private async deliverSteer(turn: Turn, prompt: TurnPrompt) {
    const run = async () => {
      if (prompt.delivered || turn.stop.signal.aborted || this.turn !== turn) return;
      const active = turn.activeBackend;
      if (!active) return;
      if (!steerableBackend(active.controls)) {
        this.emitHeldNotice(turn, active.controls);
        return;
      }
      if (!active.steer) return;
      // Don't steer while an earlier prompt is still held.
      const firstUndelivered = turn.prompts.find((entry) => !entry.delivered);
      if (firstUndelivered && firstUndelivered !== prompt) return;
      prompt.delivered = true;
      try {
        const accepted = await active.steer(prompt.message);
        if (!accepted) {
          prompt.delivered = false;
          this.emitHeldNotice(turn, active.controls);
        }
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code.toLowerCase().replaceAll("-", "_") : undefined;
        if (code === "daemon_request_timeout") {
          this.emit({ type: "session.notice", sessionId: this.id, notice: {
            id: `steer-uncertain:${prompt.clientMessageId}`, severity: "warning",
            title: "Cheapskate could not confirm whether the running backend received your instruction.",
          } });
          return;
        }
        prompt.delivered = false;
        this.emitHeldNotice(turn, active.controls);
      }
    };
    this.steerQueue = this.steerQueue.then(run, run);
    await this.steerQueue;
  }

  private drainSteers(turn: Turn) {
    for (const prompt of turn.prompts) {
      if (prompt.delivered) continue;
      void this.deliverSteer(turn, prompt);
      const active = turn.activeBackend;
      if (!active?.steer || !steerableBackend(active.controls)) return;
    }
  }

  prompt(prompt: ProviderPrompt) {
    if (prompt.input.type !== "message") {
      throw new Error("Cheapskate supports regular messages.");
    }
    const message = parseMessage(prompt.input.content);

    if (prompt.delivery === "steer") {
      const turn = this.turn;
      if (!turn || turn.stop.signal.aborted) {
        throw new Error("Cheapskate can only steer a message while a turn is running.");
      }
      this.record({ type: "user_message", id: `user:${turn.id}:steer:${prompt.clientMessageId}`, text: message.text, clientMessageId: prompt.clientMessageId });
      const queued: TurnPrompt = { clientMessageId: prompt.clientMessageId, message, delivered: false, steered: true };
      turn.prompts.push(queued);
      this.emit({
        type: "session.prompt_result", sessionId: this.id, clientMessageId: prompt.clientMessageId,
        result: { type: "steer", turnId: turn.id },
      });
      void this.deliverSteer(turn, queued);
      return;
    }

    if (this.turn || this.configuring) throw new Error("Cheapskate is still handling the previous operation.");
    const turnId = randomUUID();
    const stop = new AbortController();
    const held = this.state.held ?? [];
    this.state.held = undefined;
    const prompts = [...held.map(({ clientMessageId, message }) => ({ clientMessageId, message, delivered: false, steered: true })),
      { clientMessageId: prompt.clientMessageId, message, delivered: false, steered: false }];
    this.record({ type: "user_message", id: `user:${turnId}`, text: message.text, clientMessageId: prompt.clientMessageId });
    this.emit({
      type: "session.prompt_result", sessionId: this.id, clientMessageId: prompt.clientMessageId,
      result: { type: "turn", turnId },
    });
    this.emit({ type: "session.turn", sessionId: this.id, turnId, state: "started" });

    const turn: Turn = {
      id: turnId, prompts, stop, done: Promise.resolve(),
      receipt: { chain: this.models.find(({ id }) => id === this.modelId)?.label ?? this.modelId, steps: [], omitted: 0 },
    };
    this.turn = turn;
    turn.done = this.runTurn(turn).then(
      (state) => this.finish(turn, state),
      (error) => this.finish(turn, "failed", toError(error)),
    );
  }

  private async runTurn(turn: Turn): Promise<"completed" | "canceled"> {
    for (;;) {
      if (turn.stop.signal.aborted) return "canceled";
      const hasPending = turn.prompts.some((prompt) => !prompt.delivered);
      if (!hasPending) return "completed";
      const state = await this.run(turn);
      if (state === "canceled" || turn.stop.signal.aborted) return "canceled";
      if (!turn.prompts.some((prompt) => !prompt.delivered)) return state;
    }
  }

  private async finish(turn: Turn, state: "completed" | "canceled" | "failed", error?: ProviderError) {
    if (error) this.record({ type: "error", id: `error:${turn.id}`, message: error.message });
    if (state !== "completed") {
      const held = turn.prompts.filter((prompt) => !prompt.delivered && prompt.steered).map(({ clientMessageId, message }) => ({ clientMessageId, message }));
      if (held.length) this.state.held = [...held, ...(this.state.held ?? [])];
    }
    try {
      await this.save();
    } catch (saveError) {
      state = "failed";
      error = toError(saveError);
      this.record({ type: "error", id: `checkpoint:${turn.id}`, message: error.message });
    } finally {
      await this.publishReceipt(turn, state).catch(() => {});
      if (state === "completed" && !turn.stop.signal.aborted && turn.prompts.some((prompt) => !prompt.delivered)) {
        // A steer may arrive while finish() awaits. Re-enter the same turn instead of losing it.
        turn.done = this.runTurn(turn).then(
          (next) => this.finish(turn, next),
          (nextError) => this.finish(turn, "failed", toError(nextError)),
        );
        return;
      }
      if (state === "completed") turn.prompts = [];
      this.turn = undefined;
      this.emit({ type: "session.turn", sessionId: this.id, turnId: turn.id, state, error });
    }
  }

  async interrupt() {
    this.turn?.stop.abort();
    await this.turn?.done;
  }

  async permission(input: Extract<ProviderInput, { type: "session.permission" }>) {
    const turn = this.turn;
    if (turn?.billing?.id === input.permissionId) {
      turn.billing.resolve(input.response.behavior === "allow" && input.response.selectedActionId === "run-once");
      return;
    }
    const worker = this.state.worker;
    const prefix = `${turn?.id}:${turn?.attemptId}:`;
    if (!turn?.attemptId || turn.stop.signal.aborted || !worker || !input.permissionId.startsWith(prefix)) return;
    const agent = this.requirePaseo().agents.ref(worker.id);
    await agent.respondToPermission({ requestId: input.permissionId.slice(prefix.length), response: input.response });
  }

  private async requestBilling(turn: Turn, label: string, knownPaid: boolean) {
    const { signal } = turn.stop;
    if (signal.aborted) return false;
    const id = `${turn.id}:billing:${randomUUID()}`;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const abort = () => resolve(false);
    turn.billing = { id, resolve };
    signal.addEventListener("abort", abort, { once: true });
    try {
      this.emit({ type: "session.permission", sessionId: this.id, request: {
        id, kind: "other", name: "cheapskate.billing", title: `Use ${label} for this message?`,
        description: knownPaid ? "This backend is marked paid. Approve it for this message only."
          : "Billing is unclassified. This backend may incur charges. Approve it for this message only.",
        actions: [
          { id: "run-once", label: "Use once", behavior: "allow", variant: "primary" },
          { id: "skip", label: "Skip backend", behavior: "deny", variant: "secondary" },
        ],
      } });
      return await promise;
    } finally {
      signal.removeEventListener("abort", abort);
      turn.billing = undefined;
      this.emit({ type: "session.permission_resolved", sessionId: this.id, permissionId: id });
    }
  }

  private async publishReceipt(turn: Turn, state: Receipt["state"]) {
    const owner = this.dependencies.getPaseo()?.agents.ref(this.owner);
    if (!owner) return;
    const resets = (turn.chain ?? []).flatMap((selection) => {
      const reset = this.state.limits?.[selection];
      return reset ? [[selection, reset] as const] : [];
    });
    const limits = Object.fromEntries(resets.slice(0, 40));
    if (turn.previousLimits !== undefined && (Object.keys(limits).length || turn.previousLimits)
      && !isDeepStrictEqual(limits, turn.previousLimits)) {
      await owner.setMetadata({ [quotaResetsKey]: limits }).catch(() => {});
    }
    const receipt = receiptSchema.safeParse({ ...turn.receipt, state });
    if (!receipt.success) return;
    // The host stamps the installed plugin ID and keeps the row in canonical history.
    const data = JSON.parse(JSON.stringify(receipt.data));
    await owner.timeline.append({ type: "plugin", id: turn.id, kind: receiptKind, version: 1, data }).catch(() => {});
  }

  private async archiveWorker(paseo: PaseoApi) {
    if (!this.state.worker) return;
    await archiveBackend(paseo, this.state.worker.id);
    this.state.worker = undefined;
    await this.save();
  }

  private async stopWorker(paseo: PaseoApi, worker: WorkerState) {
    const agent = paseo.agents.ref(worker.id);
    try {
      await (this.dependencies.stopBackendAgent ?? stopBackendAgent)(worker.id);
    } catch {
      return null;
    }
    return canKeepWorker(agent);
  }

  private async tryUpdateWorkerInPlace(
    paseo: PaseoApi,
    worker: WorkerState,
    requested: Selection,
    signal: AbortSignal,
  ): Promise<boolean> {
    const current = worker.config;
    if (!current) return false;
    const changedMode = requested.mode !== current.mode;
    const changedThinking = requested.thinking !== current.thinking;
    const optionKeys = new Set([...Object.keys(current.options), ...Object.keys(requested.options)]);
    const changedOptionKeys = [...optionKeys].filter((key) => !isDeepStrictEqual(current.options[key], requested.options[key]));
    if (!changedMode && !changedThinking && changedOptionKeys.length === 0) return true;
    if (changedMode && (requested.mode === undefined || current.mode === undefined)) return false;
    if (changedThinking && (requested.thinking === undefined || current.thinking === undefined)) return false;
    for (const key of changedOptionKeys) {
      if (key in current.options && !(key in requested.options)) return false;
    }
    if (signal.aborted) return false;

    const agent = paseo.agents.ref(worker.id);
    try {
      if (changedOptionKeys.length) {
        const patch = Object.fromEntries(changedOptionKeys.map((key) => [key, requested.options[key]]));
        await agent.setOptions(patch);
      }
      if (changedMode && requested.mode) await (this.dependencies.setBackendMode ?? setBackendMode)(worker.id, requested.mode);
      if (changedThinking && requested.thinking) {
        await (this.dependencies.setBackendThinking ?? setBackendThinking)(worker.id, requested.thinking);
      }
      const kept = await canKeepWorker(agent);
      if (!kept) return false;
      if (signal.aborted) return false;
      if (changedMode && agent.runtimeInfo?.modeId != null && agent.runtimeInfo.modeId !== requested.mode) return false;
      if (changedThinking && agent.runtimeInfo?.thinkingOptionId != null && agent.runtimeInfo.thinkingOptionId !== requested.thinking) return false;
      if (changedOptionKeys.length && agent.options) {
        const reported = agent.options as Options;
        for (const key of changedOptionKeys) {
          if (key in reported && !isDeepStrictEqual(reported[key], requested.options[key])) return false;
        }
      }
    } catch {
      return false;
    }
    worker.config = requested;
    return true;
  }

  private recordUsage(backend: BackendControls, usage?: ProviderUsage) {
    const store = this.dependencies.usage;
    if (!store) return;
    try {
      store.record({ providerId: backend.id, modelId: backend.modelId, usage });
    } catch (error) {
      // Usage is observability only: never disturb routing, receipts, or the session.
      console.warn("cheapskate: could not record token usage", error);
    }
  }

  private async run(turn: Turn): Promise<"completed" | "canceled"> {
    const signal = turn.stop.signal;
    const presets = await this.dependencies.getPresets();
    const preset = presets.find(({ id }) => id === this.modelId);
    if (!preset) throw new Error("This Cheapskate chain was removed. Choose an available chain in the model picker.");
    this.models = presets.map(presetModel);
    const chain = parseChain(preset.chain);
    turn.chain = chain;
    const { overload } = preset;
    turn.receipt.chain = preset.name;
    if (signal.aborted) return "canceled";
    if (!chain.length) throw new Error("Add a fallback chain in Settings → Plugins → Cheapskate.");
    const eligible = eligibleBackends(preset);
    const primary = eligible[0];
    if (!primary) {
      for (const selection of chain) step(turn, selection, "billing");
      throw new Error("This chain has no backends marked free. Update its billing settings to continue.");
    }

    const paseo = this.requirePaseo();
    const ownerAgent = paseo.agents.ref(this.owner);
    const owner = await ownerAgent.refresh();
    if (!owner?.agent.workspaceId) throw new Error("Cheapskate needs an active Paseo workspace.");
    const workspace = paseo.workspaces.ref(owner.agent.workspaceId);
    const oldWorker = this.state.worker;
    const metadata = owner.agent.metadata ?? {};
    turn.previousLimits = metadata[quotaResetsKey] ?? null;
    const limits = this.state.limits ??= {};
    const configured = new Set(presets.flatMap(({ chain }) => parseChain(chain)));
    for (const selection of Object.keys(limits)) {
      if (!configured.has(selection) && limits[selection].resetAt <= Date.now()) delete limits[selection];
    }
    let publishedRoute = activeRoute.safeParse(metadata[activeRouteKey]).data;
    const primaryRequest = metadata[primaryRequestKey];
    const tryPrimary = typeof primaryRequest === "number" && primaryRequest !== metadata[handledPrimaryKey];
    const changedChain = (this.state.presetId ?? defaultModel.id) !== preset.id;
    const active = oldWorker?.selection;
    const canStay = !changedChain && active && billingDecision(preset.billing, preset.costs[active]) !== "skip";
    const initialSelection = startingBackend(eligible, canStay ? active : undefined, limits, preset.autoReturn, tryPrimary, Date.now());
    const first = chain.indexOf(initialSelection);
    const previousSelection = this.state.lastSelection ?? oldWorker?.selection;
    const current = this.backend;
    const preferred = current && (previousSelection || eligible.includes(current.selection))
      ? current.selection : previousSelection ?? primary;
    const { cwd } = this.config;
    const readSource = async (selection: string) => {
      const read = () => readControls(paseo, selection, cwd, this.selected.options);
      try {
        return await read();
      } catch (error) {
        if (signal.aborted || !(error instanceof Error)
          || !/^OpenCode location .+ did not activate within \d+ms$/.test(error.message)) {
          throw error;
        }
        // Paseo can retain a failed cold-start snapshot after the location can be opened.
        try {
          await paseo.providers.refresh({ cwd, providers: [selection.split("/", 1)[0]] });
        } catch {
          throw error;
        }
        if (!signal.aborted) return read();
      }
    };
    // A running chat keeps its permission source even if another provider uses the same mode ID.
    const sourceResult = await readPermissionSource(previousSelection ? [] : eligible, preferred, this.selected.mode, async (selection) => {
      if (signal.aborted) return undefined;
      if (selection === current?.selection) return current;
      return readSource(selection);
    });
    let source = sourceResult.source;
    const sourceError = sourceResult.error;
    if (signal.aborted) return "canceled";
    if (!source) throw sourceError ?? new Error("Could not read permission modes for this chain.");
    this.normalizeLegacyDefault(source);
    const intent = {
      mode: this.selected.mode ?? source.defaultMode,
      thinking: this.selected.thinking ?? source.defaultThinking,
      options: { ...source.options, ...this.selected.options },
    };
    const mustValidateMode = this.selected.mode !== undefined || source.modes.length > 0;
    if (intent.mode && mustValidateMode && !source.modes.some(({ id }) => id === intent.mode)) {
      throw new Error(`No available backend in this chain offers permission mode ${intent.mode}.`);
    }
    if (tryPrimary) await ownerAgent.setMetadata({ [handledPrimaryKey]: primaryRequest }).catch(() => {});
    let change: RouteChange | undefined;
    if (oldWorker && initialSelection !== oldWorker.selection) {
      const reason = tryPrimary ? "requested" : changedChain ? "chain" : !chain.includes(oldWorker.selection) ? "removed"
        : canStay ? "recovered" : "billing";
      change = { reason, from: this.backend?.label ?? oldWorker.selection };
    }
    if (oldWorker?.inFlight) await this.archiveWorker(paseo);

    let exhaustion: string | undefined;
    for (const [index, selection] of chain.entries()) {
      if (signal.aborted) return "canceled";
      const cost = preset.costs[selection];
      const decision = billingDecision(preset.billing, cost);
      if (decision === "skip") {
        step(turn, selection, "billing");
        change ??= { reason: "billing", from: selection };
        continue;
      }
      const limit = limits[selection];
      if (limit && limit.resetAt > Date.now()) {
        step(turn, limit.label, "cooldown", limit.resetAt);
        continue;
      }
      if (index < first) {
        step(turn, selection, "sticky");
        continue;
      }

      let backend: BackendControls;
      try {
        backend = selection === source.selection ? source : await readControls(paseo, selection, this.config.cwd);
      } catch (error) {
        step(turn, selection, "unavailable");
        if (!change || change.reason === "requested" || change.reason === "removed") {
          change = { reason: "unavailable", from: selection };
        }
        this.record({
          type: "notification", id: `backend-skip:${turn.id}:${index}`, level: "warning",
          message: `Skipped ${selection} because Paseo could not read its controls: ${toError(error).message}`,
        });
        continue;
      }
      const permissions = selection === source.selection
        ? { mode: intent.mode, options: intent.options }
        : resolveBackendPermissions(source, backend, intent.mode, intent.options, preset.mappings);
      if (!permissions) {
        step(turn, backend.label, "permissions");
        if (!change || change.reason === "requested" || change.reason === "removed") {
          change = { reason: "permissions", from: backend.label };
        }
        this.record({
          type: "notification", id: `permission-skip:${turn.id}:${index}`, level: "warning",
          message: `Skipped ${selection} because it cannot preserve this permission mode or policy.`,
        });
        continue;
      }
      if (decision === "ask" && !await this.requestBilling(turn, backend.label, cost === "paid")) {
        step(turn, backend.label, signal.aborted ? "canceled" : "declined");
        change ??= { reason: "billing", from: backend.label };
        continue;
      }
      const { mode, options } = permissions;
      const thinking = closestThinking(intent.thinking, backend.thinking) ?? backend.defaultThinking;
      const requested: Selection = {
        ...(mode ? { mode } : {}),
        ...(thinking ? { thinking } : {}),
        options,
      };
      if (this.state.worker && this.state.worker.selection !== selection) {
        await this.archiveWorker(paseo);
      } else if (this.state.worker && !isDeepStrictEqual(this.state.worker.config, requested)) {
        const updated = await this.tryUpdateWorkerInPlace(paseo, this.state.worker, requested, signal);
        if (!updated) await this.archiveWorker(paseo);
      }
      if (signal.aborted) return "canceled";
      const existing = this.state.worker;
      const worker = existing ?? { id: randomUUID(), selection, inFlight: false, config: requested };
      const attemptId = randomUUID();
      turn.attemptId = attemptId;
      this.state.worker = worker;
      this.state.presetId = preset.id;
      delete limits[selection];
      worker.inFlight = true;
      await this.save();
      if (signal.aborted) {
        worker.inFlight = false;
        this.state.worker = existing;
        return "canceled";
      }

      let failure: ProviderError;
      let failureSource: "local" | "startup" | "provider" = "local";
      let toolActivity = false;
      let limitLabel = backend.label;
      let rateLimitEvidence: Awaited<ReturnType<typeof readOpenCodeRateLimit>>;
      try {
        // The daemon and its plugins supply the new backend's own identity and thread storage.
        const {
          [ownerEnvKey]: _owner,
          PASEO_AGENT_ID: _agent,
          PASEO_AGENT_CWD: _cwd,
          PASEO_WORKSPACE_ID: _workspace,
          PASEO_THREAD_STORAGE: _thread,
          BB_THREAD_STORAGE: _genuiThread,
          ...env
        } = this.config.env;
        const { paseo: _orchestration, ...mcpServers } = this.config.mcpServers;
        failureSource = existing ? "local" : "startup";
        const agent = existing ? paseo.agents.ref(worker.id) : await workspace.agents.create({
          agentId: worker.id,
          title: `Cheapskate · ${selection}`,
          background: true,
          env,
          labels: { "cheapskate.owner": this.owner },
          config: {
            provider: selection,
            modeId: mode,
            thinkingOptionId: thinking,
            options,
            systemPrompt: this.config.systemPrompt,
            mcpServers,
            toolPolicy: this.config.toolPolicy,
          },
        });
        failureSource = "local";
        if (agent.id !== worker.id) throw new Error("Paseo did not honor the requested backend agent ID.");

        const actualMode = agent.runtimeInfo?.modeId ?? undefined;
        if (mode && actualMode && mode !== actualMode) {
          throw new Error(`The backend opened in mode ${actualMode} instead of ${mode}.`);
        }
        if (!mode && actualMode) {
          requested.mode = actualMode;
          if (selection === source.selection) intent.mode = actualMode;
        }
        this.backend = { ...backend, controls: agent.controls ?? backend.controls };
        this.state.lastSelection = selection;
        this.selected = requested;
        this.publishConfig();
        const routeChange = change ?? (publishedRoute?.selection === selection ? publishedRoute.change : undefined);
        const currentRoute = { selection, label: backend.label, ...(routeChange && { change: routeChange }) };
        if (!isDeepStrictEqual(currentRoute, publishedRoute)) {
          await ownerAgent.setMetadata({ [activeRouteKey]: currentRoute })
            .then(() => { publishedRoute = currentRoute; })
            .catch(() => {});
        }
        if (!existing) {
          const settings = [mode && `mode ${mode}`, thinking && `thinking ${thinking}`].filter(Boolean).join(", ");
          this.record({
            type: "notification", id: `route:${turn.id}:${attemptId}`, level: "info",
            message: `Cheapskate is using ${backend.label}${settings ? ` (${settings})` : ""}.`,
          });
        }
        const batch = existing ? turn.prompts.filter((prompt) => !prompt.delivered) : [...turn.prompts];
        const batchMessage = mergeMessages(batch.map(({ message }) => message));
        const prompt = existing ? batchMessage : {
          ...batchMessage,
          text: await prepareHandoff({
            timeline: ownerAgent.timeline, archive: this.state.handoff, recent: this.state.items,
            isCurrent: this.isCurrentPrompt, latest: batchMessage.text, window: backend.contextWindowMaxTokens, signal,
            attachmentTextBytes: batchMessage.attachments?.reduce((total, attachment) =>
              total + (attachment.type === "text" ? Buffer.byteLength(attachment.text) : 0), 0),
          }),
        };
        const startedAt = Date.now();
        const active: NonNullable<Turn["activeBackend"]> = {
          controls: backend,
          applyMode: async (mode) => {
            if (backend.family === "opencode" && isOpenCodeBuildMode(requested.mode)
              && !isOpenCodeBuildMode(mode) && requested.options.auto_accept === true) {
              // Disable automatic approvals before the worker can enter the new mode.
              await agent.setOptions({ auto_accept: false });
              requested.options = { ...requested.options, auto_accept: false };
              worker.config = requested;
              this.publishConfig();
            }
            await (this.dependencies.setBackendMode ?? setBackendMode)(agent.id, mode);
            requested.mode = mode;
            worker.config = requested;
            // If this attempt fails, map the new mode from the backend that offered it.
            source = backend;
            intent.mode = mode;
            intent.options = requested.options;
            this.publishConfig();
            if (backend.family === "codex") {
              this.emit({ type: "session.notice", sessionId: this.id, notice: {
                id: "codex-mode-next-turn", severity: "info",
                title: "Codex applies the permission mode change on the next turn.",
              } });
            }
          },
          applyAutoAccept: async (value) => {
            await agent.setOptions({ auto_accept: value });
            requested.options = { ...requested.options, auto_accept: value };
            worker.config = requested;
            source = backend;
            intent.mode = requested.mode;
            intent.options = requested.options;
            this.publishConfig();
          },
        };
        if (!signal.aborted) turn.activeBackend = active;
        if (!signal.aborted) for (const entry of batch) entry.delivered = true;
        const outcome = signal.aborted ? { state: "canceled" as const, meaningful: false } : await runBackend({
          agent, isCursor: backend.id === "cursor" || backend.family === "cursor",
          sessionId: this.id, turnId: turn.id, attemptId, message: prompt, signal,
          timeoutMs: backend.family === "codex" && backend.modelId === "gpt-6-luna" ? 180_000 : 60_000,
          emit: (event) => event.type === "timeline.item" ? this.record(event.item) : this.emit(event),
          onSteer: (steer) => {
            if (turn.activeBackend === active) {
              turn.activeBackend.steer = steer;
              if (steer) this.drainSteers(turn);
            }
          },
        }).finally(async () => {
          if (turn.activeBackend === active) turn.activeBackend = undefined;
          // Let any admitted change settle before refreshing or routing to another worker.
          await active.pendingChange?.catch(() => {});
        });
        if (outcome.state === "canceled" && outcome.meaningful) {
          const kept = await this.stopWorker(paseo, worker);
          if (kept) {
            worker.inFlight = false;
            worker.lastUsage = kept.lastUsage ?? null;
            step(turn, backend.label, "canceled");
            return "canceled";
          }
        }
        if (outcome.state === "completed") {
          if (outcome.usage) this.recordUsage(backend, outcome.usage);
          const updated = signal.aborted ? null : await agent.refresh().catch(() => null);
          if (updated) {
            const liveMode = agent.runtimeInfo?.modeId;
            const liveThinking = agent.runtimeInfo?.thinkingOptionId;
            if (liveMode) requested.mode = liveMode;
            if (liveThinking) requested.thinking = liveThinking;
            requested.options = { ...requested.options, ...agent.options as Options };
            this.backend = { ...backend, controls: agent.controls ?? backend.controls };
            this.selected = requested;
            this.publishConfig();
          }
          const latestUsage = updated ? agent.lastUsage ?? undefined : undefined;
          // Paseo keeps the last snapshot even when the provider is silent on a later turn.
          // Only attribute snapshot usage when a fresh worker or a changed snapshot identifies it.
          const snapshotUsage = !existing || (worker.lastUsage !== undefined && !isDeepStrictEqual(worker.lastUsage, latestUsage ?? null))
            ? latestUsage : undefined;
          if (!outcome.usage) this.recordUsage(backend, signal.aborted ? undefined : snapshotUsage);
          if (!signal.aborted) {
            worker.inFlight = false;
            if (updated) worker.lastUsage = latestUsage ?? null;
            if (!outcome.usage && snapshotUsage) {
              this.emit({ type: "session.usage", sessionId: this.id, turnId: turn.id, usage: snapshotUsage });
            }
            turn.prompts = turn.prompts.filter((prompt) => !prompt.delivered);
            if (turn.prompts.length) return "completed";
            step(turn, backend.label, "answered");
            turn.receipt.answer = backend.label.slice(0, 240);
            turn.receipt.usage = outcome.usage ?? snapshotUsage;
            return "completed";
          }
          const kept = await this.stopWorker(paseo, worker);
          if (kept) {
            worker.inFlight = false;
            worker.lastUsage = kept.lastUsage ?? null;
            step(turn, backend.label, "canceled");
            return "canceled";
          }
        }
        failure = outcome.state === "failed" ? outcome.error : { message: "Backend canceled the turn.", code: "canceled" };
        toolActivity = outcome.state === "failed" && outcome.toolActivity === true;
        if (outcome.state === "failed" && !signal.aborted
          && (backend.id === "opencode" || backend.family === "opencode")
          && failure.code === undefined && failure.message === "Provider returned error") {
          const refreshed = await agent.refresh().catch(() => null);
          rateLimitEvidence = await readOpenCodeRateLimit(
            refreshed?.agent.runtimeInfo?.sessionId, startedAt, refreshed?.agent.cwd ?? this.config.cwd, env, signal,
          );
          if (rateLimitEvidence) {
            failure = { ...failure, code: "429" };
            if (rateLimitEvidence.model && rateLimitEvidence.model !== backend.modelId) {
              limitLabel = rateLimitEvidence.model;
            }
          }
        }
        failureSource = outcome.state === "failed" ? "provider" : "local";
      } catch (error) {
        failure = toError(error);
      }

      await this.archiveWorker(paseo);
      if (signal.aborted || failure.code === "canceled") {
        step(turn, backend.label, "canceled");
        return "canceled";
      }
      const failureDetails = `${failure.message}\n${failure.diagnostic ?? ""}`;
      const classification = classifyFailure(failure, overload, failureSource !== "local");
      if (classification === "terminal") {
        step(turn, backend.label, "failed");
        throw new Error(`${selection}: ${failure.message}`);
      }
      const compaction = failureSource === "provider" && (backend.id === "opencode" || backend.family === "opencode")
        && /^Compaction summary reached the output token limit\.?$/i.test(failure.message.trim());
      const grammar = failureSource === "provider" && /\bfailed\s+to\s+compile\s+structural_tag\s+grammar\b/i.test(failureDetails)
        && /\binitial\s+lexer\s+configuration\s*\(grammar\)\s+(?:(?:is\s+)?too\s+(?:big|large)|exceeds?\s+(?:the\s+)?(?:size\s+)?limit)\b/i.test(failureDetails);
      const fallbackReason = compaction ? "compaction" : grammar ? "tool-grammar"
        : classification === "failed" && !toolActivity ? "failed" : undefined;
      if (fallbackReason) {
        const summary = failure.code === "cheapskate_backend_timeout" ? `${backend.label} was silent and timed out.`
          : fallbackReason === "failed" ? `${backend.label} failed.`
          : `${backend.label} ${compaction ? "could not finish compacting its conversation" : "exceeded its tool-call grammar limit"}.`;
        step(turn, backend.label, fallbackReason);
        change = { reason: fallbackReason === "failed" ? "unavailable" : fallbackReason, from: backend.label };
        exhaustion = fallbackReason === "failed"
          ? `No compatible backend remains after ${backend.label} failed.`
          : `No compatible backend remains. ${summary}`;
        if (index + 1 < chain.length) {
          this.record({
            type: "notification", id: `fallback:${turn.id}:${attemptId}`, level: "warning",
            message: `${summary} ${fallbackReason === "failed" ? "Trying" : "Looking for"} the next compatible backend.`,
          });
        }
        continue;
      }
      if (classification === "failed" && toolActivity) {
        step(turn, backend.label, "failed");
        throw new Error(`${backend.label} failed after tool activity. Check prior work before continuing.`);
      }
      const resetAt = !rateLimitEvidence || rateLimitEvidence.model === backend.modelId
        ? providerResetAt(failure, Date.now()) : undefined;
      if (resetAt !== undefined) limits[selection] = { resetAt, label: backend.label.slice(0, 240) };
      step(turn, limitLabel, "limit", resetAt);
      change = { reason: "limit", from: limitLabel };
      exhaustion = rateLimitEvidence ? `No compatible backend remains after ${limitLabel} hit a provider limit.`
        : `No compatible backend remains after the provider limit: ${failure.message}`;
      if (index + 1 < chain.length) {
        this.record({
          type: "notification", id: `fallback:${turn.id}:${attemptId}`, level: "warning",
          message: `${limitLabel} hit a provider limit. Looking for the next compatible backend.`,
        });
      }
    }
    if (signal.aborted) return "canceled";
    throw new Error(exhaustion ?? "No configured backend can run this message. Open the routing receipt for details.");
  }
}

export async function archiveBackend(paseo: PaseoApi, id: string) {
  const agent = paseo.agents.ref(id);
  const existing = await agent.refresh();
  if (existing && !agent.archivedAt) await agent.archive();
}
