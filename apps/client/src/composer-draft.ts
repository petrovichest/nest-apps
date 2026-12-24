import {
  pastedText,
  replacePasteRanges,
  samePastedText,
  type MessagePresentation,
  type UpdateThreadDraftRequest,
} from "@codexnest/protocol";

export function draftHasContent(draft: UpdateThreadDraftRequest | null | undefined): boolean {
  if (!draft) return false;
  return Boolean(
    draft.input ||
    draft.pasteBlocks?.length ||
    draft.images.length ||
    draft.files?.length ||
    draft.goalMode ||
    draft.annotations.length,
  );
}

export function sameDraftContent(
  left: UpdateThreadDraftRequest | null | undefined,
  right: UpdateThreadDraftRequest | null | undefined,
): boolean {
  const leftHasContent = draftHasContent(left);
  const rightHasContent = draftHasContent(right);
  if (!leftHasContent && !rightHasContent) return true;
  if (!left || !right || leftHasContent !== rightHasContent) return false;
  if (left.input !== right.input || left.goalMode !== right.goalMode) return false;
  if (!samePastedText(left, right)) return false;

  if (
    left.images.length !== right.images.length ||
    !left.images.every((image, index) => {
      const other = right.images[index]!;
      return image.id === other.id && image.name === other.name && image.url === other.url;
    })
  ) {
    return false;
  }

  const leftFiles = left.files ?? [];
  const rightFiles = right.files ?? [];
  if (
    leftFiles.length !== rightFiles.length ||
    !leftFiles.every((file, index) => {
      const other = rightFiles[index]!;
      return (
        file.id === other.id &&
        file.name === other.name &&
        file.path === other.path &&
        file.size === other.size &&
        file.mediaType === other.mediaType
      );
    })
  ) {
    return false;
  }

  if (
    left.annotations.length !== right.annotations.length ||
    !left.annotations.every((item, index) => {
      const other = right.annotations[index]!;
      return (
        item.id === other.id &&
        item.messageId === other.messageId &&
        item.source === other.source &&
        item.quote === other.quote &&
        item.startOffset === other.startOffset &&
        item.endOffset === other.endOffset &&
        item.comment === other.comment &&
        item.createdAt === other.createdAt
      );
    })
  ) {
    return false;
  }

  return true;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Strip the already-submitted text and paste metadata from the live composer draft when edits
 * arrived during the async window before durable submission ownership.
 */
export function subtractSubmittedText(
  current: MessagePresentation,
  submitted: MessagePresentation,
  extraSubmittedBlockIds?: ReadonlySet<string>,
): MessagePresentation {
  const submittedBlockIds = new Set([
    ...(submitted.pasteBlocks ?? []).map((block) => block.id),
    ...(extraSubmittedBlockIds ?? []),
  ]);
  const pasteBlocks = (current.pasteBlocks ?? []).filter(
    (block) => !submittedBlockIds.has(block.id),
  );
  const cur = current.input;
  const sub = submitted.input;
  if (cur === sub) {
    return { input: "", ...pastedText({ pasteBlocks }) };
  }
  if (!sub.length) {
    return { input: cur, ...pastedText({ inlinePastes: current.inlinePastes, pasteBlocks }) };
  }
  const maxCommon = Math.min(sub.length, cur.length);
  let prefixLen = 0;
  while (prefixLen < maxCommon && sub[prefixLen] === cur[prefixLen]) prefixLen += 1;
  if (
    prefixLen > 0 &&
    isHighSurrogate(sub.charCodeAt(prefixLen - 1)) &&
    ((prefixLen < sub.length && isLowSurrogate(sub.charCodeAt(prefixLen))) ||
      (prefixLen < cur.length && isLowSurrogate(cur.charCodeAt(prefixLen))))
  ) {
    prefixLen -= 1;
  }
  let suffixLen = 0;
  while (
    suffixLen < maxCommon - prefixLen &&
    sub[sub.length - 1 - suffixLen] === cur[cur.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }
  if (
    suffixLen > 0 &&
    isLowSurrogate(sub.charCodeAt(sub.length - suffixLen)) &&
    ((suffixLen < sub.length && isHighSurrogate(sub.charCodeAt(sub.length - suffixLen - 1))) ||
      (suffixLen < cur.length && isHighSurrogate(cur.charCodeAt(cur.length - suffixLen - 1))))
  ) {
    suffixLen -= 1;
  }
  if (prefixLen + suffixLen === sub.length) {
    const remainingInput = cur.slice(prefixLen, cur.length - suffixLen);
    const afterSuffix =
      suffixLen > 0
        ? replacePasteRanges(current.inlinePastes, cur.length - suffixLen, cur.length, 0)
        : current.inlinePastes;
    const inlinePastes =
      prefixLen > 0 ? replacePasteRanges(afterSuffix, 0, prefixLen, 0) : afterSuffix;
    return { input: remainingInput, ...pastedText({ inlinePastes, pasteBlocks }) };
  }
  if (prefixLen + suffixLen === cur.length) {
    return { input: "", ...pastedText({ pasteBlocks }) };
  }
  return { input: cur, ...pastedText({ inlinePastes: current.inlinePastes, pasteBlocks }) };
}

/**
 * Remove submitted text, paste metadata, attachments, annotations and goal mode from the current
 * composer draft while preserving anything the user added after initiating submit.
 */
export function subtractSubmittedDraft(
  current: UpdateThreadDraftRequest,
  submitted: UpdateThreadDraftRequest,
  extraSubmitted?: UpdateThreadDraftRequest,
): UpdateThreadDraftRequest {
  const extraBlockIds = extraSubmitted?.pasteBlocks?.length
    ? new Set(extraSubmitted.pasteBlocks.map((block) => block.id))
    : undefined;
  const submittedImageKeys = new Set([
    ...submitted.images.map((image) => image.id || image.url),
    ...(extraSubmitted?.images ?? []).map((image) => image.id || image.url),
  ]);
  const submittedFileIds = new Set([
    ...(submitted.files ?? []).map((file) => file.id),
    ...(extraSubmitted?.files ?? []).map((file) => file.id),
  ]);
  const submittedAnnotationIds = new Set([
    ...submitted.annotations.map((annotation) => annotation.id),
    ...(extraSubmitted?.annotations ?? []).map((annotation) => annotation.id),
  ]);
  const text = subtractSubmittedText(current, submitted, extraBlockIds);
  const files = (current.files ?? []).filter((file) => !submittedFileIds.has(file.id));
  const submittedGoalMode = submitted.goalMode || Boolean(extraSubmitted?.goalMode);
  return {
    input: text.input,
    ...pastedText(text),
    images: current.images.filter((image) => !submittedImageKeys.has(image.id || image.url)),
    ...(files.length ? { files } : {}),
    goalMode: submittedGoalMode ? false : current.goalMode,
    annotations: current.annotations.filter(
      (annotation) => !submittedAnnotationIds.has(annotation.id),
    ),
  };
}
