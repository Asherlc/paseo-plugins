import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const defaultAttachmentHost = "amplitude.devinenterprise.com";

export const pathSegment = z.string().min(1).max(1024).refine(
  (value) => value !== "." && value !== ".." && !/[\\/\u0000-\u001f\u007f]/.test(value),
);

export const attachmentInput = z.object({
  uuid: z.uuid().toLowerCase(),
  orgId: z.string().regex(/^org-[a-z0-9-]+$/i).max(128).optional(),
  sessionId: z.string().regex(/^devin-[a-z0-9-]+$/i).max(128).optional(),
  filename: pathSegment.optional(),
});

export type AttachmentInput = z.output<typeof attachmentInput>;

export const sessionArtifactInput = z.object({
  attachmentId: pathSegment,
  orgId: attachmentInput.shape.orgId.unwrap(),
  sessionId: attachmentInput.shape.sessionId.unwrap(),
  filename: pathSegment,
});
export type SessionArtifactInput = z.output<typeof sessionArtifactInput>;
const attachmentRequest = z.union([
  attachmentInput.extend({ settingsRevision: z.string() }),
  sessionArtifactInput.extend({ settingsRevision: z.string() }),
]);

export const attachmentInfo = defineRpc({
  name: "attachment.info",
  input: attachmentRequest,
  output: z.union([
    z.object({ filename: z.string(), contentType: z.string() }),
    z.object({ error: z.string() }),
  ]),
});

export const attachmentBytes = defineRpc({
  name: "attachment.bytes",
  input: attachmentRequest,
  output: z.instanceof(Uint8Array),
});
