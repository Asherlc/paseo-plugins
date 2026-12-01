import { useAgent, useRpc, useSettings, useWorkspace, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import type { z } from "zod";
import { attachmentBytes, attachmentInfo, type AttachmentInput, type SessionArtifactInput } from "../shared/attachments";
import { connectionSettings } from "../shared/settings";
import { withWorkspaceSession, workspaceSession, workspaceSessionKey } from "../shared/workspace";
import type { messageSchema } from "./message";
import { AttachmentAnchor, AttachmentMedia, useAttachmentUrl } from "./web";

type MessageProps = PluginTimelineItemProps<z.output<typeof messageSchema>>;

function OriginalLink({
  href,
  reason,
  theme,
}: {
  href: string;
  reason: string;
  theme: MessageProps["theme"];
}) {
  return (
    <View>
      <AttachmentAnchor href={href} color={theme.colors.foreground} />
      <Text style={{ color: theme.colors.foregroundMuted }}>{reason}</Text>
    </View>
  );
}

function AttachmentPreview({
  bytes,
  contentType,
  filename,
  href,
  theme,
}: {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
  href: string;
  theme: MessageProps["theme"];
}) {
  const mime = contentType.split(";")[0].trim().toLowerCase();
  const webp = filename.toLowerCase().endsWith(".webp") && !mime.startsWith("image/");
  const kind = mime === "video/mp4" ? "video" : mime.startsWith("image/") || webp ? "image" : "download";
  const url = useAttachmentUrl(bytes, kind === "image" && webp ? "image/webp" : mime);
  const [failedUrl, setFailedUrl] = useState<string>();
  if (!url) return null;
  if (kind === "download") {
    return <AttachmentAnchor href={url} filename={filename} color={theme.colors.foreground} />;
  }
  if (url === failedUrl) return <OriginalLink href={href} reason="preview unavailable" theme={theme} />;
  return <AttachmentMedia url={url} filename={filename} kind={kind} onError={() => setFailedUrl(url)} />;
}

export function Attachment({
  href,
  input,
  hostId,
  settingsRevision,
  settingsUnavailable,
  hintedContentType,
  theme,
}: {
  href: string;
  input: AttachmentInput | SessionArtifactInput;
  hostId: string;
  settingsRevision?: string;
  settingsUnavailable?: boolean;
  hintedContentType?: string;
  theme: MessageProps["theme"];
}) {
  const getInfo = useRpc(attachmentInfo);
  const getBytes = useRpc(attachmentBytes);
  const attachment = useQuery({
    queryKey: ["devin-attachments", hostId, settingsRevision, input],
    enabled: settingsRevision !== undefined,
    async queryFn() {
      if (settingsRevision === undefined) throw new Error("Devin settings unavailable");
      const request = { ...input, settingsRevision };
      const info = await getInfo(request).catch(() => {
        throw new Error("fetch failed");
      });
      if ("error" in info) throw new Error(info.error);
      const bytes = await getBytes(request).catch(() => {
        throw new Error("fetch failed");
      });
      return { ...info, bytes };
    },
    staleTime: Infinity,
    gcTime: 30_000,
    retry: false,
  });
  if (settingsUnavailable) {
    return <OriginalLink href={href} reason="Devin settings unavailable" theme={theme} />;
  }
  if (attachment.isPending) {
    return <Text style={{ color: theme.colors.foregroundMuted }}>Loading Devin attachment…</Text>;
  }
  if (attachment.isError) {
    return (
      <OriginalLink
        href={href}
        reason={attachment.error.message}
        theme={theme}
      />
    );
  }
  const contentType = attachment.data.contentType === "application/octet-stream" && hintedContentType
    ? hintedContentType : attachment.data.contentType;
  return <AttachmentPreview {...attachment.data} contentType={contentType} href={href} theme={theme} />;
}

export function AttachmentMessage({ item, host, theme, layout, agentId }: MessageProps) {
  const settings = useSettings(connectionSettings);
  const workspaceId = useAgent(agentId, (agent) => agent.workspace.id);
  const linked = useWorkspace(workspaceId ?? "", (workspace) => workspace.metadata[workspaceSessionKey]);
  const link = workspaceSession.safeParse(linked).data;
  return (
    <View style={{ gap: layout.compact ? 8 : 12, minWidth: 0 }}>
      {item.data.map((part, index) =>
        "markdown" in part ? (
          <Markdown key={index}>{part.markdown}</Markdown>
        ) : (
          <Attachment
            key={index}
            href={part.href}
            input={withWorkspaceSession(part.input, link)}
            hostId={host.id}
            settingsRevision={settings.status === "ready" ? settings.revision : undefined}
            settingsUnavailable={settings.status === "error" || settings.status === "invalid"}
            theme={theme}
          />
        ),
      )}
    </View>
  );
}
