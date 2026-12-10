import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { Launch } from "./contracts.ts";

const qualifiedModel = z.string().regex(/^[^/\s]+\/\S+$/).max(240);
const publishedModel = z.string().regex(/^[\w.\-]+(?:@[\w.\-]+)?$/).max(120);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const snapshotSchema = z.object({ path: z.string().min(1), sha256: digest }).strict();
const sourceSchema = z.object({
  kind: z.enum(["kodus", "ironbee"]),
  models: z.record(qualifiedModel, publishedModel),
  snapshot: snapshotSchema.optional(),
}).strict().superRefine((source, context) => {
  const aliases = Object.values(source.models);
  if (!aliases.length || aliases.some(alias => alias.includes("@") !== (source.kind === "ironbee"))) {
    context.addIssue({ code: "custom", path: ["models"], message: "Supply exact model aliases. Ironbee aliases include the published CSV tier after @." });
  }
});
export const publishedSourcesSchema = z.array(sourceSchema).max(2).refine(
  sources => new Set(sources.map(source => source.kind)).size === sources.length,
  "Configure each public benchmark at most once",
);
export type PublishedSource = z.infer<typeof sourceSchema>;

type PublishedScore = {
  model: string;
  score: number;
  recall: number;
  precision: number;
  costPerReview?: number;
  uncachedCostPerReview?: number;
  costBasis?: string;
  effort?: string;
  route?: string;
  scoreInterval?: [number, number];
  runAt?: string;
};
export type PublishedPair = {
  source: string;
  revision: string;
  url: string;
  harness: string;
  metric: "f2";
  pullRequests: number;
  repeats: number;
  publishedAt?: string;
  incumbent: PublishedScore;
  challenger: PublishedScore;
};
export type PublishedReviewComparison = {
  verdict: "favorable" | "conflicting" | "unfavorable" | "tied" | "unmatched";
  costVerdict?: "cheaper" | "pricier" | "conflicting" | "tied" | "unavailable";
  priority: number;
  comparisons: PublishedPair[];
};
type PublishedBoard = Omit<PublishedPair, "incumbent" | "challenger"> & { scores: Map<string, PublishedScore> };

type EvidenceLoadingOptions = {
  cacheDirectory: string;
  baseDirectory: string;
  now?: () => number;
  fetcher?: typeof fetch;
};
const ironbeeCommit = "d7300e86b568dad527f501f50510ab5bdbff3bb5";
const ironbeeDigest = "3f0e8184aeb1b3bebd6405f28a3e0e9860a737ca5141ab2db656e6546ac48486";
const upstream = {
  kodus: { endpoint: "https://codereviewbench.com/api/leaderboard.json", url: "https://codereviewbench.com/" },
  ironbee: {
    endpoint: `https://raw.githubusercontent.com/ironbee-ai/code-review-benchmarks/${ironbeeCommit}/reports/full-r123/configs.csv`,
    url: `https://github.com/ironbee-ai/code-review-benchmarks/blob/${ironbeeCommit}/reports/full-r123/configs.csv`,
  },
};
const sourceByteLimit = 512_000;
const refreshIntervalMs = 6 * 60 * 60 * 1000;
const maxCacheAgeMs = 7 * 24 * 60 * 60 * 1000;
const maxPublishedAgeMs = 180 * 24 * 60 * 60 * 1000;
const minimumSignal = 0.01;
const score = z.number().min(0).max(1);
const percent = z.number().min(0).max(100);
const cost = z.number().nonnegative();
const positiveCount = z.number().int().positive();
const dateTime = z.iso.datetime({ offset: true });
const cacheSchema = z.object({ fetchedAt: z.number().int().nonnegative(), body: z.string().max(sourceByteLimit) }).strict();
// Keep the BOM while decoding so configured digests still cover the exact source bytes.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const kodusSchema = z.object({
  generatedAt: dateTime,
  measuredOn: z.object({ pullRequests: positiveCount, goldSet: z.string().min(1), confirmedBugs: positiveCount }),
  models: z.array(z.object({
    id: publishedModel, mode: z.string(), f2: percent, recall: percent, precision: percent,
    pullRequests: positiveCount, bugsTotal: positiveCount, costPerPR: cost.nullable(),
    costBasis: z.string().optional(), accessPath: z.string().optional(), runAt: dateTime,
  })).max(1000),
});

function sha256(body: string): string { return createHash("sha256").update(body).digest("hex"); }

function addUnique(scores: Map<string, PublishedScore>, id: string, row: PublishedScore) {
  if (scores.has(id)) throw new Error(`Duplicate published result for ${id}`);
  scores.set(id, row);
}

function parseKodus(body: string): PublishedBoard {
  const data = kodusSchema.parse(JSON.parse(body.replace(/^\uFEFF/, "")));
  const scores = new Map<string, PublishedScore>();
  for (const model of data.models) {
    if (model.mode !== "balanced" || model.pullRequests !== data.measuredOn.pullRequests || model.bugsTotal !== data.measuredOn.confirmedBugs) continue;
    addUnique(scores, model.id, {
      model: model.id, score: model.f2 / 100, recall: model.recall / 100, precision: model.precision / 100,
      costPerReview: model.costPerPR ?? undefined, costBasis: model.costBasis,
      route: model.accessPath, runAt: model.runAt,
    });
  }
  if (!scores.size) throw new Error("No complete balanced runs in the published leaderboard");
  return {
    source: "Kodus CodeReviewBench", revision: `${data.measuredOn.goldSet}/${sha256(body)}`,
    url: upstream.kodus.url, harness: "Kodus balanced", metric: "f2", repeats: 1,
    pullRequests: data.measuredOn.pullRequests, publishedAt: data.generatedAt, scores,
  };
}

function readPlainCsv(body: string): Array<Record<string, string>> {
  // This pinned machine report contains unquoted scalar values only. Refuse a format change.
  if (body.includes('"')) throw new Error("Unexpected quoted cell in the Ironbee scalar CSV report");
  const [header, ...lines] = body.trim().split(/\r?\n/);
  const columns = header.split(",");
  if (new Set(columns).size !== columns.length || lines.length > 1000) throw new Error("Invalid Ironbee report dimensions");
  return lines.map(line => {
    const cells = line.split(",");
    if (cells.length !== columns.length) throw new Error("Invalid Ironbee report row");
    return Object.fromEntries(columns.map((column, index) => [column, cells[index]]));
  });
}

const csvNumber = (schema: z.ZodNumber) => z.string().regex(/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i).transform(Number).pipe(schema);
const ironbeeRow = z.object({
  model: publishedModel, tier: publishedModel, route: z.string().min(1), repeats: csvNumber(positiveCount),
  prs: csvNumber(positiveCount), f2: csvNumber(score), recall: csvNumber(score), precision: csvNumber(score),
  f2_ci_low: csvNumber(score), f2_ci_high: csvNumber(score), cost_per_pr: csvNumber(cost), cost_uncached_per_pr: csvNumber(cost),
});
function parseIronbee(body: string, pinned: boolean): PublishedBoard {
  const scores = new Map<string, PublishedScore>();
  for (const raw of readPlainCsv(body)) {
    const row = ironbeeRow.parse(raw);
    // The report counts PRs across three repeats. Skip partial rows rather than comparing samples.
    if (row.repeats !== 3 || row.prs !== 150) continue;
    if (row.f2_ci_low > row.f2_ci_high) throw new Error(`Inverted confidence interval for ${row.model}@${row.tier}`);
    addUnique(scores, `${row.model}@${row.tier}`, {
      model: row.model, score: row.f2, recall: row.recall, precision: row.precision,
      costPerReview: row.cost_per_pr, uncachedCostPerReview: row.cost_uncached_per_pr,
      costBasis: "API list price with observed prompt caching", effort: row.tier, route: row.route,
      scoreInterval: [row.f2_ci_low, row.f2_ci_high],
    });
  }
  if (!scores.size) throw new Error("No complete 50-PR, three-repeat runs in the Ironbee report");
  return {
    source: "Ironbee on Martian Code Review Bench", revision: pinned ? ironbeeCommit : sha256(body),
    url: upstream.ironbee.url, harness: "Ironbee full-r123, direct API without tools", metric: "f2", repeats: 3,
    pullRequests: 50, scores,
  };
}

async function readBounded(path: string, limit = sourceByteLimit): Promise<string> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Expected a regular file for published evidence");
    if (stat.size > limit) throw new Error("Published evidence exceeds its size limit");
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error("Published evidence exceeds its size limit");
    return decoder.decode(buffer.subarray(0, bytesRead));
  } finally { await file.close(); }
}

async function download(kind: PublishedSource["kind"], fetcher: typeof fetch): Promise<string> {
  // An allowlisted, credential-free GET keeps all host model mappings and profile data local.
  const response = await fetcher(upstream[kind].endpoint, { signal: AbortSignal.timeout(8000), redirect: "error" });
  if (!response.ok || !response.body) throw new Error(`Published endpoint returned HTTP ${response.status}`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > sourceByteLimit) throw new Error("Published evidence exceeds its size limit");
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return decoder.decode(Buffer.concat(chunks));
}

function parseBoard(kind: PublishedSource["kind"], body: string, pinnedSnapshot: boolean): PublishedBoard {
  if (kind === "kodus") return parseKodus(body);
  const expectedRevision = sha256(body) === ironbeeDigest;
  if (!pinnedSnapshot && !expectedRevision) throw new Error("Ironbee upstream bytes differ from the pinned revision");
  return parseIronbee(body, expectedRevision);
}

async function storeCache(path: string, body: string, now: number) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ fetchedAt: now, body }), { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function loadBoard(source: PublishedSource, options: EvidenceLoadingOptions, diagnostics: string[]): Promise<PublishedBoard> {
  if (source.snapshot) {
    const body = await readBounded(resolve(options.baseDirectory, source.snapshot.path));
    if (sha256(body) !== source.snapshot.sha256) throw new Error("Snapshot SHA-256 does not match");
    return parseBoard(source.kind, body, true);
  }
  const now = options.now?.() ?? Date.now();
  const path = join(options.cacheDirectory, `${source.kind}-v1.json`);
  let cached: { fetchedAt: number; board: PublishedBoard } | undefined;
  try {
    const envelope = cacheSchema.parse(JSON.parse(await readBounded(path, sourceByteLimit * 3)));
    const age = now - envelope.fetchedAt;
    if (age >= 0 && (source.kind === "ironbee" || age <= maxCacheAgeMs)) {
      cached = { fetchedAt: envelope.fetchedAt, board: parseBoard(source.kind, envelope.body, false) };
      if (source.kind === "ironbee" || age < refreshIntervalMs) return cached.board;
    }
  } catch { /* A missing or invalid cache must not prevent a refresh. */ }
  let body: string;
  let board: PublishedBoard;
  try {
    body = await download(source.kind, options.fetcher ?? fetch);
    board = parseBoard(source.kind, body, false);
  } catch (error) {
    if (!cached) throw error;
    diagnostics.push(`${source.kind}: refresh failed; using the last verified response from ${new Date(cached.fetchedAt).toISOString()}`);
    return cached.board;
  }
  try {
    await mkdir(options.cacheDirectory, { recursive: true, mode: 0o700 });
    await storeCache(path, body, now);
  } catch { diagnostics.push(`${source.kind}: benchmark loaded but could not be cached`); }
  return board;
}

const evidencePriority = { favorable: 2, conflicting: 1, tied: 0.5, unmatched: 0, unfavorable: -1 };
const costTieBreak = 0.125;
const minimumRelativeCostDifference = 0.05;

function comparePublishedCost(comparisons: PublishedPair[]): NonNullable<PublishedReviewComparison["costVerdict"]> {
  let comparable = false;
  let cheaper = false;
  let pricier = false;
  for (const { incumbent, challenger } of comparisons) {
    const before = incumbent.costPerReview;
    const after = challenger.costPerReview;
    if (before === undefined || after === undefined || !incumbent.costBasis || incumbent.costBasis !== challenger.costBasis) continue;
    comparable = true;
    const relativeDifference = before === after ? 0 : (after - before) / Math.max(before, after);
    if (relativeDifference <= -minimumRelativeCostDifference) cheaper = true;
    if (relativeDifference >= minimumRelativeCostDifference) pricier = true;
  }
  if (!comparable) return "unavailable";
  if (cheaper && pricier) return "conflicting";
  if (cheaper) return "cheaper";
  return pricier ? "pricier" : "tied";
}

/** Model-level signals only. Never combines raw scores across different boards. */
export class PublishedReviewEvidence {
  #boards: { source: PublishedSource; board: PublishedBoard }[];
  #diagnostics: string[];
  constructor(boards: { source: PublishedSource; board: PublishedBoard }[], diagnostics: string[]) {
    this.#boards = boards;
    this.#diagnostics = diagnostics;
  }
  get diagnostics(): readonly string[] { return this.#diagnostics; }
  compare(incumbent: Launch, challenger: Launch): PublishedReviewComparison {
    const comparisons: PublishedPair[] = [];
    const incumbentId = `${incumbent.provider}/${incumbent.model}`;
    const challengerId = `${challenger.provider}/${challenger.model}`;
    for (const { source, board } of this.#boards) {
      const incumbentAlias = source.models[incumbentId];
      const challengerAlias = source.models[challengerId];
      if (!incumbentAlias || !challengerAlias || incumbentAlias === challengerAlias) continue;
      const current = board.scores.get(incumbentAlias);
      const next = board.scores.get(challengerAlias);
      if (!current || !next) continue;
      const { scores: _scores, ...provenance } = board;
      comparisons.push({ ...provenance, incumbent: current, challenger: next });
    }
    const improvements = comparisons.map(pair => pair.challenger.score - pair.incumbent.score);
    const favorable = improvements.some(change => change >= minimumSignal);
    const unfavorable = improvements.some(change => change <= -minimumSignal);
    const verdict = favorable && unfavorable ? "conflicting" : favorable ? "favorable" : unfavorable ? "unfavorable" : comparisons.length ? "tied" : "unmatched";
    const costVerdict = comparePublishedCost(comparisons);
    const costPriority = costVerdict === "cheaper" ? costTieBreak : costVerdict === "pricier" ? -costTieBreak : 0;
    return { verdict, costVerdict, priority: evidencePriority[verdict] + costPriority, comparisons };
  }
}

export async function loadPublishedReviewEvidence(sources: PublishedSource[], options: EvidenceLoadingOptions): Promise<PublishedReviewEvidence> {
  const diagnostics: string[] = [];
  const outcomes = await Promise.all(sources.map(async source => {
    try {
      const board = await loadBoard(source, options, diagnostics);
      if (!source.snapshot && board.publishedAt) {
        const age = (options.now?.() ?? Date.now()) - Date.parse(board.publishedAt);
        if (age < -24 * 60 * 60 * 1000 || age > maxPublishedAgeMs) throw new Error("Published leaderboard timestamp is outside the supported age window");
      }
      return { source, board };
    } catch (error) {
      const reason = error instanceof z.ZodError ? "unexpected published data schema" : error instanceof Error ? error.message : "source unavailable";
      diagnostics.push(`${source.kind}: ${reason}`);
      return undefined;
    }
  }));
  return new PublishedReviewEvidence(outcomes.filter(result => result !== undefined), diagnostics.sort());
}
