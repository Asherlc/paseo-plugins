import { z } from "zod";
import { attachmentInput, type AttachmentInput } from "./attachments";

export const workspaceSessionKey = "devin.session";
export const previewUrl = z.string().max(4096).regex(
  /^https:\/\/[a-z0-9-]+\.preview\.devinapps\.com(?:[/?#][^\s\\]*)?$/i,
  "Enter a private Devin preview URL.",
);
export const sessionRef = attachmentInput.pick({ orgId: true, sessionId: true }).required();
export const workspaceSession = sessionRef.extend({ previewUrl: previewUrl.optional() });
export type WorkspaceSession = z.output<typeof workspaceSession>;

export function parseSessionId(value: string, configuredHost?: string) {
  const text = value.trim();
  const match = /^https:\/\/([^/:?#]+)\/sessions\/([^/?#]+)\/?(?:[?#][^\s]*)?$/i.exec(text);
  if (!match) return sessionRef.shape.sessionId.safeParse(text).data;
  const host = match[1].toLowerCase();
  if (host !== configuredHost && host !== "app.devin.ai" && !/^[a-z0-9-]+\.devinenterprise\.com$/.test(host)) return;
  return sessionRef.shape.sessionId.safeParse(match[2]).data;
}

export function withWorkspaceSession(input: AttachmentInput, link: WorkspaceSession | undefined): AttachmentInput {
  if (!link || input.orgId !== link.orgId || input.sessionId || input.filename) return input;
  return { ...input, sessionId: link.sessionId };
}

export const repoSlug = z.string().trim().max(199).regex(
  /^[a-z0-9](?:[a-z0-9-]{0,38})\/(?!\.{1,2}$)[a-z0-9_.-]+$/i,
  "Enter a GitHub repository in owner/repo format.",
);

export function githubRepoFromRemote(remote: string) {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/?#]+\/[^/?#]+)\/?$/i.exec(remote.trim());
  return match ? repoSlug.safeParse(match[1].replace(/\.git$/i, "")).data : undefined;
}
