import { test } from "node:test";
import assert from "node:assert/strict";
import { preservesAuthorization } from "../server/permissions.ts";
import type { Launch } from "../server/contracts.ts";
const profile = (provider: string, modeId: string, options?: Record<string, unknown>): Launch => ({ provider, model: "review-model", modeId, ...(options ? { options } : {}) });
test("read-only OpenCode and Claude mappings preserve explicit denial", () => {
  const open = profile("opencode", "plan", { permission: "deny", auto_accept: false });
  const claude = profile("claude", "plan");
  assert.equal(preservesAuthorization(open, claude, "opencode", "claude"), true);
  assert.equal(preservesAuthorization(claude, open, "claude", "opencode"), true);
  assert.equal(preservesAuthorization(claude, profile("opencode", "plan"), "claude", "opencode"), false);
});
test("permission labels cannot elevate native modes or automatic approval", () => {
  const source = profile("opencode", "plan", { permission: "deny", auto_accept: false });
  assert.equal(preservesAuthorization(source, profile("codex", "full-access"), "opencode", "codex"), false);
  assert.equal(preservesAuthorization(source, profile("opencode", "build"), "opencode", "opencode"), false);
  assert.equal(preservesAuthorization(source, profile("opencode", "plan", { permission: "allow", auto_accept: true }), "opencode", "opencode"), false);
  assert.equal(preservesAuthorization(profile("claude", "default"), profile("claude", "plan"), "claude", "claude"), true);
});
test("Codex workspace sandbox never becomes unrestricted cross-harness write access", () => {
  assert.equal(preservesAuthorization(profile("codex", "auto"), profile("claude", "acceptEdits"), "codex", "claude"), false);
  assert.equal(preservesAuthorization(profile("codex", "auto"), profile("claude", "plan"), "codex", "claude"), true);
  assert.equal(preservesAuthorization(profile("codex", "full-access"), profile("claude", "acceptEdits"), "codex", "claude"), true);
});
test("unknown modes/options fail closed except exact settings on the same provider", () => {
  const custom = profile("custom", "special", { vendorPolicy: { safe: true } });
  assert.equal(preservesAuthorization(custom, { ...custom, model: "new" }, "unknown", "unknown"), true);
  assert.equal(preservesAuthorization(custom, { ...custom, options: {} }, "unknown", "unknown"), false);
  assert.equal(preservesAuthorization(custom, { ...custom, provider: "other" }, "unknown", "unknown"), false);
  assert.equal(preservesAuthorization(profile("claude", "plan", { dangerous: true }), profile("opencode", "plan", { permission: "deny", auto_accept: false }), "claude", "opencode"), false);
  assert.equal(preservesAuthorization(profile("claude", "plan"), profile("other", "plan", { permission: {} }), "claude", "opencode"), false);
});
test("provider aliases use explicit native family mappings and prototype names are opaque", () => {
  assert.equal(preservesAuthorization(profile("claude-login", "plan"), profile("opencode-login", "plan", { permission: "deny", auto_accept: false }), "claude", "opencode"), true);
  assert.equal(preservesAuthorization(profile("one", "constructor"), profile("two", "plan"), "constructor", "claude"), false);
  assert.equal(preservesAuthorization(profile("one", "constructor"), profile("two", "plan"), "claude", "claude"), false);
});
