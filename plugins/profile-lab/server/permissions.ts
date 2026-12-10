import { isDeepStrictEqual } from "node:util";
import type { Launch } from "./contracts.ts";

// Same known native families and sandbox ceiling used by Cheapskate's router.
const nativeModeRanks: Record<string, Record<string, number>> = {
  claude: { plan: 0, default: 1, acceptEdits: 2, auto: 3, bypassPermissions: 4 },
  codex: { auto: 2, "auto-review": 3, "full-access": 4 },
  opencode: { plan: 0, build: 2 },
};
const performanceControls = new Set(["fast", "fast_mode", "service_tier"]);
const permissionControls = new Set(["auto_accept", "permission"]);
const modeRank = (family: string, mode?: string): number | undefined => {
  const ranks = Object.hasOwn(nativeModeRanks, family) ? nativeModeRanks[family] : undefined;
  return ranks && mode && Object.hasOwn(ranks, mode) ? ranks[mode] : undefined;
};
function controls(launch: Launch): [string, unknown][] {
  return [...Object.entries(launch.options ?? {}), ...Object.entries(launch.featureValues ?? {})]
    .filter(([key, value]) => value !== undefined && value !== null && !performanceControls.has(key));
}
function unknownControls(launch: Launch) {
  return { options: Object.fromEntries(Object.entries(launch.options ?? {}).filter(([key]) => !permissionControls.has(key) && !performanceControls.has(key))), features: Object.fromEntries(Object.entries(launch.featureValues ?? {}).filter(([key]) => !permissionControls.has(key) && !performanceControls.has(key))) };
}
function permissionRank(launch: Launch, base: number, destination: boolean): number | undefined {
  let rank = base;
  let automaticApproval = false;
  for (const [key, value] of controls(launch)) {
    if (!permissionControls.has(key)) continue;
    if (key === "auto_accept") {
      if (typeof value !== "boolean") return undefined;
      // A destination's automatic approval must never inherit a weaker mode label.
      if (value && destination) automaticApproval = true;
    } else {
      if (value !== "deny" && value !== "ask" && value !== "allow") return undefined;
      if (value === "deny") rank = Math.min(rank, 0);
      if (value === "allow" && destination) automaticApproval = true;
    }
  }
  return automaticApproval ? 4 : rank;
}
/** Fail closed on unknown mappings; human boundary labels alone never authorize escalation. */
export function preservesAuthorization(source: Launch, destination: Launch, sourceFamily: string, destinationFamily: string): boolean {
  const sameProvider = source.provider === destination.provider;
  if (sameProvider && source.modeId === destination.modeId
    && isDeepStrictEqual(source.options ?? {}, destination.options ?? {})
    && isDeepStrictEqual(source.featureValues ?? {}, destination.featureValues ?? {})) return true;
  const sourceBase = modeRank(sourceFamily, source.modeId);
  const destinationBase = modeRank(destinationFamily, destination.modeId);
  if (sourceBase === undefined || destinationBase === undefined) return false;
  if (sameProvider) {
    if (!isDeepStrictEqual(unknownControls(source), unknownControls(destination))) return false;
  } else {
    if (controls(source).some(([key]) => !permissionControls.has(key)) || controls(destination).some(([key]) => !permissionControls.has(key))) return false;
  }
  // OpenCode can inherit host/project permissions; mappings require explicit denial.
  if (destinationFamily === "opencode" && destinationBase === 0) {
    const entries = controls(destination);
    if (!entries.some(([key, value]) => key === "permission" && value === "deny")
      || !entries.some(([key, value]) => key === "auto_accept" && value === false)) return false;
  }
  const sourceRank = permissionRank(source, sourceBase, false);
  const destinationRank = permissionRank(destination, destinationBase, true);
  if (sourceRank === undefined || destinationRank === undefined) return false;
  const ceiling = sourceFamily === "codex" && destinationFamily !== "codex" && sourceRank < 4 ? 0 : sourceRank;
  return destinationRank <= ceiling;
}
