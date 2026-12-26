export const TELEGRAM_DEFAULT_MARKDOWN_CHUNK_CHARS = 3500;
const TELEGRAM_MAX_HTML_LENGTH = 4000;

type OpenFence = {
  markerChar: "`" | "~";
  marker: string;
  info: string;
  lang: string;
};

const VALID_LANG_RE = /^[A-Za-z0-9_+#.-]+$/;
const FILE_LABEL_RE = /(?:^|\/)[^\s/]+\.[A-Za-z0-9]{1,10}(?:#L\d+(?:-L?\d+)?)?$|^\/[^\s]+$/;

export function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeTelegramAttr(value: string): string {
  return escapeTelegramHtml(value).replace(/"/g, "&quot;");
}

function matchOpeningFence(line: string): OpenFence | null {
  const match = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  const info = match[2] ?? "";
  const markerChar = marker[0] as "`" | "~";
  // Per CommonMark, backtick fence info strings cannot contain backticks
  // (so single-line ```inline``` is not treated as an opening fence).
  if (markerChar === "`" && info.includes("`")) return null;
  const langCandidate = info.trim().split(/\s+/, 1)[0] ?? "";
  const lang = VALID_LANG_RE.test(langCandidate) ? langCandidate : "";
  return { markerChar, marker, info, lang };
}

function isClosingFence(line: string, fence: OpenFence): boolean {
  const trimmed = line.replace(/^[ \t]{0,3}/, "").trimEnd();
  if (trimmed.length < fence.marker.length) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fence.markerChar) return false;
  }
  return true;
}

function createSentinel(text: string): string {
  let token = "\uE000";
  while (text.includes(token)) {
    token += "\uE000";
  }
  return token;
}

function looksLikeFileLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  return FILE_LABEL_RE.test(trimmed);
}

function normalizeLinkUrl(raw: string): string {
  let url = raw.trim();
  if (url.startsWith("<") && url.endsWith(">") && url.length >= 2) {
    url = url.slice(1, -1).trim();
  }
  // Strip optional Markdown link title after whitespace: url "title" or url 'title'
  const titleMatch = /^(\S+)\s+(?:"[^"]*"|'[^']*'|\([^)]*\))$/.exec(url);
  if (titleMatch) {
    url = titleMatch[1]!;
  }
  return url;
}

function applyInlineFormatting(raw: string): string {
  let text = escapeTelegramHtml(raw);
  // Bold + italic: ***text***
  text = text.replace(
    /(?<!\*)\*\*\*([^\s*<>](?:[^\n<>]*?[^\s*<>])?)\*\*\*(?!\*)/g,
    "<b><i>$1</i></b>",
  );
  // Bold: **text**
  text = text.replace(/\*\*([^\s*<>](?:[^\n<>]*?[^\s*<>])?)\*\*/g, "<b>$1</b>");
  // Bold: __text__ (word-bounded so identifiers with underscores stay intact)
  text = text.replace(
    /(?<![\p{L}\p{N}_])__([^\s_<>](?:[^\n<>]*?[^\s_<>])?)__(?![\p{L}\p{N}_])/gu,
    "<b>$1</b>",
  );
  // Strikethrough: ~~text~~
  text = text.replace(/~~([^\s~<>](?:[^\n<>]*?[^\s~<>])?)~~/g, "<s>$1</s>");
  // Italic: *text* (never crossing existing HTML tags or whitespace-padded operators)
  text = text.replace(/(?<!\*)\*([^\s*<>](?:[^\n*<>]*?[^\s*<>])?)\*(?!\*)/g, "<i>$1</i>");
  // Italic: _text_ (word-bounded so foo_bar_baz stays intact)
  text = text.replace(
    /(?<![\p{L}\p{N}_])_([^\s_<>](?:[^\n_<>]*?[^\s_<>])?)_(?![\p{L}\p{N}_])/gu,
    "<i>$1</i>",
  );
  return text;
}

function replaceInlineCodeSpans(text: string, stash: (html: string) => string): string {
  let out = "";
  let i = 0;
  const len = text.length;

  while (i < len) {
    if (text[i] !== "`") {
      out += text[i];
      i += 1;
      continue;
    }

    let ticks = 1;
    while (i + ticks < len && text[i + ticks] === "`") {
      ticks += 1;
    }

    // Find a matching closing run of exact length `ticks` before a blank line.
    let search = i + ticks;
    let found = -1;
    while (search < len) {
      if (text[search] === "\n" && text[search + 1] === "\n") {
        break;
      }
      if (text[search] === "`") {
        let closeTicks = 1;
        while (search + closeTicks < len && text[search + closeTicks] === "`") {
          closeTicks += 1;
        }
        if (closeTicks === ticks) {
          found = search;
          break;
        }
        search += closeTicks;
        continue;
      }
      search += 1;
    }

    if (found === -1) {
      out += text.slice(i, i + ticks);
      i += ticks;
      continue;
    }

    let inner = text.slice(i + ticks, found);
    if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && /[^ ]/.test(inner)) {
      inner = inner.slice(1, -1);
    }
    out += stash(`<code>${escapeTelegramHtml(inner)}</code>`);
    i = found + ticks;
  }

  return out;
}

function replaceMarkdownLinks(
  text: string,
  sentinel: string,
  stash: (html: string) => string,
): string {
  let out = "";
  let i = 0;
  const len = text.length;

  while (i < len) {
    if (text[i] !== "[") {
      out += text[i];
      i += 1;
      continue;
    }

    // Find closing ] on the same line, allowing balanced brackets inside label.
    let bracketDepth = 1;
    let j = i + 1;
    while (j < len && text[j] !== "\n" && bracketDepth > 0) {
      if (text[j] === "\\") {
        j += 2;
        continue;
      }
      if (text[j] === "[") bracketDepth += 1;
      else if (text[j] === "]") bracketDepth -= 1;
      j += 1;
    }
    if (bracketDepth !== 0 || j >= len || text[j] !== "(") {
      out += text[i];
      i += 1;
      continue;
    }

    const label = text.slice(i + 1, j - 1);
    // Find closing ) on the same line, allowing balanced parentheses in URLs.
    let parenDepth = 1;
    let k = j + 1;
    while (k < len && text[k] !== "\n" && parenDepth > 0) {
      if (text[k] === "\\") {
        k += 2;
        continue;
      }
      if (text[k] === "(") parenDepth += 1;
      else if (text[k] === ")") parenDepth -= 1;
      k += 1;
    }
    if (parenDepth !== 0) {
      out += text[i];
      i += 1;
      continue;
    }

    const rawUrl = text.slice(j + 1, k - 1);
    const url = normalizeLinkUrl(rawUrl);
    if (!url) {
      out += text.slice(i, k);
      i = k;
      continue;
    }

    if (/^https?:\/\/\S+$/i.test(url)) {
      const formattedLabel = applyInlineFormatting(label || url);
      out += stash(`<a href="${escapeTelegramAttr(url)}">${formattedLabel}</a>`);
      i = k;
      continue;
    }

    // Local file://, relative /..., or unsupported URI schemes cannot be placed in Telegram href.
    const cleanLabel = label.trim();
    if (!cleanLabel) {
      i = k;
      continue;
    }
    const alreadyFormatted = cleanLabel.includes(sentinel);
    if (!alreadyFormatted && looksLikeFileLabel(cleanLabel)) {
      out += stash(`<code>${escapeTelegramHtml(cleanLabel)}</code>`);
    } else {
      out += stash(applyInlineFormatting(cleanLabel));
    }
    i = k;
  }

  return out;
}

function formatBlockLine(line: string, isPlaceholderLine: (value: string) => boolean): string {
  if (isPlaceholderLine(line.trim())) {
    return line.trim();
  }

  // Headings: #{1,6} text -> <b>text</b>
  const headingMatch = /^[ \t]{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
  if (headingMatch) {
    const formatted = applyInlineFormatting(headingMatch[1]!).replace(/<\/?b>/g, "");
    return `<b>${formatted}</b>`;
  }

  // Bullet lists: - item / * item -> • item (preserving indentation)
  const listMatch = /^([ \t]*)[-*][ \t]+(.*)$/.exec(line);
  if (listMatch) {
    const indent = listMatch[1]!;
    const itemBody = applyInlineFormatting(listMatch[2]!);
    return `${indent}• ${itemBody}`;
  }

  return applyInlineFormatting(line);
}

/**
 * Converts common Markdown (fenced/inline code, headings, blockquotes, lists, links,
 * bold/italic/strikethrough) into Telegram Bot API `parse_mode: "HTML"`.
 */
export function markdownToTelegramHtml(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  if (!normalized) return "";

  const sentinel = createSentinel(normalized);
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `${sentinel}${idx}${sentinel}`;
  };
  const exactPlaceholderRe = new RegExp(`^${sentinel}(\\d+)${sentinel}$`);
  const anyPlaceholderRe = new RegExp(`${sentinel}(\\d+)${sentinel}`, "g");

  // 1. Extract fenced code blocks into placeholders before any other transformation.
  const inputLines = normalized.split("\n");
  const withoutFences: string[] = [];
  let activeFence: (OpenFence & { lines: string[] }) | null = null;

  const flushFence = (fence: OpenFence & { lines: string[] }) => {
    const escaped = escapeTelegramHtml(fence.lines.join("\n"));
    const html = fence.lang
      ? `<pre><code class="language-${escapeTelegramAttr(fence.lang)}">${escaped}</code></pre>`
      : `<pre>${escaped}</pre>`;
    withoutFences.push(stash(html));
  };

  for (const line of inputLines) {
    if (!activeFence) {
      const opened = matchOpeningFence(line);
      if (opened) {
        activeFence = { ...opened, lines: [] };
        continue;
      }
      withoutFences.push(line);
    } else if (isClosingFence(line, activeFence)) {
      flushFence(activeFence);
      activeFence = null;
    } else {
      activeFence.lines.push(line);
    }
  }
  if (activeFence) {
    flushFence(activeFence);
  }

  // 2. Extract inline code spans into placeholders.
  let working = replaceInlineCodeSpans(withoutFences.join("\n"), stash);

  // 3. Process Markdown links into placeholders so href attributes and local links are safe.
  working = replaceMarkdownLinks(working, sentinel, stash);

  // 4. Process block-level structures (blockquotes, headings, bullet lists) and inline formatting.
  const lines = working.split("\n");
  const renderedLines: string[] = [];
  const isPlaceholderLine = (value: string) => exactPlaceholderRe.test(value);

  for (let i = 0; i < lines.length;) {
    const quoteMatch = /^[ \t]{0,3}>(?: ?(.*))?$/.exec(lines[i]!);
    if (quoteMatch) {
      const quoteInner: string[] = [];
      while (i < lines.length) {
        const nextQuote = /^[ \t]{0,3}>(?: ?(.*))?$/.exec(lines[i]!);
        if (!nextQuote) break;
        // Strip nested `> ` markers since Telegram HTML does not allow nested blockquotes.
        const stripped = (nextQuote[1] ?? "").replace(/^(?:[ \t]*>[ \t]?)+/, "");
        quoteInner.push(formatBlockLine(stripped, isPlaceholderLine));
        i += 1;
      }
      renderedLines.push(`<blockquote>${quoteInner.join("\n")}</blockquote>`);
      continue;
    }

    renderedLines.push(formatBlockLine(lines[i]!, isPlaceholderLine));
    i += 1;
  }

  let html = renderedLines.join("\n");

  // 5. Restore stashed placeholders (multi-pass so inline code inside link labels is restored).
  for (let pass = 0; pass < 4 && html.includes(sentinel); pass++) {
    html = html.replace(anyPlaceholderRe, (_match, idxStr: string) => {
      const idx = Number.parseInt(idxStr, 10);
      return placeholders[idx] ?? "";
    });
  }

  return html;
}

function scanFenceState(text: string): {
  openFence: OpenFence | null;
  fenceOpenedAtOffset: number;
  fenceHasBody: boolean;
} {
  let openFence: OpenFence | null = null;
  let fenceOpenedAtOffset = -1;
  let fenceHasBody = false;
  let offset = 0;
  const lines = text.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!openFence) {
      const opened = matchOpeningFence(line);
      if (opened) {
        openFence = opened;
        fenceOpenedAtOffset = offset;
        fenceHasBody = false;
      }
    } else if (isClosingFence(line, openFence)) {
      openFence = null;
      fenceOpenedAtOffset = -1;
      fenceHasBody = false;
    } else if (line.length > 0 || i < lines.length - 1) {
      fenceHasBody = true;
    }
    offset += line.length + 1;
  }

  return { openFence, fenceOpenedAtOffset, fenceHasBody };
}

function adjustForSurrogatePair(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const prevCode = text.charCodeAt(index - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && index > 1) {
    return index - 1;
  }
  return index;
}

function findPreferredCut(text: string, maxCut: number): number {
  const limit = Math.min(text.length, Math.max(1, maxCut));
  const minSearch = Math.floor(limit * 0.4);

  const paragraphIdx = text.lastIndexOf("\n\n", limit);
  if (paragraphIdx >= minSearch) return paragraphIdx;

  const lineIdx = text.lastIndexOf("\n", limit);
  if (lineIdx >= minSearch) return lineIdx;

  const spaceIdx = text.lastIndexOf(" ", limit);
  if (spaceIdx >= minSearch) return spaceIdx;

  return adjustForSurrogatePair(text, limit);
}

/**
 * Splits long Markdown into chunks suitable for `markdownToTelegramHtml` + Telegram `sendMessage`.
 * If a split occurs inside a fenced code block, the fence is closed at the end of the chunk
 * and re-opened with the same language tag at the start of the next chunk, and every chunk's
 * rendered HTML is guaranteed to stay within Telegram's message length limit.
 */
export function splitMarkdownForTelegram(
  markdown: string,
  maxChunkChars = TELEGRAM_DEFAULT_MARKDOWN_CHUNK_CHARS,
  maxHtmlChars = TELEGRAM_MAX_HTML_LENGTH,
): string[] {
  const normalized = markdown.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];

  const htmlLimit = Math.max(256, Math.min(TELEGRAM_MAX_HTML_LENGTH, Math.floor(maxHtmlChars)));
  const charLimit = Math.max(64, Math.min(htmlLimit, Math.floor(maxChunkChars)));

  if (normalized.length <= charLimit && markdownToTelegramHtml(normalized).length <= htmlLimit) {
    return [normalized];
  }

  const chunks: string[] = [];
  let remaining = normalized;
  // Guard against degenerate inputs.
  const maxIterations = Math.max(64, Math.ceil(normalized.length / 8) + 16);

  for (let iter = 0; iter < maxIterations && remaining.length > 0; iter++) {
    if (remaining.length <= charLimit && markdownToTelegramHtml(remaining).length <= htmlLimit) {
      chunks.push(remaining);
      break;
    }

    let targetMax = Math.min(remaining.length, charLimit);
    let chosenCut = 0;
    let chosenChunk = "";
    let chosenFence: OpenFence | null = null;

    for (let attempt = 0; attempt < 16; attempt++) {
      // Leave room for a closing fence (`\n``` `) if we end up cutting inside a code block.
      let cut = findPreferredCut(remaining, targetMax);
      let prefix = remaining.slice(0, cut);
      let scan = scanFenceState(prefix);

      // Avoid emitting an empty fenced code block when the cut lands right on the fence opening line.
      if (scan.openFence && !scan.fenceHasBody) {
        if (scan.fenceOpenedAtOffset > 0) {
          cut = scan.fenceOpenedAtOffset;
        } else {
          cut = adjustForSurrogatePair(
            remaining,
            Math.min(remaining.length, Math.max(cut + 1, targetMax)),
          );
        }
        prefix = remaining.slice(0, cut);
        scan = scanFenceState(prefix);
      }

      if (scan.openFence) {
        const closingSuffix = `\n${scan.openFence.marker}`;
        if (
          prefix.length + closingSuffix.length > charLimit &&
          targetMax > closingSuffix.length + 1
        ) {
          cut = findPreferredCut(remaining, Math.max(1, targetMax - closingSuffix.length));
          prefix = remaining.slice(0, cut);
          scan = scanFenceState(prefix);
          if (scan.openFence && !scan.fenceHasBody && scan.fenceOpenedAtOffset > 0) {
            cut = scan.fenceOpenedAtOffset;
            prefix = remaining.slice(0, cut);
            scan = scanFenceState(prefix);
          }
        }
      }

      const candidate = scan.openFence
        ? `${prefix.replace(/\n$/, "")}\n${scan.openFence.marker}`
        : prefix.trimEnd();

      const htmlLength = markdownToTelegramHtml(candidate).length;
      if (htmlLength <= htmlLimit && candidate.length <= charLimit) {
        chosenCut = cut;
        chosenChunk = candidate;
        chosenFence = scan.openFence;
        break;
      }

      // Shrink targetMax proportionally when HTML escaping/tags expanded the chunk past limit.
      const overflowRatio = Math.max(htmlLength / htmlLimit, candidate.length / charLimit);
      const nextMax = Math.max(16, Math.floor(cut / overflowRatio) - 8);
      if (nextMax >= targetMax) {
        targetMax = Math.max(16, Math.floor(targetMax * 0.7));
      } else {
        targetMax = nextMax;
      }

      if (attempt === 15) {
        chosenCut = Math.max(1, cut);
        chosenChunk = candidate;
        chosenFence = scan.openFence;
      }
    }

    if (chosenChunk.trim().length > 0) {
      chunks.push(chosenChunk);
    }

    const advance = Math.max(1, chosenCut);
    let rest = remaining.slice(advance);

    if (chosenFence) {
      if (rest.startsWith("\n")) {
        rest = rest.slice(1);
      }
      // If the remainder begins immediately with the closing fence line, consume it instead
      // of reopening an empty code block in the next chunk.
      const firstNewline = rest.indexOf("\n");
      const firstLine = firstNewline === -1 ? rest : rest.slice(0, firstNewline);
      if (isClosingFence(firstLine, chosenFence)) {
        rest = firstNewline === -1 ? "" : rest.slice(firstNewline + 1);
        remaining = rest.replace(/^\n+/, "");
      } else if (rest.length === 0) {
        remaining = "";
      } else {
        remaining = `${chosenFence.marker}${chosenFence.info}\n${rest}`;
      }
    } else {
      remaining = rest.replace(/^\n+/, "").trimStart();
    }
  }

  return chunks;
}
