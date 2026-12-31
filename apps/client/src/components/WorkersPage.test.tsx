import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, WorkerCatalogue, WorkerProfile, WorkerProposal } from "@codexnest/protocol";
import { I18nProvider } from "../i18n";
import { readCachedWorkerCatalogue, writeCachedWorkerCatalogue } from "../worker-catalogue-cache";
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

function setupConnection(overrides?: {
  workerCatalogue?: (projectIds: string[]) => Promise<WorkerCatalogue>;
  moveWorker?: ReturnType<typeof vi.fn>;
  readWorker?: ReturnType<typeof vi.fn>;
  updateWorker?: ReturnType<typeof vi.fn>;
  readWorkerProposal?: ReturnType<typeof vi.fn>;
  approveWorkerProposal?: ReturnType<typeof vi.fn>;
  baseUrl?: string;
}) {
  const workerCatalogue =
    overrides?.workerCatalogue ??
    vi.fn<(projectIds: string[]) => Promise<WorkerCatalogue>>().mockResolvedValue(catalogue);
  const moveWorker = overrides?.moveWorker ?? vi.fn();
  const readWorker = overrides?.readWorker ?? vi.fn();
  const updateWorker = overrides?.updateWorker ?? vi.fn();
  const readWorkerProposal = overrides?.readWorkerProposal ?? vi.fn();
  const approveWorkerProposal = overrides?.approveWorkerProposal ?? vi.fn();
  const api = {
    ...(overrides?.baseUrl ? { settings: { baseUrl: overrides.baseUrl } } : {}),
    workerCatalogue,
    moveWorker,
    readWorker,
    updateWorker,
    readWorkerProposal,
    approveWorkerProposal,
  };
  connection.mockReturnValue({
    api,
    state: { snapshot: { models: [] } },
  });
  return {
    api,
    workerCatalogue,
    moveWorker,
    readWorker,
    updateWorker,
    readWorkerProposal,
    approveWorkerProposal,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  localStorage.setItem("codexnest.uiLanguage", "ru");
  sessionStorage.clear();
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

  it("renders immediately from cache without loading text and revalidates in the background", async () => {
    let resolveRevalidation!: (value: WorkerCatalogue) => void;
    const revalidation = new Promise<WorkerCatalogue>((resolve) => {
      resolveRevalidation = resolve;
    });
    const { api, workerCatalogue } = setupConnection({
      workerCatalogue: vi
        .fn<(projectIds: string[]) => Promise<WorkerCatalogue>>()
        .mockReturnValue(revalidation),
      baseUrl: "https://workers-cache.example",
    });
    writeCachedWorkerCatalogue(api, ["project-nest"], catalogue);

    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/workers"]}>
          <WorkersPage projects={projects} onOpenNavigation={vi.fn()} />
        </MemoryRouter>
      </I18nProvider>,
    );

    expect(screen.queryByText("Загружаем работников…")).not.toBeInTheDocument();
    expect(screen.getByText("Архитектор")).toBeInTheDocument();
    expect(screen.getByText("Тимлид")).toBeInTheDocument();
    expect(workerCatalogue).toHaveBeenCalledWith(["project-nest"]);

    const updated: WorkerCatalogue = {
      ...catalogue,
      projects: [
        {
          projectId: "project-nest",
          workers: [
            {
              ...catalogue.projects[0]!.workers[0]!,
              name: "Обновлённый Тимлид",
              revision: 2,
            },
          ],
        },
      ],
    };
    resolveRevalidation(updated);

    expect(await screen.findByText("Обновлённый Тимлид")).toBeInTheDocument();
    expect(readCachedWorkerCatalogue(api, ["project-nest"])).toEqual(updated);
  });

  it("keeps the cached grid visible when background revalidation fails", async () => {
    const { api } = setupConnection({
      workerCatalogue: vi
        .fn<(projectIds: string[]) => Promise<WorkerCatalogue>>()
        .mockRejectedValue(new Error("Temporary outage")),
      baseUrl: "https://workers-stale.example",
    });
    writeCachedWorkerCatalogue(api, ["project-nest"], catalogue);

    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/workers"]}>
          <WorkersPage projects={projects} onOpenNavigation={vi.fn()} />
        </MemoryRouter>
      </I18nProvider>,
    );

    expect(screen.getByText("Тимлид")).toBeInTheDocument();
    await waitFor(() => expect(api.workerCatalogue).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Тимлид")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("updates both state and cache after moveWorker", async () => {
    const secondWorker: WorkerProfile = {
      id: "frontend",
      name: "Фронтенд",
      role: "Делает интерфейс",
      instructions: "",
      projectKey: "key-nest",
      settings: {},
      revision: 1,
    };
    const lead = catalogue.projects[0]!.workers[0]!;
    const twoWorkersCatalogue: WorkerCatalogue = {
      ...catalogue,
      projects: [{ projectId: "project-nest", workers: [lead, secondWorker] }],
    };
    const reordered = [secondWorker, lead];
    const { api, moveWorker } = setupConnection({
      workerCatalogue: vi
        .fn<(projectIds: string[]) => Promise<WorkerCatalogue>>()
        .mockResolvedValue(twoWorkersCatalogue),
      moveWorker: vi.fn().mockResolvedValue(reordered),
      baseUrl: "https://workers-order.example",
    });
    writeCachedWorkerCatalogue(api, ["project-nest"], twoWorkersCatalogue);

    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/workers"]}>
          <WorkersPage projects={projects} onOpenNavigation={vi.fn()} />
        </MemoryRouter>
      </I18nProvider>,
    );

    const leadButton = screen.getByRole("button", { name: /^Тимлид/ });
    fireEvent.keyDown(leadButton, { key: "ArrowRight", altKey: true });

    await waitFor(() => expect(moveWorker).toHaveBeenCalledWith("project-nest", "lead", 1));
    await waitFor(() =>
      expect(readCachedWorkerCatalogue(api, ["project-nest"])?.projects[0]?.workers).toEqual(
        reordered,
      ),
    );
  });

  it("forces a fresh workerCatalogue fetch and updates the cache after WorkerSettings saves", async () => {
    const lead = catalogue.projects[0]!.workers[0]!;
    const renamed: WorkerProfile = { ...lead, name: "Главный тимлид", revision: 2 };
    const updatedCatalogue: WorkerCatalogue = {
      ...catalogue,
      projects: [{ projectId: "project-nest", workers: [renamed] }],
    };
    const workerCatalogue = vi
      .fn<(projectIds: string[]) => Promise<WorkerCatalogue>>()
      .mockResolvedValueOnce(catalogue)
      .mockResolvedValueOnce(updatedCatalogue);
    const readWorker = vi.fn().mockResolvedValue({
      profile: { ...lead, instructions: "Full instructions" },
      memory: [],
    });
    const updateWorker = vi.fn().mockResolvedValue(renamed);
    const { api } = setupConnection({
      workerCatalogue,
      readWorker,
      updateWorker,
      baseUrl: "https://workers-save.example",
    });

    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/workers"]}>
          <WorkersPage projects={projects} onOpenNavigation={vi.fn()} />
        </MemoryRouter>
      </I18nProvider>,
    );

    expect(await screen.findByText("Тимлид")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Настройки работника «Тимлид»" }));
    const saveButton = await screen.findByRole("button", { name: "Сохранить" });
    fireEvent.click(saveButton);

    await waitFor(() => expect(updateWorker).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Главный тимлид")).toBeInTheDocument();
    expect(workerCatalogue).toHaveBeenCalledTimes(2);
    expect(readCachedWorkerCatalogue(api, ["project-nest"])).toEqual(updatedCatalogue);
  });

  it("keeps the reordered cards when an earlier background revalidation resolves after moveWorker", async () => {
    const secondWorker: WorkerProfile = {
      id: "frontend",
      name: "Фронтенд",
      role: "Делает интерфейс",
      instructions: "",
      projectKey: "key-nest",
      settings: {},
      revision: 1,
    };
    const lead = catalogue.projects[0]!.workers[0]!;
    const initialOrder: WorkerCatalogue = {
      ...catalogue,
      projects: [{ projectId: "project-nest", workers: [lead, secondWorker] }],
    };
    const reordered = [secondWorker, lead];

    let resolveStaleRevalidation!: (value: WorkerCatalogue) => void;
    const staleRevalidation = new Promise<WorkerCatalogue>((resolve) => {
      resolveStaleRevalidation = resolve;
    });

    const { api, moveWorker } = setupConnection({
      workerCatalogue: vi
        .fn<(projectIds: string[]) => Promise<WorkerCatalogue>>()
        .mockReturnValue(staleRevalidation),
      moveWorker: vi.fn().mockResolvedValue(reordered),
      baseUrl: "https://workers-race.example",
    });
    writeCachedWorkerCatalogue(api, ["project-nest"], initialOrder);

    const { container } = render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/workers"]}>
          <WorkersPage projects={projects} onOpenNavigation={vi.fn()} />
        </MemoryRouter>
      </I18nProvider>,
    );

    const projectGridNames = () =>
      Array.from(
        container.querySelectorAll(
          '.workers-grid[data-project-id="project-nest"] .worker-tile > strong',
        ),
      ).map((element) => element.textContent);

    expect(projectGridNames()).toEqual(["Тимлид", "Фронтенд"]);

    const leadButton = screen.getByRole("button", { name: /^Тимлид/ });
    fireEvent.keyDown(leadButton, { key: "ArrowRight", altKey: true });

    await waitFor(() => expect(moveWorker).toHaveBeenCalledWith("project-nest", "lead", 1));
    await waitFor(() => expect(projectGridNames()).toEqual(["Фронтенд", "Тимлид"]));
    expect(readCachedWorkerCatalogue(api, ["project-nest"])?.projects[0]?.workers).toEqual(
      reordered,
    );

    await act(async () => {
      resolveStaleRevalidation(initialOrder);
      await staleRevalidation;
    });

    expect(projectGridNames()).toEqual(["Фронтенд", "Тимлид"]);
    expect(readCachedWorkerCatalogue(api, ["project-nest"])?.projects[0]?.workers).toEqual(
      reordered,
    );
  });

  it("forces a fresh workerCatalogue fetch and updates the cache after WorkerProposalDialog approves", async () => {
    const lead = catalogue.projects[0]!.workers[0]!;
    const createdWorker: WorkerProfile = {
      id: "qa",
      name: "Контролёр",
      role: "Проверяет качество",
      instructions: "",
      projectKey: "key-nest",
      settings: {},
      revision: 1,
    };
    const updatedCatalogue: WorkerCatalogue = {
      ...catalogue,
      projects: [{ projectId: "project-nest", workers: [lead, createdWorker] }],
    };
    const proposal: WorkerProposal = {
      id: "proposal-1",
      provider: "codex",
      projectId: "project-nest",
      projectName: "CodexNest",
      projectKey: "key-nest",
      name: "Контролёр",
      role: "Проверяет качество",
      instructions: "Проверяй изменения внимательно",
      settings: { collaborationMode: "default", model: "gpt-5" },
    };

    const workerCatalogue = vi
      .fn<(projectIds: string[]) => Promise<WorkerCatalogue>>()
      .mockResolvedValueOnce(catalogue)
      .mockResolvedValueOnce(updatedCatalogue);
    const readWorkerProposal = vi.fn().mockResolvedValue(proposal);
    const approveWorkerProposal = vi.fn().mockResolvedValue(createdWorker);
    const { api } = setupConnection({
      workerCatalogue,
      readWorkerProposal,
      approveWorkerProposal,
      baseUrl: "https://workers-proposal.example",
    });

    render(
      <I18nProvider>
        <MemoryRouter initialEntries={["/workers?proposal=proposal-1"]}>
          <WorkersPage projects={projects} onOpenNavigation={vi.fn()} />
        </MemoryRouter>
      </I18nProvider>,
    );

    const approveButton = await screen.findByRole("button", { name: "Создать работника" });
    fireEvent.click(approveButton);

    await waitFor(() => expect(approveWorkerProposal).toHaveBeenCalledWith("proposal-1"));
    expect(await screen.findByText("Контролёр")).toBeInTheDocument();
    expect(workerCatalogue).toHaveBeenCalledTimes(2);
    expect(readCachedWorkerCatalogue(api, ["project-nest"])).toEqual(updatedCatalogue);
  });
});
