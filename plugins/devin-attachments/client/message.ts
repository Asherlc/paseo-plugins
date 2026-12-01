import type { Definition, Nodes, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";
import { attachmentInput, type AttachmentInput } from "../shared/attachments";

const linkSchema = z.object({ href: z.string(), input: attachmentInput });
export const messageSchema = z.array(
  z.union([z.object({ markdown: z.string() }), linkSchema]),
);
type AttachmentLink = z.output<typeof linkSchema>;
type Message = z.output<typeof messageSchema>;

const devinWebOrigin = /^https:\/\/(?:app\.devin\.ai|[\w-]+\.devinenterprise\.com)(?=\/)/i;
const bareUrl = /(?:devin|https):\/\/[^\s<>()\[\]"'`]+/gi;

function attachmentsInBlock(block: RootContent, definitions: Map<string, Definition>) {
  function urls(node: Nodes): string[] {
    switch (node.type) {
      case "link":
      case "image":
        return [node.url];
      case "linkReference":
      case "imageReference": {
        const definition = definitions.get(node.identifier);
        return definition ? [definition.url] : [];
      }
      case "text":
        return Array.from(node.value.matchAll(bareUrl), (match) =>
          match[0].replace(/[.,;:!?]+$/, ""),
        );
      default:
        return "children" in node ? node.children.flatMap(urls) : [];
    }
  }

  return urls(block);
}

function parseAttachmentLink(href: string): AttachmentLink | undefined {
  const privatePath = /^devin:\/\/\/attachments_private\/([^/]+)\/([^/?#]+)$/i.exec(href);
  let input;
  if (privatePath) {
    const [, orgId, uuid] = privatePath;
    input = attachmentInput.safeParse({ orgId, uuid });
  } else {
    const path = href.replace(devinWebOrigin, "");
    const match = /^\/attachments\/([^/?#]+)\/([^/?#]+)(?:[?#].*)?$/.exec(path);
    if (!match || path === href) return;
    const [, uuid, name] = match;
    try {
      input = attachmentInput.safeParse({ uuid, filename: decodeURIComponent(name) });
    } catch {
      return;
    }
  }
  if (input.success) return { href, input: input.data };
}

function isStandalone(block: RootContent, href: string) {
  if (block.type !== "paragraph" || block.children.length !== 1) return false;
  const [node] = block.children;
  return (
    node.type === "link" ||
    node.type === "image" ||
    node.type === "linkReference" ||
    node.type === "imageReference" ||
    (node.type === "text" && node.value.trim() === href)
  );
}

export function attachmentMessage(text: string): Message | undefined {
  if (!/devin:\/\/\/attachments_private\/|\.devin(?:enterprise\.com|\.ai)\/attachments\//i.test(text)) {
    return;
  }

  const blocks = fromMarkdown(text).children;
  const definitions = new Map<string, Definition>();
  for (const block of blocks) {
    if (block.type === "definition" && !definitions.has(block.identifier)) {
      definitions.set(block.identifier, block);
    }
  }

  const filenameHints = new Map<string, string>();
  const orgHints = new Map<string, Set<string>>();
  const sessionHints = new Set<string>();
  const matches = blocks.map((block) => {
    const links = new Map<string, AttachmentLink>();
    for (const href of attachmentsInBlock(block, definitions)) {
      const session = devinWebOrigin.test(href)
        ? /^\/sessions\/(devin-[\da-z-]{1,122})\/?(?:[?#].*)?$/i.exec(
            href.replace(devinWebOrigin, ""),
          )
        : null;
      if (session) sessionHints.add(session[1]);
      const link = parseAttachmentLink(href);
      if (!link) continue;
      links.set(href, link);
      const { uuid, filename, orgId } = link.input;
      if (filename) filenameHints.set(uuid, filename);
      if (orgId) {
        const orgs = orgHints.get(uuid) ?? new Set<string>();
        orgs.add(orgId);
        orgHints.set(uuid, orgs);
      }
    }
    return [...links.values()];
  });
  if (!matches.some((links) => links.length)) return;

  const message: Message = [];
  const definitionMarkdown = [...definitions.values()]
    .map((node) => text.slice(node.position!.start.offset, node.position!.end.offset))
    .join("\n");
  const sessionId = sessionHints.size === 1 ? [...sessionHints][0] : undefined;
  let offset = 0;

  function addMarkdown(end: number) {
    const markdown = text.slice(offset, end).trimEnd();
    if (markdown.trim()) {
      message.push({ markdown: definitionMarkdown ? `${markdown}\n\n${definitionMarkdown}` : markdown });
    }
  }

  blocks.forEach((block, index) => {
    const links = matches[index];
    if (!links.length || !block.position) return;
    const { start, end } = block.position;
    addMarkdown((links.length === 1 && isStandalone(block, links[0].href) ? start : end).offset!);
    offset = end.offset!;
    for (const { href, input } of links) {
      const orgs = orgHints.get(input.uuid);
      const orgId = input.orgId ?? (orgs?.size === 1 ? [...orgs][0] : undefined);
      const filename = input.filename ?? filenameHints.get(input.uuid);
      const hints: AttachmentInput = {
        uuid: input.uuid,
        ...(orgId ? { orgId } : {}),
        ...(filename ? { filename } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
      message.push({ href, input: hints });
    }
  });
  addMarkdown(text.length);
  return message;
}
