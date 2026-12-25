import assert from "node:assert/strict";
import test from "node:test";
import { prepareHandoff, rememberHandoff } from "../server/handoff.ts";
import { classifyFailure, providerResetAt, startingBackend } from "../server/routing.ts";
import { billingDecision, findPreset, preferences, primarySelection } from "../shared/settings.ts";

test("quota and rate limits advance the chain", () => {
  assert.equal(classifyFailure({ message: "Provider error", code: "usage_limit_reached" }, false, true), "limit");
  assert.equal(classifyFailure({ message: "HTTP 429 Too Many Requests" }, false, true), "limit");
  assert.equal(classifyFailure({ message: "You’ve hit your limit · resets 3pm" }, false, true), "limit");
});

test("Command Code daily quota errors advance the chain", () => {
  const message = "POST /v1/generate → 429 error: You've used all 1000 free Glyph Cluster requests for today. Your quota resets at 2026-12-26T00:00:00.000Z. Run /model or -m to pick another model.\nhttps://commandcode.ai/models";
  const failure = { message, code: "-32603", diagnostic: message + ' | code=-32603 | data={"status":429,"kind":"usage_limit","window":"daily","resetsAt":"2026-12-26T00:00:00.000Z"}' };
  assert.equal(classifyFailure(failure, false, true), "limit");
  assert.equal(classifyFailure({ message }, false, true), "limit");
  assert.equal(classifyFailure({ message: "Provider returned error", code: "-32603", diagnostic: 'data={"status":429}' }, false, true), "limit");
  assert.equal(classifyFailure({ message: "Script failed at line 429", code: "-32603" }, false, true), "failed");
  assert.equal(classifyFailure(failure, false, false), "terminal");
  assert.equal(providerResetAt(failure, Date.parse("2026-12-25T22:40:54Z")), Date.parse("2026-12-26T00:00:00.000Z"));
});

test("provider failures advance by default while overload remains opt-in", () => {
  assert.equal(classifyFailure({ message: "Provider returned error", code: "provider_error" }, false, true), "failed");
  assert.equal(classifyFailure({ message: "HTTP 403 synthetic harness restriction", code: "provider_error" }, false, true), "failed");
  assert.equal(classifyFailure({ message: "Provider overloaded", code: "overloaded_error" }, false, true), "terminal");
  assert.equal(classifyFailure({ message: "Provider overloaded", code: "overloaded_error" }, true, true), "failed");
  assert.equal(classifyFailure({ message: "Provider overloaded" }, false, true), "terminal");
  assert.equal(classifyFailure({ message: "Provider overloaded" }, true, true), "failed");
  assert.equal(classifyFailure({ message: "Invalid model configuration", code: "invalid_request" }, true, true), "terminal");
  assert.equal(classifyFailure({ message: "Canceled by user", code: "canceled" }, true, true), "terminal");
  assert.equal(classifyFailure({ message: "Permission mode mismatch", code: "permission_mismatch" }, true, true), "terminal");
  assert.equal(classifyFailure({ message: "Timeline unavailable", code: "cheapskate_backend_disconnect" }, true, true), "terminal");
  assert.equal(classifyFailure({ message: "Local handoff failed" }, false, false), "terminal");
  assert.equal(classifyFailure({ message: "Local handoff failed: rate limit exceeded" }, false, false), "terminal");
});

test("invalid requests stay terminal without an error code", () => {
  assert.equal(classifyFailure({ message: "invalid request: messages.0 is malformed" }, false, true), "terminal");
  assert.equal(classifyFailure({ message: "invalid_request_error: unsupported attachment type" }, false, true), "terminal");
});

test("diagnostic-only overload needs opt-in", () => {
  const failure = { message: "Provider returned error", diagnostic: "Upstream reported an error: provider overloaded; try later." };
  assert.equal(classifyFailure(failure, false, true), "terminal");
  assert.equal(classifyFailure(failure, true, true), "failed");
});

test("legacy chains keep their routing settings, and named models use stable IDs", () => {
  const settings = preferences.schema.parse({ chain: "codex/example", overload: true });
  assert.equal(findPreset(settings)?.billing, "allow");
  assert.equal(findPreset(settings)?.chain, "codex/example");
  assert.equal(findPreset(settings, "chain-removed"), undefined);
  const named = preferences.schema.parse({ ...settings, presets: [{ id: "chain-free", name: "Free Only", chain: "opencode/example", billing: "free-only" }] });
  assert.equal(findPreset(named, "chain-free")?.chain, "opencode/example");
});

test("guarded chains treat unclassified billing as potentially paid", () => {
  assert.equal(billingDecision("allow", undefined), "run");
  assert.equal(billingDecision("ask", "free"), "run");
  assert.equal(billingDecision("ask", undefined), "ask");
  assert.equal(billingDecision("ask", "paid"), "ask");
  assert.equal(billingDecision("free-only", undefined), "skip");
  assert.equal(billingDecision("free-only", "paid"), "skip");
  assert.equal(billingDecision("free-only", "free"), "run");
  const settings = preferences.schema.parse({
    chain: "codex/paid\ncodex/unknown\nopencode/free",
    billing: "free-only",
    costs: { "codex/paid": "paid", "opencode/free": "free" },
  });
  assert.equal(primarySelection(settings), "opencode/free");
});

test("recovery uses explicit provider timing and otherwise keeps the active backend", () => {
  const now = Date.parse("2026-11-18T05:00:00Z");
  assert.equal(providerResetAt({ message: "Rate limit exceeded", diagnostic: "Retry-After: 45" }, now), now + 45000);
  assert.equal(providerResetAt({ message: "Quota exceeded. Reset at 2026-11-18T05:02:00Z" }, now), now + 120000);
  assert.equal(providerResetAt({ message: "You hit your limit. Resets 3pm" }, now), undefined);
  assert.equal(providerResetAt({ message: "Quota exceeded. Retry-After: 0" }, now), undefined);
  const chain = ["a", "b", "c"];
  const limits = { a: { resetAt: now + 1000, label: "A" }, b: { resetAt: now - 1000, label: "B" } };
  assert.equal(startingBackend(chain, "c", limits, false, false, now), "c");
  assert.equal(startingBackend(chain, "c", limits, true, false, now), "b");
  assert.equal(startingBackend(chain, "c", limits, true, false, now + 1001), "a");
  assert.equal(startingBackend(chain, "c", limits, false, true, now), "a");
});

function handoffPrompt(recent: Parameters<typeof prepareHandoff>[0]["recent"], latest: string, window?: number) {
  return prepareHandoff({ recent, latest, window, isCurrent: (id) => id === "current", signal: new AbortController().signal });
}

test("handoff includes the latest request and bounded context, excluding reasoning and tool payloads", async () => {
  const previous = [
    { type: "reasoning", text: "internal thinking" },
    { type: "user_message", text: "initial request" },
    { type: "assistant_message", text: "x".repeat(20_000) },
    { type: "tool_call", name: "Edit", status: "completed", text: "tool contents" },
  ];
  const prompt = await handoffPrompt(previous, "latest user request", 1000);
  assert.match(prompt, /initial request/);
  assert.match(prompt, /Tool activity: Edit \(completed\)/);
  assert.match(prompt, /latest user request$/);
  assert.doesNotMatch(prompt, /internal thinking|tool contents/);
  assert.ok(prompt.length < 3000);
  assert.equal(await handoffPrompt([], "plain prompt"), "plain prompt");
});

test("a fitting handoff retains older conversation and complete messages", async () => {
  const prompt = await handoffPrompt([
    { type: "user_message", text: "The opening requirement" },
    ...Array.from({ length: 20 }, () => ({ type: "assistant_message", text: "Older progress" })),
    { type: "assistant_message", text: "Complete detail: " + "a".repeat(3000) },
  ], "Continue", 20_000);
  assert.match(prompt, /The opening requirement/);
  assert.ok(prompt.includes("Complete detail: " + "a".repeat(3000)));
  assert.ok(prompt.endsWith("Continue"));
});

test("a large handoff keeps the opening requirement and recent detail within the destination budget", async () => {
  const prompt = await handoffPrompt([
    { type: "user_message", text: "Opening requirement: preserve the migration history" },
    { type: "assistant_message", text: "Old detail: " + "🚀".repeat(2000) },
    { type: "assistant_message", text: "Most recent progress and next step" },
  ], "Continue", 1000);
  assert.match(prompt, /Opening requirement: preserve the migration history/);
  assert.match(prompt, /Most recent progress and next step/);
  assert.match(prompt, /Some earlier conversation was omitted/);
  assert.ok(Buffer.byteLength(prompt) <= 2250);
});

test("a large text attachment takes priority over handoff history", async () => {
  const prompt = await prepareHandoff({
    recent: [{ type: "user_message", text: "Older requirement" }],
    isCurrent: (id) => id === "current", latest: "Review this attachment", attachmentTextBytes: 2200,
    window: 1000, signal: new AbortController().signal,
  });
  assert.equal(prompt, "Review this attachment");
});

test("an oversized assistant update is excerpted even after a trailing tool entry", async () => {
  const prompt = await handoffPrompt([
    ...Array.from({ length: 30 }, () => ({ type: "user_message", text: "Older requirement ".repeat(30) })),
    { type: "assistant_message", text: "Latest substantive progress: " + "🚀".repeat(2000) },
    { type: "tool_call", name: "Status", status: "completed" },
  ], "Continue", 1000);
  assert.match(prompt, /Latest substantive progress/);
  assert.match(prompt, /Tool activity: Status/);
  assert.ok(Buffer.byteLength(prompt) <= 2250);
});

test("a handoff archive excludes the active request even if that request left the replay buffer", async () => {
  let archive = rememberHandoff(undefined, { type: "user_message", text: "Opening requirement" });
  archive = rememberHandoff(archive, { type: "user_message", text: "Repeat this text", clientMessageId: "earlier" });
  archive = rememberHandoff(archive, { type: "user_message", text: "Repeat this text", clientMessageId: "current" });
  const prompt = await prepareHandoff({
    timeline: { refetch: async () => { throw new Error("Timeline unavailable"); } },
    archive, recent: [], isCurrent: (id) => id === "current", latest: "Repeat this text", signal: new AbortController().signal,
  });
  assert.match(prompt, /Opening requirement/);
  assert.equal(prompt.match(/Repeat this text/g)?.length, 2);
});

test("canceling a handoff releases a pending timeline read", async () => {
  const stop = new AbortController();
  const lookup = Promise.withResolvers<never>();
  const result = prepareHandoff({
    timeline: { refetch: () => lookup.promise },
    recent: [{ type: "user_message", text: "Saved requirement" }],
    isCurrent: (id) => id === "current", latest: "Continue", signal: stop.signal,
  });
  stop.abort();
  const timeout = Symbol("timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const prompt = await Promise.race([result, new Promise<typeof timeout>((resolve) => {
      timer = setTimeout(() => resolve(timeout), 50);
    })]);
    assert.notEqual(prompt, timeout);
    assert.match(String(prompt), /Saved requirement/);
  } finally {
    clearTimeout(timer);
    lookup.reject(new Error("Timeline read ended"));
    await result;
  }
});

test("handoff redacts recognized credentials from historical text", async () => {
  const token = "ghp_" + "s".repeat(36);
  const key = "sk-proj-" + "x".repeat(48);
  const prompt = await handoffPrompt([
    { type: "user_message", text: "Old GitHub token " + token },
    { type: "assistant_message", text: "Old OpenAI key " + key },
  ], "Continue with the previous task.");
  assert.doesNotMatch(prompt, new RegExp(token + "|" + key));
  assert.match(prompt, /Old GitHub token \[REDACTED\]/);
  assert.match(prompt, /Old OpenAI key \[REDACTED\]/);
  assert.match(prompt, /Continue with the previous task\.$/);
});
