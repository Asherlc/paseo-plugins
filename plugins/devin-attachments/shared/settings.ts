import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { attachmentInput, defaultAttachmentHost } from "./attachments";

const dnsHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const attachmentHost = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(dnsHost, "Enter the Devin web hostname, such as amplitude.devinenterprise.com.")
  .refine((host) => host !== "api.devin.ai", "Enter your Devin web hostname.");

export const connectionSettings = defineSettings({
  id: "connection",
  scope: "host",
  version: 1,
  schema: z.object({
    token: z.string().trim().max(4096).regex(/^[!-~]*$/, "Enter the token without spaces.").default(""),
    host: attachmentHost.default(defaultAttachmentHost),
    orgId: z.string().trim().refine(
      (id) => !id || attachmentInput.shape.orgId.safeParse(id).success,
      "Enter an organization ID starting with org-.",
    ).default(""),
    sessionId: z.string().trim().refine(
      (id) => !id || attachmentInput.shape.sessionId.safeParse(id).success,
      "Enter a session ID starting with devin-.",
    ).default(""),
  }),
});

export type ConnectionSettings = z.output<typeof connectionSettings.schema>;
