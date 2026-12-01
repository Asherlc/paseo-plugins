import assert from "node:assert/strict";
import { test } from "node:test";
import { createResolver } from "../server/resolver";

const uuid = "14c480d0-64f3-410d-aa45-938128d70c66";
const orgId = "org-example";
const filename = "preview.webp";
const sessionId = "devin-abc123";
const bare = `https://amplitude.devinenterprise.com/attachments/${uuid}`;
const named = `${bare}/${filename}`;
const alternateHost = "tenant.devinenterprise.com";
const alternateBare = `https://${alternateHost}/attachments/${uuid}`;
const alternateNamed = `${alternateBare}/${filename}`;
const api = `https://api.devin.ai/v3/organizations/${orgId}`;
const list = `${api}/sessions/${sessionId}/attachments`;
const download = `${api}/attachments/${uuid}/${filename}`;
const signed = "https://storage.example/attachment?signed=example";
const image = new Uint8Array([82, 73, 70, 70]);
const config = { token: "test-token", orgId, sessionId };

function imageResponse() {
  return new Response(image, {
    headers: { "Content-Type": "image/webp", "Content-Disposition": `inline; filename="${filename}"` },
  });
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

test("the bare example tries web, session lookup, named web, then authenticated v3", async () => {
  const mock = simulate(
    [bare, () => new Response(null, { status: 404 })],
    [list, () => Response.json([
      { attachment_id: "att_other", name: "unrelated.webp" },
      { attachment_id: uuid, name: filename, url: named },
    ]), "Bearer test-token"],
    [named, () => new Response(null, { status: 401 })],
    [download, () => Response.redirect(signed, 307), "Bearer test-token"],
    [signed, imageResponse],
  );
  const { resolve } = createResolver({ request: mock.request, config });
  const input = { uuid, orgId };
  const results = await Promise.all([resolve(input), resolve(input)]);
  assert.deepEqual(results[0], { bytes: image, filename, contentType: "image/webp" });
  assert.equal(results[0], results[1]);
  assert.equal(await resolve({ ...input, filename }), results[0]);
  mock.verify();
});

test("the named HTTPS example supplies a filename and reaches v3 without listing", async () => {
  const mock = simulate(
    [alternateBare, () => new Response(null, { status: 404 })],
    [alternateNamed, () => new Response(null, { status: 401 })],
    [download, () => Response.redirect(signed, 307), "Bearer test-token"],
    [signed, imageResponse],
  );
  const { resolve } = createResolver({ request: mock.request, config: { ...config, host: alternateHost } });
  assert.deepEqual(await resolve({ uuid, filename }), { bytes: image, filename, contentType: "image/webp" });
  mock.verify();
});

test("the first working route wins, and failed requests can be retried", async () => {
  const mock = simulate(
    [bare, () => new Response(null, { status: 404 })],
    [named, () => new Response(null, { status: 401 })],
    [bare, imageResponse],
  );
  const { resolve } = createResolver({ request: mock.request, config: {} });
  assert.deepEqual(await resolve({ uuid, orgId, filename }), { error: "auth required" });
  assert.deepEqual(await resolve({ uuid, orgId, filename }), { bytes: image, filename, contentType: "image/webp" });
  mock.verify();
});

test("org-scoped cache entries cannot serve another organization", async () => {
  const mock = simulate(
    [bare, imageResponse],
    [bare, () => new Response(null, { status: 404 })],
  );
  const { resolve } = createResolver({ request: mock.request, config: {} });
  assert.ok("bytes" in await resolve({ uuid, orgId }));
  assert.deepEqual(await resolve({ uuid, orgId: "org-different" }), { error: "auth required" });
  mock.verify();
});

test("downloads listed artifacts using their Devin ID and filename", async () => {
  const mock = simulate(
    [`${api}/attachments/att_recording/${filename}`, () => Response.redirect(signed, 307), "Bearer test-token"],
    [signed, imageResponse],
    [`${api}/attachments/att_recording/wrong.webp`, () => new Response(null, { status: 404 }), "Bearer test-token"],
  );
  const { resolveArtifact } = createResolver({ request: mock.request, config });
  const artifact = { attachmentId: "att_recording", orgId, sessionId, filename };
  assert.deepEqual(await resolveArtifact(artifact), { bytes: image, filename, contentType: "image/webp" });
  assert.deepEqual(await resolveArtifact(artifact), { bytes: image, filename, contentType: "image/webp" });
  assert.deepEqual(await resolveArtifact({ ...artifact, filename: "wrong.webp" }), { error: "not found" });
  mock.verify();
});

test("does not look up an attachment in another organization's default session", async () => {
  const requests: string[] = [];
  const { resolve } = createResolver({ config, request: async (url) => {
    requests.push(String(url));
    return new Response(null, { status: 404 });
  } });
  assert.deepEqual(await resolve({ uuid, orgId: "org-other" }), { error: "Devin session ID or filename required" });
  assert.deepEqual(requests, [bare]);
});
