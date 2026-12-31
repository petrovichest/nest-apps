import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, WorkerCatalogue } from "@codexnest/protocol";
import { I18nProvider } from "../i18n";
import { WorkersPage } from "./WorkersPage";

const connection = vi.hoisted(() => vi.fn());
vi.mock("../connection", () => ({ useConnection: connection }));

const projects: Project[] = [
  {
    id: "project-nest",
    displayName: "CodexNest",
    path: "/work/nest-apps",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  },
];

const catalogue: WorkerCatalogue = {
  common: [
    {
      id: "architect",
      name: "Архитектор работников",
      role: "Помогает создать работника",
      instructions: "",
      projectKey: null,
      settings: {},
      revision: 0,
    },
  ],
  projects: [
    {
      projectId: "project-nest",
      workers: [
        {
          id: "lead",
          name: "Тимлид",
          role: "Планирует работу",
          instructions: "",
          projectKey: "key-nest",
          coordinates: true,
          settings: {},
          revision: 1,
        },
      ],
    },
  ],
};

function setupConnection() {
  const workerCatalogue = vi.fn().mockResolvedValue(catalogue);
  connection.mockReturnValue({
    api: { workerCatalogue },
    state: { snapshot: { models: [] } },
  });
  return { workerCatalogue };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

describe("WorkersPage", () => {
  it.each([
    {
      language: "ru",
      heading: "Работники",
      processesLabel: "Процессы",
      navLabel: "Раздел работников",
      architectLabel: "Архитектор",
    },
    {
      language: "en",
      heading: "Workers",
      processesLabel: "Processes",
      navLabel: "Workers section",
      architectLabel: "Architect",
    },
  ] as const)(
    "renders a standard WorkspaceHeader without the Processes tab in $language",
    async ({ language, heading, processesLabel, navLabel, architectLabel }) => {
      localStorage.setItem("codexnest.uiLanguage", language);
      setupConnection();

      const { container } = render(
        <I18nProvider>
          <MemoryRouter initialEntries={["/workers"]}>
            <WorkersPage projects={projects} onOpenNavigation={vi.fn()} />
          </MemoryRouter>
        </I18nProvider>,
      );

      const h1 = screen.getByRole("heading", { level: 1, name: heading });
      expect(h1).toBeInTheDocument();
      expect(h1).not.toHaveClass("sr-only");
      expect(container.querySelector(".workspace-title-icon")).toHaveAttribute(
        "aria-hidden",
        "true",
      );
      expect(screen.queryByRole("link", { name: processesLabel })).not.toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: navLabel })).not.toBeInTheDocument();
      expect(container.querySelector(".workers-tabs")).not.toBeInTheDocument();

      expect(await screen.findByText(architectLabel)).toBeInTheDocument();
      expect(screen.getByText("Тимлид")).toBeInTheDocument();
    },
  );
});
