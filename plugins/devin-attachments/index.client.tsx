import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { AttachmentMessage } from "./client/attachment-message";
import { ConnectionSettingsScreen } from "./client/connection-settings";
import { attachmentMessage, messageSchema } from "./client/message";
import { DevinWorkspacePanel } from "./client/workspace-panel";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "connection",
    title: "Devin",
    icon: "Paperclip",
    Component: ConnectionSettingsScreen,
  });
  const removePanel = client.addWorkspacePanel({
    id: "devin",
    title: "Devin",
    icon: "Bot",
    Component: (props) => <DevinWorkspacePanel key={props.workspaceId} {...props} client={client} />,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "open-devin",
    title: "Open Devin",
    icon: "Bot",
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("devin");
    },
  });
  function removeWorkspaceContributions() {
    removeCommand();
    removePanel();
    removeSettings();
  }
  if (Platform.OS !== "web") return removeWorkspaceContributions;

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
    removeWorkspaceContributions();
  };
}
