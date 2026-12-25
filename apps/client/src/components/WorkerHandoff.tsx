import type { WorkerProcessSession } from "@codexnest/protocol";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { application } from "../application";
import { useI18n } from "../i18n";
import { workerProcessStatus, type WorkerHandoffEvent } from "../worker-handoff";
import { ArrowDownIcon, ChevronDownIcon, ChevronRightIcon } from "./Icons";
import { WorkerAvatar } from "./WorkerAvatar";

type RenderReply = (text: string) => ReactNode;

function firstLineFallback(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .find(Boolean) ?? "";
  return line
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[^\p{L}\p{N}_])__([^_]+)__(?=$|[^\p{L}\p{N}_])/gu, "$1$2")
    .replace(/(^|[^\p{L}\p{N}_])_([^_]+)_(?=$|[^\p{L}\p{N}_])/gu, "$1$2")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .trim();
}

function workerSessionUrl(session: WorkerProcessSession): string | null {
  const url =
    session.sessionUrl ||
    (session.threadId && session.provider === application.provider
      ? `/threads/${encodeURIComponent(session.threadId)}`
      : null);
  if (!url) return null;
  if ((url.startsWith("/") && !url.startsWith("//")) || /^https?:\/\//i.test(url)) return url;
  return null;
}

function WorkerStatus({ session }: { session: WorkerProcessSession }) {
  const { t } = useI18n();
  return (
    <span className="worker-handoff-status" data-status={session.status}>
      <span className="worker-handoff-dot" aria-hidden="true" />
      {t(session.status === "completed" ? "Завершено" : workerProcessStatus(session))}
    </span>
  );
}

function WorkerSessionLink({ session }: { session: WorkerProcessSession }) {
  const { t } = useI18n();
  const url = workerSessionUrl(session);
  if (!url) return null;
  const content = (
    <>
      {t("Открыть сессию")}
      <ChevronRightIcon aria-hidden="true" />
    </>
  );
  return url.startsWith("/") ? (
    <Link className="worker-handoff-link" to={url}>
      {content}
    </Link>
  ) : (
    <a className="worker-handoff-link" href={url}>
      {content}
    </a>
  );
}

function WorkerRequestCard({
  session,
  projectKey,
  renderReply,
  onReplyLayoutChange,
}: {
  session: WorkerProcessSession;
  projectKey: string | null;
  renderReply: RenderReply;
  onReplyLayoutChange: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    onReplyLayoutChange();
  }, [open, onReplyLayoutChange]);

  const description = (session.description ?? "").trim();
  const expectedResult = (session.expectedResult ?? "").trim();
  const hasSessionLink = workerSessionUrl(session) !== null;
  const hasBody = Boolean(description || expectedResult || hasSessionLink);
  const heading = session.title.trim() || firstLineFallback(description);

  return (
    <details
      className="worker-handoff-card"
      data-kind={session.kind}
      open={open}
      onToggle={(toggleEvent) => setOpen(toggleEvent.currentTarget.open)}
    >
      <summary>
        <WorkerAvatar id={session.workerId} projectKey={projectKey} />
        <span className="worker-handoff-label">
          {t(
            session.kind === "question" ? "Вопрос для «{{worker}}»" : "Поручение для «{{worker}}»",
            { worker: session.workerName },
          )}
        </span>
        <span className="worker-handoff-title">{heading}</span>
        <WorkerStatus session={session} />
        <ChevronDownIcon className="worker-handoff-chevron" aria-hidden="true" />
      </summary>
      {open && hasBody && (
        <div className="worker-handoff-body">
          {description && (
            <div className="message worker-handoff-markdown">{renderReply(description)}</div>
          )}
          {expectedResult && (
            <dl>
              <dt>{t("Ожидаемый результат")}</dt>
              <dd className="message worker-handoff-markdown">{renderReply(expectedResult)}</dd>
            </dl>
          )}
          <WorkerSessionLink session={session} />
        </div>
      )}
    </details>
  );
}

function WorkerReply({
  event,
  renderReply,
  onReplyLayoutChange,
}: {
  event: Extract<WorkerHandoffEvent, { type: "workerReply" }>;
  renderReply: RenderReply;
  onReplyLayoutChange: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const hasReport = Boolean(event.text.trim());
  const showingReport = hasReport && open;
  const wasShowingReport = useRef(false);
  useLayoutEffect(() => {
    if (wasShowingReport.current === showingReport) return;
    wasShowingReport.current = showingReport;
    onReplyLayoutChange();
  }, [showingReport, onReplyLayoutChange]);

  const label = t(
    event.status === "failed"
      ? "Ошибка в ответе от «{{worker}}»"
      : event.question
        ? "Ответ от «{{worker}}»"
        : "Результат от «{{worker}}»",
    { worker: event.workerName },
  );

  if (!hasReport) {
    return (
      <div className="worker-handoff-event">
        <ArrowDownIcon aria-hidden="true" />
        <div>
          <div className="worker-handoff-caption">{label}</div>
          <div className="worker-handoff-topic">{event.title}</div>
        </div>
      </div>
    );
  }

  return (
    <details
      className="worker-handoff-card worker-handoff-reply"
      data-status={event.status}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <ArrowDownIcon className="worker-handoff-reply-icon" aria-hidden="true" />
        <span className="worker-handoff-label">{label}</span>
        <span className="worker-handoff-title">{event.title}</span>
        <ChevronDownIcon className="worker-handoff-chevron" aria-hidden="true" />
      </summary>
      {open && <div className="message worker-handoff-report">{renderReply(event.text)}</div>}
    </details>
  );
}

export function WorkerHandoff({
  event,
  projectKey,
  renderReply,
  onReplyLayoutChange,
}: {
  event: WorkerHandoffEvent;
  projectKey: string | null;
  renderReply: RenderReply;
  onReplyLayoutChange: () => void;
}) {
  if (event.type === "workerReply") {
    return (
      <WorkerReply
        event={event}
        renderReply={renderReply}
        onReplyLayoutChange={onReplyLayoutChange}
      />
    );
  }

  return (
    <WorkerRequestCard
      session={event.session}
      projectKey={projectKey}
      renderReply={renderReply}
      onReplyLayoutChange={onReplyLayoutChange}
    />
  );
}
