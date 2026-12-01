import assert from "node:assert/strict";
import { test } from "node:test";
import { githubRepoFromRemote, parseSessionId, previewUrl, withWorkspaceSession } from "../shared/workspace";

const uuid = "14c480d0-64f3-410d-aa45-938128d70c66";
const link = { orgId: "org-example", sessionId: "devin-linked" };

test("recognizes Devin session IDs and workspace tenant URLs", () => {
  assert.equal(parseSessionId(" devin-one "), "devin-one");
  assert.equal(parseSessionId("https://app.devin.ai/sessions/devin-two?tab=chat"), "devin-two");
  assert.equal(parseSessionId("https://tenant.devinenterprise.com/sessions/devin-three"), "devin-three");
  assert.equal(parseSessionId("https://work.example.com/sessions/devin-four", "work.example.com"), "devin-four");
  assert.equal(parseSessionId("https://example.com/sessions/devin-five"), undefined);
});

test("accepts only Devin preview hosts", () => {
  assert.ok(previewUrl.safeParse("https://test--aa.preview.devinapps.com/route").success);
  assert.equal(previewUrl.safeParse("https://a.preview.devinapps.com.example.com/").success, false);
  assert.equal(previewUrl.safeParse("https://a.preview.devinapps.com@other.example/").success, false);
});

test("resolves a bare link using only a matching workspace organization", () => {
  assert.deepEqual(withWorkspaceSession({ uuid, orgId: link.orgId }, link), { uuid, ...link });
  assert.deepEqual(withWorkspaceSession({ uuid, orgId: "org-other" }, link), { uuid, orgId: "org-other" });
  assert.deepEqual(withWorkspaceSession({ uuid, orgId: link.orgId, sessionId: "devin-explicit" }, link), {
    uuid, orgId: link.orgId, sessionId: "devin-explicit",
  });
});

test("extracts repository coordinates from GitHub remotes", () => {
  assert.equal(githubRepoFromRemote("git@github.com:example/my.repo.git"), "example/my.repo");
  assert.equal(githubRepoFromRemote("https://github.com/example/my.repo"), "example/my.repo");
  assert.equal(githubRepoFromRemote("ssh://git@github.com/example/my.repo.git"), "example/my.repo");
  assert.equal(githubRepoFromRemote("https://github.com.example.org/example/repo"), undefined);
  assert.equal(githubRepoFromRemote("https://github.com/example/repo/tree/main"), undefined);
});
