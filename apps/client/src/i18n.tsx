import { application, applicationText } from "./application";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

import type { UiLanguage } from "@codexnest/protocol";

const LANGUAGE_KEY = `${application.storagePrefix}.uiLanguage`;
const LEGACY_INSTALLATION_KEYS = [
  `${application.storagePrefix}.serverUrl`,
  `${application.storagePrefix}.theme`,
  `${application.storagePrefix}.sidebarSide`,
  `${application.storagePrefix}.projectListDirection`,
  `${application.storagePrefix}.sessionListMode`,
  `${application.storagePrefix}.layoutDefaultsVersion`,
  `${application.storagePrefix}.notificationPromptDismissed`,
];

const ENGLISH: Record<string, string> = {
  "Telegram-бот": "Telegram bot",
  "Удалённое управление сессиями, проектами и работниками {{app}} через личного Telegram-бота. У каждого приложения Nest свой бот.":
    "Remotely manage {{app}} sessions, projects, and workers through your own Telegram bot. Each Nest app uses its own bot.",
  "Загружаем настройки Telegram-бота…": "Loading Telegram bot settings…",
  Отключён: "Disabled",
  "Подключается…": "Connecting…",
  Подключён: "Connected",
  "Подключён ({{bot}})": "Connected ({{bot}})",
  "Включить Telegram-бота": "Enable Telegram bot",
  "Запускает приём команд и уведомлений от бота на этом сервере.":
    "Starts receiving bot commands and sending notifications on this server.",
  "Токен бота": "Bot token",
  "Токен сохранён ({{bot}}). Оставьте поле пустым, чтобы не менять его.":
    "Token saved ({{bot}}). Leave blank to keep the current token.",
  "Токен сохранён на сервере. Оставьте поле пустым, чтобы не менять его.":
    "Token saved on the server. Leave blank to keep the current token.",
  "Создайте бота у @BotFather в Telegram и вставьте выданный токен.":
    "Create a bot with @BotFather in Telegram and paste the issued token.",
  "Chat ID пользователя": "User Chat ID",
  "Доступ к боту открыт только этому чату. Остальные сообщения игнорируются.":
    "Only this chat can access the bot. Messages from other chats are ignored.",
  Проверить: "Test",
  "Удалить токен": "Remove token",
  "Токен будет удалён, а бот остановлен.": "The token will be removed and the bot will be stopped.",
  "Настройки Telegram-бота сохранены.": "Telegram bot settings saved.",
  "Токен бота удалён.": "Bot token removed.",
  "Подключение к {{bot}} проверено.": "Connection to {{bot}} verified.",
  "Подключение к Telegram проверено.": "Telegram connection verified.",
  "Чтобы включить Telegram-бота, укажите токен бота и Chat ID.":
    "Enter a bot token and Chat ID to enable the Telegram bot.",
  "Укажите корректный токен Telegram-бота.": "Enter a valid Telegram bot token.",
  "Chat ID должен состоять из цифр (от 1 до 20, для групп — со знаком минус).":
    "Chat ID must contain 1 to 20 digits (with an optional leading minus for groups).",
  "Укажите корректный числовой Chat ID.": "Enter a valid numeric Chat ID.",
  "Тестовое сообщение успешно отправлено.": "Test message sent successfully.",
  "Тестовое сообщение отправлено от {{bot}}.": "Test message sent from {{bot}}.",
  "Chat ID должен быть целым числом, например 123456789.":
    "Chat ID must be an integer, for example 123456789.",
  "Не удалось загрузить настройки Telegram-бота.": "Could not load Telegram bot settings.",
  "Не удалось сохранить настройки Telegram-бота.": "Could not save Telegram bot settings.",
  "Не удалось проверить подключение к Telegram.": "Could not verify Telegram connection.",
  "Не удалось удалить токен бота.": "Could not remove bot token.",
  "Сворачивать ход мыслей": "Collapse agent thoughts",
  "Объединяет промежуточные рассуждения агента в один компактный блок, заменяя шаг на месте и сворачивая его после ответа.":
    "Groups intermediate agent thoughts into one compact block, replacing each step in place and collapsing it after the reply.",
  "Ход мыслей": "Thoughts",
  "шаг {{count}}": "step {{count}}",
  "{{count}} шаг": "{{count}} step",
  "{{count}} шага": "{{count}} steps",
  "{{count}} шагов": "{{count}} steps",
  "Шаг {{count}}": "Step {{count}}",
  сейчас: "now",
  "Перейти к сообщению задачи": "Jump to task message",
  Расписание: "Schedules",
  "Задача по расписанию": "Scheduled task",
  "Задача по расписанию: {{name}}": "Scheduled task: {{name}}",
  "Список задач по расписанию": "Scheduled tasks list",
  "Поиск задач по названию или проекту": "Search tasks by name or project",
  "Поиск по названию или проекту": "Search by name or project",
  "Проект: {{name}}": "Project: {{name}}",
  "Сбросить фильтр по проекту": "Clear project filter",
  "Загружаем задачи по расписанию…": "Loading scheduled tasks…",
  "Задач по расписанию пока нет": "No scheduled tasks yet",
  "Измените запрос или сбросьте фильтр проекта.": "Try another query or clear the project filter.",
  "Создайте первую задачу, чтобы агент запускался автоматически по расписанию и хранил свою память между запусками.":
    "Create your first task so an agent runs automatically on a schedule and keeps its memory across runs.",
  "Выключить задачу «{{name}}»": "Disable task “{{name}}”",
  "Включить задачу «{{name}}»": "Enable task “{{name}}”",
  Выключена: "Disabled",
  Включена: "Enabled",
  "Следующий: {{date}}": "Next: {{date}}",
  "Следующий: не запланирован": "Next: not scheduled",
  "Перенести сюда": "Transfer here",
  "Запустить сейчас": "Run now",
  "Запускаем…": "Starting…",
  "К списку": "Back to list",
  "Возможно, она была удалена или ссылка устарела.":
    "It may have been deleted or the link may be out of date.",
  "Выберите задачу": "Select a task",
  "Выберите задачу из списка слева, чтобы изменить расписание, память и историю запусков, или создайте новую.":
    "Select a task from the list to edit its schedule, memory, and run history, or create a new one.",
  "Однократно · {{date}}": "Once · {{date}}",
  "Каждые {{count}} мин": "Every {{count}} min",
  "Каждые {{count}} ч": "Every {{count}} h",
  "Каждые {{count}} дн": "Every {{count}} d",
  "Ежедневно в {{time}}": "Daily at {{time}}",
  "По будням в {{time}}": "Weekdays at {{time}}",
  "По дням ({{days}}) в {{time}}": "On {{days}} at {{time}}",
  "Cron: {{expression}}": "Cron: {{expression}}",
  Пн: "Mon",
  Вт: "Tue",
  Ср: "Wed",
  Чт: "Thu",
  Пт: "Fri",
  Сб: "Sat",
  Вс: "Sun",
  "Укажите корректные дату и время запуска.": "Enter a valid launch date and time.",
  "Интервал должен быть от 1 минуты до 30 дней (43 200 минут).":
    "Interval must be between 1 minute and 30 days (43,200 minutes).",
  "Cron-выражение должно содержать 5 полей (минута час день месяц день_недели).":
    "Cron expression must have 5 fields (minute hour day month weekday).",
  "Выберите работника проекта.": "Select a project worker.",
  Завершён: "Completed",
  Пропущен: "Skipped",
  "По расписанию": "Scheduled",
  Вручную: "Manual",
  Догоняющий: "Catch-up",
  "Выполнить один раз при возвращении": "Run once on catch-up",
  "Пропускать пропущенные": "Skip missed runs",
  Всегда: "Always",
  "Только ошибки и внимание": "Errors & attention only",
  "Не уведомлять": "Never notify",
  "Обычная сессия": "Regular session",
  "Существующая сессия": "Existing session",
  "В сессию: {{title}}": "Into session: {{title}}",
  "Выберите существующую сессию.": "Select an existing session.",
  "Найти сессию": "Find a session",
  "Сессии не найдены": "No sessions found",
  "Выберите сессию": "Select a session",
  "В архиве": "Archived",
  "Выбранная сессия (не найдена в списке)": "Selected session (not found in list)",
  "Целевая сессия ({{app}})": "Target session ({{app}})",
  "Сессия принадлежит {{app}}. Перенесите задачу в текущее приложение, чтобы выбрать локальную сессию.":
    "This session belongs to {{app}}. Transfer the task to the current app to pick a local session.",
  "Эта сессия в архиве. При срабатывании задача автоматически доставит сообщение и вернёт сессию из архива.":
    "This session is archived. When the schedule triggers, the message will be delivered and the session will be unarchived automatically.",
  "Сообщение будет доставлено в выбранную сессию. Если она окажется в архиве, задача автоматически разархивирует её.":
    "The message will be delivered into the selected session. If it gets archived, the task will unarchive it automatically.",
  "В этом проекте пока нет сессий. Создайте сессию или выберите другой тип исполнителя.":
    "This project has no sessions yet. Create a session or choose another assignee type.",
  "Например, утренняя проверка релизов": "For example, morning release check",
  Промпт: "Prompt",
  "Что агент должен сделать при каждом запуске…": "What the agent should do on each run…",
  "Тип расписания": "Schedule type",
  Однократно: "Once",
  Периодически: "Interval",
  "Дата и время запуска": "Launch date and time",
  "Интервал запуска": "Run interval",
  "Единицы интервала": "Interval units",
  Минуты: "Minutes",
  Часы: "Hours",
  Дни: "Days",
  "От 1 минуты до 30 дней (43 200 минут).": "From 1 minute to 30 days (43,200 minutes).",
  "Шаблон расписания": "Schedule preset",
  Ежедневно: "Daily",
  "По будням": "Weekdays",
  "По дням недели": "By weekdays",
  "Время запуска": "Run time",
  "Дни недели": "Days of week",
  "Cron-выражение (5 полей)": "Cron expression (5 fields)",
  "Часовой пояс": "Timezone",
  "Пропущенные запуски": "Missed runs",
  Уведомления: "Notifications",
  Обновить: "Refresh",
  "Исполнитель задачи": "Assignee",
  "Работник проекта": "Project worker",
  "Модель сессии настроена для {{app}}. Перенесите задачу в текущее приложение, чтобы выбрать локальную модель.":
    "The session model is configured for {{app}}. Transfer this task to the current app to pick a local model.",
  "Работники не найдены": "No workers found",
  "Выберите работника": "Select a worker",
  "В этом проекте пока нет работников. Создайте работника или выберите обычную сессию.":
    "This project has no workers yet. Create a worker or choose a regular session.",
  "Задача включена": "Task enabled",
  "Выключенные задачи не запускаются по расписанию.": "Disabled tasks do not run on schedule.",
  "Память задачи": "Task memory",
  "{{used}} / {{max}} байт (64 КБ)": "{{used}} / {{max}} bytes (64 KB)",
  "Markdown-память, доступная задаче между запусками…":
    "Markdown memory persisted for this task across runs…",
  "Сначала добавьте проект.": "Add a project first.",
  "Укажите название задачи.": "Enter a task name.",
  "Укажите промпт задачи.": "Enter a task prompt.",
  "Память задачи превышает лимит 64 КБ (65 536 байт).":
    "Task memory exceeds the 64 KB (65,536 bytes) limit.",
  "Новая задача по расписанию": "New scheduled task",
  "Добавьте проект в боковой панели, чтобы создать задачу по расписанию.":
    "Add a project in the sidebar to create a scheduled task.",
  "Создать задачу": "Create task",
  "Изменения сохранены.": "Changes saved.",
  "Задача перенесена в {{app}}.": "Task transferred to {{app}}.",
  "Память сохранена.": "Memory saved.",
  "Память очищена.": "Memory cleared.",
  "Запуск начат.": "Run started.",
  "Перенести в {{app}}": "Transfer to {{app}}",
  "Сейчас задача выполняется в {{from}}. Перенесите её в {{to}} и выберите исполнителя этого приложения.":
    "This task currently runs in {{from}}. Transfer it to {{to}} and choose an assignee in this app.",
  "Новый исполнитель": "New assignee",
  "В этом проекте пока нет работников.": "This project has no workers yet.",
  "Подтвердить перенос": "Confirm transfer",
  "Переносим…": "Transferring…",
  "Markdown-память задачи…": "Task Markdown memory…",
  "Сохранить память": "Save memory",
  "История запусков": "Run history",
  "Запусков пока не было.": "No runs yet.",
  "Удалить задачу по расписанию?": "Delete scheduled task?",
  "Задача «{{name}}» и её история запусков будут удалены без возможности восстановления.":
    "The task “{{name}}” and its run history will be permanently deleted.",
  "(пусто)": "(empty)",
  "Предложение: новая задача": "Proposal: new scheduled task",
  "Предложение: изменить задачу": "Proposal: update scheduled task",
  "Предложение: удалить задачу": "Proposal: delete scheduled task",
  "Предложение агента": "Agent proposal",
  "Загружаем предложение…": "Loading proposal…",
  "Причина от агента": "Reason from agent",
  "Удаляемая задача": "Task to delete",
  "Целевая задача больше не найдена.": "The target task could not be found.",
  Отклонить: "Reject",
  "Отклоняем…": "Rejecting…",
  "Подтвердить удаление": "Confirm deletion",
  "Предложенные изменения": "Proposed changes",
  Подтвердить: "Approve",
  "Применяем…": "Applying…",
  Работники: "Workers",
  Процессы: "Processes",
  "Раздел работников": "Workers section",
  "Схема процесса": "Process graph",
  "Загружаем процессы…": "Loading processes…",
  "Не удалось загрузить процессы": "Could not load processes",
  "Нет активных процессов": "No active processes",
  "Нет процессов с этим статусом": "No processes with this status",
  "Требуется действие": "Action required",
  "Новый результат": "New result",
  Все: "All",
  "Подключённые работники": "Delegated workers",
  "Дополнительных работников пока нет": "No additional workers yet",
  "{{count}} сессия": "{{count}} session",
  "{{count}} сессии": "{{count}} sessions",
  "{{count}} сессий": "{{count}} sessions",
  "{{count}} дополнительный работник": "{{count}} additional worker",
  "{{count}} дополнительных работника": "{{count}} additional workers",
  "{{count}} дополнительных работников": "{{count}} additional workers",
  "Ждёт результата": "Awaiting result",
  "Ждут результата": "Result requested",
  "{{worker}} ждёт результата": "{{worker}} is waiting for the result",
  "Поручил {{worker}}": "Assigned by {{worker}}",
  "Спросил {{worker}}": "Asked by {{worker}}",
  Ответил: "Answered",
  Поручение: "Assignment",
  Вопрос: "Question",
  "Поручение для «{{worker}}»": "Assignment for {{worker}}",
  "Вопрос для «{{worker}}»": "Question for {{worker}}",
  "Ответ от «{{worker}}»": "Reply from {{worker}}",
  "Продолжение от «{{worker}}»": "Follow-up from {{worker}}",
  "Результат от «{{worker}}»": "Result from {{worker}}",
  "Ошибка в ответе от «{{worker}}»": "Error from {{worker}}",
  "Ожидаемый результат": "Expected result",
  "Журнал действий": "Activity log",
  "Список работников": "List workers",
  "Передача поручения": "Send assignment",
  "Вопрос работнику": "Ask a worker",
  "Уточнение работнику": "Follow up with a worker",
  "Проверка результатов": "Check results",
  "Отчёт о результате": "Report result",
  "Чтение {{file}}": "Read {{file}}",
  "Чтение файлов": "Read files",
  Поиск: "Search",
  "Проверка состояния Git": "Check Git status",
  Команда: "Command",
  Архитектор: "Architect",
  Общие: "Shared",
  "Помогает создать работника": "Helps create workers",
  "Может поручать задачи": "Can delegate tasks",
  "Не может поручать задачи": "Cannot delegate tasks",
  "Настройки работника «{{name}}»": "Settings for {{name}}",
  "Открываем диалог…": "Opening conversation…",
  "Запустить «{{name}}»": "Start “{{name}}”",
  "Найти проект": "Find a project",
  "Найти работника": "Find a worker",
  "Каталог работников недоступен.": "The worker catalogue is unavailable.",
  "Дождитесь завершения работы с задачей, чтобы удалить её.":
    "Wait until work on this task finishes before deleting it.",
  "Проект работника больше недоступен.": "The worker’s project is no longer available.",
  "Добавьте проект, чтобы запустить работника.": "Add a project to start a worker.",
  "Загружаем работников…": "Loading workers…",
  "Запуск работника": "Starting worker",
  "Постоянные инструкции": "Standing instructions",
  "Текущие инструкции": "Current instructions",
  "Архитектор использует настройки приложения по умолчанию.":
    "The Architect uses the app’s default session settings.",
  "Запись памяти": "Memory entry",
  "Сохранить запись": "Save entry",
  "Сохранено в память": "Saved to memory",
  "Рабочие заметки": "Working notes",
  "Предпочтения пользователя": "User preferences",
  проект: "project",
  "общая память": "shared memory",
  Добавлено: "Added",
  Удалено: "Removed",
  "Было: {{text}}": "Was: {{text}}",
  "Пока нет записей.": "No entries yet.",
  "Профиль работника": "Worker profile",
  "Создать работника": "Create worker",
  "Назначенный работник": "Assigned worker",
  "Стандартная сессия": "Standard session",
  Исполнитель: "Worker",
  Скорость: "Speed",
  "Скорость по умолчанию": "Default speed",
  Обычная: "Normal",
  "Ускоренные режимы увеличивают расход лимитов.": "Faster modes increase usage.",
  "Проверьте формат API-ключа.": "Check the API key format.",
  "Проверьте адрес прокси.": "Check the proxy address.",
  "Это приложение подключается к OpenNest": "This application connects to OpenNest",
  "Не удалось загрузить настройки OpenCode.": "Could not load OpenCode settings.",
  "Модели и выполнение задач — через OpenCode.": "Models and task execution through OpenCode.",
  "API-ключ OpenRouter": "OpenRouter API key",
  "Ключ хранится на сервере, в OpenCode.": "The key is stored on the server, in OpenCode.",
  "Сохранить ключ": "Save key",
  "Проверить OpenCode": "Check OpenCode",
  "Ключ сохранён.": "Key saved.",
  "Ключ проверяется при запросе к модели.": "The key is checked when requesting a model.",
  "OpenCode доступен. Ключ проверяется при запросе к модели.":
    "OpenCode is available. The key is checked when requesting a model.",
  "OpenCode недоступен. Повторите сохранение.": "OpenCode is unavailable. Try saving again.",
  "OpenCode недоступен. Повторите проверку.": "OpenCode is unavailable. Run the check again.",
  "Завершите активные задачи и повторите.": "Finish active tasks and try again.",
  "Прокси OpenCode": "OpenCode proxy",
  "Прокси для запросов OpenCode к провайдерам моделей.":
    "Proxy for OpenCode requests to model providers.",
  "HTTP, HTTPS или SOCKS5. Необязательная настройка.": "HTTP, HTTPS or SOCKS5. Optional.",
  "Прокси настроен.": "Proxy configured.",
  "Соединение через прокси проверено.": "Proxy connection checked.",
  "Изменение применяется к новым запросам.": "The change applies to new requests.",
  "Не удалось загрузить настройки прокси.": "Could not load proxy settings.",
  "Не удалось подключиться через прокси. Проверьте адрес и учётные данные.":
    "Could not connect through the proxy. Check its address and credentials.",
  "Страница Google использует настройки сети вашего браузера. При необходимости включите прокси и в нём.":
    "The Google page uses your browser's network settings. Enable its proxy as well if needed.",
  "Не удалось загрузить настройки Gemini.": "Could not load Gemini settings.",
  "Связь прервалась. Проверяем состояние входа…": "Connection lost. Checking sign-in status…",
  "Не удалось выполнить действие. Повторите попытку.": "Could not complete this action. Try again.",
  "Прокси Gemini": "Gemini proxy",
  "Авторизация и запросы Gemini проходят через этот прокси. Для начала работы сохраните адрес.":
    "Gemini sign-in and requests use this proxy. Save its address to get started.",
  "Прокси сохранён.": "Proxy saved.",
  "Настроен: {{address}}": "Configured: {{address}}",
  "HTTP, HTTPS или SOCKS5. Можно вставить host:port:login:password.":
    "HTTP, HTTPS or SOCKS5. You can paste host:port:login:password.",
  "Сохранить прокси": "Save proxy",
  "Проверить соединение": "Test connection",
  "Аккаунт Google": "Google account",
  "Войдите в аккаунт с подпиской Google AI Ultra. Доступ и авторизацию проверяет Antigravity CLI.":
    "Sign in to your Google AI Ultra account. Antigravity CLI checks sign-in and access.",
  "Требуется вход": "Sign-in required",
  "Не найден": "Not found",
  "Войти по токену": "Sign in with a token",
  "Refresh-токен": "Refresh token",
  "Вход и обновление сессии идут через сохранённый прокси.":
    "Sign-in and session refresh use the saved proxy.",
  "Подключить аккаунт": "Connect account",
  "Дождитесь завершения текущего входа.": "Wait for the current sign-in to finish.",
  "Сначала сохраните прокси Gemini.": "Save the Gemini proxy first.",
  "Antigravity CLI не найден.": "Antigravity CLI was not found.",
  "Введите действующий refresh-токен Google.": "Enter a valid Google refresh token.",
  "Для входа по токену установите bubblewrap на сервере GeminiNest.":
    "Install bubblewrap on the GeminiNest server to sign in with a token.",
  "Не удалось войти через сохранённый прокси. Проверьте токен и соединение.":
    "Could not sign in through the saved proxy. Check the token and connection.",
  "Antigravity CLI не сохранил сессию Google.": "Antigravity CLI did not save the Google session.",
  "Не удалось сохранить сессию Antigravity.": "Could not save the Antigravity session.",
  "Войти через Google": "Sign in with Google",
  "Начинаем вход…": "Starting sign-in…",
  "Получаем ссылку для входа…": "Getting a sign-in link…",
  "Открыть вход Google": "Open Google sign-in",
  "Код или URL после входа": "Code or URL after sign-in",
  "После входа скопируйте код или полный адрес страницы и вставьте сюда.":
    "After signing in, copy the code or the full page URL and paste it here.",
  "Завершить вход": "Complete sign-in",
  "Проверяем вход через прокси…": "Completing sign-in through the proxy…",
  "Отменить вход": "Cancel sign-in",
  "Соединение с Google через прокси установлено.": "Connected to Google through the proxy.",
  "Не удалось подключиться к Google через прокси. Проверьте адрес и учётные данные.":
    "Could not connect to Google through the proxy. Check its address and credentials.",
  "Доска задач": "Task board",
  "Выбрать проект": "Choose project",
  "Сначала отправьте или отмените запись.": "Send or discard the recording first.",
  "Доска проекта {{project}}": "Board for {{project}}",
  "Открыть доску задач проекта {{project}}": "Open the task board of {{project}}",
  "Развернуть стадию «{{name}}», задач: {{count}}": "Expand stage “{{name}}”, tasks: {{count}}",
  "Действия со стадией «{{name}}»": "Stage “{{name}}” actions",
  "Ширина стадии «{{name}}»": "Width of stage “{{name}}”",
  Свернуть: "Collapse",
  Категории: "Categories",
  "Голосовая задача": "Voice task",
  "Распознаём комментарий…": "Transcribing the comment…",
  "Распознаём запись…": "Transcribing the recording…",
  "Распознаём комментарий для доработки…": "Transcribing the rework comment…",
  "Распознаём дополнение…": "Transcribing the addition…",
  "Изображений: {{count}}": "Images: {{count}}",
  "Запись не отправлена.": "The recording was not sent.",
  "Отправить запись ещё раз": "Send the recording again",
  "Удалить запись": "Discard recording",
  "Не удалось прочитать запись": "Could not read the recording",
  "Комментарий для доработки": "Rework comment",
  "Что исправить? Можно надиктовать и приложить картинки":
    "What should change? You can dictate and attach pictures",
  "Опишите задачу, приложите картинки или надиктуйте":
    "Describe the task, attach pictures or dictate",
  "Можно прикрепить до {{count}} изображений": "You can attach up to {{count}} images",
  "Остановить запись и отправить": "Stop recording and send",
  "Остановить запись и создать задачу": "Stop recording and create the task",
  "Надиктовать задачу": "Dictate a task",
  "Закрыть задачу": "Close task",
  Репозитории: "Repositories",
  Репозиторий: "Repository",
  Ветка: "Branch",
  Ещё: "More",
  Изменить: "Edit",
  Описание: "Description",
  "В архив": "Move to archive",
  Вернуть: "Restore",
  "Удалить навсегда": "Delete permanently",
  "Закрыть архив": "Close archive",
  "В архиве пока пусто. Опубликованные задачи попадают сюда через неделю.":
    "The archive is empty. Published tasks move here after a week.",
  "Остановите агента в сессии, чтобы убрать задачу в архив":
    "Stop the agent in its session to move the task to the archive",
  "Удалить задачу навсегда?": "Delete the task permanently?",
  "«{{title}}» исчезнет с доски, а её сессии в этом приложении уйдут в архив сессий.":
    "“{{title}}” will be removed from the board, and its sessions in this app move to the session archive.",
  "Удалить стадию «{{name}}»?": "Delete stage “{{name}}”?",
  "Задачи из неё ({{count}}) переедут в «К выполнению».":
    "Its tasks ({{count}}) will move to To do.",
  "В стадии нет задач.": "The stage has no tasks.",
  "Удалить стадию": "Delete stage",
  "Изменить стадию": "Edit stage",
  "Сдвинуть влево": "Move left",
  "Сдвинуть вправо": "Move right",
  "Название стадии": "Stage name",
  "Дописать задачу": "Add to the task",
  Дописать: "Add more",
  "Дополнение к задаче": "Addition to the task",
  "Добавить к задаче": "Add to the task",
  "Что добавить? Можно надиктовать и приложить картинки":
    "What should be added? You can dictate and attach pictures",
  "Прикрепить изображение": "Attach image",
  "Выберите изображение PNG, JPEG, GIF или WebP до 10 МБ":
    "Choose a PNG, JPEG, GIF or WebP image up to 10 MB",
  "Не удалось прочитать изображение": "Could not read the image",
  "Добавить задачу": "Add task",
  "Добавить стадию": "Add stage",
  "Без категории": "Uncategorized",
  "Все категории": "All categories",
  Категория: "Category",
  Стадия: "Stage",
  "Стадии задач": "Task stages",
  "В работе": "In progress",
  "К выполнению": "To do",
  Готовые: "Ready",
  Опубликовано: "Published",
  Опубликовать: "Publish",
  "Опубликовать все": "Publish all",
  "Запустить вместе ({{count}})": "Start together ({{count}})",
  "Запустить вместе": "Start together",
  "Запустить задачу «{{title}}»": "Start task “{{title}}”",
  "Изменить задачу «{{title}}»": "Edit task “{{title}}”",
  "Выбрать задачу «{{title}}»": "Select task “{{title}}”",
  "В той же сессии": "In the same session",
  "Публикуется…": "Publishing…",
  "В очереди на публикацию": "Queued for publishing",
  Публикация: "Publication",
  "Начать заново": "Start again",
  Добавить: "Add",
  "Здесь появятся задачи. Добавьте первую текстом, голосом или картинкой.":
    "Tasks will appear here. Add the first one by typing, dictating or attaching a picture.",
  "Ждёт ответа": "Awaiting an answer",
  Завершено: "Completed",
  "Загружаем доску…": "Loading board…",
  "Категория не определена": "Category not assigned",
  "На доработку": "Request changes",
  "Ожидает запуска приложения": "Waiting for the app to start",
  "Описание (необязательно)": "Description (optional)",
  "Определяем категорию…": "Assigning category…",
  "Открыть сессию": "Open session",
  "Запустить агента": "Start agent",
  "Отправить на доработку": "Send for rework",
  "Отправляем…": "Sending…",
  "Повторить категоризацию": "Retry categorization",
  "Повторить распознавание": "Retry transcription",
  "Проект не найден": "Project not found",
  "Сессии задачи": "Task sessions",
  "Не удалось обновить доску": "Could not update the board",
  "Аннотации ({{count}})": "Annotations ({{count}})",
  "Изображения ({{count}})": "Images ({{count}})",
  "Файлы ({{count}})": "Files ({{count}})",
  "Вставки текста ({{count}})": "Pasted text ({{count}})",
  "Предыдущее вложение": "Previous attachment",
  "Следующее вложение": "Next attachment",
  "{{current}} из {{count}}": "{{current}} of {{count}}",
  "Аккаунтов: {{count}}": "Accounts: {{count}}",
  "Аккаунты Codex": "Codex accounts",
  "Войти в Codex": "Sign in to Codex",
  "Добавьте аккаунт Codex": "Add a Codex account",
  "Добавьте аккаунт Gemini": "Add a Gemini account",
  "Войти в Google": "Sign in to Google",
  "Не удалось загрузить аккаунты Gemini. Повторите обновление.":
    "Could not load Gemini accounts. Try refreshing again.",
  "Не удалось изменить аккаунты Gemini. Повторите попытку.":
    "Could not update Gemini accounts. Try again.",
  "Сначала настройте подключение. Почта аккаунта появится после входа в Google.":
    "Configure the connection first. Your account email will appear after signing in to Google.",
  "Запросы Gemini для этого аккаунта будут идти через выбранный прокси. При ошибке прокси прямого подключения не будет.":
    "Gemini requests for this account will go through the selected proxy. It will not fall back to a direct connection if the proxy fails.",
  "Запросы Gemini для этого аккаунта будут идти без прокси.":
    "Gemini requests for this account will connect directly without a proxy.",
  "Способ входа": "Sign-in method",
  "Через Google": "With Google",
  "По токену": "With token",
  "Откройте страницу Google и войдите в аккаунт с подпиской Google AI Ultra. Вставьте код или URL перенаправления ниже.":
    "Open the Google page and sign in to your Google AI Ultra account. Paste the code or redirect URL below.",
  "Вставьте refresh-токен Google. Вход и обновление сессии пройдут через выбранное подключение.":
    "Paste your Google refresh token. Sign-in and session refresh will use the selected connection.",
  "Antigravity CLI обменяет токен и проверит доступ к моделям через выбранное подключение.":
    "Antigravity CLI will exchange the token and verify model access through the selected connection.",
  "Refresh-токен Google": "Google refresh token",
  "Проверяем вход…": "Verifying sign-in…",
  "Страница Google использует сеть вашего браузера. После входа скопируйте код или полный URL страницы и вставьте сюда.":
    "The Google page uses your browser network. After signing in, copy the code or full page URL and paste it here.",
  "Вставьте код или URL из браузера": "Paste the code or URL from your browser",
  "Не удалось войти через выбранное подключение. Проверьте токен и прокси.":
    "Could not sign in through the selected connection. Check the token and proxy.",
  Подробности: "Details",
  "Подробности ошибки": "Error details",
  "Вход не завершён. Проверьте прокси и повторите вход с новой ссылкой Google.":
    "Sign-in did not complete. Check the proxy and try again with a new Google link.",
  "Этот аккаунт Google уже добавлен. Войдите в его карточку.":
    "This Google account is already added. Sign in from its account card.",
  "Дождитесь завершения задач этого аккаунта перед изменением прокси.":
    "Wait for this account's active tasks to finish before changing its proxy.",
  "Завершите или отмените вход в аккаунт перед изменением подключения.":
    "Finish or cancel sign-in before changing the account connection.",
  "Сначала выполните вход в этот аккаунт Google.": "Sign in to this Google account first.",
  "Сначала настройте подключение для этого аккаунта.": "Configure this account's connection first.",
  "Не удалось загрузить аккаунты Codex. Повторите обновление.":
    "Could not load Codex accounts. Try refreshing again.",
  "Не удалось изменить аккаунты Codex. Повторите попытку.":
    "Could not update Codex accounts. Try again.",
  "Сохранённые аккаунты ChatGPT. Переключение сохраняет историю чатов. Для всех аккаунтов используются настройки подключения Codex.":
    "Saved ChatGPT accounts. Switching keeps your chat history. All accounts use the Codex connection settings.",
  "Переключить аккаунт можно после завершения активных ответов.":
    "You can switch accounts after active responses finish.",
  "Войдите в ChatGPT через браузер, чтобы подключить аккаунт.":
    "Sign in to ChatGPT in your browser to connect an account.",
  "Подключите аккаунт ChatGPT, который хотите использовать в Codex.":
    "Connect the ChatGPT account you want to use in Codex.",
  "Разрешите вход по коду устройства в настройках безопасности ChatGPT. Затем получите код и откройте страницу входа.":
    "Enable device code authorization in ChatGPT security settings. Then get a code and open the sign-in page.",
  "Код для входа в ChatGPT": "ChatGPT sign-in code",
  "Скопировать код": "Copy code",
  "Не удалось скопировать код.": "Could not copy the code.",
  "Введите этот код на странице ChatGPT. После входа вернитесь сюда — аккаунт сохранится автоматически.":
    "Enter this code on the ChatGPT page. Return here after signing in; the account is saved automatically.",
  "Не удалось открыть страницу входа. Откройте ссылку в браузере.":
    "Could not open the sign-in page. Open the link in your browser.",
  "Ожидаем вход в ChatGPT…": "Waiting for ChatGPT sign-in…",
  "Получить код входа": "Get sign-in code",
  "Не удалось начать вход в Codex. Проверьте подключение и повторите попытку.":
    "Could not start Codex sign-in. Check the connection and try again.",
  "Не удалось проверить вход. Повторите проверку или начните вход заново.":
    "Could not check sign-in. Check again or start sign-in again.",
  "Не удалось войти в Codex. Проверьте разрешение входа по коду устройства в ChatGPT и начните заново.":
    "Could not sign in to Codex. Check that device code authorization is enabled in ChatGPT, then start again.",
  Автопереключение: "Auto-switch accounts",
  "Сначала тратится аккаунт, у которого 5-часовой лимит сбросится раньше; резервные используются в последнюю очередь; при лимите или потере авторизации — другой доступный.":
    "Use the account whose 5-hour quota resets first; reserve accounts are used last; switch to another available account when limited or signed out.",
  "Прогрев лимитов": "Warm up limits",
  "Равномерно распределять сбросы 5-часовых лимитов, прогревая свободные аккаунты.":
    "Space out 5-hour quota resets by warming up idle accounts.",
  "Тариф неизвестен": "Plan unknown",
  "Войдите в аккаунт, чтобы получить лимиты.": "Sign in to see the account quotas.",
  "Не удалось получить лимиты": "Could not get quotas",
  "Показаны последние данные.": "Showing the latest available data.",
  "Получаем лимиты…": "Fetching quotas…",
  "Лимиты ещё не получены.": "Quotas have not been fetched yet.",
  "Лимит недоступен": "Quota unavailable",
  "Остаток лимитов": "Quota remaining",
  "Модель сессии": "Session model",
  "Поиск моделей": "Search models",
  "Модели не найдены": "No models found",
  Войти: "Sign in",
  "Автоматическое переключение": "Automatic account switching",
  "Авторизовано аккаунтов: {{count}}": "Signed-in accounts: {{count}}",
  "Версия CLI недоступна": "CLI version unavailable",
  "Добавить аккаунт": "Add account",
  "Добавьте аккаунт Claude": "Add a Claude account",
  "Войдите через приложение и настройте подключение для аккаунта.":
    "Sign in through the app and configure the account connection.",
  "При ошибке лимита выбираем аккаунт с наибольшим остатком на 5 часов. Аккаунты с исчерпанным недельным лимитом пропускаются.":
    "When a quota error occurs, choose the account with the most remaining 5-hour quota. Accounts with exhausted weekly quotas are skipped.",
  "Загружаем аккаунты…": "Loading accounts…",
  "Обновить лимиты аккаунтов": "Refresh account quotas",
  "Обновить лимиты": "Refresh quotas",
  "Без авторизации": "Not signed in",
  "Аккаунт без авторизации": "Account not signed in",
  Авторизован: "Signed in",
  Используется: "In use",
  Резервный: "Reserve",
  "Нужен вход": "Sign-in required",
  "Нужен вход в аккаунт Claude": "A Claude account needs sign-in",
  "Войдите заново, чтобы вернуть аккаунт в работу.": "Sign in again to use this account.",
  "Недельный лимит": "Weekly quota exhausted",
  "Лимит на 5 часов": "5-hour quota exhausted",
  "Ошибка подключения": "Connection error",
  "Действия аккаунта {{email}}": "Actions for {{email}}",
  "Использовать аккаунт": "Use account",
  "Использовать в последнюю очередь": "Use as reserve",
  "Убрать из резерва": "Remove from reserve",
  "Войти заново": "Sign in again",
  "Войти в Claude": "Sign in to Claude",
  "Удалить аккаунт": "Remove account",
  "Удалить аккаунт {{email}}? История чатов сохранится.":
    "Remove account {{email}}? Chat history will be kept.",
  Настроить: "Configure",
  "5 часов": "5 hours",
  "7 дней": "7 days",
  "Осталось {{percent}}%": "{{percent}}% remaining",
  "Сброс: {{time}}": "Resets: {{time}}",
  "Время сброса неизвестно": "Reset time unknown",
  "Лимиты обновлены в {{time}}": "Quotas refreshed at {{time}}",
  "Не удалось обновить лимиты. Показаны последние полученные данные.":
    "Could not refresh quotas. Showing the latest available data.",
  "Проверьте подключение в настройках аккаунта.": "Check the connection in account settings.",
  "Не удалось загрузить аккаунты Claude. Повторите обновление.":
    "Could not load Claude accounts. Try refreshing again.",
  "Не удалось изменить настройки аккаунтов Claude.": "Could not change Claude account settings.",
  "Через прокси": "Use proxy",
  "Без прокси": "No proxy",
  "Тип прокси": "Proxy type",
  Адрес: "Address",
  "Адрес недоступен": "Address unavailable",
  Логин: "Username",
  "Логин: {{username}}": "Username: {{username}}",
  Пароль: "Password",
  "Подключение аккаунта": "Account connection",
  "Текущее подключение: {{connection}}": "Current connection: {{connection}}",
  "Сначала настройте подключение. Почта аккаунта появится после входа в Claude.":
    "Configure the connection first. The account email will appear after signing in to Claude.",
  "Вставьте новый прокси, чтобы изменить подключение": "Paste a new proxy to change the connection",
  "Вставьте прокси в любом формате": "Paste a proxy in any format",
  "Вставьте строку как получили от провайдера — разберём автоматически.":
    "Paste the line as received from your provider. It will be parsed automatically.",
  "Не удалось распознать прокси. Проверьте адрес и порт в строке.":
    "Could not parse the proxy. Check the address and port in the line.",
  "Выберите правильный разбор прокси": "Choose the correct proxy interpretation",
  "Прокси распознан": "Proxy recognized",
  "Показать прокси": "Show proxy",
  "Скрыть прокси": "Hide proxy",
  "Проверить прокси": "Test proxy",
  "Проверить подключение": "Test connection",
  "Подключение доступно": "Connection available",
  "Подключение доступно · {{latency}} мс": "Connection available · {{latency}} ms",
  "Подключение недоступно. Проверьте адрес, порт, логин и пароль прокси.":
    "Connection unavailable. Check the proxy address, port, username, and password.",
  "Не удалось проверить подключение через прокси.": "Could not test the proxy connection.",
  "Запросы Codex для этого аккаунта будут идти через выбранный прокси. При ошибке прокси прямого подключения не будет.":
    "Codex requests for this account will use the selected proxy. A proxy error will stop the request without a direct connection.",
  "Запросы Codex для этого аккаунта будут идти без прокси.":
    "Codex requests for this account will use a direct connection.",
  "Откройте страницу ChatGPT и введите код ниже. Завершите вход в нужный аккаунт.":
    "Open the ChatGPT page and enter the code below. Finish signing in to the account you want.",
  "Сначала настройте подключение. Почта аккаунта появится после входа в ChatGPT.":
    "Set up the connection first. The account email will appear after signing in to ChatGPT.",
  "Выбор аккаунта действует для новых сессий. Запущенные задачи сохраняют свой аккаунт и подключение.":
    "The selected account is used for new sessions. Running tasks keep their account and connection.",
  "Вход Codex не завершён. Проверьте прокси и разрешите вход по коду устройства в настройках безопасности ChatGPT.":
    "Codex sign-in did not finish. Check the proxy and enable device code sign-in in ChatGPT security settings.",
  "Продолжаем задачу с доступным аккаунтом.": "Continuing the task with an available account.",
  "Ждём доступный аккаунт Codex. История и очередь сохранены.":
    "Waiting for an available Codex account. History and queued messages are saved.",
  "Запросы Claude Code для этого аккаунта будут идти через выбранный прокси.":
    "Claude Code requests for this account will use the selected proxy.",
  "Запросы Claude Code для этого аккаунта будут идти без прокси.":
    "Claude Code requests for this account will use a direct connection.",
  "Подключение общего Codex. Для сохранённых аккаунтов прокси настраивается в разделе аккаунтов.":
    "Connection for the shared Codex instance. Configure saved account proxies in the accounts section.",
  "Сохранить подключение": "Save connection",
  "Перейти к входу": "Continue to sign in",
  "Подключаем…": "Connecting…",
  "Не удалось сохранить подключение аккаунта.": "Could not save the account connection.",
  "Не удалось начать вход. Проверьте подключение и попробуйте снова.":
    "Could not start sign-in. Check the connection and try again.",
  "Откройте страницу Claude и войдите в нужный аккаунт. Вернитесь сюда, чтобы завершить подключение.":
    "Open the Claude page and sign in to the account you want. Return here to finish connecting.",
  "Открыть страницу входа": "Open sign-in page",
  "Ссылка для входа": "Sign-in link",
  "Скопировать ссылку": "Copy link",
  "Ссылка скопирована": "Link copied",
  "Не удалось скопировать ссылку.": "Could not copy the link.",
  "Не удалось открыть страницу входа. Скопируйте ссылку и откройте её в браузере.":
    "Could not open the sign-in page. Copy the link and open it in your browser.",
  "Ожидаем код авторизации…": "Waiting for authorization code…",
  "Проверяем авторизацию…": "Checking sign-in…",
  "Вход выполнен": "Signed in",
  "Вход не завершён. Начните заново.": "Sign-in was not completed. Start again.",
  "Вход отменён": "Sign-in cancelled",
  "Готовим страницу входа…": "Preparing sign-in page…",
  "Начать вход заново": "Start sign-in again",
  "Скопируйте выданный Claude код целиком и вставьте сюда.":
    "Copy the complete code provided by Claude and paste it here.",
  "Код авторизации": "Authorization code",
  "Вставьте код из браузера": "Paste the code from your browser",
  "Подтвердить код": "Confirm code",
  "Не удалось подтвердить код. Вставьте его целиком или начните вход заново.":
    "Could not confirm the code. Paste the complete code or start sign-in again.",
  "Не удалось проверить вход. Повторяем проверку…": "Could not check sign-in. Trying again…",
  "Вход выполнен. Не удалось обновить список аккаунтов; закройте окно и нажмите обновление.":
    "Signed in. Could not refresh the account list; close this window and select Refresh.",
  "После входа покажем почту и лимиты аккаунта.":
    "After sign-in, the account email and quotas will appear.",
  "Ожидаем аккаунт с доступными лимитами": "Waiting for an account with available quota",
  "Переключаем аккаунт и продолжаем задачу": "Switching accounts and continuing the task",
  "Не удалось продолжить задачу после переключения аккаунта":
    "Could not continue the task after switching accounts",
  "Нет аккаунта с доступной квотой. Ожидаем восстановления лимитов.":
    "No account has available quota. Waiting for quotas to recover.",
  "Переключаем аккаунт и продолжаем незавершённую задачу…":
    "Switching accounts and continuing the unfinished task…",
  "Не удалось продолжить сессию после переключения аккаунта.":
    "Could not continue the session after switching accounts.",
  "Названия во всех проектах, включая архив":
    "Titles across all projects, including archived sessions",
  "Настройте URL локального STT, чтобы включить микрофон.":
    "Configure the local STT URL to enable the microphone.",
  "Это приложение подключается к ClaudeNest": "This application connects to ClaudeNest",
  "Возникла ошибка перегрузки модели. Продолжаем попытки — следующая через {{duration}}":
    "The model is at capacity. Retrying — next attempt in {{duration}}",
  "Возникла ошибка перегрузки модели. Продолжаем попытки…": "The model is at capacity. Retrying…",
  "Перегрузка модели": "Model at capacity",
  "Ответы подтверждены": "Answers confirmed",
  "Распознавание ответов": "Answer transcription",
  "Отправляем ответы": "Sending answers",
  "Готовим ответы": "Preparing answers",
  "{{done}} из {{total}} записей": "{{done}} of {{total}} recordings",
  "Готовые записи": "Completed recordings",
  "Добавляем текст": "Adding text",
  "Загружаем запись": "Uploading recording",
  "Запись {{number}}": "Recording {{number}}",
  "Отправим ответы после распознавания всех записей.":
    "Answers will be sent when all recordings are transcribed.",
  "Вернуться к редактированию": "Return to editing",
  Шрифты: "Fonts",
  "Основной интерфейс": "Main interface",
  "Проекты · Настройки": "Projects \u00b7 Settings",
  "Сообщения и поля ввода": "Messages and input fields",
  "Напишите сообщение": "Write a message",
  "Описания и пояснения": "Descriptions and explanations",
  "Настройки на этом устройстве": "Settings on this device",
  "Код, логи и таблицы": "Code, logs and tables",
  "Метаданные и компактные действия": "Metadata and compact actions",
  "Сегодня, 12:30 · 3 файла": "Today, 12:30 \u00b7 3 files",
  "Мелкие индикаторы": "Small indicators",
  "Заголовки разделов": "Section headings",
  "Заголовки диалогов и пустых состояний": "Dialog and empty state headings",
  "Заголовок экрана подключения": "Connection screen heading",
  "Каждый размер настраивается отдельно. Изменения видны сразу и сохраняются на этом устройстве.":
    "Adjust each size independently. Changes appear immediately and are saved on this device.",
  "Вернуть стандартные размеры": "Restore default font sizes",
  "Сбросить размер: {{name}}": "Reset size: {{name}}",
  "Стандартный размер: {{size}} px": "Default size: {{size}} px",
  "Вставленный текст": "Pasted text",
  "Удалить вставленный текст": "Remove pasted text",
  "Исходный вставленный текст": "Pasted text source",
  "Содержимое вставки": "Pasted content",
  "Редактировать вставленный текст": "Edit pasted text",
  "Скопировать вставленный текст": "Copy pasted text",

  "Поиск недоступен в этой версии Codex или для этой истории.":
    "Search is unavailable in this Codex version or for this history.",
  "Поиск по диалогам": "Search conversations",
  "Сообщения и названия во всех проектах, включая архив":
    "Messages and titles across all projects, including archives",
  "Текст для поиска": "Search text",
  "Что вы помните из диалога?": "What do you remember from the conversation?",
  Найти: "Search",
  "К результатам": "Back to results",
  "Открыть диалог": "Open conversation",
  "Совпадение найдено в названии или фрагмент больше недоступен. Можно открыть диалог.":
    "The title matched, or the excerpt is no longer available. You can open the conversation.",
  "Ищем…": "Searching…",
  "Не в архиве": "Not archived",
  "Совпадений нет": "No matches",
  "Введите фразу и нажмите «Найти». Поиск не включает технические журналы инструментов.":
    "Enter a phrase and select Search. Technical tool logs are not searched.",
  "Не удалось выполнить поиск": "Search failed",
  "Фрагмент из истории": "Excerpt from history",
  "К текущему диалогу": "Back to current conversation",
  "Сервер перезапущен. Повторите поиск, чтобы открыть фрагмент.":
    "The server restarted. Search again to open the excerpt.",
  "Не удалось загрузить фрагмент": "Could not load the excerpt",
  "История изменилась. Повторите поиск.": "History changed. Search again.",
  "Найденное сообщение больше недоступно. Можно вернуться к текущему диалогу.":
    "The matching message is no longer available. You can return to the current conversation.",
  "Не сообщено": "Not reported",
  "Модель в Codex": "Model in Codex",
  "Усилие в Codex": "Reasoning effort in Codex",
  "Приём сообщений": "Direct input",
  "Изменения Git": "Git changes",
  Выполнение: "Execution",
  Активность: "Activity",
  Усилие: "Reasoning effort",
  Доступен: "Available",
  "Временно недоступен": "Temporarily unavailable",
  "Codex временно не принимает сообщения": "Codex is temporarily not accepting messages",
  "Codex временно не принимает сообщения. Черновик и очередь сохранены.":
    "Codex is temporarily not accepting messages. Your draft and queue are preserved.",
  "Codex пока не принимает сообщения в эту сессию. Черновик и очередь сохранены.":
    "Codex is not currently accepting messages in this session. Your draft and queue are preserved.",
  "Проверить снова": "Check again",
  "Настройки, сообщённые Codex; не модель конкретного ответа. Ваш выбор применится при следующей отправке.":
    "Settings reported by Codex, not the model used for a specific answer. Your selection applies on the next send.",
  "Вопросы Codex": "Codex questions",
  "Можно ответить, пока Codex работает": "You can reply while Codex works",
  "Ответ доставлен Codex": "Reply delivered to Codex",
  "Ответ принят сервером — передаём Codex": "Reply accepted by the server — sending to Codex",
  "Ответ сохранён на устройстве — ожидает отправки": "Reply saved on this device — waiting to send",
  "Не удалось отправить ответ": "Could not send the reply",
  Ответить: "Reply",
  "Не удалось загрузить конфигурацию": "Failed to load configuration",
  "Браузер не выдал разрешение. Попробуйте ещё раз.":
    "The browser did not grant permission. Try again.",
  "Не удалось запросить разрешение у браузера": "Failed to request permission from the browser",
  "Небезопасное HTTP-подключение: данные доступны перехватчику в LAN.":
    "Insecure HTTP connection: data can be intercepted on the LAN.",
  "Закрыть меню": "Close menu",
  "{{error}}. Серверные задачи продолжат выполняться.":
    "{{error}}. Server tasks will continue running.",
  Повторить: "Retry",
  "Повторить сохранённую запись": "Retry saved recording",
  "Восстанавливаем сохранённую запись…": "Recovering saved recording…",
  "Голосовое сообщение сохранено — отправим автоматически при восстановлении связи":
    "Voice message saved — we’ll send it automatically when back online",
  "Голосовое сообщение сохранено — отправляем в фоне":
    "Voice message saved — sending in the background",
  "Удалить сохранённую запись": "Discard saved recording",
  "Не удалось удалить сохранённую запись": "Failed to discard the saved recording",
  "Получаем состояние Codex…": "Loading Codex state…",
  "Разрешить уведомления?": "Allow notifications?",
  "CodexNest сообщит, когда задача завершится или потребуется ваше решение.":
    "CodexNest will notify you when a task finishes or needs your decision.",
  "Не сейчас": "Not now",
  "Запрашиваем…": "Requesting…",
  "Разрешить уведомления": "Allow notifications",
  "Нет открытых сессий": "No open sessions",
  "Создайте сессию в проекте": "Create a session in a project",
  "Откройте список проектов и нажмите + рядом с нужным проектом.":
    "Open the project list and click + next to the project you need.",
  "Открыть проекты": "Open projects",
  "Путь скопирован": "Path copied",
  "Не удалось скопировать путь": "Failed to copy path",
  "Не удалось изменить порядок проектов": "Failed to reorder projects",
  "Не удалось удалить проект": "Failed to remove project",
  "Не удалось создать сессию": "Failed to create session",
  "Не удалось создать ответвление сессии": "Failed to fork session",
  "Удалить неудавшееся ответвление?": "Delete the failed fork?",
  "Не удалось начать создание ответвления": "Failed to start creating the fork",
  "Не удалось загрузить создаваемое ответвление": "Failed to load the pending fork",
  "Не удалось загрузить исходную историю": "Failed to load the source history",
  "Новое ответвление": "New fork",
  "Как перенести контекст?": "How should context be transferred?",
  "Выберите баланс между скоростью и буквальной точностью истории.":
    "Choose the balance between speed and a literal copy of the history.",
  "Создать ветку": "Create a fork",
  "Выберите, сколько истории взять с собой.": "Choose how much history to bring with you.",
  "Точка ответвления": "Fork point",
  "Исходный контекст · {{size}}": "Source context · {{size}}",
  "Считаем…": "Calculating…",
  "размер неизвестен": "size unknown",
  "Способ переноса контекста": "Context transfer method",
  Сжатая: "Compressed",
  Точная: "Exact",
  Компактная: "Compact",
  "Полная история": "Full history",
  Быстрее: "Faster",
  Рекомендуем: "Recommended",
  "Переносит смысл и решения в компактном контексте без выдуманных сообщений.":
    "Transfers meaning and decisions in compact context without invented messages.",
  "Копирует доступную историю буквально. Для большой сессии это займёт больше времени и места.":
    "Copies the available history literally. A large session will take more time and space.",
  "Сохраняет сжатый контекст и недавний ход работы. Лучше для больших сессий.":
    "Keeps the compacted context and recent work. Better for large sessions.",
  "Создаёт свежее сжатие и переносит только компактный контекст. Лучше для больших сессий.":
    "Creates a fresh compaction and transfers only compact context. Better for large sessions.",
  "Копирует всё до выбранного ответа. Выбирайте, если важны дословные детали.":
    "Copies everything through the selected answer. Choose this when exact details matter.",
  "Не удалось рассчитать сжатую ветку. Точная копия всё ещё доступна.":
    "The compressed fork could not be estimated. An exact copy is still available.",
  "Этот способ сейчас недоступен": "This method is currently unavailable",
  "Сжатый контекст для этой точки недоступен. Выберите полную историю.":
    "Compact context is unavailable at this point. Choose full history.",
  Объём: "Size",
  Время: "Time",
  неизвестно: "unknown",
  "рассчитается при создании": "calculated during creation",
  Б: "B",
  КБ: "KB",
  МБ: "MB",
  ГБ: "GB",
  "{{count}} с": "{{count}} sec",
  "Создать ответвление": "Create fork",
  "Готовим ответвление. Можно писать дальше — сообщения встанут в очередь.":
    "Preparing the fork. You can keep writing—messages will be queued.",
  "Сверяем перенесённый контекст и готовим ветку к работе.":
    "Reconciling transferred context and preparing the fork for work.",
  "Не удалось создать ответвление.": "The fork could not be created.",
  "Ответвление готово. Открываем…": "The fork is ready. Opening…",
  "Готовим ветку": "Preparing fork",
  "Сверяем контекст": "Reconciling context",
  "Ветка готова": "Fork ready",
  "Создание остановлено": "Creation stopped",
  "Копируем историю": "Copying history",
  "Сжимаем контекст": "Compacting context",
  "Собираем ветку": "Building fork",
  "Переносим полную историю до выбранного ответа.":
    "Copying the full history through the selected answer.",
  "Создаём свежее сжатие во временной копии. Исходная сессия не меняется.":
    "Creating a fresh compaction in a temporary copy. The source session stays unchanged.",
  "Переносим только новый компактный контекст в чистую ветку.":
    "Transferring only the new compact context into a clean fork.",
  "Проверяем точку ответвления. Можно писать дальше — сообщения встанут в очередь.":
    "Checking the fork point. You can keep writing—messages will be queued.",
  "Исходная ветка": "Source branch",
  "Контекст перенесён в сжатом виде из исходной ветки.":
    "Context was transferred from the source branch in compressed form.",
  "Ответвление от {{title}}": "Forked from {{title}}",
  "Ответвление · Родитель недоступен": "Fork · Parent unavailable",
  "Показать ответвления: {{count}}": "Show forks: {{count}}",
  Ответвления: "Forks",
  "Состояние: {{state}}": "Status: {{state}}",
  "Не удалось создать Team-сессию": "Failed to create Team session",
  "Включить браузер": "Enable browser",
  "Выключить браузер": "Disable browser",
  "Браузер включён": "Browser enabled",
  "Браузер подключён": "Browser connected",
  "Изменяем доступ браузера…": "Changing browser access…",
  "Дождитесь завершения текущего хода, чтобы изменить доступ браузера":
    "Wait for the current turn to finish before changing browser access",
  "Не удалось изменить доступ браузера": "Failed to change browser access",
  "Нельзя удалить проект, пока его сессии выполняются, ждут решения или содержат сообщения в очереди":
    "A project cannot be removed while its sessions are running, awaiting a decision, or have queued messages",
  Архив: "Archive",
  "Состояние сервера: {{state}}": "Server status: {{state}}",
  "Доступно обновление CodexNest": "CodexNest update available",
  Настройки: "Settings",
  "Добавить проект": "Add project",
  Проекты: "Projects",
  Активные: "Active",
  "Режим списка сессий": "Session list mode",
  Режим: "Mode",
  Сессии: "Sessions",
  Доска: "Board",
  "Задач пока нет": "No tasks yet",
  "Не удалось загрузить задачи": "Could not load the tasks",
  "Нет активных сессий": "No active sessions",
  "Показать предыдущие": "Show previous",
  "Скрыть предыдущие": "Hide previous",
  Задачи: "Tasks",
  "Без проекта": "No project",
  "Перетащить проект {{project}}": "Drag project {{project}}",
  "Действия с проектом {{project}}": "Actions for project {{project}}",
  "Копировать путь": "Copy path",
  "Порядок сохранён": "Order saved",
  "Не удалось сохранить порядок. Повторите перемещение.":
    "Couldn't save the order. Try the move again.",
  "Переместить выше": "Move up",
  "Переместить ниже": "Move down",
  "Удалить проект": "Remove project",
  "Удалить проект «{{project}}» из Codex Nest? Проект и его сессии исчезнут из приложения, но папка и история сохранятся.":
    "Remove “{{project}}” from Codex Nest? The project and its sessions will disappear from the app, but the folder and history will be preserved.",
  "Создать новую сессию в проекте {{project}}": "Create a new session in {{project}}",
  "Создать новую Team-сессию": "Create a new Team session",
  "Эта сессия создана до появления managed Team tools. Создайте новую Team-сессию.":
    "This session predates managed Team tools. Create a new Team session.",
  "Нельзя выключить Team, пока субагенты работают или их результаты ещё не обработаны. Попросите главного агента завершить или отменить их.":
    "Team mode cannot be disabled while subagents are running or their results are still pending. Ask the root agent to finish or cancel them.",
  "Показать меньше": "Show less",
  "Показать ещё {{count}}": "Show {{count}} more",
  "Пока нет задач": "No tasks yet",
  "Повторить лимиты": "Retry limits",
  "Лимиты Codex": "Codex limits",
  "Лимиты недоступны": "Limits unavailable",
  Лимит: "Limit",
  "{{count}} д": "{{count}}d",
  "{{count}} ч": "{{count}}h",
  "{{count}} мин": "{{count}}m",
  "Обновляем лимиты Codex": "Refreshing Codex limits",
  "Повторить обновление лимитов Codex": "Retry refreshing Codex limits",
  "Показать лимиты Codex": "Show Codex limits",
  "Обновить лимиты Codex: {{text}}": "Refresh Codex limits: {{text}}",
  "Последнее обновление: {{time}}": "Last updated: {{time}}",
  "Не удалось обновить лимиты Codex": "Could not refresh Codex limits",
  Подключено: "Connected",
  "Подключение…": "Connecting…",
  "Нет связи": "Offline",
  "Codex ждёт решения": "Codex needs your decision",
  "Задача завершена": "Task completed",
  "Задача завершилась с ошибкой": "Task failed",
  "Откройте CodexNest для подробностей": "Open CodexNest for details",
  "Задача Codex": "Codex task",
  "Введите bearer token": "Enter the bearer token",
  "Не удалось сохранить подключение": "Failed to save the connection",
  "Подключение к CodexNest": "Connect to CodexNest",
  "Укажите адрес домашнего сервера и bearer token.":
    "Enter the address of your home server and its bearer token.",
  "Адрес сервера": "Server address",
  "HTTP не шифрует token и содержимое сессий. Используйте только доверенную LAN.":
    "HTTP does not encrypt the token or session content. Use it only on a trusted LAN.",
  "Проверяем…": "Checking…",
  Подключиться: "Connect",
  "Разрешены только адреса http:// и https://": "Only http:// and https:// addresses are allowed",
  "Не удалось подключиться к серверу": "Failed to connect to the server",
  "Связь с сервером потеряна": "Connection to the server was lost",
  "Запрашивать разрешение": "Ask for permission",
  "Codex работает в проекте и спрашивает вас перед расширением доступа.":
    "Codex works within the project and asks before expanding access.",
  "Подтверждать автоматически": "Approve automatically",
  "Потенциально опасные действия проверяет отдельный reviewer Codex.":
    "A separate Codex reviewer checks potentially dangerous actions.",
  "Полный доступ": "Full access",
  "Claude запрашивает подтверждение команд и изменений файлов.":
    "Claude asks before running commands and changing files.",
  "Claude выполняет команды и изменяет файлы без запросов разрешения.":
    "Claude runs commands and changes files without permission prompts.",
  "Режим сохраняется для новых сессий и применяется к запущенным агентам Claude.":
    "The mode is saved for new sessions and applied to running Claude agents.",
  "Неограниченный доступ к интернету и любым файлам пользователя на сервере.":
    "Unrestricted access to the internet and any user files on the server.",
  "Не удалось загрузить настройки": "Failed to load settings",
  "Конфигурация Codex изменилась. Проверьте значение и сохраните ещё раз.":
    "The Codex configuration changed. Check the value and save again.",
  "Не удалось сохранить настройки": "Failed to save settings",
  "Не удалось сохранить настройки новых задач": "Failed to save new task settings",
  "Приложение, Codex и сервер": "Application, Codex, and server",
  "Разделы настроек": "Settings sections",
  Приложение: "Application",
  Подключение: "Connection",
  Обслуживание: "Maintenance",
  Скиллы: "Skills",
  "Установленные возможности Codex для выбранного проекта.":
    "Installed Codex capabilities for the selected project.",
  "Каталог и переключатели ниже относятся к выбранному проекту.":
    "The catalog and switches below apply to the selected project.",
  "Проект для скиллов": "Project for skills",
  "Обновить список скиллов": "Refresh skills",
  "Добавьте проект, чтобы посмотреть доступные для него скиллы.":
    "Add a project to view its available skills.",
  "Поиск скиллов": "Search skills",
  "Поиск по названию и описанию": "Search by name and description",
  "Загружаем скиллы…": "Loading skills…",
  "Не удалось загрузить скиллы": "Failed to load skills",
  "Не удалось изменить состояние скилла": "Failed to update skill state",
  "Ошибки обнаружения: {{count}}": "Discovery errors: {{count}}",
  "Скиллы не найдены": "No skills found",
  "Ничего не найдено": "No results",
  "Описание не указано": "No description provided",
  "Выключить скилл {{name}}": "Disable skill {{name}}",
  "Включить скилл {{name}}": "Enable skill {{name}}",
  Проектный: "Repository",
  Пользовательский: "User",
  Административный: "Admin",
  Системный: "System",
  "Доступные скиллы": "Available skills",
  "Нет подходящих скиллов": "No matching skills",
  "Новые задачи": "New tasks",
  "Fast mode по умолчанию": "Fast mode by default",
  "Ускоряет ответы Codex и увеличивает расход лимитов.":
    "Speeds up Codex responses and increases quota usage.",
  "Fast mode недоступен для этой модели.": "Fast mode is unavailable for this model.",
  "Эти значения применяются к новым сессиям и задачам на всех подключённых устройствах.":
    "These values apply to new sessions and tasks on every connected device.",
  "Модель, которая будет выбрана для новых сессий.": "Model selected for new sessions.",
  "Уровень reasoning, выбранный для новых сессий.": "Reasoning level selected for new sessions.",
  "Reasoning по умолчанию": "Default reasoning",
  "Модель для автоматических названий сессий.": "Model used for automatic session titles.",
  "Классификация задач доски": "Board task classification",
  "Даёт новым задачам доски название и категорию. Без неё название — начало текста задачи.":
    "Gives new board tasks a title and a category. When off, the title is the start of the task text.",
  "Модель классификации": "Classification model",
  "Модель, которая классифицирует задачи доски. По умолчанию — самая быстрая.":
    "Model that classifies board tasks. By default, the fastest one.",
  "Модель проверки задач": "Task check model",
  "Читает последний ответ задачи доски: ждёт ли агент оператора и опубликовал ли работу. По умолчанию — самая быстрая модель.":
    "Reads a board task's last reply: whether the agent waits for the operator and whether it published its work. By default, the fastest model.",
  "Стиль ответов для новых задач.": "Response style for new tasks.",
  "По умолчанию": "Default",
  Дружелюбная: "Friendly",
  Прагматичная: "Pragmatic",
  "Без personality": "No personality",
  "Сохраняем…": "Saving…",
  "Сохранить настройки новых задач": "Save new task settings",
  "Разрешения Codex": "Codex permissions",
  "Выбранный режим применяется ко всем задачам со следующего хода.":
    "The selected mode applies to all tasks from their next turn.",
  "Загружаем конфигурацию…": "Loading configuration…",
  "Режим разрешений": "Permission mode",
  "Обнаружена нестандартная конфигурация. Выберите один из режимов и сохраните его.":
    "A custom configuration was detected. Select and save one of the modes.",
  "Настройка переопределена управляемой политикой Codex.":
    "This setting is overridden by a managed Codex policy.",
  "Полный доступ снимает ограничения на файлы и сеть. Используйте его только на доверенном сервере.":
    "Full access removes file and network restrictions. Use it only on a trusted server.",
  Сохранить: "Save",
  "Уведомления браузера": "Browser notifications",
  "События приходят напрямую с вашего сервера, без Google и внешнего push.":
    "Events come directly from your server without Google or external push services.",
  "Уведомления включены. Они приходят, пока вкладка открыта или свёрнута.":
    "Notifications are enabled. They arrive while the tab is open or minimized.",
  "Уведомления заблокированы. Разрешите их в настройках сайта в браузере.":
    "Notifications are blocked. Allow them in the browser's site settings.",
  "Этот браузер не предоставляет системные уведомления для текущего подключения. Некоторые браузеры требуют открыть CodexNest по HTTPS.":
    "This browser does not provide system notifications for the current connection. Some browsers require CodexNest to be opened over HTTPS.",
  Интерфейс: "Interface",
  "Язык интерфейса синхронизируется через сервер; остальные настройки применяются только на этом устройстве.":
    "The interface language is synchronized through the server; other settings apply only to this device.",
  "Язык интерфейса": "Interface language",
  "Синхронизируется между подключёнными устройствами.": "Synchronized across connected devices.",
  "Не удалось сохранить язык интерфейса": "Failed to save the interface language",
  Тема: "Theme",
  "Светлая, тёмная или системная цветовая схема.": "Light, dark, or system color scheme.",
  "Системная тема": "System theme",
  "Светлая тема": "Light theme",
  "Тёмная тема": "Dark theme",
  "Боковая панель": "Sidebar",
  "Ширина боковой панели": "Sidebar width",
  "Расположение списка проектов и задач.": "Placement of the project and task list.",
  Слева: "Left",
  Справа: "Right",
  "Порядок проектов": "Project order",
  "Как проекты расположены в боковой панели.": "How projects are ordered in the sidebar.",
  "Сверху вниз": "Top to bottom",
  "Снизу вверх": "Bottom to top",
  Сервер: "Server",
  "Подключение к CodexNest на этом устройстве.": "CodexNest connection on this device.",
  "Сменить сервер": "Switch server",
  "Настройки применены на сервере для всех клиентов.":
    "Settings were applied on the server for all clients.",
  "Не удалось сохранить настройки распознавания": "Failed to save speech recognition settings",
  "Распознавание речи": "Speech recognition",
  "Эти настройки общие для всех клиентов и сохраняются на сервере.":
    "These settings are shared by all clients and stored on the server.",
  "Не удалось получить настройки распознавания: {{error}}":
    "Failed to load speech recognition settings: {{error}}",
  "Загружаем настройки…": "Loading settings…",
  Провайдер: "Provider",
  "Где обрабатывается записанное аудио.": "Where recorded audio is processed.",
  "Провайдер распознавания речи": "Speech recognition provider",
  "Выберите провайдера": "Select a provider",
  "Локальная модель": "Local model",
  "URL локального STT": "Local STT URL",
  "HTTP-адрес сервиса распознавания на вашем сервере.":
    "HTTP endpoint of the transcription service on your server.",
  "Режим ввода": "Input mode",
  "Распознавать после остановки записи или сразу вводить текст в поле во время речи.":
    "Transcribe after stopping or stream text directly into the input while speaking.",
  "После записи": "After recording",
  "В реальном времени": "Real-time",
  "Словарь терминов": "Term dictionary",
  "Словарь терминов распознавания речи": "Speech recognition term dictionary",
  "По одному на строку. Для замены вариантов укажите их через «=», например: MEXC = мекс, мэкс.":
    'One term per line. Add spoken variants after "=", e.g. MEXC = meks.',
  "MEXC = мекс, мэкс\nOpenRouter\nNest Apps": "MEXC = meks\nOpenRouter\nNest Apps",
  "Аудио остаётся на сервере. В режиме реального времени текст сразу появляется в поле ввода без дополнительной обработки моделью.":
    "Audio stays on the server. In real-time mode, text appears directly in the input field without additional model refinement.",
  "Расставлять пунктуацию и исправлять очевидные ошибки через Codex":
    "Add punctuation and correct obvious errors with Codex",
  "Модель улучшения": "Refinement model",
  "Модель улучшения расшифровки": "Transcript refinement model",
  "Аудио остаётся на сервере. При включённом улучшении в Codex отправляется только распознанный текст.":
    "Audio stays on the server. When refinement is enabled, only the recognized text is sent to Codex.",
  "Модель OpenAI": "OpenAI model",
  "Модель распознавания OpenAI": "OpenAI transcription model",
  "gpt-4o-transcribe — точнее": "gpt-4o-transcribe — more accurate",
  "gpt-4o-mini-transcribe — дешевле": "gpt-4o-mini-transcribe — cheaper",
  "Ключ сохранён; оставьте пустым без изменений": "Key saved; leave empty to keep it unchanged",
  "Хранится на сервере и не возвращается в интерфейс.":
    "Stored on the server and never returned to the interface.",
  Скрыть: "Hide",
  Показать: "Show",
  "Ключ будет удалён": "The key will be removed",
  "API key настроен": "API key configured",
  "Код языка аудио, например ru или en.": "Audio language code, such as ru or en.",
  "Не удалять": "Keep key",
  "Удалить ключ": "Delete key",
  "Ввод API key доступен только через HTTPS или локальное подключение.":
    "API key entry is available only over HTTPS or a local connection.",
  "Аудио отправляется в OpenAI API и оплачивается отдельно от подписки ChatGPT или Codex.":
    "Audio is sent to the OpenAI API and billed separately from a ChatGPT or Codex subscription.",
  Язык: "Language",
  "Язык распознавания": "Recognition language",
  "Настройте URL локального STT или OpenAI API key, чтобы включить микрофон.":
    "Configure a local STT URL or OpenAI API key to enable the microphone.",
  "Выбранный провайдер настроен не полностью. Исправьте параметры и сохраните форму.":
    "The selected provider is not fully configured. Correct the settings and save the form.",
  "Сохранить распознавание": "Save speech recognition",
  "Определяем…": "Detecting…",
  "Только в Android": "Android only",
  "Не удалось получить состояние CodexNest": "Failed to get CodexNest status",
  "Не удалось определить": "Could not determine",
  "Не удалось проверить обновления CodexNest": "Failed to check for CodexNest updates",
  " до версии {{version}}": " to version {{version}}",
  "Обновить CodexNest{{target}}? Интерфейс ненадолго переподключится.":
    "Update CodexNest{{target}}? The interface will briefly reconnect.",
  "Не удалось запустить обновление CodexNest": "Failed to start the CodexNest update",
  "Не удалось открыть загрузку APK": "Failed to open the APK download",
  "Аварийное восстановление": "Emergency recovery",
  "Используйте только если обычное обновление или работа сессий зависли. Эти действия обходят безопасное ожидание активных задач.":
    "Use this only when a normal update or session operation is stuck. These actions bypass the safe wait for active tasks.",
  "Активных ответов: {{count}}. Жёсткий перезапуск может их прервать.":
    "Active responses: {{count}}. A force restart may interrupt them.",
  "Жёсткий перезапуск может прервать незавершённые операции.":
    "A force restart may interrupt unfinished operations.",
  "Жёстко перезапустить CodexNest? Текущее обновление будет остановлено, а незавершённые операции интерфейса могут быть прерваны. Codex daemon останется запущен.":
    "Force restart CodexNest? The current update will be stopped and unfinished interface operations may be interrupted. The Codex daemon will remain running.",
  "Жёстко перезапустить CodexNest? Текущее обновление будет остановлено, а незавершённые операции интерфейса могут быть прерваны. Сессии Codex продолжат работу.":
    "Force restart CodexNest? The current update will be stopped and unfinished interface operations may be interrupted. Codex sessions will keep running.",
  "Жёстко перезапустить Codex daemon? Все активные ответы Codex будут прерваны.":
    "Force restart the Codex daemon? All active Codex responses will be interrupted.",
  "Жёстко перезапустить CodexNest": "Force restart CodexNest",
  "Жёстко перезапустить Codex": "Force restart Codex",
  "Перезапускаем CodexNest…": "Restarting CodexNest…",
  "Перезапускаем Codex…": "Restarting Codex…",
  "Codex daemon аварийно перезапущен.": "The Codex daemon was force restarted.",
  "Не удалось запустить аварийный перезапуск CodexNest":
    "Failed to start the CodexNest force restart",
  "Не удалось аварийно перезапустить Codex daemon": "Failed to force restart the Codex daemon",
  "CodexNest не восстановил соединение после перезапуска.":
    "CodexNest did not reconnect after the restart.",
  "Обновление CodexNest": "CodexNest update",
  Обновление: "Update",
  "Загрузки и ссылки": "Downloads and links",
  "Сервер, APK и расширение для Chrome обновляются из одной проверенной CI-сборки с автоматическим откатом.":
    "The server, APK, and Chrome extension update from the same verified CI build with automatic rollback.",
  "Сервер, веб-интерфейс и APK выпускаются из одной проверенной CI-сборки. При неудачном обновлении сервер автоматически возвращается к предыдущей версии.":
    "The server, web interface, and APK are released from the same verified CI build. If a server update fails, the server automatically returns to the previous version.",
  "Получаем версию CodexNest…": "Loading CodexNest version…",
  "Технические детали": "Technical details",
  "Повторить загрузку технических деталей": "Retry loading technical details",
  Рассуждение: "Reasoning",
  "Готово за {{duration}}": "Completed in {{duration}}",
  "Ошибка через {{duration}}": "Failed after {{duration}}",
  Прервано: "Interrupted",
  "Прервано через {{duration}}": "Interrupted after {{duration}}",
  "Установлено на сервере": "Installed on server",
  "Актуальная версия в GitHub": "Latest version on GitHub",
  "Не проверялась": "Not checked",
  "APK на этом устройстве": "APK on this device",
  Состояние: "Status",
  Результат: "Result",
  "Не удалось сохранить черновики перед загрузкой нового интерфейса. Сохраните ввод и обновите страницу.":
    "Drafts could not be saved before loading the new interface. Save your input and reload the page.",
  "Обновления доступны только для управляемой установки ClaudeNest.":
    "Updates require a managed ClaudeNest installation.",
  "Обновления доступны только для установки через install.sh.":
    "Updates are available only for installations made with install.sh.",
  "Открыть GitHub": "Open GitHub",
  "Не удалось открыть GitHub": "Failed to open GitHub",
  "Скачать свежий APK": "Download latest APK",
  "Скачать расширение для Chrome": "Download Chrome extension",
  "Не удалось открыть загрузку расширения для Chrome":
    "Failed to open the Chrome extension download",
  "Проверить обновления": "Check for updates",
  "Обновляем…": "Updating…",
  "Обновить CodexNest": "Update CodexNest",
  Готово: "Ready",
  Проверка: "Checking",
  Подготовка: "Preparing",
  Сборка: "Building",
  "Переключение версии": "Switching version",
  Перезапуск: "Restarting",
  Обновлено: "Updated",
  "Выполнен откат": "Rolled back",
  Ошибка: "Error",
  "Не удалось загрузить состояние Codex": "Failed to load Codex status",
  "Прокси проверен и применён. Codex daemon готов к работе.":
    "The proxy was verified and applied. The Codex daemon is ready.",
  "Проверка Codex и соединения через прокси завершена.":
    "Codex and its proxy connection were checked.",
  "Обновить Codex и перезапустить daemon?": "Update Codex and restart the daemon?",
  "Codex обновлён, проверен через прокси и перезапущен.":
    "Codex was updated, verified through the proxy, and restarted.",
  "Перезапустить Codex daemon?": "Restart the Codex daemon?",
  "Codex daemon перезапущен.": "The Codex daemon was restarted.",
  "Операция Codex завершилась ошибкой": "The Codex operation failed",
  "Версия и состояние Codex daemon на сервере.": "Codex daemon version and status on the server.",
  "Установленная версия Codex CLI": "Installed Codex CLI version",
  "Актуальная версия Codex CLI": "Latest Codex CLI version",
  "Дождитесь завершения активных ответов: {{count}}.":
    "Wait for active responses to finish: {{count}}.",
  "Дождитесь завершения активных ответов перед обновлением CodexNest.":
    "Wait for active responses to finish before updating CodexNest.",
  "Проверить Codex CLI": "Check Codex CLI",
  "Обновить Codex CLI": "Update Codex CLI",
  "Перезапускаем…": "Restarting…",
  Перезапустить: "Restart",
  Прокси: "Proxy",
  "Внутренние запросы Codex идут через fail-closed прокси; команды агента — напрямую.":
    "Internal Codex requests use the fail-closed proxy; agent commands connect directly.",
  "Получаем состояние прокси…": "Loading proxy status…",
  "Текущий прокси": "Current proxy",
  "WebSocket ChatGPT/OpenAI доступен через прокси.":
    "The ChatGPT/OpenAI WebSocket is reachable through the proxy.",
  "Ввод прокси с паролем доступен только через HTTPS или локальное подключение.":
    "A password-protected proxy can be entered only over HTTPS or a local connection.",
  "Новый HTTP/HTTPS-прокси": "New HTTP/HTTPS proxy",
  "Будет проверен до перезапуска Codex daemon.":
    "It will be verified before the Codex daemon restarts.",
  "Форматы: host:port, host:port:user:password, user:password@host:port или полный URL.":
    "Formats: host:port, host:port:user:password, user:password@host:port, or a full URL.",
  "Проверяем и применяем…": "Checking and applying…",
  "Проверить и применить": "Check and apply",
  "Не настроен": "Not configured",
  " · пароль сохранён": " · password saved",
  Работает: "Running",
  "Не поддерживается": "Unsupported",
  Недоступен: "Unavailable",
  "Открыть список задач": "Open task list",
  "Показать сведения": "Show details",
  "Принудительно обновить сессию": "Force refresh session",
  "Обновляем состояние сессии": "Refreshing session state",
  "Не удалось обновить сессию": "Failed to refresh session",
  "Не удалось создать задачу": "Failed to create task",
  "Новая задача": "New task",
  "Выберите проект": "Select a project",
  "Что поручим Codex?": "What should Codex do?",
  "Введите сообщение или добавьте контекст.": "Enter a message or add context.",
  "Опишите задачу — работа продолжится на сервере, даже если закрыть приложение.":
    "Describe the task — work will continue on the server even if you close the app.",
  "Распознавание речи не настроено": "Speech recognition is not configured",
  "Закрыть сведения": "Close details",
  "Не удалось открыть папку": "Failed to open folder",
  "Не удалось создать папку": "Failed to create folder",
  "Не удалось добавить проект": "Failed to add project",
  "Рабочая папка на сервере": "Working folder on the server",
  Закрыть: "Close",
  "На уровень выше": "Up one level",
  "Путь к папке": "Folder path",
  "Предыдущее изображение": "Previous image",
  "Просмотр изображений": "Image viewer",
  "Домашняя папка": "Home folder",
  Загрузка: "Loading",
  "Новая папка": "New folder",
  "Показывать скрытые": "Show hidden folders",
  "Название новой папки": "New folder name",
  "Создаём…": "Creating…",
  Создать: "Create",
  Отмена: "Cancel",
  "Найти папку": "Find a folder",
  Папки: "Folders",
  "Получаем папки с сервера…": "Loading folders from the server…",
  "Скрытые папки не показаны": "Hidden folders are not shown",
  "В этой папке нет других папок": "There are no other folders here",
  "Добавляем…": "Adding…",
  "Выбрать эту папку": "Select this folder",
  Домашняя: "Home",
  "Сведения о задаче": "Task details",
  Сведения: "Details",
  Сессия: "Session",
  "Разделы сведений": "Details sections",
  Обзор: "Overview",
  Артефакты: "Artifacts",
  "Артефакты, {{count}}": "Artifacts, {{count}}",
  "Загружаем артефакты…": "Loading artifacts…",
  "Не удалось загрузить артефакты.": "Could not load artifacts.",
  "В этой сессии пока нет артефактов": "There are no artifacts in this session yet",
  "Попросите агента опубликовать результат как артефакт.":
    "Ask the agent to publish the result as an artifact.",
  "Файлы появятся здесь, когда Codex приложит их к ответу.":
    "Files will appear here when Codex attaches them to a response.",
  "Артефакты недоступны для этой сессии": "Artifacts are unavailable for this session",
  "Явные артефакты доступны в новых сессиях.": "Explicit artifacts are available in new sessions.",
  Статус: "Status",
  Проект: "Project",
  Создана: "Created",
  Обновлена: "Updated",
  "Рабочая папка": "Working folder",
  Открепить: "Unpin",
  Закрепить: "Pin",
  "Копировать ссылку на сессию": "Copy session reference",
  "Ссылка на сессию скопирована": "Session reference copied",
  "Не удалось скопировать ссылку на сессию. Попробуйте ещё раз.":
    "Could not copy the session reference. Try again.",
  "Файл истории": "History file",
  "Файл истории недоступен": "History file unavailable",
  "Новая сессия": "New session",
  "Закрепить сессию «{{title}}»": "Pin session “{{title}}”",
  "Открепить сессию «{{title}}»": "Unpin session “{{title}}”",
  "Сессия закреплена": "Session pinned",
  "Показать закрепленные ({{count}})": "Show pinned sessions ({{count}})",
  "Свернуть закрепленные ({{count}})": "Collapse pinned sessions ({{count}})",
  "Действия с сессией «{{title}}»": "Actions for session “{{title}}”",
  "Не удалось изменить закрепление сессии": "Failed to change session pinning",
  "Закончить сессию": "Finish session",
  "Подтвердить завершение": "Confirm finish",
  "Вернуть из архива": "Restore from archive",
  Архивировать: "Archive",
  "Сведения о новой задаче": "New task details",
  "Не выбран": "Not selected",
  "Задача будет создана после отправки первого сообщения.":
    "The task will be created after the first message is sent.",
  "Загрузка…": "Loading…",
  Недоступно: "Unavailable",
  "Не Git-репозиторий": "Not a Git repository",
  "Нет изменений": "No changes",
  "{{count}} file": "{{count}} file",
  "{{count}} files": "{{count}} files",
  "{{count}} файл": "{{count}} file",
  "{{count}} файла": "{{count}} files",
  "{{count}} файлов": "{{count}} files",
  "Нужно решение": "Needs attention",
  Выполняется: "Running",
  Завершена: "Completed",
  Прервана: "Interrupted",
  Готова: "Ready",
  Недоступна: "Unavailable",
  "Поиск по названию или ID": "Search by name or ID",
  Разработчик: "Developer",
  "Все разработчики": "All developers",
  Сортировка: "Sort by",
  Рекомендуемые: "Recommended",
  "Цена входа": "Input price",
  "Цена выхода": "Output price",
  "По разработчику": "Developer",
  "${{input}} вход · ${{output}} выход за 1 млн": "${{input}} input · ${{output}} output per 1M",
  "Поставщик {{model}}": "Provider for {{model}}",
  "Поставщик по умолчанию": "Default provider",
  "По умолчанию · {{provider}}": "Default · {{provider}}",
  "Все новые запросы и служебные вызовы идут через выбранного поставщика. Если он не обслуживает модель, запрос завершится ошибкой.":
    "All new requests and service calls go through the selected provider. If it does not serve a model, the request fails with an error.",
  "Этот поставщик не обслуживает выбранную модель — запросы завершатся ошибкой.":
    "This provider does not serve the selected model — requests will fail.",
  "Авто · OpenRouter": "Auto · OpenRouter",
  "Загружаем поставщиков…": "Loading providers…",
  "Не удалось загрузить поставщиков.": "Could not load providers.",
  "Вход / выход: ${{input}} / ${{output}} за 1 млн · {{policy}}":
    "Input / output: ${{input}} / ${{output}} per 1M · {{policy}}",
  "Без обычного хранения (ZDR)": "Zero data retention (ZDR)",
  "Хранение для безопасности": "Safety retention",
  "Политика хранения не подтверждена": "Retention policy unconfirmed",
  "Сведения о выбранном поставщике недоступны.": "Selected provider details are unavailable.",
  "OpenRouter выбирает маршрут по настройкам конфиденциальности.":
    "OpenRouter selects a route according to your privacy settings.",
  Модель: "Model",
  "Настройки модели": "Model settings",
  "Модель и уровень рассуждений": "Model and reasoning effort",
  "Уровень рассуждений": "Reasoning effort",
  "Выключить режим планирования": "Disable Plan mode",
  "Включить режим планирования": "Enable Plan mode",
  "Выключить командный режим": "Disable Team mode",
  "Включить командный режим": "Enable Team mode",
  Тимлид: "Team lead",
  "Команда выполняет поручения": "Team assignments are running",
  "Свернуть сессии команды «{{title}}»": "Collapse team sessions for “{{title}}”",
  "Показать сессии команды «{{title}}»": "Show team sessions for “{{title}}”",
  "Свернуть субагентов": "Collapse subagents",
  "Показать субагентов": "Show subagents",
  "Сессия работника": "Worker session",
  "Выбрать работника": "Choose a worker",
  "Субагенты · {{count}}": "Subagents · {{count}}",
  "{{count}} агент работает": "{{count}} agent running",
  "{{count}} агента работают": "{{count}} agents running",
  "{{count}} агентов работают": "{{count}} agents running",
  "В очереди: {{count}}": "Queued: {{count}}",
  "Требуется внимание: {{count}}": "Needs attention: {{count}}",
  "Субагент управляется родительской сессией. Здесь доступен только просмотр.":
    "This subagent is managed by its parent session. This view is read-only.",
  "Открыть родительскую сессию": "Open parent session",
  "Запуск субагента": "Starting subagent",
  "Запущен субагент": "Subagent started",
  "Не удалось запустить субагента": "Failed to start subagent",
  Субагент: "Subagent",
  Запуск: "Starting",
  Запущен: "Started",
  Ожидает: "Waiting",
  "Запущен {{count}} субагент": "{{count}} subagent started",
  "Запущены {{count}} субагента": "{{count}} subagents started",
  "Запущены {{count}} субагентов": "{{count}} subagents started",
  "Запуск субагентов: {{count}}": "Starting subagents: {{count}}",
  "Запуски субагентов: {{count}}": "Subagent launches: {{count}}",
  "{{count}} работает": "{{count}} running",
  "{{count}} работают": "{{count}} running",
  "{{count}} готов": "{{count}} ready",
  "{{count}} готовы": "{{count}} ready",
  "Статус субагента: {{status}}": "Subagent status: {{status}}",
  "Открыть диалог субагента: {{title}}": "Open subagent conversation: {{title}}",
  "Получен результат субагента": "Subagent result received",
  "Получены результаты субагентов": "Subagent results received",
  "Статус результата: {{status}}": "Result status: {{status}}",
  "Проверки результата": "Result checks",
  Успешно: "Successful",
  Частично: "Partial",
  Заблокировано: "Blocked",
  Пройдена: "Passed",
  "Не запускалась": "Not run",
  Причина: "Reason",
  Изменения: "Changes",
  "Изменённые файлы": "Changed files",
  "Показано {{shown}} из {{total}}": "Showing {{shown}} of {{total}}",
  "Истекло время": "Timed out",
  "Исчерпан бюджет токенов": "Token budget exhausted",
  "Изменения интегрированы": "Changes integrated",
  "Изолированная рабочая папка готова": "Isolated workspace ready",
  "Интегрируем изменения": "Integrating changes",
  "Конфликт интеграции": "Integration conflict",
  "Интеграция не требуется": "No integration needed",
  "Интеграция требует восстановления": "Integration recovery required",
  "Управление целью": "Manage goal",
  Пауза: "Pause",
  Продолжить: "Resume",
  Очистить: "Clear",
  "Выключить режим цели": "Disable Goal mode",
  "Включить режим цели": "Enable Goal mode",
  "Цель активна": "Goal active",
  "Цель на паузе": "Goal paused",
  "Цель заблокирована": "Goal blocked",
  "Достигнут лимит использования": "Usage limit reached",
  "Достигнут бюджет цели": "Goal budget reached",
  "Цель выполнена": "Goal complete",
  "{{count}}м {{seconds}}с": "{{count}}m {{seconds}}s",
  "{{count}}с": "{{count}}s",
  "{{count}} токен": "{{count}} token",
  "{{count}} токена": "{{count}} tokens",
  "{{count}} токенов": "{{count}} tokens",
  "Требуется внимание": "Attention required",
  "Прокрутить к последнему сообщению": "Scroll to latest message",
  "Запрос уже закрыт": "The request is already closed",
  "Разрешить команду?": "Allow this command?",
  "Команда не указана": "No command provided",
  "Сетевой host: {{host}}": "Network host: {{host}}",
  "Отдельные изменения policy": "Separate policy changes",
  "Обычное подтверждение эти правила не применяет.":
    "A regular approval does not apply these rules.",
  "Разрешить изменения файлов?": "Allow file changes?",
  "Запрошенный корень: {{root}}": "Requested root: {{root}}",
  "Несовместимое действие": "Unsupported action",
  "Разрешить один раз": "Allow once",
  "На сессию": "For session",
  Отказать: "Decline",
  "Отменить turn": "Cancel turn",
  "Дополнительные разрешения": "Additional permissions",
  Сеть: "Network",
  Чтение: "Read",
  Запись: "Write",
  "Выдать на turn": "Grant for turn",
  "Codex просит уточнение": "Codex needs clarification",
  "Вопрос {{current}} из {{total}}": "Question {{current}} of {{total}}",
  "Навигация по вопросам": "Question navigation",
  "Вопрос {{current}} из {{total}}: {{header}}{{answered}}":
    "Question {{current}} of {{total}}: {{header}}{{answered}}",
  ", есть ответ": ", answered",
  ", без ответа": ", unanswered",
  "Свой ответ": "Your answer",
  "Ваш ответ": "Your answer",
  "Дополнение к ответу": "Additional answer",
  "Очистить выбор": "Clear selection",
  "Введите ответ.": "Enter your answer.",
  "Выберите вариант ответа.": "Choose an answer.",
  "Очистить ответ": "Clear answer",
  "Отправить ответы": "Submit answers",
  Назад: "Back",
  Далее: "Next",
  "Не удалось сохранить черновик. Повторим при следующем изменении.":
    "Could not save the draft. We’ll retry on the next change.",
  "Сессия недоступна. Сообщение сохранено.": "The session is unavailable. Your message is saved.",
  "Проверяем, было ли сообщение отправлено.": "Checking whether your message was delivered.",
  "Ожидаем восстановления связи. Сообщение сохранено.":
    "Waiting to reconnect. Your message is saved.",
  "Не удалось отправить сообщение. Оно сохранено.": "Could not send your message. It is saved.",
  "Не удалось загрузить историю сессии": "Could not load the session history",
  "Не удалось загрузить историю сессии. Сохранённые сообщения доступны ниже.":
    "Could not load the session history. Saved messages are available below.",
  "Повторить загрузку истории": "Retry loading history",
  "Скопировать сообщение": "Copy message",
  Отправлено: "Sent",
  "Сохранено на устройстве": "Saved on this device",
  "Сервер временно недоступен — повторим отправку": "Server temporarily unavailable — we’ll retry",
  "Codex временно недоступен. Повторим отправку. Сообщение сохранено.":
    "Codex is temporarily unavailable. We’ll retry. Your message is saved.",
  "Не удалось сохранить черновик на устройстве": "Could not save the draft on this device",
  "Не отправлено": "Not sent",
  "Нет связи — повторим отправку": "Offline — we’ll retry sending",
  "Повторить отправку": "Retry sending",
  "Автовыбор через {{seconds}} сек.": "Automatic selection in {{seconds}} sec.",
  "Время автовыбора истекло": "Automatic selection time expired",
  "Действие во внешнем сервисе": "Action in an external service",
  "Открыть в браузере": "Open in browser",
  "Открыть изображение": "Open image",
  "Открыть изображение {{name}}": "Open image {{name}}",
  "Открыть изображение {{number}}": "Open image {{number}}",
  "Загружаем изображение…": "Loading image…",
  "Не удалось загрузить изображение. Повторить": "Could not load image. Retry",
  Отменить: "Cancel",
  "Форма инструмента": "Tool form",
  Отправить: "Submit",
  Выберите: "Select",
  "Заполните обязательное поле «{{field}}»": "Complete the required field “{{field}}”",
  "Выберите больше значений в поле «{{field}}»": "Select more values in “{{field}}”",
  "Выберите меньше значений в поле «{{field}}»": "Select fewer values in “{{field}}”",
  "Codex app-server недоступен": "Codex app-server is unavailable",
  "Без названия": "Untitled",
  "Инструмент завершился с ошибкой": "Tool finished with an error",
  "MCP-инструмент": "MCP tool",
  Инструмент: "Tool",
  "Активность Codex": "Codex activity",
  "Первый ход начат, но цель осталась на паузе. Продолжите её вручную.":
    "The first turn started, but the goal remained paused. Resume it manually.",
  "Эта версия Codex запросила действие, которое CodexNest пока не поддерживает.":
    "This Codex version requested an action that CodexNest does not support yet.",
  "Codex работает": "Codex is working",
  "Ждёт вашего ответа": "Waiting for your answer",
  "Ожидание фоновой команды": "Waiting for the background command",
  "Фоновая команда завершилась (код 0)": "Background command finished (exit code 0)",
  "Ошибка фоновой команды (код {{code}})": "Background command failed (exit code {{code}})",
  "Код завершения фоновой команды неизвестен": "Background command exit code is unknown",
  "Ожидание фоновой команды отменено": "Background command wait cancelled",
  "Ожидание фоновой команды остановлено": "Background command wait stopped",
  "Ожидание фоновой команды прервано при архивировании":
    "Background command wait interrupted by archiving",
  "Ожидание фоновой команды прервано перезапуском":
    "Background command wait interrupted by a restart",
  "Соединение потеряно во время ожидания фоновой команды":
    "Connection lost while waiting for the background command",
  "Истекло время ожидания фоновой команды": "Background command wait timed out",
  "Получен некорректный результат фоновой команды": "Background command returned an invalid result",
  "Не удалось передать результат фоновой команды в сессию":
    "Could not deliver the background command result to the session",
  "Не удалось сохранить состояние фоновой команды": "Could not save the background command state",
  "Ошибка ожидания фоновой команды": "Failed while waiting for the background command",
  "Gemini не завершил запрос. Проверьте вход, прокси и доступ к модели. Запрос автоматически не повторялся.":
    "Gemini did not finish the request. Check sign-in, proxy, and model access. The request was not retried automatically.",
  Аннотация: "Annotate",
  "Аннотация {{number}}": "Annotation {{number}}",
  Аннотации: "Annotations",
  "Перейти к аннотации {{number}}": "Go to annotation {{number}}",
  "Удалить аннотацию {{number}}": "Delete annotation {{number}}",
  "Исходная цитата не найдена в загруженной истории.":
    "The original quote was not found in the loaded history.",
  "В очереди": "Queued",
  Вложения: "Attachments",
  "Выполнен поиск": "Search completed",
  "Выполнена команда": "Command executed",
  Выполнено: "Completed",
  "Выполнены действия": "Actions completed",
  "Выполнены команды": "Commands executed",
  "Да, реализуй этот план": "Yes, implement this plan",
  "Запускаем выполнение плана…": "Starting plan implementation…",
  "Отказаться от плана": "Dismiss plan",
  "Отказываемся от плана…": "Dismissing plan…",
  "Не удалось отказаться от плана": "Failed to dismiss the plan",
  "Состояние сессии изменилось. Обновите сессию и повторите отказ от плана.":
    "The session changed. Refresh it and try dismissing the plan again.",
  "Да, реализуй этот план в режиме цели": "Yes, implement this plan in goal mode",
  "Да, реализуй этот план в режиме оркестратора": "Yes, implement this plan in orchestrator mode",
  "План ещё не обновлён после уточнений":
    "The plan has not yet been updated after your clarifications",
  "План не завершён": "The plan is incomplete",
  "Сначала ответьте на вопросы агента": "Answer the agent's questions first",
  "Сначала обработайте запросы, требующие внимания": "Handle the pending requests first",
  "Действия с задачей": "Task actions",
  "Для доступа к микрофону откройте CodexNest по HTTPS":
    "Open CodexNest over HTTPS to access the microphone",
  "Добавить в очередь": "Add to queue",
  "Сообщение в очередь": "Message to queue",
  "Добавляется…": "Adding…",
  "Добавить изображения": "Add images",
  "Добавить файлы": "Add files",
  "Прикрепляем файлы…": "Attaching files…",
  "Отпустите файлы, чтобы прикрепить": "Drop files to attach",
  "Чтобы прикрепить папку, упакуйте её в архив": "Compress the folder into an archive to attach it",
  "В этом поле можно прикреплять только изображения": "Only images can be attached in this field",
  "Загружаем старые сообщения": "Loading older messages",
  Задача: "Task",
  "Задача не найдена": "Task not found",
  "Заканчиваем…": "Finishing…",
  "Заканчиваем сессию «{{title}}»": "Finishing session “{{title}}”",
  Закончить: "Finish",
  "Закончить сессию «{{title}}»": "Finish session “{{title}}”",
  "Запись {{time}}": "Recording {{time}}",
  "Запись не содержит аудио": "The recording contains no audio",
  "Запись с микрофона не поддерживается на этом устройстве":
    "Microphone recording is not supported on this device",
  "Запись слишком большая": "The recording is too large",
  "Запись на сервере · можно закрыть": "Saved on the server · safe to close",
  "На сервере · ожидание {{time}}": "On the server · waiting {{time}}",
  "На сервере · ожидание": "On the server · waiting",
  "Запрашиваем доступ к микрофону": "Requesting microphone access",
  "Запустить цель": "Start goal",
  "Запустить в режиме цели": "Run in goal mode",
  "Запустить в режиме оркестратора": "Run in orchestrator mode",
  "Изменены файлы": "Files changed",
  "Изменён {{path}}": "Changed {{path}}",
  "Изображение {{number}}": "Image {{number}}",
  "Изображение {{current}} из {{total}}": "Image {{current}} of {{total}}",
  Изображения: "Images",
  Таблица: "Table",
  Файлы: "Files",
  "Использованы инструменты": "Tools used",
  "Идёт распознавание в другой сессии": "A recording is being transcribed in another session",
  Комментарий: "Comment",
  "Комментарий к выделенному тексту": "Comment on selected text",
  "Блок скопирован": "Block copied",
  Копировать: "Copy",
  "Копировать блок": "Copy block",
  "Копировать сообщение": "Copy message",
  "Создать ответвление отсюда": "Fork from here",
  "Микрофон занят другим приложением": "The microphone is in use by another app",
  "Микрофон не найден": "Microphone not found",
  Название: "Name",
  "Направить текущую задачу": "Steer the current task",
  "Направить текущую задачу…": "Steer the current task…",
  "Начать запись": "Start recording",
  "Не выполнено": "Not completed",
  "Нажмите ещё раз, чтобы закончить сессию «{{title}}»":
    "Click again to finish session “{{title}}”",
  "Не удалось закончить сессию": "Failed to finish the session",
  "Не удалось записать аудио": "Failed to record audio",
  "Не удалось изменить настройки": "Failed to change settings",
  "Не удалось изменить сообщение в очереди": "Failed to update the queued message",
  "Не удалось изменить цель": "Failed to change the goal",
  "Не удалось начать запись с микрофона": "Failed to start microphone recording",
  "Не удалось начать реализацию плана": "Failed to start implementing the plan",
  "Не удалось начать реализацию плана в режиме цели":
    "Failed to start implementing the plan in goal mode",
  "Не удалось начать реализацию плана в режиме оркестратора":
    "Failed to start implementing the plan in orchestrator mode",
  "Не удалось отправить сообщение": "Failed to send the message",
  "Не удалось отправить сразу — сообщение осталось в очереди":
    "Could not send immediately — the message remains queued",
  "Это сообщение уже отправлено": "This message has already been sent",
  "Не удалось остановить задачу": "Failed to stop the task",
  "Не удалось отправить запись на сервер": "Failed to upload the recording",
  "Не удалось надежно сохранить запись на устройстве":
    "Failed to save the recording safely on this device",
  "Не удалось очистить цель": "Failed to clear the goal",
  "Не удалось прочитать выбранное изображение": "Failed to read the selected image",
  "Не удалось загрузить выбранный файл": "Failed to upload the selected file",
  "Размер одного файла не должен превышать 100 МБ": "A single file must not exceed 100 MiB",
  "Общий размер вложений не должен превышать 250 МБ":
    "The total attachment size must not exceed 250 MiB",
  "Не удалось распознать запись": "Failed to transcribe the recording",
  "Не удалось скачать файл. Нажмите ещё раз.": "Failed to download the file. Click again.",
  "Просмотр файла {{name}}": "Viewing {{name}}",
  "Открыть {{name}}": "Open {{name}}",
  "открываем…": "opening…",
  "Скачать {{name}}": "Download {{name}}",
  Скачать: "Download",
  "Обновить предпросмотр": "Refresh preview",
  "Закрыть предпросмотр": "Close preview",
  "Вернуться к артефактам": "Back to artifacts",
  "Загружаем файл…": "Loading file…",
  "Предпросмотр этого формата недоступен": "This file format cannot be previewed",
  "Не удалось открыть файл": "Could not open the file",
  "Файл мог быть перемещён или удалён.": "The file may have been moved or deleted.",
  "Файл слишком большой для предпросмотра": "The file is too large to preview",
  "Размер файла — {{size}}. Его можно скачать.":
    "The file is {{size}}. You can download it instead.",
  "Не удалось отобразить PDF": "Could not display the PDF",
  "Скачайте файл, чтобы открыть его в другом приложении.":
    "Download the file to open it in another app.",
  "Готовим страницы PDF…": "Preparing PDF pages…",
  "Не удалось скопировать": "Failed to copy",
  "Не удалось скопировать блок": "Failed to copy block",
  "Не удалось сохранить черновик": "Failed to save the draft",
  "Не удалось удалить сообщение из очереди": "Failed to delete the queued message",
  "Несовместимое событие": "Unsupported event",
  "Нет доступа к микрофону. Разрешите его в настройках приложения или браузера":
    "Microphone access is denied. Allow it in the app or browser settings",
  "Опишите проверяемый результат цели…": "Describe a verifiable goal outcome…",
  "Остановить задачу": "Stop task",
  "Остановить запись": "Stop recording",
  "Отменить запись": "Discard recording",
  "Отменить обработку записи": "Cancel recording processing",
  "Не удалось отменить обработку записи": "Failed to cancel recording processing",
  "Не удалось повторить обработку записи": "Failed to retry recording processing",
  "Повторяем…": "Retrying…",
  "Отправить сейчас": "Send now",
  "Отправляем запись": "Uploading recording",
  "Отправляем запись — не закрывайте": "Uploading recording — do not close",
  "Отправляется…": "Sending…",
  "Отредактированы файлы": "Files edited",
  "Очередь сообщений": "Message queue",
  "Ошибка копирования": "Copy failed",
  Переименовать: "Rename",
  "Изменить сообщение в очереди": "Edit queued message",
  План: "Plan",
  "Повторить загрузку старых сообщений": "Retry loading older messages",
  "Прочитаны файлы": "Files read",
  "Работал {{duration}}": "Worked for {{duration}}",
  "Распознавание не вернуло текст": "Speech recognition returned no text",
  "Распознаём · дольше прогноза на {{time}}": "Transcribing · {{time}} longer than estimated",
  "Распознаём · осталось ≈ {{time}}": "Transcribing · about {{time}} remaining",
  "Распознаём · прошло {{time}}": "Transcribing · {{time}} elapsed",
  Распознаём: "Transcribing",
  "Распознаём запись": "Transcribing recording",
  "Распознаём…": "Transcribing…",
  "Распознать и отправить": "Transcribe and send",
  "Режим голосового ввода": "Voice input mode",
  "Вставить в поле": "Insert into input",
  "Готовим отправку": "Preparing to send",
  "На сервере · готовим результат": "On the server · preparing the result",
  "На сервере · {{status}}": "On the server · {{status}}",
  Скопировано: "Copied",
  "Скопировать прокси": "Copy proxy",
  "Сначала отправьте или удалите аннотации": "Send or delete the annotations first",
  "Сначала отправьте или удалите аннотации к плану": "Send or delete the plan annotations first",
  "Сжать контекст": "Compact the context",
  "Заполненность контекста неизвестна": "Context usage is unknown",
  "Контекст заполнен на {{percent}}%": "Context is {{percent}}% full",
  "Стоимость сессии: {{amount}}": "Session cost: {{amount}}",
  "Не удалось сжать контекст": "Could not compact the context",
  "Сообщение для Codex": "Message for Codex",
  "Следующее изображение": "Next image",
  "Сохранить аннотацию": "Save annotation",
  "Спросите что угодно": "Ask anything",
  Удалить: "Delete",
  "Удалить сообщение из очереди": "Delete queued message",
  "Удалить аннотацию": "Delete annotation",
  "Удалить изображение {{name}}": "Delete image {{name}}",
  "Удалить файл {{name}}": "Delete file {{name}}",
  "Скачать файл {{name}}": "Download file {{name}}",
  "Удаляем…": "Deleting…",
  "Текст сообщения в очереди": "Queued message text",
  "Ход работы": "Progress",
  "Чтобы начать задачу, добавьте рабочую папку.": "Add a workspace folder to start a task.",
  "Этот браузер не поддерживает запись WebM или MP4":
    "This browser does not support WebM or MP4 recording",
  выполняется: "in progress",
  готово: "completed",
  ошибка: "failed",
  "скачиваем…": "downloading…",
  "Установка не управляется installer'ом CodexNest":
    "This installation is not managed by the CodexNest installer",
  "Управление доступно только при daemon-режиме Codex":
    "Management is available only when Codex runs in daemon mode",
  "Codex CLI или daemon недоступны. Установите Codex, выполните вход и запустите codexnest repair.":
    "Codex CLI or daemon is unavailable. Install Codex, sign in, and run codexnest repair.",
  "Файл прокси доступен группе или другим пользователям":
    "The proxy file is accessible to the group or other users",
  "Не удалось прочитать конфигурацию прокси": "Failed to read the proxy configuration",
  "Конфигурация прокси повреждена или противоречива":
    "The proxy configuration is corrupt or inconsistent",
};

export type TranslationVariables = Record<string, string | number>;
export type Translate = (key: string, variables?: TranslationVariables) => string;

type I18nContextValue = {
  language: UiLanguage;
  setLanguage(language: UiLanguage): void;
  t: Translate;
};

const fallbackContext: I18nContextValue = {
  language: "ru",
  setLanguage: () => undefined,
  t: (key, variables) => translate("ru", key, variables),
};

const I18nContext = createContext<I18nContextValue>(fallbackContext);

export function I18nProvider({ children }: PropsWithChildren) {
  const [language, setLanguageState] = useState<UiLanguage>(readInitialLanguage);

  const setLanguage = useCallback((next: UiLanguage) => {
    setLanguageState(next);
    localStorage.setItem(LANGUAGE_KEY, next);
    document.documentElement.lang = next;
  }, []);

  useEffect(() => {
    localStorage.setItem(LANGUAGE_KEY, language);
    document.documentElement.lang = language;
  }, [language]);

  const value = useMemo<I18nContextValue>(
    () => ({
      language,
      setLanguage,
      t: (key, variables) => translate(language, key, variables),
    }),
    [language, setLanguage],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

export function translate(
  language: UiLanguage,
  key: string,
  variables?: TranslationVariables,
): string {
  const template = language === "en" ? (ENGLISH[key] ?? key) : key;
  return interpolate(applicationText(template), variables);
}

/** Why a board task waits for the operator, as the shared board service words it. */
const BOARD_REASONS: Record<string, string> = {
  "Choose a project to start the worker": "Выберите проект для запуска работника.",
  "The session was stopped; continue it or start again":
    "Сессия остановлена. Продолжите её или начните заново.",
  "The session failed; continue it or start again":
    "Сессия завершилась ошибкой. Продолжите её или начните заново.",
  "The session is unavailable; continue it or start again":
    "Сессия недоступна. Продолжите её или начните заново.",
  "Could not tell whether the agent finished; open the session":
    "Не удалось понять, закончил ли агент. Откройте сессию.",
  "The agent is waiting for an answer": "Агент ждёт ответа.",
  "Task classification did not finish; retry classification":
    "Категория не определена. Повторите категоризацию.",
  "Task classification timed out after 2 minutes; retry classification":
    "Классификация не завершилась за 2 минуты и была остановлена. Повторите классификацию.",
  "The task's agent is working; wait or stop it":
    "Агент работает над задачей. Дождитесь его или остановите.",
  "A selected card already has an active session": "У задачи уже идёт сессия.",
  "The task already has a session; continue it or start again":
    "У задачи уже есть сессия. Продолжите её или начните заново.",
  "Describe what to change": "Напишите, что доработать.",
};

export function localizeKnownServerText(
  language: UiLanguage,
  value: string | null | undefined,
): string | null {
  if (!value) return null;
  const accountErrors: Record<string, string> = {
    "Codex sign-in expired; start again": "Время входа в Codex истекло. Начните вход заново.",
    "Choose a connection before signing in": "Сначала выберите подключение аккаунта.",
    "Configure this account's connection before using it":
      "Настройте подключение аккаунта перед использованием.",
    "Wait for this account's active responses before changing its connection":
      "Дождитесь завершения ответов этого аккаунта, затем измените подключение.",
    "Wait for the active response before changing its account":
      "Дождитесь завершения текущего ответа перед сменой аккаунта.",
    "Could not refresh Codex account; sign in again or retry":
      "Не удалось обновить аккаунт Codex. Проверьте прокси или войдите заново.",
    "Could not connect to the account runtime; check its proxy and retry":
      "Нет подключения к аккаунту Codex. Проверьте его прокси и повторите попытку.",
    "Could not launch the account runtime service":
      "Не удалось запустить аккаунт Codex. Повторите попытку и проверьте журнал сервиса.",
    "Proxy address is invalid or ambiguous; choose a parsed address":
      "Проверьте строку прокси и выберите правильный разбор адреса.",
    "Wait for active Codex responses before switching accounts":
      "Переключить аккаунт можно после завершения активных ответов.",
    "Codex account is switching; retry the message shortly":
      "Аккаунт Codex переключается. Повторите отправку через несколько секунд.",
    "Select another Codex account before removing the current account":
      "Перед удалением текущего аккаунта Codex выберите другой.",
    "Cancel the Codex login before removing this account":
      "Отмените вход в Codex перед удалением аккаунта.",
    "A Codex login is already in progress":
      "Вход в Codex уже выполняется. Завершите или отмените его.",
    "Codex account identity changed; sign in again": "Аккаунт Codex изменился. Войдите заново.",
    "Could not start Codex login; check the connection and retry":
      "Не удалось начать вход в Codex. Проверьте подключение и повторите попытку.",
    "Could not open Codex account; check the connection and retry":
      "Не удалось открыть аккаунт Codex. Проверьте подключение и повторите попытку.",
    "Codex account needs a ChatGPT login": "Войдите заново в аккаунт ChatGPT для Codex.",
    "Codex account not found": "Аккаунт Codex не найден. Обновите список.",
  };
  if (accountErrors[value]) return language === "ru" ? accountErrors[value]! : value;
  if (value === "Fast mode is not supported by the selected model") {
    return translate(language, "Fast mode недоступен для этой модели.");
  }
  if (value === "No speech was detected in the recording") {
    return language === "ru"
      ? "В записи не обнаружена речь. Проверьте микрофон и запишите ещё раз."
      : "No speech was detected. Check your microphone and record again.";
  }
  if (value === "Voice upload ID was reused for a different recording") {
    return language === "ru"
      ? "Идентификатор голосовой записи уже использован для другой записи. Удалите сохранённую запись и запишите новую."
      : "This voice upload ID was already used for a different recording. Discard the saved recording and record a new one.";
  }
  if (value === "Voice upload id belongs to another thread") {
    return language === "ru"
      ? "Сохранённая голосовая запись относится к другой сессии. Удалите её и запишите новую."
      : "This saved voice recording belongs to another session. Discard it and record a new one.";
  }
  if (value === "Voice input is already being queued; manage its message in the queue") {
    return language === "ru"
      ? "Голосовое сообщение уже добавляется в очередь. Управляйте им в очереди сообщений."
      : "Voice input is already being queued; manage its message in the queue.";
  }
  if (value === "Retry or reconcile the previous voice delivery before creating another") {
    return language === "ru"
      ? "Сначала повторите или удалите предыдущую голосовую запись, прежде чем отправлять новую."
      : "Retry or discard the previous voice delivery before sending another.";
  }
  if (value === "Voice transcription failed; the recording is saved for retry") {
    return language === "ru"
      ? "Не удалось распознать голосовое сообщение; запись сохранена — можно повторить."
      : "Voice transcription failed; the recording is saved for retry.";
  }
  if (
    value === "Voice recording is no longer available" ||
    value === "Recording is no longer available"
  ) {
    return language === "ru"
      ? "Голосовая запись больше недоступна."
      : "Voice recording is no longer available.";
  }
  if (value === "Voice transcription failed") {
    return language === "ru"
      ? "Не удалось распознать голосовое сообщение."
      : "Voice transcription failed.";
  }
  if (
    value === "The draft changed before voice upload" ||
    value === "Draft changed before the recording upload" ||
    value === "Draft changed on another device" ||
    value === "Черновик изменился на другом устройстве." ||
    value === "Черновик изменился на другом устройстве"
  ) {
    return language === "ru"
      ? "Черновик изменился; сохранённая запись не была потеряна. Повторите восстановление."
      : "The draft changed before voice upload; your saved recording was not lost. Retry recovery.";
  }
  if (
    value === "Vocabulary is too large" ||
    value === "Vocabulary must be at most 16 KiB" ||
    value === "Vocabulary exceeds the 16 KiB limit" ||
    /^Vocabulary\b.*(?:too large|16\s*(?:KiB|KB)|16384)/i.test(value)
  ) {
    return language === "ru"
      ? "Словарь терминов слишком большой (максимум 16 КБ). Сократите список и сохраните снова."
      : "Term dictionary is too large (maximum 16 KiB). Shorten the list and save again.";
  }
  if (value === "Bot token and chat ID are required to enable the Telegram bot") {
    return language === "ru"
      ? "Чтобы включить Telegram-бота, укажите токен бота и Chat ID."
      : "Enter a bot token and Chat ID to enable the Telegram bot.";
  }
  if (
    value === "botToken must be a valid non-empty token" ||
    value === "Укажите корректный токен Telegram-бота."
  ) {
    return language === "ru"
      ? "Укажите корректный токен Telegram-бота."
      : "Enter a valid Telegram bot token.";
  }
  if (
    value === "chatId must be a numeric Telegram chat ID (1 to 20 digits, optional leading minus)"
  ) {
    return language === "ru"
      ? "Chat ID должен состоять из цифр (от 1 до 20, для групп — со знаком минус)."
      : "Chat ID must contain 1 to 20 digits (with an optional leading minus for groups).";
  }
  if (value === "Укажите корректный числовой chatId.") {
    return language === "ru"
      ? "Укажите корректный числовой Chat ID."
      : "Enter a valid numeric Chat ID.";
  }
  if (value === "Тестовое сообщение успешно отправлено.") {
    return language === "ru"
      ? "Тестовое сообщение успешно отправлено."
      : "Test message sent successfully.";
  }
  const telegramTestSent = /^Тестовое сообщение отправлено от (@.+)\.$/u.exec(value);
  if (telegramTestSent) {
    return language === "ru"
      ? `Тестовое сообщение отправлено от ${telegramTestSent[1]}.`
      : `Test message sent from ${telegramTestSent[1]}.`;
  }
  if (value === "Telegram settings operation failed") {
    return language === "ru"
      ? "Не удалось выполнить операцию с настройками Telegram-бота."
      : "Telegram settings operation failed";
  }
  if (language === "ru") {
    if (value === "Search result changed; search again")
      return "История изменилась. Повторите поиск.";
    if (value === "Session history is unavailable") return "История сессии недоступна";
    if (value === "Claude Code context compaction is disabled")
      return "Сжатие контекста отключено в Claude Code.";
    if (value === "Choose a supported OpenRouter model for context compression")
      return "Выберите модель OpenRouter, которая поддерживает сжатие контекста.";
    if (value === "Configure an OpenRouter key before compressing context")
      return "Настройте ключ OpenRouter для сжатия контекста.";
    if (
      value ===
      "Claude Code did not confirm a compact context. Check the model and compaction settings. An accepted command will not be sent again."
    )
      return "Claude Code не подтвердил сжатие. Проверьте модель и настройки сжатия. Принятая команда не будет отправлена повторно.";
    if (value === "The native fork could not be materialized")
      return "Не удалось подготовить историю новой ветки.";
    if (value === "Context can be compacted when the session is idle")
      return "Контекст можно сжать, когда сессия свободна";
    if (value === "Realtime speech recognition requires a local STT server") {
      return "Распознавание речи в реальном времени требует локальный STT-сервер";
    }
    if (value === "Local STT server does not support realtime streaming") {
      return "Локальный STT-сервер не поддерживает потоковое распознавание в реальном времени";
    }
    if (value === "Speech recognition connection failed") {
      return "Не удалось подключиться к распознаванию речи";
    }
    if (value === "Speech recognition connection closed") {
      return "Соединение распознавания речи прервано";
    }
    if (value === "Audio capture is not supported in this browser") {
      return "Запись с микрофона не поддерживается на этом устройстве";
    }
    if (value === "File exceeds the 100 MiB limit") {
      return "Размер одного файла не должен превышать 100 МБ";
    }
    if (value === "Attachments exceed the 250 MiB message limit") {
      return "Общий размер вложений не должен превышать 250 МБ";
    }
    if (value === "File attachment is unavailable") {
      return "Прикреплённый файл больше недоступен";
    }
    if (value === "Upload is too large") return "Загружаемый файл слишком большой";
    if (value === "Scheduled task not found") return "Задача по расписанию не найдена";
    if (value === "Scheduled task is already running")
      return "Задача по расписанию уже выполняется";
    if (value === "Scheduled task proposal not found")
      return "Предложение по задаче не найдено или уже обработано";
    if (value === "Scheduled task changed; reload before saving")
      return "Задача изменилась; обновите данные перед сохранением";
    if (value === "Scheduled task changed since this proposal was created")
      return "Задача изменилась после создания этого предложения";
    if (value === "The session engine is not ready") return "Движок сессий ещё не готов";
    if (
      value === "Target session was not found in this application" ||
      value === "Target session was not found"
    ) {
      return "Целевая сессия не найдена в этом приложении";
    }
    if (value === "Scheduled task target must be a standalone session") {
      return "Целью задачи может быть только обычная самостоятельная сессия";
    }
    if (value === "Architect cannot be assigned to a scheduled task") {
      return "Архитектора нельзя назначить исполнителем задачи по расписанию";
    }
    if (
      value === "schedule_self_update cannot change assignee; use schedule_propose_update instead"
    ) {
      return "schedule_self_update не может менять исполнителя; используйте schedule_propose_update";
    }
    if (
      value ===
      "This scheduled task does not belong to the current session; use schedule_propose_update to request changes with user confirmation"
    ) {
      return "Эта задача не принадлежит текущей сессии; запросите изменения через schedule_propose_update";
    }
    if (
      value ===
      "This scheduled task does not belong to the current session; use schedule_propose_delete to request deletion with user confirmation"
    ) {
      return "Эта задача не принадлежит текущей сессии; запросите удаление через schedule_propose_delete";
    }
    if (value === "Scheduled task tools require a session attached to a project directory") {
      return "Инструменты расписания требуют сессию, привязанную к каталогу проекта";
    }
    if (
      value === "This session is not linked to a single scheduled task; pass scheduleId explicitly"
    ) {
      return "Эта сессия не связана с одной задачей по расписанию; укажите scheduleId явно";
    }
    if (value === "Unable to determine session project") {
      return "Не удалось определить проект сессии";
    }
    if (value === "Provide at least one field to update") {
      return "Укажите хотя бы одно поле для обновления";
    }
    if (value === 'assignee.kind must be "session", "worker", or "existing_session"') {
      return "Неподдерживаемый тип исполнителя задачи";
    }
    const providerMismatch =
      /^This scheduled task belongs to (.+?)\. Transfer it to (.+?) before running it here\.$/u.exec(
        value,
      );
    if (providerMismatch) {
      return `Эта задача принадлежит ${providerMismatch[1]}. Перенесите её в ${providerMismatch[2]}, чтобы запускать здесь.`;
    }
    const memoryTooLarge =
      /^Scheduled task memory is (\d+) bytes, exceeding the (\d+)-byte limit$/u.exec(value);
    if (memoryTooLarge) {
      return `Память задачи занимает ${Number(memoryTooLarge[1]).toLocaleString("ru-RU")} байт и превышает лимит ${Number(memoryTooLarge[2]).toLocaleString("ru-RU")} байт.`;
    }
    const board = BOARD_REASONS[value];
    if (board) return board;
    return value;
  }
  const direct = ENGLISH[value];
  if (direct) return direct;
  const execAmendment = /^Разрешать похожую команду: (.*)$/s.exec(value);
  if (execAmendment) return `Allow similar command: ${execAmendment[1]}`;
  const networkAmendment = /^(Разрешать|Запрещать) сеть для (.*)$/s.exec(value);
  if (networkAmendment) {
    return `${networkAmendment[1] === "Разрешать" ? "Allow" : "Deny"} network access for ${networkAmendment[2]}`;
  }
  return value;
}

export function readInitialLanguage(): UiLanguage {
  const stored = localStorage.getItem(LANGUAGE_KEY);
  if (stored === "en" || stored === "ru") return stored;
  return LEGACY_INSTALLATION_KEYS.some((key) => localStorage.getItem(key) !== null) ? "ru" : "en";
}

function interpolate(template: string, variables?: TranslationVariables): string {
  if (!variables) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
    String(variables[name] ?? ""),
  );
}
