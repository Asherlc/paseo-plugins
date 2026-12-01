import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getSession,
  getSessionAttachments,
  getSessionPreviews,
  getSessionInsights,
  generateSessionInsights,
} from "../server/session";

const orgId = "org-example";
const sessionId = "devin-abc123";
const ref = { orgId, sessionId };
const token = "test-token";
const apiOrigin = "https://api.devin.ai";
const base = `${apiOrigin}/v3/organizations/${orgId}/sessions/${sessionId}`;
const baseAttachments = `${base}/attachments`;
const baseMessages = `${base}/messages`;
const baseInsights = `${base}/insights`;
const baseInsightsGenerate = `${base}/insights/generate`;

function okResponse<T>(data: T, init: ResponseInit = {}) {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

function errorResponse(status: number) {
  const res = new Response(null, { status });
  return res;
}

function simulate(...responses: Array<[url: string, response: () => Response, auth?: string]>) {
  const request: typeof fetch = async (url, options) => {
    const next = responses.shift();
    assert.ok(next, `unexpected fetch for ${String(url)}`);
    assert.equal(String(url), next[0]);
    assert.equal(new Headers(options?.headers).get("authorization"), next[2] ?? null);
    return next[1]();
  };
  return { request, verify() { assert.equal(responses.length, 0); } };
}

// --- getSession tests ---

test("getSession returns title, url, status, and pullRequests on success", async () => {
  const mock = simulate(
    [
      base,
      () =>
        okResponse({
          title: "Fix login bug",
          url: "https://app.devin.ai/sessions/devin-abc123",
          status: "exit",
          pull_requests: [
            { pr_url: "https://github.com/org/repo/pull/42", pr_state: "open" },
            { pr_url: "https://github.com/org/repo/pull/43", pr_state: "merged" },
          ],
          org_id: orgId,
          session_id: sessionId,
          created_at: 1_700_000_000,
          updated_at: 1_700_001_000,
          acus_consumed: 10,
          tags: [],
        }),
      "Bearer test-token",
    ],
  );
  const result = await getSession(ref, token, mock.request);
  assert.deepEqual(result, {
    title: "Fix login bug",
    url: "https://app.devin.ai/sessions/devin-abc123",
    status: "exit",
    pullRequests: [
      { url: "https://github.com/org/repo/pull/42", state: "open" },
      { url: "https://github.com/org/repo/pull/43", state: "merged" },
    ],
  });
  mock.verify();
});

test("getSession throws 'auth required' on 401", async () => {
  const mock = simulate([base, () => errorResponse(401), "Bearer test-token"]);
  await assert.rejects(getSession(ref, token, mock.request), /auth required/);
  mock.verify();
});

test("getSession throws 'auth required' on 403", async () => {
  const mock = simulate([base, () => errorResponse(403), "Bearer test-token"]);
  await assert.rejects(getSession(ref, token, mock.request), /auth required/);
  mock.verify();
});

test("getSession throws 'session not found' on 404", async () => {
  const mock = simulate([base, () => errorResponse(404), "Bearer test-token"]);
  await assert.rejects(getSession(ref, token, mock.request), /session not found/);
  mock.verify();
});

test("getSession throws 'Devin request failed' on 500", async () => {
  const mock = simulate([base, () => errorResponse(500), "Bearer test-token"]);
  await assert.rejects(getSession(ref, token, mock.request), /Devin request failed/);
  mock.verify();
});

// --- getSessionAttachments tests ---

test("getSessionAttachments maps devin-source attachments and ignores user sources", async () => {
  const mock = simulate(
    [
      baseAttachments,
      () =>
        okResponse([
          { attachment_id: "att-1", name: "recording.mp4", url: "https://cdn.example/rec.mp4", content_type: "video/mp4", source: "devin" },
          { attachment_id: "att-2", name: "screenshot.png", url: "https://cdn.example/img.png", content_type: "image/png", source: "user" },
          { attachment_id: "att-3", name: "log.txt", url: "https://cdn.example/log.txt", content_type: "text/plain", source: "devin" },
        ]),
      "Bearer test-token",
    ],
  );
  const result = await getSessionAttachments(ref, token, mock.request);
  assert.deepEqual(result, [
    { id: "att-1", filename: "recording.mp4", url: "https://cdn.example/rec.mp4", contentType: "video/mp4" },
    { id: "att-3", filename: "log.txt", url: "https://cdn.example/log.txt", contentType: "text/plain" },
  ]);
  mock.verify();
});

test("getSessionAttachments accepts items wrapper", async () => {
  const mock = simulate(
    [
      baseAttachments,
      () =>
        okResponse({
          items: [
            { attachment_id: "att-1", name: "rec.mp4", url: "https://cdn.example/rec.mp4", content_type: "video/mp4", source: "devin" },
          ],
        }),
      "Bearer test-token",
    ],
  );
  const result = await getSessionAttachments(ref, token, mock.request);
  assert.deepEqual(result, [
    { id: "att-1", filename: "rec.mp4", url: "https://cdn.example/rec.mp4", contentType: "video/mp4" },
  ]);
  mock.verify();
});

test("getSessionAttachments rejects unsafe attachment_id", async () => {
  const mock = simulate(
    [
      baseAttachments,
      () =>
        okResponse([
          { attachment_id: "att/unsafe", name: "rec.mp4", url: "https://cdn.example/rec.mp4", content_type: "video/mp4", source: "devin" },
        ]),
      "Bearer test-token",
    ],
  );
  const result = await getSessionAttachments(ref, token, mock.request);
  assert.deepEqual(result, []);
  mock.verify();
});

test("getSessionAttachments rejects unsafe filename", async () => {
  const mock = simulate(
    [
      baseAttachments,
      () =>
        okResponse([
          { attachment_id: "att-1", name: "../escape.txt", url: "https://cdn.example/esc.txt", content_type: "text/plain", source: "devin" },
        ]),
      "Bearer test-token",
    ],
  );
  const result = await getSessionAttachments(ref, token, mock.request);
  assert.deepEqual(result, []);
  mock.verify();
});

test("getSessionAttachments throws 'auth required' on 401", async () => {
  const mock = simulate([baseAttachments, () => errorResponse(401), "Bearer test-token"]);
  await assert.rejects(getSessionAttachments(ref, token, mock.request), /auth required/);
  mock.verify();
});

test("getSessionAttachments throws 'session not found' on 404", async () => {
  const mock = simulate([baseAttachments, () => errorResponse(404), "Bearer test-token"]);
  await assert.rejects(getSessionAttachments(ref, token, mock.request), /session not found/);
  mock.verify();
});

// --- getSessionPreviews tests ---

function messageWithPreviews(markdown: string) {
  return {
    event_id: "evt-1",
    source: "devin",
    message: markdown,
  };
}

test("getSessionPreviews extracts preview.devinapps.com URLs, strips trailing punctuation, and dedupes", async () => {
  const markdown = "Check out https://app--abc123.preview.devinapps.com/. And https://my-app.preview.devinapps.com/xyz! Also https://app--abc123.preview.devinapps.com/ (duplicate).";
  const mock = simulate(
    [
      `${baseMessages}?first=100`,
      () => okResponse({ items: [messageWithPreviews(markdown)], end_cursor: null, has_next_page: false }),
      "Bearer test-token",
    ],
  );
  const result = await getSessionPreviews(ref, token, undefined, mock.request);
  assert.deepEqual(result.urls, [
    "https://app--abc123.preview.devinapps.com/",
    "https://my-app.preview.devinapps.com/xyz",
  ]);
  assert.equal(result.next, undefined);
  mock.verify();
});

test("getSessionPreviews ignores forged hosts and links from user messages", async () => {
  const markdown = "External: https://app.preview.devinapps.com.example.com. Devin: https://app.preview.devinapps.com/abc.";
  const mock = simulate(
    [
      `${baseMessages}?first=100`,
      () => okResponse({
        items: [messageWithPreviews(markdown), {
          ...messageWithPreviews("https://unlinked.preview.devinapps.com/"),
          source: "user",
        }],
        end_cursor: null, has_next_page: false,
      }),
      "Bearer test-token",
    ],
  );
  const result = await getSessionPreviews(ref, token, undefined, mock.request);
  assert.deepEqual(result.urls, ["https://app.preview.devinapps.com/abc"]);
  mock.verify();
});

test("getSessionPreviews preserves Markdown link destinations and ignores code", async () => {
  const exact = "https://app.preview.devinapps.com/report(v2)?state=done!";
  const markdown = `[Open preview](${exact}) **https://other.preview.devinapps.com/test** \`https://example.preview.devinapps.com/\``;
  const mock = simulate([
    `${baseMessages}?first=100&after=repeated`,
    () => okResponse({ items: [messageWithPreviews(markdown)], end_cursor: "repeated", has_next_page: true }),
    "Bearer test-token",
  ]);
  const result = await getSessionPreviews(ref, token, "repeated", mock.request);
  assert.deepEqual(result.urls, [exact, "https://other.preview.devinapps.com/test"]);
  assert.equal(result.next, undefined);
  mock.verify();
});

test("getSessionPreviews passes cursor as 'after' query param", async () => {
  const cursor = "cursor-123";
  const mock = simulate(
    [
      `${baseMessages}?first=100&after=cursor-123`,
      () => okResponse({ items: [], end_cursor: "next-cursor", has_next_page: true }),
      "Bearer test-token",
    ],
  );
  const result = await getSessionPreviews(ref, token, cursor, mock.request);
  assert.equal(result.next, "next-cursor");
  mock.verify();
});

test("getSessionPreviews returns next cursor when has_next_page", async () => {
  const mock = simulate(
    [
      `${baseMessages}?first=100`,
      () => okResponse({ items: [], end_cursor: "next-456", has_next_page: true }),
      "Bearer test-token",
    ],
  );
  const result = await getSessionPreviews(ref, token, undefined, mock.request);
  assert.equal(result.next, "next-456");
  mock.verify();
});

test("getSessionPreviews omits next when has_next_page is false", async () => {
  const mock = simulate(
    [
      `${baseMessages}?first=100`,
      () => okResponse({ items: [], end_cursor: "last-cursor", has_next_page: false }),
      "Bearer test-token",
    ],
  );
  const result = await getSessionPreviews(ref, token, undefined, mock.request);
  assert.equal(result.next, undefined);
  mock.verify();
});

test("getSessionPreviews throws 'auth required' on 401", async () => {
  const mock = simulate([`${baseMessages}?first=100`, () => errorResponse(401), "Bearer test-token"]);
  await assert.rejects(getSessionPreviews(ref, token, undefined, mock.request), /auth required/);
  mock.verify();
});

test("getSessionPreviews throws 'session not found' on 404", async () => {
  const mock = simulate([`${baseMessages}?first=100`, () => errorResponse(404), "Bearer test-token"]);
  await assert.rejects(getSessionPreviews(ref, token, undefined, mock.request), /session not found/);
  mock.verify();
});

// --- getSessionInsights tests ---

function insightsResponse(overrides: Record<string, unknown> = {}) {
  return okResponse({
    analysis_status: null,
    analysis: null,
    session_id: sessionId,
    url: "https://app.devin.ai/sessions/devin-abc123",
    status: "exit",
    org_id: orgId,
    created_at: 1_700_000_000,
    updated_at: 1_700_001_000,
    acus_consumed: 10,
    tags: [],
    pull_requests: [],
    num_user_messages: 5,
    num_devin_messages: 20,
    session_size: "m",
    ...overrides,
  });
}

test("getSessionInsights returns 'missing' when analysis_status is null", async () => {
  const mock = simulate(
    [baseInsights, () => insightsResponse({ analysis_status: null, analysis: null }), "Bearer test-token"],
  );
  const result = await getSessionInsights(ref, token, mock.request);
  assert.deepEqual(result, { status: "missing", issues: [] });
  mock.verify();
});

test("getSessionInsights returns 'started' when analysis_status is started", async () => {
  const mock = simulate(
    [baseInsights, () => insightsResponse({ analysis_status: "started" }), "Bearer test-token"],
  );
  const result = await getSessionInsights(ref, token, mock.request);
  assert.equal(result.status, "started");
  mock.verify();
});

test("getSessionInsights returns 'completed' with issues and suggestedPrompt when analysis_status is completed", async () => {
  const mock = simulate(
    [
      baseInsights,
      () =>
        insightsResponse({
          analysis_status: "completed",
          analysis: {
            issues: [
              { label: "Build failure", impact: "high", issue: "npm test failed due to missing dependency" },
              { label: "Config issue", impact: "medium", issue: "env var not set" },
            ],
            suggested_prompt: { suggested_prompt: "Add dependency and set env var" },
          },
        }),
      "Bearer test-token",
    ],
  );
  const result = await getSessionInsights(ref, token, mock.request);
  assert.deepEqual(result, {
    status: "completed",
    issues: [
      { label: "Build failure", impact: "high", description: "npm test failed due to missing dependency" },
      { label: "Config issue", impact: "medium", description: "env var not set" },
    ],
    suggestedPrompt: "Add dependency and set env var",
  });
  mock.verify();
});

test("getSessionInsights returns 'failed' when analysis_status is unknown", async () => {
  const mock = simulate(
    [baseInsights, () => insightsResponse({ analysis_status: "unknown" }), "Bearer test-token"],
  );
  const result = await getSessionInsights(ref, token, mock.request);
  assert.equal(result.status, "failed");
  mock.verify();
});

test("getSessionInsights throws 'auth required' on 401", async () => {
  const mock = simulate([baseInsights, () => errorResponse(401), "Bearer test-token"]);
  await assert.rejects(getSessionInsights(ref, token, mock.request), /auth required/);
  mock.verify();
});

test("getSessionInsights throws 'session not found' on 404", async () => {
  const mock = simulate([baseInsights, () => errorResponse(404), "Bearer test-token"]);
  await assert.rejects(getSessionInsights(ref, token, mock.request), /session not found/);
  mock.verify();
});

// --- generateSessionInsights tests ---

test("generateSessionInsights returns void on 'started'", async () => {
  const mock = simulate(
    [
      baseInsightsGenerate,
      () =>
        okResponse(
          { session_id: sessionId, status: "started" },
          { headers: { "Content-Type": "application/json" } },
        ),
      "Bearer test-token",
    ],
  );
  const result = await generateSessionInsights(ref, token, mock.request);
  assert.equal(result, undefined);
  mock.verify();
});

test("generateSessionInsights returns void on 'already_exists'", async () => {
  const mock = simulate(
    [
      baseInsightsGenerate,
      () =>
        okResponse(
          { session_id: sessionId, status: "already_exists" },
          { headers: { "Content-Type": "application/json" } },
        ),
      "Bearer test-token",
    ],
  );
  const result = await generateSessionInsights(ref, token, mock.request);
  assert.equal(result, undefined);
  mock.verify();
});

test("generateSessionInsights throws 'auth required' on 401", async () => {
  const mock = simulate([baseInsightsGenerate, () => errorResponse(401), "Bearer test-token"]);
  await assert.rejects(generateSessionInsights(ref, token, mock.request), /auth required/);
  mock.verify();
});

test("generateSessionInsights throws 'session not found' on 404", async () => {
  const mock = simulate([baseInsightsGenerate, () => errorResponse(404), "Bearer test-token"]);
  await assert.rejects(generateSessionInsights(ref, token, mock.request), /session not found/);
  mock.verify();
});
