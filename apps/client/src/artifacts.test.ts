import { describe, expect, it } from "vitest";

import {
  artifactDescriptor,
  fileArtifact,
  formatArtifactSize,
  localDownloadPath,
  localFileReference,
  localImagePath,
  safeArtifactHtml,
  sessionArtifacts,
} from "./artifacts";

describe("artifactDescriptor", () => {
  it("classifies supported artifact files without treating Office files as previewable", () => {
    expect(artifactDescriptor("/work/report.PDF")).toMatchObject({ kind: "pdf", format: "PDF" });
    expect(artifactDescriptor("/work/notes.md")).toMatchObject({
      kind: "markdown",
      format: "Markdown",
    });
    expect(artifactDescriptor("/work/dashboard.html")).toMatchObject({
      kind: "html",
      format: "HTML",
    });
    expect(artifactDescriptor("/work/image.webp")).toMatchObject({
      kind: "image",
      format: "WEBP",
    });
    expect(artifactDescriptor("/work/deck.pptx")).toBeNull();
  });

  it("formats compact file sizes", () => {
    expect(formatArtifactSize(12)).toBe("12 B");
    expect(formatArtifactSize(1_025)).toBe("2 KB");
    expect(formatArtifactSize(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  it("uses source view for Markdown with an explicit line range", () => {
    for (const extension of ["md", "markdown"]) {
      const path = `/work/review.${extension}`;
      const lines = { start: 119, end: 120 };
      expect(fileArtifact(path)).toMatchObject({ kind: "markdown" });
      expect(fileArtifact(path, lines)).toMatchObject({ kind: "text", format: "Markdown", lines });
    }
  });
});

describe("safeArtifactHtml", () => {
  it("keeps document styling while removing active and remote content", () => {
    const html = safeArtifactHtml(`
      <html><head><style>h1 { color: red }</style></head><body>
        <h1 onclick="alert(1)">Report</h1>
        <script>alert(1)</script>
        <img src="https://tracker.example/pixel.png">
        <img src="data:image/png;base64,AA==">
        <a href="https://tracker.example/report">Open</a>
        <form action="https://example.com"><input></form>
      </body></html>
    `);

    expect(html).toContain("h1 { color: red }");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("tracker.example");
    expect(html).toContain("data:image/png;base64,AA==");
    expect(html).not.toContain("<form");
    expect(html).toContain("Content-Security-Policy");
  });

  it("keeps fragment links in srcdoc without accepting other URLs", () => {
    const doc = new DOMParser().parseFromString(
      safeArtifactHtml(`
        <a id="local" href=" #results " target="_blank">Results</a>
        <a id="external" href="https://example.com/#results" target="_self">External</a>
        <a id="other" href="about:srcdoc#results">Other</a>
      `),
      "text/html",
    );

    expect(doc.getElementById("local")?.getAttribute("href")).toBe("about:srcdoc#results");
    expect(doc.getElementById("local")?.getAttribute("target")).toBe("_self");
    expect(doc.getElementById("external")?.getAttribute("href")).toBeNull();
    expect(doc.getElementById("other")?.getAttribute("href")).toBeNull();
  });
});

describe("localDownloadPath", () => {
  it("decodes confined absolute paths and rejects other hrefs", () => {
    expect(localDownloadPath("/work/report%20final.pdf", "/work/")).toBe("/work/report final.pdf");
    expect(localDownloadPath("/work", "/work/")).toBe("/work");
    expect(localDownloadPath("report.pdf", "/work")).toBeNull();
    expect(localDownloadPath("/workspace/report.pdf", "/work")).toBeNull();
    expect(localDownloadPath("/work/../outside/report.pdf", "/work")).toBeNull();
    expect(localDownloadPath("/work/%2E%2E/outside/report.pdf", "/work")).toBeNull();
    expect(localDownloadPath("/work/%E0%A4%A", "/work")).toBeNull();
  });
});

describe("localFileReference", () => {
  it("keeps source positions separate from the decoded path", () => {
    expect(localFileReference("src/check%20report.ts:12:4", "/work")).toEqual({
      path: "/work/src/check report.ts",
      lines: { start: 12, end: 12 },
    });
    expect(localFileReference("/work/src/check.ts#L12-L14", "/work")).toEqual({
      path: "/work/src/check.ts",
      lines: { start: 12, end: 14 },
    });
    expect(localFileReference("file:///work/.env", "/work")).toEqual({ path: "/work/.env" });
  });

  it("recognizes explicit inline paths and leaves ordinary code alone", () => {
    expect(localFileReference("src/check.ts#L12", "/work", { inlineCode: true })?.path).toBe(
      "/work/src/check.ts",
    );
    expect(localFileReference("./.env", "/work", { inlineCode: true })?.path).toBe("/work/.env");
    expect(localFileReference("package.json", "/work", { inlineCode: true })?.path).toBe(
      "/work/package.json",
    );
    for (const code of [
      "user.name",
      "console.log",
      "example.com",
      "run --help",
      "check.ts",
      "cat src/check.ts",
      "src/check.ts#todo",
    ]) {
      expect(localFileReference(code, "/work", { inlineCode: true })).toBeNull();
    }
  });

  it("rejects paths outside the session and keeps web references out of the loader", () => {
    for (const href of [
      "../secret.txt",
      "src/%2e%2e/check.txt",
      "src%2fcheck.txt",
      "x%00.txt",
      "/workspace/report.txt",
      "file:///tmp/artifact.zip",
      "//example.com/report.md",
      "https://example.com/report.md",
      "#L20",
      "/workers?proposal=1",
      "/work/",
    ]) {
      expect(localFileReference(href, "/work")).toBeNull();
    }
  });

  it("recognizes only explicit Gemini brain paths outside cwd", () => {
    const url = "file:///native/gemininest/brain/session.1/implementation_plan.md";
    const options = { allowGeminiBrain: true };
    expect(localFileReference(url, "/work", options)?.path).toBe(url.slice("file://".length));
    expect(localFileReference(url, "/work")).toBeNull();
    expect(localFileReference(url, "/work", { ...options, inlineCode: true })).toBeNull();
    for (const path of [
      "/native/private.md",
      "/native/gemininest/brain/session.1/scratch/private.md",
      "/native/gemininest/brain/session.1/.system_generated/logs/output.json",
      "/native/gemininest/brain/session.1/implementation_plan.md.metadata.json",
      "/native/gemininest/brain/session.1/%2e%2e/other/implementation_plan.md",
    ]) {
      expect(localFileReference(path, "/work", options)).toBeNull();
    }
  });
});

describe("localImagePath", () => {
  it("resolves confined relative and absolute image paths while rejecting unsafe or non-image paths", () => {
    expect(localImagePath("apps/client/a.png", "/work")).toBe("/work/apps/client/a.png");
    expect(localImagePath("./apps/client/a.png", "/work/")).toBe("/work/apps/client/a.png");
    expect(localImagePath("././docs/my%20shot.webp", "/work")).toBe("/work/docs/my shot.webp");
    expect(localImagePath("a.png", "/")).toBe("/a.png");
    expect(localImagePath("/work/apps/client/a.png", "/work")).toBe("/work/apps/client/a.png");
    expect(localImagePath("/tmp/shot.png", "/work")).toBeNull();
    expect(localImagePath("/tmp/shot.png", "/work", { allowExternal: true })).toBe("/tmp/shot.png");
    expect(localImagePath("file:///tmp/shot.png", "/work")).toBeNull();
    expect(localImagePath("file:///tmp/shot.png", "/work", { allowExternal: true })).toBe(
      "/tmp/shot.png",
    );
    expect(
      localImagePath("FILE:///tmp/shot%20%281%29%5B2%5D.png", "/work", { allowExternal: true }),
    ).toBe("/tmp/shot (1)[2].png");
    expect(localImagePath("/tmp/shot%20%281%29%5B2%5D.png", "/work", { allowExternal: true })).toBe(
      "/tmp/shot (1)[2].png",
    );
    expect(
      localImagePath(
        "file:///var/lib/gemininest-root/native/gemininest/brain/session-1/img.jpg",
        "/work",
        { allowExternal: true },
      ),
    ).toBe("/var/lib/gemininest-root/native/gemininest/brain/session-1/img.jpg");
    expect(
      localImagePath(
        "file:///home/hon/.local/state/gemininest/native/gemininest/brain/session-1/img%20%282%29.jpg",
        "/work",
        { allowExternal: true },
      ),
    ).toBe("/home/hon/.local/state/gemininest/native/gemininest/brain/session-1/img (2).jpg");

    for (const invalid of [
      "",
      "./",
      ".",
      "..",
      "../secret.png",
      "a/../b.png",
      "a/./b.png",
      "a/%2e%2e/b.png",
      "a//b.png",
      "a\\b.png",
      "a%5cb.png",
      "a.png?v=1",
      "a.png#top",
      "report.pdf",
      "/work/report.pdf",
      "javascript:alert(1)",
      "https://example.test/a.png",
      "//host/a.png",
      "apps/%E0%A4%A.png",
      "file://host/tmp/shot.png",
      "file:////host/tmp/shot.png",
      "file:///tmp/%2e%2e/secret.png",
      "file:///tmp/a%2fb.png",
      "file:///tmp/a%5cb.png",
      "file:///tmp/a%00.png",
      "file:///tmp/%E0%A4%A.png",
      "file:///tmp/doc.pdf",
      "file:///tmp/shot.png?v=1",
      "file:///tmp/shot.png#top",
      "/tmp/a//b.png",
      "/tmp/a/./b.png",
      " /tmp/shot.png",
    ]) {
      expect(localImagePath(invalid, "/work", { allowExternal: true }), invalid).toBeNull();
    }
    expect(localImagePath("apps/client/a.png", undefined)).toBeNull();
  });
});

describe("sessionArtifacts", () => {
  it("enriches only the explicit artifacts returned by the server", () => {
    expect(
      sessionArtifacts({
        capability: "explicit",
        artifacts: [
          {
            id: "artifact-1",
            label: "Итоговый отчёт",
            path: "/work/reports/report.md",
            relativePath: "reports/report.md",
            fileName: "report.md",
            turnId: "turn-1",
            createdAt: 1,
          },
          {
            id: "artifact-2",
            label: "Презентация",
            path: "/work/deck.pptx",
            relativePath: "deck.pptx",
            fileName: "deck.pptx",
            turnId: "turn-1",
            createdAt: 2,
          },
        ],
      }),
    ).toEqual([
      expect.objectContaining({
        id: "artifact-1",
        label: "Итоговый отчёт",
        format: "Markdown",
        preview: expect.objectContaining({ kind: "markdown" }),
      }),
      expect.objectContaining({
        id: "artifact-2",
        format: "PPTX",
        preview: expect.objectContaining({ kind: "unsupported" }),
      }),
    ]);
  });
});
