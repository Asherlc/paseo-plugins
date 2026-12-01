import { z } from "zod";
import {
  attachmentInput, defaultAttachmentHost, pathSegment,
  type AttachmentInput, type SessionArtifactInput,
} from "../shared/attachments";
import { attachmentHost, type ConnectionSettings } from "../shared/settings";

const maxFileBytes = 64 * 1024 * 1024;
const maxCacheBytes = 128 * 1024 * 1024;
const maxCacheEntries = 128;
const apiOrigin = "https://api.devin.ai";
const defaultMimeType = "application/octet-stream";
const redirectCodes = new Set([301, 302, 303, 307, 308]);
const sessionAttachment = z.object({
  attachment_id: pathSegment,
  name: pathSegment,
  url: z.string().optional(),
});
const listResponse = z.union([z.array(z.unknown()), z.object({ items: z.array(z.unknown()) })]);

type Attachment = { filename: string; contentType: string; bytes: Uint8Array };
type Failure = { error: string };
type Result = Attachment | Failure;

function responseFailure(status: number): Failure {
  if (status === 401 || status === 403) return { error: "auth required" };
  if (status === 404 || status === 410) return { error: "not found" };
  return { error: "fetch failed" };
}

function decodeFilename(value: string | undefined): string | undefined {
  if (!value) return;
  try {
    return pathSegment.safeParse(decodeURIComponent(value)).data;
  } catch {
    return undefined;
  }
}

function filenameFromHeader(disposition: string): string | undefined {
  const extended = /(?:^|;)\s*filename\*=UTF-8'[^']*'([^;]+)/i.exec(disposition)?.[1];
  const plain = /(?:^|;)\s*filename=(?:"([^"]+)"|([^;]+))/i.exec(disposition);
  return decodeFilename(extended?.trim()) ?? pathSegment.safeParse((plain?.[1] ?? plain?.[2])?.trim()).data;
}

async function readBytes(response: Response): Promise<Uint8Array | Failure> {
  if (Number(response.headers.get("content-length")) > maxFileBytes) {
    await response.body?.cancel();
    return { error: "attachment too large" };
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();

  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxFileBytes) {
      await reader.cancel();
      return { error: "attachment too large" };
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function createResolver({
  config = {},
  request = fetch,
}: { config?: Partial<ConnectionSettings>; request?: typeof fetch } = {}) {
  const cache = new Map<string, Attachment>();
  const pending = new Map<string, Promise<Result>>();
  let cachedBytes = 0;
  const token = config.token?.trim();
  const host = config.host?.trim().toLowerCase() || defaultAttachmentHost;
  const orgDefault = config.orgId?.trim() || undefined;
  const sessionDefault = config.sessionId?.trim() || undefined;

  async function getFile(initialUrl: string, uuid: string, filename?: string): Promise<Result> {
    try {
      const signal = AbortSignal.timeout(initialUrl.startsWith(apiOrigin + "/") ? 14_000 : 4_000);
      let url = new URL(initialUrl);
      for (let hop = 0; hop <= 4; hop++) {
        const headers = hop === 0 && url.origin === apiOrigin && token
          ? { Authorization: `Bearer ${token}` }
          : undefined;
        const response = await request(url, { headers, redirect: "manual", signal });
        if (redirectCodes.has(response.status)) {
          const location = response.headers.get("location");
          await response.body?.cancel();
          if (!location) break;
          url = new URL(location, url);
          if (url.protocol !== "https:" || url.username || url.password) break;
          if (/(?:^|\/)(?:login|signin|sign-in|oauth|saml)(?:\/|$)/i.test(url.pathname)) {
            return { error: "auth required" };
          }
          continue;
        }

        if (!response.ok) {
          await response.body?.cancel();
          return responseFailure(response.status);
        }
        const disposition = response.headers.get("content-disposition") ?? "";
        const rawType = response.headers.get("content-type") ?? defaultMimeType;
        const contentType = rawType.split(";")[0].trim().toLowerCase() || defaultMimeType;
        const name = filenameFromHeader(disposition) ?? filename
          ?? decodeFilename(url.pathname.split(`/attachments/${uuid}/`)[1]);
        if (contentType === "text/html" && !name?.match(/\.html?$/i) && !disposition) {
          await response.body?.cancel();
          return { error: "auth required" };
        }
        const bytes = await readBytes(response);
        if ("error" in bytes) return bytes;
        return { bytes, filename: name ?? uuid, contentType };
      }
    } catch {
      // Network, timeout, and credential errors produce a portable, short reason.
    }
    return { error: "fetch failed" };
  }

  async function lookupFilename(orgId: string, sessionId: string, uuid: string) {
    try {
      const response = await request(`${apiOrigin}/v3/organizations/${orgId}/sessions/${sessionId}/attachments`, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(4_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return responseFailure(response.status);
      }
      const list = listResponse.safeParse(await response.json());
      if (!list.success) return { error: "fetch failed" };
      for (const candidate of Array.isArray(list.data) ? list.data : list.data.items) {
        const parsed = sessionAttachment.safeParse(candidate);
        if (!parsed.success) continue;
        const { attachment_id, name, url } = parsed.data;
        if (attachment_id.toLowerCase() === uuid || url?.split(/[/?#]/).includes(uuid)) {
          return { attachmentId: attachment_id, filename: name };
        }
      }
      return { error: "not found" };
    } catch {
      return { error: "fetch failed" };
    }
  }

  async function download({ uuid, orgId, sessionId, filename }: AttachmentInput): Promise<Result> {
    const webUrl = `https://${host}/attachments/${uuid}`;
    const bare = await getFile(webUrl, uuid, filename);
    if ("bytes" in bare || bare.error === "attachment too large") return bare;

    let attachmentId = uuid;
    if (!filename) {
      if (!token) return { error: "auth required" };
      if (!orgId || !sessionId) return { error: "Devin session ID or filename required" };
      const lookup = await lookupFilename(orgId, sessionId, uuid);
      if ("error" in lookup) return { error: lookup.error ?? "fetch failed" };
      ({ attachmentId, filename } = lookup);
    }

    const web = await getFile(`${webUrl}/${encodeURIComponent(filename)}`, uuid, filename);
    if ("bytes" in web || web.error === "attachment too large") return web;
    if (!token) return { error: "auth required" };
    if (!orgId) return { error: "Devin organization ID required" };
    return getFile(
      `${apiOrigin}/v3/organizations/${orgId}/attachments/${encodeURIComponent(attachmentId)}/${encodeURIComponent(filename)}`,
      uuid,
      filename,
    );
  }

  function remember(key: string, attachment: Attachment) {
    cachedBytes -= cache.get(key)?.bytes.byteLength ?? 0;
    cache.delete(key);
    cache.set(key, attachment);
    cachedBytes += attachment.bytes.byteLength;
    while (cachedBytes > maxCacheBytes || cache.size > maxCacheEntries) {
      const oldest = cache.keys().next().value!;
      cachedBytes -= cache.get(oldest)!.bytes.byteLength;
      cache.delete(oldest);
    }
  }

  function resolveCached(key: string, pendingKey: string, load: () => Promise<Result>): Promise<Result> {
    const cached = cache.get(key);
    if (cached) {
      remember(key, cached);
      return Promise.resolve(cached);
    }

    const active = pending.get(pendingKey);
    if (active) return active;
    const loading = load()
      .then((result) => {
        if ("bytes" in result) remember(key, result);
        return result;
      })
      .catch(() => ({ error: "fetch failed" }))
      .finally(() => pending.delete(pendingKey));
    pending.set(pendingKey, loading);
    return loading;
  }

  async function resolve(input: AttachmentInput): Promise<Result> {
    if (!attachmentHost.safeParse(host).success) return { error: "invalid attachment host" };
    const requestedOrg = input.orgId ?? orgDefault;
    const parsed = attachmentInput.safeParse({
      ...input,
      orgId: requestedOrg,
      sessionId: input.sessionId ?? (requestedOrg === orgDefault ? sessionDefault : undefined),
    });
    if (!parsed.success) return { error: "invalid attachment reference" };
    const { uuid, orgId, sessionId, filename } = parsed.data;
    const key = JSON.stringify([orgId, uuid]);
    return resolveCached(key, JSON.stringify([key, sessionId, filename]), () => download(parsed.data));
  }

  async function resolveArtifact({ orgId, sessionId, attachmentId, filename }: SessionArtifactInput): Promise<Result> {
    if (!token) return { error: "auth required" };
    const key = JSON.stringify([orgId, attachmentId, filename]);
    return resolveCached(key, JSON.stringify([key, sessionId]), () => getFile(
      `${apiOrigin}/v3/organizations/${orgId}/attachments/${encodeURIComponent(attachmentId)}/${encodeURIComponent(filename)}`,
      attachmentId,
      filename,
    ));
  }

  return { resolve, resolveArtifact };
}
