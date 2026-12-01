import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";
import { pathSegment } from "../shared/attachments";
import { previewUrl } from "../shared/workspace";

const apiOrigin = "https://api.devin.ai";
const pageSize = 100;
const timeoutMs = 14_000;

function responseFailure(status: number): never {
  if (status === 401 || status === 403) throw new Error("auth required");
  if (status === 404) throw new Error("session not found");
  throw new Error("Devin request failed");
}

async function fetchJson(url: URL, token: string, request: typeof fetch, method = "GET"): Promise<unknown> {
  const response = await request(url, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => { throw new Error("Devin request failed"); });
  if (!response.ok) {
    await response.body?.cancel();
    responseFailure(response.status);
  }
  return response.json().catch(() => { throw new Error("Devin request failed"); });
}

const httpsUrl = z.url({ protocol: /^https$/ });
const sessionResponse = z.object({
  title: z.string().nullish(),
  url: httpsUrl,
  status: z.string(),
  pull_requests: z.array(z.object({ pr_url: httpsUrl, pr_state: z.string().nullish() })),
});

export async function getSession(
  ref: { orgId: string; sessionId: string },
  token: string,
  request: typeof fetch = fetch,
): Promise<{
  title: string;
  url: string;
  status: string;
  pullRequests: Array<{ url: string; state: string }>;
}> {
  const url = new URL(
    `/v3/organizations/${encodeURIComponent(ref.orgId)}/sessions/${encodeURIComponent(ref.sessionId)}`,
    apiOrigin,
  );
  const data = await fetchJson(url, token, request);
  const parsed = sessionResponse.safeParse(data);
  if (!parsed.success) throw new Error("Devin request failed");
  return {
    title: parsed.data.title ?? "",
    url: parsed.data.url,
    status: parsed.data.status,
    pullRequests: parsed.data.pull_requests.map((pr) => ({
      url: pr.pr_url,
      state: pr.pr_state ?? "",
    })),
  };
}

const sessionAttachment = z.object({
  attachment_id: pathSegment,
  name: pathSegment,
  url: z.string(),
  content_type: z.string().nullish(),
  source: z.enum(["devin", "user"]),
});

const attachmentsList = z.union([
  z.array(z.unknown()),
  z.object({ items: z.array(z.unknown()) }),
]);

export async function getSessionAttachments(
  ref: { orgId: string; sessionId: string },
  token: string,
  request: typeof fetch = fetch,
): Promise<Array<{ id: string; filename: string; url: string; contentType?: string }>> {
  const url = new URL(
    `/v3/organizations/${encodeURIComponent(ref.orgId)}/sessions/${encodeURIComponent(ref.sessionId)}/attachments`,
    apiOrigin,
  );
  const data = await fetchJson(url, token, request);
  const parsedList = attachmentsList.safeParse(data);
  if (!parsedList.success) throw new Error("Devin request failed");
  const rawItems = Array.isArray(parsedList.data) ? parsedList.data : parsedList.data.items;
  const results: Array<{ id: string; filename: string; url: string; contentType?: string }> = [];
  for (const candidate of rawItems) {
    const parsed = sessionAttachment.safeParse(candidate);
    if (!parsed.success) continue;
    const { attachment_id, name, url: attachmentUrl, content_type, source } = parsed.data;
    if (source !== "devin") continue;
    results.push({
      id: attachment_id,
      filename: name,
      url: attachmentUrl,
      ...(content_type ? { contentType: content_type } : {}),
    });
  }
  return results;
}

const messageItem = z.object({
  event_id: z.string(),
  source: z.string(),
  message: z.string(),
});
const messagesResponse = z.object({
  end_cursor: z.string().nullable().optional(),
  has_next_page: z.boolean().default(false).optional(),
  items: z.array(messageItem),
});

const previewUrlPattern = /https:\/\/[a-z0-9-]+\.preview\.devinapps\.com[^\s"'<>()\[\]{}]*/gi;
const trailingMarkdownPunctuation = /[.,;:!?)]+$/;

function* previewCandidates(node: Nodes): Generator<string> {
  if (node.type === "link") {
    yield node.url;
  } else if (node.type === "text") {
    for (const [url] of node.value.matchAll(previewUrlPattern)) {
      yield url.replace(trailingMarkdownPunctuation, "");
    }
  } else if ("children" in node) {
    for (const child of node.children) yield* previewCandidates(child);
  }
}

export async function getSessionPreviews(
  ref: { orgId: string; sessionId: string },
  token: string,
  cursor?: string,
  request: typeof fetch = fetch,
): Promise<{ urls: string[]; next?: string }> {
  const url = new URL(
    `/v3/organizations/${encodeURIComponent(ref.orgId)}/sessions/${encodeURIComponent(ref.sessionId)}/messages`,
    apiOrigin,
  );
  url.searchParams.set("first", String(pageSize));
  if (cursor) url.searchParams.set("after", cursor);
  const data = await fetchJson(url, token, request);
  const parsed = messagesResponse.safeParse(data);
  if (!parsed.success) throw new Error("Devin request failed");
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const item of parsed.data.items) {
    if (item.source !== "devin") continue;
    for (const candidate of previewCandidates(fromMarkdown(item.message))) {
      const link = previewUrl.safeParse(candidate);
      if (link.success && !seen.has(link.data)) {
        seen.add(link.data);
        urls.push(link.data);
      }
    }
  }
  return {
    urls,
    ...(parsed.data.has_next_page && parsed.data.end_cursor && parsed.data.end_cursor !== cursor
      ? { next: parsed.data.end_cursor } : {}),
  };
}

const insightsIssue = z.object({
  label: z.string(),
  impact: z.string(),
  issue: z.string(),
});
const insightsAnalysis = z.object({
  issues: z.array(insightsIssue).default([]),
  suggested_prompt: z.object({ suggested_prompt: z.string() }).nullish(),
}).nullish();
const insightsResponse = z.object({
  analysis_status: z.string().nullish(),
  analysis: insightsAnalysis,
});

export async function getSessionInsights(
  ref: { orgId: string; sessionId: string },
  token: string,
  request: typeof fetch = fetch,
): Promise<{
  status: "missing" | "started" | "failed" | "completed";
  issues: Array<{ label: string; impact: string; description: string }>;
  suggestedPrompt?: string;
}> {
  const url = new URL(
    `/v3/organizations/${encodeURIComponent(ref.orgId)}/sessions/${encodeURIComponent(ref.sessionId)}/insights`,
    apiOrigin,
  );
  const data = await fetchJson(url, token, request);
  const parsed = insightsResponse.safeParse(data);
  if (!parsed.success) throw new Error("Devin request failed");

  const state = parsed.data.analysis_status;
  const status = state === "started" || state === "completed" ? state : state ? "failed" : "missing";
  const analysis = parsed.data.analysis;
  const issues = analysis?.issues.map((issue) => ({
    label: issue.label,
    impact: issue.impact,
    description: issue.issue,
  })) ?? [];
  const suggestedPrompt = analysis?.suggested_prompt?.suggested_prompt ?? undefined;

  return { status, issues, ...(suggestedPrompt ? { suggestedPrompt } : {}) };
}

const generateResponse = z.object({
  session_id: z.string(),
  status: z.enum(["already_exists", "started"]),
});

export async function generateSessionInsights(
  ref: { orgId: string; sessionId: string },
  token: string,
  request: typeof fetch = fetch,
): Promise<void> {
  const url = new URL(
    `/v3/organizations/${encodeURIComponent(ref.orgId)}/sessions/${encodeURIComponent(ref.sessionId)}/insights/generate`,
    apiOrigin,
  );
  const data = await fetchJson(url, token, request, "POST");
  const parsed = generateResponse.safeParse(data);
  if (!parsed.success) throw new Error("Devin request failed");
}
