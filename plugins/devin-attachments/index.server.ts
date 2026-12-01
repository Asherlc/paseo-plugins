import type { RpcInput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { attachmentBytes, attachmentInfo } from "./shared/attachments";
import { connectionSettings } from "./shared/settings";
import { createResolver } from "./server/resolver";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(connectionSettings);
  let current: { revision: string; resolve: ReturnType<typeof createResolver> } | undefined;

  async function resolve({ settingsRevision, ...input }: RpcInput<typeof attachmentInfo>) {
    const state = await settings.read().catch(() => undefined);
    if (state?.status !== "ready") return { error: "Devin settings unavailable" };
    if (state.revision !== settingsRevision) return { error: "Devin settings changed" };
    if (current?.revision !== state.revision) {
      current = { revision: state.revision, resolve: createResolver({ config: state.values }) };
    }
    return current.resolve(input);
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
  return () => {};
}
