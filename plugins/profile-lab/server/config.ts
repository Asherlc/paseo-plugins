import { z } from "zod";
import { readFile } from "node:fs/promises";
import { publishedSourcesSchema } from "./published.ts";
import { reviewBenchSchema } from "./reviewbench.ts";

const name = z.string().min(1);
const positive = z.number().finite().positive();
const count = positive.int();
const ratio = z.number().min(0).max(1);
export const launchSchema = z.object({
  provider: name, model: name, modeId: name.optional(), thinkingOptionId: name.optional(),
  featureValues: z.record(name, z.unknown()).optional(), systemPrompt: name.optional(),
  options: z.record(name, z.unknown()).optional(),
}).strict();
export const policySchema = z.object({
  version: z.literal(1), mode: z.enum(["automatic", "dry-run"]), paused: z.boolean(),
  periodMs: count, periodRunLimit: count, tickRunLimit: count, concurrency: count.max(16),
  maxAttempts: count.max(10), retryDelayMs: count, reserveCostPerRun: positive,
  periodCostLimit: positive,
  roles: z.array(z.object({
    id: name, profileId: name, suiteId: name, allowedProviders: z.array(name).min(1),
    permissionBoundary: name, cadenceMs: count, timeoutMs: count,
    screenRepeats: count, confirmationRepeats: count.min(2), minMatched: count.min(2),
    minRecall: ratio, minSeverityRecall: ratio, maxFalsePositives: z.number().int().nonnegative(),
    minImprovement: positive, maxCostRatio: positive, maxLatencyRatio: positive,
    referenceCommittee: z.array(launchSchema.extend({ modeId: name })).min(2).max(8).optional(),
    publishedScreening: z.object({ minScoreDelta: positive.max(1) }).strict().optional(),
    maxCandidatesPerDiscovery: count.max(100).optional(),
    requireCost: z.boolean(), rollbackFailures: count.min(2), rollbackRecallDrop: positive.max(1),
  }).strict()),
}).strict().superRefine((policy, ctx) => {
  if (new Set(policy.roles.map(role => role.id)).size !== policy.roles.length ||
      new Set(policy.roles.map(role => role.profileId)).size !== policy.roles.length) {
    ctx.addIssue({code: "custom", message: "Each role and managed profile must be unique"});
  }
});
export const configSchema = z.object({
  endpoint: z.string().url().refine(value => { const url = new URL(value); return url.protocol === "ws:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.pathname === "/ws" && !url.username && !url.password; }, "Use the hosting daemon direct loopback ws:// endpoint ending in /ws"),
  passwordEnv: name.optional(),
  protectedPaths: z.array(name).min(1),
  suites: z.array(z.object({ path: name, sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).default([]),
  reviewBench: z.array(reviewBenchSchema).default([]),
  publishedScores: publishedSourcesSchema.default([]),
  challengers: z.record(name, z.array(launchSchema.omit({ model: true, systemPrompt: true }).extend({ model: name.optional(), modelPrefix: name.optional(), modeId: name, permissionBoundary: name }))),
  policy: policySchema,
}).strict().superRefine((configuration, ctx) => {
  if (configuration.policy.roles.length && !configuration.suites.length && !configuration.reviewBench.length) {
    ctx.addIssue({ code: "custom", path: ["suites"], message: "Managed profiles require a local confirmation suite" });
  }
});
export type LabConfiguration = z.infer<typeof configSchema>;
export async function readConfiguration(path: string): Promise<LabConfiguration> {
  return configSchema.parse(JSON.parse(await readFile(path, "utf8")));
}
