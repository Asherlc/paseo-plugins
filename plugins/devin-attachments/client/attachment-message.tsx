import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import type { z } from "zod";
import { attachmentBytes, attachmentInfo, type AttachmentInput } from "../shared/attachments";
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

function Attachment({
  href,
  input,
  hostId,
  theme,
}: {
  href: string;
  input: AttachmentInput;
  hostId: string;
  theme: MessageProps["theme"];
}) {
  const getInfo = useRpc(attachmentInfo);
  const getBytes = useRpc(attachmentBytes);
  const attachment = useQuery({
    queryKey: ["devin-attachments", hostId, input],
    async queryFn() {
      const info = await getInfo(input).catch(() => {
        throw new Error("fetch failed");
      });
      if ("error" in info) throw new Error(info.error);
      const bytes = await getBytes(input).catch(() => {
        throw new Error("fetch failed");
      });
      return { ...info, bytes };
    },
    staleTime: Infinity,
    gcTime: 30_000,
    retry: false,
  });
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
  return <AttachmentPreview {...attachment.data} href={href} theme={theme} />;
}

export function AttachmentMessage({ item, host, theme, layout }: MessageProps) {
  return (
    <View style={{ gap: layout.compact ? 8 : 12, minWidth: 0 }}>
      {item.data.map((part, index) =>
        "markdown" in part ? (
          <Markdown key={index}>{part.markdown}</Markdown>
        ) : (
          <Attachment key={index} {...part} hostId={host.id} theme={theme} />
        ),
      )}
    </View>
  );
}
