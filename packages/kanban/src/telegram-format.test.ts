import { describe, expect, it } from "vitest";
import { TelegramApiError } from "./telegram-api.js";
import { markdownToTelegramHtml, splitMarkdownForTelegram } from "./telegram-format.js";

describe("markdownToTelegramHtml", () => {
  it("formats headings, bold, italic, strikethrough, and protects snake_case identifiers", () => {
    const input = [
      "# Заголовок 1",
      "### Подзаголовок с **жирным** и `code`",
      "Обычный **жирный**, __тоже жирный__, ~~зачёркнутый~~, *курсив*, _тоже курсив_, ***оба***.",
      "Идентификаторы: foo_bar_baz, my_var_name, _private_method_, формула 2 * 3 * 4.",
    ].join("\n");

    const html = markdownToTelegramHtml(input);
    expect(html).toContain("<b>Заголовок 1</b>");
    expect(html).toContain("<b>Подзаголовок с жирным и <code>code</code></b>");
    expect(html).toContain(
      "Обычный <b>жирный</b>, <b>тоже жирный</b>, <s>зачёркнутый</s>, <i>курсив</i>, <i>тоже курсив</i>, <b><i>оба</i></b>.",
    );
    expect(html).toContain(
      "Идентификаторы: foo_bar_baz, my_var_name, _private_method_, формула 2 * 3 * 4.",
    );
  });

  it("escapes HTML special characters in plain text, inline code, and fenced code blocks", () => {
    const input = [
      "Сравнение: a < b && c > d.",
      'Инлайн: `<tag attr="1">& **raw**` и двойные ``a `b` <c>``.',
      "```ts",
      "const ok = x < 10 && y > 0;",
      "const html = `<div>**not bold**</div>`;",
      "```",
      "```",
      "<plain>&block</plain>",
      "```",
    ].join("\n");

    const html = markdownToTelegramHtml(input);
    expect(html).toContain("Сравнение: a &lt; b &amp;&amp; c &gt; d.");
    expect(html).toContain(
      'Инлайн: <code>&lt;tag attr="1"&gt;&amp; **raw**</code> и двойные <code>a `b` &lt;c&gt;</code>.',
    );
    expect(html).toContain(
      '<pre><code class="language-ts">const ok = x &lt; 10 &amp;&amp; y &gt; 0;\nconst html = `&lt;div&gt;**not bold**&lt;/div&gt;`;</code></pre>',
    );
    expect(html).toContain("<pre>&lt;plain&gt;&amp;block&lt;/plain&gt;</pre>");
  });

  it("combines consecutive blockquote lines and formats bullet lists preserving indentation", () => {
    const input = [
      "> Первая строка цитаты с **выделением**",
      "> Вторая строка с `кодом`",
      "",
      "- Пункт один",
      "  * Вложенный пункт с *курсивом*",
      "    - Глубокий пункт",
    ].join("\n");

    const html = markdownToTelegramHtml(input);
    expect(html).toContain(
      "<blockquote>Первая строка цитаты с <b>выделением</b>\nВторая строка с <code>кодом</code></blockquote>",
    );
    expect(html).toContain(
      "• Пункт один\n  • Вложенный пункт с <i>курсивом</i>\n    • Глубокий пункт",
    );
  });

  it("renders http/https links as anchors with escaped href and strips unsupported file:// and relative URLs", () => {
    const input = [
      'Внешняя: [Документация](https://example.com/docs?a=1&b="2")',
      "Вики: [Type](https://en.wikipedia.org/wiki/Type_(computer_science))",
      "Файл: [telegram-service.ts](file:///home/hon/git/nest-apps/packages/kanban/src/telegram-service.ts#L10-L20)",
      "Файл в бэктиках: [`notes.md`](file:///tmp/notes.md)",
      "Предложение: [Открыть предложение](/workers?proposal=abc-123)",
      "Путь процесса: [/workers/processes/proc-1](/workers/processes/proc-1)",
    ].join("\n");

    const html = markdownToTelegramHtml(input);
    expect(html).toContain(
      '<a href="https://example.com/docs?a=1&amp;b=&quot;2&quot;">Документация</a>',
    );
    expect(html).toContain(
      '<a href="https://en.wikipedia.org/wiki/Type_(computer_science)">Type</a>',
    );
    expect(html).toContain("Файл: <code>telegram-service.ts</code>");
    expect(html).not.toContain("file:///");
    expect(html).toContain("Файл в бэктиках: <code>notes.md</code>");
    expect(html).not.toContain("<code><code>");
    expect(html).toContain("Предложение: Открыть предложение");
    expect(html).not.toContain("(/workers?proposal=abc-123)");
    expect(html).toContain("Путь процесса: <code>/workers/processes/proc-1</code>");
  });
});

describe("splitMarkdownForTelegram", () => {
  it("closes and reopens fenced code blocks across chunks with valid HTML within Telegram limits", () => {
    const codeLines = Array.from(
      { length: 60 },
      (_, idx) => `const line_${idx} = value_${idx} < 100 && other_${idx} > 0;`,
    ).join("\n");
    const markdown = `## Код\n\n\`\`\`ts\n${codeLines}\n\`\`\`\n\nГотово.`;

    const chunks = splitMarkdownForTelegram(markdown, 500);
    expect(chunks.length).toBeGreaterThanOrEqual(3);

    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(500);
      const html = markdownToTelegramHtml(chunk);
      expect(html.length).toBeLessThanOrEqual(4000);
      const preOpens = (html.match(/<pre>/g) ?? []).length;
      const preCloses = (html.match(/<\/pre>/g) ?? []).length;
      expect(preOpens).toBe(preCloses);
      const codeOpens = (html.match(/<code(?:\s[^>]*)?>/g) ?? []).length;
      const codeCloses = (html.match(/<\/code>/g) ?? []).length;
      expect(codeOpens).toBe(codeCloses);
    }

    // Middle code chunks keep the language tag after reopening.
    const htmlChunks = chunks.map((chunk) => markdownToTelegramHtml(chunk));
    const tsCodeBlocks = htmlChunks.filter((html) =>
      html.includes('<pre><code class="language-ts">'),
    );
    expect(tsCodeBlocks.length).toBeGreaterThanOrEqual(2);
    expect(htmlChunks.join("\n")).toContain("const line_0");
    expect(htmlChunks.join("\n")).toContain("const line_59");
    expect(htmlChunks.at(-1)).toContain("Готово.");
  });

  it("shrinks chunks when HTML escaping expands length beyond Telegram limits", () => {
    const heavilyEscaped = "<tag>&".repeat(1200); // 7200 chars -> ~22800 chars after HTML escaping
    const chunks = splitMarkdownForTelegram(heavilyEscaped, 3500);
    expect(chunks.length).toBeGreaterThanOrEqual(5);
    for (const chunk of chunks) {
      expect(markdownToTelegramHtml(chunk).length).toBeLessThanOrEqual(4000);
    }
  });

  it("detects Telegram parse entities errors via TelegramApiError.isParseEntitiesError()", () => {
    const parseErr = new TelegramApiError(
      "Telegram API (sendMessage): Bad Request: can't parse entities",
      {
        statusCode: 400,
        errorCode: 400,
        description:
          "Bad Request: can't parse entities: Can't find end of the entity starting at byte offset 10",
      },
    );
    expect(parseErr.isParseEntitiesError()).toBe(true);

    const otherErr = new TelegramApiError(
      "Telegram API (sendMessage): Bad Request: chat not found",
      {
        statusCode: 400,
        errorCode: 400,
        description: "Bad Request: chat not found",
      },
    );
    expect(otherErr.isParseEntitiesError()).toBe(false);
  });
});
