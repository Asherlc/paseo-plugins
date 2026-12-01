import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { pathSegment } from "./attachments";
import { previewUrl, repoSlug, sessionRef } from "./workspace";

const httpsUrl = z.url({ protocol: /^https$/ });
const sessionInput = sessionRef.extend({ settingsRevision: z.string() });

export const readSession = defineRpc({
  name: "session.read",
  input: sessionInput,
  output: z.object({
    title: z.string(),
    url: httpsUrl,
    status: z.string(),
    pullRequests: z.array(z.object({ url: httpsUrl, state: z.string() })),
  }),
});

export const readArtifacts = defineRpc({
  name: "session.artifacts",
  input: sessionInput,
  output: z.array(z.object({
    id: pathSegment,
    filename: pathSegment,
    url: httpsUrl,
    contentType: z.string().optional(),
  })),
});

export const readPreviews = defineRpc({
  name: "session.previews",
  input: sessionInput.extend({ cursor: z.string().max(4096).optional() }),
  output: z.object({ urls: z.array(previewUrl), next: z.string().optional() }),
});

export const readInsights = defineRpc({
  name: "session.insights",
  input: sessionInput,
  output: z.object({
    status: z.enum(["missing", "started", "failed", "completed"]),
    issues: z.array(z.object({ label: z.string(), impact: z.string(), description: z.string() })),
    suggestedPrompt: z.string().optional(),
  }),
});

export const startInsights = defineRpc({
  name: "session.generate-insights",
  input: sessionInput,
  output: z.literal(true),
});

export const detectRepository = defineRpc({
  name: "wiki.repository",
  input: z.object({ workspaceId: z.string().min(1) }),
  output: repoSlug.nullable(),
});

export const askDeepWiki = defineSubscription({
  name: "wiki.ask",
  input: z.object({
    repo: repoSlug,
    question: z.string().trim().min(1).max(2000),
    service: z.enum(["devin", "public"]),
    orgId: sessionRef.shape.orgId.optional(),
    settingsRevision: z.string(),
  }),
  event: z.union([z.object({ answer: z.string().min(1) }), z.object({ error: z.string() })]),
});
