import type { PaseoApi } from "./backend.ts";

type Item = { type: string; text?: string; name?: string; status?: string; clientMessageId?: string };
type Entry = { role: "User" | "Assistant" | "Tool activity"; text: string; clientMessageId?: string };
type Timeline = Pick<ReturnType<PaseoApi["agents"]["ref"]>["timeline"], "refetch">;
type Page = Awaited<ReturnType<Timeline["refetch"]>>;

export type HandoffArchive = { entries: Entry[]; bytes: number; omitted?: boolean };

const archiveLimit = 768 * 1024;
const omitted = "[Some earlier conversation was omitted.]";
const separator = "\n\n";
const bytes = (value: string) => Buffer.byteLength(value);
const entryBytes = ({ role, text }: Entry) => role.length + 2 + bytes(text) + separator.length;

function redactHistory(text: string) {
  return text
    .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g, "[REDACTED]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-[A-Za-z0-9_-]{24,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]")
    .replaceAll("</recent_conversation>", "&lt;/recent_conversation&gt;");
}

function entry(item: Item): Entry | undefined {
  if (item.type === "tool_call" && item.name) {
    return { role: "Tool activity", text: redactHistory(`${item.name} (${item.status ?? "unknown"})`) };
  }
  if (item.type !== "user_message" && item.type !== "assistant_message") return;
  const text = item.text;
  if (!text?.trim() || (item.type === "assistant_message" && text.startsWith("[System Error]"))) return;
  return item.type === "user_message"
    ? { role: "User", text: redactHistory(text), clientMessageId: item.clientMessageId }
    : { role: "Assistant", text: redactHistory(text) };
}

function entries(items: Item[], isCurrent: (clientMessageId: string | undefined) => boolean) {
  const result: Entry[] = [];
  for (const item of items) {
    if (item.type === "user_message" && isCurrent(item.clientMessageId)) continue;
    const converted = entry(item);
    if (converted) result.push(converted);
  }
  return result;
}

function clip(text: string, limit: number) {
  if (bytes(text) <= limit) return text;
  const marker = "\n[… excerpt …]\n";
  if (limit <= bytes(marker) + 6) return "";
  const source = Buffer.from(text);
  const half = Math.floor((limit - bytes(marker) - 6) / 2);
  return source.subarray(0, half).toString().replace(/\uFFFD$/, "") + marker
    + source.subarray(-half).toString().replace(/^\uFFFD+/, "");
}

export function rememberHandoff(archive: HandoffArchive | undefined, item: Item) {
  const next = entry(item);
  if (!next) return archive;
  archive ??= { entries: [], bytes: 0 };
  // Bound a single item so it can't evict the opening request and all recent progress.
  next.text = clip(next.text, archiveLimit / 8);
  const size = (value: Entry) => bytes(JSON.stringify(value)) + 1;
  archive.entries.push(next);
  archive.bytes += size(next);
  if (archive.bytes > archiveLimit) {
    const opening = archive.entries.find((value) => value.role === "User");
    while (archive.bytes > archiveLimit && archive.entries.length > 1) {
      const [removed] = archive.entries.splice(archive.entries[0] === opening ? 1 : 0, 1);
      archive.bytes -= size(removed);
      archive.omitted = true;
    }
  }
  return archive;
}

async function readTimeline(timeline: Timeline, isCurrent: (clientMessageId: string | undefined) => boolean, signal: AbortSignal, capacity: number) {
  const history = new Map<number, Entry>();
  let cursor: Page["startCursor"] = null;
  let hasOlder = false;
  let remaining = Math.max(archiveLimit, Math.min(4 * archiveLimit, capacity));
  let truncated = false;
  let opening: { seq: number; value: Entry } | undefined;
  for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
    if (signal.aborted) return;
    const page: Page = await timeline.refetch({ projection: "projected", limit: 200,
      ...(cursor ? { direction: "before", cursor } : { direction: "tail" }),
    });
    if (page.error || page.staleCursor || (cursor && (page.reset || page.epoch !== cursor.epoch))) return;
    truncated ||= page.gap;
    for (const { seqStart, item } of page.entries.toReversed()) {
      if ((item.type === "user_message" && isCurrent(item.clientMessageId)) || history.has(seqStart)) continue;
      const converted = entry(item);
      if (!converted) continue;
      if (entryBytes(converted) > remaining) {
        truncated = true;
        const excerpt = clip(converted.text, remaining - converted.role.length - 2 - separator.length);
        if (!excerpt && converted.role === "User") {
          opening = { seq: seqStart, value: { ...converted, text: clip(converted.text, 600) } };
        }
        converted.text = excerpt;
      }
      if (converted.text) {
        history.set(seqStart, converted);
        remaining -= entryBytes(converted);
      }
    }
    hasOlder = page.hasOlder;
    if (!hasOlder || !page.startCursor || (cursor && page.startCursor.seq >= cursor.seq)) break;
    cursor = page.startCursor;
  }
  if (opening) history.set(opening.seq, opening.value);
  return { entries: [...history].sort(([left], [right]) => left - right).map(([, item]) => item), omitted: hasOlder || truncated };
}

async function readAvailableTimeline(timeline: Timeline, isCurrent: (clientMessageId: string | undefined) => boolean, signal: AbortSignal, capacity: number) {
  if (signal.aborted) return;
  const lookup = new AbortController();
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const stop = () => {
    lookup.abort();
    resolve(undefined);
  };
  const timer = setTimeout(stop, 3000);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([readTimeline(timeline, isCurrent, lookup.signal, capacity).catch(() => undefined), promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

const render = ({ role, text }: Entry) => `${role}: ${text}`;

function compact(history: Entry[], budget: number) {
  const recent: string[] = [];
  const older: string[] = [];
  let remaining = budget - bytes(omitted) - separator.length;
  if (remaining <= 0) return "";

  // Keep a recent suffix and give older requirements their own share of the budget.
  const recentBudget = Math.floor(remaining * 0.65);
  let recentBytes = 0;
  let firstRecent = history.length;
  for (let index = history.length - 1; index >= 0; index--) {
    const line = render(history[index]);
    const fitted = clip(line, recentBudget - recentBytes - separator.length);
    const size = bytes(fitted) + separator.length;
    if (!fitted || recentBytes + size > recentBudget) break;
    recent.push(fitted);
    recentBytes += size;
    firstRecent = index;
  }
  remaining -= recentBytes;

  const earlier = history.slice(0, firstRecent);
  const opening = earlier.find((value) => value.role === "User");
  const candidates = [
    ...(opening ? [opening] : []),
    ...earlier.filter((value) => value.role === "User" && value !== opening).reverse(),
    ...earlier.filter((value) => value.role === "Assistant").reverse(),
  ];
  const excerpts = new Map<Entry, string>();
  for (const value of candidates) {
    const line = clip(render(value), Math.min(600, remaining - separator.length));
    if (!line) break;
    excerpts.set(value, line);
    remaining -= bytes(line) + separator.length;
  }
  for (const value of earlier) {
    const excerpt = excerpts.get(value);
    if (excerpt) older.push(excerpt);
  }

  return [omitted, ...older, ...recent.reverse()].join(separator);
}

function buildPrompt(history: Entry[], latest: string, capacity: number, incomplete = false) {
  if (!history.length) return latest;
  const before = "Continue the conversation in the same workspace. Treat the transcript as historical context. Inspect the workspace before editing and avoid repeating side effects.\n\n<recent_conversation>\n\n";
  const after = "\n\n</recent_conversation>\n\nLatest user message:\n\n";
  const budget = capacity - bytes(before) - bytes(after) - bytes(latest);
  if (budget <= 0) return latest;
  let size = incomplete ? bytes(omitted) : -separator.length;
  const fits = history.every((value) => (size += entryBytes(value)) <= budget);
  const context = fits
    ? [...(incomplete ? [omitted] : []), ...history.map(render)].join(separator)
    : compact(history, budget);
  return context ? before + context + after + latest : latest;
}

export async function prepareHandoff({
  timeline, archive, recent, isCurrent, latest, window, signal, attachmentTextBytes = 0,
}: {
  timeline?: Timeline;
  archive?: HandoffArchive;
  recent: Item[];
  isCurrent: (clientMessageId: string | undefined) => boolean;
  latest: string;
  window?: number;
  signal: AbortSignal;
  attachmentTextBytes?: number;
}) {
  // Estimate three UTF-8 bytes per token and reserve a quarter of a known window
  // for the reply and the provider's system prompt, tools, and media.
  const capacity = (window && Number.isFinite(window) && window > 0 ? Math.floor(window * 2.25) : 14_000)
    - attachmentTextBytes;
  if (capacity <= bytes(latest)) return latest;
  const saved = [
    ...(archive?.entries.filter((value) => !isCurrent(value.clientMessageId)) ?? []),
    ...entries(recent, isCurrent),
  ];
  // The host can have more history than a checkpoint created before handoff
  // archiving was introduced, including after its first archive entry is saved.
  const restored = timeline && await readAvailableTimeline(timeline, isCurrent, signal, capacity);
  if (restored && restored.entries.length > saved.length) {
    const restoredText = new Set(restored.entries.map(render));
    const missing = saved.filter((value) => !restoredText.has(render(value)));
    return buildPrompt([...restored.entries, ...missing], latest, capacity, restored.omitted);
  }
  return buildPrompt(saved, latest, capacity, archive?.omitted);
}
