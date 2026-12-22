import { describe, expect, it } from "vitest";
import { collectMessageImages, messageImage } from "./message-images";

describe("message image collection", () => {
  it("routes external image links through downloads while preserving raw tool paths", () => {
    const path = "/tmp/shot %20.png";
    const image = { key: path, src: path, localPath: path, label: "shot %20.png" };
    expect(collectMessageImages("", [path], "/work", true)).toEqual([image]);
    expect(collectMessageImages(`[Outside](${encodeURI(path)})`, [], "/work")).toEqual([
      { ...image, src: encodeURI(path), label: "Outside" },
    ]);
    expect(collectMessageImages("![Outside](/tmp/image.png)", [], "/work")[0]?.localPath).toBe(
      "/tmp/image.png",
    );
  });
  it("merges Markdown images, file links and attachments in first-appearance order", () => {
    const result = collectMessageImages(
      "![Схема](/work/a.png)\n\n[Фото](/work/b.jpg) и [ещё раз](/work/a.png)",
      ["/work/b.jpg", "https://example.test/c.webp"],
      "/work",
    );
    expect(result.map(({ key, label }) => [key, label])).toEqual([
      ["/work/a.png", "Схема"],
      ["/work/b.jpg", "Фото"],
      ["https://example.test/c.webp", "c.webp"],
    ]);
  });
  it("handles references, formatted labels and parentheses using the Markdown parser", () => {
    const result = collectMessageImages(
      "[**Вид** сбоку][photo]\n\n![План][plan]\n\n[photo]: /work/view(2).png\n[plan]: /work/plan.png",
      [],
      "/work",
    );
    expect(result.map(({ label }) => label)).toEqual(["Вид сбоку", "План"]);
  });
  it("ignores code, document links, web pages and unsupported local paths", () => {
    expect(
      collectMessageImages(
        "`![код](/work/a.png)`\n\n```md\n[код](/work/b.png)\n```\n\n[PDF](/work/file.pdf) [Сайт](https://example.test) [вне проекта](/else/file.pdf) [обход](/work/../secret.png) [кодированный обход](/tmp/%2e%2e/secret.png) [сетевой путь](//example.test/image.png)",
        [],
        "/work",
      ),
    ).toEqual([]);
  });
  it("recognizes remote image links with query parameters and explicit extensionless images", () => {
    expect(
      collectMessageImages(
        "[Фото](https://example.test/a.PNG?size=2) ![Кадр](https://example.test/render?id=1)",
        [],
      ).map(({ src }) => src),
    ).toEqual(["https://example.test/a.PNG?size=2", "https://example.test/render?id=1"]);
  });
  it("loads GitHub file images from their raw URLs and deduplicates all link forms", () => {
    const page = "https://github.com/pump-fun/pump-public-docs/blob/main/docs/fees.png";
    const raw = "https://raw.githubusercontent.com/pump-fun/pump-public-docs/main/docs/fees.png";
    expect(
      collectMessageImages(
        `[Таблица комиссий Pump](${page})\n\n![Таблица][fees]\n\n[Прямая ссылка](${raw})\n\n[fees]: ${page}`,
        [page, raw],
      ),
    ).toEqual([{ key: raw, src: raw, localPath: null, label: "Таблица комиссий Pump" }]);
    expect(messageImage(page)?.key).toBe(messageImage(raw)?.key);
  });
  it("preserves revisions, encoded paths, queries and fragments in GitHub image URLs", () => {
    const page =
      "https://github.com/owner/repo/blob/feature/gallery/docs/a%20b.PNG?download=1#image";
    const raw =
      "https://raw.githubusercontent.com/owner/repo/feature/gallery/docs/a%20b.PNG?download=1#image";
    expect(messageImage(page)).toEqual({ key: raw, src: raw, localPath: null, label: "a b.PNG" });
  });
  it("only rewrites GitHub HTTPS file pages for recognized image formats", () => {
    const unchanged = [
      "https://github.com.example.test/owner/repo/blob/main/a.png",
      "https://github.com/owner/repo/tree/main/a.png",
      "https://github.com/owner/repo/blob/a.png",
      "http://github.com/owner/repo/blob/main/a.png",
      "https://github.com/owner/repo/blob/main/report.pdf",
    ];
    for (const src of unchanged) expect(messageImage(src, undefined, true)?.src).toBe(src);
    expect(
      collectMessageImages("[Документ](https://github.com/owner/repo/blob/main/report.pdf)", []),
    ).toEqual([]);
  });
  it("keeps URL security rules and accepts data attachments without displaying their address", () => {
    const src = "data:image/png;base64,abc";
    expect(
      collectMessageImages("![bad](javascript:alert) ![bad](data:text/html,test)", [src, src]),
    ).toEqual([{ key: src, src, localPath: null, label: "" }]);
  });
  it("deduplicates encoded local paths and handles an incomplete streamed reference", () => {
    expect(
      collectMessageImages(
        "![Первое](/work/a%20b.png)\n\n[Следующее](",
        ["/work/a b.png"],
        "/work",
      ),
    ).toHaveLength(1);
    expect(
      collectMessageImages(
        "![Первое](/work/a%20b.png)\n\n[Следующее](/work/next.png)",
        ["/work/a b.png"],
        "/work",
      ),
    ).toHaveLength(2);
  });
  it("resolves and deduplicates relative image paths against cwd", () => {
    const bare = messageImage("apps/client/a.png", "/work", true);
    const dotted = messageImage("./apps/client/a.png", "/work/", false);
    const absolute = messageImage("/work/apps/client/a.png", "/work", true);
    expect(bare).toEqual({
      key: "/work/apps/client/a.png",
      src: "apps/client/a.png",
      localPath: "/work/apps/client/a.png",
      label: "a.png",
    });
    expect(dotted?.localPath).toBe("/work/apps/client/a.png");
    expect(dotted?.key).toBe("/work/apps/client/a.png");
    expect(absolute?.localPath).toBe("/work/apps/client/a.png");
    expect(absolute?.key).toBe("/work/apps/client/a.png");

    expect(
      collectMessageImages(
        "![Превью](apps/client/a.png)\n\n[С точкой](./apps/client/a.png)\n\n[Абсолютный](/work/apps/client/a.png)\n\n[Ссылка](docs/shot%201.png)",
        ["./apps/client/a.png"],
        "/work",
      ),
    ).toEqual([
      {
        key: "/work/apps/client/a.png",
        src: "apps/client/a.png",
        localPath: "/work/apps/client/a.png",
        label: "Превью",
      },
      {
        key: "/work/docs/shot 1.png",
        src: "docs/shot%201.png",
        localPath: "/work/docs/shot 1.png",
        label: "Ссылка",
      },
    ]);
  });
  it("gives local file URLs and other aliases the same confined image key", () => {
    const hrefs = [
      "file:///work/docs/shot%23one.png",
      "./docs/shot%23one.png",
      "/work/docs/shot%23one.png",
    ];
    const text = hrefs.map((href) => `[Фото](${href})`).join("\n");
    expect(collectMessageImages(text, [], "/work")).toEqual([
      {
        key: "/work/docs/shot#one.png",
        src: hrefs[2],
        localPath: "/work/docs/shot#one.png",
        label: "Фото",
      },
    ]);
    for (const href of [
      "file://remote/work/shot.png",
      "file:////remote/work/shot.png",
      "file:///work/%2e%2e/shot.png",
      "file:///work/docs%2fshot.png",
    ]) {
      expect(messageImage(href, "/work")).toBeNull();
    }
  });
  it("resolves and deduplicates external file:// and brain paths with encoded parentheses", () => {
    const brainPath = "/var/lib/gemininest-root/native/gemininest/brain/session-1/img (2).jpg";
    const result = collectMessageImages(
      [
        "![Внешний](file:///tmp/shot%20%281%29.png)",
        "[Дубликат](/tmp/shot%20%281%29.png)",
        "[Brain](file:///var/lib/gemininest-root/native/gemininest/brain/session-1/img%20%282%29.jpg)",
        `[Brain 2](${encodeURI(brainPath)})`,
      ].join("\n\n"),
      [],
      "/work",
    );
    expect(result).toEqual([
      {
        key: "/tmp/shot (1).png",
        src: "/tmp/shot%20(1).png",
        localPath: "/tmp/shot (1).png",
        label: "Внешний",
      },
      {
        key: brainPath,
        src: "/var/lib/gemininest-root/native/gemininest/brain/session-1/img%20(2).jpg",
        localPath: brainPath,
        label: "Brain",
      },
    ]);
    expect(messageImage("file:///else/shot.png", "/work")).toEqual({
      key: "/else/shot.png",
      src: "/else/shot.png",
      localPath: "/else/shot.png",
      label: "shot.png",
    });
  });
  it("ignores incomplete streamed or unsupported non-HTTP explicit Markdown images", () => {
    for (const src of [
      "/work/car.j",
      "/work/doc.pdf",
      "../secret.png",
      "//host/a.png",
      "file:///tmp/doc.pdf",
      "apps/client/car.j",
    ]) {
      expect(messageImage(src, "/work", true), src).toBeNull();
    }
    expect(messageImage("/work/a.png", undefined, true)).toBeNull();
    expect(
      collectMessageImages("![Машина](/work/car.j)\n\n![Документ](/work/doc.pdf)", [], "/work"),
    ).toEqual([]);
    expect(collectMessageImages("![Машина](/work/car.jpg)", [], "/work")).toEqual([
      {
        key: "/work/car.jpg",
        src: "/work/car.jpg",
        localPath: "/work/car.jpg",
        label: "Машина",
      },
    ]);
  });
  it("never resolves unsafe, non-image, remote or scheme paths to localPath", () => {
    for (const src of [
      "../secret.png",
      "a/../b.png",
      "a/./b.png",
      "a/%2e%2e/b.png",
      "a//b.png",
      "a\\b.png",
      "a.png?v=1",
      "a.png#hash",
      "report.pdf",
      "javascript:alert(1)",
      "https://example.test/a.png",
      "//host/a.png",
    ]) {
      expect(messageImage(src, "/work", true)?.localPath ?? null, src).toBeNull();
    }
    expect(
      collectMessageImages(
        "[Выход](../secret.png) [Обход](a/../b.png) [Кодированный](a/%2e%2e/b.png) [PDF](report.pdf) [Скрипт](javascript:alert(1)) [Сеть](//host/a.png)",
        [],
        "/work",
      ),
    ).toEqual([]);
    expect(collectMessageImages("[Без cwd](apps/client/a.png)", [])).toEqual([]);
  });
});
