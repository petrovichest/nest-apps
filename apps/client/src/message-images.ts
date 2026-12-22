import type { Definition, Nodes } from "mdast";
import { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { artifactDescriptor, localImagePath, markdownFileUrl } from "./artifacts";

export type MessageImage = { key: string; src: string; localPath: string | null; label: string };

const parser = unified().use(remarkParse).use(remarkGfm);

export function messageImage(
  src: string | undefined,
  cwd?: string,
  explicit = false,
): MessageImage | null {
  if (!src) return null;
  // The download API authorizes external images against this session's tool history.
  const localPath = localImagePath(src, cwd, { allowExternal: true });
  if (!defaultUrlTransform(src)) {
    if (!localPath) return null;
    src = markdownFileUrl({ path: localPath });
  }
  if (!localPath && !/^(?:https?:\/\/|data:image\/|blob:)/i.test(src)) return null;
  let fileName = localPath ?? src;
  let url: URL | undefined;
  if (/^https?:\/\//i.test(src)) {
    try {
      url = new URL(src);
      fileName = decodeURI(url.pathname);
    } catch {
      return null;
    }
  }
  const descriptor = artifactDescriptor(fileName);
  if (!explicit && (descriptor?.kind !== "image" || (!localPath && !/^https?:\/\//i.test(src))))
    return null;
  if (url?.protocol === "https:" && url.hostname === "github.com" && descriptor?.kind === "image") {
    const path = url.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+\/[^/]+)$/);
    if (path)
      src = `https://raw.githubusercontent.com/${path[1]}/${path[2]}/${path[3]}${url.search}${url.hash}`;
  }
  return {
    key: localPath ?? src,
    src,
    localPath,
    label: src.startsWith("data:") ? "" : (fileName.split("/").at(-1) ?? ""),
  };
}

function nodeText(node: Nodes): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  return "children" in node ? node.children.map(nodeText).join("") : "";
}

export function collectMessageImages(
  text: string,
  attachments: readonly string[],
  cwd?: string,
  toolImages = false,
): MessageImage[] {
  const tree = parser.parse(text);
  const definitions = new Map<string, Definition>();
  const images = new Map<string, MessageImage>();
  const walk = (node: Nodes, visit: (node: Nodes) => void) => {
    visit(node);
    if ("children" in node) node.children.forEach((child) => walk(child, visit));
  };
  walk(tree, (node) => {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node);
  });
  walk(tree, (node) => {
    const explicit = node.type === "image" || node.type === "imageReference";
    const src =
      node.type === "image" || node.type === "link"
        ? node.url
        : node.type === "imageReference" || node.type === "linkReference"
          ? definitions.get(node.identifier)?.url
          : undefined;
    const image = messageImage(src, cwd, explicit);
    if (image && !images.has(image.key))
      images.set(image.key, { ...image, label: nodeText(node) || image.label });
  });
  for (const src of attachments) {
    // Attachments already passed the upload pipeline and may use data/blob URLs.
    const image = /^(data:image\/|blob:)/i.test(src)
      ? { key: src, src, localPath: null, label: "" }
      : toolImages && src.startsWith("/") && !src.startsWith("//")
        ? { key: src, src, localPath: src, label: src.split("/").at(-1) ?? "" }
        : messageImage(src, cwd, true);
    if (image && !images.has(image.key)) images.set(image.key, image);
  }
  return [...images.values()];
}
