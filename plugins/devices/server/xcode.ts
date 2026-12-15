import { readlinkSync, statSync } from "node:fs";
import path from "node:path";
import { run, type RunError } from "./exec";

export const XCODE_FIRST_LAUNCH_REASON =
  "Xcode needs first-launch setup (open Xcode or run sudo xcodebuild -runFirstLaunch)";
export const XCODE_UNAVAILABLE_REASON = "Xcode command line tools (xcrun simctl) aren't installed";

export class XcodeFirstLaunchError extends Error {
  constructor() {
    super(XCODE_FIRST_LAUNCH_REASON);
    this.name = "XcodeFirstLaunchError";
  }
}

export interface XcodeGuardDeps {
  platform?: NodeJS.Platform;
  run?: (cmd: string, args: string[], timeoutMs?: number) => Promise<string>;
  fingerprint?: () => string | null;
  now?: () => number;
}

type Readiness =
  | { ready: true }
  | { ready: false; kind: "first-launch" | "unavailable"; reason: string };

const FIRST_LAUNCH_CHECK_TIMEOUT_MS = 10_000;
const UNKEYED_VERIFY_TTL_MS = 60_000;

function isFirstLaunchError(error: unknown): boolean {
  const err = error as RunError | null | undefined;
  if (err?.code === 69) return true;
  const text = err instanceof Error ? err.message : "";
  return /xcode license|first[- ]launch/i.test(text);
}

/** Fast fingerprint of the active Xcode bundle so App Store swaps invalidate cached readiness. */
export function activeXcodeFingerprint(): string | null {
  let devDir = process.env.DEVELOPER_DIR?.trim();
  if (!devDir) {
    try {
      devDir = readlinkSync("/var/db/xcode_select_link");
    } catch {
      devDir = "/Applications/Xcode.app/Contents/Developer";
    }
  }
  const trimmed = devDir.replace(/\/+$/, "");
  const infoPlist = trimmed.endsWith(".app")
    ? path.join(trimmed, "Contents", "Info.plist")
    : path.join(trimmed, "..", "Info.plist");
  try {
    const stat = statSync(infoPlist);
    return `${trimmed}:${stat.dev}:${stat.ino}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * Guards xcrun simctl / xcodebuild calls against Xcode's post-update first-launch state (exit 69).
 * Running xcrun simctl while first-launch setup is pending spawns an orphaned
 * `xcodebuild -runFirstLaunch` authorization prompt on every poll.
 */
export function createXcodeGuard(deps: XcodeGuardDeps = {}) {
  const exec = deps.run ?? run;
  const readFingerprint = deps.fingerprint ?? activeXcodeFingerprint;
  const now = deps.now ?? Date.now;
  const getPlatform = () => deps.platform ?? process.platform;

  let verified: { fingerprint: string | null; at: number } | null = null;
  let inFlight: { fingerprint: string | null; promise: Promise<Readiness> } | null = null;

  async function probeFirstLaunch(): Promise<Readiness> {
    if (getPlatform() !== "darwin") {
      return { ready: false, kind: "unavailable", reason: "iOS simulators need a Mac" };
    }
    const startFp = readFingerprint();
    if (inFlight && inFlight.fingerprint === startFp) return inFlight.promise;

    const current = (async (): Promise<Readiness> => {
      let fpBefore = startFp;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await exec("xcodebuild", ["-checkFirstLaunchStatus"], FIRST_LAUNCH_CHECK_TIMEOUT_MS);
        } catch (error) {
          verified = null;
          if (isFirstLaunchError(error)) {
            return { ready: false, kind: "first-launch", reason: XCODE_FIRST_LAUNCH_REASON };
          }
          return { ready: false, kind: "unavailable", reason: XCODE_UNAVAILABLE_REASON };
        }
        const fpAfter = readFingerprint();
        if (fpAfter === fpBefore) {
          verified = { fingerprint: fpAfter, at: now() };
          return { ready: true };
        }
        // Xcode bundle swapped while the check was running: re-check the replacement bundle.
        verified = null;
        fpBefore = fpAfter;
      }
      return { ready: false, kind: "first-launch", reason: XCODE_FIRST_LAUNCH_REASON };
    })();

    const entry = { fingerprint: startFp, promise: current };
    inFlight = entry;
    void current.finally(() => {
      if (inFlight === entry) inFlight = null;
    });
    return current;
  }

  async function checkAvailability(): Promise<{ available: boolean; reason: string }> {
    const readiness = await probeFirstLaunch();
    if (!readiness.ready) return { available: false, reason: readiness.reason };
    try {
      await exec("xcrun", ["simctl", "help"], FIRST_LAUNCH_CHECK_TIMEOUT_MS);
      return { available: true, reason: "" };
    } catch {
      verified = null;
      return { available: false, reason: XCODE_UNAVAILABLE_REASON };
    }
  }

  async function ensureReady(): Promise<void> {
    if (getPlatform() !== "darwin") throw new Error("iOS simulators need a Mac");
    const fp = readFingerprint();
    if (verified) {
      const unchanged = fp !== null ? fp === verified.fingerprint : verified.fingerprint === null;
      if (unchanged && (fp !== null || now() - verified.at <= UNKEYED_VERIFY_TTL_MS)) return;
    }
    const readiness = await probeFirstLaunch();
    if (!readiness.ready) {
      if (readiness.kind === "first-launch") throw new XcodeFirstLaunchError();
      throw new Error(readiness.reason);
    }
  }

  return { checkAvailability, ensureReady };
}

export const xcodeGuard = createXcodeGuard();
