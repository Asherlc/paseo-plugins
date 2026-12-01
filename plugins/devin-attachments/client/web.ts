import { createElement, useEffect, useState } from "react";
import { Platform } from "react-native";

export function useAttachmentUrl(bytes: Uint8Array, contentType: string) {
  const [source, setSource] = useState<{ bytes: Uint8Array; url: string }>();
  useEffect(() => {
    if (Platform.OS !== "web") return;
    // React Native types omit the browser Blob overload for typed arrays.
    const BrowserBlob = Blob as unknown as new (
      parts: Uint8Array[],
      options: { type: string },
    ) => Blob;
    const url = URL.createObjectURL(new BrowserBlob([bytes], { type: contentType }));
    setSource({ bytes, url });
    return () => URL.revokeObjectURL(url);
  }, [bytes, contentType]);
  return source?.bytes === bytes ? source.url : undefined;
}

export function AttachmentAnchor({
  href,
  filename,
  color,
}: {
  href: string;
  filename?: string;
  color: string;
}) {
  if (Platform.OS !== "web") return null;
  return createElement(
    "a",
    {
      href,
      download: filename,
      target: filename ? undefined : "_blank",
      rel: "noopener noreferrer",
      style: { color, overflowWrap: "anywhere" },
    },
    filename ? `Download ${filename}` : href,
  );
}

export function AttachmentMedia({
  url,
  filename,
  kind,
  onError,
}: {
  url: string;
  filename: string;
  kind: "image" | "video";
  onError: () => void;
}) {
  if (Platform.OS !== "web") return null;
  const style = { display: "block", maxWidth: "100%", maxHeight: 480, objectFit: "contain" } as const;
  return kind === "image"
    ? createElement("img", { src: url, alt: filename, loading: "lazy", style, onError })
    : createElement("video", {
        src: url,
        "aria-label": filename,
        controls: true,
        preload: "metadata",
        playsInline: true,
        style,
        onError,
      });
}
