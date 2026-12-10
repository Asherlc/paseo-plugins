import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { configSchema, publicDemoSuiteId } from "../server/config.ts";

const exampleFile = new URL("../config.example.json", import.meta.url);
const cli = fileURLToPath(new URL("../server/cli.ts", import.meta.url));
const execute = promisify(execFile);

async function example() {
  return configSchema.parse(JSON.parse(await readFile(exampleFile, "utf8")));
}

test("rejects configuration that cannot launch eligible independent reviews", async () => {
  const config = await example();
  const role = config.policy.roles[0];
  assert.ok(role);
  assert.equal(configSchema.safeParse({ ...config, endpoint: "invalid" }).success, false);
  assert.equal(configSchema.safeParse({ ...config, policy: { ...config.policy, concurrency: 2 } }).success, false);
  assert.equal(configSchema.safeParse({ ...config, policy: { ...config.policy, reserveCostPerRun: config.policy.periodCostLimit + 1 } }).success, false);
  assert.equal(configSchema.safeParse({ ...config, challengers: { missing: [] } }).success, false);
  assert.equal(configSchema.safeParse({ ...config, challengers: { [role.id]: [{ provider: "unapproved", modeId: "plan", permissionBoundary: role.permissionBoundary }] } }).success, false);
  assert.equal(configSchema.safeParse({ ...config, policy: { ...config.policy, roles: [{ ...role, suiteId: publicDemoSuiteId }] } }).success, false);
});

test("pause and resume leave the configuration file untouched and conflicting flags fail", async t => {
  const root = await mkdtemp(join(tmpdir(), "profile-lab-config-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configurationPath = join(root, "config.json");
  const original = await readFile(exampleFile, "utf8");
  await writeFile(configurationPath, original);
  const run = (...flags: string[]) => execute(process.execPath, [cli, "--home", root, ...flags]);
  assert.equal(JSON.parse((await run("--pause")).stdout).paused, true);
  assert.equal(JSON.parse((await run("--check")).stdout).paused, true);
  await assert.rejects(run("--resume", "--history"), /Choose one/);
  assert.equal(JSON.parse((await run("--resume")).stdout).paused, false);
  assert.equal(await readFile(configurationPath, "utf8"), original);
});
