import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runDemo } from "../server/demo.ts";

test("isolated dry-run exercises discovery, real scoring and larger repeated confirmation without profile writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "profile-lab-demo-"));
  try {
    const result = await runDemo(directory);
    assert.equal(result.liveProfilesChanged, 0);
    assert.equal(result.profile.model, "incumbent");
    assert.equal(result.history.jobs.length, 40);
    assert.equal(result.history.jobs.every(job => job.status === "completed"), true);
    assert.equal(result.history.audit.some(entry => entry.action === "confirmation"), true);
    assert.equal(result.history.audit.some(entry => entry.reason.includes("would change")), true);
    const restarted = await runDemo(directory);
    assert.equal(restarted.history.jobs.length, result.history.jobs.length);
    assert.equal(restarted.liveProfilesChanged, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
