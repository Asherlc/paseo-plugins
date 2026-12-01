import type { PluginServerContext } from "@getpaseo/plugin/server";
import { attachmentBytes, attachmentInfo } from "./shared/attachments";
import { createResolver } from "./server/resolver";

export default function contribute(server: PluginServerContext) {
  const resolve = createResolver();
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
