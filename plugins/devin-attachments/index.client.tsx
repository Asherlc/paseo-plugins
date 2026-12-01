import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { AttachmentMessage } from "./client/attachment-message";
import { attachmentMessage, messageSchema } from "./client/message";

export default function contribute(client: PluginClientContext) {
  if (Platform.OS !== "web") return () => {};

  const removeRenderer = client.addTimelineRenderer({
    kind: "attachment-message",
    version: 1,
    schema: messageSchema,
    Component: AttachmentMessage,
  });
  const removeTransformer = client.addTimelineTransformer({
    id: "devin-attachments",
    query: { itemType: "assistant_message" },
    transform({ item, phase }) {
      if (phase !== "complete") return;
      const data = attachmentMessage(item.text);
      if (data) {
        return { items: [{ type: "plugin", kind: "attachment-message", version: 1, data }] };
      }
    },
  });

  return () => {
    removeTransformer();
    removeRenderer();
  };
}
