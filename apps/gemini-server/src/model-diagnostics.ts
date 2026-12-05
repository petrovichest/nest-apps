import type { ParsedClaudeProxy } from "@codexnest/protocol";

export type TokenLoginSecrets = { refreshToken: string; proxy: ParsedClaudeProxy | null };

const REDACTED = "[скрыто]";
const CHARACTER_ESCAPES: Record<string, string> = {
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};
const ANSI_CONTROL_STRING =
  // eslint-disable-next-line no-control-regex -- Include unterminated ANSI control strings.
  /(?:\x1b[\]PX^_]|\x90|\x98|\x9d|\x9e|\x9f)(?:(?!\x07|\x1b\\|\x9c)[\s\S])*(?:\x07|\x1b\\|\x9c|$)/g;

function stripControls(text: string): string {
  return (
    text
      .replace(/\r\n/g, "\n")
      .replace(ANSI_CONTROL_STRING, "")
      // eslint-disable-next-line no-control-regex -- Strip ANSI CSI and other escape sequences.
      .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)|\x1b[ -/]*[0-~]/g, "")
      // eslint-disable-next-line no-control-regex -- Keep newlines and tabs for readability.
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}]/gu, "")
  );
}

type Span = { start: number; end: number };

// Decode a second view for matching escaped values. The ranges refer back to the
// original text so unrelated URLs, JSON escapes and line breaks stay readable.
function decodeForRedaction(text: string): { decoded: string; offsets: Span[] } {
  let decoded = "";
  let cursor = 0;
  const offsets: Span[] = [];
  function appendPlain(end: number) {
    decoded += text.slice(cursor, end);
    for (; cursor < end; cursor++) offsets.push({ start: cursor, end: cursor + 1 });
  }
  for (const match of text.matchAll(
    /(?:%[\da-f]{2})+|\\(?:u[\da-f]{4}|x[\da-f]{2}|["\\/bfnrt])/gi,
  )) {
    appendPlain(match.index);
    const encoded = match[0];
    const value = encoded.startsWith("%")
      ? Buffer.from(encoded.replaceAll("%", ""), "hex").toString("utf8")
      : encoded.length === 2
        ? (CHARACTER_ESCAPES[encoded[1]!] ?? encoded[1]!)
        : String.fromCharCode(Number.parseInt(encoded.slice(2), 16));
    const span = { start: cursor, end: cursor + encoded.length };
    decoded += value;
    for (let i = 0; i < value.length; i++) offsets.push(span);
    cursor = span.end;
  }
  appendPlain(text.length);
  return { decoded, offsets };
}

export function sanitizeModelDiagnostic(output: string, secrets: TokenLoginSecrets): string {
  const text = stripControls(output);
  const { refreshToken, proxy } = secrets;
  const known = new Set<string>();
  for (const secret of [refreshToken, proxy?.username, proxy?.password]) {
    if (!secret) continue;
    known.add(stripControls(secret));
    known.add(JSON.stringify(secret).slice(1, -1));
    known.add(encodeURIComponent(Buffer.from(secret).toString("utf8")));
    known.add(new URLSearchParams({ value: secret }).toString().slice("value=".length));
    known.add(Buffer.from(secret).toString("base64").replace(/=+$/, ""));
    known.add(Buffer.from(secret).toString("base64url"));
  }
  if (proxy?.username && proxy.password !== undefined) {
    const basic = Buffer.from(proxy.username + ":" + proxy.password);
    known.add(basic.toString("base64").replace(/=+$/, ""));
    known.add(basic.toString("base64url"));
  }
  // An empty value would match at every character without advancing.
  known.delete("");

  const spans: Span[] = [];
  function findSecrets(view: string, offsets?: Span[]) {
    function mark(start: number, end: number) {
      if (start >= end) return;
      spans.push(
        offsets ? { start: offsets[start]!.start, end: offsets[end - 1]!.end } : { start, end },
      );
    }
    for (const secret of known) {
      for (let start = view.indexOf(secret); start >= 0; start = view.indexOf(secret, start + 1)) {
        mark(start, start + secret.length);
      }
    }
    // Accept JSON, quoted log fields, unquoted assignments and query parameters.
    for (const match of view.matchAll(
      /(\b(?:refresh[ _-]?token|access[ _-]?token|id[ _-]?token|client[ _-]?secret)\b["']?[ \t]*[:=][ \t]*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\s&,;}"'[\]]+)/gi,
    )) {
      mark(match.index + match[1]!.length, match.index + match[0].length);
    }
    // Detect the query key separately so an encoded "&" or ";" remains part of its value.
    for (const match of view.matchAll(/([?&]([^=?&\s"'<>]+)=)[^&\s"'<>#]+/g)) {
      const key = new URLSearchParams(match[2]! + "=").keys().next().value ?? "";
      if (
        /^(?:refresh[ _-]?token|access[ _-]?token|id[ _-]?token|client[ _-]?secret)$/i.test(key)
      ) {
        mark(match.index + match[1]!.length, match.index + match[0].length);
      }
    }
    for (const match of view.matchAll(
      /(\b(?:proxy[-_])?authorization\b["']?[ \t]*[:=][ \t]*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[^\n]*(?:\n[ \t]+[^\n]*)*)/gi,
    )) {
      mark(match.index + match[1]!.length, match.index + match[0].length);
    }
    for (const match of view.matchAll(/\b(bearer[ \t]+)[a-z\d._~+/=-]+/gi)) {
      mark(match.index + match[1]!.length, match.index + match[0].length);
    }
    for (const match of view.matchAll(/((?<![a-z\d.+-])[a-z][a-z\d.+-]*:\/\/)[^\s/?#"'<>]+@/gi)) {
      mark(match.index + match[1]!.length, match.index + match[0].length - 1);
    }
    for (const match of view.matchAll(
      /((?<![a-z\d.+-])[a-z][a-z\d.+-]*%3a%2f%2f)(?:(?!%2f|%3f|%23)[^\s/?"'<>])+%40/gi,
    )) {
      mark(match.index + match[1]!.length, match.index + match[0].length - 3);
    }
    for (const match of view.matchAll(
      /(?:\bya29\.|\b1\/\/|\b4\/0A|\bAIza|\bGOCSPX-)[a-z\d._~+/-]+|\beyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+/gi,
    )) {
      mark(match.index, match.index + match[0].length);
    }
  }

  findSecrets(text);
  const { decoded, offsets } = decodeForRedaction(text);
  if (decoded !== text) findSecrets(decoded, offsets);

  let redacted = "";
  let end = 0;
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    if (span.start >= end) redacted += text.slice(end, span.start) + REDACTED;
    end = Math.max(end, span.end);
  }
  return redacted + text.slice(end);
}
