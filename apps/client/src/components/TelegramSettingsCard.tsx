import { type FormEvent, useEffect, useRef, useState } from "react";

import type {
  TelegramBotConfigResponse,
  TelegramBotConnectionState,
  TelegramBotTestRequest,
  UpdateTelegramBotConfigRequest,
} from "@codexnest/protocol";

import { application } from "../application";
import { useConnection } from "../connection";
import { localizeKnownServerText, useI18n, type Translate } from "../i18n";
import { ActionLabel } from "./ActionLabel";
import { TelegramIcon } from "./Icons";
import { SettingsGroup, SettingsRow } from "./SettingsPresentation";

type BusyAction = "save" | "test" | "clear" | null;
type Feedback = { kind: "success" | "error"; message: string } | null;

const CHAT_ID_PATTERN = /^-?\d{1,20}$/;
const STARTING_POLL_MS = 1_500;

export function TelegramSettingsCard({ active = true }: { active?: boolean }) {
  const { api } = useConnection();
  const { language, t } = useI18n();
  const localizationRef = useRef({ language, t });
  localizationRef.current = { language, t };
  const apiRef = useRef(api);
  apiRef.current = api;

  const [config, setConfig] = useState<TelegramBotConfigResponse | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [botToken, setBotToken] = useState("");
  const [chatId, setChatId] = useState("");
  const [loading, setLoading] = useState(active);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [chatIdInvalid, setChatIdInvalid] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [loadRevision, setLoadRevision] = useState(0);

  const mountedRef = useRef(true);
  const prevApiRef = useRef(api);
  const loadedApiRef = useRef<typeof api | null>(null);
  const tokenInputRef = useRef<HTMLInputElement>(null);
  const clearButtonRef = useRef<HTMLButtonElement>(null);
  const cancelClearButtonRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<"cancel" | "clear-button" | "token-input" | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const apiChanged = prevApiRef.current !== api;
    if (apiChanged) {
      prevApiRef.current = api;
      loadedApiRef.current = null;
      setConfig(null);
      setEnabled(false);
      setBotToken("");
      setChatId("");
      setBusy(null);
      pendingFocusRef.current = null;
      setConfirmClear(false);
      setChatIdInvalid(false);
      setFeedback(null);
      setLoadError(null);
    }

    if (!active) {
      if (apiChanged) setLoading(false);
      return;
    }
    if (loadedApiRef.current === api) return;

    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setFeedback(null);
    void api
      .readTelegramSettings()
      .then(
        (next) => {
          if (cancelled) return;
          loadedApiRef.current = api;
          setConfig(next);
          setEnabled(next.enabled);
          setChatId(next.chatId ?? "");
          setBotToken("");
          setChatIdInvalid(false);
          setConfirmClear(false);
          setLoadError(null);
        },
        (caught) => {
          if (cancelled) return;
          const localization = localizationRef.current;
          setLoadError(
            errorMessage(
              caught,
              localization.t("Не удалось загрузить настройки Telegram-бота."),
              localization.language,
            ),
          );
        },
      )
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, api, loadRevision]);

  const isStarting = config?.status === "starting";

  useEffect(() => {
    if (!active || busy !== null || !isStarting) return;
    let cancelled = false;
    let timer: number | null = null;

    const schedulePoll = () => {
      timer = window.setTimeout(() => {
        void api.readTelegramSettings().then(
          (next) => {
            if (cancelled) return;
            setConfig(next);
            if (next.status === "starting") {
              schedulePoll();
            }
          },
          () => {
            if (!cancelled) {
              schedulePoll();
            }
          },
        );
      }, STARTING_POLL_MS);
    };

    schedulePoll();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [active, api, busy, isStarting]);

  const trimmedToken = botToken.trim();
  const trimmedChatId = chatId.trim();
  const tokenConfigured = config?.tokenConfigured ?? false;
  const savedChatId = config?.chatId ?? "";
  const controlsDisabled = loading || busy !== null || config === null;
  const dirty =
    config !== null &&
    (enabled !== config.enabled || trimmedChatId !== savedChatId || Boolean(trimmedToken));
  const canTest = !controlsDisabled && (tokenConfigured || Boolean(trimmedToken));

  useEffect(() => {
    if (controlsDisabled) return;
    const target = pendingFocusRef.current;
    if (!target) return;
    if (target === "cancel" && confirmClear) {
      pendingFocusRef.current = null;
      cancelClearButtonRef.current?.focus();
    } else if (target === "clear-button" && !confirmClear) {
      pendingFocusRef.current = null;
      clearButtonRef.current?.focus();
    } else if (target === "token-input" && !confirmClear) {
      pendingFocusRef.current = null;
      tokenInputRef.current?.focus();
    }
  }, [confirmClear, controlsDisabled]);

  function validateChatId(value: string): boolean {
    if (!value || CHAT_ID_PATTERN.test(value)) {
      setChatIdInvalid(false);
      return true;
    }
    setChatIdInvalid(true);
    setFeedback({
      kind: "error",
      message: t("Chat ID должен состоять из цифр (от 1 до 20, для групп — со знаком минус)."),
    });
    return false;
  }

  function retryLoad() {
    if (loading) return;
    setLoadError(null);
    setFeedback(null);
    setLoadRevision((current) => current + 1);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (controlsDisabled || config === null) return;
    pendingFocusRef.current = null;
    setConfirmClear(false);
    if (!validateChatId(trimmedChatId)) return;

    const requestApi = api;
    setBusy("save");
    setFeedback(null);
    try {
      const payload: UpdateTelegramBotConfigRequest = {
        enabled,
        chatId: trimmedChatId || null,
        ...(trimmedToken ? { botToken: trimmedToken } : {}),
      };
      const updated = await requestApi.updateTelegramSettings(payload);
      if (!mountedRef.current || apiRef.current !== requestApi) return;
      loadedApiRef.current = requestApi;
      setConfig(updated);
      setEnabled(updated.enabled);
      setChatId(updated.chatId ?? "");
      setBotToken("");
      setChatIdInvalid(false);
      setFeedback({
        kind: "success",
        message: t("Настройки Telegram-бота сохранены."),
      });
    } catch (caught) {
      if (!mountedRef.current || apiRef.current !== requestApi) return;
      setFeedback({
        kind: "error",
        message: errorMessage(caught, t("Не удалось сохранить настройки Telegram-бота."), language),
      });
    } finally {
      if (mountedRef.current && apiRef.current === requestApi) setBusy(null);
    }
  }

  async function testConnection() {
    if (!canTest) return;
    pendingFocusRef.current = null;
    setConfirmClear(false);
    if (trimmedChatId && trimmedChatId !== savedChatId && !validateChatId(trimmedChatId)) return;

    const requestApi = api;
    setBusy("test");
    setFeedback(null);
    try {
      const payload: TelegramBotTestRequest = {};
      if (trimmedToken) payload.botToken = trimmedToken;
      if (trimmedChatId && trimmedChatId !== savedChatId) payload.chatId = trimmedChatId;
      const result = await requestApi.testTelegramSettings(payload);
      if (!mountedRef.current || apiRef.current !== requestApi) return;
      if (result.ok) {
        if (!trimmedToken && result.botUsername) {
          setConfig((current) =>
            current ? { ...current, botUsername: result.botUsername ?? current.botUsername } : null,
          );
        }
        const localized = localizeKnownServerText(language, result.message);
        setFeedback({
          kind: "success",
          message: result.botUsername
            ? t("Подключение к {{bot}} проверено.", {
                bot: formatBotUsername(result.botUsername),
              })
            : localized || t("Подключение к Telegram проверено."),
        });
      } else {
        setFeedback({
          kind: "error",
          message:
            localizeKnownServerText(language, result.message) ||
            t("Не удалось проверить подключение к Telegram."),
        });
      }
    } catch (caught) {
      if (!mountedRef.current || apiRef.current !== requestApi) return;
      setFeedback({
        kind: "error",
        message: errorMessage(caught, t("Не удалось проверить подключение к Telegram."), language),
      });
    } finally {
      if (mountedRef.current && apiRef.current === requestApi) setBusy(null);
    }
  }

  async function clearToken() {
    if (controlsDisabled || !tokenConfigured) return;
    const requestApi = api;
    const previousSavedChatId = config?.chatId ?? "";
    setBusy("clear");
    setFeedback(null);
    try {
      const updated = await requestApi.updateTelegramSettings({ botToken: null, enabled: false });
      if (!mountedRef.current || apiRef.current !== requestApi) return;
      loadedApiRef.current = requestApi;
      setConfig(updated);
      setEnabled(updated.enabled);
      setChatId((current) =>
        current.trim() === previousSavedChatId ? (updated.chatId ?? "") : current,
      );
      setBotToken("");
      pendingFocusRef.current = "token-input";
      setConfirmClear(false);
      setFeedback({
        kind: "success",
        message: t("Токен бота удалён."),
      });
    } catch (caught) {
      if (!mountedRef.current || apiRef.current !== requestApi) return;
      setFeedback({
        kind: "error",
        message: errorMessage(caught, t("Не удалось удалить токен бота."), language),
      });
    } finally {
      if (mountedRef.current && apiRef.current === requestApi) setBusy(null);
    }
  }

  const connectionState: TelegramBotConnectionState = config?.status ?? "disabled";
  const localizedLastError =
    connectionState === "error" && config?.lastError
      ? (localizeKnownServerText(language, config.lastError) ?? config.lastError)
      : null;

  const tokenDescription = tokenConfigured
    ? config?.botUsername
      ? t("Токен сохранён ({{bot}}). Оставьте поле пустым, чтобы не менять его.", {
          bot: formatBotUsername(config.botUsername),
        })
      : t("Токен сохранён на сервере. Оставьте поле пустым, чтобы не менять его.")
    : t("Создайте бота у @BotFather в Telegram и вставьте выданный токен.");

  const activeNotice: Feedback = loadError ? { kind: "error", message: loadError } : feedback;
  const chatIdDescribedBy =
    chatIdInvalid && activeNotice?.kind === "error"
      ? "settings-telegram-chat-id-desc settings-telegram-chat-id-error"
      : "settings-telegram-chat-id-desc";

  return (
    <SettingsGroup
      as="form"
      className="telegram-settings-card"
      description={
        <>
          {t(
            "Удалённое управление сессиями, проектами и работниками {{app}} через личного Telegram-бота. У каждого приложения Nest свой бот.",
            { app: application.name },
          )}
          {loading && (
            <span className="sr-only" role="status">
              {t("Загружаем настройки Telegram-бота…")}
            </span>
          )}
        </>
      }
      icon={<TelegramIcon />}
      loading={loading}
      title={t("Telegram-бот")}
      onSubmit={save}
    >
      <SettingsRow
        description={
          localizedLastError ? (
            <span className="telegram-status-error">{localizedLastError}</span>
          ) : undefined
        }
        label={t("Состояние")}
      >
        <span className="telegram-status-indicator" data-state={config ? connectionState : "idle"}>
          <span aria-hidden="true" className="telegram-status-dot" />
          <span>{config ? statusLabel(config, t) : "—"}</span>
        </span>
      </SettingsRow>

      <SettingsRow
        description={
          <span id="settings-telegram-enabled-desc">
            {t("Запускает приём команд и уведомлений от бота на этом сервере.")}
          </span>
        }
        label={t("Включить Telegram-бота")}
        labelFor="settings-telegram-enabled"
      >
        <span className="skill-switch">
          <input
            aria-describedby="settings-telegram-enabled-desc"
            checked={enabled}
            disabled={controlsDisabled}
            id="settings-telegram-enabled"
            role="switch"
            type="checkbox"
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <span aria-hidden="true" />
        </span>
      </SettingsRow>

      <SettingsRow
        description={<span id="settings-telegram-token-desc">{tokenDescription}</span>}
        label={t("Токен бота")}
        labelFor="settings-telegram-token"
      >
        <input
          aria-describedby="settings-telegram-token-desc"
          autoComplete="new-password"
          disabled={controlsDisabled}
          id="settings-telegram-token"
          placeholder="123456789:AA…"
          ref={tokenInputRef}
          spellCheck={false}
          type="password"
          value={botToken}
          onChange={(event) => setBotToken(event.target.value)}
        />
      </SettingsRow>

      <SettingsRow
        description={
          <span id="settings-telegram-chat-id-desc">
            {t("Доступ к боту открыт только этому чату. Остальные сообщения игнорируются.")}
          </span>
        }
        label={t("Chat ID пользователя")}
        labelFor="settings-telegram-chat-id"
      >
        <input
          aria-describedby={chatIdDescribedBy}
          aria-invalid={chatIdInvalid || undefined}
          disabled={controlsDisabled}
          id="settings-telegram-chat-id"
          placeholder="123456789"
          spellCheck={false}
          type="text"
          value={chatId}
          onChange={(event) => {
            setChatId(event.target.value);
            if (chatIdInvalid) setChatIdInvalid(false);
          }}
        />
      </SettingsRow>

      <div className="settings-actions">
        <button className="primary" disabled={controlsDisabled || !dirty} type="submit">
          <ActionLabel idle={t("Сохранить")} busy={t("Сохраняем…")} pending={busy === "save"} />
        </button>
        <button disabled={!canTest} type="button" onClick={() => void testConnection()}>
          <ActionLabel idle={t("Проверить")} busy={t("Проверяем…")} pending={busy === "test"} />
        </button>
        {tokenConfigured && !confirmClear && (
          <button
            className="danger"
            disabled={controlsDisabled}
            ref={clearButtonRef}
            type="button"
            onClick={() => {
              pendingFocusRef.current = "cancel";
              setConfirmClear(true);
              setFeedback(null);
            }}
          >
            {t("Удалить токен")}
          </button>
        )}
        {!loading && config === null && loadError !== null && (
          <button type="button" onClick={retryLoad}>
            {t("Повторить")}
          </button>
        )}
      </div>

      {confirmClear && tokenConfigured && (
        <div
          aria-labelledby="settings-telegram-clear-warning"
          className="settings-notice danger telegram-confirm-clear"
          role="group"
        >
          <p id="settings-telegram-clear-warning">{t("Токен будет удалён, а бот остановлен.")}</p>
          <div className="telegram-confirm-actions">
            <button
              className="danger"
              disabled={controlsDisabled}
              type="button"
              onClick={() => void clearToken()}
            >
              <ActionLabel idle={t("Удалить")} busy={t("Удаляем…")} pending={busy === "clear"} />
            </button>
            <button
              disabled={controlsDisabled}
              ref={cancelClearButtonRef}
              type="button"
              onClick={() => {
                pendingFocusRef.current = "clear-button";
                setConfirmClear(false);
              }}
            >
              {t("Отмена")}
            </button>
          </div>
        </div>
      )}

      <div className="telegram-feedback-region">
        {activeNotice && (
          <div
            className={`settings-notice ${activeNotice.kind === "error" ? "danger" : "success"}`}
            id={chatIdInvalid ? "settings-telegram-chat-id-error" : "settings-telegram-feedback"}
            role={activeNotice.kind === "error" ? "alert" : "status"}
          >
            {activeNotice.message}
          </div>
        )}
      </div>
    </SettingsGroup>
  );
}

function formatBotUsername(username: string): string {
  const cleaned = username.trim().replace(/^@+/, "");
  return `@${cleaned}`;
}

function statusLabel(config: TelegramBotConfigResponse, t: Translate): string {
  if (config.status === "starting") return t("Подключается…");
  if (config.status === "connected") {
    return config.botUsername
      ? t("Подключён ({{bot}})", { bot: formatBotUsername(config.botUsername) })
      : t("Подключён");
  }
  if (config.status === "error") return t("Ошибка");
  return t("Отключён");
}

function errorMessage(error: unknown, fallback: string, language: "en" | "ru"): string {
  if (error instanceof Error && error.message.trim()) {
    return localizeKnownServerText(language, error.message) ?? error.message;
  }
  return fallback;
}
