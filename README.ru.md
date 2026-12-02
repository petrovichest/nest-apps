<h1 align="center">Nest Apps</h1>

<p align="center"><a href="./README.md">English</a> · Русский</p>

<p align="center">
  <a href="./docs/assets/cover.png"><img src="./docs/assets/cover.png" width="1600" alt="Nest Apps: рабочие пространства на компьютере и телефоне для CodexNest, ClaudeNest, GeminiNest и OpenNest" /></a>
</p>

<p align="center">
  <strong>Self-hosted рабочие пространства для coding-CLI на компьютере и телефоне.</strong><br />
  Запустите Codex CLI, Claude Code, Antigravity (Gemini) и OpenRouter на одном Linux-хосте — работайте из любого браузера, PWA или Android-приложения.
</p>

<p align="center">
  <a href="https://github.com/petrovichest/nest-apps/actions/workflows/ci.yml"><img src="https://github.com/petrovichest/nest-apps/actions/workflows/ci.yml/badge.svg" alt="Статус CI" /></a>
  <a href="https://github.com/petrovichest/nest-apps/releases/tag/rolling-latest"><img src="https://img.shields.io/github/v/release/petrovichest/nest-apps?label=rolling-latest&amp;color=646660" alt="Релиз rolling-latest" /></a>
  <a href="https://github.com/petrovichest/nest-apps/releases/tag/opennest-rolling"><img src="https://img.shields.io/badge/release-opennest--rolling-4f5b66" alt="Релиз opennest-rolling" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-292a29" alt="Лицензия Apache 2.0" /></a>
</p>

<p align="center">
  <a href="#какое-приложение-выбрать">Выбор приложения</a> ·
  <a href="#быстрый-старт">Быстрый старт</a> ·
  <a href="#как-это-работает">Как это работает</a> ·
  <a href="#возможности-экосистемы">Возможности</a> ·
  <a href="#скриншоты">Скриншоты</a> ·
  <a href="./docs/getting-started.ru.md">Онбординг</a> ·
  <a href="#граница-безопасности">Безопасность</a>
</p>

Nest Apps — неофициальный self-hosted набор приложений для одного владельца. Проект не связан с
OpenAI, Anthropic, Google или OpenRouter и не поддерживается ими.

## Какое приложение выбрать

Все четыре приложения разделяют единый интерфейс и работают независимо рядом друг с другом на одном
Linux-хосте со своими портами, токенами, PWA, Android APK и Chrome-расширениями:

- **Выберите [CodexNest](./deploy/DEPLOYMENT.md)**, если используете подписки ChatGPT/Codex и нужен
  максимум возможностей: Plan, оркестрация Team, бюджеты Goal, форки, артефакты и общая Kanban-доска.
- **Выберите [ClaudeNest](./apps/claude-server/README.md)**, если работаете с подписками Claude Code
  и нужны мультиаккаунтность, режим Plan, инструменты Chrome и общая Kanban-доска.
- **Выберите [GeminiNest](./apps/gemini-server/README.md)**, если используете Google AI Ultra через
  Antigravity CLI (ACP v1) и нужны per-account прокси, маршрутизация `google-only`, артефакты и общая Kanban-доска.
- **Выберите [OpenNest](./apps/open-server/README.md)**, если предпочитаете pay-as-you-go модели
  OpenRouter через Claude Code с форками, артефактами и приватной Kanban-доской.

| Приложение (порт)                                          | Нативный runtime                                                                         | Канал              | Аккаунты и сеть                                                                                                                                                                               | Режимы и доска                                                                           | Расширение, голос и APK                                                             |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **[CodexNest](./deploy/DEPLOYMENT.md)** (`:4310`)          | Codex CLI `>=0.173.0` (свой Node `24.18.0`)                                              | `rolling-latest`   | ChatGPT OAuth device-code; мультиаккаунтность, прокси, `autoSwitch`, `warmLimits`                                                                                                             | Plan, Team, Goal, форки, артефакты, **общая Kanban** и Работники, `nest_sessions`        | `codexnest-browser-*`, Local + OpenAI STT, `CodexNest-latest.apk`                   |
| **[ClaudeNest](./apps/claude-server/README.md)** (`:4311`) | Claude Code `2.1.289` (свой Node `24.18.0`)                                              | `rolling-latest`   | Штатный вход CLI; мультиаккаунтность, прокси, `autoSwitch`, `warmLimits`                                                                                                                      | Plan, **общая Kanban** и Работники, `nest_sessions` (без Team, Goal, форков, артефактов) | `claudenest-browser-*`, Local STT, `ClaudeNest-latest.apk`                          |
| **[GeminiNest](./apps/gemini-server/README.md)** (`:4312`) | Antigravity CLI ACP v1 (`agy`/`antigravity`, Node 24 хоста)                              | `rolling-latest`   | Google AI Ultra OAuth и refresh-токен (`bwrap`); мультиаккаунтность, прокси на аккаунт, `google-only`, `autoSwitch`, `warmLimits`, [opt-in root ACP](./deploy/gemininest/root-working-acp.md) | Артефакты, **общая Kanban** и Работники, `nest_sessions` (без Plan, Team, Goal, форков)  | `gemininest-browser-*`, Local + OpenAI STT, `GeminiNest-latest.apk`, обновление CLI |
| **[OpenNest](./apps/open-server/README.md)** (`:4313`)     | По умолчанию: Claude Code `2.1.289` поверх OpenRouter (Linux `x86_64`, Node 24, `bwrap`) | `opennest-rolling` | OpenRouter API key + опциональный прокси                                                                                                                                                      | Plan, форки, артефакты, **приватная Kanban** и Работники, `nest_sessions`                | `opennest-browser-*`, Local STT, `OpenNest-latest.apk`                              |

> **Legacy-режим OpenNest:** Старые установки на базе OpenCode `1.19.5` (с Team, Goal и OpenAI STT)
> описаны отдельно в [apps/open-server/README.md](./apps/open-server/README.md#legacy-opencode-runtime).

## Быстрый старт

> **Только приватный доступ.** Держите порты `4310–4313` на самом хосте, в полностью доверенной LAN
> или вашей приватной VPN (WireGuard/Tailscale). Не открывайте Nest Apps в интернет. Перед
> подключением прочитайте о [границе безопасности](#граница-безопасности).

Запустите установщик нужного приложения от обычного пользователя Linux (не от `root`):

```bash
# CodexNest (:4310)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install.sh | bash

# ClaudeNest (:4311)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install-claudenest.sh | bash

# GeminiNest (:4312)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/rolling-latest/install-gemininest.sh | bash

# OpenNest (:4313, отдельный канал opennest-rolling)
curl -fsSL https://github.com/petrovichest/nest-apps/releases/download/opennest-rolling/install-opennest.sh | bash
```

### Требования перед установкой

| Приложение     | ОС / Архитектура                             | Node.js              | Обязательный CLI и утилиты хоста                                                            | Токен владельца                       |
| -------------- | -------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------- |
| **CodexNest**  | Ubuntu/Debian (`amd64`, `arm64`) + `systemd` | Встроенный `24.18.0` | Авторизованный Codex CLI `>=0.173.0`, `curl`, `git`                                         | Выводится один раз при установке      |
| **ClaudeNest** | Linux (`amd64`, `arm64`) + `systemd`         | Встроенный `24.18.0` | Авторизованный Claude Code `2.1.289`, `curl`, `git`, `flock`                                | `~/.config/claudenest/token` (`0600`) |
| **GeminiNest** | Linux + `systemd`                            | Системный Node `24`  | Antigravity CLI (`agy`/`antigravity`), `git`, `curl`, `flock` (`bwrap` для входа по токену) | `~/.config/gemininest/token` (`0600`) |
| **OpenNest**   | Linux `x86_64` + `systemd`                   | Системный Node `24`  | Claude Code `2.1.289`, OpenCode `1.19.5`, `bwrap`, `git`, `npm`, `flock`                    | `~/.config/opennest/token` (`0600`)   |

Пройдите пошаговый **[10-минутный онбординг](./docs/getting-started.ru.md)**, чтобы выполнить вход,
подключить браузер и Android, настроить аккаунты с прокси и запустить первую карточку Kanban и
Работника.

## Как это работает

**Один Linux-хост. До четырёх независимых приложений. Любое число ваших устройств.** Запустите
серверы Nest и нативные CLI на рабочей станции, мини-ПК или headless-сервере. Репозитории,
инструменты сборки, токены и активные задачи остаются на хосте; браузерам, PWA и Android-приложениям
не нужны ни CLI, ни локальные копии проектов.

[![Один Linux-хост запускает CodexNest, ClaudeNest, GeminiNest и OpenNest с общей шиной Kanban и Работников для трёх подписочных приложений, обслуживая любое число компьютерных и мобильных клиентов через приватную VPN или доверенную LAN](./docs/assets/how-it-works-ru.png)](./docs/assets/how-it-works-ru.png)

CodexNest (`:4310`), ClaudeNest (`:4311`) и GeminiNest (`:4312`) разделяют одну локальную шину
[Kanban-доски, Работников, Архитектора и Процессов](./docs/kanban.md) в
`~/.local/share/nest-apps/kanban`: один проект может сочетать сессии разных провайдеров и напрямую
открывать нужное приложение. OpenNest (`:4313`) хранит изолированную приватную доску в своём
каталоге состояния.

## Возможности экосистемы

- **Kanban, Работники, Архитектор, Процессы и память:** Создавайте задачи текстом, голосом или
  картинками; классификатор сам назовёт, распределит и разделит составные карточки. Проектируйте
  проектных Работников через **Архитектора**, делегируйте и уточняйте задачи между коллегами,
  смотрите дерево запусков разных приложений в **Процессах**, ведите память работников и
  переписывайтесь между сессиями через MCP `nest_sessions` во всех четырёх приложениях.
- **Мультиаккаунтность, автопереключение и прокси:** Управляйте пулами аккаунтов ChatGPT, Claude и
  Google AI Ultra с индивидуальными HTTP/HTTPS/SOCKS5-прокси, отслеживанием квот, автопереключением
  (`autoSwitch`) и прогревом лимитов (`warmLimits`). GeminiNest дополнительно маршрутизирует рабочие
  сессии через доменный мост `google-only`, чтобы сторонние инструменты ходили напрямую.
- **Структурированные режимы и управление по ходу:** Следите за рассуждениями, командами, диффами и
  уточняющими вопросами; корректируйте активный ход (steer) или ставьте сообщения в надёжную FIFO-очередь;
  используйте режим Plan, управляемые задачи Team и бюджеты Goal (CodexNest), точные/сжатые форки,
  просмотр артефактов, полнотекстовый поиск по истории и просмотр изменений Git.
- **Chrome-расширение и захват сети:** Четыре независимых расширения (`codexnest-browser-*`,
  `claudenest-browser-*`, `gemininest-browser-*`, `opennest-browser-*`) работают рядом друг с другом:
  компактный popup, Chrome Side Panel, группы вкладок на сессию, управление через `chrome.debugger` и
  полный нередактируемый захват сети (1 000 обменов на вкладку, до 100 МиБ на тело, до 1 ГиБ на привязку).
- **Android APK, PWA, уведомления и голос:** Устанавливайте отдельные подписанные APK
  (`com.codexnest.app`, `com.claudenest.app`, `com.gemininest.app`, `com.opennest.app`) или добавьте
  HTTPS-интерфейс на экран «Домой» в iOS. Android-уведомления полностью self-hosted через фоновый
  WebSocket (без Firebase и Google Play Services). Голосовой ввод работает через локальный STT
  (`whisper.cpp` или [`deploy/local-stt-server.py`](./deploy/local-stt-server.py)) и OpenAI STT
  (CodexNest и GeminiNest).

## Скриншоты

Все проекты, аккаунты, доски и диалоги ниже — подготовленные демонстрационные данные. Нажмите на
любое изображение, чтобы открыть его в полном размере.

### Рабочее пространство чата и общая Kanban-доска проекта

[![Тёмная тема на компьютере: парящая панель проектов, диалог, план и компактное поле ввода](./docs/assets/desktop-session.png)](./docs/assets/desktop-session.png)

[![Светлая тема на компьютере: общая Kanban-доска проекта со стадиями, карточками и панелью задачи](./docs/assets/desktop-kanban.png)](./docs/assets/desktop-kanban.png)

### Работники, Архитектор, Процессы и мультиаккаунтность

[![Экран компьютера: каталог проектных Работников и встроенный Архитектор (Работники → Работники)](./docs/assets/desktop-workers.png)](./docs/assets/desktop-workers.png)

[![Экран компьютера: обзор межприложенческих процессов и сессий работников (Работники → Процессы)](./docs/assets/desktop-processes.png)](./docs/assets/desktop-processes.png)

[![Настройки на компьютере: пул аккаунтов, квоты, автопереключение и прокси на аккаунт](./docs/assets/desktop-accounts.png)](./docs/assets/desktop-accounts.png)

### Проверка активности, уточняющие вопросы и очередь

[![Раскрытый ход работы на компьютере: команды, результаты тестов и изменения файлов](./docs/assets/desktop-activity.png)](./docs/assets/desktop-activity.png)

[![Уточняющий вопрос на компьютере рядом с сообщением в очереди](./docs/assets/desktop-queue.png)](./docs/assets/desktop-queue.png)

### Мобильный веб и Android APK

<p align="center">
  <a href="./docs/assets/mobile-sessions.png"><img src="./docs/assets/mobile-sessions.png" width="260" alt="Мобильный список сессий с проектами, закреплёнными и активными чатами" /></a>
  <a href="./docs/assets/mobile-session.png"><img src="./docs/assets/mobile-session.png" width="260" alt="Мобильное рабочее пространство чата с планом и компактным полем ввода" /></a>
</p>

<p align="center"><sub>Переключайте сессии · Продолжайте работу с телефона</sub></p>

<p align="center">
  <a href="./docs/assets/mobile-question.png"><img src="./docs/assets/mobile-question.png" width="260" alt="Мобильный интерфейс: варианты ответа на вопрос и сообщение в очереди" /></a>
  <a href="./docs/assets/mobile-report.png"><img src="./docs/assets/mobile-report.png" width="260" alt="Мобильный просмотрщик артефактов и отчётов Markdown" /></a>
</p>

<p align="center"><sub>Отвечайте на вопросы · Открывайте артефакты</sub></p>

## Граница безопасности

Nest Apps — локальное ПО для одного владельца. Используйте порты `4310–4313` только на самом хосте,
в полностью доверенной частной LAN или в приватной сети WireGuard/Tailscale. Никогда не публикуйте
их через публичный port forwarding, UPnP, публичные туннели или открытые правила cloud firewall.

Bearer token даёт права владельца, а серверы работают с правами Linux-пользователя (включение
[opt-in root ACP](./deploy/gemininest/root-working-acp.md) в GeminiNest передаёт авторизованным
клиентам GeminiNest выполнение с правами `root`). Обычный HTTP не шифрует токены, промпты, вывод и
подтверждения — применяйте его только внутри зашифрованной VPN или доверенной LAN, а в остальных
случаях используйте приватный HTTPS. Ставьте Chrome-расширения только в доверенный профиль браузера.
Подробнее: [deploy/DEPLOYMENT.md](./deploy/DEPLOYMENT.md) и
[apps/client/android/README.md](./apps/client/android/README.md).

## Архитектура репозитория

Репозиторий организован как npm workspace на Node.js 24 LTS:

- `apps/server` — API/WebSocket-сервер CodexNest, мост к Codex app-server и runtime аккаунтов.
- `apps/claude-server` — API/WebSocket-сервер ClaudeNest, per-session systemd-раннеры и аккаунты.
- `apps/gemini-server` — шлюз GeminiNest, демон Antigravity ACP v1, прокси-мост и аккаунты.
- `apps/open-server` — API-сервер OpenNest (основной Claude Code + OpenRouter; legacy OpenCode).
- `apps/client` — общий React/Vite web/PWA-интерфейс (отдельная сборка на приложение) и Android-проект Capacitor.
- `apps/extension` — расширение управления Chrome, упаковываемое отдельно для всех четырёх приложений.
- `packages/kanban` — [общие доски проектов, Работники, Архитектор, Процессы и память](./docs/kanban.md).
- `packages/protocol` — общий TypeScript-контракт DTO и событий между серверами и клиентами.
- `deploy` — установщики, systemd-юниты, конфиги прокси, локальный STT-сервер, восстановление обновлений и проверки.

## Разработка, CI и релизы

Требования: Node.js `24` LTS, npm `>=10`, `bubblewrap` и нативный CLI разрабатываемого бэкенда. Для
сборки Android также нужны JDK `21` и Android SDK.

```bash
npm install
npm run format:check && npm run lint && npm run typecheck && npm test && npm run build
npm run package:build -w @codexnest/extension   # dist/chrome, dist/claude, dist/gemini, dist/open + ZIP
```

Для локального запуска используйте `npm run dev` (CodexNest `:4310`/`:5173`), `npm run dev:claude`
(`:4311`/`:5174`), `npm run dev:gemini` (`:4312`/`:5175`) или `npm run dev:open` (`:4313`/`:5176` —
не занимайте порт уже установленного сервиса).

**Каналы релизов:**

- **`rolling-latest`** публикуется при push в `main` после прохождения `verify` и
  `native-account-network`. Включает `install.sh`, `install-claudenest.sh`, `install-gemininest.sh`,
  подписанные `CodexNest-latest.apk`, `ClaudeNest-latest.apk`, `GeminiNest-latest.apk`, расширения
  Chrome (`codexnest-browser-*`, `claudenest-browser-*`, `gemininest-browser-*`), `SHA256SUMS` и
  `NestApps-latest.json` (с зеркалом `CodexNest-latest.json`).
- **`opennest-rolling`** публикуется независимо на `main` после `verify` и
  `opennest-native-contract`: включает `install-opennest.sh`, подписанный `OpenNest-latest.apk`,
  `opennest-browser-latest.zip` и теги `opennest-v*`. Перед правками нативного runtime или
  обновления следуйте [docs/release-safety.md](./docs/release-safety.md).

## Документация и лицензия

- [10-минутный онбординг](./docs/getting-started.ru.md) · [Kanban-доски и Работники](./docs/kanban.md)
- [Развёртывание CodexNest](./deploy/DEPLOYMENT.md) · [Аккаунты Codex](./docs/codex-accounts.md)
- [ClaudeNest](./apps/claude-server/README.md) · [GeminiNest](./apps/gemini-server/README.md) · [OpenNest](./apps/open-server/README.md)
- [Сборка и подпись Android](./apps/client/android/README.md) · [Безопасность релизов](./docs/release-safety.md) · [Дизайн-кит](./docs/design-kit.md)
- [Участие в разработке](./CONTRIBUTING.md) · [Скриншоты и обложки](./docs/media/README.md)

Nest Apps распространяется по лицензии [Apache License 2.0](./LICENSE). Лицензии встроенных шрифтов
хранятся рядом с ресурсами в `apps/client/src/assets/fonts`.
