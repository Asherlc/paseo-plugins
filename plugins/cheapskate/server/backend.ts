import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ProviderEventSchema,
  type ProviderContent,
  type ProviderError,
  type ProviderEvent,
  type ProviderUsage,
} from "@getpaseo/plugin/server/provider";

export type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;

export type Message = {
  text: string;
  images: NonNullable<Parameters<PaseoAgentHandle["send"]>[1]>["images"];
  attachments: NonNullable<Parameters<PaseoAgentHandle["send"]>[1]>["attachments"];
};

export function parseMessage(content: ProviderContent[]): Message {
  const text: string[] = [];
  const images: NonNullable<Message["images"]> = [];
  const attachments: NonNullable<Message["attachments"]> = [];
  for (const part of content) {
    if (part.type === "text" && !("mimeType" in part)) {
      text.push(part.text);
    } else if (part.type === "image") {
      images.push({ data: part.data, mimeType: part.mimeType });
    } else if (part.type === "forge_change_request" || part.type === "forge_issue") {
      if (!part.forge) throw new Error("The forge attachment is missing its provider.");
      attachments.push({ ...part, forge: part.forge });
    } else {
      attachments.push(part);
    }
  }
  return {
    text: text.join("\n\n"),
    images: images.length ? images : undefined,
    attachments: attachments.length ? attachments : undefined,
  };
}

type BackendOutcome =
  | { state: "completed"; usage?: ProviderUsage }
  | { state: "canceled"; meaningful?: boolean }
  | { state: "failed"; error: ProviderError; toolActivity?: boolean };

const cursorPlanNotice = "Upgrade your plan to continue";

export async function runBackend({
  agent, isCursor, sessionId, turnId, attemptId, message, signal, emit, timeoutMs,
}: {
  agent: PaseoAgentHandle;
  isCursor: boolean;
  sessionId: string;
  turnId: string;
  attemptId: string;
  message: Message;
  signal: AbortSignal;
  emit(event: ProviderEvent): void;
  timeoutMs?: number;
}): Promise<BackendOutcome> {
  const completion = Promise.withResolvers<BackendOutcome>();
  const cancel = () => completion.resolve({ state: "canceled", meaningful });
  const prefix = `${turnId}:${attemptId}:`;
  const pending = new Set<string>();
  let activeTurnId: string | undefined;
  let started = false;
  let toolActivity = false;
  let accepting = false;
  let disconnected = false;
  let textItem: { type: "assistant_message" | "reasoning"; key?: string; id: string; text: string } | undefined;
  let checkingCursorPlanNotice = isCursor;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let meaningful = false;
  let stoppingForTimeout = false;

  function meaningfulActivity() {
    meaningful = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  function armTimeout() {
    if (meaningful || timer || timeoutMs === undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      stoppingForTimeout = true;
      void agent.reload().then((result) => {
        if (!result) throw new Error("Paseo did not confirm that the backend stopped.");
        completion.resolve({ state: "failed", error: {
          message: "The backend was silent for too long. Cheapskate stopped it and will try the next backend.",
          code: "cheapskate_backend_timeout",
        }, toolActivity });
      }).catch((error: unknown) => {
        completion.resolve({ state: "failed", error: {
          message: `The backend timed out and could not be stopped safely: ${error instanceof Error ? error.message : "stop failed"}`,
          code: "cheapskate_backend_disconnect",
        }, toolActivity });
      });
    }, timeoutMs);
  }

  function publishText({ type, id, text }: NonNullable<typeof textItem>) {
    emit({ type: "timeline.item", sessionId, item: { type, id, text } });
  }

  function flushCursorPlanNotice() {
    if (!checkingCursorPlanNotice || textItem?.type !== "assistant_message") return;
    checkingCursorPlanNotice = false;
    publishText(textItem);
  }

  function forward(event: unknown) {
    const parsed = ProviderEventSchema.safeParse(event);
    if (parsed.success) emit(parsed.data);
    return parsed.success;
  }

  function disconnect(message: string) {
    disconnected = true;
    completion.resolve({ state: "failed", error: { message, code: "cheapskate_backend_disconnect" }, toolActivity });
  }

  const unsubscribe = agent.timeline.subscribe(({ event }) => {
    if (signal.aborted || disconnected) return;
    if (event.type === "subscription_restored" || event.type === "replacement" || event.type === "error") {
      disconnect("Cheapskate lost the backend timeline. Send a new message to continue.");
      return;
    }
    if (!accepting) return;
    if (event.type === "turn_started") {
      activeTurnId = event.turnId;
      started = true;
      return;
    }
    if (!started || ("turnId" in event && event.turnId && activeTurnId && event.turnId !== activeTurnId)) return;

    switch (event.type) {
      case "turn_completed": {
        meaningfulActivity();
        // Cursor sends this limit as assistant text followed by a normal completion.
        if (checkingCursorPlanNotice && textItem?.type === "assistant_message" && textItem.text.trim() === cursorPlanNotice) {
          checkingCursorPlanNotice = false;
          completion.resolve({ state: "failed", error: { message: cursorPlanNotice, code: "usage_limit_reached" } });
          break;
        }
        flushCursorPlanNotice();
        const usage = event.usage;
        if (usage) emit({ type: "session.usage", sessionId, turnId, usage });
        completion.resolve({ state: "completed", usage });
        break;
      }
      case "turn_canceled":
        if (stoppingForTimeout) break;
        if (timer) clearTimeout(timer);
        timer = undefined;
        completion.resolve({ state: "canceled", meaningful });
        break;
      case "turn_failed":
        meaningfulActivity();

        if (isCursor && event.error === "Internal error: Increase limits for faster responses You're out of usage. Switch to Auto, or increase your limit to continue.") {
          completion.resolve({ state: "failed", error: { message: event.error, code: "usage_limit_reached" }, toolActivity });
          break;
        }
        completion.resolve({ state: "failed", error: { message: event.error, code: event.code, diagnostic: event.diagnostic }, toolActivity });
        break;
      case "permission_requested": {
        meaningfulActivity();
        flushCursorPlanNotice();
        const { id, name, kind, title, description, actions } = event.request;
        pending.add(id);
        const permissionId = prefix + id;
        const sent = forward({
          type: "session.permission", sessionId, request: { ...event.request, id: permissionId },
        });
        if (!sent) {
          // A vendor detail may be richer than the plugin protocol can carry.
          emit({
            type: "session.permission", sessionId,
            request: { id: permissionId, name, kind, title, description, actions },
          });
        }
        break;
      }
      case "permission_resolved":
        pending.delete(event.requestId);
        emit({ type: "session.permission_resolved", sessionId, permissionId: prefix + event.requestId });
        break;
      case "timeline": {
        const item = event.item;
        if (item.type === "tool_call") toolActivity = true;
        if (item.type === "tool_call" || ((item.type === "assistant_message" || item.type === "reasoning")
          && item.text.trim() && !(item.type === "assistant_message" && item.text.startsWith("[System Error]")))) {
          meaningfulActivity();
        }
        // The wrapper already emitted the user's message. Backend errors are handled by routing.
        if (item.type === "user_message" || item.type === "error" || item.type === "plugin") break;
        if (item.type === "assistant_message" || item.type === "reasoning") {
          // Paseo emits a synthetic assistant row before reporting a provider failure.
          if (item.type === "assistant_message" && item.text.startsWith("[System Error]")) break;
          const key = item.type === "assistant_message" ? item.messageId : undefined;
          if (textItem?.type !== item.type || textItem.key !== key) {
            flushCursorPlanNotice();
            textItem = { type: item.type, key, id: prefix + crypto.randomUUID(), text: "" };
          }
          textItem.text += item.text;
          if (checkingCursorPlanNotice && item.type === "assistant_message") {
            if (cursorPlanNotice.startsWith(textItem.text.trim())) break;
            checkingCursorPlanNotice = false;
          }
          publishText(textItem);
          break;
        }
        flushCursorPlanNotice();
        textItem = undefined;
        const id = prefix + (item.type === "tool_call" ? item.callId : item.type);
        forward({
          type: "timeline.item", sessionId,
          item: { ...item, id, ...(item.type === "tool_call" ? { callId: id } : {}) },
        });
        break;
      }
    }
  });

  signal.addEventListener("abort", cancel, { once: true });
  try {
    await unsubscribe.ready;
    if (signal.aborted) return { state: "canceled", meaningful };
    if (disconnected) return await completion.promise;
    accepting = true;
    try {
      await agent.send(message.text, { images: message.images, attachments: message.attachments });
      armTimeout();
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code : undefined;
      const normalizedCode = code?.toLowerCase().replaceAll("-", "_");
      const uncertainTimeout = normalizedCode === "daemon_request_timeout";
      const structuredTerminal = normalizedCode && [
        "canceled", "invalid_request", "invalid_argument", "request_invalid", "bad_request",
      ].includes(normalizedCode);
      if (disconnected && !structuredTerminal) return await completion.promise;
      return {
        state: "failed",
        error: {
          message: uncertainTimeout
            ? "The backend request timed out before delivery could be confirmed. Check prior work before retrying."
            : error instanceof Error ? error.message : "The backend rejected the message.",
          code: structuredTerminal ? code : uncertainTimeout || started || disconnected
            ? "cheapskate_backend_disconnect" : code ?? "cheapskate_backend_send",
        },
        toolActivity,
      };
    }
    return await completion.promise;
  } finally {
    if (timer) clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    unsubscribe();
    flushCursorPlanNotice();
    for (const id of pending) {
      emit({ type: "session.permission_resolved", sessionId, permissionId: prefix + id });
    }
  }
}
