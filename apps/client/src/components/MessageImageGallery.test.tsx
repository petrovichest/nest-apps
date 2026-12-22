import type * as CapacitorCore from "@capacitor/core";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Activity } from "./ThreadPage";

const native = vi.hoisted(() => ({ isNativePlatform: vi.fn(() => false), open: vi.fn() }));
vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCore>();
  return {
    ...actual,
    Capacitor: { ...actual.Capacitor, isNativePlatform: native.isNativePlatform },
  };
});
vi.mock("@capacitor/browser", () => ({ Browser: { open: native.open } }));

afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  native.isNativePlatform.mockReturnValue(false);
  native.open.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
});

it.each([
  ["https://example.test/photo.png", "https://example.test/photo.png"],
  [
    "https://github.com/owner/repo/blob/main/photo.png",
    "https://raw.githubusercontent.com/owner/repo/main/photo.png",
  ],
])("opens remote image %s in the system browser on native platforms", async (src, downloadUrl) => {
  native.isNativePlatform.mockReturnValue(true);
  render(
    <Activity
      item={{
        type: "agentMessage",
        id: "remote-message",
        text: `[Фото](${src})`,
        images: [],
        timestamp: null,
        phase: null,
        status: "completed",
      }}
    />,
  );
  const gallery = screen.getByRole("group", { name: "Изображения" });
  fireEvent.load(within(gallery).getByAltText("Фото"));
  fireEvent.click(within(gallery).getByRole("button", { name: "Открыть изображение Фото" }));
  fireEvent.click(screen.getByRole("button", { name: "Скачать Фото" }));
  await waitFor(() => expect(native.open).toHaveBeenCalledWith({ url: downloadUrl }));
});

it("loads tool images only after disclosure and downloads their exact external paths", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tool-preview");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const path = "/tmp/screenshot %20.png";
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  const download = vi.fn(async () => {});
  const item = {
    type: "tool" as const,
    id: "view",
    title: "imageView",
    detail: "",
    status: "completed" as const,
    images: [path],
  };
  const view = render(
    <Activity item={item} cwd="/work" onLoadImage={load} onDownload={download} />,
  );
  expect(screen.queryByRole("group", { name: "Изображения" })).toBeNull();
  expect(load).not.toHaveBeenCalled();
  const details = view.container.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  const gallery = screen.getByRole("group", { name: "Изображения" });
  await waitFor(() => expect(load).toHaveBeenCalledWith(path, { bypassCache: false }));
  await waitFor(() =>
    expect(within(gallery).getByRole("img")).toHaveAttribute("src", "blob:tool-preview"),
  );
  fireEvent.load(within(gallery).getByRole("img"));
  fireEvent.click(within(gallery).getByRole("button"));
  const viewer = screen.getByRole("dialog", { name: "Просмотр изображений" });
  fireEvent.click(within(viewer).getByRole("button", { name: /Скачать/ }));
  await waitFor(() => expect(download).toHaveBeenCalledWith(path));
  fireEvent.keyDown(document, { key: "Escape" });
  view.rerender(
    <Activity item={{ ...item }} cwd="/work" onLoadImage={load} onDownload={download} />,
  );
  expect(load).toHaveBeenCalledTimes(1);
});

it("reuses loaded images through streaming and opens links and thumbnails in the same gallery", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  const download = vi.fn(async () => {});
  const item = {
    type: "agentMessage" as const,
    id: "message",
    text: "[Первое](/work/a.png)",
    images: [],
    timestamp: null,
    phase: null,
    status: "inProgress" as const,
  };
  const view = render(
    <Activity item={item} cwd="/work" onLoadImage={load} onDownload={download} />,
  );
  const gallery = screen.getByRole("group", { name: "Изображения" });
  await waitFor(() =>
    expect(within(gallery).getByAltText("Первое")).toHaveAttribute("src", "blob:preview"),
  );
  fireEvent.load(within(gallery).getByAltText("Первое"));
  const original = within(gallery).getByAltText("Первое");
  view.rerender(
    <Activity
      item={{
        ...item,
        text: "[Первое](/work/a.png)\n\n![Второе](/work/b.png)\n\n[Повтор](/work/a.png)",
      }}
      cwd="/work"
      onLoadImage={load}
      onDownload={download}
    />,
  );
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(within(gallery).getByAltText("Первое")).toBe(original);
  const link = view.container.querySelectorAll<HTMLButtonElement>(".gallery-image-link")[1]!;
  fireEvent.click(link);
  let viewer = screen.getByRole("dialog", { name: "Просмотр изображений" });
  expect(within(viewer).getByText("Изображение 2 из 2")).toBeInTheDocument();
  fireEvent.load(within(gallery).getByAltText("Второе"));
  expect(view.container.querySelectorAll(".gallery-image-link")[1]).toBe(link);
  fireEvent.click(within(viewer).getByRole("button", { name: "Скачать Второе" }));
  await waitFor(() => expect(download).toHaveBeenCalledWith("/work/b.png"));
  fireEvent.keyDown(document, { key: "Escape" });
  expect(link).toHaveFocus();
  const thumbnail = within(gallery).getByRole("button", { name: "Открыть изображение Первое" });
  fireEvent.click(thumbnail);
  viewer = screen.getByRole("dialog", { name: "Просмотр изображений" });
  expect(within(viewer).getByText("Изображение 1 из 2")).toBeInTheDocument();
  expect(load).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(thumbnail).toHaveFocus();
  view.unmount();
  expect(revoke).toHaveBeenCalledTimes(2);
});

it("retries a failed local image from the viewer and closes safely when streaming removes it", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:retry");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(new Blob(["image"]));
  const item = {
    type: "plan" as const,
    id: "plan",
    text: "![План](/work/a.png)",
    images: [],
    timestamp: null,
    phase: null,
    status: "inProgress" as const,
  };
  const view = render(<Activity item={item} cwd="/work" onLoadImage={load} />);
  await screen.findByRole("button", { name: /План: Не удалось/ });
  fireEvent.click(view.container.querySelector(".gallery-image-link")!);
  const viewer = screen.getByRole("dialog", { name: "Просмотр изображений" });
  fireEvent.click(
    within(viewer).getByRole("button", { name: "Не удалось загрузить изображение. Повторить" }),
  );
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  const gallery = screen.getByRole("group", { name: "Изображения" });
  await waitFor(() =>
    expect(within(gallery).getByAltText("План")).toHaveAttribute("src", "blob:retry"),
  );
  fireEvent.load(within(gallery).getByAltText("План"));
  expect(within(viewer).getByAltText("План")).toHaveAttribute("src", "blob:retry");
  view.rerender(
    <Activity item={{ ...item, text: "План обновлён." }} cwd="/work" onLoadImage={load} />,
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("loads relative Markdown image paths and links via onLoadImage and deduplicates with absolute paths", async () => {
  vi.spyOn(URL, "createObjectURL")
    .mockReturnValueOnce("blob:preview-a")
    .mockReturnValueOnce("blob:preview-b");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  const download = vi.fn(async () => {});
  const view = render(
    <Activity
      item={{
        type: "agentMessage",
        id: "relative-images",
        text: "![Превью](apps/client/a.png)\n\n[С точкой](./apps/client/a.png)\n\n[Абсолютный](/work/apps/client/a.png)\n\n[Документация](docs/shot.png)",
        images: [],
        timestamp: null,
        phase: null,
        status: "completed",
      }}
      cwd="/work"
      onLoadImage={load}
      onDownload={download}
    />,
  );
  const gallery = screen.getByRole("group", { name: "Изображения" });
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(load).toHaveBeenNthCalledWith(1, "/work/apps/client/a.png", { bypassCache: false });
  expect(load).toHaveBeenNthCalledWith(2, "/work/docs/shot.png", { bypassCache: false });
  await waitFor(() =>
    expect(within(gallery).getByAltText("Превью")).toHaveAttribute("src", "blob:preview-a"),
  );
  await waitFor(() =>
    expect(within(gallery).getByAltText("Документация")).toHaveAttribute("src", "blob:preview-b"),
  );
  fireEvent.load(within(gallery).getByAltText("Превью"));
  fireEvent.click(view.container.querySelectorAll<HTMLButtonElement>(".gallery-image-link")[1]!);
  const viewer = screen.getByRole("dialog", { name: "Просмотр изображений" });
  expect(within(viewer).getByText("Изображение 1 из 2")).toBeInTheDocument();
  fireEvent.click(within(viewer).getByRole("button", { name: "Скачать Превью" }));
  await waitFor(() => expect(download).toHaveBeenCalledWith("/work/apps/client/a.png"));
  view.unmount();
  expect(revoke).toHaveBeenCalledTimes(2);
});

it("loads relative Markdown images through onLoadImage in standalone MarkdownImage", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:standalone");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  const view = render(
    <Activity
      item={{
        type: "reasoning",
        id: "reasoning-relative-image",
        text: "![Скрин](./docs/shot.png)",
        images: [],
        timestamp: null,
        phase: null,
        status: "completed",
      }}
      cwd="/work"
      onLoadImage={load}
    />,
  );
  fireEvent.click(screen.getByText("Рассуждение"));
  await waitFor(() =>
    expect(load).toHaveBeenCalledWith("/work/docs/shot.png", { bypassCache: false }),
  );
  await waitFor(() =>
    expect(screen.getByAltText("Скрин")).toHaveAttribute("src", "blob:standalone"),
  );
  view.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:standalone");
});

it("loads and deduplicates external file:// images and links with encoded parentheses", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:external-file");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  const download = vi.fn(async () => {});
  const view = render(
    <Activity
      item={{
        type: "agentMessage",
        id: "external-file-images",
        text: "![Скрин](file:///tmp/shot%20%281%29.png)\n\n[Открыть](file:///tmp/shot%20%281%29.png)\n\n[Дубликат](/tmp/shot%20%281%29.png)",
        images: [],
        timestamp: null,
        phase: null,
        status: "completed",
      }}
      cwd="/work"
      onLoadImage={load}
      onDownload={download}
    />,
  );
  const gallery = screen.getByRole("group", { name: "Изображения" });
  await waitFor(() =>
    expect(load).toHaveBeenCalledWith("/tmp/shot (1).png", { bypassCache: false }),
  );
  expect(load).toHaveBeenCalledTimes(1);
  expect(within(gallery).getAllByRole("img")).toHaveLength(1);
  const links = view.container.querySelectorAll<HTMLButtonElement>(".gallery-image-link");
  expect(links).toHaveLength(3);
  expect(links[0]!.closest(".preview-link-container")).toBeNull();
  expect(gallery.querySelectorAll(".preview-link-download")).toHaveLength(0);
  const inlineDownloads =
    view.container.querySelectorAll<HTMLButtonElement>(".preview-link-download");
  expect(inlineDownloads).toHaveLength(2);
  expect(
    links[1]!.closest(".preview-link-container")?.querySelector(".preview-link-download"),
  ).toBe(inlineDownloads[0]);
  expect(
    links[2]!.closest(".preview-link-container")?.querySelector(".preview-link-download"),
  ).toBe(inlineDownloads[1]);
  fireEvent.click(inlineDownloads[0]!);
  await waitFor(() => expect(download).toHaveBeenCalledWith("/tmp/shot (1).png"));
  download.mockClear();
  fireEvent.load(within(gallery).getByAltText("Скрин"));
  fireEvent.click(links[1]!);
  const viewer = screen.getByRole("dialog", { name: "Просмотр изображений" });
  expect(within(viewer).getByAltText("Скрин")).toHaveAttribute("src", "blob:external-file");
  fireEvent.click(within(viewer).getByRole("button", { name: "Скачать Скрин" }));
  await waitFor(() => expect(download).toHaveBeenCalledWith("/tmp/shot (1).png"));
  view.unmount();
});

it("loads external paths in standalone MarkdownImage and bypasses cache on retry after onError", async () => {
  vi.spyOn(URL, "createObjectURL")
    .mockReturnValueOnce("blob:corrupt")
    .mockReturnValueOnce("blob:repaired");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  const view = render(
    <Activity
      item={{
        type: "reasoning",
        id: "reasoning-external-image",
        text: "![Внешний](file:///tmp/shot%20%281%29.png)",
        images: [],
        timestamp: null,
        phase: null,
        status: "completed",
      }}
      cwd="/work"
      onLoadImage={load}
    />,
  );
  fireEvent.click(screen.getByText("Рассуждение"));
  await waitFor(() =>
    expect(load).toHaveBeenCalledWith("/tmp/shot (1).png", { bypassCache: false }),
  );
  const img = await screen.findByAltText("Внешний");
  expect(img).toHaveAttribute("src", "blob:corrupt");
  fireEvent.error(img);
  fireEvent.click(
    await screen.findByRole("button", { name: "Не удалось загрузить изображение. Повторить" }),
  );
  await waitFor(() =>
    expect(load).toHaveBeenNthCalledWith(2, "/tmp/shot (1).png", { bypassCache: true }),
  );
  await waitFor(() =>
    expect(screen.getByAltText("Внешний")).toHaveAttribute("src", "blob:repaired"),
  );
  view.unmount();
});

it("passes bypassCache: true when retrying a gallery thumbnail after img onError", async () => {
  vi.spyOn(URL, "createObjectURL")
    .mockReturnValueOnce("blob:broken")
    .mockReturnValueOnce("blob:fixed");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  render(
    <Activity
      item={{
        type: "agentMessage",
        id: "retry-after-onerror",
        text: "![График](/work/a.png)",
        images: [],
        timestamp: null,
        phase: null,
        status: "completed",
      }}
      cwd="/work"
      onLoadImage={load}
    />,
  );
  const gallery = screen.getByRole("group", { name: "Изображения" });
  const img = await within(gallery).findByAltText("График");
  expect(load).toHaveBeenNthCalledWith(1, "/work/a.png", { bypassCache: false });
  fireEvent.error(img);
  const retryButton = await within(gallery).findByRole("button", {
    name: "График: Не удалось загрузить изображение. Повторить",
  });
  fireEvent.click(retryButton);
  await waitFor(() =>
    expect(load).toHaveBeenNthCalledWith(2, "/work/a.png", { bypassCache: true }),
  );
  await waitFor(() =>
    expect(within(gallery).getByAltText("График")).toHaveAttribute("src", "blob:fixed"),
  );
});

it("does not request broken local image paths while Markdown is still streaming", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:streamed");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  const item = {
    type: "agentMessage" as const,
    id: "streaming-image",
    text: "![Машина](/work/car.j)",
    images: [],
    timestamp: null,
    phase: null,
    status: "inProgress" as const,
  };
  const view = render(<Activity item={item} cwd="/work" onLoadImage={load} />);
  expect(screen.queryByRole("group", { name: "Изображения" })).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  expect(load).not.toHaveBeenCalled();

  view.rerender(
    <Activity
      item={{ ...item, text: "![Машина](/work/car.jpg)" }}
      cwd="/work"
      onLoadImage={load}
    />,
  );
  await waitFor(() => expect(load).toHaveBeenCalledWith("/work/car.jpg", { bypassCache: false }));
});

it("renders fallback text instead of broken img in standalone MarkdownImage for invalid or unloadable local paths", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:streamed-reasoning");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  const item = {
    type: "reasoning" as const,
    id: "reasoning-invalid-images",
    text: [
      "![Машина](/work/car.j)",
      "![Документ](/work/doc.pdf)",
      "![Обход](../secret.png)",
      "![Внешний PDF](file:///tmp/doc.pdf)",
      "![Скрипт](javascript:alert(1))",
    ].join("\n\n"),
    images: [],
    timestamp: null,
    phase: null,
    status: "inProgress" as const,
  };
  const view = render(<Activity item={item} cwd="/work" onLoadImage={load} />);
  const details = view.container.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(view.container.querySelector(".markdown-image-preview")).toBeNull();
  expect(load).not.toHaveBeenCalled();
  for (const label of ["Машина", "Документ", "Обход", "Внешний PDF", "Скрипт"]) {
    expect(screen.getByText(label).tagName).toBe("SPAN");
  }

  view.rerender(
    <Activity
      item={{ ...item, text: "![Машина](/work/car.jpg)" }}
      cwd="/work"
      onLoadImage={load}
    />,
  );
  await waitFor(() => expect(load).toHaveBeenCalledWith("/work/car.jpg", { bypassCache: false }));
  await waitFor(() =>
    expect(screen.getByAltText("Машина")).toHaveAttribute("src", "blob:streamed-reasoning"),
  );
  view.unmount();
});

it("does not request local paths in standalone MarkdownImage without onLoadImage while keeping extensionless https images", async () => {
  const view = render(
    <Activity
      item={{
        type: "reasoning",
        id: "reasoning-no-loader",
        text: "![Локальный](/tmp/shot.png)\n\n![Кадр](https://example.test/render?id=1)",
        images: [],
        timestamp: null,
        phase: null,
        status: "completed",
      }}
      cwd="/work"
    />,
  );
  const details = view.container.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  expect(screen.getByText("Локальный").tagName).toBe("SPAN");
  expect(screen.queryByAltText("Локальный")).toBeNull();
  const remoteImg = await screen.findByAltText("Кадр");
  expect(remoteImg).toHaveAttribute("src", "https://example.test/render?id=1");
});

it("keeps external file:// links inert outside MessageImageProvider and avoids nesting buttons inside anchors", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:reasoning-linked");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const load = vi.fn(async () => new Blob(["image"], { type: "image/png" }));
  const view = render(
    <Activity
      item={{
        type: "reasoning",
        id: "reasoning-external-links",
        text: [
          "[Скрин](file:///tmp/shot%20%281%29.png)",
          "[![Внешний](file:///tmp/shot%20%281%29.png)](file:///tmp/shot%20%281%29.png)",
          "[![Путь](/tmp/shot%20%281%29.png)](/tmp/shot%20%281%29.png)",
        ].join("\n\n"),
        images: [],
        timestamp: null,
        phase: null,
        status: "completed",
      }}
      cwd="/work"
      onLoadImage={load}
    />,
  );
  fireEvent.click(screen.getByText("Рассуждение"));
  await waitFor(() =>
    expect(load).toHaveBeenCalledWith("/tmp/shot (1).png", { bypassCache: false }),
  );
  expect(screen.getByText("Скрин").tagName).toBe("SPAN");
  expect(view.container.querySelector("a")).toBeNull();
  expect(view.container.querySelector("a button")).toBeNull();
  expect(await screen.findByAltText("Внешний")).toHaveAttribute("src", "blob:reasoning-linked");
  expect(await screen.findByAltText("Путь")).toHaveAttribute("src", "blob:reasoning-linked");
  view.unmount();
});
