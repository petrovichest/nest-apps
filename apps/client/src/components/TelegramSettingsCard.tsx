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

const CHAT_ID_PATTERN = /^-?\d+$/;

export function TelegramSettingsCard({ active = true }: { active?: boolean }) {
  const { api } = useConnection();
  const { language, t } = useI18n();
  const localizationRef = useRef({ language, t });
  localizationRef.current = { language, t };

  const [config, setConfig] = useState<TelegramBotConfigResponse | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [botToken, setBotToken] = useState("");
  const [chatId, setChatId] = useState("");
  const [loading, setLoading] = useState(active);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const mountedRef = useRef(true);
  const loadedApiRef = useRef<typeof api | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active || loadedApiRef.current === api) return;
    let cancelled = false;
    setLoading(true);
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
        },
        (caught) => {
          if (cancelled) return;
          const localization = localizationRef.current;
          setFeedback({
            kind: "error",
            message: errorMessage(
              caught,
              localization.t("Не удалось загрузить настройки Telegram-бота."),
              localization.language,
            ),
          });
        },
      )
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, api]);

  useEffect(() => {
    if (!active || busy !== null || config?.status !== "starting") return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .readTelegramSettings()
        .then((next) => {
          if (!cancelled) setConfig(next);
        })
        .catch(() => undefined);
    }, 1_500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, api, busy, config]);

  const trimmedToken = botToken.trim();
  const trimmedChatId = chatId.trim();
  const tokenConfigured = config?.tokenConfigured ?? false;
  const savedChatId = config?.chatId ?? "";
  const controlsDisabled = loading || busy !== null;
  const dirty =
    config !== null
      ? enabled !== config.enabled || trimmedChatId !== savedChatId || Boolean(trimmedToken)
      : enabled || Boolean(trimmedToken) || Boolean(trimmedChatId);
  const canTest = !controlsDisabled && (tokenConfigured || Boolean(trimmedToken));

  function validateChatId(value: string): boolean {
    if (!value || CHAT_ID_PATTERN.test(value)) return true;
    setFeedback({
      kind: "error",
      message: t("Chat ID должен быть целым числом, например 123456789."),
    });
    return false;
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (controlsDisabled) return;
    if (!validateChatId(trimmedChatId)) return;

    setBusy("save");
    setFeedback(null);
    try {
      const payload: UpdateTelegramBotConfigRequest = {
        enabled,
        chatId: trimmedChatId || null,
        ...(trimmedToken ? { botToken: trimmedToken } : {}),
      };
      const updated = await api.updateTelegramSettings(payload);
      if (!mountedRef.current) return;
      loadedApiRef.current = api;
      setConfig(updated);
      setEnabled(updated.enabled);
      setChatId(updated.chatId ?? "");
      setBotToken("");
      setFeedback({
        kind: "success",
        message: t("Настройки Telegram-бота сохранены."),
      });
    } catch (caught) {
      if (!mountedRef.current) return;
      setFeedback({
        kind: "error",
        message: errorMessage(caught, t("Не удалось сохранить настройки Telegram-бота."), language),
      });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function testConnection() {
    if (!canTest) return;
    if (trimmedChatId && trimmedChatId !== savedChatId && !validateChatId(trimmedChatId)) return;

    setBusy("test");
    setFeedback(null);
    try {
      const payload: TelegramBotTestRequest = {};
      if (trimmedToken) payload.botToken = trimmedToken;
      if (trimmedChatId && trimmedChatId !== savedChatId) payload.chatId = trimmedChatId;
      const result = await api.testTelegramSettings(payload);
      if (!mountedRef.current) return;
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
      if (!mountedRef.current) return;
      setFeedback({
        kind: "error",
        message: errorMessage(caught, t("Не удалось проверить подключение к Telegram."), language),
      });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function clearToken() {
    if (controlsDisabled || !tokenConfigured) return;
    setBusy("clear");
    setFeedback(null);
    try {
      const updated = await api.updateTelegramSettings({ botToken: null, enabled: false });
      if (!mountedRef.current) return;
      loadedApiRef.current = api;
      setConfig(updated);
      setEnabled(updated.enabled);
      setChatId(updated.chatId ?? "");
      setBotToken("");
      setFeedback({
        kind: "success",
        message: t("Токен бота удалён."),
      });
    } catch (caught) {
      if (!mountedRef.current) return;
      setFeedback({
        kind: "error",
        message: errorMessage(caught, t("Не удалось удалить токен бота."), language),
      });
    } finally {
      if (mountedRef.current) setBusy(null);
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

  return (
    <SettingsGroup
      as="form"
      className="telegram-settings-card"
      description={t(
        "Удалённое управление сессиями, проектами и работниками {{app}} через личного Telegram-бота. У каждого приложения Nest свой бот.",
        { app: application.name },
      )}
      icon={<TelegramIcon />}
      loading={loading}
      title={t("Telegram-бот")}
      onSubmit={save}
    >
      {loading && (
        <span className="sr-only" role="status">
          {t("Загружаем настройки Telegram-бота…")}
        </span>
      )}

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
        description={t("Запускает приём команд и уведомлений от бота на этом сервере.")}
        label={t("Включить Telegram-бота")}
        labelFor="settings-telegram-enabled"
      >
        <span className="skill-switch">
          <input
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
        description={tokenDescription}
        label={t("Токен бота")}
        labelFor="settings-telegram-token"
      >
        <input
          autoComplete="new-password"
          disabled={controlsDisabled}
          id="settings-telegram-token"
          placeholder="123456789:AA…"
          spellCheck={false}
          type="password"
          value={botToken}
          onChange={(event) => setBotToken(event.target.value)}
        />
      </SettingsRow>

      <SettingsRow
        description={t("Доступ к боту открыт только этому чату. Остальные сообщения игнорируются.")}
        label={t("Chat ID пользователя")}
        labelFor="settings-telegram-chat-id"
      >
        <input
          disabled={controlsDisabled}
          id="settings-telegram-chat-id"
          inputMode="numeric"
          placeholder="123456789"
          spellCheck={false}
          type="text"
          value={chatId}
          onChange={(event) => setChatId(event.target.value)}
        />
      </SettingsRow>

      <div aria-atomic="true" aria-live="polite" className="telegram-feedback-region">
        {feedback && (
          <div
            className={`settings-notice ${feedback.kind === "error" ? "danger" : "success"}`}
            role={feedback.kind === "error" ? "alert" : "status"}
          >
            {feedback.message}
          </div>
        )}
      </div>

      <div className="settings-actions">
        <button className="primary" disabled={controlsDisabled || !dirty} type="submit">
          <ActionLabel idle={t("Сохранить")} busy={t("Сохраняем…")} pending={busy === "save"} />
        </button>
        <button disabled={!canTest} type="button" onClick={() => void testConnection()}>
          <ActionLabel idle={t("Проверить")} busy={t("Проверяем…")} pending={busy === "test"} />
        </button>
        {tokenConfigured && (
          <button
            className="danger"
            disabled={controlsDisabled}
            type="button"
            onClick={() => void clearToken()}
          >
            <ActionLabel
              idle={t("Удалить токен")}
              busy={t("Удаляем…")}
              pending={busy === "clear"}
            />
          </button>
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
