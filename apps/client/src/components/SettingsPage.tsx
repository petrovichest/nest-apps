import { application } from "../application";
import { ActionLabel } from "./ActionLabel";
import { Capacitor } from "@capacitor/core";
import {
  type FormEvent,
  type ReactNode,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useSearchParams } from "react-router";

import type {
  AppUpdateStatus,
  CodexManagementStatus,
  ModelOption,
  GlobalPermissionSettings,
  PermissionPreset,
  TaskDefaults,
  TranscriptionConfigResponse,
  TranscriptionInputMode,
  TranscriptionProvider,
  UiLanguage,
  UpdateTaskDefaultsRequest,
  UpdateTranscriptionSettingsRequest,
} from "@codexnest/protocol";
import { canonicalServiceTier, fastServiceTier, modelServiceTier } from "@codexnest/protocol";

import { ApiClientError } from "../api";
import {
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
  type BrowserNotificationPermission,
} from "../browser-notifications";
import { useConnection } from "../connection";
import { localizeKnownServerText, useI18n } from "../i18n";
import {
  BellIcon,
  MicrophoneIcon,
  RefreshIcon,
  ServerIcon,
  ShieldIcon,
  SkillsIcon,
  SlidersIcon,
  TerminalIcon,
} from "./Icons";
import { ApplicationSettingsCard } from "./ApplicationSettingsCard";
import { CodexSettingsCard, CodexSettingsProvider, ProxySettingsCard } from "./CodexSettingsCard";
import { ClaudeAccountsSettings } from "./ClaudeAccountsSettings";
import { CodexAccountsSettings } from "./CodexAccountsSettings";
import { OpenConnectionSettings } from "./OpenConnectionSettings";
import { OpenProxySettings } from "./OpenProxySettings";
import { GeminiAccountsSettings } from "./GeminiAccountsSettings";
import { WorkspaceHeader } from "./WorkspaceHeader";
import { RecoverySettingsCard } from "./RecoverySettingsCard";
import { SettingsGroup, SettingsRow } from "./SettingsPresentation";
import { useOpenRouterRoutes } from "./SettingsPicker";
import { SkillsSettingsCard } from "./SkillsSettingsCard";
import { TaskModelPicker } from "./TaskModelPicker";
import { TelegramSettingsCard } from "./TelegramSettingsCard";
import { TypographySettings } from "./TypographySettings";

export type SidebarSide = "left" | "right";
export type ProjectListDirection = "bottom-up" | "top-down";

const PRESETS: Array<{
  id: PermissionPreset;
  title: string;
  description: string;
}> = [
  {
    id: "ask",
    title: "Запрашивать разрешение",
    description: "Codex работает в проекте и спрашивает вас перед расширением доступа.",
  },
  {
    id: "auto",
    title: "Подтверждать автоматически",
    description: "Потенциально опасные действия проверяет отдельный reviewer Codex.",
  },
  {
    id: "full-access",
    title: "Полный доступ",
    description: "Неограниченный доступ к интернету и любым файлам пользователя на сервере.",
  },
];

const CLAUDE_PRESETS = [
  {
    id: "ask" as const,
    title: "Запрашивать разрешение",
    description: "Claude запрашивает подтверждение команд и изменений файлов.",
  },
  {
    id: "full-access" as const,
    title: "Полный доступ",
    description: "Claude выполняет команды и изменяет файлы без запросов разрешения.",
  },
];

const SETTINGS_SECTIONS = [
  { id: "application", label: "Приложение", Icon: SlidersIcon },
  { id: "codex", label: "Codex", Icon: TerminalIcon },
  { id: "skills", label: "Скиллы", Icon: SkillsIcon },
  { id: "connection", label: "Подключение", Icon: ServerIcon },
  { id: "maintenance", label: "Обслуживание", Icon: RefreshIcon },
] as const;

const VISIBLE_SETTINGS_SECTIONS = SETTINGS_SECTIONS.filter(
  ({ id }) =>
    (id !== "skills" || application.capabilities.skills) &&
    (id !== "maintenance" ||
      application.capabilities.appUpdates ||
      application.capabilities.codexManagement),
);

type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];
type EditableTaskDefaults = TaskDefaults;
const EMPTY_MODELS: ModelOption[] = [];
const VERTICAL_SECTIONS_QUERY = "(min-width: 1280px)";
const MOBILE_SECTIONS_QUERY = "(max-width: 820px)";

function isSettingsSection(value: string | null): value is SettingsSection {
  return VISIBLE_SETTINGS_SECTIONS.some((section) => section.id === value);
}

export function SettingsPage({
  onOpenNavigation,
  onSwitchServer,
  theme,
  onThemeChange,
  sidebarSide,
  onSidebarSideChange,
  projectListDirection,
  onProjectListDirectionChange,
  collapseThoughts = true,
  onCollapseThoughtsChange = () => undefined,
  transcriptionConfig = null,
  transcriptionConfigError = null,
  onTranscriptionConfigChange = () => undefined,
  initialAppUpdateStatus = null,
  onAppUpdateStatusChange,
}: {
  onOpenNavigation(): void;
  onSwitchServer(): void;
  theme: string;
  onThemeChange(theme: string): void;
  sidebarSide: SidebarSide;
  onSidebarSideChange(side: SidebarSide): void;
  projectListDirection: ProjectListDirection;
  onProjectListDirectionChange(direction: ProjectListDirection): void;
  collapseThoughts?: boolean;
  onCollapseThoughtsChange?(value: boolean): void;
  transcriptionConfig?: TranscriptionConfigResponse | null;
  transcriptionConfigError?: string | null;
  onTranscriptionConfigChange?(config: TranscriptionConfigResponse): void;
  initialAppUpdateStatus?: AppUpdateStatus | null;
  onAppUpdateStatusChange?(status: AppUpdateStatus): void;
}) {
  const { api, state } = useConnection();
  const { language, setLanguage, t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const sectionParam = searchParams.get("section");
  const activeSection: SettingsSection = isSettingsSection(sectionParam)
    ? sectionParam
    : "application";
  const settingsScrollRef = useRef<HTMLElement>(null);
  const [verticalSections, setVerticalSections] = useState(
    () => window.matchMedia?.(VERTICAL_SECTIONS_QUERY).matches ?? false,
  );
  const [mobileSections, setMobileSections] = useState(
    () => window.matchMedia?.(MOBILE_SECTIONS_QUERY).matches ?? false,
  );
  const sectionTabsRef = useRef<HTMLDivElement>(null);
  const sectionTabRefs = useRef<Partial<Record<SettingsSection, HTMLButtonElement | null>>>({});
  const localizationRef = useRef({ language, t });
  localizationRef.current = { language, t };
  const [settings, setSettings] = useState<GlobalPermissionSettings | null>(null);
  const savedPermissionsRef = useRef<GlobalPermissionSettings | null>(null);
  const [selected, setSelected] = useState<PermissionPreset>(
    application.isGemini || application.isOpen
      ? "ask"
      : application.isClaude
        ? "full-access"
        : "auto",
  );
  const snapshotPermissionsRef = useRef(state?.snapshot?.permissionSettings);
  snapshotPermissionsRef.current = state?.snapshot?.permissionSettings;
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const initialTaskDefaults = editableTaskDefaults(state?.snapshot?.taskDefaults ?? {});
  const [taskDefaults, setTaskDefaults] = useState<EditableTaskDefaults>(initialTaskDefaults);
  const [savedTaskDefaults, setSavedTaskDefaults] =
    useState<EditableTaskDefaults>(initialTaskDefaults);
  const [taskDefaultsSaving, setTaskDefaultsSaving] = useState(false);
  const [taskDefaultsError, setTaskDefaultsError] = useState<string | null>(null);
  const [notificationPermission, setNotificationPermission] =
    useState<BrowserNotificationPermission>(getBrowserNotificationPermission);
  const [notificationRequesting, setNotificationRequesting] = useState(false);
  const [notificationError, setNotificationError] = useState<string | null>(null);
  const [languageSaving, setLanguageSaving] = useState(false);
  const [languageError, setLanguageError] = useState<string | null>(null);
  const [appUpdateStatus, setAppUpdateStatus] = useState<AppUpdateStatus | null>(
    initialAppUpdateStatus,
  );
  const [codexManagementStatus, setCodexManagementStatus] = useState<CodexManagementStatus | null>(
    null,
  );
  const models = state?.snapshot?.models ?? EMPTY_MODELS;
  const defaultModel = models.find((model) => model.isDefault) ?? models[0];
  const selectedTaskModel = models.find((model) => model.id === taskDefaults.model) ?? defaultModel;

  useEffect(() => {
    if (initialAppUpdateStatus) setAppUpdateStatus(initialAppUpdateStatus);
  }, [initialAppUpdateStatus]);

  useEffect(() => {
    const query = window.matchMedia?.(VERTICAL_SECTIONS_QUERY);
    if (!query) return;
    const update = () => setVerticalSections(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const query = window.matchMedia?.(MOBILE_SECTIONS_QUERY);
    if (!query) return;
    const update = () => setMobileSections(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (sectionParam === activeSection) return;
    const canonicalParams = new URLSearchParams(searchParams);
    canonicalParams.set("section", activeSection);
    setSearchParams(canonicalParams, { replace: true });
  }, [activeSection, searchParams, sectionParam, setSearchParams]);

  useEffect(() => {
    sectionTabRefs.current[activeSection]?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  }, [activeSection, mobileSections, verticalSections]);

  useEffect(() => {
    if (!mobileSections) return;
    const tabs = sectionTabsRef.current;
    if (!tabs) return;

    const updateScrollFades = () => {
      const maxScroll = Math.max(0, tabs.scrollWidth - tabs.clientWidth);
      const scrollLeft = Math.max(0, Math.min(maxScroll, tabs.scrollLeft));
      const fadeSize = Math.min(28, tabs.clientWidth / 2);
      tabs.style.setProperty("--settings-tabs-fade-left", `${Math.min(fadeSize, scrollLeft)}px`);
      tabs.style.setProperty(
        "--settings-tabs-fade-right",
        `${Math.min(fadeSize, maxScroll - scrollLeft)}px`,
      );
    };

    updateScrollFades();
    tabs.addEventListener("scroll", updateScrollFades, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateScrollFades);
    observer?.observe(tabs);
    for (const tab of tabs.children) observer?.observe(tab);
    return () => {
      tabs.removeEventListener("scroll", updateScrollFades);
      observer?.disconnect();
    };
  }, [language, mobileSections]);

  const load = useCallback(
    async (forceRead = false) => {
      if (!application.capabilities.sessionApprovalGrants && !application.isClaude) {
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const current =
          (!application.isCodex && !forceRead && snapshotPermissionsRef.current) ||
          (await api.readPermissionSettings());
        savedPermissionsRef.current = current;
        setSettings(current);
        setSelected(
          current.preset ??
            (application.isGemini || application.isOpen
              ? "ask"
              : application.isClaude
                ? "full-access"
                : "auto"),
        );
      } catch (caught) {
        const localization = localizationRef.current;
        setError(
          caught instanceof Error
            ? (localizeKnownServerText(localization.language, caught.message) ?? caught.message)
            : localization.t("Не удалось загрузить настройки"),
        );
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (application.isCodex || !state?.snapshot?.permissionSettings) return;
    const next = state.snapshot.permissionSettings;
    const previous = savedPermissionsRef.current;
    savedPermissionsRef.current = next;
    setSelected((current) =>
      previous === null || current === previous.preset
        ? (next.preset ?? (application.isGemini || application.isOpen ? "ask" : "full-access"))
        : current,
    );
    setSettings(next);
  }, [state?.snapshot?.permissionSettings]);

  useEffect(() => {
    const current = editableTaskDefaults(state?.snapshot?.taskDefaults ?? {});
    setTaskDefaults(current);
    setSavedTaskDefaults(current);
  }, [state?.snapshot?.taskDefaults]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updatePermissionSettings({
        preset: selected,
        expectedVersion: settings?.version ?? null,
      });
      savedPermissionsRef.current = updated;
      setSettings(updated);
      setSelected(updated.preset ?? selected);
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.code === "conflict") {
        await load(true);
        setError(t("Конфигурация Codex изменилась. Проверьте значение и сохраните ещё раз."));
      } else {
        setError(
          caught instanceof Error
            ? (localizeKnownServerText(language, caught.message) ?? caught.message)
            : t("Не удалось сохранить настройки"),
        );
      }
    } finally {
      setSaving(false);
    }
  }

  async function saveTaskDefaults(event: FormEvent) {
    event.preventDefault();
    setTaskDefaultsSaving(true);
    setTaskDefaultsError(null);
    try {
      const updated = await api.updateTaskDefaults(
        taskDefaultsPatch(savedTaskDefaults, taskDefaults),
      );
      const editable = editableTaskDefaults(updated);
      setTaskDefaults(editable);
      setSavedTaskDefaults(editable);
    } catch (caught) {
      setTaskDefaultsError(
        caught instanceof Error
          ? (localizeKnownServerText(language, caught.message) ?? caught.message)
          : t("Не удалось сохранить настройки новых задач"),
      );
    } finally {
      setTaskDefaultsSaving(false);
    }
  }

  async function enableBrowserNotifications() {
    setNotificationRequesting(true);
    setNotificationError(null);
    try {
      setNotificationPermission(await requestBrowserNotificationPermission());
    } catch {
      setNotificationError(t("Не удалось запросить разрешение у браузера"));
    } finally {
      setNotificationRequesting(false);
    }
  }

  async function changeLanguage(next: UiLanguage) {
    if (next === language || languageSaving) return;
    setLanguageSaving(true);
    setLanguageError(null);
    try {
      const updated = await api.updateUiLanguage({ language: next });
      setLanguage(updated.language);
    } catch (caught) {
      setLanguageError(
        caught instanceof Error
          ? (localizeKnownServerText(language, caught.message) ?? caught.message)
          : t("Не удалось сохранить язык интерфейса"),
      );
    } finally {
      setLanguageSaving(false);
    }
  }

  const changed = settings !== null && settings.preset !== selected;
  const acceptAppUpdateStatus = useCallback(
    (next: AppUpdateStatus) => {
      setAppUpdateStatus(next);
      onAppUpdateStatusChange?.(next);
    },
    [onAppUpdateStatusChange],
  );

  const selectSection = useCallback(
    (section: SettingsSection) => {
      if (section === activeSection) return;
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set("section", section);
      setSearchParams(nextParams, { replace: true });
      settingsScrollRef.current?.scrollTo?.({ top: 0 });
    },
    [activeSection, searchParams, setSearchParams],
  );

  function handleSectionKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === (verticalSections ? "ArrowUp" : "ArrowLeft")) {
      nextIndex = (index - 1 + VISIBLE_SETTINGS_SECTIONS.length) % VISIBLE_SETTINGS_SECTIONS.length;
    } else if (event.key === (verticalSections ? "ArrowDown" : "ArrowRight")) {
      nextIndex = (index + 1) % VISIBLE_SETTINGS_SECTIONS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = VISIBLE_SETTINGS_SECTIONS.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextSection = VISIBLE_SETTINGS_SECTIONS[nextIndex].id;
    selectSection(nextSection);
    sectionTabRefs.current[nextSection]?.focus();
  }

  const sectionTabs = (
    <div className="settings-section-shelf">
      <div
        aria-label={t("Разделы настроек")}
        aria-orientation={verticalSections ? "vertical" : "horizontal"}
        className="settings-section-tabs"
        ref={sectionTabsRef}
        role="tablist"
      >
        {VISIBLE_SETTINGS_SECTIONS.map(({ id, label, Icon }, index) => (
          <button
            aria-controls={`settings-section-panel-${id}`}
            aria-selected={activeSection === id}
            className="settings-section-tab"
            id={`settings-section-tab-${id}`}
            key={id}
            ref={(element) => {
              sectionTabRefs.current[id] = element;
            }}
            role="tab"
            tabIndex={activeSection === id ? 0 : -1}
            type="button"
            onClick={() => selectSection(id)}
            onKeyDown={(event) => handleSectionKeyDown(event, index)}
          >
            <Icon />
            <span>{t(label)}</span>
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <div className="settings-workspace">
      <WorkspaceHeader
        actions={mobileSections ? sectionTabs : undefined}
        leadingIcon={<SlidersIcon />}
        title={t("Настройки")}
        subtitle={t("Приложение, Codex и сервер")}
        onOpenNavigation={onOpenNavigation}
      />
      <section aria-label={t("Настройки")} className="settings-scroll" ref={settingsScrollRef}>
        {!mobileSections && sectionTabs}
        <SettingsManagement onStatusChange={setCodexManagementStatus}>
          <div
            aria-labelledby="settings-section-tab-application"
            className="settings-stack"
            hidden={activeSection !== "application"}
            id="settings-section-panel-application"
            role="tabpanel"
          >
            <SettingsGroup
              description={t(
                "Язык интерфейса синхронизируется через сервер; остальные настройки применяются только на этом устройстве.",
              )}
              icon={<SlidersIcon />}
              title={t("Интерфейс")}
            >
              <SettingsRow
                description={t("Синхронизируется между подключёнными устройствами.")}
                label={t("Язык интерфейса")}
                labelFor="settings-language"
              >
                <select
                  aria-label={t("Язык интерфейса")}
                  disabled={languageSaving}
                  id="settings-language"
                  value={language}
                  onChange={(event) => void changeLanguage(event.target.value as UiLanguage)}
                >
                  <option value="en">English</option>
                  <option value="ru">Русский</option>
                </select>
              </SettingsRow>
              {languageError && (
                <div className="settings-notice danger" role="alert">
                  {languageError}
                </div>
              )}
              <SettingsRow
                description={t("Светлая, тёмная или системная цветовая схема.")}
                label={t("Тема")}
                labelFor="settings-theme"
              >
                <select
                  id="settings-theme"
                  value={theme}
                  onChange={(event) => onThemeChange(event.target.value)}
                >
                  <option value="system">{t("Системная тема")}</option>
                  <option value="light">{t("Светлая тема")}</option>
                  <option value="dark">{t("Тёмная тема")}</option>
                </select>
              </SettingsRow>
              <SettingsRow
                description={t("Расположение списка проектов и задач.")}
                label={t("Боковая панель")}
                labelFor="settings-sidebar-side"
              >
                <select
                  id="settings-sidebar-side"
                  value={sidebarSide}
                  onChange={(event) => onSidebarSideChange(event.target.value as SidebarSide)}
                >
                  <option value="left">{t("Слева")}</option>
                  <option value="right">{t("Справа")}</option>
                </select>
              </SettingsRow>
              <SettingsRow
                description={t("Как проекты расположены в боковой панели.")}
                label={t("Порядок проектов")}
                labelFor="settings-project-order"
              >
                <select
                  id="settings-project-order"
                  value={projectListDirection}
                  onChange={(event) =>
                    onProjectListDirectionChange(event.target.value as ProjectListDirection)
                  }
                >
                  <option value="top-down">{t("Сверху вниз")}</option>
                  <option value="bottom-up">{t("Снизу вверх")}</option>
                </select>
              </SettingsRow>
              <SettingsRow
                description={t(
                  "Объединяет промежуточные рассуждения агента в один компактный блок, заменяя шаг на месте и сворачивая его после ответа.",
                )}
                label={t("Сворачивать ход мыслей")}
                labelFor="settings-collapse-thoughts"
              >
                <span className="skill-switch">
                  <input
                    id="settings-collapse-thoughts"
                    type="checkbox"
                    role="switch"
                    checked={collapseThoughts}
                    onChange={(event) => onCollapseThoughtsChange(event.target.checked)}
                  />
                  <span aria-hidden="true" />
                </span>
              </SettingsRow>
            </SettingsGroup>

            <TypographySettings />

            {!Capacitor.isNativePlatform() && (
              <SettingsGroup
                description={t(
                  "События приходят напрямую с вашего сервера, без Google и внешнего push.",
                )}
                icon={<BellIcon />}
                title={t("Уведомления браузера")}
              >
                {notificationPermission === "granted" && (
                  <div className="settings-notice success" role="status">
                    {t("Уведомления включены. Они приходят, пока вкладка открыта или свёрнута.")}
                  </div>
                )}
                {notificationPermission === "denied" && (
                  <div className="settings-notice danger" role="alert">
                    {t("Уведомления заблокированы. Разрешите их в настройках сайта в браузере.")}
                  </div>
                )}
                {notificationPermission === "unsupported" && (
                  <div className="settings-notice warning" role="status">
                    {t(
                      "Этот браузер не предоставляет системные уведомления для текущего подключения. Некоторые браузеры требуют открыть CodexNest по HTTPS.",
                    )}
                  </div>
                )}
                {notificationError && (
                  <div className="settings-notice danger" role="alert">
                    {notificationError}
                  </div>
                )}
                {notificationPermission === "default" && (
                  <div className="settings-actions">
                    <button
                      className="primary"
                      disabled={notificationRequesting}
                      type="button"
                      onClick={() => void enableBrowserNotifications()}
                    >
                      <ActionLabel
                        idle={t("Разрешить уведомления")}
                        busy={t("Запрашиваем…")}
                        pending={notificationRequesting}
                      />
                    </button>
                  </div>
                )}
              </SettingsGroup>
            )}

            <TranscriptionSettingsCard
              config={transcriptionConfig}
              configError={transcriptionConfigError}
              onChange={onTranscriptionConfigChange}
            />
          </div>

          <div
            aria-labelledby="settings-section-tab-codex"
            className="settings-stack"
            hidden={activeSection !== "codex"}
            id="settings-section-panel-codex"
            role="tabpanel"
          >
            {application.isClaude && activeSection === "codex" && <ClaudeAccountsSettings />}
            {application.isCodex && activeSection === "codex" && <CodexAccountsSettings />}
            {application.isGemini && activeSection === "codex" && <GeminiAccountsSettings />}
            {application.isOpen && activeSection === "codex" && (
              <>
                <OpenProxySettings />
                <OpenConnectionSettings />
              </>
            )}
            <SettingsGroup
              as="form"
              description={t(
                "Эти значения применяются к новым сессиям и задачам на всех подключённых устройствах.",
              )}
              icon={<SlidersIcon />}
              title={t("Новые задачи")}
              onSubmit={saveTaskDefaults}
            >
              <TaskModelSetting
                description={t("Модель, которая будет выбрана для новых сессий.")}
                label={t("Модель сессии")}
                id="settings-session-model"
                disabled={!defaultModel || taskDefaultsSaving}
                models={models}
                value={taskDefaults.model}
                onChange={(model) =>
                  setTaskDefaults((current) => taskDefaultsForModel({ ...current, model }, models))
                }
              />
              {selectedTaskModel?.openRouter && (
                <TaskEndpointSetting
                  model={selectedTaskModel}
                  disabled={taskDefaultsSaving}
                  value={taskDefaults.openRouterEndpoint}
                  onChange={(openRouterEndpoint) =>
                    setTaskDefaults((current) => ({ ...current, openRouterEndpoint }))
                  }
                />
              )}
              <TaskModelSetting
                description={t("Модель для автоматических названий сессий.")}
                label="Title model"
                id="settings-title-model"
                disabled={!defaultModel || taskDefaultsSaving}
                models={models}
                value={taskDefaults.titleModel}
                onChange={(titleModel) =>
                  setTaskDefaults((current) => ({ ...current, titleModel }))
                }
              />
              <SettingsRow
                description={t("Уровень reasoning, выбранный для новых сессий.")}
                label={t("Reasoning по умолчанию")}
                labelFor="settings-reasoning-effort"
              >
                <select
                  disabled={!selectedTaskModel || taskDefaultsSaving}
                  id="settings-reasoning-effort"
                  value={taskDefaults.reasoningEffort ?? ""}
                  onChange={(event) =>
                    setTaskDefaults((current) => ({
                      ...current,
                      reasoningEffort: event.target.value || undefined,
                    }))
                  }
                >
                  <option value="">{t("По умолчанию")}</option>
                  {taskDefaults.reasoningEffort &&
                    !(selectedTaskModel?.reasoningEfforts ?? []).some(
                      (option) => option.value === taskDefaults.reasoningEffort,
                    ) && (
                      <option value={taskDefaults.reasoningEffort}>
                        {taskDefaults.reasoningEffort} — {t("Недоступна")}
                      </option>
                    )}
                  {(selectedTaskModel?.reasoningEfforts ?? []).map((option) => (
                    <option value={option.value} key={option.value}>
                      {option.value}
                    </option>
                  ))}
                </select>
              </SettingsRow>
              {application.isCodex && (
                <SettingsRow
                  description={t("Ускоренные режимы увеличивают расход лимитов.")}
                  label={t("Скорость по умолчанию")}
                  labelFor="settings-service-tier"
                >
                  <select
                    id="settings-service-tier"
                    value={
                      modelServiceTier(selectedTaskModel, taskDefaults.serviceTier)
                        ? (canonicalServiceTier(taskDefaults.serviceTier) ?? "")
                        : ""
                    }
                    disabled={!selectedTaskModel || taskDefaultsSaving}
                    onChange={(event) =>
                      setTaskDefaults((current) => ({
                        ...current,
                        serviceTier: event.target.value || undefined,
                      }))
                    }
                  >
                    <option value="">{t("Обычная")}</option>
                    {fastServiceTier(selectedTaskModel) && <option value="fast">Fast</option>}
                    {modelServiceTier(selectedTaskModel, "ultrafast") && (
                      <option value="ultrafast">Ultrafast</option>
                    )}
                  </select>
                </SettingsRow>
              )}
              {application.isCodex && (
                <SettingsRow
                  description={t("Стиль ответов для новых задач.")}
                  label="Personality"
                  labelFor="settings-personality"
                >
                  <select
                    disabled={!selectedTaskModel?.supportsPersonality || taskDefaultsSaving}
                    id="settings-personality"
                    value={taskDefaults.personality ?? ""}
                    onChange={(event) =>
                      setTaskDefaults((current) => ({
                        ...current,
                        personality: event.target.value || undefined,
                      }))
                    }
                  >
                    <option value="">{t("По умолчанию")}</option>
                    {taskDefaults.personality &&
                      !["friendly", "pragmatic", "none"].includes(taskDefaults.personality) && (
                        <option value={taskDefaults.personality}>
                          {taskDefaults.personality} — {t("Недоступна")}
                        </option>
                      )}
                    <option value="friendly">{t("Дружелюбная")}</option>
                    <option value="pragmatic">{t("Прагматичная")}</option>
                    <option value="none">{t("Без personality")}</option>
                  </select>
                </SettingsRow>
              )}
              {application.supportsKanban && (
                <>
                  <SettingsRow
                    description={t(
                      "Даёт новым задачам доски название и категорию. Без неё название — начало текста задачи.",
                    )}
                    label={t("Классификация задач доски")}
                    labelFor="settings-classify-tasks"
                  >
                    <input
                      id="settings-classify-tasks"
                      type="checkbox"
                      role="switch"
                      checked={taskDefaults.classifyTasks !== false}
                      disabled={taskDefaultsSaving}
                      onChange={(event) =>
                        setTaskDefaults((current) => ({
                          ...current,
                          classifyTasks: event.target.checked ? undefined : false,
                        }))
                      }
                    />
                  </SettingsRow>
                  <TaskModelSetting
                    description={t(
                      "Модель, которая классифицирует задачи доски. По умолчанию — самая быстрая.",
                    )}
                    label={t("Модель классификации")}
                    id="settings-classification-model"
                    disabled={
                      !defaultModel || taskDefaultsSaving || taskDefaults.classifyTasks === false
                    }
                    models={models}
                    value={taskDefaults.classificationModel}
                    onChange={(classificationModel) =>
                      setTaskDefaults((current) => ({ ...current, classificationModel }))
                    }
                  />
                  <TaskModelSetting
                    description={t(
                      "Читает последний ответ задачи доски: ждёт ли агент оператора и опубликовал ли работу. По умолчанию — самая быстрая модель.",
                    )}
                    label={t("Модель проверки задач")}
                    id="settings-reply-check-model"
                    disabled={!defaultModel || taskDefaultsSaving}
                    models={models}
                    value={taskDefaults.replyCheckModel}
                    onChange={(replyCheckModel) =>
                      setTaskDefaults((current) => ({ ...current, replyCheckModel }))
                    }
                  />
                </>
              )}
              {taskDefaultsError && (
                <div className="settings-notice danger" role="alert">
                  {taskDefaultsError}
                </div>
              )}
              <div className="settings-actions">
                <button
                  className="primary"
                  disabled={
                    taskDefaultsSaving ||
                    JSON.stringify(taskDefaults) === JSON.stringify(savedTaskDefaults)
                  }
                  type="submit"
                >
                  <ActionLabel
                    idle={t("Сохранить настройки новых задач")}
                    busy={t("Сохраняем…")}
                    pending={taskDefaultsSaving}
                  />
                </button>
              </div>
            </SettingsGroup>

            {(application.capabilities.sessionApprovalGrants || application.isClaude) && (
              <SettingsGroup
                as="form"
                description={t(
                  application.isClaude
                    ? "Режим сохраняется для новых сессий и применяется к запущенным агентам Claude."
                    : "Выбранный режим применяется ко всем задачам со следующего хода.",
                )}
                icon={<ShieldIcon />}
                title={t("Разрешения Codex")}
                onSubmit={save}
              >
                {loading && (
                  <span className="sr-only" role="status">
                    {t("Загружаем конфигурацию…")}
                  </span>
                )}
                <fieldset
                  className="permission-presets"
                  disabled={loading || saving}
                  aria-busy={loading || undefined}
                >
                  <legend className="sr-only">{t("Режим разрешений")}</legend>
                  {(!application.isCodex ? CLAUDE_PRESETS : PRESETS).map((preset) => (
                    <label
                      className={`permission-preset${selected === preset.id ? " selected" : ""}${preset.id === "full-access" ? " dangerous" : ""}`}
                      key={preset.id}
                    >
                      <input
                        type="radio"
                        name="permission-preset"
                        value={preset.id}
                        checked={selected === preset.id}
                        onChange={() => setSelected(preset.id)}
                      />
                      <span>
                        <strong>{t(preset.title)}</strong>
                        <small>{t(preset.description)}</small>
                      </span>
                    </label>
                  ))}
                </fieldset>

                <div className="settings-feedback-slot">
                  {!loading && settings?.preset === null && (
                    <div className="settings-notice warning" role="status">
                      {t(
                        "Обнаружена нестандартная конфигурация. Выберите один из режимов и сохраните его.",
                      )}
                    </div>
                  )}
                  {settings?.overridden && (
                    <div className="settings-notice warning" role="status">
                      {settings.message
                        ? (localizeKnownServerText(language, settings.message) ?? settings.message)
                        : t("Настройка переопределена управляемой политикой Codex.")}
                    </div>
                  )}
                  {selected === "full-access" && !loading && (
                    <div className="settings-notice danger" role="alert">
                      {t(
                        "Полный доступ снимает ограничения на файлы и сеть. Используйте его только на доверенном сервере.",
                      )}
                    </div>
                  )}
                  {error && (
                    <div className="settings-notice danger" role="alert">
                      {error}
                    </div>
                  )}
                </div>
                <div className="settings-actions">
                  <button
                    className="primary"
                    disabled={loading || saving || !changed}
                    type="submit"
                  >
                    <ActionLabel idle={t("Сохранить")} busy={t("Сохраняем…")} pending={saving} />
                  </button>
                </div>
              </SettingsGroup>
            )}
          </div>

          <div
            aria-labelledby="settings-section-tab-skills"
            className="settings-stack"
            hidden={activeSection !== "skills"}
            id="settings-section-panel-skills"
            role="tabpanel"
          >
            {application.capabilities.skills && (
              <SkillsSettingsCard
                projects={state?.snapshot?.projects ?? []}
                skillsEpoch={state?.skillsEpoch ?? 0}
              />
            )}
          </div>

          <div
            aria-labelledby="settings-section-tab-connection"
            className="settings-stack"
            hidden={activeSection !== "connection"}
            id="settings-section-panel-connection"
            role="tabpanel"
          >
            {application.capabilities.codexManagement && <ProxySettingsCard />}
            <TelegramSettingsCard active={activeSection === "connection"} />

            <SettingsGroup
              description={t("Подключение к CodexNest на этом устройстве.")}
              icon={<ServerIcon />}
              title={t("Сервер")}
            >
              <SettingsRow label={t("Сервер")}>
                <button type="button" onClick={onSwitchServer}>
                  {t("Сменить сервер")}
                </button>
              </SettingsRow>
            </SettingsGroup>
          </div>

          <div
            aria-labelledby="settings-section-tab-maintenance"
            className="settings-stack"
            hidden={activeSection !== "maintenance"}
            id="settings-section-panel-maintenance"
            role="tabpanel"
          >
            {application.capabilities.appUpdates && (
              <ApplicationSettingsCard
                poll={false}
                initialStatus={initialAppUpdateStatus}
                onStatusChange={acceptAppUpdateStatus}
              />
            )}
            {application.capabilities.codexManagement && <CodexSettingsCard />}
            {(application.capabilities.appUpdates || application.capabilities.codexManagement) && (
              <RecoverySettingsCard
                appStatus={appUpdateStatus}
                codexStatus={codexManagementStatus}
              />
            )}
          </div>
        </SettingsManagement>
      </section>
    </div>
  );
}

/** The empty choice keeps the application's default. */
function TaskModelSetting({
  description,
  disabled,
  id,
  label,
  models,
  value = "",
  onChange,
}: {
  description: string;
  disabled: boolean;
  id: string;
  label: string;
  models: ModelOption[];
  value: string | undefined;
  onChange(value: string | undefined): void;
}) {
  const { t } = useI18n();
  const options = [{ value: "", label: t("По умолчанию") }];
  if (value && !models.some((model) => model.id === value)) {
    options.push({ value, label: `${value} — ${t("Недоступна")}` });
  }
  for (const model of models) options.push({ value: model.id, label: model.displayName });

  function choose(next: string) {
    onChange(next || undefined);
  }

  return (
    <SettingsRow description={description} label={label} labelFor={id}>
      {application.isOpen ? (
        <TaskModelPicker
          disabled={disabled}
          id={id}
          label={label}
          options={options}
          value={value}
          onChange={choose}
        />
      ) : (
        <select
          disabled={disabled}
          id={id}
          value={value}
          onChange={(event) => choose(event.currentTarget.value)}
        >
          {options.map((option) => (
            <option value={option.value} key={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </SettingsRow>
  );
}

/** The upstream provider used by every new request and service call. */
function TaskEndpointSetting({
  model,
  disabled,
  value,
  onChange,
}: {
  model: ModelOption;
  disabled: boolean;
  value: string | undefined;
  onChange(value: string | undefined): void;
}) {
  const { language, t } = useI18n();
  const state = useOpenRouterRoutes(model.id);
  const routes = state && "routes" in state ? state.routes : [];
  const selected = routes.find((route) => route.slug === value);
  const rate = new Intl.NumberFormat(language, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });
  const detail = !state
    ? t("Загружаем поставщиков…")
    : "error" in state
      ? t("Не удалось загрузить поставщиков.")
      : selected
        ? t("Вход / выход: ${{input}} / ${{output}} за 1 млн · {{policy}}", {
            input: rate.format(selected.inputPrice),
            output: rate.format(selected.outputPrice),
            policy: t(
              selected.retention === "zero"
                ? "Без обычного хранения (ZDR)"
                : selected.retention === "safety"
                  ? "Хранение для безопасности"
                  : "Политика хранения не подтверждена",
            ),
          })
        : value
          ? t("Этот поставщик не обслуживает выбранную модель — запросы завершатся ошибкой.")
          : t("OpenRouter выбирает маршрут по настройкам конфиденциальности.");
  return (
    <SettingsRow
      description={
        <>
          {t(
            "Все новые запросы и служебные вызовы идут через выбранного поставщика. Если он не обслуживает модель, запрос завершится ошибкой.",
          )}{" "}
          <span role="status">{detail}</span>
        </>
      }
      label={t("Поставщик по умолчанию")}
      labelFor="settings-openrouter-endpoint"
    >
      <select
        disabled={disabled || !state}
        id="settings-openrouter-endpoint"
        value={value ?? ""}
        onChange={(event) => onChange(event.currentTarget.value || undefined)}
      >
        <option value="">{t("Авто · OpenRouter")}</option>
        {value && !selected && <option value={value}>{value}</option>}
        {routes.map((route) => (
          <option key={route.slug} value={route.slug}>
            {route.provider} · {route.slug}
          </option>
        ))}
      </select>
    </SettingsRow>
  );
}

function editableTaskDefaults(value: TaskDefaults): EditableTaskDefaults {
  const next = { ...value };
  if (!application.isClaude && canonicalServiceTier(next.serviceTier))
    next.serviceTier = canonicalServiceTier(next.serviceTier);
  else delete next.serviceTier;
  return next;
}

function taskDefaultsForModel(
  value: EditableTaskDefaults,
  models: ModelOption[],
): EditableTaskDefaults {
  const defaultModel = models.find((model) => model.isDefault) ?? models[0];
  const selectedModel = value.model ? models.find((model) => model.id === value.model) : undefined;
  const effectiveModel = selectedModel ?? defaultModel;
  if (!effectiveModel) return value;
  const next = { ...value };
  if (
    next.reasoningEffort &&
    !effectiveModel.reasoningEfforts.some((option) => option.value === next.reasoningEffort)
  ) {
    delete next.reasoningEffort;
  }
  if (next.personality && !effectiveModel.supportsPersonality) delete next.personality;
  if (next.serviceTier === "ultrafast" && !modelServiceTier(effectiveModel, next.serviceTier))
    delete next.serviceTier;
  return next;
}

function taskDefaultsPatch(
  saved: EditableTaskDefaults,
  current: EditableTaskDefaults,
): UpdateTaskDefaultsRequest {
  return {
    ...(saved.model !== current.model ? { model: current.model ?? null } : {}),
    ...(saved.titleModel !== current.titleModel ? { titleModel: current.titleModel ?? null } : {}),
    ...(saved.classifyTasks !== current.classifyTasks
      ? { classifyTasks: current.classifyTasks ?? null }
      : {}),
    ...(saved.classificationModel !== current.classificationModel
      ? { classificationModel: current.classificationModel ?? null }
      : {}),
    ...(saved.replyCheckModel !== current.replyCheckModel
      ? { replyCheckModel: current.replyCheckModel ?? null }
      : {}),
    ...(saved.openRouterEndpoint !== current.openRouterEndpoint
      ? { openRouterEndpoint: current.openRouterEndpoint ?? null }
      : {}),
    ...(saved.serviceTier !== current.serviceTier
      ? { serviceTier: current.serviceTier ?? null }
      : {}),
    ...(saved.reasoningEffort !== current.reasoningEffort
      ? { reasoningEffort: current.reasoningEffort ?? null }
      : {}),
    ...(saved.personality !== current.personality
      ? { personality: current.personality ?? null }
      : {}),
  };
}

type TranscriptionForm = Omit<UpdateTranscriptionSettingsRequest, "openAiApiKey"> & {
  inputMode: TranscriptionInputMode;
  vocabulary: string;
};

function TranscriptionSettingsCard({
  config,
  configError,
  onChange,
}: {
  config: TranscriptionConfigResponse | null;
  configError: string | null;
  onChange(config: TranscriptionConfigResponse): void;
}) {
  const { api, state } = useConnection();
  const { language, t } = useI18n();
  const [form, setForm] = useState<TranscriptionForm>(() => transcriptionForm(config));
  const [apiKey, setApiKey] = useState("");
  const [removeApiKey, setRemoveApiKey] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const secure = secureServerUrl(api.settings?.baseUrl ?? "");
  const models = state?.snapshot?.models ?? [];

  useEffect(() => {
    if (!config) return;
    setForm(transcriptionForm(config));
    setApiKey("");
    setRemoveApiKey(false);
  }, [config]);

  async function saveTranscriptionSettings(event: FormEvent) {
    event.preventDefault();
    if (!config) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const keyUpdate = apiKey.trim()
        ? { openAiApiKey: apiKey.trim() }
        : removeApiKey
          ? { openAiApiKey: null }
          : {};
      const updated = await api.updateTranscriptionSettings({ ...form, ...keyUpdate });
      onChange(updated);
      setApiKey("");
      setRemoveApiKey(false);
      setNotice(t("Настройки применены на сервере для всех клиентов."));
    } catch (caught) {
      setError(
        caught instanceof Error
          ? (localizeKnownServerText(language, caught.message) ?? caught.message)
          : t("Не удалось сохранить настройки распознавания"),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsGroup
      loading={!config && !configError}
      description={t("Эти настройки общие для всех клиентов и сохраняются на сервере.")}
      icon={<MicrophoneIcon />}
      title={t("Распознавание речи")}
    >
      <div className="settings-feedback-slot">
        {configError && (
          <div className="settings-notice danger" role="alert">
            {t("Не удалось получить настройки распознавания: {{error}}", {
              error: localizeKnownServerText(language, configError) ?? configError,
            })}
          </div>
        )}
        {!config && !configError && (
          <div className="settings-loading compact" role="status">
            <span className="spinner small" />{" "}
            <span className="working-text">{t("Загружаем настройки…")}</span>
          </div>
        )}
      </div>
      <form
        className="transcription-settings-form"
        inert={!config || undefined}
        onSubmit={saveTranscriptionSettings}
      >
        <SettingsRow
          description={t("Где обрабатывается записанное аудио.")}
          label={t("Провайдер")}
          labelFor="settings-transcription-provider"
        >
          <select
            aria-label={t("Провайдер распознавания речи")}
            disabled={saving}
            id="settings-transcription-provider"
            value={form.provider ?? ""}
            onChange={(event) =>
              setForm((current) => ({
                ...current,
                provider: event.target.value as TranscriptionProvider,
              }))
            }
          >
            <option value="" disabled>
              {t("Выберите провайдера")}
            </option>
            <option value="local">{t("Локальная модель")}</option>
            {!application.isClaude && <option value="openai">OpenAI API</option>}
          </select>
        </SettingsRow>

        <div className="transcription-provider-region">
          {form.provider === "local" && (
            <div className="transcription-provider-settings">
              <SettingsRow
                description={t("HTTP-адрес сервиса распознавания на вашем сервере.")}
                label={t("URL локального STT")}
                labelFor="settings-local-stt-url"
              >
                <input
                  aria-label={t("URL локального STT")}
                  disabled={saving}
                  id="settings-local-stt-url"
                  placeholder="http://127.0.0.1:8178/inference"
                  spellCheck={false}
                  value={form.localUrl ?? ""}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      localUrl: event.target.value || null,
                    }))
                  }
                />
              </SettingsRow>
              <SettingsRow
                description={t(
                  "Распознавать после остановки записи или сразу вводить текст в поле во время речи.",
                )}
                label={t("Режим ввода")}
                labelFor="settings-transcription-input-mode"
              >
                <select
                  aria-label={t("Режим ввода")}
                  disabled={saving}
                  id="settings-transcription-input-mode"
                  value={form.inputMode}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      inputMode: event.target.value as TranscriptionInputMode,
                    }))
                  }
                >
                  <option value="record">{t("После записи")}</option>
                  <option value="realtime">{t("В реальном времени")}</option>
                </select>
              </SettingsRow>
              <SettingsRow
                className="settings-row-multiline"
                description={t(
                  "По одному на строку. Для замены вариантов укажите их через «=», например: MEXC = мекс, мэкс.",
                )}
                label={t("Словарь терминов")}
                labelFor="settings-transcription-vocabulary"
              >
                <textarea
                  aria-label={t("Словарь терминов распознавания речи")}
                  disabled={saving}
                  id="settings-transcription-vocabulary"
                  placeholder={t("MEXC = мекс, мэкс\nOpenRouter\nNest Apps")}
                  rows={4}
                  spellCheck={false}
                  value={form.vocabulary}
                  onChange={(event) =>
                    setForm((current) => ({ ...current, vocabulary: event.target.value }))
                  }
                />
              </SettingsRow>
              {form.inputMode !== "realtime" && (
                <>
                  <SettingsRow
                    label={t("Расставлять пунктуацию и исправлять очевидные ошибки через Codex")}
                  >
                    <label className="check settings-check-control">
                      <input
                        checked={form.refineLocal}
                        disabled={saving}
                        type="checkbox"
                        onChange={(event) =>
                          setForm((current) => ({ ...current, refineLocal: event.target.checked }))
                        }
                      />
                      <span className="sr-only">
                        {t("Расставлять пунктуацию и исправлять очевидные ошибки через Codex")}
                      </span>
                    </label>
                  </SettingsRow>
                  {form.refineLocal && (
                    <SettingsRow label={t("Модель улучшения")} labelFor="settings-refinement-model">
                      <select
                        aria-label={t("Модель улучшения расшифровки")}
                        disabled={saving}
                        id="settings-refinement-model"
                        value={form.refinementModel}
                        onChange={(event) =>
                          setForm((current) => ({
                            ...current,
                            refinementModel: event.target.value,
                          }))
                        }
                      >
                        {!models.some((model) => model.id === form.refinementModel) && (
                          <option value={form.refinementModel}>{form.refinementModel}</option>
                        )}
                        {models.map((model) => (
                          <option value={model.id} key={model.id}>
                            {model.displayName}
                          </option>
                        ))}
                      </select>
                    </SettingsRow>
                  )}
                </>
              )}
              <div className="settings-notice" role="status">
                {form.inputMode === "realtime"
                  ? t(
                      "Аудио остаётся на сервере. В режиме реального времени текст сразу появляется в поле ввода без дополнительной обработки моделью.",
                    )
                  : t(
                      "Аудио остаётся на сервере. При включённом улучшении в Codex отправляется только распознанный текст.",
                    )}
              </div>
            </div>
          )}

          {!application.isClaude && form.provider === "openai" && (
            <div className="transcription-provider-settings">
              <SettingsRow label={t("Модель OpenAI")} labelFor="settings-openai-stt-model">
                <select
                  aria-label={t("Модель распознавания OpenAI")}
                  disabled={saving}
                  id="settings-openai-stt-model"
                  value={form.openAiModel}
                  onChange={(event) =>
                    setForm((current) => ({ ...current, openAiModel: event.target.value }))
                  }
                >
                  <option value="gpt-4o-transcribe">{t("gpt-4o-transcribe — точнее")}</option>
                  <option value="gpt-4o-mini-transcribe">
                    {t("gpt-4o-mini-transcribe — дешевле")}
                  </option>
                </select>
              </SettingsRow>
              <SettingsRow
                description={t("Хранится на сервере и не возвращается в интерфейс.")}
                label="OpenAI API key"
                labelFor="settings-openai-api-key"
              >
                <span className="codex-proxy-input">
                  <input
                    aria-label="OpenAI API key"
                    autoComplete="off"
                    disabled={!secure || saving}
                    id="settings-openai-api-key"
                    placeholder={
                      config?.openAiApiKeyConfigured && !removeApiKey
                        ? t("Ключ сохранён; оставьте пустым без изменений")
                        : "sk-…"
                    }
                    spellCheck={false}
                    type={showApiKey ? "text" : "password"}
                    value={apiKey}
                    onChange={(event) => {
                      setApiKey(event.target.value);
                      if (event.target.value) setRemoveApiKey(false);
                    }}
                  />
                  <button
                    disabled={!apiKey}
                    type="button"
                    onClick={() => setShowApiKey((current) => !current)}
                  >
                    <ActionLabel idle={t("Показать")} busy={t("Скрыть")} pending={showApiKey} />
                  </button>
                </span>
              </SettingsRow>
              {config?.openAiApiKeyConfigured && (
                <div className="settings-actions codex-actions transcription-key-actions">
                  <span>{removeApiKey ? t("Ключ будет удалён") : t("API key настроен")}</span>
                  <button
                    disabled={saving}
                    type="button"
                    onClick={() => {
                      setRemoveApiKey((current) => !current);
                      setApiKey("");
                    }}
                  >
                    <ActionLabel
                      idle={t("Удалить ключ")}
                      busy={t("Не удалять")}
                      pending={removeApiKey}
                    />
                  </button>
                </div>
              )}
              {!secure && (
                <div className="settings-notice danger" role="alert">
                  {t("Ввод API key доступен только через HTTPS или локальное подключение.")}
                </div>
              )}
              <div className="settings-notice warning" role="status">
                {t(
                  "Аудио отправляется в OpenAI API и оплачивается отдельно от подписки ChatGPT или Codex.",
                )}
              </div>
            </div>
          )}
        </div>
        <SettingsRow
          description={t("Код языка аудио, например ru или en.")}
          label={t("Язык")}
          labelFor="settings-transcription-language"
        >
          <input
            aria-label={t("Язык распознавания")}
            disabled={saving}
            id="settings-transcription-language"
            maxLength={32}
            placeholder="ru"
            spellCheck={false}
            value={form.language ?? ""}
            onChange={(event) =>
              setForm((current) => ({ ...current, language: event.target.value || null }))
            }
          />
        </SettingsRow>

        <div className="settings-feedback-slot">
          {config?.providers.length === 0 && (
            <div className="settings-notice warning" role="status">
              {t(
                application.isClaude
                  ? "Настройте URL локального STT, чтобы включить микрофон."
                  : "Настройте URL локального STT или OpenAI API key, чтобы включить микрофон.",
              )}
            </div>
          )}
          {config?.provider && !config.providers.includes(config.provider) && (
            <div className="settings-notice danger" role="alert">
              {t(
                "Выбранный провайдер настроен не полностью. Исправьте параметры и сохраните форму.",
              )}
            </div>
          )}
          {error && (
            <div className="settings-notice danger" role="alert">
              {error}
            </div>
          )}
          {notice && !error && (
            <div className="settings-notice success" role="status">
              {notice}
            </div>
          )}
        </div>
        <div className="settings-actions">
          <button className="primary" disabled={saving || !form.provider} type="submit">
            <ActionLabel
              idle={t("Сохранить распознавание")}
              busy={t("Сохраняем…")}
              pending={saving}
            />
          </button>
        </div>
      </form>
    </SettingsGroup>
  );
}

function transcriptionForm(config: TranscriptionConfigResponse | null): TranscriptionForm {
  return {
    provider: config?.provider ?? null,
    localUrl: config?.localUrl ?? null,
    inputMode: config?.inputMode ?? "record",
    vocabulary: config?.vocabulary ?? "",
    openAiModel: config?.openAiModel ?? "gpt-4o-transcribe",
    language: config?.language ?? "ru",
    refineLocal: config?.refineLocal ?? true,
    refinementModel:
      config?.refinementModel ??
      (application.isOpen
        ? ""
        : application.isClaude
          ? "haiku"
          : application.isGemini
            ? "gemini-3-flash"
            : "gpt-5.6-luna"),
  };
}

function secureServerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" ||
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "::1"
    );
  } catch {
    return false;
  }
}

function SettingsManagement({
  children,
  onStatusChange,
}: {
  children: ReactNode;
  onStatusChange(status: CodexManagementStatus): void;
}) {
  return application.capabilities.codexManagement ? (
    <CodexSettingsProvider onStatusChange={onStatusChange}>{children}</CodexSettingsProvider>
  ) : (
    <>{children}</>
  );
}
