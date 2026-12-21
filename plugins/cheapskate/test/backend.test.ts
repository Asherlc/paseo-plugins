import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { runBackend, type PaseoApi } from "../server/backend.ts";

test("silent backend times out after send and meaningful activity disarms the timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let listener: ((value: { event: unknown }) => void) | undefined;
  let reloadCount = 0;
  const agent = {
    timeline: { subscribe: (callback: typeof listener) => {
      listener = callback;
      return Object.assign(() => {}, { ready: Promise.resolve() });
    } },
    send: async () => {},
    reload: async () => { reloadCount++; return {}; },
  } as unknown as ReturnType<PaseoApi["agents"]["ref"]>;
  const run = (timeoutMs: number) => runBackend({
    agent, isCursor: false, sessionId: "s", turnId: "t", attemptId: "a",
    message: { text: "hello", images: undefined, attachments: undefined },
    signal: new AbortController().signal, emit: () => {}, timeoutMs,
  });

  const timed = run(100);
  await setImmediate();
  t.mock.timers.tick(100);
  await setImmediate();
  assert.deepEqual(await timed, {
    state: "failed",
    error: { message: "The backend was silent for too long. Cheapskate stopped it and will try the next backend.", code: "cheapskate_backend_timeout" },
    toolActivity: false,
  });

  const active = run(100);
  await Promise.resolve();
  await Promise.resolve();
  listener?.({ event: { type: "turn_started", turnId: "turn" } });
  listener?.({ event: { type: "timeline", turnId: "turn", item: { type: "assistant_message", messageId: "m", text: "hello" } } });
  t.mock.timers.tick(100);
  listener?.({ event: { type: "turn_completed", turnId: "turn" } });
  assert.equal((await active).state, "completed");
  await setImmediate();
  assert.equal(reloadCount, 1, "only the silent attempt reloads");
});

test("timeout is terminal when Paseo cannot confirm the worker stopped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agent = {
    timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) },
    send: async () => {},
    reload: async () => null,
  } as unknown as ReturnType<PaseoApi["agents"]["ref"]>;
  const pending = runBackend({
    agent, isCursor: false, sessionId: "s", turnId: "t", attemptId: "a",
    message: { text: "hello", images: undefined, attachments: undefined },
    signal: new AbortController().signal, emit: () => {}, timeoutMs: 10,
  });
  await setImmediate();
  t.mock.timers.tick(10);
  await setImmediate();
  const result = await pending;
  assert.equal(result.state, "failed");
  assert.equal(result.state === "failed" && result.error.code, "cheapskate_backend_disconnect");
  assert.match(result.state === "failed" ? result.error.message : "", /did not confirm/);
});

test("reload's synchronous turn_canceled does not cancel a confirmed timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let listener: ((value: { event: unknown }) => void) | undefined;
  const agent = {
    timeline: { subscribe: (callback: typeof listener) => {
      listener = callback;
      return Object.assign(() => {}, { ready: Promise.resolve() });
    } },
    send: async () => {},
    reload: async () => {
      listener?.({ event: { type: "turn_canceled", turnId: "turn" } });
      return {};
    },
  } as unknown as ReturnType<PaseoApi["agents"]["ref"]>;
  const pending = runBackend({
    agent, isCursor: false, sessionId: "s", turnId: "t", attemptId: "a",
    message: { text: "hello", images: undefined, attachments: undefined },
    signal: new AbortController().signal, emit: () => {}, timeoutMs: 10,
  });
  await setImmediate();
  listener?.({ event: { type: "turn_started", turnId: "turn" } });
  t.mock.timers.tick(10);
  await setImmediate();
  const result = await pending;
  assert.equal(result.state, "failed");
  assert.equal(result.state === "failed" && result.error.code, "cheapskate_backend_timeout");
});
