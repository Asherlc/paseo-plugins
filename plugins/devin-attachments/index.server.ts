import type { RpcInput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { attachmentBytes, attachmentInfo } from "./shared/attachments";
import {
  askDeepWiki, detectRepository, readArtifacts, readInsights, readPreviews, readSession, startInsights,
} from "./shared/devin";
import { connectionSettings } from "./shared/settings";
import { createResolver } from "./server/resolver";
import { generateSessionInsights, getSession, getSessionAttachments, getSessionInsights, getSessionPreviews } from "./server/session";
import { queryDeepWiki, repositoryForDirectory } from "./server/wiki";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(connectionSettings);
  let current: { revision: string; resolve: ReturnType<typeof createResolver> } | undefined;

  async function connection(settingsRevision: string) {
    const state = await settings.read().catch(() => undefined);
    if (state?.status !== "ready") throw new Error("Devin settings unavailable");
    if (state.revision !== settingsRevision) throw new Error("Devin settings changed");
    return state;
  }

  async function token(settingsRevision: string) {
    const { values } = await connection(settingsRevision);
    if (!values.token) throw new Error("Configure a Devin API token in Settings.");
    return values.token;
  }

  async function resolve({ settingsRevision, ...input }: RpcInput<typeof attachmentInfo>) {
    const state = await connection(settingsRevision).catch((cause: Error) => ({ error: cause.message }));
    if ("error" in state) return state;
    if (current?.revision !== state.revision) {
      current = { revision: state.revision, resolve: createResolver({ config: state.values }) };
    }
    return "attachmentId" in input
      ? current.resolve.resolveArtifact(input)
      : current.resolve.resolve(input);
  }

  server.handle(attachmentInfo, async (input) => {
    const result = await resolve(input);
    if ("error" in result) return result;
    return { filename: result.filename, contentType: result.contentType };
  });
  server.handle(attachmentBytes, async (input) => {
    const result = await resolve(input);
    if ("error" in result) throw new Error(result.error);
    return result.bytes;
  });
  server.handle(readSession, async (input) => getSession(input, await token(input.settingsRevision)));
  server.handle(readArtifacts, async (input) => {
    const { values } = await connection(input.settingsRevision);
    if (!values.token) throw new Error("Configure a Devin API token in Settings.");
    const files = await getSessionAttachments(input, values.token);
    return files.map((file) => ({
      ...file,
      url: /^https:\/\/[^\s\\/@]+(?:[/?#]|$)/i.test(file.url)
        ? file.url
        : `https://${values.host}/attachments/${encodeURIComponent(file.id)}/${encodeURIComponent(file.filename)}`,
    }));
  });
  server.handle(readPreviews, async (input) =>
    getSessionPreviews(input, await token(input.settingsRevision), input.cursor),
  );
  server.handle(readInsights, async (input) => getSessionInsights(input, await token(input.settingsRevision)));
  server.handle(startInsights, async (input) => {
    await generateSessionInsights(input, await token(input.settingsRevision));
    return true as const;
  });
  server.handle(detectRepository, async ({ workspaceId }, { paseo }) => {
    const workspace = await paseo.workspaces.ref(workspaceId).refresh();
    return workspace?.workspaceDirectory ? repositoryForDirectory(workspace.workspaceDirectory) : null;
  });
  server.handle(askDeepWiki, async (input, { push, signal }) => {
    try {
      const { values } = await connection(input.settingsRevision);
      const answer = await queryDeepWiki({
        ...input, token: values.token, orgId: input.orgId ?? values.orgId,
      }, fetch, signal);
      if (!signal.aborted) await push({ answer });
    } catch (cause) {
      if (!signal.aborted) await push({ error: cause instanceof Error ? cause.message : "DeepWiki request failed." });
    }
  });
  return () => {};
}
