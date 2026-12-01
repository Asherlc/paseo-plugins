import assert from "node:assert/strict";
import { test } from "node:test";
import { queryDeepWiki } from "../server/wiki";

test("calls the repo question tool and scopes Devin credentials to authenticated MCP", async () => {
  for (const service of ["devin", "public"] as const) {
    const calls: string[] = [];
    const request: typeof fetch = async (input, options) => {
      if (String(input) === "https://api.github.com/repos/example/project") {
        assert.equal(service, "public");
        assert.equal(new Headers(options?.headers).get("authorization"), null);
        assert.equal(options?.body, undefined);
        calls.push("github.visibility");
        return Response.json({ private: false, visibility: "public" });
      }
      assert.equal(String(input), service === "devin" ? "https://mcp.devin.ai/mcp" : "https://mcp.deepwiki.com/mcp");
      const headers = new Headers(options?.headers);
      assert.equal(headers.get("authorization"), service === "devin" ? "Bearer fixture-token" : null);
      assert.equal(headers.get("x-org-id"), service === "devin" ? "org-test" : null);
      assert.equal(options?.redirect, "error");
      const message = JSON.parse(String(options?.body));
      calls.push(message.method);
      if (message.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0", id: message.id,
          result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } },
        });
      }
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
      assert.deepEqual(message.params, {
        name: "ask_wiki_question",
        arguments: { repoName: "example/project", question: "Where is routing implemented?" },
      });
      return Response.json({
        jsonrpc: "2.0", id: message.id,
        result: { content: [{ type: "text", text: "See [routing](https://github.com/example/project)." }] },
      });
    };
    assert.match(await queryDeepWiki({
      service, token: "fixture-token", orgId: "org-test",
      repo: "example/project", question: "Where is routing implemented?",
    }, request), /\[routing\]\(https:\/\/github\.com/);
    assert.deepEqual(calls, [
      ...(service === "public" ? ["github.visibility"] : []),
      "initialize", "notifications/initialized", "tools/call",
    ]);
  }
});

test("blocks public DeepWiki unless GitHub verifies the repository is public", async () => {
  for (const [response, reason] of [
    [new Response(null, { status: 404 }), /public GitHub repository/],
    [Response.json({ private: true, visibility: "private" }), /public GitHub repository/],
    [new Response("Rate limited", { status: 429 }), /Could not verify repository visibility/],
  ] as const) {
    const requests: string[] = [];
    const request: typeof fetch = async (input) => {
      requests.push(String(input));
      return response;
    };
    await assert.rejects(queryDeepWiki({
      service: "public", repo: "example/project", question: "Where is routing implemented?",
    }, request), reason);
    assert.deepEqual(requests, ["https://api.github.com/repos/example/project"]);
  }
});

test("reports a rejected Devin token without including provider response text", async () => {
  await assert.rejects(queryDeepWiki({
    service: "devin", token: "fixture-token", repo: "example/project", question: "Where is routing implemented?",
  }, async () => new Response("private details", { status: 401 })), {
    message: "Devin rejected the API token. Check Devin settings.",
  });
});
