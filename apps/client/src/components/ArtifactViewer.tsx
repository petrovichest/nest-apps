import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { type PointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";

import { type ArtifactDescriptor, formatArtifactSize, safeArtifactHtml } from "../artifacts";
import { useI18n } from "../i18n";
import { allowMarkdownElement } from "../markdown-elements";
import { keepTabFocus } from "./Dialog";
import { ArrowDownIcon, ArrowLeftIcon, FileIcon, RefreshIcon, XIcon } from "./Icons";

export type ArtifactLoadResult =
  | { state: "ready"; data: ArrayBuffer; fileName: string; size: number }
  | { state: "tooLarge"; fileName: string; size: number };

export function ArtifactViewer({
  artifact,
  opener,
  onClose,
  onDownload,
  onLoad,
  returnToInspector,
}: {
  artifact: ArtifactDescriptor;
  opener: HTMLElement | null;
  onClose(): void;
  onDownload(path: string): Promise<void>;
  onLoad(artifact: ArtifactDescriptor): Promise<ArtifactLoadResult>;
  returnToInspector?: "artifacts" | "overview";
}) {
  const { t } = useI18n();
  const viewerRef = useRef<HTMLElement>(null);
  const refreshButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const htmlFocusEndRef = useRef<HTMLSpanElement>(null);
  const enteringHtmlBackward = useRef(false);
  const [revision, setRevision] = useState(0);
  const [load, setLoad] = useState<{
    artifact: ArtifactDescriptor;
    result: ArtifactLoadResult | null;
  } | null>(null);
  const downloadRequests = useRef(new Set<string>());
  const [downloadByPath, setDownloadByPath] = useState(
    () => new Map<string, "pending" | "failed">(),
  );
  const downloadStatus = downloadByPath.get(artifact.path);
  const downloading = downloadStatus === "pending";
  const downloadFailed = downloadStatus === "failed";
  const returnToArtifacts = returnToInspector === "artifacts";
  const restoreInspectorFocus = returnToInspector !== undefined;
  const unsupported = artifact.kind === "unsupported";
  const activeLoad = load?.artifact === artifact ? load : null;
  const result = activeLoad?.result ?? null;
  const failed = activeLoad !== null && !result;

  useEffect(() => {
    if (unsupported) return;
    let current = true;
    setLoad(null);
    // Skip an effect that was already cleaned up, including the development remount.
    void Promise.resolve()
      .then(() => (current ? onLoad(artifact) : undefined))
      .then((value) => {
        if (current && value) setLoad({ artifact, result: value });
      })
      .catch(() => {
        if (current) setLoad({ artifact, result: null });
      });
    return () => {
      current = false;
    };
  }, [artifact, onLoad, revision, unsupported]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const workspace = viewer.closest(".thread-workspace");
    closeButtonRef.current?.focus();
    return () => {
      window.setTimeout(() => {
        if (viewer.isConnected) return;
        if (opener?.isConnected) {
          opener.focus();
          return;
        }
        if (!restoreInspectorFocus || !workspace) return;
        const row = [
          ...workspace.querySelectorAll<HTMLButtonElement>(
            ".inspector-artifact-open[data-artifact-path]",
          ),
        ].find((button) => button.dataset.artifactPath === artifact.path);
        const target =
          row ??
          workspace.querySelector<HTMLButtonElement>('#session-overview-tab[aria-selected="true"]');
        target?.focus();
      }, 0);
    };
  }, [artifact.path, opener, restoreInspectorFocus]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    const ownerDocument = viewer.ownerDocument;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        (event.key !== "Tab" && event.key !== "Escape") ||
        ownerDocument.querySelector('[role="dialog"][aria-modal="true"]')
      ) {
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      // The overlay is positioned over the chat, while the wide viewer is a flex sibling.
      if (getComputedStyle(viewer).position !== "absolute") return;

      const active = ownerDocument.activeElement;
      const htmlFocusEnd = htmlFocusEndRef.current;
      if (
        event.shiftKey &&
        htmlFocusEnd &&
        (active === refreshButtonRef.current || !viewer.contains(active))
      ) {
        // Start native Shift+Tab after the frame so the browser can enter at its last control.
        enteringHtmlBackward.current = true;
        htmlFocusEnd.focus({ preventScroll: true });
        enteringHtmlBackward.current = false;
        return;
      }
      keepTabFocus(event, viewer);
    };
    ownerDocument.addEventListener("keydown", handleKeyDown);
    return () => ownerDocument.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (Capacitor.getPlatform() !== "android") return;
    let disposed = false;
    let removeListener: (() => Promise<void>) | undefined;
    void CapacitorApp.addListener("backButton", onClose).then((handle) => {
      if (disposed) void handle.remove();
      else removeListener = () => handle.remove();
    });
    return () => {
      disposed = true;
      void removeListener?.();
    };
  }, [onClose]);

  async function download() {
    const path = artifact.path;
    if (downloadRequests.current.has(path)) return;
    downloadRequests.current.add(path);
    setDownloadByPath((current) => new Map(current).set(path, "pending"));
    let failed = false;
    try {
      await onDownload(path);
    } catch {
      failed = true;
    } finally {
      downloadRequests.current.delete(path);
      setDownloadByPath((current) => {
        const next = new Map(current);
        if (failed) next.set(path, "failed");
        else next.delete(path);
        return next;
      });
    }
  }

  const downloadButtonProps = {
    "aria-disabled": downloading || undefined,
    "aria-busy": downloading,
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (downloading) event.preventDefault();
    },
    onClick: () => void download(),
  };
  const downloadIcon = downloading ? (
    <span className="spinner small artifact-download-spinner" aria-hidden="true" />
  ) : (
    <ArrowDownIcon />
  );

  return (
    <aside
      ref={viewerRef}
      className="artifact-viewer"
      aria-label={t("Просмотр файла {{name}}", { name: artifact.fileName })}
      data-android-back-layer
    >
      <header className="artifact-viewer-header">
        <span className="artifact-viewer-file-icon" aria-hidden="true">
          <FileIcon />
        </span>
        <span className="artifact-viewer-title">
          <strong title={result?.fileName ?? artifact.fileName}>
            {result?.fileName ?? artifact.fileName}
          </strong>
          <span>
            {artifact.format}
            {result ? ` · ${formatArtifactSize(result.size)}` : ""}
          </span>
        </span>
        <span className="artifact-viewer-actions">
          {!unsupported && (
            <button
              ref={refreshButtonRef}
              type="button"
              className="icon-button"
              aria-label={t("Обновить предпросмотр")}
              title={t("Обновить предпросмотр")}
              onClick={() => setRevision((value) => value + 1)}
            >
              <RefreshIcon />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label={t("Скачать {{name}}", { name: artifact.fileName })}
            title={t("Скачать")}
            {...downloadButtonProps}
          >
            {downloadIcon}
          </button>
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button"
            data-artifact-viewer-close
            aria-label={returnToArtifacts ? t("Вернуться к артефактам") : t("Закрыть предпросмотр")}
            onClick={onClose}
          >
            {returnToArtifacts ? <ArrowLeftIcon /> : <XIcon />}
          </button>
        </span>
      </header>
      <div className={`artifact-viewer-stage artifact-viewer-${artifact.kind}`}>
        {downloadFailed && (
          <div className="artifact-download-error" role="alert">
            {t("Не удалось скачать файл. Нажмите ещё раз.")}
          </div>
        )}
        {unsupported && (
          <ArtifactState>
            <strong>{t("Предпросмотр этого формата недоступен")}</strong>
            <span>{t("Скачайте файл, чтобы открыть его в другом приложении.")}</span>
            <button type="button" {...downloadButtonProps}>
              {downloadIcon} {t("Скачать")}
            </button>
          </ArtifactState>
        )}
        {!unsupported && !result && !failed && (
          <ArtifactState spinner>{t("Загружаем файл…")}</ArtifactState>
        )}
        {!unsupported && failed && (
          <ArtifactState>
            <strong>{t("Не удалось открыть файл")}</strong>
            <span>{t("Файл мог быть перемещён или удалён.")}</span>
            <button
              type="button"
              onClick={({ currentTarget }) => {
                if (currentTarget.ownerDocument.activeElement === currentTarget) {
                  refreshButtonRef.current?.focus({ preventScroll: true });
                }
                setRevision((value) => value + 1);
              }}
            >
              {t("Повторить")}
            </button>
          </ArtifactState>
        )}
        {!unsupported && result?.state === "tooLarge" && (
          <ArtifactState>
            <strong>{t("Файл слишком большой для предпросмотра")}</strong>
            <span>
              {t("Размер файла — {{size}}. Его можно скачать.", {
                size: formatArtifactSize(result.size),
              })}
            </span>
            <button type="button" {...downloadButtonProps}>
              {downloadIcon} {t("Скачать")}
            </button>
          </ArtifactState>
        )}
        {!unsupported && result?.state === "ready" && (
          <ArtifactContent artifact={artifact} data={result.data} />
        )}
      </div>
      {result?.state === "ready" && artifact.kind === "html" && (
        <span
          ref={htmlFocusEndRef}
          className="sr-only artifact-html-focus-end"
          tabIndex={0}
          onFocus={() => {
            if (!enteringHtmlBackward.current) {
              refreshButtonRef.current?.focus({ preventScroll: true });
            }
          }}
        />
      )}
    </aside>
  );
}

function ArtifactState({ children, spinner = false }: { children: ReactNode; spinner?: boolean }) {
  return (
    <div className="artifact-viewer-state" role="status">
      {spinner && <span className="spinner" />}
      {spinner ? <span className="working-text">{children}</span> : children}
    </div>
  );
}

function ArtifactContent({ artifact, data }: { artifact: ArtifactDescriptor; data: ArrayBuffer }) {
  if (artifact.kind === "image") return <ImageArtifact artifact={artifact} data={data} />;
  if (artifact.kind === "pdf") return <PdfArtifact data={data} />;
  const text = new TextDecoder().decode(data);
  if (artifact.kind === "markdown") {
    return (
      <article className="artifact-document artifact-markdown">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          allowElement={allowMarkdownElement}
          unwrapDisallowed
          components={{
            table: ArtifactMarkdownTable,
            a({ children, href }) {
              return (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {children}
                </a>
              );
            },
          }}
        >
          {text}
        </ReactMarkdown>
      </article>
    );
  }
  if (artifact.kind === "html") {
    return (
      <iframe
        className="artifact-html-frame"
        title={artifact.fileName}
        tabIndex={0}
        sandbox=""
        srcDoc={safeArtifactHtml(text)}
      />
    );
  }
  return <TextArtifact text={text} lines={artifact.lines} />;
}

function TextArtifact({ text, lines }: { text: string; lines: ArtifactDescriptor["lines"] }) {
  const selectedRef = useRef<HTMLElement>(null);
  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: "center" });
  }, [lines, text]);

  const rows = lines ? text.split("\n") : null;
  if (!lines || !rows || lines.start > rows.length) {
    return (
      <pre className="artifact-document artifact-text" tabIndex={0}>
        {text}
      </pre>
    );
  }
  const before = rows.slice(0, lines.start - 1).join("\n");
  const selected = rows.slice(lines.start - 1, lines.end).join("\n");
  const after = rows.slice(lines.end).join("\n");
  return (
    <pre className="artifact-document artifact-text" tabIndex={0}>
      {lines.start > 1 ? `${before}\n` : ""}
      <mark ref={selectedRef}>{selected}</mark>
      {lines.end < rows.length ? `\n${after}` : ""}
    </pre>
  );
}

function ArtifactMarkdownTable({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="markdown-table-scroll" role="group" aria-label={t("Таблица")} tabIndex={0}>
      <table>{children}</table>
    </div>
  );
}

function ImageArtifact({ artifact, data }: { artifact: ArtifactDescriptor; data: ArrayBuffer }) {
  const source = useMemo(
    () => URL.createObjectURL(new Blob([data], { type: imageMimeType(artifact.path) })),
    [artifact.path, data],
  );
  useEffect(() => () => URL.revokeObjectURL(source), [source]);
  return <img className="artifact-image" src={source} alt={artifact.fileName} />;
}

function imageMimeType(path: string): string {
  const extension = path.split(".").at(-1)?.toLowerCase();
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  return `image/${extension || "png"}`;
}

function PdfArtifact({ data }: { data: ArrayBuffer }) {
  const { t } = useI18n();
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let current = true;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let loadedDocument: PDFDocumentProxy | null = null;
    void Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")])
      .then(async ([pdfjs, worker]) => {
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        loadingTask = pdfjs.getDocument({ data: data.slice(0) });
        loadedDocument = await loadingTask.promise;
        if (current) setDocument(loadedDocument);
      })
      .catch(() => {
        if (current) setError(true);
      });
    return () => {
      current = false;
      void loadedDocument?.cleanup();
      void loadingTask?.destroy();
    };
  }, [data]);

  if (error) {
    return (
      <ArtifactState>
        <strong>{t("Не удалось отобразить PDF")}</strong>
        <span>{t("Скачайте файл, чтобы открыть его в другом приложении.")}</span>
      </ArtifactState>
    );
  }
  if (!document) return <ArtifactState spinner>{t("Готовим страницы PDF…")}</ArtifactState>;
  return (
    <div className="artifact-pdf-pages">
      {Array.from({ length: document.numPages }, (_, index) => (
        <PdfPage document={document} pageNumber={index + 1} key={index + 1} />
      ))}
    </div>
  );
}

function PdfPage({ document, pageNumber }: { document: PDFDocumentProxy; pageNumber: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    let renderTask: { cancel(): void; promise: Promise<void> } | null = null;
    void document
      .getPage(pageNumber)
      .then(async (page) => {
        const canvas = canvasRef.current;
        if (!current || !canvas) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const cssScale = Math.min(1.35, 900 / baseViewport.width);
        const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: cssScale * pixelRatio });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / pixelRatio)}px`;
        canvas.style.height = `${Math.floor(viewport.height / pixelRatio)}px`;
        renderTask = page.render({ canvas, viewport });
        await renderTask.promise;
      })
      .catch((error: unknown) => {
        if (current && (error as { name?: string }).name !== "RenderingCancelledException") {
          setFailed(true);
        }
      });
    return () => {
      current = false;
      renderTask?.cancel();
    };
  }, [document, pageNumber]);

  return failed ? (
    <div className="artifact-pdf-page-error">{pageNumber}</div>
  ) : (
    <canvas className="artifact-pdf-page" ref={canvasRef} aria-label={`PDF ${pageNumber}`} />
  );
}
