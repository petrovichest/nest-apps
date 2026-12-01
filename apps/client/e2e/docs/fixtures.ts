import type { Page } from "@playwright/test";
import type {
  AppSnapshot,
  CodexAccountsStatus,
  KanbanBoard,
  ThreadDetail,
  WorkerCatalogue,
  WorkerProcess,
  WorkerProfile,
} from "@codexnest/protocol";

import { installVisualFixture, snapshot } from "../visual/fixtures";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const ORIGIN = "https://codexnest.visual";

export const report = `# Project search

Search is ready in Launchpad.

## What changed

- Find projects by name.
- Filter as you type.
- Clear the query in one tap.
- Keep search usable on mobile.

## Verification

| Check | Result |
| --- | --- |
| Search tests | 12 passed |
| Client build | Passed |
| Mobile layout | Checked |
| Keyboard access | Checked |

## Next step

Try searching for a project from your phone. The same search works on desktop.
`;

const titles: Record<string, string> = {
  "session-main": "Add project search",
  "session-active": "Improve keyboard navigation",
  "session-attention": "Choose search behavior",
  "session-queued": "Polish the empty state",
  "session-complete": "Write the getting started guide",
};

const codexAccountsStatus: CodexAccountsStatus = {
  cliVersion: "0.172.0",
  autoSwitch: true,
  warmLimits: true,
  currentAccountId: "acct-primary",
  accounts: [
    {
      id: "acct-primary",
      email: "alex@launchpad.dev",
      plan: "plus",
      authenticated: true,
      proxy: {
        enabled: true,
        protocol: "http",
        host: "eu-west.proxy.example",
        port: 3128,
        username: null,
        hasPassword: false,
        url: "http://eu-west.proxy.example:3128",
      },
      connectionError: null,
      rateLimits: {
        limits: {
          primary: {
            usedPercent: 22,
            windowDurationMins: 300,
            resetsAt: NOW + 3 * 3_600_000 + 15 * 60_000,
          },
          secondary: {
            usedPercent: 34,
            windowDurationMins: 10_080,
            resetsAt: NOW + 4 * 86_400_000,
          },
        },
        updatedAt: NOW - 120_000,
        refreshing: false,
        refreshError: false,
      },
    },
    {
      id: "acct-backup",
      email: "release-bot@launchpad.dev",
      plan: "pro",
      authenticated: true,
      proxy: {
        enabled: true,
        protocol: "socks5",
        host: "us-east.proxy.example",
        port: 1080,
        username: null,
        hasPassword: false,
        url: "socks5://us-east.proxy.example:1080",
      },
      connectionError: null,
      rateLimits: {
        limits: {
          primary: {
            usedPercent: 6,
            windowDurationMins: 300,
            resetsAt: NOW + 4 * 3_600_000 + 40 * 60_000,
          },
          secondary: {
            usedPercent: 14,
            windowDurationMins: 10_080,
            resetsAt: NOW + 6 * 86_400_000,
          },
        },
        updatedAt: NOW - 120_000,
        refreshing: false,
        refreshError: false,
      },
    },
  ],
};

const demoSnapshot: AppSnapshot = {
  ...snapshot,
  uiLanguage: "en",
  codexAccounts: codexAccountsStatus,
  projects: snapshot.projects.map((project, index) => ({
    ...project,
    displayName: index === 0 ? "Launchpad" : "Field Notes",
    path: index === 0 ? "/work/launchpad" : "/work/field-notes",
  })),
  threads: snapshot.threads
    .filter((thread) => thread.id in titles)
    .map((thread) => ({
      ...thread,
      title: titles[thread.id]!,
      preview: "Build a faster way to find your projects.",
      cwd: thread.projectId === "project-nest" ? "/work/launchpad" : "/work/field-notes",
      settings: { ...thread.settings, collaborationMode: "default" },
      codexSettings: { model: "gpt-5.6-codex", reasoningEffort: "high" },
      canAcceptDirectInput: true,
    })),
  attention: [
    {
      id: "search-choice",
      threadId: "session-attention",
      turnId: "turn-attention",
      itemId: null,
      createdAt: NOW - 120_000,
      kind: "userInput",
      autoResolutionMs: null,
      questions: [
        {
          id: "search-behavior",
          header: "Search",
          question: "When should the project list update?",
          isOther: true,
          isSecret: false,
          options: [
            { label: "As you type", description: "Filter instantly, with no extra tap." },
            { label: "On Enter", description: "Wait until the query is complete." },
          ],
        },
      ],
    },
  ],
  models: snapshot.models.map((model) => ({
    ...model,
    description: "Coding and project work",
    reasoningEfforts: model.reasoningEfforts.map((effort) => ({
      ...effort,
      description: effort.value === "high" ? "Thorough" : "Balanced",
    })),
  })),
};

const launchpadWorkers: WorkerProfile[] = [
  {
    id: "worker-lead",
    projectKey: "launchpad",
    name: "Team Lead",
    role: "Plans features, delegates tasks and coordinates reviews",
    instructions: "Split work into focused tasks and verify integration before release.",
    coordinates: true,
    settings: {
      codex: {
        collaborationMode: "default",
        model: "gpt-5.6-codex",
        reasoningEffort: "high",
      },
    },
    revision: 3,
  },
  {
    id: "worker-frontend",
    projectKey: "launchpad",
    name: "Frontend",
    role: "Builds responsive UI flows and checks desktop & mobile layouts",
    instructions: "Keep interactions keyboard-accessible and verify light and dark themes.",
    coordinates: false,
    settings: {
      codex: {
        collaborationMode: "default",
        model: "gpt-5.6-codex",
        reasoningEffort: "medium",
      },
    },
    revision: 2,
  },
  {
    id: "worker-backend",
    projectKey: "launchpad",
    name: "Backend",
    role: "Maintains API endpoints, search indexing and persistence",
    instructions: "Preserve protocol compatibility and add unit coverage for new routes.",
    coordinates: false,
    settings: {
      claude: {
        collaborationMode: "default",
        model: "claude-sonnet-4-6",
        reasoningEffort: "high",
      },
    },
    revision: 2,
  },
  {
    id: "worker-reviewer",
    projectKey: "launchpad",
    name: "QA Reviewer",
    role: "Verifies diffs, edge cases and responsive visual regressions",
    instructions: "Check accessibility, error handling and cross-viewport parity.",
    coordinates: false,
    settings: {
      gemini: {
        collaborationMode: "default",
        model: "gemini-3-pro",
        reasoningEffort: "high",
      },
    },
    revision: 1,
  },
];

const workerCatalogue: WorkerCatalogue = {
  common: [
    {
      id: "architect",
      projectKey: null,
      name: "Worker Architect",
      role: "Helps design new workers and permanent instructions",
      instructions: "",
      settings: {
        codex: {
          collaborationMode: "default",
          model: "gpt-5.6-codex",
          reasoningEffort: "high",
        },
      },
      revision: 0,
    },
  ],
  projects: [{ projectId: "project-nest", workers: launchpadWorkers }],
};

const workerProcesses: WorkerProcess[] = [
  {
    id: "proc-mobile",
    projectKey: "launchpad",
    projectName: "Launchpad",
    sessions: [
      {
        id: "proc-mobile",
        workerId: "worker-frontend",
        workerName: "Frontend",
        parentId: null,
        title: "Stream search results in mobile drawer",
        provider: "codex",
        threadId: "session-active",
        sessionUrl: "/threads/session-active",
        kind: "session",
        status: "running",
        waitingFor: [],
        createdAt: NOW - 600_000,
        updatedAt: NOW - 30_000,
      },
      {
        id: "proc-index",
        workerId: "worker-backend",
        workerName: "Backend",
        parentId: "proc-mobile",
        title: "Index workspace paths on daemon startup",
        provider: "claude",
        threadId: "session-backend",
        sessionUrl: "https://claudenest.visual/threads/session-backend",
        kind: "assignment",
        status: "completed",
        signal: "unseenCompletion",
        waitingFor: [],
        result: "Added in-memory project index with prefix matching and 14 passing unit tests.",
        createdAt: NOW - 540_000,
        updatedAt: NOW - 90_000,
      },
    ],
  },
  {
    id: "proc-backend-cache",
    projectKey: "launchpad",
    projectName: "Launchpad",
    sessions: [
      {
        id: "proc-backend-cache",
        workerId: "worker-backend",
        workerName: "Backend",
        parentId: null,
        title: "Persist selected board filters per project",
        provider: "claude",
        threadId: "session-backend-cache",
        sessionUrl: "https://claudenest.visual/threads/session-backend-cache",
        kind: "session",
        status: "running",
        waitingFor: [],
        createdAt: NOW - 480_000,
        updatedAt: NOW - 60_000,
      },
    ],
  },
  {
    id: "proc-search",
    projectKey: "launchpad",
    projectName: "Launchpad",
    sessions: [
      {
        id: "proc-search",
        workerId: "worker-lead",
        workerName: "Team Lead",
        parentId: null,
        title: "Ship instant project search",
        provider: "codex",
        threadId: "session-main",
        sessionUrl: "/threads/session-main",
        kind: "session",
        status: "waiting",
        waitingFor: ["proc-review"],
        createdAt: NOW - 1_200_000,
        updatedAt: NOW - 90_000,
      },
      {
        id: "proc-backend",
        workerId: "worker-backend",
        workerName: "Backend",
        parentId: "proc-search",
        title: "Index workspace paths on startup",
        provider: "claude",
        threadId: "session-backend",
        sessionUrl: "https://claudenest.visual/threads/session-backend",
        kind: "assignment",
        status: "completed",
        waitingFor: [],
        result: "Added in-memory project index with prefix matching and 14 passing unit tests.",
        createdAt: NOW - 1_100_000,
        updatedAt: NOW - 420_000,
      },
      {
        id: "proc-frontend",
        workerId: "worker-frontend",
        workerName: "Frontend",
        parentId: "proc-search",
        title: "Wire instant filter & mobile clear button",
        provider: "codex",
        threadId: "session-active",
        sessionUrl: "/threads/session-active",
        kind: "assignment",
        status: "completed",
        waitingFor: [],
        result: "Live search bar ships with keyboard navigation, empty state and 390px layout.",
        createdAt: NOW - 980_000,
        updatedAt: NOW - 240_000,
      },
      {
        id: "proc-review",
        workerId: "worker-reviewer",
        workerName: "QA Reviewer",
        parentId: "proc-search",
        title: "Should Escape clear the query or close search first?",
        provider: "gemini",
        threadId: "session-review",
        sessionUrl: "https://gemininest.visual/threads/session-review",
        kind: "question",
        status: "waiting",
        signal: "actionRequired",
        waitingFor: [],
        description:
          "Confirm whether Escape clears a non-empty query first before closing the drawer.",
        createdAt: NOW - 210_000,
        updatedAt: NOW - 45_000,
      },
    ],
  },
  {
    id: "proc-guide",
    projectKey: "field-notes",
    projectName: "Field Notes",
    sessions: [
      {
        id: "proc-guide",
        workerId: "worker-lead",
        workerName: "Team Lead",
        parentId: null,
        title: "Write the getting started guide",
        provider: "open",
        threadId: "session-complete",
        sessionUrl: "https://opennest.visual/threads/session-complete",
        kind: "session",
        status: "completed",
        waitingFor: [],
        createdAt: NOW - 3_600_000,
        updatedAt: NOW - 1_800_000,
      },
      {
        id: "proc-guide-review",
        workerId: "worker-reviewer",
        workerName: "QA Reviewer",
        parentId: "proc-guide",
        title: "Check links and CLI commands in guide",
        provider: "claude",
        threadId: "session-guide-review",
        sessionUrl: "https://claudenest.visual/threads/session-guide-review",
        kind: "assignment",
        status: "completed",
        waitingFor: [],
        result: "Verified every command snippet and desktop/mobile screenshot caption.",
        createdAt: NOW - 3_000_000,
        updatedAt: NOW - 1_900_000,
      },
    ],
  },
  {
    id: "proc-empty-state",
    projectKey: "launchpad",
    projectName: "Launchpad",
    sessions: [
      {
        id: "proc-empty-state",
        workerId: "worker-reviewer",
        workerName: "QA Reviewer",
        parentId: null,
        title: "Polish empty state and clear control",
        provider: "gemini",
        threadId: "session-empty-state",
        sessionUrl: "https://gemininest.visual/threads/session-empty-state",
        kind: "session",
        status: "completed",
        waitingFor: [],
        createdAt: NOW - 4_200_000,
        updatedAt: NOW - 2_100_000,
      },
    ],
  },
];

const launchpadBoard: KanbanBoard = {
  id: "board-launchpad",
  projectPath: "/work/launchpad",
  revision: 8,
  createdAt: NOW - 7 * 86_400_000,
  updatedAt: NOW - 120_000,
  stages: [
    { id: "todo", role: "todo", name: "To do", description: "" },
    { id: "working", role: "working", name: "In progress", description: "" },
    { id: "waiting", role: "waiting", name: "Waiting for answer", description: "" },
    { id: "ready", role: "ready", name: "Ready", description: "" },
    { id: "done", role: "done", name: "Published", description: "" },
  ],
  categories: [
    { id: "cat-frontend", name: "Frontend" },
    { id: "cat-ui", name: "UI" },
    { id: "cat-backend", name: "Backend" },
    { id: "cat-mobile", name: "Mobile" },
    { id: "cat-docs", name: "Docs" },
  ],
  cards: [
    {
      id: "card-shortcut",
      workerId: "worker-frontend",
      title: "Add keyboard shortcut to focus search",
      description: "Focus the project search field with Cmd/Ctrl+K and restore focus on Escape.",
      categoryId: "cat-frontend",
      stageId: "todo",
      classification: "ready",
      error: null,
      createdAt: NOW - 5_400_000,
      updatedAt: NOW - 3_600_000,
    },
    {
      id: "card-filters",
      workerId: "worker-backend",
      title: "Persist selected board filters per project",
      description:
        "Keep active category filters across page reloads without changing shared state.",
      categoryId: "cat-backend",
      stageId: "todo",
      classification: "ready",
      error: null,
      createdAt: NOW - 4_800_000,
      updatedAt: NOW - 3_200_000,
    },
    {
      id: "card-mobile-search",
      workerId: "worker-frontend",
      title: "Stream search results in mobile drawer",
      description: "Keep the filter input pinned above the project list on 390px viewports.",
      categoryId: "cat-mobile",
      stageId: "working",
      classification: "ready",
      error: null,
      createdAt: NOW - 3_600_000,
      updatedAt: NOW - 180_000,
    },
    {
      id: "card-index",
      workerId: "worker-backend",
      title: "Index workspace paths on daemon startup",
      description: "Preload project metadata so instant search responds without disk reads.",
      categoryId: "cat-backend",
      stageId: "working",
      classification: "ready",
      error: null,
      createdAt: NOW - 3_000_000,
      updatedAt: NOW - 240_000,
    },
    {
      id: "card-trigger",
      workerId: "worker-lead",
      title: "Choose project search filtering trigger",
      description: "Confirm whether the sidebar filters live while typing or only on Enter.",
      categoryId: "cat-ui",
      stageId: "waiting",
      classification: "ready",
      question: "Should the project list update as you type or wait for Enter?",
      error: null,
      createdAt: NOW - 2_400_000,
      updatedAt: NOW - 120_000,
    },
    {
      id: "card-empty",
      workerId: "worker-reviewer",
      title: "Polish empty state and clear control",
      description: "Verify zero-results copy, one-tap clear button and dark theme contrast.",
      categoryId: "cat-frontend",
      stageId: "ready",
      classification: "ready",
      error: null,
      createdAt: NOW - 7_200_000,
      updatedAt: NOW - 600_000,
    },
    {
      id: "card-guide",
      workerId: "worker-lead",
      title: "Update onboarding notes for search",
      description: "Document keyboard shortcuts and mobile drawer behavior.",
      categoryId: "cat-docs",
      stageId: "ready",
      classification: "ready",
      error: null,
      createdAt: NOW - 8_400_000,
      updatedAt: NOW - 900_000,
    },
    {
      id: "card-published-1",
      workerId: "worker-frontend",
      title: "Ship instant project search",
      description: "Live search across projects with 12 passing tests.",
      categoryId: "cat-frontend",
      stageId: "done",
      classification: "ready",
      error: null,
      doneAt: NOW - 3_600_000,
      createdAt: NOW - 86_400_000,
      updatedAt: NOW - 3_600_000,
    },
    {
      id: "card-published-2",
      workerId: "worker-backend",
      title: "Add workspace summary cache",
      description: "Cache project counts for fast reconnects.",
      categoryId: "cat-backend",
      stageId: "done",
      classification: "ready",
      error: null,
      doneAt: NOW - 7_200_000,
      createdAt: NOW - 90_000_000,
      updatedAt: NOW - 7_200_000,
    },
  ],
  runs: [
    {
      id: "run-mobile-search",
      workerId: "worker-frontend",
      kind: "execute",
      cardIds: ["card-mobile-search"],
      provider: "codex",
      threadId: "session-active",
      sessionUrl: "/threads/session-active",
      status: "running",
      error: null,
      createdAt: NOW - 900_000,
      updatedAt: NOW - 60_000,
    },
    {
      id: "run-index",
      workerId: "worker-backend",
      kind: "execute",
      cardIds: ["card-index"],
      provider: "claude",
      threadId: "session-backend",
      sessionUrl: "https://claudenest.visual/threads/session-backend",
      status: "running",
      error: null,
      createdAt: NOW - 840_000,
      updatedAt: NOW - 90_000,
    },
    {
      id: "run-trigger",
      workerId: "worker-lead",
      kind: "execute",
      cardIds: ["card-trigger"],
      provider: "codex",
      threadId: "session-attention",
      sessionUrl: "/threads/session-attention",
      status: "waiting",
      error: null,
      createdAt: NOW - 720_000,
      updatedAt: NOW - 120_000,
    },
    {
      id: "run-empty",
      workerId: "worker-reviewer",
      kind: "execute",
      cardIds: ["card-empty"],
      provider: "gemini",
      threadId: "session-review",
      sessionUrl: "https://gemininest.visual/threads/session-review",
      status: "completed",
      error: null,
      createdAt: NOW - 2_400_000,
      updatedAt: NOW - 600_000,
    },
    {
      id: "run-guide",
      workerId: "worker-lead",
      kind: "execute",
      cardIds: ["card-guide"],
      provider: "open",
      threadId: "session-complete",
      sessionUrl: "/threads/session-complete",
      status: "completed",
      error: null,
      createdAt: NOW - 3_000_000,
      updatedAt: NOW - 900_000,
    },
  ],
};

function summary(id: string) {
  return demoSnapshot.threads.find((thread) => thread.id === id)!;
}

const mainDetail: ThreadDetail = {
  summary: summary("session-main"),
  olderTurnsCursor: null,
  queuedMessages: [],
  draft: {
    input: "Add a keyboard shortcut to focus search.",
    images: [],
    annotations: [],
    goalMode: false,
    updatedAt: NOW - 60_000,
  },
  turns: [
    {
      id: "turn-main",
      status: "completed",
      startedAt: NOW - 780_000,
      completedAt: NOW - 600_000,
      durationMs: 180_000,
      progress: {
        startedAt: NOW - 780_000,
        explanation: "Project search is ready.",
        steps: [
          { step: "Add project filtering", status: "completed" },
          { step: "Check desktop and mobile", status: "completed" },
          { step: "Run tests and write the report", status: "completed" },
        ],
        filesChanged: 3,
        additions: 48,
        deletions: 7,
      },
      items: [
        {
          type: "userMessage",
          id: "search-request",
          status: "completed",
          text: "Add project search for desktop and mobile.",
          images: [],
          timestamp: NOW - 780_000,
          phase: null,
        },
        {
          type: "plan",
          id: "search-plan",
          status: "completed",
          text: "1. Filter projects as you type.\n2. Add clear and empty states.\n3. Check mobile and run tests.",
          images: [],
          timestamp: NOW - 740_000,
          phase: "commentary",
        },
        {
          type: "planChecklist",
          id: "search-progress",
          status: "completed",
          explanation: null,
          steps: [
            { step: "Search, clear button and empty state", status: "completed" },
            { step: "Mobile layout and keyboard access", status: "completed" },
          ],
          timestamp: NOW - 680_000,
          afterItemId: "search-plan",
        },
        {
          type: "command",
          id: "search-test",
          status: "completed",
          kind: "command",
          command: "npm test -- project-search",
          cwd: "/work/launchpad",
          output: "PASS  src/project-search.test.ts\nTests: 12 passed, 12 total\nDuration: 0.84s",
          exitCode: 0,
        },
        {
          type: "fileChange",
          id: "search-change",
          status: "completed",
          path: "src/project-search.ts",
          patch:
            "@@ -1,1 +1,5 @@\n-export const visibleProjects = projects;\n+export function filterProjects(projects, query) {\n+  const term = query.trim().toLowerCase();\n+  return projects.filter((project) =>\n+    project.name.toLowerCase().includes(term));\n+}",
        },
        {
          type: "agentMessage",
          id: "search-result",
          status: "completed",
          text: "Project search is ready on desktop and mobile. **All 12 tests pass.** See `project-search.md` for the report.",
          images: [],
          timestamp: NOW - 600_000,
          phase: "final_answer",
        },
      ],
    },
  ],
};

const answersDetail: ThreadDetail = {
  ...mainDetail,
  turns: mainDetail.turns.map((turn) => ({
    ...turn,
    items: [
      turn.items[0]!,
      {
        type: "userInputResponse",
        id: "search-decisions",
        status: "completed",
        timestamp: NOW - 720_000,
        afterItemId: "search-request",
        entries: [
          {
            header: "Search behavior",
            question: "When should the project list update while you enter a search?",
            answers: ["As you type (Recommended)"],
          },
          {
            header: "Mobile layout",
            question: "How should clearing a search work on a narrow screen?",
            answers: ["Keep a clear button next to the search field."],
          },
        ],
      },
      {
        type: "agentMessage",
        id: "search-decisions-result",
        status: "completed",
        text: "Search now filters as you type. The clear button stays beside the field on desktop and mobile.",
        images: [],
        timestamp: NOW - 600_000,
        phase: "final_answer",
      },
    ],
  })),
};

const attentionDetail: ThreadDetail = {
  summary: summary("session-attention"),
  olderTurnsCursor: null,
  draft: null,
  queuedMessages: [
    {
      id: "search-followup",
      threadId: "session-attention",
      text: "Also check the empty state on a narrow screen.",
      createdAt: NOW - 100_000,
      status: "queued",
    },
  ],
  turns: [
    {
      id: "turn-attention",
      status: "inProgress",
      startedAt: NOW - 240_000,
      completedAt: null,
      durationMs: null,
      progress: {
        startedAt: NOW - 240_000,
        explanation: "Waiting for your choice.",
        steps: [],
        filesChanged: 0,
        additions: 0,
        deletions: 0,
      },
      // Focus this scene on the complete question and queued follow-up.
      items: [],
    },
  ],
};

export async function installDocsFixture(
  page: Page,
  theme: "light" | "dark",
  scene: "conversation" | "activity" | "answers" = "conversation",
) {
  await installVisualFixture(page, { theme, language: "en", snapshot: demoSnapshot });
  await page.addInitScript((now) => {
    Date.now = () => now;
  }, NOW);
  // Keep documentation content separate from the visual regression fixtures.
  await page.route(`${ORIGIN}/api/v1/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const corsHeaders = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "Authorization, Content-Type",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    };
    const json = (body: unknown) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify(body),
      });
    if (route.request().method() === "OPTIONS") {
      return route.fulfill({ status: 204, headers: corsHeaders });
    }
    if (path === "/api/v1/settings/codex/accounts") {
      return json(codexAccountsStatus);
    }
    if (path === "/api/v1/skills") {
      return json({
        cwd: url.searchParams.get("cwd") ?? "/work/launchpad",
        skills: [],
        errors: [],
      });
    }
    if (path === "/api/v1/projects/project-nest/kanban") {
      return json(launchpadBoard);
    }
    if (path === "/api/v1/workers/catalog") {
      return json(workerCatalogue);
    }
    if (path === "/api/v1/workers/processes") {
      const processId = url.searchParams.get("processId");
      return json(
        processId ? workerProcesses.filter((process) => process.id === processId) : workerProcesses,
      );
    }
    if (path === "/api/v1/threads/session-main") {
      const detail = scene === "answers" ? answersDetail : mainDetail;
      return json({
        ...detail,
        turns: detail.turns.map((turn) => ({
          ...turn,
          // The activity scene keeps commands and patches in view without clipping a plan.
          items:
            scene === "activity"
              ? turn.items.filter((item) => item.type !== "plan" && item.type !== "planChecklist")
              : turn.items,
        })),
      });
    }
    if (path === "/api/v1/threads/session-attention") return json(attentionDetail);
    if (path.endsWith("/git-changes")) {
      return json({ state: "dirty", filesChanged: 3, additions: 48, deletions: 7 });
    }
    if (path.endsWith("/artifacts")) {
      return json({
        capability: "explicit",
        artifacts: [
          {
            id: "search-report",
            label: "Project search report",
            path: "/work/launchpad/reports/project-search.md",
            relativePath: "reports/project-search.md",
            fileName: "project-search.md",
            turnId: "turn-main",
            createdAt: NOW - 590_000,
          },
        ],
      });
    }
    if (path.endsWith("/downloads")) {
      return json({
        downloadUrl: "/downloads/project-search.md",
        expiresAt: NOW + 60_000,
        fileName: "project-search.md",
        size: new TextEncoder().encode(report).byteLength,
      });
    }
    return route.fallback();
  });
  await page.route(`${ORIGIN}/downloads/**`, (route) =>
    route.fulfill({ status: 200, contentType: "text/markdown; charset=utf-8", body: report }),
  );
}
