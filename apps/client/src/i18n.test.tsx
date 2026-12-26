import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import {
  I18nProvider,
  localizeKnownServerText,
  readInitialLanguage,
  translate,
  useI18n,
} from "./i18n";

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = "";
});

describe("interface localization", () => {
  it("defaults fresh clients to English and preserves Russian for legacy clients", () => {
    expect(readInitialLanguage()).toBe("en");

    localStorage.setItem("codexnest.theme", "dark");
    expect(readInitialLanguage()).toBe("ru");

    localStorage.setItem("codexnest.uiLanguage", "en");
    expect(readInitialLanguage()).toBe("en");
  });

  it("translates variables and changes the document language", () => {
    expect(translate("en", "Показать ещё {{count}}", { count: 3 })).toBe("Show 3 more");
    expect(translate("en", "Это сообщение уже отправлено")).toBe(
      "This message has already been sent",
    );

    render(
      <I18nProvider>
        <LanguageProbe />
      </I18nProvider>,
    );
    expect(screen.getByText("Settings")).toBeInTheDocument();
    expect(document.documentElement.lang).toBe("en");

    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("Настройки")).toBeInTheDocument();
    expect(document.documentElement.lang).toBe("ru");
    expect(localStorage.getItem("codexnest.uiLanguage")).toBe("ru");
  });

  it("localizes the Team shutdown conflict", () => {
    expect(
      localizeKnownServerText(
        "en",
        "Нельзя выключить Team, пока субагенты работают или их результаты ещё не обработаны. Попросите главного агента завершить или отменить их.",
      ),
    ).toBe(
      "Team mode cannot be disabled while subagents are running or their results are still pending. Ask the root agent to finish or cancel them.",
    );
  });

  it("localizes a recording without detected speech", () => {
    expect(localizeKnownServerText("ru", "No speech was detected in the recording")).toBe(
      "В записи не обнаружена речь. Проверьте микрофон и запишите ещё раз.",
    );
    expect(localizeKnownServerText("en", "No speech was detected in the recording")).toBe(
      "No speech was detected. Check your microphone and record again.",
    );
  });

  it("localizes voice upload conflicts and saved recording discard labels", () => {
    expect(
      localizeKnownServerText("ru", "Voice upload ID was reused for a different recording"),
    ).toBe(
      "Идентификатор голосовой записи уже использован для другой записи. Удалите сохранённую запись и запишите новую.",
    );
    expect(
      localizeKnownServerText("en", "Voice upload ID was reused for a different recording"),
    ).toBe(
      "This voice upload ID was already used for a different recording. Discard the saved recording and record a new one.",
    );
    expect(localizeKnownServerText("ru", "Voice upload id belongs to another thread")).toBe(
      "Сохранённая голосовая запись относится к другой сессии. Удалите её и запишите новую.",
    );
    expect(localizeKnownServerText("en", "Voice upload id belongs to another thread")).toBe(
      "This saved voice recording belongs to another session. Discard it and record a new one.",
    );
    expect(localizeKnownServerText("ru", "Draft changed before the recording upload")).toBe(
      "Черновик изменился; сохранённая запись не была потеряна. Повторите восстановление.",
    );
    expect(localizeKnownServerText("en", "Draft changed before the recording upload")).toBe(
      "The draft changed before voice upload; your saved recording was not lost. Retry recovery.",
    );
    expect(localizeKnownServerText("ru", "Draft changed on another device")).toBe(
      "Черновик изменился; сохранённая запись не была потеряна. Повторите восстановление.",
    );
    expect(localizeKnownServerText("en", "Draft changed on another device")).toBe(
      "The draft changed before voice upload; your saved recording was not lost. Retry recovery.",
    );
    expect(localizeKnownServerText("ru", "Черновик изменился на другом устройстве.")).toBe(
      "Черновик изменился; сохранённая запись не была потеряна. Повторите восстановление.",
    );
    expect(localizeKnownServerText("en", "Черновик изменился на другом устройстве.")).toBe(
      "The draft changed before voice upload; your saved recording was not lost. Retry recovery.",
    );
    expect(translate("en", "Удалить запись")).toBe("Discard recording");
    expect(translate("en", "Удалить сохранённую запись")).toBe("Discard saved recording");
    expect(translate("en", "Не удалось удалить сохранённую запись")).toBe(
      "Failed to discard the saved recording",
    );
    expect(translate("en", "Повторяем…")).toBe("Retrying…");
    expect(translate("en", "Не удалось повторить обработку записи")).toBe(
      "Failed to retry recording processing",
    );
    expect(
      localizeKnownServerText(
        "ru",
        "Voice input is already being queued; manage its message in the queue",
      ),
    ).toBe("Голосовое сообщение уже добавляется в очередь. Управляйте им в очереди сообщений.");
    expect(
      localizeKnownServerText(
        "en",
        "Voice input is already being queued; manage its message in the queue",
      ),
    ).toBe("Voice input is already being queued; manage its message in the queue.");
    expect(
      localizeKnownServerText(
        "ru",
        "Retry or reconcile the previous voice delivery before creating another",
      ),
    ).toBe(
      "Сначала повторите или удалите предыдущую голосовую запись, прежде чем отправлять новую.",
    );
    expect(
      localizeKnownServerText(
        "en",
        "Retry or reconcile the previous voice delivery before creating another",
      ),
    ).toBe("Retry or discard the previous voice delivery before sending another.");
    expect(
      localizeKnownServerText("ru", "Voice transcription failed; the recording is saved for retry"),
    ).toBe("Не удалось распознать голосовое сообщение; запись сохранена — можно повторить.");
    expect(
      localizeKnownServerText("en", "Voice transcription failed; the recording is saved for retry"),
    ).toBe("Voice transcription failed; the recording is saved for retry.");
    expect(localizeKnownServerText("ru", "Voice recording is no longer available")).toBe(
      "Голосовая запись больше недоступна.",
    );
    expect(localizeKnownServerText("en", "Voice recording is no longer available")).toBe(
      "Voice recording is no longer available.",
    );
    expect(localizeKnownServerText("ru", "Recording is no longer available")).toBe(
      "Голосовая запись больше недоступна.",
    );
    expect(localizeKnownServerText("ru", "Voice transcription failed")).toBe(
      "Не удалось распознать голосовое сообщение.",
    );
    expect(localizeKnownServerText("en", "Voice transcription failed")).toBe(
      "Voice transcription failed.",
    );
  });

  it("localizes Fast mode availability and usage", () => {
    expect(translate("en", "Fast mode по умолчанию")).toBe("Fast mode by default");
    expect(translate("en", "Ускоряет ответы Codex и увеличивает расход лимитов.")).toBe(
      "Speeds up Codex responses and increases quota usage.",
    );
    expect(localizeKnownServerText("ru", "Fast mode is not supported by the selected model")).toBe(
      "Fast mode недоступен для этой модели.",
    );
  });

  it("localizes reliable fork choices and pending states", () => {
    expect(translate("en", "Создать ветку")).toBe("Create a fork");
    expect(translate("en", "Компактная")).toBe("Compact");
    expect(translate("en", "Полная история")).toBe("Full history");
    expect(translate("en", "Сверяем контекст")).toBe("Reconciling context");
    expect(translate("en", "Контекст перенесён в сжатом виде из исходной ветки.")).toBe(
      "Context was transferred from the source branch in compressed form.",
    );
  });

  it("localizes rich Team result metadata", () => {
    expect(translate("en", "Статус результата: {{status}}", { status: "Partial" })).toBe(
      "Result status: Partial",
    );
    expect(translate("en", "Проверки результата")).toBe("Result checks");
    expect(translate("en", "Показано {{shown}} из {{total}}", { shown: 20, total: 24 })).toBe(
      "Showing 20 of 24",
    );
    expect(translate("en", "Изменения интегрированы")).toBe("Changes integrated");
    expect(translate("en", "Исчерпан бюджет токенов")).toBe("Token budget exhausted");
  });

  it("describes the shared Claude APK release and server rollback accurately", () => {
    expect(
      translate(
        "en",
        "Сервер, веб-интерфейс и APK выпускаются из одной проверенной CI-сборки. При неудачном обновлении сервер автоматически возвращается к предыдущей версии.",
      ),
    ).toBe(
      "The server, web interface, and APK are released from the same verified CI build. If a server update fails, the server automatically returns to the previous version.",
    );
  });

  it("localizes realtime speech input mode settings and server errors", () => {
    expect(translate("en", "Режим ввода")).toBe("Input mode");
    expect(
      translate(
        "en",
        "Распознавать после остановки записи или сразу вводить текст в поле во время речи.",
      ),
    ).toBe("Transcribe after stopping or stream text directly into the input while speaking.");
    expect(translate("en", "После записи")).toBe("After recording");
    expect(translate("en", "В реальном времени")).toBe("Real-time");
    expect(
      localizeKnownServerText("ru", "Realtime speech recognition requires a local STT server"),
    ).toBe("Распознавание речи в реальном времени требует локальный STT-сервер");
    expect(
      localizeKnownServerText("en", "Realtime speech recognition requires a local STT server"),
    ).toBe("Realtime speech recognition requires a local STT server");
    expect(
      localizeKnownServerText("ru", "Local STT server does not support realtime streaming"),
    ).toBe("Локальный STT-сервер не поддерживает потоковое распознавание в реальном времени");
    expect(
      localizeKnownServerText("en", "Local STT server does not support realtime streaming"),
    ).toBe("Local STT server does not support realtime streaming");
  });

  it("localizes speech term dictionary settings and size errors", () => {
    expect(translate("en", "Словарь терминов")).toBe("Term dictionary");
    expect(translate("en", "Словарь терминов распознавания речи")).toBe(
      "Speech recognition term dictionary",
    );
    expect(
      translate(
        "en",
        "По одному на строку. Для замены вариантов укажите их через «=», например: MEXC = мекс, мэкс.",
      ),
    ).toBe('One term per line. Add spoken variants after "=", e.g. MEXC = meks.');
    expect(translate("en", "MEXC = мекс, мэкс\nOpenRouter\nNest Apps")).toBe(
      "MEXC = meks\nOpenRouter\nNest Apps",
    );
    expect(localizeKnownServerText("ru", "Vocabulary is too large")).toBe(
      "Словарь терминов слишком большой (максимум 16 КБ). Сократите список и сохраните снова.",
    );
    expect(localizeKnownServerText("en", "Vocabulary is too large")).toBe(
      "Term dictionary is too large (maximum 16 KiB). Shorten the list and save again.",
    );
    expect(localizeKnownServerText("ru", "Vocabulary must be at most 16 KiB")).toBe(
      "Словарь терминов слишком большой (максимум 16 КБ). Сократите список и сохраните снова.",
    );
    expect(localizeKnownServerText("en", "Vocabulary must be at most 16 KiB")).toBe(
      "Term dictionary is too large (maximum 16 KiB). Shorten the list and save again.",
    );
  });

  it("localizes scheduled task UI strings and server errors", () => {
    expect(translate("en", "Расписание")).toBe("Schedules");
    expect(translate("en", "Задача по расписанию: {{name}}", { name: "Audit" })).toBe(
      "Scheduled task: Audit",
    );
    expect(translate("en", "Перенести в {{app}}", { app: "CodexNest" })).toBe(
      "Transfer to CodexNest",
    );
    expect(translate("en", "Исполнитель задачи")).toBe("Assignee");
    expect(localizeKnownServerText("ru", "Scheduled task is already running")).toBe(
      "Задача по расписанию уже выполняется",
    );
    expect(localizeKnownServerText("en", "Scheduled task is already running")).toBe(
      "Scheduled task is already running",
    );
    expect(localizeKnownServerText("ru", "The session engine is not ready")).toBe(
      "Движок сессий ещё не готов",
    );
    expect(
      localizeKnownServerText(
        "ru",
        "This scheduled task belongs to ClaudeNest. Transfer it to CodexNest before running it here.",
      ),
    ).toBe("Эта задача принадлежит ClaudeNest. Перенесите её в CodexNest, чтобы запускать здесь.");
    expect(
      localizeKnownServerText(
        "ru",
        "Scheduled task memory is 70000 bytes, exceeding the 65536-byte limit",
      ),
    ).toMatch(
      /Память задачи занимает 70[\s\u00a0]000 байт и превышает лимит 65[\s\u00a0]536 байт\./,
    );
    expect(translate("en", "Существующая сессия")).toBe("Existing session");
    expect(translate("en", "В сессию: {{title}}", { title: "Release chat" })).toBe(
      "Into session: Release chat",
    );
    expect(translate("en", "Выберите существующую сессию.")).toBe("Select an existing session.");
    expect(localizeKnownServerText("ru", "Target session was not found in this application")).toBe(
      "Целевая сессия не найдена в этом приложении",
    );
    expect(
      localizeKnownServerText("ru", "Scheduled task target must be a standalone session"),
    ).toBe("Целью задачи может быть только обычная самостоятельная сессия");
    expect(
      localizeKnownServerText(
        "ru",
        "schedule_self_update cannot change assignee; use schedule_propose_update instead",
      ),
    ).toBe("schedule_self_update не может менять исполнителя; используйте schedule_propose_update");
  });

  it("localizes reserve account labels and auto-switch description", () => {
    expect(translate("en", "Резервный")).toBe("Reserve");
    expect(translate("en", "Использовать в последнюю очередь")).toBe("Use as reserve");
    expect(translate("en", "Убрать из резерва")).toBe("Remove from reserve");
    expect(
      translate(
        "en",
        "Сначала тратится аккаунт, у которого 5-часовой лимит сбросится раньше; резервные используются в последнюю очередь; при лимите или потере авторизации — другой доступный.",
      ),
    ).toBe(
      "Use the account whose 5-hour quota resets first; reserve accounts are used last; switch to another available account when limited or signed out.",
    );
  });

  it("localizes the previous sessions toggle in Active", () => {
    expect(translate("en", "Показать предыдущие")).toBe("Show previous");
    expect(translate("en", "Скрыть предыдущие")).toBe("Hide previous");
  });

  it("localizes Telegram bot server messages in both RU and EN without raw field names", () => {
    expect(
      localizeKnownServerText(
        "ru",
        "Bot token and chat ID are required to enable the Telegram bot",
      ),
    ).toBe("Чтобы включить Telegram-бота, укажите токен бота и Chat ID.");
    expect(
      localizeKnownServerText(
        "en",
        "Bot token and chat ID are required to enable the Telegram bot",
      ),
    ).toBe("Enter a bot token and Chat ID to enable the Telegram bot.");

    expect(localizeKnownServerText("ru", "botToken must be a valid non-empty token")).toBe(
      "Укажите корректный токен Telegram-бота.",
    );
    expect(localizeKnownServerText("en", "botToken must be a valid non-empty token")).toBe(
      "Enter a valid Telegram bot token.",
    );
    expect(localizeKnownServerText("en", "Укажите корректный токен Telegram-бота.")).toBe(
      "Enter a valid Telegram bot token.",
    );

    expect(
      localizeKnownServerText(
        "ru",
        "chatId must be a numeric Telegram chat ID (1 to 20 digits, optional leading minus)",
      ),
    ).toBe("Chat ID должен состоять из цифр (от 1 до 20, для групп — со знаком минус).");
    expect(
      localizeKnownServerText(
        "en",
        "chatId must be a numeric Telegram chat ID (1 to 20 digits, optional leading minus)",
      ),
    ).toBe("Chat ID must contain 1 to 20 digits (with an optional leading minus for groups).");

    expect(localizeKnownServerText("ru", "Укажите корректный числовой chatId.")).toBe(
      "Укажите корректный числовой Chat ID.",
    );
    expect(localizeKnownServerText("en", "Укажите корректный числовой chatId.")).toBe(
      "Enter a valid numeric Chat ID.",
    );

    expect(localizeKnownServerText("ru", "Тестовое сообщение успешно отправлено.")).toBe(
      "Тестовое сообщение успешно отправлено.",
    );
    expect(localizeKnownServerText("en", "Тестовое сообщение успешно отправлено.")).toBe(
      "Test message sent successfully.",
    );

    expect(localizeKnownServerText("ru", "Тестовое сообщение отправлено от @my_nest_bot.")).toBe(
      "Тестовое сообщение отправлено от @my_nest_bot.",
    );
    expect(localizeKnownServerText("en", "Тестовое сообщение отправлено от @my_nest_bot.")).toBe(
      "Test message sent from @my_nest_bot.",
    );
  });
});

function LanguageProbe() {
  const { language, setLanguage, t } = useI18n();
  return (
    <button type="button" onClick={() => setLanguage(language === "en" ? "ru" : "en")}>
      {t("Настройки")}
    </button>
  );
}
