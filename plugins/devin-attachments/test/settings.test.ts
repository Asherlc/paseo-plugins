import assert from "node:assert/strict";
import { test } from "node:test";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { attachmentBytes, attachmentInfo } from "../shared/attachments";
import { connectionSettings } from "../shared/settings";

test("connection settings provide defaults and normalize pasted values", () => {
  assert.deepEqual(connectionSettings.schema.parse({}), {
    token: "",
    host: "amplitude.devinenterprise.com",
    orgId: "",
    sessionId: "",
  });
  assert.deepEqual(connectionSettings.schema.parse({
    token: " test-token ",
    host: " TENANT.DEVINENTERPRISE.COM ",
    orgId: " org-example ",
    sessionId: " devin-example ",
  }), {
    token: "test-token",
    host: "tenant.devinenterprise.com",
    orgId: "org-example",
    sessionId: "devin-example",
  });
});

test("connection settings reject invalid hostnames, IDs, and token whitespace", () => {
  for (const values of [
    { host: "https://tenant.devinenterprise.com" },
    { host: "api.devin.ai" },
    { host: "tenant.devinenterprise.com/attachments" },
    { orgId: "devin-example" },
    { sessionId: "org-example" },
    { token: "Bearer test-token" },
    { token: "test-token\r\nX-Extra: header" },
  ]) {
    assert.equal(connectionSettings.schema.safeParse(values).success, false);
  }
});

test("saving connection settings replaces the resolver and rejects stale attachment requests", async ({ mock }) => {
  const uuid = "14c480d0-64f3-410d-aa45-938128d70c66";
  const current = {
    status: "ready" as const,
    revision: "before",
    values: connectionSettings.schema.parse({ host: "first.devinenterprise.com" }),
  };
  type Handler = (input: RpcInput<typeof attachmentInfo>) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const requests: string[] = [];
  mock.method(globalThis, "fetch", async (url: URL) => {
    requests.push(url.href);
    return new Response(new Uint8Array([url.hostname.startsWith("first") ? 1 : 2]));
  });
  const server = {
    registerSettings: () => ({ read: async () => current }),
    handle(contract: { name: string }, handler: Handler) {
      handlers.set(contract.name, handler);
    },
  } as unknown as PluginServerContext;

  contribute(server);
  const loadInfo = handlers.get(attachmentInfo.name)!;
  const loadBytes = handlers.get(attachmentBytes.name)!;
  assert.deepEqual(await loadInfo({ uuid, settingsRevision: "before" }), {
    filename: uuid,
    contentType: "application/octet-stream",
  });
  assert.deepEqual(await loadBytes({ uuid, settingsRevision: "before" }), new Uint8Array([1]));

  current.values = connectionSettings.schema.parse({ host: "second.devinenterprise.com" });
  current.revision = "after";
  assert.deepEqual(await loadInfo({ uuid, settingsRevision: "before" }), { error: "Devin settings changed" });
  assert.deepEqual(await loadBytes({ uuid, settingsRevision: "after" }), new Uint8Array([2]));
  assert.deepEqual(requests, [
    `https://first.devinenterprise.com/attachments/${uuid}`,
    `https://second.devinenterprise.com/attachments/${uuid}`,
  ]);
});
