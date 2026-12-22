import type { ThreadArtifactsResponse as ProtocolThreadArtifactsResponse } from "@codexnest/protocol";

export type ArtifactPreviewKind = "html" | "image" | "markdown" | "pdf" | "text" | "unsupported";

type FileLines = { start: number; end: number };
type FileReference = { path: string; lines?: FileLines };

export type ArtifactDescriptor = {
  fileName: string;
  format: string;
  kind: ArtifactPreviewKind;
  maxBytes: number;
  path: string;
  lines?: FileLines;
};

export type SessionArtifact = {
  id: string;
  label: string;
  path: string;
  fileName: string;
  relativePath: string;
  turnId: string;
  createdAt: number;
  format: string;
  preview: ArtifactDescriptor;
};

export type ThreadArtifactsResponse = ProtocolThreadArtifactsResponse;

const TEXT_PREVIEW_LIMIT = 2 * 1024 * 1024;
const IMAGE_PREVIEW_LIMIT = 25 * 1024 * 1024;
const PDF_PREVIEW_LIMIT = 50 * 1024 * 1024;

const IMAGE_EXTENSIONS = new Set(["avif", "gif", "jpeg", "jpg", "png", "webp"]);
const TEXT_EXTENSIONS = new Set(
  (
    "bash c cc cfg conf cpp cs css csv diff go h hpp ini java js json jsonc jsx log mjs " +
    "patch php properties py rb rs scss sh sql svelte text toml ts tsx txt vue xml yaml yml zsh"
  ).split(" "),
);
const TEXT_FILENAMES =
  /^(?:\.env(?:\.[\w-]+)?|\.gitignore|\.editorconfig|dockerfile|makefile|license|readme)$/i;
const URL_SCHEME = /^[a-zA-Z][a-zA-Z\d+.-]*:/;

export function artifactDescriptor(path: string): ArtifactDescriptor | null {
  const fileName = path.split("/").at(-1) || path;
  const extension = fileName.includes(".") ? fileName.split(".").at(-1)?.toLowerCase() : undefined;

  if (extension && IMAGE_EXTENSIONS.has(extension)) {
    return {
      fileName,
      format: extensionLabel(extension),
      kind: "image",
      maxBytes: IMAGE_PREVIEW_LIMIT,
      path,
    };
  }
  if (extension === "pdf") {
    return { fileName, format: "PDF", kind: "pdf", maxBytes: PDF_PREVIEW_LIMIT, path };
  }
  if (extension === "md" || extension === "markdown") {
    return { fileName, format: "Markdown", kind: "markdown", maxBytes: TEXT_PREVIEW_LIMIT, path };
  }
  if (extension === "html" || extension === "htm") {
    return { fileName, format: "HTML", kind: "html", maxBytes: TEXT_PREVIEW_LIMIT, path };
  }
  if (TEXT_FILENAMES.test(fileName) || (extension && TEXT_EXTENSIONS.has(extension))) {
    return {
      fileName,
      format: extension ? extension.toUpperCase() : "TXT",
      kind: "text",
      maxBytes: TEXT_PREVIEW_LIMIT,
      path,
    };
  }
  return null;
}

export function fileArtifact(path: string, lines?: FileLines): ArtifactDescriptor {
  const preview = artifactDescriptor(path);
  if (preview) {
    return lines && (preview.kind === "text" || preview.kind === "markdown")
      ? { ...preview, kind: "text", lines }
      : preview;
  }
  const fileName = path.split("/").at(-1) || path;
  return { fileName, format: downloadFormat(fileName), kind: "unsupported", maxBytes: 0, path };
}

/** Resolve Markdown file destinations before requesting a session-scoped download ticket. */
export function localFileReference(
  value: string | undefined,
  cwd: string,
  { inlineCode = false, allowGeminiBrain = false } = {},
): FileReference | null {
  const root = cwd.replace(/\/+$/, "") || "/";
  if (!cwd.startsWith("/") || !value || value !== value.trim() || value.startsWith("//"))
    return null;

  const [destination, fragment] = value.split("#", 2);
  if (!destination || destination.includes("?")) return null;
  const rawPath = destination.replace(/^file:\/\/(?=\/)/i, "");
  const suffix = rawPath.match(/:(\d+)(?:-(\d+)|:\d+)?$/u);
  const path = suffix ? rawPath.slice(0, suffix.index) : rawPath;
  if (!path || URL_SCHEME.test(path) || path.startsWith("//")) return null;
  const anchor = fragment?.match(/^L(\d+)(?:-L?(\d+))?$/iu);

  // Code spans contain literal file names. Markdown destinations may be URL-encoded.
  const segments = path
    .replace(/^(?:\.\/)+/u, "")
    .replace(/^\//u, "")
    .split("/");
  try {
    if (!inlineCode) {
      for (const [index, segment] of segments.entries())
        segments[index] = decodeURIComponent(segment);
    }
  } catch {
    return null;
  }
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        /[/\\]/u.test(segment) ||
        [...segment].some((char) => char.charCodeAt(0) < 32),
    )
  )
    return null;

  const fileName = segments.at(-1)!;
  const hasFileName = TEXT_FILENAMES.test(fileName) || /\.[a-z\d][a-z\d_-]*$/iu.test(fileName);
  const absolute = path.startsWith("/");
  const explicit = absolute || path.startsWith("./");
  if (inlineCode) {
    const knownName =
      TEXT_FILENAMES.test(fileName) || /^(?:package|tsconfig)\.json$/u.test(fileName);
    const knownText =
      knownName ||
      (fileName.includes(".") && TEXT_EXTENSIONS.has(fileName.split(".").at(-1)!.toLowerCase()));
    if (
      !hasFileName ||
      (fragment !== undefined && !anchor) ||
      (!explicit &&
        (/\s/u.test(path) ||
          !knownText ||
          (segments.length < 2 && !knownName && !suffix && !anchor)))
    ) {
      return null;
    }
  } else if (!absolute && !hasFileName) return null;

  const prefix = absolute || root === "/" ? "" : root;
  const resolved = `${prefix}/${segments.join("/")}`;
  if (root !== "/" && !resolved.startsWith(`${root}/`)) {
    // Markdown can name a Gemini brain artifact. Only the server knows the native
    // root and native session ID and authorizes that exact path when clicked.
    const brain =
      allowGeminiBrain && !inlineCode && absolute
        ? resolved.match(/\/gemininest\/brain\/[a-zA-Z\d._-]+\/(.+)$/u)
        : null;
    if (
      !brain ||
      brain[1]!.startsWith("scratch/") ||
      brain[1] === "scratch" ||
      brain[1]!.split("/").some((segment) => segment.startsWith(".")) ||
      fileName.endsWith(".metadata.json")
    )
      return null;
  }
  if (
    root === "/" &&
    /^\/(?:api|downloads|threads|workers|settings|projects|kanban)(?:\/|$)/u.test(resolved)
  ) {
    return null;
  }
  const start = Number(anchor?.[1] ?? suffix?.[1]);
  const end = Number(anchor?.[2] ?? suffix?.[2] ?? start);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start
    ? { path: resolved, lines: { start, end } }
    : { path: resolved };
}

export function markdownFileUrl({ path, lines }: FileReference): string {
  const anchor = lines ? `#L${lines.start}-L${lines.end}` : "";
  return path.split("/").map(encodeURIComponent).join("/") + anchor;
}

export function localDownloadPath(href: string | undefined, cwd: string): string | null {
  if (!href?.startsWith("/")) return null;
  let path: string;
  try {
    path = decodeURI(href);
  } catch {
    return null;
  }
  if (path.split("/").some((segment) => segment === "." || segment === "..")) return null;
  const root = cwd.replace(/\/+$/, "") || "/";
  if (root === "/" || path === root || path.startsWith(`${root}/`)) return path;
  return null;
}

function externalImagePath(src: string): string | null {
  if (src !== src.trim() || src.startsWith("//")) return null;
  const rawPath = src.replace(/^file:\/\/(?=\/)/i, "");
  if (!rawPath.startsWith("/") || rawPath.startsWith("//")) return null;
  const segments = rawPath.slice(1).split("/");
  try {
    for (const [index, segment] of segments.entries()) {
      segments[index] = decodeURIComponent(segment);
    }
  } catch {
    return null;
  }
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        /[/\\]/u.test(segment) ||
        [...segment].some((char) => char.charCodeAt(0) < 32),
    )
  ) {
    return null;
  }
  return `/${segments.join("/")}`;
}

export function localImagePath(
  src: string | undefined,
  cwd: string | undefined,
  options?: { allowExternal?: boolean },
): string | null {
  if (!src || !cwd?.startsWith("/") || /[?#]/u.test(src)) return null;
  const confined = localFileReference(src, cwd);
  if (confined?.lines) return null;
  const external = !confined && options?.allowExternal ? externalImagePath(src) : null;
  const path = confined?.path ?? external;
  return path && artifactDescriptor(path)?.kind === "image" ? path : null;
}

export function sessionArtifacts(response: ThreadArtifactsResponse | null): SessionArtifact[] {
  return (response?.artifacts ?? []).map((artifact) => {
    const preview = fileArtifact(artifact.path);
    return {
      ...artifact,
      format: preview.format,
      preview,
    };
  });
}

function downloadFormat(fileName: string): string {
  const extensionAt = fileName.lastIndexOf(".");
  return extensionAt >= 0 && extensionAt < fileName.length - 1
    ? fileName.slice(extensionAt + 1).toUpperCase()
    : "FILE";
}

function extensionLabel(extension: string): string {
  if (extension === "jpg" || extension === "jpeg") return "JPEG";
  return extension.toUpperCase();
}

export function formatArtifactSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function safeArtifactHtml(source: string): string {
  const document = new DOMParser().parseFromString(source, "text/html");
  document
    .querySelectorAll("script, iframe, frame, object, embed, form, base, meta[http-equiv]")
    .forEach((element) => element.remove());

  for (const element of document.querySelectorAll("*")) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim();
      if (name.startsWith("on")) {
        element.removeAttribute(attribute.name);
        continue;
      }
      if (
        ["action", "formaction", "href", "poster", "src", "srcset", "xlink:href"].includes(name) &&
        !safeEmbeddedUrl(value)
      ) {
        element.removeAttribute(attribute.name);
      }
    }
    if (element instanceof HTMLAnchorElement) {
      const fragment = element.getAttribute("href")?.trim();
      if (fragment?.startsWith("#")) {
        // A bare fragment in srcdoc would resolve against the embedding page.
        element.setAttribute("href", `about:srcdoc${fragment}`);
        element.target = "_self";
      } else {
        element.target = "_blank";
      }
      element.rel = "noopener noreferrer";
    }
  }

  const policy = document.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content =
    "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:; media-src data: blob:; frame-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'";
  document.head.prepend(policy);
  return `<!doctype html>\n${document.documentElement.outerHTML}`;
}

function safeEmbeddedUrl(value: string): boolean {
  if (!value || value.startsWith("#")) return true;
  return /^(?:data|blob):/i.test(value);
}
