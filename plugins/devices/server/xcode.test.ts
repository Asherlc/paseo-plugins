import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { run, type RunError } from "./exec";
import {
  activeXcodeFingerprint,
  createXcodeGuard,
  XCODE_FIRST_LAUNCH_REASON,
  XCODE_UNAVAILABLE_REASON,
  XcodeFirstLaunchError,
} from "./xcode";

function exitError(code: number | string, message = ""): RunError {
  const err: RunError = new Error(message || `exit ${code}`);
  err.code = code;
  return err;
}

test("run preserves numeric exit codes so callers can detect xcodebuild exit 69", async () => {
  await assert.rejects(run(process.execPath, ["-e", "process.exit(69)"]), (err: RunError) => {
    assert.equal(err.code, 69);
    return true;
  });
});

test("iosAvailability skips xcodebuild and simctl on non-macOS hosts", async () => {
  const calls: string[] = [];
  const guard = createXcodeGuard({
    platform: "linux",
    run: async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      return "";
    },
  });
  const res = await guard.checkAvailability();
  assert.deepEqual(res, { available: false, reason: "iOS simulators need a Mac" });
  assert.deepEqual(calls, []);
});

test("xcodebuild exit 69 blocks xcrun simctl and surfaces first-launch guidance", async () => {
  const calls: string[] = [];
  const guard = createXcodeGuard({
    platform: "darwin",
    fingerprint: () => "/Applications/Xcode.app/Contents/Developer:1:100:1000",
    run: async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "xcodebuild") throw exitError(69);
      return "";
    },
  });

  const res = await guard.checkAvailability();
  assert.deepEqual(res, { available: false, reason: XCODE_FIRST_LAUNCH_REASON });
  assert.deepEqual(calls, ["xcodebuild -checkFirstLaunchStatus"]);
});

test("missing Xcode or CLT-only xcode-select fails without invoking simctl", async () => {
  const calls: string[] = [];
  const guard = createXcodeGuard({
    platform: "darwin",
    fingerprint: () => null,
    run: async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      throw exitError(1, "xcode-select: error: tool 'xcodebuild' requires Xcode");
    },
  });

  const res = await guard.checkAvailability();
  assert.deepEqual(res, { available: false, reason: XCODE_UNAVAILABLE_REASON });
  assert.deepEqual(calls, ["xcodebuild -checkFirstLaunchStatus"]);
});

test("mid-session Xcode update invalidates cached readiness before simctl runs, then recovers", async () => {
  let fingerprint: string | null = "/Applications/Xcode.app/Contents/Developer:1:100:1000";
  let firstLaunchExit = 0;
  const calls: string[] = [];

  const guard = createXcodeGuard({
    platform: "darwin",
    fingerprint: () => fingerprint,
    run: async (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "xcodebuild" && firstLaunchExit !== 0) throw exitError(firstLaunchExit);
      return "";
    },
  });

  assert.deepEqual(await guard.checkAvailability(), { available: true, reason: "" });
  assert.deepEqual(calls, ["xcodebuild -checkFirstLaunchStatus", "xcrun simctl help"]);

  // Unchanged Xcode bundle: ensureReady skips spawning xcodebuild on every poll.
  await guard.ensureReady();
  assert.equal(calls.length, 2);

  // App Store atomically replaces Xcode.app while the 60s availability cache is still warm.
  fingerprint = "/Applications/Xcode.app/Contents/Developer:1:200:2000";
  firstLaunchExit = 69;

  await assert.rejects(guard.ensureReady(), XcodeFirstLaunchError);
  assert.deepEqual(calls, [
    "xcodebuild -checkFirstLaunchStatus",
    "xcrun simctl help",
    "xcodebuild -checkFirstLaunchStatus",
  ]);

  // After the user finishes first-launch setup, availability recovers automatically.
  firstLaunchExit = 0;
  assert.deepEqual(await guard.checkAvailability(), { available: true, reason: "" });
  await guard.ensureReady();
  assert.deepEqual(calls, [
    "xcodebuild -checkFirstLaunchStatus",
    "xcrun simctl help",
    "xcodebuild -checkFirstLaunchStatus",
    "xcodebuild -checkFirstLaunchStatus",
    "xcrun simctl help",
  ]);
});

test("concurrent ensureReady calls share one in-flight xcodebuild check", async () => {
  let probeCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));

  const guard = createXcodeGuard({
    platform: "darwin",
    fingerprint: () => "/Applications/Xcode.app/Contents/Developer:1:100:1000",
    run: async () => {
      probeCalls++;
      await gate;
      return "";
    },
  });

  const p1 = guard.ensureReady();
  const p2 = guard.ensureReady();
  release();
  await Promise.all([p1, p2]);
  assert.equal(probeCalls, 1);
});

test("Xcode swap mid-probe triggers a fresh check against the replacement bundle", async () => {
  let fingerprint = "/Applications/Xcode.app/Contents/Developer:1:100:1000";
  let probeCalls = 0;

  const guard = createXcodeGuard({
    platform: "darwin",
    fingerprint: () => fingerprint,
    run: async () => {
      probeCalls++;
      if (probeCalls === 1) {
        // Bundle swaps before the first check finishes.
        fingerprint = "/Applications/Xcode.app/Contents/Developer:1:200:2000";
        return "";
      }
      throw exitError(69);
    },
  });

  await assert.rejects(guard.ensureReady(), XcodeFirstLaunchError);
  assert.equal(probeCalls, 2);
});

test("activeXcodeFingerprint tracks both DEVELOPER_DIR shapes and detects atomic Info.plist swaps", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "xcode-fp-"));
  const prev = process.env.DEVELOPER_DIR;
  try {
    const appDir = path.join(tmp, "Xcode.app");
    const contentsDir = path.join(appDir, "Contents");
    const devDir = path.join(contentsDir, "Developer");
    mkdirSync(devDir, { recursive: true });
    const plist = path.join(contentsDir, "Info.plist");
    writeFileSync(plist, "v1");

    process.env.DEVELOPER_DIR = devDir;
    const fpFromDevDir = activeXcodeFingerprint();
    assert.ok(fpFromDevDir);

    process.env.DEVELOPER_DIR = `${appDir}/`;
    const fpFromAppDir = activeXcodeFingerprint();
    assert.ok(fpFromAppDir);

    // Atomic replacement creates a new inode, just like an App Store bundle swap.
    const staged = path.join(contentsDir, "Info.plist.new");
    writeFileSync(staged, "v2");
    renameSync(staged, plist);
    process.env.DEVELOPER_DIR = devDir;
    const fpAfterSwap = activeXcodeFingerprint();
    assert.ok(fpAfterSwap);
    assert.notEqual(fpAfterSwap, fpFromDevDir);
  } finally {
    if (prev === undefined) delete process.env.DEVELOPER_DIR;
    else process.env.DEVELOPER_DIR = prev;
    rmSync(tmp, { recursive: true, force: true });
  }
});
