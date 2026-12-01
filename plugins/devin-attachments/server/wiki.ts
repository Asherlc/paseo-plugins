import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { githubRepoFromRemote } from "../shared/workspace";

const run = promisify(execFile);

export async function repositoryForDirectory(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["remote", "get-url", "origin"], { cwd, timeout: 5000 });
    return githubRepoFromRemote(stdout) ?? null;
  } catch {
    return null;
  }
}

async function publicRepository(repo: string, request: typeof fetch, signal?: AbortSignal) {
  try {
    const path = repo.split("/").map(encodeURIComponent).join("/");
    const timeout = AbortSignal.timeout(8000);
    const response = await request(`https://api.github.com/repos/${path}`, {
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return false;
    const result = await response.json() as { private?: boolean; visibility?: string };
    return result.private === false && (!result.visibility || result.visibility === "public");
  } catch {
    return false;
  }
}

export async function queryDeepWiki({
  repo,
  question,
  service,
  token,
  orgId,
}: {
  repo: string;
  question: string;
  service: "devin" | "public";
  token?: string;
  orgId?: string;
}, request: typeof fetch = fetch, signal?: AbortSignal) {
  const authenticated = service === "devin";
  if (authenticated && !token) throw new Error("Configure a Devin API token in Settings.");
  if (!authenticated && !await publicRepository(repo, request, signal)) {
    throw new Error("Public DeepWiki requires a public GitHub repository. Choose Devin for private repositories.");
  }
  const url = new URL(authenticated ? "https://mcp.devin.ai/mcp" : "https://mcp.deepwiki.com/mcp");
  const headers = new Headers();
  if (authenticated) {
    headers.set("Authorization", `Bearer ${token}`);
    if (orgId) headers.set("X-Org-Id", orgId);
  }
  const client = new Client({ name: "paseo-devin", version: "0.2.0" });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: (input, init) => request(input, { ...init, redirect: "error" }),
  });
  try {
    await client.connect(transport, { signal, timeout: 12_000 });
    const result = await client.callTool({
      name: "ask_wiki_question",
      arguments: { repoName: repo, question },
    }, undefined, { signal, timeout: 110_000 });
    if (result.isError || !Array.isArray(result.content)) throw new Error();
    const answer = result.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n\n")
      .trim();
    if (!answer) throw new Error();
    return answer;
  } catch {
    throw new Error("DeepWiki could not answer. Check repository access and indexing.");
  } finally {
    await client.close().catch(() => {});
  }
}
