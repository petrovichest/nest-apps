import { prepareAppReload, shouldReloadClient } from "./app-reload";
import { application } from "./application";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type TouchEvent as ReactTouchEvent,
  useCallback,
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  matchPath,
  Navigate,
  NavLink,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";

import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { isActiveFeedEligible, isFinishableThread } from "@codexnest/protocol";
import type {
  AppUpdateStatus,
  CodexRateLimitWindow,
  CodexRateLimitsResponse,
  MoveProjectRequest,
  Project,
  ThreadSummary,
  TranscriptionConfigResponse,
  TranscriptionTimingEstimate,
  UiLanguage,
} from "@codexnest/protocol";

import {
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
} from "./browser-notifications";
import type { ConnectionSettings } from "./storage";
import { copyText } from "./clipboard";
import { AttentionPanel } from "./components/AttentionPanel";
import { Dialog } from "./components/Dialog";
import { ThreadSearchDialog } from "./components/ThreadSearchDialog";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BrowserIcon,
  KanbanIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderIcon,
  GaugeIcon,
  GripVerticalIcon,
  MoreIcon,
  NewTaskIcon,
  PinIcon,
  PlusIcon,
  ScheduleIcon,
  SearchIcon,
  SlidersIcon,
  TeamIcon,
  TrashIcon,
  WorkerIcon,
} from "./components/Icons";
import { NewSession } from "./components/NewSession";
import { PendingForkPage } from "./components/PendingForkPage";
import { ProjectDialog } from "./components/ProjectDialog";
import { SidebarList } from "./components/SidebarList";
import { KanbanBoard } from "./components/KanbanBoard";
import {
  SettingsPage,
  type ProjectListDirection,
  type SidebarSide,
} from "./components/SettingsPage";
import { WorkspaceHeader } from "./components/WorkspaceHeader";
import { WorkersPage } from "./components/WorkersPage";
import { SchedulesPage } from "./components/SchedulesPage";
import { useConnection } from "./connection";
import { localizeKnownServerText, useI18n, type Translate } from "./i18n";
import { stopPushNotifications, usePushNotifications } from "./push";
import { groupedThreads } from "./state";
import { forkOperationsFromSnapshot, type ForkOperationSummary } from "./forks";
import { clearConnectionSettings } from "./storage";
import { threadStatusClasses } from "./thread-status";
import { useDrawerNavigation } from "./useDrawerNavigation";
import type { ThemeMode } from "./useTheme";
import { prefetchWorkerCatalogue } from "./worker-catalogue-cache";

const SIDEBAR_SIDE_KEY = `${application.storagePrefix}.sidebarSide`;
const SIDEBAR_WIDTH_KEY = `${application.storagePrefix}.sidebarWidth`;
const DEFAULT_SIDEBAR_WIDTH = 292;
const MIN_SIDEBAR_WIDTH = 240;
const MAX_SIDEBAR_WIDTH = 440;
const MIN_WORKSPACE_WIDTH = 420;
const DESKTOP_SIDEBAR_GUTTERS = 40;
const SIDEBAR_KEYBOARD_STEP = 10;
const PROJECT_LIST_DIRECTION_KEY = `${application.storagePrefix}.projectListDirection`;
const LAYOUT_DEFAULTS_VERSION_KEY = `${application.storagePrefix}.layoutDefaultsVersion`;
const LAYOUT_DEFAULTS_VERSION = "1";
const NOTIFICATION_PROMPT_DISMISSED_KEY = `${application.storagePrefix}.notificationPromptDismissed`;
const PROJECT_DRAG_START_DISTANCE = 6;
const PROJECT_LONG_PRESS_DELAY = 1_000;
const PROJECT_LONG_PRESS_MOVE_TOLERANCE = 10;
const PROJECT_DRAG_SCROLL_EDGE = 48;
const PROJECT_DRAG_SCROLL_SPEED = 12;
const THREAD_TITLE_SCROLL_PX_PER_SECOND = 45;
// Keep in sync with --thread-leave-duration in styles.css.
const THREAD_LEAVE_DURATION_MS = 900;
const PREVIOUS_SESSIONS_PAGE_SIZE = 15;
const SIDEBAR_TREE_STATE_KEY_PREFIX = `${application.storagePrefix}.sidebarTree.v1:`;
const LAST_THREAD_KEY_PREFIX = `${application.storagePrefix}.lastThread.v1:`;
const SESSION_LIST_MODE_KEY = `${application.storagePrefix}.sessionListMode`;
const BOARD_PROJECT_KEY = `${application.storagePrefix}.boardProject`;
const COLLAPSE_THOUGHTS_KEY = `${application.storagePrefix}.collapseThoughts`;

type SessionListMode = "projects" | "active";

type SidebarResizeGesture = {
  pointerId: number;
  startX: number;
  startWidth: number;
  startPreferredWidth: number;
  width: number;
};

type SidebarTreeState = {
  collapsedProjectIds: Set<string>;
  pinnedGroupCollapsed: boolean;
  /**
   * Open projects of the list. Until one is opened or folded the projects not folded in the
   * earlier sessions list are open.
   */
  boardOpenProjectIds: Set<string> | null;
};

type ActiveFeedRunningOrder = {
  serverBaseUrl: string;
  byParent: Map<string | null, string[]>;
};

type ProjectDragGesture = {
  active: boolean;
  clientY: number;
  direction: ProjectListDirection;
  displayProjectIds: string[];
  element: HTMLElement;
  frameId: number | null;
  holdTimerId: number | null;
  insertionIndex: number;
  pointerId: number;
  projectId: string;
  source: "handle" | "long-press";
  startX: number;
  startY: number;
  touchCleanup: (() => void) | null;
};

type ProjectDragView = {
  insertionIndex: number;
  projectId: string;
};

export function App({
  settings,
  onDisconnected,
  theme,
  onThemeChange,
}: {
  settings: ConnectionSettings;
  onDisconnected(): void;
  theme: ThemeMode;
  onThemeChange(value: string): void;
}) {
  const { api, state, reconnect } = useConnection();
  const { language, setLanguage, t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const pendingForkMatch = location.pathname.match(/^\/fork-operations\/([^/]+)\/?$/u);
  const pendingForkOperationId = pendingForkMatch?.[1]
    ? decodeURIComponent(pendingForkMatch[1])
    : null;
  const sessionWorkspace =
    location.pathname === "/new" ||
    /^\/threads\/[^/]+\/?$/.test(location.pathname) ||
    pendingForkOperationId !== null;
  const newSessionWorkspaceId = (location.state as { newSessionWorkspaceId?: unknown } | null)
    ?.newSessionWorkspaceId;
  const sessionWorkspaceKey =
    typeof newSessionWorkspaceId === "string"
      ? `new:${newSessionWorkspaceId}`
      : location.pathname === "/new"
        ? `new:direct:${location.search}`
        : pendingForkOperationId
          ? `fork:${pendingForkOperationId}`
          : `thread:${location.pathname}`;
  const [drawer, setDrawer] = useState(false);
  const [newProject, setNewProject] = useState(false);
  const [initialLayout] = useState(readLayoutPreferences);
  const [sidebarSide, setSidebarSide] = useState<SidebarSide>(initialLayout.sidebarSide);
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [projectListDirection, setProjectListDirection] = useState<ProjectListDirection>(
    initialLayout.projectListDirection,
  );
  const [collapseThoughts, setCollapseThoughts] = useState(
    () => localStorage.getItem(COLLAPSE_THOUGHTS_KEY) !== "expanded",
  );
  const handleCollapseThoughtsChange = useCallback((next: boolean) => {
    setCollapseThoughts(next);
    localStorage.setItem(COLLAPSE_THOUGHTS_KEY, next ? "collapsed" : "expanded");
  }, []);
  const [notificationPrompt, setNotificationPrompt] = useState(
    () =>
      getBrowserNotificationPermission() === "default" &&
      localStorage.getItem(NOTIFICATION_PROMPT_DISMISSED_KEY) !== "true",
  );
  const [notificationRequesting, setNotificationRequesting] = useState(false);
  const [notificationError, setNotificationError] = useState<string | null>(null);
  const [transcriptionConfig, setTranscriptionConfig] =
    useState<TranscriptionConfigResponse | null>(null);
  const updateTranscriptionTimingEstimate = useCallback(
    (timingEstimate: TranscriptionTimingEstimate) =>
      setTranscriptionConfig((current) => (current ? { ...current, timingEstimate } : current)),
    [],
  );
  const [transcriptionConfigError, setTranscriptionConfigError] = useState<string | null>(null);
  const [appUpdateStatus, setAppUpdateStatus] = useState<AppUpdateStatus | null>(null);
  const [installedApkVersion, setInstalledApkVersion] = useState<string | null>(null);
  const appUpdateCheckAttemptedRef = useRef(false);
  const clientReloadQueuedRef = useRef(false);
  const openDrawerAfterRootRedirectRef = useRef<string | null>(null);
  const emptyHomeDrawerOpenedRef = useRef(false);
  const {
    dragging: drawerDragging,
    frameRef,
    mobile: mobileDrawer,
    sidebarRef,
  } = useDrawerNavigation({
    open: drawer,
    routeKey: location.pathname,
    threadActive:
      /^\/threads\/[^/]+\/?$/.test(location.pathname) || pendingForkOperationId !== null,
    side: sidebarSide,
    setOpen: setDrawer,
    keepOpenRouteKeyRef: openDrawerAfterRootRedirectRef,
  });
  const { markManualNavigationIntent, pendingThreadChecked } = usePushNotifications(
    navigate,
    language,
    state.snapshot,
  );
  const openNavigation = useCallback(() => {
    if (mobileDrawer) setDrawer(true);
  }, [mobileDrawer]);
  const rootHome = location.pathname === "/";
  const snapshotReady = state.snapshot !== null;
  const activeThreadId =
    matchPath("/threads/:threadId", location.pathname)?.params.threadId ?? null;
  const activeThread = activeThreadId
    ? state.snapshot?.threads.find((thread) => thread.id === activeThreadId)
    : undefined;
  const homeTargetThreadId =
    rootHome && state.snapshot && pendingThreadChecked
      ? resolveHomeThreadId(state.snapshot.threads, settings.baseUrl)
      : null;
  const homeTargetPath = homeTargetThreadId
    ? `/threads/${encodeURIComponent(homeTargetThreadId)}`
    : null;

  useEffect(() => {
    if (!activeThread || activeThread.archived) return;
    if (mobileDrawer && drawer) return;
    storeText(lastThreadStorageKey(settings.baseUrl), activeThread.id);
  }, [activeThread, drawer, mobileDrawer, settings.baseUrl]);

  useEffect(() => {
    if (!rootHome || !mobileDrawer) {
      emptyHomeDrawerOpenedRef.current = false;
    }
    if (!rootHome || !snapshotReady || !pendingThreadChecked) return;
    if (homeTargetPath) {
      if (mobileDrawer) {
        openDrawerAfterRootRedirectRef.current = homeTargetPath;
        setDrawer(true);
      }
      navigate(homeTargetPath, { replace: true });
      return;
    }
    if (mobileDrawer && !emptyHomeDrawerOpenedRef.current) {
      emptyHomeDrawerOpenedRef.current = true;
      setDrawer(true);
    }
  }, [homeTargetPath, mobileDrawer, navigate, pendingThreadChecked, rootHome, snapshotReady]);
  const localizationRef = useRef({ language, t });
  localizationRef.current = { language, t };
  const acceptAppUpdateStatus = useCallback((next: AppUpdateStatus) => {
    setAppUpdateStatus((current) =>
      appUpdateStatusTimestamp(next) >= appUpdateStatusTimestamp(current) ? next : current,
    );
  }, []);

  useEffect(() => {
    if (!appUpdateStatus || appUpdateStatus.operation === "idle") return;
    const timer = window.setInterval(() => {
      void api
        .readAppSettings()
        .then(acceptAppUpdateStatus)
        .catch(() => undefined);
    }, 1_500);
    return () => window.clearInterval(timer);
  }, [api, acceptAppUpdateStatus, appUpdateStatus?.operation]);

  useEffect(() => {
    const compiledVersion = import.meta.env.VITE_APP_VERSION;
    if (
      !shouldReloadClient(appUpdateStatus, compiledVersion) ||
      new URL(api.settings.baseUrl).origin !== window.location.origin ||
      Capacitor.isNativePlatform() ||
      state.network !== "connected" ||
      clientReloadQueuedRef.current
    )
      return;
    clientReloadQueuedRef.current = true;
    void prepareAppReload()
      .then(() => window.location.reload())
      .catch(() => {
        window.alert(
          t(
            "Не удалось сохранить черновики перед загрузкой нового интерфейса. Сохраните ввод и обновите страницу.",
          ),
        );
      });
  }, [api.settings.baseUrl, appUpdateStatus, state.network, t]);

  useEffect(() => {
    const serverLanguage = state.snapshot?.uiLanguage;
    if (serverLanguage === "en" || serverLanguage === "ru") setLanguage(serverLanguage);
  }, [setLanguage, state.snapshot?.uiLanguage]);

  const workerProjectIdsKey = state.snapshot
    ? JSON.stringify(state.snapshot.projects.map(({ id }) => id))
    : null;

  useEffect(() => {
    if (state.network !== "connected" || workerProjectIdsKey === null) return;
    const projectIds = JSON.parse(workerProjectIdsKey) as string[];
    const run = () => {
      prefetchWorkerCatalogue(api, projectIds);
    };
    if (typeof window.requestIdleCallback === "function") {
      const idleId = window.requestIdleCallback(run);
      return () => {
        window.cancelIdleCallback?.(idleId);
      };
    }
    const timerId = window.setTimeout(run, 150);
    return () => {
      window.clearTimeout(timerId);
    };
  }, [api, state.network, workerProjectIdsKey]);

  useEffect(() => {
    if (
      !application.capabilities.appUpdates ||
      state.network !== "connected" ||
      !state.snapshot?.connection.syncedAt
    ) {
      return;
    }

    let active = true;
    const accept = (status: AppUpdateStatus) => {
      if (active) acceptAppUpdateStatus(status);
    };
    const timer = window.setTimeout(() => {
      if (!active) return;
      if (!appUpdateCheckAttemptedRef.current) {
        appUpdateCheckAttemptedRef.current = true;
        void api
          .checkAppUpdate()
          .then(accept)
          .catch(() =>
            api
              .readAppSettings()
              .then(accept)
              .catch(() => undefined),
          );
      } else {
        void api
          .readAppSettings()
          .then(accept)
          .catch(() => undefined);
      }
    }, 500);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [acceptAppUpdateStatus, api, state.network, state.snapshot?.connection.syncedAt]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let active = true;
    void CapacitorApp.getInfo()
      .then((info) => {
        if (active) setInstalledApkVersion(info.version);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    localStorage.setItem(SIDEBAR_SIDE_KEY, sidebarSide);
  }, [sidebarSide]);

  useEffect(() => {
    localStorage.setItem(PROJECT_LIST_DIRECTION_KEY, projectListDirection);
  }, [projectListDirection]);

  useEffect(() => {
    let cancelled = false;
    setTranscriptionConfigError(null);
    void api
      .readTranscriptionConfig()
      .then((config) => {
        if (cancelled) return;
        setTranscriptionConfig(config);
        localStorage.removeItem(`${application.storagePrefix}.transcriptionProvider`);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setTranscriptionConfig(null);
        const localization = localizationRef.current;
        setTranscriptionConfigError(
          caught instanceof Error
            ? (localizeKnownServerText(localization.language, caught.message) ?? caught.message)
            : localization.t("Не удалось загрузить конфигурацию"),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  async function enableBrowserNotifications() {
    setNotificationRequesting(true);
    setNotificationError(null);
    try {
      const permission = await requestBrowserNotificationPermission();
      if (permission === "granted" || permission === "denied") {
        setNotificationPrompt(false);
      } else {
        setNotificationError(t("Браузер не выдал разрешение. Попробуйте ещё раз."));
      }
    } catch {
      setNotificationError(t("Не удалось запросить разрешение у браузера"));
    } finally {
      setNotificationRequesting(false);
    }
  }

  function dismissNotificationPrompt() {
    localStorage.setItem(NOTIFICATION_PROMPT_DISMISSED_KEY, "true");
    setNotificationPrompt(false);
  }

  useEffect(() => {
    function closePopupsOutside(event: MouseEvent) {
      if (!(event.target instanceof Node)) return;
      // The path is fixed when the click starts, so a target that React has already replaced
      // (a button swapping its icon for a spinner) still counts as inside its popup.
      const path = event.composedPath();
      document
        .querySelectorAll<HTMLDetailsElement>("details[data-dismiss-on-outside-click][open]")
        .forEach((popup) => {
          if (!path.includes(popup)) popup.open = false;
        });
    }

    document.addEventListener("click", closePopupsOutside);
    return () => document.removeEventListener("click", closePopupsOutside);
  }, []);

  const snapshot = state.snapshot;
  const openingThreadWithoutSnapshot =
    !snapshot && /^\/threads\/[^/]+\/?$/u.test(location.pathname);
  const attention = snapshot?.attention ?? [];
  const updateAvailable =
    appUpdateStatus?.updateAvailable === true ||
    (appUpdateStatus?.supported === true &&
      isRollingVersion(appUpdateStatus.latestVersion) &&
      installedApkVersion !== null &&
      installedApkVersion !== appUpdateStatus.latestVersion);
  return (
    <div
      className={`app-frame${drawerDragging ? " drawer-dragging" : ""}`}
      data-sidebar-side={sidebarSide}
      data-claude-auth-required={
        (application.isClaude &&
          snapshot?.claudeAccounts?.accounts.some(
            (account) => account.email && !account.authenticated,
          )) ||
        (application.isGemini &&
          snapshot?.geminiAccounts?.accounts.some(
            (account) => account.email && !account.authenticated,
          )) ||
        undefined
      }
      ref={frameRef}
      style={{ "--sidebar-preferred-width": `${sidebarWidth}px` } as CSSProperties}
    >
      {settings.baseUrl.startsWith("http://") && window.self === window.top && (
        <div className="http-warning">
          {t("Небезопасное HTTP-подключение: данные доступны перехватчику в LAN.")}
        </div>
      )}
      <Sidebar
        key={settings.baseUrl}
        containerRef={sidebarRef}
        drawer={drawer}
        onManualNavigationIntent={markManualNavigationIntent}
        onClose={() => setDrawer(false)}
        onNewProject={() => setNewProject(true)}
        projectListDirection={projectListDirection}
        serverBaseUrl={settings.baseUrl}
        updateAvailable={updateAvailable}
      />
      <SidebarResizeHandle
        frameRef={frameRef}
        onWidthCommit={setSidebarWidth}
        preferredWidth={sidebarWidth}
        side={sidebarSide}
        sidebarRef={sidebarRef}
      />
      {(drawer || drawerDragging) && (
        <button
          className="drawer-backdrop"
          aria-label={t("Закрыть меню")}
          onClick={() => setDrawer(false)}
        />
      )}
      <main className="content">
        {state.error && (
          <div className="offline-banner">
            <span>
              {t("{{error}}. Серверные задачи продолжат выполняться.", {
                error: localizeKnownServerText(language, state.error) ?? state.error,
              })}
            </span>
            <button onClick={reconnect}>{t("Повторить")}</button>
          </div>
        )}
        {!snapshot && !openingThreadWithoutSnapshot ? (
          <div className="center-state">
            <div className="spinner" />
            <p className="working-text">{t("Получаем состояние Codex…")}</p>
          </div>
        ) : pendingForkOperationId ? (
          <PendingForkPage
            key={sessionWorkspaceKey}
            operationId={pendingForkOperationId}
            onOpenNavigation={openNavigation}
            onCloseNavigation={() => setDrawer(false)}
          />
        ) : sessionWorkspace ? (
          <NewSession
            key={sessionWorkspaceKey}
            collapseThoughts={collapseThoughts}
            navigationOpen={drawer}
            projects={snapshot?.projects ?? []}
            transcriptionProvider={activeTranscriptionProvider(transcriptionConfig)}
            transcriptionConfig={transcriptionConfig}
            onTranscriptionTimingEstimateChange={updateTranscriptionTimingEstimate}
            onOpenNavigation={openNavigation}
          />
        ) : (
          <Routes>
            <Route
              path="/workers"
              element={
                <WorkersPage
                  projects={snapshot?.projects ?? []}
                  onOpenNavigation={openNavigation}
                />
              }
            />
            <Route
              path="/workers/processes/:processId?"
              element={<Navigate to="/workers" replace />}
            />
            <Route
              path="/schedules"
              element={
                <SchedulesPage
                  projects={snapshot?.projects ?? []}
                  onOpenNavigation={openNavigation}
                />
              }
            />
            <Route
              path="/projects/:projectId/kanban"
              element={
                <KanbanBoard
                  projects={snapshot?.projects ?? []}
                  threads={snapshot?.threads ?? []}
                  transcriptionConfig={transcriptionConfig}
                  transcriptionProvider={activeTranscriptionProvider(transcriptionConfig)}
                  onOpenNavigation={openNavigation}
                />
              }
            />
            <Route
              path="/"
              element={
                <HomeRoute
                  mobile={mobileDrawer}
                  pendingThreadChecked={pendingThreadChecked}
                  redirecting={homeTargetPath !== null}
                  onOpenNavigation={openNavigation}
                />
              }
            />
            <Route
              path="/settings"
              element={
                <SettingsPage
                  onOpenNavigation={openNavigation}
                  onSwitchServer={() =>
                    void stopPushNotifications()
                      .catch(() => undefined)
                      .then(clearConnectionSettings)
                      .then(onDisconnected)
                  }
                  theme={theme}
                  onThemeChange={onThemeChange}
                  sidebarSide={sidebarSide}
                  onSidebarSideChange={setSidebarSide}
                  projectListDirection={projectListDirection}
                  onProjectListDirectionChange={setProjectListDirection}
                  collapseThoughts={collapseThoughts}
                  onCollapseThoughtsChange={handleCollapseThoughtsChange}
                  transcriptionConfig={transcriptionConfig}
                  transcriptionConfigError={transcriptionConfigError}
                  onTranscriptionConfigChange={setTranscriptionConfig}
                  initialAppUpdateStatus={appUpdateStatus}
                  onAppUpdateStatusChange={acceptAppUpdateStatus}
                />
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        )}
      </main>
      {attention.some((item) => !item.threadId) && (
        <div className="global-attention">
          <AttentionPanel
            requests={attention.filter((item) => !item.threadId)}
            transcriptionConfig={transcriptionConfig}
            transcriptionProvider={activeTranscriptionProvider(transcriptionConfig)}
            onTranscriptionTimingEstimateChange={updateTranscriptionTimingEstimate}
          />
        </div>
      )}
      {newProject && <ProjectDialog onClose={() => setNewProject(false)} />}
      {notificationPrompt && (
        <Dialog
          titleId="notification-permission-title"
          className="compact"
          closeOnBackdrop={false}
          closeOnEscape={false}
          onClose={dismissNotificationPrompt}
        >
          <div className="dialog-header">
            <div className="dialog-heading">
              <h2 id="notification-permission-title">{t("Разрешить уведомления?")}</h2>
              <p>{t("CodexNest сообщит, когда задача завершится или потребуется ваше решение.")}</p>
            </div>
          </div>
          {notificationError && (
            <div className="dialog-notice danger" role="alert">
              {notificationError}
            </div>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              disabled={notificationRequesting}
              onClick={dismissNotificationPrompt}
            >
              {t("Не сейчас")}
            </button>
            <button
              type="button"
              className="primary"
              disabled={notificationRequesting}
              onClick={() => void enableBrowserNotifications()}
            >
              {notificationRequesting ? (
                <span className="working-text working-text-strong">{t("Запрашиваем…")}</span>
              ) : (
                t("Разрешить уведомления")
              )}
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function readSidebarWidth(): number {
  const stored = localStorage.getItem(SIDEBAR_WIDTH_KEY);
  if (stored === null) return DEFAULT_SIDEBAR_WIDTH;
  const width = Number(stored);
  return Number.isInteger(width) && width >= MIN_SIDEBAR_WIDTH && width <= MAX_SIDEBAR_WIDTH
    ? width
    : DEFAULT_SIDEBAR_WIDTH;
}

function maxSidebarWidth(): number {
  return Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, window.innerWidth - MIN_WORKSPACE_WIDTH - DESKTOP_SIDEBAR_GUTTERS),
  );
}

function clampSidebarWidth(width: number): number {
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(maxSidebarWidth(), Math.round(width)));
}

function SidebarResizeHandle({
  frameRef,
  onWidthCommit,
  preferredWidth,
  side,
  sidebarRef,
}: {
  frameRef: RefObject<HTMLDivElement | null>;
  onWidthCommit(width: number): void;
  preferredWidth: number;
  side: SidebarSide;
  sidebarRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useI18n();
  const gestureRef = useRef<SidebarResizeGesture | null>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const [liveWidth, setLiveWidth] = useState(preferredWidth);
  const [maximumWidth, setMaximumWidth] = useState(maxSidebarWidth);

  useEffect(() => setLiveWidth(preferredWidth), [preferredWidth]);
  useEffect(() => {
    const update = () => setMaximumWidth(maxSidebarWidth());
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  function showWidth(width: number) {
    frameRef.current?.style.setProperty("--sidebar-preferred-width", `${width}px`);
    setLiveWidth(width);
  }

  function finishDrag(pointerId: number, commit: boolean) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== pointerId) return;
    gestureRef.current = null;
    if (commit && gesture.width !== gesture.startWidth) {
      onWidthCommit(gesture.width);
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(gesture.width));
    } else {
      showWidth(gesture.startPreferredWidth);
    }
    const handle = handleRef.current;
    if (handle?.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && gestureRef.current) {
      event.preventDefault();
      finishDrag(gestureRef.current.pointerId, false);
      return;
    }
    const step = side === "left" ? SIDEBAR_KEYBOARD_STEP : -SIDEBAR_KEYBOARD_STEP;
    const next =
      event.key === "ArrowRight"
        ? clampSidebarWidth(liveWidth + step)
        : event.key === "ArrowLeft"
          ? clampSidebarWidth(liveWidth - step)
          : event.key === "Home"
            ? MIN_SIDEBAR_WIDTH
            : event.key === "End"
              ? maxSidebarWidth()
              : null;
    if (next === null || gestureRef.current) return;
    event.preventDefault();
    showWidth(next);
    onWidthCommit(next);
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next));
  }

  return (
    <div
      aria-controls="sidebar-navigation"
      aria-label={t("Ширина боковой панели")}
      aria-orientation="vertical"
      aria-valuemax={maximumWidth}
      aria-valuemin={MIN_SIDEBAR_WIDTH}
      aria-valuenow={Math.min(liveWidth, maximumWidth)}
      className="sidebar-resize-handle"
      onKeyDown={onKeyDown}
      onLostPointerCapture={(event) => finishDrag(event.pointerId, false)}
      onPointerCancel={(event) => finishDrag(event.pointerId, false)}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || gestureRef.current) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        const startWidth =
          sidebarRef.current?.getBoundingClientRect().width || clampSidebarWidth(preferredWidth);
        gestureRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startWidth,
          startPreferredWidth: preferredWidth,
          width: startWidth,
        };
      }}
      onPointerMove={(event) => {
        const gesture = gestureRef.current;
        if (!gesture || gesture.pointerId !== event.pointerId) return;
        const delta = (event.clientX - gesture.startX) * (side === "left" ? 1 : -1);
        gesture.width = clampSidebarWidth(gesture.startWidth + delta);
        showWidth(gesture.width);
      }}
      onPointerUp={(event) => finishDrag(event.pointerId, true)}
      ref={handleRef}
      role="separator"
      tabIndex={0}
    />
  );
}

function activeTranscriptionProvider(
  config: TranscriptionConfigResponse | null,
): "local" | "openai" | null {
  return config?.provider && config.providers.includes(config.provider) ? config.provider : null;
}

function readLayoutPreferences(): {
  sidebarSide: SidebarSide;
  projectListDirection: ProjectListDirection;
} {
  if (localStorage.getItem(LAYOUT_DEFAULTS_VERSION_KEY) !== LAYOUT_DEFAULTS_VERSION) {
    localStorage.setItem(SIDEBAR_SIDE_KEY, "left");
    localStorage.setItem(PROJECT_LIST_DIRECTION_KEY, "top-down");
    localStorage.setItem(LAYOUT_DEFAULTS_VERSION_KEY, LAYOUT_DEFAULTS_VERSION);
  }
  return {
    sidebarSide: localStorage.getItem(SIDEBAR_SIDE_KEY) === "right" ? "right" : "left",
    projectListDirection:
      localStorage.getItem(PROJECT_LIST_DIRECTION_KEY) === "bottom-up" ? "bottom-up" : "top-down",
  };
}

function emptySidebarTreeState(): SidebarTreeState {
  return {
    collapsedProjectIds: new Set(),
    pinnedGroupCollapsed: false,
    boardOpenProjectIds: null,
  };
}

function readSessionListMode(): SessionListMode {
  try {
    return localStorage.getItem(SESSION_LIST_MODE_KEY) === "active" ? "active" : "projects";
  } catch {
    return "projects";
  }
}

function readStoredText(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storeText(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Without storage the choice lasts until the page is reloaded.
  }
}

function sidebarTreeStateStorageKey(serverBaseUrl: string): string {
  const normalizedBaseUrl = serverBaseUrl.replace(/\/+$/u, "");
  return `${SIDEBAR_TREE_STATE_KEY_PREFIX}${encodeURIComponent(normalizedBaseUrl)}`;
}

function lastThreadStorageKey(serverBaseUrl: string): string {
  const normalizedBaseUrl = serverBaseUrl.replace(/\/+$/u, "");
  return `${LAST_THREAD_KEY_PREFIX}${encodeURIComponent(normalizedBaseUrl)}`;
}

function resolveHomeThreadId(threads: ThreadSummary[], serverBaseUrl: string): string | null {
  const storedThreadId = readStoredText(lastThreadStorageKey(serverBaseUrl));
  if (storedThreadId) {
    const remembered = threads.find((thread) => thread.id === storedThreadId && !thread.archived);
    if (remembered) return remembered.id;
  }
  const { roots, childrenByParent } = sidebarThreadTree(threads);
  const latest = sortThreadBranchesByActivity(
    roots.filter((thread) => !thread.archived),
    childrenByParent,
  )[0];
  return latest?.id ?? null;
}

function readSidebarTreeState(serverBaseUrl: string): SidebarTreeState {
  try {
    const serialized = localStorage.getItem(sidebarTreeStateStorageKey(serverBaseUrl));
    if (!serialized) return emptySidebarTreeState();
    const parsed: unknown = JSON.parse(serialized);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return emptySidebarTreeState();
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1) return emptySidebarTreeState();
    const collapsedProjectIds = readStringSet(record.collapsedProjectIds);
    return collapsedProjectIds
      ? {
          collapsedProjectIds,
          pinnedGroupCollapsed: record.pinnedGroupCollapsed === true,
          boardOpenProjectIds: readStringSet(record.boardOpenProjectIds),
        }
      : emptySidebarTreeState();
  } catch {
    return emptySidebarTreeState();
  }
}

function readStringSet(value: unknown): Set<string> | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return null;
  return new Set(value);
}

function writeSidebarTreeState(serverBaseUrl: string, state: SidebarTreeState): void {
  try {
    localStorage.setItem(
      sidebarTreeStateStorageKey(serverBaseUrl),
      JSON.stringify({
        version: 1,
        collapsedProjectIds: [...state.collapsedProjectIds].sort(),
        pinnedGroupCollapsed: state.pinnedGroupCollapsed,
        boardOpenProjectIds: state.boardOpenProjectIds
          ? [...state.boardOpenProjectIds].sort()
          : undefined,
      }),
    );
  } catch {
    return;
  }
}

function pruneSidebarTreeState(state: SidebarTreeState, projectIds: Set<string>): SidebarTreeState {
  projectIds.add("ungrouped");
  const collapsedProjectIds = retainSidebarTreeEntries(state.collapsedProjectIds, projectIds);
  const boardOpenProjectIds =
    state.boardOpenProjectIds && retainSidebarTreeEntries(state.boardOpenProjectIds, projectIds);
  return collapsedProjectIds.size === state.collapsedProjectIds.size &&
    boardOpenProjectIds?.size === state.boardOpenProjectIds?.size
    ? state
    : { ...state, collapsedProjectIds, boardOpenProjectIds };
}

function retainSidebarTreeEntries(values: Set<string>, validIds: Set<string>): Set<string> {
  return new Set([...values].filter((id) => validIds.has(id)));
}

function HomeRoute({
  mobile,
  pendingThreadChecked,
  redirecting,
  onOpenNavigation,
}: {
  mobile: boolean;
  pendingThreadChecked: boolean;
  redirecting: boolean;
  onOpenNavigation(): void;
}) {
  const { t } = useI18n();
  if (!pendingThreadChecked || redirecting) return null;
  return (
    <div className="thread-workspace">
      <div className="conversation-pane">
        <WorkspaceHeader
          leadingIcon={<NewTaskIcon />}
          title={t("Нет открытых сессий")}
          onOpenNavigation={onOpenNavigation}
        />
        <div className="new-session-empty">
          <span className="new-session-glyph">
            <NewTaskIcon />
          </span>
          <h2>{t("Создайте сессию в проекте")}</h2>
          <p>{t("Откройте список проектов и нажмите + рядом с нужным проектом.")}</p>
          {mobile && (
            <button type="button" onClick={onOpenNavigation}>
              {t("Открыть проекты")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Sidebar({
  containerRef,
  drawer,
  onManualNavigationIntent,
  onClose,
  onNewProject,
  projectListDirection,
  serverBaseUrl,
  updateAvailable,
}: {
  containerRef: RefObject<HTMLElement | null>;
  drawer: boolean;
  onManualNavigationIntent(): void;
  onClose(): void;
  onNewProject(): void;
  projectListDirection: ProjectListDirection;
  serverBaseUrl: string;
  updateAvailable: boolean;
}) {
  const { api, state, dispatch } = useConnection();
  const { language, t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const [sidebarTree, setSidebarTree] = useState<SidebarTreeState>(() =>
    readSidebarTreeState(serverBaseUrl),
  );
  const [sessionListMode, setSessionListMode] = useState<SessionListMode>(readSessionListMode);
  const [storedBoardProject, setStoredBoardProject] = useState(() =>
    readStoredText(BOARD_PROJECT_KEY),
  );
  const [listResetKey, resetLists] = useReducer((value: number) => value + 1, 0);
  const [showPreviousActive, setShowPreviousActive] = useState(false);
  const [previousActiveLimit, setPreviousActiveLimit] = useState(PREVIOUS_SESSIONS_PAGE_SIZE);
  const [movingProjectId, setMovingProjectId] = useState<string | null>(null);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [projectDrag, setProjectDrag] = useState<ProjectDragView | null>(null);
  const [projectNotice, setProjectNotice] = useState<{
    projectId: string;
    kind: "success" | "error";
    message: string;
  } | null>(null);
  const projectDragRef = useRef<ProjectDragGesture | null>(null);
  const suppressedProjectToggleRef = useRef<string | null>(null);
  const suppressedProjectToggleTimerRef = useRef<number | undefined>(undefined);
  const noticeTimerRef = useRef<number | undefined>(undefined);
  const threadNavRef = useRef<HTMLElement>(null);
  const activeFeedRunningOrderRef = useRef<ActiveFeedRunningOrder>({
    serverBaseUrl,
    byParent: new Map(),
  });
  // Finished sessions stay in the Active list as they were until their exit animation ends.
  const leavingThreadsRef = useRef<
    Map<string, { thread: ThreadSummary; hasFinishableDescendants: boolean; subagentCount: number }>
  >(new Map());
  const previousFeedRef = useRef<ThreadSummary[]>([]);
  const previousActiveAncestorsRef = useRef<Set<string>>(new Set());
  const previousFinishableAncestorsRef = useRef<Set<string>>(new Set());
  const previousActiveChildCountRef = useRef<Map<string, number>>(new Map());
  const lastNonZeroActiveChildCountRef = useRef<Map<string, { count: number; updatedAt: number }>>(
    new Map(),
  );
  const pendingFinishableWhileUnreadRef = useRef<Map<string, number>>(new Map());
  const [, refreshLeavingThreads] = useReducer((count: number) => count + 1, 0);
  const releaseLeavingThread = useCallback((threadId: string) => {
    if (leavingThreadsRef.current.delete(threadId)) refreshLeavingThreads();
  }, []);
  const prefetchWorkers = useCallback(() => {
    if (state.network !== "connected" || !state.snapshot) return;
    prefetchWorkerCatalogue(
      api,
      state.snapshot.projects.map(({ id }) => id),
    );
  }, [api, state.network, state.snapshot]);
  const [legacyRateLimits, setLegacyRateLimits] = useState<CodexRateLimitsResponse | null>(null);
  const [legacyRateLimitsUpdatedAt, setLegacyRateLimitsUpdatedAt] = useState<number | null>(null);
  const [manualRateLimitsLoading, setManualRateLimitsLoading] = useState(false);
  const [manualRateLimitsError, setManualRateLimitsError] = useState(false);
  const supportsRateLimits =
    state.snapshot?.capabilities?.rateLimits ?? application.capabilities.rateLimits;
  const sharedRateLimits = state.snapshot?.codexRateLimits;
  const rateLimits = sharedRateLimits ? sharedRateLimits.limits : legacyRateLimits;
  const rateLimitsUpdatedAt = sharedRateLimits
    ? sharedRateLimits.updatedAt
    : legacyRateLimitsUpdatedAt;
  const rateLimitsLoading = manualRateLimitsLoading || sharedRateLimits?.refreshing === true;
  const rateLimitsError = manualRateLimitsError || sharedRateLimits?.refreshError === true;
  const [searchOpen, setSearchOpen] = useState(false);
  const rateLimitsGeneration = useRef(0);
  const rateLimitsRequestPending = useRef(false);
  useEffect(() => {
    rateLimitsGeneration.current++;
    rateLimitsRequestPending.current = false;
    setLegacyRateLimits(null);
    setLegacyRateLimitsUpdatedAt(null);
    setManualRateLimitsError(false);
    setManualRateLimitsLoading(false);
    return () => {
      rateLimitsGeneration.current++;
    };
  }, [api, state.snapshot?.instanceId]);
  useEffect(() => {
    setManualRateLimitsError(false);
  }, [sharedRateLimits]);
  if (activeFeedRunningOrderRef.current.serverBaseUrl !== serverBaseUrl) {
    activeFeedRunningOrderRef.current = { serverBaseUrl, byParent: new Map() };
    leavingThreadsRef.current.clear();
    previousFeedRef.current = [];
    previousActiveAncestorsRef.current = new Set();
    previousFinishableAncestorsRef.current = new Set();
    previousActiveChildCountRef.current.clear();
    lastNonZeroActiveChildCountRef.current.clear();
    pendingFinishableWhileUnreadRef.current.clear();
  }
  const snapshot = state.snapshot;
  const snapshotReady = snapshot !== null;
  const claudeAuthRequired =
    (application.isClaude &&
      snapshot?.claudeAccounts?.accounts.some(
        (account) => account.email && !account.authenticated,
      )) ||
    (application.isGemini &&
      snapshot?.geminiAccounts?.accounts.some(
        (account) => account.email && !account.authenticated,
      ));
  const allThreads = snapshot?.threads ?? [];
  const pendingForkSourceIds = new Set(
    forkOperationsFromSnapshot(snapshot)
      .filter((operation) => operation.status !== "ready")
      .map((operation) => operation.sourceThreadId),
  );
  const tree = sidebarThreadTree(allThreads);
  const { childrenByParent, teamParentByChild, teamStatusParentByChild, finishParentByChild } =
    tree;
  const threadRouteId = matchPath("/threads/:threadId", location.pathname)?.params.threadId;
  const team: SidebarTeamState = {
    activeAncestors: new Set(),
    nonFinishableActiveAncestors: new Set(),
    finishableAncestors: new Set(),
    selectedAncestors: new Set(),
    leadsWithRunningWork: new Set(),
    parentsByChild: teamParentByChild,
  };
  const allThreadsById = new Map(allThreads.map((thread) => [thread.id, thread]));
  for (const thread of allThreads) {
    const pendingFork = pendingForkSourceIds.has(thread.id);
    if (isActiveFeedEligible(thread) || pendingFork)
      addTeamAncestors(team.activeAncestors, teamParentByChild, thread.id);
    if (pendingFork || (isActiveFeedEligible(thread) && !isFinishableThread(thread)))
      addTeamAncestors(team.nonFinishableActiveAncestors, teamParentByChild, thread.id);
    if (isFinishableThread(thread))
      addTeamAncestors(team.finishableAncestors, finishParentByChild, thread.id);
    if (thread.state === "running")
      addTeamAncestors(team.leadsWithRunningWork, teamStatusParentByChild, thread.id);
  }
  // Keep a failed/interrupted unread parent finishable during the frame between child and parent
  // thread.upserted events so its action button does not unmount before leaving begins.
  const pendingFinishableWhileUnread = pendingFinishableWhileUnreadRef.current;
  for (const [threadId, updatedAt] of [...pendingFinishableWhileUnread.entries()]) {
    const thread = allThreadsById.get(threadId);
    if (
      !thread ||
      thread.archived ||
      !thread.unread ||
      thread.updatedAt !== updatedAt ||
      (thread.state !== "failed" && thread.state !== "interrupted")
    ) {
      pendingFinishableWhileUnread.delete(threadId);
      continue;
    }
    team.finishableAncestors.add(threadId);
  }
  for (const thread of allThreads) {
    if (
      !thread.archived &&
      thread.unread &&
      (thread.state === "failed" || thread.state === "interrupted") &&
      team.finishableAncestors.has(thread.id)
    ) {
      pendingFinishableWhileUnread.set(thread.id, thread.updatedAt);
    }
  }
  if (threadRouteId) addTeamAncestors(team.selectedAncestors, teamParentByChild, threadRouteId);

  const roots = sortThreadBranchesByActivity(tree.roots, childrenByParent);
  const activeRoots = pinnedThreadsFirst(roots.filter((thread) => !thread.archived));
  const archivedRoots = roots.filter((thread) => thread.archived);
  const dissolveFinished = sessionListMode === "active" && canAnimateThreadLeave();
  const leavingThreads = leavingThreadsRef.current;
  const activeRootsById = new Map(activeRoots.map((thread) => [thread.id, thread]));
  for (const threadId of [...leavingThreads.keys()]) {
    const live = activeRootsById.get(threadId);
    if (
      !dissolveFinished ||
      !live ||
      isActiveFeedEligible(live) ||
      team.activeAncestors.has(threadId)
    ) {
      leavingThreads.delete(threadId);
    }
  }
  const buildActiveFeed = () =>
    pinnedThreadsFirst(
      sortActiveFeedThreads(
        activeRoots
          .map((thread) => leavingThreads.get(thread.id)?.thread ?? thread)
          .filter(
            (thread) =>
              thread.pinned ||
              leavingThreads.has(thread.id) ||
              isActiveFeedEligible(thread) ||
              team.activeAncestors.has(thread.id) ||
              pendingForkSourceIds.has(thread.id),
          ),
        childrenByParent,
        null,
        activeFeedRunningOrderRef.current.byParent,
      ),
    );
  let activeFeedRoots = buildActiveFeed();
  if (dissolveFinished) {
    const listedIds = new Set(activeFeedRoots.map((thread) => thread.id));
    for (const previous of previousFeedRef.current) {
      const live = activeRootsById.get(previous.id);
      if (
        !listedIds.has(previous.id) &&
        (isActiveFeedEligible(previous) || previousActiveAncestorsRef.current.has(previous.id)) &&
        live &&
        (isFinishedThread(live) || (live.state === "idle" && !live.unread))
      ) {
        const previousChildCount = previousActiveChildCountRef.current.get(previous.id) ?? 0;
        const lastNonZeroChildCount = lastNonZeroActiveChildCountRef.current.get(previous.id);
        const leavingSubagentCount =
          previousChildCount > 0
            ? previousChildCount
            : previous.unread && lastNonZeroChildCount?.updatedAt === previous.updatedAt
              ? lastNonZeroChildCount.count
              : 0;
        leavingThreads.set(previous.id, {
          thread: previous,
          hasFinishableDescendants: previousFinishableAncestorsRef.current.has(previous.id),
          subagentCount: leavingSubagentCount,
        });
      }
    }
    if (leavingThreads.size) activeFeedRoots = buildActiveFeed();
  }
  // Rows already on their way out must not be detected as leaving again once released.
  const stableActiveFeedRoots = activeFeedRoots.filter((thread) => !leavingThreads.has(thread.id));
  const previousFeedRoots = activeRoots.filter(
    (thread) =>
      !thread.pinned &&
      !leavingThreads.has(thread.id) &&
      !isActiveFeedEligible(thread) &&
      !team.activeAncestors.has(thread.id) &&
      !pendingForkSourceIds.has(thread.id),
  );
  previousFeedRef.current = stableActiveFeedRoots;
  previousActiveAncestorsRef.current = new Set(team.activeAncestors);
  previousFinishableAncestorsRef.current = new Set(team.finishableAncestors);
  const nextActiveChildCounts = new Map<string, number>();
  const stableActiveFeedIds = new Set<string>();
  for (const thread of stableActiveFeedRoots) {
    stableActiveFeedIds.add(thread.id);
    const childCount = activeBranchChildren(thread.id, childrenByParent, team).length;
    nextActiveChildCounts.set(thread.id, childCount);
    if (childCount > 0 && thread.unread) {
      lastNonZeroActiveChildCountRef.current.set(thread.id, {
        count: childCount,
        updatedAt: thread.updatedAt,
      });
    } else if (
      !thread.unread ||
      lastNonZeroActiveChildCountRef.current.get(thread.id)?.updatedAt !== thread.updatedAt
    ) {
      lastNonZeroActiveChildCountRef.current.delete(thread.id);
    }
  }
  for (const threadId of [...lastNonZeroActiveChildCountRef.current.keys()]) {
    if (!stableActiveFeedIds.has(threadId)) {
      lastNonZeroActiveChildCountRef.current.delete(threadId);
    }
  }
  previousActiveChildCountRef.current = nextActiveChildCounts;
  const groups = groupedThreads(
    snapshot?.projects ?? [],
    sessionListMode === "projects"
      ? pinnedThreadsFirst(
          sortActiveFeedThreads(
            activeRoots,
            childrenByParent,
            null,
            activeFeedRunningOrderRef.current.byParent,
          ),
        )
      : activeRoots,
  );
  const orderedGroups = projectListDirection === "bottom-up" ? [...groups].reverse() : groups;
  const openGroups = (tree: SidebarTreeState) =>
    groups
      .map((group) => group.project?.id ?? "ungrouped")
      .filter((key) => !tree.collapsedProjectIds.has(key));
  const openProjectKeys = sidebarTree.boardOpenProjectIds ?? new Set(openGroups(sidebarTree));
  const pinnedFeedRoots = activeFeedRoots.filter((thread) => thread.pinned);
  const unpinnedFeedRoots = activeFeedRoots.filter((thread) => !thread.pinned);
  const pinnedGroupExpanded =
    sessionListMode === "active" && pinnedFeedRoots.length > 0 && !sidebarTree.pinnedGroupCollapsed;
  const pinnedGroupLabel = pinnedGroupExpanded
    ? t("Свернуть закрепленные ({{count}})", { count: pinnedFeedRoots.length })
    : t("Показать закрепленные ({{count}})", { count: pinnedFeedRoots.length });
  const projectNames = new Map(
    (snapshot?.projects ?? []).map((project) => [project.id, project.displayName]),
  );
  const displayedProjectIds = orderedGroups.flatMap((group) =>
    group.project ? [group.project.id] : [],
  );
  const projectOrderKey = snapshot?.projects.map((project) => project.id).join(":") ?? "";
  const projects = snapshot?.projects ?? [];
  const boardRoute = matchPath("/projects/:projectId/kanban", location.pathname);
  const newSessionProjectId =
    location.pathname === "/new" ? new URLSearchParams(location.search).get("projectId") : null;
  const knownProject = (id: string | null | undefined) =>
    id && projects.some((project) => project.id === id) ? id : undefined;
  const openBoardProjectId = knownProject(boardRoute?.params.projectId);
  const sessionProjectId = threadRouteId
    ? (
        allThreads.find((thread) => thread.id === threadRouteId) ??
        state.details[threadRouteId]?.summary
      )?.projectId
    : undefined;
  const boardProjectId =
    openBoardProjectId ??
    knownProject(sessionProjectId) ??
    knownProject(newSessionProjectId) ??
    knownProject(storedBoardProject) ??
    projects[0]?.id;

  useEffect(() => {
    if (!openBoardProjectId) return;
    storeText(BOARD_PROJECT_KEY, openBoardProjectId);
    setStoredBoardProject(openBoardProjectId);
  }, [openBoardProjectId]);

  useEffect(() => {
    setShowPreviousActive(false);
    setPreviousActiveLimit(PREVIOUS_SESSIONS_PAGE_SIZE);
  }, [serverBaseUrl]);

  useEffect(() => {
    setPreviousActiveLimit(PREVIOUS_SESSIONS_PAGE_SIZE);
  }, [listResetKey]);

  useEffect(() => {
    writeSidebarTreeState(serverBaseUrl, sidebarTree);
  }, [serverBaseUrl, sidebarTree]);

  useEffect(() => {
    try {
      localStorage.setItem(SESSION_LIST_MODE_KEY, sessionListMode);
    } catch {
      return;
    }
  }, [sessionListMode]);

  useEffect(() => {
    if (!snapshot) return;
    setSidebarTree((current) =>
      pruneSidebarTreeState(current, new Set(snapshot.projects.map((project) => project.id))),
    );
  }, [snapshot]);

  useEffect(() => {
    const foreground = () => {
      if (document.visibilityState === "visible") resetLists();
    };
    let disposed = false;
    let removeNativeListener: (() => Promise<void>) | undefined;
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener("appStateChange", ({ isActive }) => {
        if (isActive) resetLists();
      }).then((handle) => {
        if (disposed) void handle.remove();
        else removeNativeListener = () => handle.remove();
      });
    } else {
      document.addEventListener("visibilitychange", foreground);
    }
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", foreground);
      void removeNativeListener?.();
    };
  }, []);

  useEffect(() => {
    if (!snapshotReady) return;
    const navigation = threadNavRef.current;
    if (!navigation) return;
    navigation.scrollTop =
      sessionListMode === "projects" && projectListDirection === "bottom-up"
        ? navigation.scrollHeight
        : 0;
  }, [projectListDirection, sessionListMode, snapshotReady]);

  useEffect(() => {
    const navigation = threadNavRef.current;
    if (!navigation || !snapshotReady) return;

    const updateScrollFades = () => {
      const maxScroll = Math.max(0, navigation.scrollHeight - navigation.clientHeight);
      // Clamp elastic overscroll before calculating either edge.
      const scrollTop = Math.max(0, Math.min(maxScroll, navigation.scrollTop));
      const fadeSize = Math.min(28, navigation.clientHeight / 2);
      navigation.style.setProperty("--thread-nav-fade-top", `${Math.min(fadeSize, scrollTop)}px`);
      navigation.style.setProperty(
        "--thread-nav-fade-bottom",
        `${Math.min(fadeSize, maxScroll - scrollTop)}px`,
      );
    };

    updateScrollFades();
    navigation.addEventListener("scroll", updateScrollFades, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateScrollFades);
    observer?.observe(navigation);
    // Watch content as well: expanding groups and incoming sessions can change
    // the scroll extent without changing the navigation viewport.
    if (navigation.firstElementChild) observer?.observe(navigation.firstElementChild);
    return () => {
      navigation.removeEventListener("scroll", updateScrollFades);
      observer?.disconnect();
    };
  }, [projectListDirection, sessionListMode, snapshotReady]);

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== undefined) window.clearTimeout(noticeTimerRef.current);
      if (suppressedProjectToggleTimerRef.current !== undefined) {
        window.clearTimeout(suppressedProjectToggleTimerRef.current);
      }
      const gesture = projectDragRef.current;
      if (gesture) releaseProjectDragResources(gesture);
      projectDragRef.current = null;
    },
    [],
  );

  useEffect(() => {
    function cancelWithEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      const gesture = projectDragRef.current;
      if (!gesture) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      clearProjectDragGesture(gesture);
    }

    window.addEventListener("keydown", cancelWithEscape, true);
    return () => window.removeEventListener("keydown", cancelWithEscape, true);
  }, []);

  useEffect(() => {
    const gesture = projectDragRef.current;
    if (!gesture) return;
    clearProjectDragGesture(gesture);
  }, [projectOrderKey]);

  function toggleProject(key: string) {
    setSidebarTree((current) => {
      const open = new Set(current.boardOpenProjectIds ?? openGroups(current));
      if (!open.delete(key)) open.add(key);
      return { ...current, boardOpenProjectIds: open };
    });
  }

  function toggleProjectFromClick(projectId: string, key: string) {
    if (suppressedProjectToggleRef.current === projectId) {
      suppressedProjectToggleRef.current = null;
      if (suppressedProjectToggleTimerRef.current !== undefined) {
        window.clearTimeout(suppressedProjectToggleTimerRef.current);
        suppressedProjectToggleTimerRef.current = undefined;
      }
      return;
    }
    toggleProject(key);
  }

  function suppressProjectToggleClick(projectId: string) {
    if (suppressedProjectToggleTimerRef.current !== undefined) {
      window.clearTimeout(suppressedProjectToggleTimerRef.current);
    }
    suppressedProjectToggleRef.current = projectId;
    suppressedProjectToggleTimerRef.current = window.setTimeout(() => {
      suppressedProjectToggleRef.current = null;
      suppressedProjectToggleTimerRef.current = undefined;
    }, 0);
  }

  function renderActiveThread(thread: ThreadSummary) {
    const leavingEntry = leavingThreadsRef.current.get(thread.id);
    const rowDissolvesOnFinish =
      dissolveFinished &&
      !thread.pinned &&
      thread.queuedMessageCount === 0 &&
      !pendingForkSourceIds.has(thread.id) &&
      !team.nonFinishableActiveAncestors.has(thread.id);
    return (
      <ActiveThreadBranch
        onNewSession={openNewSession}
        thread={thread}
        childrenByParent={childrenByParent}
        team={team}
        key={thread.id}
        onNavigate={onClose}
        runningOrderByParent={activeFeedRunningOrderRef.current.byParent}
        leaving={leavingEntry !== undefined}
        leavingHasFinishableDescendants={leavingEntry?.hasFinishableDescendants ?? false}
        leavingSubagentCount={leavingEntry?.subagentCount ?? 0}
        dissolveOnFinish={rowDissolvesOnFinish}
        onLeft={releaseLeavingThread}
        projectLabel={
          (thread.projectId ? projectNames.get(thread.projectId) : null) ?? t("Без проекта")
        }
      />
    );
  }

  function renderPreviousThread(thread: ThreadSummary) {
    return (
      <ThreadBranch
        key={thread.id}
        listResetKey={listResetKey}
        onNavigate={onClose}
        onNewSession={openNewSession}
        projectLabel={
          (thread.projectId ? projectNames.get(thread.projectId) : null) ?? t("Без проекта")
        }
        thread={thread}
        childrenByParent={childrenByParent}
        team={team}
      />
    );
  }

  function showProjectNotice(
    projectId: string,
    kind: "success" | "error",
    message: string,
    temporary = false,
  ) {
    if (noticeTimerRef.current !== undefined) window.clearTimeout(noticeTimerRef.current);
    setProjectNotice({ projectId, kind, message });
    if (temporary) {
      noticeTimerRef.current = window.setTimeout(() => setProjectNotice(null), 2_000);
    }
  }

  async function copyProjectPath(projectId: string, path: string, menu: HTMLDetailsElement | null) {
    try {
      await copyText(path);
      menu?.removeAttribute("open");
      showProjectNotice(projectId, "success", t("Путь скопирован"), true);
    } catch {
      showProjectNotice(projectId, "error", t("Не удалось скопировать путь"));
    }
  }

  async function moveProject(
    projectId: string,
    move: MoveProjectRequest,
    menu: HTMLDetailsElement | null,
  ) {
    if (movingProjectId || deletingProjectId) return;
    setMovingProjectId(projectId);
    setProjectNotice(null);
    try {
      await api.moveProject(projectId, move);
      menu?.removeAttribute("open");
    } catch (caught) {
      showProjectNotice(
        projectId,
        "error",
        caught instanceof Error
          ? (localizeKnownServerText(language, caught.message) ?? caught.message)
          : t("Не удалось изменить порядок проектов"),
      );
    } finally {
      setMovingProjectId(null);
    }
  }

  async function deleteProject(
    project: Project,
    projectThreads: ThreadSummary[],
    menu: HTMLDetailsElement | null,
  ) {
    if (deletingProjectId) return;
    if (
      projectThreads.some(
        (thread) =>
          thread.state === "running" ||
          thread.state === "queued" ||
          thread.state === "needsAttention" ||
          thread.queuedMessageCount > 0,
      )
    ) {
      menu?.removeAttribute("open");
      showProjectNotice(
        project.id,
        "error",
        t(
          "Нельзя удалить проект, пока его сессии выполняются, ждут решения или содержат сообщения в очереди",
        ),
      );
      return;
    }
    if (
      !window.confirm(
        t(
          "Удалить проект «{{project}}» из Codex Nest? Проект и его сессии исчезнут из приложения, но папка и история сохранятся.",
          { project: project.displayName },
        ),
      )
    ) {
      return;
    }
    setDeletingProjectId(project.id);
    setProjectNotice(null);
    try {
      await api.deleteProject(project.id);
      menu?.removeAttribute("open");
      dispatch({
        type: "project.remove",
        projectId: project.id,
        threadIds: projectThreads.map((thread) => thread.id),
      });
      if (
        projectThreads.some(
          (thread) => location.pathname === `/threads/${encodeURIComponent(thread.id)}`,
        )
      ) {
        onClose();
        navigate("/", { replace: true });
      }
    } catch (caught) {
      showProjectNotice(
        project.id,
        "error",
        caught instanceof Error
          ? (localizeKnownServerText(language, caught.message) ?? caught.message)
          : t("Не удалось удалить проект"),
      );
    } finally {
      setDeletingProjectId(null);
    }
  }

  function projectInsertionIndex(gesture: ProjectDragGesture): number {
    const navigation = threadNavRef.current;
    if (!navigation) return gesture.insertionIndex;
    const groups = Array.from(
      navigation.querySelectorAll<HTMLElement>(".project-group[data-project-id]"),
    ).filter((group) => group.dataset.projectId !== gesture.projectId);
    const insertionIndex = groups.findIndex((group) => {
      const header = group.querySelector<HTMLElement>(".project-title");
      if (!header) return false;
      const bounds = header.getBoundingClientRect();
      return gesture.clientY < bounds.top + bounds.height / 2;
    });
    return insertionIndex < 0 ? groups.length : insertionIndex;
  }

  function updateProjectDragTarget(gesture: ProjectDragGesture) {
    const insertionIndex = projectInsertionIndex(gesture);
    if (insertionIndex === gesture.insertionIndex) return;
    gesture.insertionIndex = insertionIndex;
    setProjectDrag({ projectId: gesture.projectId, insertionIndex });
  }

  function scheduleProjectDragFrame(gesture: ProjectDragGesture) {
    if (gesture.frameId !== null) return;
    gesture.frameId = window.requestAnimationFrame(() => {
      gesture.frameId = null;
      if (projectDragRef.current !== gesture || !gesture.active) return;
      updateProjectDragTarget(gesture);

      const navigation = threadNavRef.current;
      if (!navigation) return;
      const bounds = navigation.getBoundingClientRect();
      if (bounds.height <= 0) return;
      const topPressure = Math.max(
        0,
        Math.min(
          1,
          (bounds.top + PROJECT_DRAG_SCROLL_EDGE - gesture.clientY) / PROJECT_DRAG_SCROLL_EDGE,
        ),
      );
      const bottomPressure = Math.max(
        0,
        Math.min(
          1,
          (gesture.clientY - (bounds.bottom - PROJECT_DRAG_SCROLL_EDGE)) / PROJECT_DRAG_SCROLL_EDGE,
        ),
      );
      const scrollDelta = Math.round(PROJECT_DRAG_SCROLL_SPEED * (bottomPressure - topPressure));
      if (!scrollDelta) return;
      const previousScrollTop = navigation.scrollTop;
      navigation.scrollTop += scrollDelta;
      if (navigation.scrollTop === previousScrollTop) return;
      updateProjectDragTarget(gesture);
      scheduleProjectDragFrame(gesture);
    });
  }

  function beginProjectDrag(event: ReactPointerEvent<HTMLElement>, projectId: string) {
    if (
      movingProjectId ||
      deletingProjectId ||
      projectDragRef.current ||
      !event.isPrimary ||
      event.button !== 0
    ) {
      return;
    }
    const displayIndex = displayedProjectIds.indexOf(projectId);
    if (displayIndex < 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    projectDragRef.current = {
      active: false,
      clientY: event.clientY,
      direction: projectListDirection,
      displayProjectIds: displayedProjectIds,
      element: event.currentTarget,
      frameId: null,
      holdTimerId: null,
      insertionIndex: displayIndex,
      pointerId: event.pointerId,
      projectId,
      source: "handle",
      startX: event.clientX,
      startY: event.clientY,
      touchCleanup: null,
    };
    setProjectNotice(null);
  }

  function moveProjectDrag(event: ReactPointerEvent<HTMLElement>) {
    const gesture = projectDragRef.current;
    if (!gesture || gesture.source !== "handle" || gesture.pointerId !== event.pointerId) {
      return;
    }
    gesture.clientY = event.clientY;
    if (!gesture.active) {
      const distance = Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY);
      if (distance < PROJECT_DRAG_START_DISTANCE) return;
      gesture.active = true;
      setProjectDrag({
        projectId: gesture.projectId,
        insertionIndex: gesture.insertionIndex,
      });
    }
    event.preventDefault();
    updateProjectDragTarget(gesture);
    scheduleProjectDragFrame(gesture);
  }

  function releaseProjectDragResources(gesture: ProjectDragGesture) {
    if (gesture.holdTimerId !== null) {
      window.clearTimeout(gesture.holdTimerId);
      gesture.holdTimerId = null;
    }
    if (gesture.frameId !== null) window.cancelAnimationFrame(gesture.frameId);
    gesture.frameId = null;
    gesture.touchCleanup?.();
    gesture.touchCleanup = null;
    if (gesture.source === "handle" && gesture.element.hasPointerCapture?.(gesture.pointerId)) {
      gesture.element.releasePointerCapture(gesture.pointerId);
    }
  }

  function clearProjectDragGesture(gesture: ProjectDragGesture) {
    if (projectDragRef.current !== gesture) return null;
    projectDragRef.current = null;
    releaseProjectDragResources(gesture);
    setProjectDrag(null);
    return gesture;
  }

  function cancelProjectDrag(event: ReactPointerEvent<HTMLElement>) {
    const gesture = projectDragRef.current;
    if (gesture?.source === "handle" && gesture.pointerId === event.pointerId) {
      clearProjectDragGesture(gesture);
    }
  }

  function finishProjectDrag(event: ReactPointerEvent<HTMLElement>) {
    const gesture = projectDragRef.current;
    if (!gesture || gesture.source !== "handle" || gesture.pointerId !== event.pointerId) {
      return;
    }
    completeProjectDrag(gesture);
  }

  function completeProjectDrag(gesture: ProjectDragGesture) {
    if (!clearProjectDragGesture(gesture)?.active) return;
    const remainingIds = gesture.displayProjectIds.filter((id) => id !== gesture.projectId);
    const desiredDisplayIds = [...remainingIds];
    desiredDisplayIds.splice(gesture.insertionIndex, 0, gesture.projectId);
    if (desiredDisplayIds.every((id, index) => id === gesture.displayProjectIds[index])) return;
    const desiredServerIds =
      gesture.direction === "bottom-up" ? [...desiredDisplayIds].reverse() : desiredDisplayIds;
    const targetIndex = desiredServerIds.indexOf(gesture.projectId);
    if (targetIndex < 0) return;
    void moveProject(gesture.projectId, { targetIndex }, null);
  }

  function beginProjectLongPress(event: ReactTouchEvent<HTMLElement>, projectId: string) {
    if (
      movingProjectId ||
      deletingProjectId ||
      projectDragRef.current ||
      event.touches.length !== 1
    ) {
      return;
    }
    const displayIndex = displayedProjectIds.indexOf(projectId);
    const touch = event.touches[0];
    if (displayIndex < 0 || !touch) return;

    const gesture: ProjectDragGesture = {
      active: false,
      clientY: touch.clientY,
      direction: projectListDirection,
      displayProjectIds: displayedProjectIds,
      element: event.currentTarget,
      frameId: null,
      holdTimerId: null,
      insertionIndex: displayIndex,
      pointerId: touch.identifier,
      projectId,
      source: "long-press",
      startX: touch.clientX,
      startY: touch.clientY,
      touchCleanup: null,
    };

    const matchingTouch = (touches: TouchList) => {
      for (let index = 0; index < touches.length; index += 1) {
        const candidate = touches[index];
        if (candidate?.identifier === gesture.pointerId) return candidate;
      }
      return null;
    };
    const cancelForAdditionalTouch = (touchEvent: TouchEvent) => {
      if (touchEvent.touches.length === 1) return;
      if (gesture.active) touchEvent.preventDefault();
      clearProjectDragGesture(gesture);
    };
    const moveTouch = (touchEvent: TouchEvent) => {
      if (projectDragRef.current !== gesture) return;
      if (touchEvent.touches.length !== 1) {
        if (gesture.active) touchEvent.preventDefault();
        clearProjectDragGesture(gesture);
        return;
      }
      const currentTouch = matchingTouch(touchEvent.touches);
      if (!currentTouch) {
        clearProjectDragGesture(gesture);
        return;
      }
      gesture.clientY = currentTouch.clientY;
      if (!gesture.active) {
        const distance = Math.hypot(
          currentTouch.clientX - gesture.startX,
          currentTouch.clientY - gesture.startY,
        );
        if (distance < PROJECT_LONG_PRESS_MOVE_TOLERANCE) return;
        clearProjectDragGesture(gesture);
        return;
      }
      touchEvent.preventDefault();
      updateProjectDragTarget(gesture);
      scheduleProjectDragFrame(gesture);
    };
    const endTouch = (touchEvent: TouchEvent) => {
      if (projectDragRef.current !== gesture) return;
      if (!matchingTouch(touchEvent.changedTouches)) return;
      if (gesture.active) {
        touchEvent.preventDefault();
        suppressProjectToggleClick(gesture.projectId);
        completeProjectDrag(gesture);
      } else {
        clearProjectDragGesture(gesture);
      }
    };
    const cancelTouch = () => clearProjectDragGesture(gesture);
    gesture.touchCleanup = () => {
      window.removeEventListener("touchstart", cancelForAdditionalTouch);
      window.removeEventListener("touchmove", moveTouch);
      window.removeEventListener("touchend", endTouch);
      window.removeEventListener("touchcancel", cancelTouch);
    };

    projectDragRef.current = gesture;
    window.addEventListener("touchstart", cancelForAdditionalTouch, { passive: false });
    window.addEventListener("touchmove", moveTouch, { passive: false });
    window.addEventListener("touchend", endTouch, { passive: false });
    window.addEventListener("touchcancel", cancelTouch);
    gesture.holdTimerId = window.setTimeout(() => {
      if (projectDragRef.current !== gesture || gesture.active) return;
      gesture.holdTimerId = null;
      gesture.active = true;
      setProjectNotice(null);
      setProjectDrag({ projectId: gesture.projectId, insertionIndex: gesture.insertionIndex });
      updateProjectDragTarget(gesture);
      scheduleProjectDragFrame(gesture);
    }, PROJECT_LONG_PRESS_DELAY);
  }

  function openNewSession(projectId: string) {
    onClose();
    navigate(`/new?${new URLSearchParams({ projectId })}`, {
      state: {
        newSessionProjectId: projectId,
        newSessionWorkspaceId:
          globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`,
      },
    });
  }

  async function refreshRateLimits() {
    if (!supportsRateLimits || rateLimitsLoading || rateLimitsRequestPending.current) return;
    const generation = ++rateLimitsGeneration.current;
    rateLimitsRequestPending.current = true;
    setManualRateLimitsLoading(true);
    setManualRateLimitsError(false);
    try {
      const limits = await api.readCodexRateLimits();
      if (generation !== rateLimitsGeneration.current) return;
      if (!sharedRateLimits) {
        setLegacyRateLimits(limits);
        setLegacyRateLimitsUpdatedAt(Date.now());
      }
    } catch {
      if (generation === rateLimitsGeneration.current) setManualRateLimitsError(true);
    } finally {
      if (generation === rateLimitsGeneration.current) {
        rateLimitsRequestPending.current = false;
        setManualRateLimitsLoading(false);
      }
    }
  }

  const rateLimitsText = rateLimitsLabel(rateLimits, rateLimitsError, language, t);
  const rateLimitsDescription = rateLimitsAriaLabel(
    rateLimitsText,
    rateLimitsLoading,
    rateLimitsError,
    rateLimitsUpdatedAt,
    language,
    t,
  );
  const projectDragTargets = projectDrag
    ? displayedProjectIds.filter((projectId) => projectId !== projectDrag.projectId)
    : [];
  const dropBeforeProjectId = projectDrag
    ? (projectDragTargets[projectDrag.insertionIndex] ?? null)
    : null;
  const dropAfterProjectId =
    projectDrag && dropBeforeProjectId === null ? (projectDragTargets.at(-1) ?? null) : null;
  const archive = archivedRoots.length > 0 && (
    <details className="archive-group">
      <summary>
        {t("Архив")}
        <span>{archivedRoots.length}</span>
      </summary>
      <SidebarList resetKey={listResetKey}>
        {archivedRoots.map((thread) => (
          <ThreadBranch
            listResetKey={listResetKey}
            thread={thread}
            childrenByParent={childrenByParent}
            team={team}
            key={thread.id}
            onNavigate={onClose}
          />
        ))}
      </SidebarList>
    </details>
  );
  const connectionStatus = (
    <div
      aria-label={t("Состояние сервера: {{state}}", {
        state: networkLabel(state.network, t),
      })}
      className="sidebar-compact-control server-connection"
      role="status"
    >
      <ConnectionDot state={state.network} />
      <span className="sr-only">{networkLabel(state.network, t)}</span>
    </div>
  );

  return (
    <aside className={`sidebar ${drawer ? "open" : ""}`} id="sidebar-navigation" ref={containerRef}>
      <div className="sidebar-controls">
        <NavLink
          className="sidebar-control-action"
          to={claudeAuthRequired ? "/settings?section=codex" : "/settings"}
          onClick={onClose}
          title={claudeAuthRequired ? t("Нужен вход в аккаунт Claude") : undefined}
        >
          <span className="account-status-icon" aria-hidden="true">
            <SlidersIcon />
          </span>
          {t("Настройки")}
        </NavLink>
        {application.capabilities.appUpdates && (
          <NavLink
            aria-label={
              updateAvailable ? t("Доступно обновление CodexNest") : t("Обновление CodexNest")
            }
            className={`sidebar-compact-control app-update-indicator${
              updateAvailable ? " update-available" : ""
            }`}
            onClick={onClose}
            title={updateAvailable ? t("Доступно обновление CodexNest") : t("Обновление CodexNest")}
            to="/settings?section=maintenance"
          >
            <ArrowDownIcon />
          </NavLink>
        )}
        {supportsRateLimits && (
          <button
            aria-busy={rateLimitsLoading}
            aria-label={rateLimitsDescription}
            title={rateLimitsDescription}
            className="sidebar-control-action codex-limits"
            disabled={rateLimitsLoading}
            onClick={() => void refreshRateLimits()}
          >
            {rateLimitsLoading ? <span className="spinner small" /> : <GaugeIcon />}
            <span>{rateLimitsText}</span>
          </button>
        )}
        {/* Without a plan-limits row, pair the status with the worker link instead of
            leaving an empty grid row. */}
        {supportsRateLimits && connectionStatus}
        <NavLink
          to="/workers"
          className="sidebar-control-action"
          onPointerEnter={prefetchWorkers}
          onFocus={prefetchWorkers}
          onClick={() => {
            onManualNavigationIntent();
            onClose();
          }}
        >
          <TeamIcon /> {t("Работники")}
        </NavLink>
        {!supportsRateLimits && connectionStatus}
        <NavLink
          to="/schedules"
          className="sidebar-control-action"
          onClick={() => {
            onManualNavigationIntent();
            onClose();
          }}
        >
          <ScheduleIcon /> {t("Расписание")}
        </NavLink>
        {application.supportsKanban && boardProjectId && (
          <NavLink
            to={`/projects/${encodeURIComponent(boardProjectId)}/kanban`}
            className="sidebar-control-action"
            onClick={(event) => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.altKey ||
                event.ctrlKey ||
                event.shiftKey
              ) {
                return;
              }
              onManualNavigationIntent();
              onClose();
            }}
          >
            <KanbanIcon /> <span>{t("Доска задач")}</span>
          </NavLink>
        )}
        <button className="sidebar-control-action" onClick={onNewProject}>
          <PlusIcon />
          {t("Добавить проект")}
        </button>
        <button
          aria-label={t("Поиск по диалогам")}
          className="icon-button sidebar-compact-control sidebar-search-action"
          onClick={() => setSearchOpen(true)}
          title={t("Поиск по диалогам")}
          type="button"
        >
          <SearchIcon />
        </button>
      </div>
      <div className="session-list-mode" role="group" aria-label={t("Режим списка сессий")}>
        <button
          aria-pressed={sessionListMode === "projects"}
          onClick={() => setSessionListMode("projects")}
          type="button"
        >
          {t("Проекты")}
        </button>
        <button
          aria-pressed={sessionListMode === "active"}
          onClick={() => setSessionListMode("active")}
          type="button"
        >
          {t("Активные")}
        </button>
        <button
          aria-controls={
            sessionListMode === "active" && pinnedFeedRoots.length > 0
              ? "active-pinned-sessions"
              : undefined
          }
          aria-expanded={pinnedGroupExpanded}
          aria-label={pinnedGroupLabel}
          className="pinned-group-toggle"
          onClick={() => {
            if (sessionListMode === "active" && pinnedFeedRoots.length === 0) return;
            setSidebarTree((current) => ({
              ...current,
              pinnedGroupCollapsed:
                sessionListMode === "active" ? !current.pinnedGroupCollapsed : false,
            }));
            setSessionListMode("active");
          }}
          title={pinnedGroupLabel}
          type="button"
        >
          {sidebarTree.pinnedGroupCollapsed ? <ChevronRightIcon /> : <ChevronDownIcon />}
          <PinIcon />
          <span aria-hidden="true">{pinnedFeedRoots.length}</span>
        </button>
      </div>
      <nav
        className={`thread-nav ${projectListDirection}`}
        aria-label={t("Задачи")}
        onClickCapture={(event) => {
          if (
            !(event.target instanceof Element) ||
            !event.target.closest("a.thread-link") ||
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.altKey ||
            event.ctrlKey ||
            event.shiftKey
          ) {
            return;
          }
          onManualNavigationIntent();
        }}
        ref={threadNavRef}
      >
        {sessionListMode === "active" ? (
          <div className="active-session-list">
            {pinnedFeedRoots.length > 0 && (
              <div
                className="active-pinned-sessions"
                hidden={sidebarTree.pinnedGroupCollapsed}
                id="active-pinned-sessions"
              >
                {pinnedFeedRoots.map(renderActiveThread)}
              </div>
            )}
            {unpinnedFeedRoots.map(renderActiveThread)}
            {!activeFeedRoots.length && (
              <div className="active-session-empty">{t("Нет активных сессий")}</div>
            )}
            {previousFeedRoots.length > 0 && (
              <div className="active-previous-section">
                <button
                  aria-controls="active-previous-sessions"
                  aria-expanded={showPreviousActive}
                  className="active-previous-toggle"
                  type="button"
                  onClick={() => {
                    if (showPreviousActive) {
                      setShowPreviousActive(false);
                      setPreviousActiveLimit(PREVIOUS_SESSIONS_PAGE_SIZE);
                    } else {
                      setShowPreviousActive(true);
                    }
                  }}
                >
                  {showPreviousActive ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>
                    {showPreviousActive ? t("Скрыть предыдущие") : t("Показать предыдущие")}
                  </span>
                </button>
                {showPreviousActive && (
                  <div className="active-previous-sessions" id="active-previous-sessions">
                    {previousFeedRoots.slice(0, previousActiveLimit).map(renderPreviousThread)}
                    {previousFeedRoots.length > previousActiveLimit && (
                      <button
                        className="active-previous-more"
                        type="button"
                        onClick={() =>
                          setPreviousActiveLimit((current) =>
                            Math.min(
                              previousFeedRoots.length,
                              current + PREVIOUS_SESSIONS_PAGE_SIZE,
                            ),
                          )
                        }
                      >
                        {t("Показать ещё {{count}}", {
                          count: Math.min(
                            PREVIOUS_SESSIONS_PAGE_SIZE,
                            previousFeedRoots.length - previousActiveLimit,
                          ),
                        })}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className={`project-list${projectDrag ? " project-list-dragging" : ""}`}>
            {projectListDirection === "bottom-up" && archive}
            {orderedGroups.map((group) => {
              const key = group.project?.id ?? "ungrouped";
              const groupCollapsed = !openProjectKeys.has(key);
              const isBottomUp = projectListDirection === "bottom-up";
              const projectThreads = group.project
                ? (snapshot?.threads.filter((thread) => thread.projectId === group.project!.id) ??
                  [])
                : [];
              const sessionsId = `project-sessions-${key}`;
              const projectIndex = group.project
                ? (snapshot?.projects.findIndex((project) => project.id === group.project!.id) ??
                  -1)
                : -1;
              const lastProjectIndex = (snapshot?.projects.length ?? 0) - 1;
              const moveAboveDirection = isBottomUp ? "down" : "up";
              const moveBelowDirection = isBottomUp ? "up" : "down";
              const cannotMoveAbove = projectIndex === (isBottomUp ? lastProjectIndex : 0);
              const cannotMoveBelow = projectIndex === (isBottomUp ? 0 : lastProjectIndex);
              const projectHeader = (
                <div className="project-title">
                  <div className="project-heading">
                    <button
                      aria-controls={sessionsId}
                      aria-expanded={!groupCollapsed}
                      className="project-toggle"
                      type="button"
                      onClick={() =>
                        group.project
                          ? toggleProjectFromClick(group.project.id, key)
                          : toggleProject(key)
                      }
                      onContextMenu={(event) => {
                        const gesture = projectDragRef.current;
                        if (
                          gesture?.source === "long-press" &&
                          gesture.projectId === group.project?.id
                        ) {
                          event.preventDefault();
                        }
                      }}
                      onTouchStart={
                        group.project
                          ? (event) => beginProjectLongPress(event, group.project!.id)
                          : undefined
                      }
                    >
                      {groupCollapsed ? <ChevronRightIcon /> : <ChevronDownIcon />}
                      {!group.project && <FolderIcon />}
                      <span>{group.project?.displayName ?? t("Без проекта")}</span>
                    </button>
                    {group.project && application.supportsKanban && (
                      <NavLink
                        aria-label={t("Доска проекта {{project}}", {
                          project: group.project.displayName,
                        })}
                        className="project-icon-action project-board-link"
                        title={t("Доска задач")}
                        to={`/projects/${encodeURIComponent(group.project.id)}/kanban`}
                        onClick={() => {
                          onManualNavigationIntent();
                          onClose();
                        }}
                      >
                        <KanbanIcon />
                      </NavLink>
                    )}
                  </div>
                  {group.project && (
                    <>
                      <span
                        aria-hidden="true"
                        className="project-drag-handle"
                        data-project-drag-handle
                        onLostPointerCapture={cancelProjectDrag}
                        onPointerCancel={cancelProjectDrag}
                        onPointerDown={(event) => beginProjectDrag(event, group.project!.id)}
                        onPointerMove={moveProjectDrag}
                        onPointerUp={finishProjectDrag}
                        title={t("Перетащить проект {{project}}", {
                          project: group.project.displayName,
                        })}
                      >
                        <GripVerticalIcon />
                      </span>
                      <details className="project-action-menu" data-dismiss-on-outside-click>
                        <summary
                          aria-label={t("Действия с проектом {{project}}", {
                            project: group.project.displayName,
                          })}
                          className="project-icon-action"
                        >
                          <MoreIcon />
                        </summary>
                        <div className="project-action-popover">
                          <button
                            type="button"
                            onClick={(event) =>
                              void copyProjectPath(
                                group.project!.id,
                                group.project!.path,
                                event.currentTarget.closest("details"),
                              )
                            }
                          >
                            <CopyIcon /> {t("Копировать путь")}
                          </button>
                          <button
                            disabled={
                              cannotMoveAbove ||
                              movingProjectId !== null ||
                              deletingProjectId !== null
                            }
                            type="button"
                            onClick={(event) =>
                              void moveProject(
                                group.project!.id,
                                { direction: moveAboveDirection },
                                event.currentTarget.closest("details"),
                              )
                            }
                          >
                            <ArrowUpIcon /> {t("Переместить выше")}
                          </button>
                          <button
                            disabled={
                              cannotMoveBelow ||
                              movingProjectId !== null ||
                              deletingProjectId !== null
                            }
                            type="button"
                            onClick={(event) =>
                              void moveProject(
                                group.project!.id,
                                { direction: moveBelowDirection },
                                event.currentTarget.closest("details"),
                              )
                            }
                          >
                            <ArrowDownIcon /> {t("Переместить ниже")}
                          </button>
                          <button
                            className="danger"
                            disabled={deletingProjectId !== null}
                            type="button"
                            onClick={(event) =>
                              void deleteProject(
                                group.project!,
                                projectThreads,
                                event.currentTarget.closest("details"),
                              )
                            }
                          >
                            <TrashIcon />{" "}
                            {deletingProjectId === group.project.id ? (
                              <span className="working-text working-text-strong">
                                {t("Удаляем…")}
                              </span>
                            ) : (
                              t("Удалить проект")
                            )}
                          </button>
                        </div>
                      </details>
                      <button
                        aria-label={t("Создать новую сессию в проекте {{project}}", {
                          project: group.project.displayName,
                        })}
                        className="project-icon-action"
                        disabled={deletingProjectId !== null}
                        type="button"
                        onClick={() => openNewSession(group.project!.id)}
                      >
                        <PlusIcon />
                      </button>
                    </>
                  )}
                </div>
              );
              const feedback = (
                <>
                  {projectNotice && projectNotice.projectId === group.project?.id && (
                    <div
                      className={`project-action-notice ${projectNotice.kind}`}
                      role={projectNotice.kind === "error" ? "alert" : "status"}
                    >
                      {projectNotice.message}
                    </div>
                  )}
                </>
              );
              const sessions = (
                <div className="project-sessions" hidden={groupCollapsed} id={sessionsId}>
                  {!groupCollapsed && (
                    <SidebarList resetKey={listResetKey}>
                      {group.threads.map((thread) => (
                        <ThreadBranch
                          listResetKey={listResetKey}
                          thread={thread}
                          childrenByParent={childrenByParent}
                          team={team}
                          key={thread.id}
                          onNavigate={onClose}
                        />
                      ))}
                    </SidebarList>
                  )}
                  {!group.threads.length && (
                    <span className="project-empty">{t("Пока нет задач")}</span>
                  )}
                </div>
              );
              const projectGroupClasses = [
                "project-group",
                group.project?.id === projectDrag?.projectId ? "project-group-dragging" : "",
                group.project?.id === dropBeforeProjectId ? "project-drop-before" : "",
                group.project?.id === dropAfterProjectId ? "project-drop-after" : "",
              ]
                .filter(Boolean)
                .join(" ");
              return (
                <section
                  className={projectGroupClasses}
                  data-project-id={group.project?.id}
                  key={key}
                >
                  {projectHeader}
                  {feedback}
                  {sessions}
                </section>
              );
            })}
            {projectListDirection === "top-down" && archive}
          </div>
        )}
      </nav>
      <ThreadSearchDialog
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onNavigate={onClose}
      />
    </aside>
  );
}

type SidebarTeamState = {
  activeAncestors: Set<string>;
  nonFinishableActiveAncestors: Set<string>;
  finishableAncestors: Set<string>;
  selectedAncestors: Set<string>;
  leadsWithRunningWork: Set<string>;
  parentsByChild: Map<string, string>;
};

function ThreadBranch({
  thread,
  childrenByParent,
  team,
  listResetKey,
  onNavigate,
  projectLabel,
  onNewSession,
}: {
  thread: ThreadSummary;
  childrenByParent: Map<string, ThreadSummary[]>;
  team: SidebarTeamState;
  listResetKey: number;
  onNavigate(): void;
  projectLabel?: string;
  onNewSession?(projectId: string): void;
}) {
  const { state } = useConnection();
  const [expansion, setExpansion] = useState<boolean>();
  const expanded = expansion ?? team.selectedAncestors.has(thread.id);
  const childrenId = useId();
  const forkOperations = forkOperationsFromSnapshot(state.snapshot).filter(
    (operation) => operation.sourceThreadId === thread.id && operation.status !== "ready",
  );
  const children = sortThreadBranchesByActivity(
    childrenByParent.get(thread.id) ?? [],
    childrenByParent,
  );
  const activeChildren = children.filter((child) => child.state === "running");
  const historyChildren = children.filter((child) => child.state !== "running");

  return (
    <div className="thread-branch">
      <ThreadLink
        thread={thread}
        onNavigate={onNavigate}
        secondaryLabel={projectLabel}
        onNewSession={onNewSession}
        hasFinishableDescendants={team.finishableAncestors.has(thread.id)}
        hasRunningTeamWork={team.leadsWithRunningWork.has(thread.id)}
        teamLead={
          thread.teamLead ||
          childrenByParent.get(thread.id)?.some((child) => team.parentsByChild.has(child.id))
        }
        subagentCount={children.length}
        subagentsExpanded={expanded}
        subagentsId={childrenId}
        onToggleSubagents={() => setExpansion(!expanded)}
      />
      {((expanded && children.length > 0) || forkOperations.length > 0) && (
        <div className="thread-branch-children" id={childrenId}>
          <SidebarList resetKey={listResetKey}>
            {forkOperations.map((operation) => (
              <ForkOperationRow
                operation={operation}
                source={thread}
                key={operation.id}
                onNavigate={onNavigate}
              />
            ))}
            {expanded &&
              [...activeChildren, ...historyChildren].map((child) => (
                <ThreadBranch
                  listResetKey={listResetKey}
                  thread={child}
                  childrenByParent={childrenByParent}
                  team={team}
                  key={child.id}
                  onNavigate={onNavigate}
                />
              ))}
          </SidebarList>
        </div>
      )}
    </div>
  );
}

function ActiveThreadBranch({
  onNewSession,
  thread,
  childrenByParent,
  team,
  onNavigate,
  projectLabel,
  runningOrderByParent,
  leaving = false,
  leavingHasFinishableDescendants = false,
  leavingSubagentCount = 0,
  dissolveOnFinish = false,
  onLeft,
}: {
  onNewSession(projectId: string): void;
  thread: ThreadSummary;
  childrenByParent: Map<string, ThreadSummary[]>;
  team: SidebarTeamState;
  onNavigate(): void;
  projectLabel?: string;
  runningOrderByParent: Map<string | null, string[]>;
  leaving?: boolean;
  leavingHasFinishableDescendants?: boolean;
  leavingSubagentCount?: number;
  dissolveOnFinish?: boolean;
  onLeft?(threadId: string): void;
}) {
  const { state } = useConnection();
  const [expansion, setExpansion] = useState<boolean>();
  const expanded = expansion ?? team.selectedAncestors.has(thread.id);
  const childrenId = useId();
  const forkOperations = forkOperationsFromSnapshot(state.snapshot).filter(
    (operation) =>
      operation.sourceThreadId === thread.id &&
      (operation.status === "preparing" || operation.status === "reconciling"),
  );
  const children = sortActiveFeedThreads(
    activeBranchChildren(thread.id, childrenByParent, team),
    childrenByParent,
    thread.id,
    runningOrderByParent,
  );

  // The animation normally reports its own end; the timer covers a hidden or detached sidebar.
  useEffect(() => {
    if (!leaving || !onLeft) return;
    const timer = window.setTimeout(() => onLeft(thread.id), THREAD_LEAVE_DURATION_MS + 400);
    return () => window.clearTimeout(timer);
  }, [leaving, onLeft, thread.id]);

  return (
    <div
      className={`thread-branch${leaving ? " leaving" : ""}`}
      onAnimationEnd={(event) => {
        if (
          leaving &&
          event.target === event.currentTarget &&
          event.animationName === "thread-leave-collapse"
        ) {
          onLeft?.(thread.id);
        }
      }}
    >
      <ThreadLink
        thread={thread}
        onNavigate={onNavigate}
        secondaryLabel={projectLabel}
        onNewSession={onNewSession}
        dissolveOnFinish={dissolveOnFinish}
        hasFinishableDescendants={
          team.finishableAncestors.has(thread.id) || leavingHasFinishableDescendants
        }
        hasRunningTeamWork={team.leadsWithRunningWork.has(thread.id)}
        teamLead={
          thread.teamLead ||
          childrenByParent.get(thread.id)?.some((child) => team.parentsByChild.has(child.id))
        }
        subagentCount={leaving ? leavingSubagentCount : children.length}
        subagentsExpanded={expanded}
        subagentsId={childrenId}
        onToggleSubagents={() => setExpansion(!expanded)}
      />
      {!leaving && ((expanded && children.length > 0) || forkOperations.length > 0) && (
        <div className="thread-branch-children" id={childrenId}>
          {forkOperations.map((operation) => (
            <ForkOperationRow
              operation={operation}
              source={thread}
              key={operation.id}
              onNavigate={onNavigate}
            />
          ))}
          {expanded &&
            children.map((child) => (
              <ActiveThreadBranch
                onNewSession={onNewSession}
                thread={child}
                childrenByParent={childrenByParent}
                team={team}
                key={child.id}
                onNavigate={onNavigate}
                runningOrderByParent={runningOrderByParent}
              />
            ))}
        </div>
      )}
    </div>
  );
}

function ForkOperationRow({
  operation,
  source,
  onNavigate,
}: {
  operation: ForkOperationSummary;
  source: ThreadSummary;
  onNavigate(): void;
}) {
  const { api, dispatch } = useConnection();
  const { language, t } = useI18n();
  const [working, setWorking] = useState<"retry" | "remove" | null>(null);
  const title =
    operation.title.trim() ||
    t("Ответвление от {{title}}", {
      title: localizeKnownServerText(language, source.title) ?? source.title,
    });
  const status =
    operation.status === "preparing"
      ? t("Готовим ветку")
      : operation.status === "reconciling"
        ? t("Сверяем контекст")
        : t("Создание остановлено");

  async function retry() {
    if (working) return;
    setWorking("retry");
    try {
      const result = await api.retryForkOperation(operation);
      dispatch({ type: "forkOperation", operation: result.operation });
    } catch {
      // The terminal row remains available for another retry.
    } finally {
      setWorking(null);
    }
  }

  async function remove() {
    if (working || !window.confirm(t("Удалить неудавшееся ответвление?"))) return;
    setWorking("remove");
    try {
      await api.removeForkOperation(operation.id);
      dispatch({ type: "forkOperation.remove", operationId: operation.id });
    } catch {
      // Keep the failed operation visible when the server rejects removal.
    } finally {
      setWorking(null);
    }
  }

  return (
    <div className={`fork-operation-row ${operation.status}`}>
      <NavLink
        className={({ isActive }) => `thread-link fork-operation-link ${isActive ? "active" : ""}`}
        to={`/fork-operations/${encodeURIComponent(operation.id)}`}
        state={{ forkOperation: operation, focusComposer: true }}
        onClick={onNavigate}
      >
        {operation.status === "failed" ? (
          <span className="fork-operation-failed" aria-hidden="true">
            !
          </span>
        ) : (
          <span className="spinner small" aria-hidden="true" />
        )}
        <span className="thread-link-copy">
          <span className="thread-link-title">{title}</span>
          <span
            className={`thread-link-project${operation.status === "failed" ? "" : " working-text"}`}
          >
            {status}
          </span>
        </span>
      </NavLink>
      {operation.status === "failed" && (
        <span className="fork-operation-actions">
          <button type="button" disabled={working !== null} onClick={() => void retry()}>
            {t("Повторить")}
          </button>
          <button type="button" disabled={working !== null} onClick={() => void remove()}>
            {t("Удалить")}
          </button>
        </span>
      )}
    </div>
  );
}

function ThreadLink({
  thread,
  onNavigate,
  secondaryLabel,
  onNewSession,
  dissolveOnFinish = false,
  hasFinishableDescendants = false,
  hasRunningTeamWork = false,
  teamLead = false,
  subagentCount = 0,
  subagentsExpanded = false,
  subagentsId,
  onToggleSubagents,
}: {
  thread: ThreadSummary;
  onNavigate(): void;
  secondaryLabel?: string;
  onNewSession?(projectId: string): void;
  dissolveOnFinish?: boolean;
  hasFinishableDescendants?: boolean;
  hasRunningTeamWork?: boolean;
  teamLead?: boolean;
  subagentCount?: number;
  subagentsExpanded?: boolean;
  subagentsId?: string;
  onToggleSubagents?(): void;
}) {
  const { api, dispatch, state } = useConnection();
  const { language, t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const titleRef = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const keyboardActionsRef = useRef(true);
  const menuFocusedRef = useRef(false);
  const dissolveOnFinishRef = useRef(dissolveOnFinish);
  dissolveOnFinishRef.current = dissolveOnFinish;
  const [pinning, setPinning] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [finishConfirmationUpdatedAt, setFinishConfirmationUpdatedAt] = useState<number | null>(
    null,
  );
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const title = localizeKnownServerText(language, thread.title) ?? thread.title;
  const target = `/threads/${encodeURIComponent(thread.id)}`;
  const runningTeamLabel =
    hasRunningTeamWork && thread.state !== "running" ? t("Команда выполняет поручения") : undefined;
  const scheduledRunLabel = thread.scheduledRun
    ? thread.scheduledRun.scheduleName
      ? t("Задача по расписанию: {{name}}", { name: thread.scheduledRun.scheduleName })
      : t("Задача по расписанию")
    : undefined;
  const description = [
    scheduledRunLabel,
    thread.workerSession && t("Сессия работника"),
    runningTeamLabel,
  ]
    .filter(Boolean)
    .join(". ");
  const agentName =
    thread.relation.kind === "subagent"
      ? thread.relation.nickname?.trim() || thread.relation.role?.trim() || null
      : null;
  const displayTitle = agentName ? `${agentName} · ${title}` : title;
  const threadTitle = (
    <span className="thread-link-title" ref={titleRef}>
      <span className="thread-link-title-text">{displayTitle}</span>
    </span>
  );
  const titleWithWorkerIcon =
    thread.scheduledRun || thread.workerSession ? (
      <span className="thread-link-worker-title">
        {thread.scheduledRun && (
          <span className="thread-link-schedule-badge" title={scheduledRunLabel}>
            <ScheduleIcon width={14} height={14} />
          </span>
        )}
        {thread.workerSession && <WorkerIcon width={14} height={14} />}
        {threadTitle}
      </span>
    ) : (
      threadTitle
    );
  const disclosureLabel = teamLead
    ? t(
        subagentsExpanded
          ? "Свернуть сессии команды «{{title}}»"
          : "Показать сессии команды «{{title}}»",
        { title: displayTitle },
      )
    : t(subagentsExpanded ? "Свернуть субагентов" : "Показать субагентов");
  const canPin = thread.relation.kind === "session";
  const project = onNewSession
    ? state.snapshot?.projects.find((candidate) => candidate.id === thread.projectId)
    : undefined;
  const pinLabel = thread.pinned
    ? t("Открепить сессию «{{title}}»", { title: displayTitle })
    : t("Закрепить сессию «{{title}}»", { title: displayTitle });
  const canFinish =
    thread.relation.kind === "session" &&
    ((thread.state === "completed" && thread.unread) ||
      (hasFinishableDescendants &&
        thread.queuedMessageCount === 0 &&
        (thread.state === "completed" ||
          thread.state === "failed" ||
          thread.state === "interrupted" ||
          thread.state === "idle")));
  const showFinishAction = canFinish || finishing;
  const hadFinishActionRef = useRef(showFinishAction);
  const finishConfirmationArmed = finishConfirmationUpdatedAt === thread.updatedAt;
  const finishLabel = finishing
    ? t("Заканчиваем сессию «{{title}}»", { title: displayTitle })
    : finishConfirmationArmed
      ? t("Нажмите ещё раз, чтобы закончить сессию «{{title}}»", { title: displayTitle })
      : t("Закончить сессию «{{title}}»", { title: displayTitle });

  function resetFinishInteraction() {
    if (finishing) return;
    setFinishConfirmationUpdatedAt(null);
    setFinishError(null);
  }

  function closeActions(restoreFocus = false) {
    const menu = menuRef.current;
    if (!menu) return;
    menu.open = false;
    resetFinishInteraction();
    if (restoreFocus) menu.querySelector("summary")?.focus();
  }

  useEffect(() => {
    const hadFinishAction = hadFinishActionRef.current;
    hadFinishActionRef.current = showFinishAction;
    if (hadFinishAction && !canFinish && !finishing && !dissolveOnFinish && menuRef.current?.open) {
      closeActions(
        menuFocusedRef.current || Boolean(menuRef.current.contains(document.activeElement)),
      );
    }
  }, [canFinish, dissolveOnFinish, finishing, showFinishAction]);

  async function togglePin() {
    if (pinning) return;
    setPinning(true);
    setPinError(null);
    try {
      const updated = await api.updateThread(thread.id, { pinned: !thread.pinned });
      dispatch({ type: "thread", thread: updated });
      closeActions(menuRef.current?.contains(document.activeElement));
    } catch (caught) {
      setPinError(
        caught instanceof Error
          ? (localizeKnownServerText(language, caught.message) ?? caught.message)
          : t("Не удалось изменить закрепление сессии"),
      );
    } finally {
      setPinning(false);
    }
  }

  async function finishThreadFromSidebar() {
    if (finishing) return;
    setFinishError(null);
    if (!finishConfirmationArmed) {
      setFinishConfirmationUpdatedAt(thread.updatedAt);
      return;
    }

    const hadFocusInMenu =
      menuFocusedRef.current || Boolean(menuRef.current?.contains(document.activeElement));
    setFinishConfirmationUpdatedAt(null);
    setFinishing(true);
    try {
      await api.markRead(thread.id, { observedUpdatedAt: thread.updatedAt });
      // A row that is about to dissolve keeps its buttons until it is gone.
      if (!dissolveOnFinishRef.current || thread.pinned) {
        closeActions(hadFocusInMenu || Boolean(menuRef.current?.contains(document.activeElement)));
      }
    } catch (caught) {
      setFinishError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось закончить сессию"),
      );
    } finally {
      setFinishing(false);
    }
  }

  const boardProject =
    thread.relation.kind === "session" && thread.projectId
      ? state.snapshot?.projects.find((candidate) => candidate.id === thread.projectId)
      : undefined;
  const actionCount =
    Number(Boolean(project)) +
    Number(Boolean(boardProject)) +
    Number(canPin) +
    Number(showFinishAction);
  const hasActions = actionCount > 0;
  const hasBrowserStatus =
    thread.browserStatus === "connected" || thread.browserStatus === "disconnected";
  const actions = (
    <>
      {project && (
        <button
          aria-label={t("Создать новую сессию в проекте {{project}}", {
            project: project.displayName,
          })}
          className="thread-row-action thread-create-action"
          onClick={() => {
            closeActions();
            onNewSession?.(project.id);
          }}
          title={t("Создать новую сессию в проекте {{project}}", { project: project.displayName })}
          type="button"
        >
          <PlusIcon />
        </button>
      )}
      {boardProject && (
        <button
          aria-label={t("Открыть доску задач проекта {{project}}", {
            project: boardProject.displayName,
          })}
          className="thread-row-action thread-board-action"
          onClick={() => {
            closeActions();
            onNavigate();
            navigate(`/projects/${encodeURIComponent(boardProject.id)}/kanban`);
          }}
          type="button"
        >
          <KanbanIcon />
        </button>
      )}
      {canPin && (
        <button
          aria-busy={pinning}
          aria-label={pinLabel}
          aria-pressed={thread.pinned}
          className={`thread-row-action thread-pin-action${thread.pinned ? " pinned" : ""}${pinError ? " failed" : ""}`}
          disabled={pinning}
          onClick={() => void togglePin()}
          title={pinError ?? pinLabel}
          type="button"
        >
          {pinning ? <span className="spinner small" /> : <PinIcon />}
        </button>
      )}
      {showFinishAction && (
        <button
          aria-busy={finishing}
          aria-label={finishLabel}
          className={`thread-row-action thread-finish-action${finishConfirmationArmed ? " confirming" : ""}${finishError ? " failed" : ""}`}
          disabled={finishing}
          onClick={() => void finishThreadFromSidebar()}
          title={finishError ?? finishLabel}
          type="button"
        >
          {finishing ? <span className="spinner small" /> : <CheckIcon />}
        </button>
      )}
    </>
  );

  return (
    <>
      <div
        className="thread-branch-row"
        style={{ "--thread-action-count": actionCount } as CSSProperties}
        onMouseEnter={() => prepareThreadTitleScroll(titleRef.current)}
        onPointerDownCapture={() => {
          keyboardActionsRef.current = false;
        }}
        onKeyDownCapture={() => {
          keyboardActionsRef.current = true;
        }}
        onMouseLeave={(event) => {
          if (window.matchMedia("(hover: none), (pointer: coarse)").matches) return;
          const focused = document.activeElement;
          if (keyboardActionsRef.current && event.currentTarget.contains(focused)) return;
          closeActions();
          keyboardActionsRef.current = true;
          if (focused instanceof HTMLElement && event.currentTarget.contains(focused))
            focused.blur();
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) {
            // Safari can omit relatedTarget while moving focus between controls
            // during a pointer tap. The document click handler still closes the
            // menu for an actual outside tap, so do not remove the tapped button
            // before its click is delivered.
            if (!keyboardActionsRef.current) return;
            closeActions();
            keyboardActionsRef.current = true;
          }
        }}
      >
        <span className="thread-branch-spacer" />
        <NavLink
          className={({ isActive }) =>
            `thread-link${teamLead ? " team-lead" : ""}${hasActions ? " has-actions" : ""}${canFinish ? " finishable" : ""}${isActive ? " active" : ""}`
          }
          aria-description={description || undefined}
          end
          state={{ focusComposer: true }}
          to={target}
          onClick={(event) => {
            if (
              location.pathname === target &&
              !event.defaultPrevented &&
              event.button === 0 &&
              !event.metaKey &&
              !event.altKey &&
              !event.ctrlKey &&
              !event.shiftKey
            ) {
              onNavigate();
            }
          }}
        >
          {secondaryLabel ? (
            <span className="thread-link-copy">
              {titleWithWorkerIcon}
              <span className="thread-link-project" title={secondaryLabel}>
                {secondaryLabel}
              </span>
            </span>
          ) : (
            titleWithWorkerIcon
          )}
          {(thread.pinned || hasBrowserStatus) && (
            <span className="thread-markers">
              <span className="thread-marker-slot">
                {thread.pinned && (
                  <span
                    className="thread-pinned-marker"
                    title={t("Сессия закреплена")}
                    aria-hidden="true"
                  >
                    <PinIcon />
                  </span>
                )}
              </span>
              <span className="thread-marker-slot">
                {hasBrowserStatus && (
                  <span
                    aria-hidden="true"
                    className={`thread-browser-status thread-browser-status-${thread.browserStatus}`}
                    title={
                      thread.browserStatus === "connected"
                        ? t("Браузер подключён")
                        : t("Браузер включён")
                    }
                  >
                    <BrowserIcon />
                  </span>
                )}
              </span>
            </span>
          )}
          <span
            className={threadStatusClasses(
              runningTeamLabel ? { ...thread, state: "running" } : thread,
            )}
            title={runningTeamLabel ?? thread.state}
            aria-hidden={runningTeamLabel ? true : undefined}
          />
        </NavLink>
        {subagentCount > 0 && (
          <button
            type="button"
            className="thread-subagent-count"
            aria-label={disclosureLabel}
            aria-expanded={subagentsExpanded}
            aria-controls={subagentsExpanded ? subagentsId : undefined}
            title={teamLead ? disclosureLabel : undefined}
            onClick={onToggleSubagents}
          >
            {teamLead ? (
              subagentsExpanded ? (
                <ChevronDownIcon />
              ) : (
                <ChevronRightIcon />
              )
            ) : (
              <TeamIcon />
            )}{" "}
            {subagentCount}
          </button>
        )}
        {hasActions && (
          <details
            className="thread-row-menu"
            data-dismiss-on-outside-click
            ref={menuRef}
            onFocusCapture={() => {
              menuFocusedRef.current = true;
            }}
            onBlurCapture={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                menuFocusedRef.current = false;
              }
            }}
            onToggle={(event) => {
              if (!event.currentTarget.open) resetFinishInteraction();
              prepareThreadTitleScroll(titleRef.current);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              event.stopPropagation();
              closeActions(true);
            }}
          >
            <summary
              className="thread-more-action"
              aria-label={t("Действия с сессией «{{title}}»", { title: displayTitle })}
              onClick={(event) => {
                event.preventDefault();
                const menu = menuRef.current;
                if (!menu) return;
                menu.open = true;
                menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
              }}
            >
              <MoreIcon />
            </summary>
            <div className="thread-row-actions">{actions}</div>
          </details>
        )}
        {finishError && (
          <span className="sr-only" role="alert">
            {finishError}
          </span>
        )}
      </div>
      {pinError && (
        <div className="thread-action-error" role="alert">
          {pinError}
        </div>
      )}
    </>
  );
}

function prepareThreadTitleScroll(element: HTMLSpanElement | null): void {
  const text = element?.querySelector<HTMLSpanElement>(".thread-link-title-text");
  if (!element || !text) return;

  // Measure the text itself: the clipping container's scrollWidth changes as it moves.
  const overflow = Math.max(0, text.scrollWidth - element.clientWidth);
  if (overflow <= 1) {
    element.removeAttribute("data-overflowing");
    element.style.removeProperty("--thread-title-scroll-distance");
    element.style.removeProperty("--thread-title-scroll-duration");
    return;
  }

  const duration = (overflow / THREAD_TITLE_SCROLL_PX_PER_SECOND) * 1_000;
  element.dataset.overflowing = "true";
  element.style.setProperty("--thread-title-scroll-distance", `${overflow}px`);
  element.style.setProperty("--thread-title-scroll-duration", `${duration}ms`);
}

function pinnedThreadsFirst(threads: ThreadSummary[]): ThreadSummary[] {
  return [
    ...threads.filter((thread) => thread.pinned),
    ...threads.filter((thread) => !thread.pinned),
  ];
}

function canAnimateThreadLeave(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
    document.visibilityState !== "hidden"
  );
}

function isFinishedThread(thread: ThreadSummary): boolean {
  return (
    !thread.unread &&
    (thread.state === "completed" || thread.state === "failed" || thread.state === "interrupted")
  );
}

function isActiveChildFeedEligible(thread: ThreadSummary): boolean {
  return (
    isActiveFeedEligible(thread) &&
    (thread.queuedMessageCount > 0 ||
      (thread.state !== "completed" && thread.state !== "failed" && thread.state !== "interrupted"))
  );
}

function sortActiveFeedThreads(
  threads: ThreadSummary[],
  childrenByParent: ReadonlyMap<string, ThreadSummary[]>,
  parentThreadId: string | null,
  runningOrderByParent: Map<string | null, string[]>,
): ThreadSummary[] {
  const sortedByActivity = sortThreadBranchesByActivity(threads, childrenByParent);
  const runningById = new Map(
    sortedByActivity
      .filter((thread) => thread.state === "running")
      .map((thread) => [thread.id, thread] as const),
  );
  const previousOrder = runningOrderByParent.get(parentThreadId) ?? [];
  const previousIds = new Set(previousOrder);
  const runningOrder = [
    ...sortedByActivity
      .filter((thread) => thread.state === "running" && !previousIds.has(thread.id))
      .map((thread) => thread.id),
    ...previousOrder.filter((threadId) => runningById.has(threadId)),
  ];

  if (runningOrder.length) runningOrderByParent.set(parentThreadId, runningOrder);
  else runningOrderByParent.delete(parentThreadId);

  return [
    ...runningOrder.map((threadId) => runningById.get(threadId)!),
    ...sortedByActivity.filter((thread) => thread.state !== "running"),
  ];
}

function sortThreadBranchesByActivity(
  threads: ThreadSummary[],
  childrenByParent: ReadonlyMap<string, ThreadSummary[]>,
): ThreadSummary[] {
  const recencyById = new Map<string, number>();
  const visiting = new Set<string>();
  const branchUpdatedAt = (thread: ThreadSummary): number => {
    const cached = recencyById.get(thread.id);
    if (cached !== undefined) return cached;
    if (visiting.has(thread.id)) return thread.updatedAt;
    visiting.add(thread.id);
    const updatedAt = Math.max(
      thread.updatedAt,
      ...(childrenByParent.get(thread.id) ?? []).map(branchUpdatedAt),
    );
    visiting.delete(thread.id);
    recencyById.set(thread.id, updatedAt);
    return updatedAt;
  };
  return [...threads].sort((a, b) => branchUpdatedAt(b) - branchUpdatedAt(a));
}

function activeBranchChildren(
  threadId: string,
  childrenByParent: ReadonlyMap<string, ThreadSummary[]>,
  team: SidebarTeamState,
): ThreadSummary[] {
  return (childrenByParent.get(threadId) ?? []).filter((child) =>
    team.parentsByChild.has(child.id)
      ? isActiveFeedEligible(child) || team.activeAncestors.has(child.id)
      : isActiveChildFeedEligible(child),
  );
}

function sidebarThreadTree(threads: ThreadSummary[]) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const childrenByParent = new Map<string, ThreadSummary[]>();
  const teamParentByChild = new Map<string, string>();
  const teamStatusParentByChild = new Map<string, string>();
  const finishParentByChild = new Map<string, string>();
  const roots: ThreadSummary[] = [];
  for (const thread of threads) {
    const { relation } = thread;
    const isSubagent = relation.kind === "subagent";
    const workerParentId = thread.workerSession?.parentThreadId;
    const workerParent = workerParentId ? byId.get(workerParentId) : undefined;
    const workerTeamParent =
      workerParent?.archived === thread.archived && workerParent.id !== thread.id
        ? workerParent
        : undefined;
    const parent = isSubagent ? byId.get(relation.parentThreadId) : workerTeamParent;
    const managedTeamParent =
      isSubagent && parent?.teamLead && parent.archived === thread.archived ? parent : undefined;
    // Pinning changes where a worker is listed, so status follows the team link independently.
    const statusParent = workerTeamParent ?? managedTeamParent;
    if (statusParent) teamStatusParentByChild.set(thread.id, statusParent.id);

    const parentId = isSubagent ? relation.parentThreadId : workerTeamParent?.id;
    const nestedWorker = !isSubagent && !thread.pinned && workerTeamParent !== undefined;
    const finishParent =
      isSubagent && parent && parent.id !== thread.id && parent.archived === thread.archived
        ? parent
        : nestedWorker
          ? workerTeamParent
          : undefined;
    if (finishParent) finishParentByChild.set(thread.id, finishParent.id);

    if (!parentId || (!isSubagent && !nestedWorker)) {
      roots.push(thread);
      continue;
    }
    const children = childrenByParent.get(parentId) ?? [];
    children.push(thread);
    childrenByParent.set(parentId, children);
    if (nestedWorker || managedTeamParent) teamParentByChild.set(thread.id, parentId);
  }
  return {
    roots,
    childrenByParent,
    teamParentByChild,
    teamStatusParentByChild,
    finishParentByChild,
  };
}

function addTeamAncestors(
  ancestors: Set<string>,
  parentsByChild: Map<string, string>,
  threadId: string,
) {
  for (
    let parent = parentsByChild.get(threadId);
    parent && !ancestors.has(parent);
    parent = parentsByChild.get(parent)
  ) {
    ancestors.add(parent);
  }
}

function rateLimitsLabel(
  limits: CodexRateLimitsResponse | null,
  error: boolean,
  language: UiLanguage,
  t: Translate,
): string {
  if (!limits) return error ? t("Повторить лимиты") : t("Лимиты Codex");
  const windows = [limits.primary, limits.secondary]
    .filter((window): window is CodexRateLimitWindow => window !== null)
    .map((window) => formatRateLimitWindow(window, language, t));
  return windows.length ? windows.join(" · ") : t("Лимиты недоступны");
}

function formatRateLimitWindow(
  window: CodexRateLimitWindow,
  language: UiLanguage,
  t: Translate,
): string {
  const remaining = Math.round(Math.max(0, Math.min(100, 100 - window.usedPercent)));
  // Sub-day windows reset too often for a date to be useful; their length identifies them.
  const shortWindow = window.windowDurationMins !== null && window.windowDurationMins < 1_440;
  const reset =
    window.resetsAt === null || shortWindow
      ? rateLimitDuration(window.windowDurationMins, t)
      : new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-US", {
          day: "2-digit",
          month: "2-digit",
        }).format(new Date(window.resetsAt));
  return `${reset} ${remaining}%`;
}

function rateLimitDuration(minutes: number | null, t: Translate): string {
  if (minutes === null) return t("Лимит");
  if (minutes >= 1_440 && minutes % 1_440 === 0) {
    return t("{{count}} д", { count: minutes / 1_440 });
  }
  if (minutes >= 60 && minutes % 60 === 0) {
    return t("{{count}} ч", { count: minutes / 60 });
  }
  return t("{{count}} мин", { count: minutes });
}

function rateLimitsAriaLabel(
  text: string,
  loading: boolean,
  error: boolean,
  updatedAt: number | null,
  language: UiLanguage,
  t: Translate,
): string {
  const action = loading
    ? t("Обновляем лимиты Codex")
    : error
      ? t("Повторить обновление лимитов Codex")
      : text === t("Лимиты Codex")
        ? t("Показать лимиты Codex")
        : t("Обновить лимиты Codex: {{text}}", { text });
  if (updatedAt === null) return action;
  const time = new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-US", {
    dateStyle: "short",
    timeStyle: "medium",
  }).format(updatedAt);
  return [
    action,
    t("Последнее обновление: {{time}}", { time }),
    error ? t("Не удалось обновить лимиты Codex") : null,
  ]
    .filter(Boolean)
    .join(". ");
}

function ConnectionDot({ state }: { state: "connecting" | "connected" | "offline" }) {
  return <span aria-hidden="true" className={`connection-dot ${state}`} />;
}

function networkLabel(state: "connecting" | "connected" | "offline", t: Translate): string {
  return state === "connected"
    ? t("Подключено")
    : state === "connecting"
      ? t("Подключение…")
      : t("Нет связи");
}

function appUpdateStatusTimestamp(status: AppUpdateStatus | null): number {
  if (!status) return 0;
  const timestamp = Date.parse(status.updatedAt ?? status.checkedAt ?? "");
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function isRollingVersion(version: string | null): version is string {
  return version !== null && /^\d+\.\d+\.\d+-[0-9a-f]{7}$/.test(version);
}
