import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { AttachmentMessage } from "./client/attachment-message";
import { ConnectionSettingsScreen } from "./client/connection-settings";
import { attachmentMessage, messageSchema } from "./client/message";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "connection",
    title: "Devin attachments",
    icon: "Paperclip",
    Component: ConnectionSettingsScreen,
  });
  if (Platform.OS !== "web") return removeSettings;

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
    removeSettings();
  };
}
