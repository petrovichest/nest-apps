import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerProcessSession } from "@codexnest/protocol";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { I18nProvider } from "../i18n";
import { WorkerHandoff } from "./WorkerHandoff";

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("codexnest.uiLanguage", "ru");
});

function makeSession(overrides: Partial<WorkerProcessSession> = {}): WorkerProcessSession {
  return {
    id: "proc-1",
    parentId: "parent-1",
    kind: "question",
    workerId: "worker-frontend",
    workerName: "Фронтенд",
    title: "Проверка карточек",
    description:
      "### Детали\n\nНужно проверить **рендер** и `WorkerHandoff.tsx`.\n\n- Пункт 1\n- Пункт 2",
    expectedResult: "Подтвердить **корректный** Markdown",
    provider: "codex",
    threadId: "thread-child-1",
    status: "running",
    waitingFor: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function renderMarkdown(text: string) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>;
}

describe("WorkerHandoff", () => {
  it("renders a worker_ask question as a collapsed card with avatar, status, and lazy Markdown body", () => {
    const renderReply = vi.fn(renderMarkdown);
    const onReplyLayoutChange = vi.fn();
    const session = makeSession({
      kind: "question",
      title: "",
      description:
        "### Вопрос по макету\n\nПодробный текст с **жирным** и `inline_code`.\n\n- Первый пункт\n- Второй пункт",
      expectedResult: "Уточнить `chat.css`",
      status: "completed",
    });

    const view = render(
      <I18nProvider>
        <MemoryRouter>
          <WorkerHandoff
            event={{ type: "workerRequest", id: "req-1", timestamp: 1, session }}
            projectKey="proj-1"
            renderReply={renderReply}
            onReplyLayoutChange={onReplyLayoutChange}
          />
        </MemoryRouter>
      </I18nProvider>,
    );

    const card = view.container.querySelector("details.worker-handoff-card") as HTMLDetailsElement;
    expect(card).not.toBeNull();
    expect(card.open).toBe(false);
    expect(card).toHaveAttribute("data-kind", "question");
    expect(card.querySelector(".worker-avatar")).not.toBeNull();
    expect(card.querySelector(".worker-handoff-label")).toHaveTextContent("Вопрос для «Фронтенд»");
    expect(card.querySelector(".worker-handoff-title")).toHaveTextContent("Вопрос по макету");
    expect(card.querySelector(".worker-handoff-status")).toHaveTextContent("Завершено");
    // Markdown body is rendered lazily only when expanded.
    expect(renderReply).not.toHaveBeenCalled();
    expect(card.querySelector(".worker-handoff-body")).toBeNull();

    // Expand card -> renders Markdown description, expectedResult, and session link.
    card.open = true;
    fireEvent(card, new Event("toggle"));
    expect(renderReply).toHaveBeenCalledTimes(2);
    expect(onReplyLayoutChange).toHaveBeenCalledTimes(1);

    const body = card.querySelector(".worker-handoff-body") as HTMLElement;
    expect(body).not.toBeNull();
    expect(body.querySelector("h3")).toHaveTextContent("Вопрос по макету");
    expect(body.querySelector("strong")).toHaveTextContent("жирным");
    expect(body.querySelector("code")).toHaveTextContent("inline_code");
    expect(body.querySelectorAll("li")).toHaveLength(2);
    expect(body.textContent).not.toContain("###");
    expect(body.textContent).not.toContain("**жирным**");
    expect(screen.getByText("Ожидаемый результат")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Открыть сессию" })).toHaveAttribute(
      "href",
      "/threads/thread-child-1",
    );

    // Collapse card -> unmounts body and notifies layout callback.
    card.open = false;
    fireEvent(card, new Event("toggle"));
    expect(card.querySelector(".worker-handoff-body")).toBeNull();
    expect(onReplyLayoutChange).toHaveBeenCalledTimes(2);
  });

  it("renders an assignment card with lazy Markdown for description and expectedResult", () => {
    const renderReply = vi.fn(renderMarkdown);
    const onReplyLayoutChange = vi.fn();
    const session = makeSession({
      kind: "assignment",
      title: "Доработка UI",
      description: "Проверь **контраст** и `tokens.css`.",
      expectedResult: "Готовый коммит с тестами `Vitest`",
      status: "running",
    });

    const view = render(
      <I18nProvider>
        <MemoryRouter>
          <WorkerHandoff
            event={{ type: "workerRequest", id: "req-2", timestamp: 2, session }}
            projectKey="proj-1"
            renderReply={renderReply}
            onReplyLayoutChange={onReplyLayoutChange}
          />
        </MemoryRouter>
      </I18nProvider>,
    );

    const card = view.container.querySelector("details.worker-handoff-card") as HTMLDetailsElement;
    expect(card).not.toBeNull();
    expect(card.open).toBe(false);
    expect(card.querySelector(".worker-handoff-label")).toHaveTextContent(
      "Поручение для «Фронтенд»",
    );
    expect(card.querySelector(".worker-handoff-title")).toHaveTextContent("Доработка UI");
    expect(card.querySelector(".worker-handoff-status")).toHaveTextContent("В работе");
    expect(renderReply).not.toHaveBeenCalled();

    card.open = true;
    fireEvent(card, new Event("toggle"));
    expect(renderReply).toHaveBeenCalledTimes(2);
    expect(onReplyLayoutChange).toHaveBeenCalledTimes(1);
    const body = card.querySelector(".worker-handoff-body") as HTMLElement;
    expect(body.querySelector("strong")).toHaveTextContent("контраст");
    expect(body.querySelectorAll("code")).toHaveLength(2);
  });

  it("localizes question and assignment handoff cards in EN", () => {
    localStorage.setItem("codexnest.uiLanguage", "en");
    const session = makeSession({
      kind: "question",
      title: "Check layout",
      status: "completed",
    });
    const view = render(
      <I18nProvider>
        <MemoryRouter>
          <WorkerHandoff
            event={{ type: "workerRequest", id: "req-en", timestamp: 3, session }}
            projectKey="proj-1"
            renderReply={renderMarkdown}
            onReplyLayoutChange={vi.fn()}
          />
        </MemoryRouter>
      </I18nProvider>,
    );
    const card = view.container.querySelector("details.worker-handoff-card") as HTMLDetailsElement;
    expect(card.querySelector(".worker-handoff-label")).toHaveTextContent("Question for Фронтенд");
    expect(card.querySelector(".worker-handoff-status")).toHaveTextContent("Completed");
  });
});
