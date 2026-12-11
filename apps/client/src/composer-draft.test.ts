import { describe, expect, it } from "vitest";

import type { UpdateThreadDraftRequest } from "@codexnest/protocol";

import { subtractSubmittedDraft, subtractSubmittedText } from "./composer-draft";

function draft(overrides: Partial<UpdateThreadDraftRequest> = {}): UpdateThreadDraftRequest {
  return {
    input: "",
    images: [],
    goalMode: false,
    annotations: [],
    ...overrides,
  };
}

describe("subtractSubmittedDraft", () => {
  it("strips the submitted prefix and keeps a trailing character typed during submit", () => {
    const submitted = draft({ input: "Я вообще не знаю, помоги пожалуйста" });
    const current = draft({ input: "Я вообще не знаю, помоги пожалуйстав" });

    expect(subtractSubmittedDraft(current, submitted)).toEqual(draft({ input: "в" }));
  });

  it("strips submitted text when characters are prepended or inserted in the middle", () => {
    const submitted = draft({ input: "помоги пожалуйста" });

    expect(subtractSubmittedDraft(draft({ input: "апомоги пожалуйста" }), submitted).input).toBe(
      "а",
    );
    expect(subtractSubmittedDraft(draft({ input: "помогив пожалуйста" }), submitted).input).toBe(
      "в",
    );
  });

  it("does not split UTF-16 surrogate pairs when stripping emoji text", () => {
    expect(subtractSubmittedText({ input: "🙂😀" }, { input: "😀" })).toEqual({ input: "🙂" });
    expect(subtractSubmittedText({ input: "hello 🙂😀" }, { input: "hello 🙂" })).toEqual({
      input: "😀",
    });
  });

  it("clears the draft when the user only deleted characters from the submitted text", () => {
    const submitted = draft({ input: "помоги пожалуйста" });
    const current = draft({ input: "помоги пожалуйст" });

    expect(subtractSubmittedDraft(current, submitted)).toEqual(draft());
  });

  it("keeps completely replaced text when it no longer contains the submitted draft", () => {
    const submitted = draft({ input: "старый текст" });
    const current = draft({ input: "совершенно новый вопрос" });

    expect(subtractSubmittedDraft(current, submitted)).toEqual(
      draft({ input: "совершенно новый вопрос" }),
    );
  });

  it("keeps newly typed text when the submitted message had no text input", () => {
    const submitted = draft({
      images: [{ id: "img-1", name: "a.png", url: "data:image/png;base64,a" }],
    });
    const current = draft({
      input: "следующее",
      images: [{ id: "img-1", name: "a.png", url: "data:image/png;base64,a" }],
    });

    expect(subtractSubmittedDraft(current, submitted)).toEqual(draft({ input: "следующее" }));
  });

  it("rebases inline pastes and drops submitted paste blocks, attachments, annotations and goalMode", () => {
    const img1 = { id: "img-1", name: "one.png", url: "data:image/png;base64,1" };
    const img2 = { id: "img-2", name: "two.png", url: "data:image/png;base64,2" };
    const file1 = {
      id: "file-1",
      name: "one.txt",
      path: "/work/one.txt",
      size: 10,
      mediaType: "text/plain",
    };
    const file2 = {
      id: "file-2",
      name: "two.txt",
      path: "/work/two.txt",
      size: 20,
      mediaType: "text/plain",
    };
    const ann1 = {
      id: "ann-1",
      messageId: "agent-1",
      source: "agentMessage" as const,
      quote: "quote",
      comment: "comment",
      startOffset: 0,
      endOffset: 5,
      createdAt: 1,
    };
    const ann2 = { ...ann1, id: "ann-2", comment: "new comment" };

    const submitted = draft({
      input: "hello world",
      inlinePastes: [{ id: "p-old", start: 0, end: 5 }],
      pasteBlocks: [{ id: "b-old", text: "old block" }],
      images: [img1],
      files: [file1],
      goalMode: true,
      annotations: [ann1],
    });
    const current = draft({
      input: "hello worldnext",
      inlinePastes: [
        { id: "p-old", start: 0, end: 5 },
        { id: "p-new", start: 11, end: 15 },
      ],
      pasteBlocks: [
        { id: "b-old", text: "old block" },
        { id: "b-new", text: "new block" },
      ],
      images: [img1, img2],
      files: [file1, file2],
      goalMode: true,
      annotations: [ann1, ann2],
    });

    expect(subtractSubmittedDraft(current, submitted)).toEqual({
      input: "next",
      inlinePastes: [{ id: "p-new", start: 0, end: 4 }],
      pasteBlocks: [{ id: "b-new", text: "new block" }],
      images: [img2],
      files: [file2],
      goalMode: false,
      annotations: [ann2],
    });
  });

  it("preserves newly enabled goalMode and removes attachments merged into extraSubmitted", () => {
    const uploadedFile = {
      id: "uploaded-1",
      name: "doc.txt",
      path: "/work/doc.txt",
      size: 12,
      mediaType: "text/plain",
    };
    const original = draft({
      input: "первое",
      files: [{ ...uploadedFile, id: "local-1", path: "" }],
      goalMode: false,
    });
    const completed = draft({
      input: "remote merged\n\nпервое",
      files: [uploadedFile],
      goalMode: false,
    });
    const current = draft({
      input: "первое!",
      files: [uploadedFile],
      goalMode: true,
    });

    expect(subtractSubmittedDraft(current, original, completed)).toEqual({
      input: "!",
      images: [],
      goalMode: true,
      annotations: [],
    });
  });
});
