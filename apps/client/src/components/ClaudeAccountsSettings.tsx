import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import {
  type FormEvent,
  type MouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  parseClaudeProxyCandidates,
  type ClaudeAccount,
  type ClaudeAccountsStatus,
  type ClaudeLoginStatus,
  type CodexLoginStatus,
  type ClaudeProxyInput,
  type ClaudeProxyProtocol,
  type ClaudeProxyStatus,
  type CodexRateLimitWindow,
  type AppSnapshot,
  type GeminiAccountLoginStatus,
  type GeminiAccountsStatus,
} from "@codexnest/protocol";

import { ApiClientError, type ApiClient } from "../api";
import { copyText } from "../clipboard";
import { useConnection } from "../connection";
import { localizeKnownServerText, useI18n, type Translate } from "../i18n";
import { ActionLabel } from "./ActionLabel";
import { Dialog } from "./Dialog";
import {
  ArrowRightIcon,
  BrowserIcon,
  CheckIcon,
  CopyIcon,
  MoreIcon,
  PlusIcon,
  RefreshIcon,
  SlidersIcon,
  XIcon,
} from "./Icons";

type AccountsProvider = "Claude" | "Codex" | "Gemini";
type AccountDialog = { mode: "add" } | { mode: "proxy" | "login"; account: ClaudeAccount };
type AnyLoginStatus = ClaudeLoginStatus | CodexLoginStatus | GeminiAccountLoginStatus;
type AccountsStatus = ClaudeAccountsStatus & Pick<GeminiAccountsStatus, "version">;
type AccountStatusRequest = {
  isCurrent(): boolean;
  apply(status: AccountsStatus): void;
};

export function ClaudeAccountsSettings({ provider = "Claude" }: { provider?: AccountsProvider }) {
  const { api, dispatch, state } = useConnection();
  const { language, t } = useI18n();
  const geminiInstanceId = provider === "Gemini" ? state?.snapshot?.instanceId : undefined;
  const snapshotStatus: AccountsStatus | undefined =
    provider === "Gemini"
      ? state?.snapshot?.geminiAccounts
      : provider === "Codex"
        ? state?.snapshot?.codexAccounts
        : state?.snapshot?.claudeAccounts;
  const [localStatus, setLocalStatus] = useState<ClaudeAccountsStatus | null>(
    provider === "Gemini" ? null : (snapshotStatus ?? null),
  );
  const status = provider === "Gemini" ? snapshotStatus : localStatus;
  const [loading, setLoading] = useState(!snapshotStatus);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<AccountDialog | null>(null);
  const headingId = useId();
  const accountsRef = useRef<HTMLElement>(null);
  const addAccountRef = useRef<HTMLButtonElement>(null);
  const wizardReturnFocusRef = useRef<HTMLElement>(null);
  const restoreFirstAccountFocusRef = useRef(false);
  const emptyAddScrollRef = useRef<{ scroller: HTMLElement; top: number } | null>(null);
  const legacyRequestRevisionRef = useRef(0);
  const geminiBaseRef = useRef<Pick<AppSnapshot, "instanceId" | "geminiAccounts">>({});
  const localizationRef = useRef({ language, t });
  localizationRef.current = { language, t };

  useLayoutEffect(() => {
    if (dialog || !restoreFirstAccountFocusRef.current) return;
    restoreFirstAccountFocusRef.current = false;

    const addButton = addAccountRef.current;
    const menu = accountsRef.current?.querySelector<HTMLElement>(".claude-account-card summary");
    const scroll = emptyAddScrollRef.current;
    emptyAddScrollRef.current = null;
    if (!addButton || !menu) return;

    // Replacing the empty state can move Chromium's scroll anchor before focus is restored.
    if (scroll?.scroller.isConnected && scroll.scroller.scrollTop !== scroll.top) {
      scroll.scroller.scrollTop = scroll.top;
    }
    if (isFocusTargetVisible(addButton)) return;
    if (!isFocusTargetVisible(menu)) menu.scrollIntoView({ block: "center" });
    menu.focus({ preventScroll: true });
  }, [dialog]);

  const beginStatusRequest = useCallback((): AccountStatusRequest => {
    const revision = ++legacyRequestRevisionRef.current;
    const legacyBase = geminiBaseRef.current;
    const isCurrent = () => provider !== "Gemini" || revision === legacyRequestRevisionRef.current;
    return {
      isCurrent,
      apply(next) {
        if (provider !== "Gemini") {
          setLocalStatus(next);
        } else if (next.version || isCurrent()) {
          dispatch({ type: "geminiAccounts.http", status: next, legacyBase });
        }
      },
    };
  }, [dispatch, provider]);

  useLayoutEffect(() => {
    if (provider === "Gemini") {
      geminiBaseRef.current = { instanceId: geminiInstanceId, geminiAccounts: snapshotStatus };
      if (snapshotStatus) setLoading(false);
      return () => {
        legacyRequestRevisionRef.current += 1;
      };
    } else if (snapshotStatus) {
      setLocalStatus(snapshotStatus);
    }
  }, [geminiInstanceId, provider, snapshotStatus]);

  useEffect(() => {
    let cancelled = false;
    const request = beginStatusRequest();
    const read =
      provider === "Gemini"
        ? api.readGeminiAccounts()
        : provider === "Codex"
          ? api.readCodexAccounts()
          : api.readClaudeAccounts();
    void read.then(
      (next) => {
        if (!cancelled) {
          request.apply(next);
          setLoading(false);
        }
      },
      () => {
        if (!cancelled && request.isCurrent()) {
          setError(
            localizationRef.current.t(
              provider === "Gemini"
                ? "Не удалось загрузить аккаунты Gemini. Повторите обновление."
                : provider === "Codex"
                  ? "Не удалось загрузить аккаунты Codex. Повторите обновление."
                  : "Не удалось загрузить аккаунты Claude. Повторите обновление.",
            ),
          );
          setLoading(false);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, beginStatusRequest, provider]);

  useEffect(() => {
    const section = accountsRef.current;
    if (provider !== "Gemini" || !section) return;

    const openMenus = () =>
      section.querySelectorAll<HTMLDetailsElement>(".claude-account-menu[open]");
    const closeOutside = (event: PointerEvent) => {
      for (const menu of openMenus()) {
        if (!menu.contains(event.target as Node)) menu.open = false;
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      for (const menu of openMenus()) {
        if (menu.contains(document.activeElement)) {
          event.preventDefault();
          menu.querySelector("summary")?.focus();
        }
        menu.open = false;
      }
    };

    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [provider]);

  function openAdd(event: MouseEvent<HTMLButtonElement>) {
    const opener = event.currentTarget;
    const scroller =
      provider === "Gemini" && opener !== addAccountRef.current
        ? opener.closest<HTMLElement>(".settings-scroll")
        : null;
    emptyAddScrollRef.current = scroller ? { scroller, top: scroller.scrollTop } : null;
    wizardReturnFocusRef.current = opener;
    setDialog({ mode: "add" });
  }

  async function perform(task: () => Promise<AccountsStatus>, options?: { refreshing?: boolean }) {
    setBusy(true);
    if (options?.refreshing) setRefreshing(true);
    setError(null);
    const request = beginStatusRequest();
    try {
      const next = await task();
      request.apply(next);
    } catch (caught) {
      setError(
        knownError(
          caught,
          t(
            provider === "Gemini"
              ? "Не удалось изменить аккаунты Gemini. Повторите попытку."
              : provider === "Codex"
                ? "Не удалось изменить аккаунты Codex. Повторите попытку."
                : "Не удалось изменить настройки аккаунтов Claude.",
          ),
          language,
        ),
      );
    } finally {
      setBusy(false);
      if (options?.refreshing) setRefreshing(false);
    }
  }

  const accounts = status?.accounts ?? [];
  const limitsRefreshing = refreshing || accounts.some((account) => account.rateLimits.refreshing);

  function closeWizard(saved: boolean) {
    const opener = wizardReturnFocusRef.current;
    if (
      provider === "Gemini" &&
      dialog?.mode === "add" &&
      (saved || (opener?.isConnected === false && accounts.length > 0))
    ) {
      restoreFirstAccountFocusRef.current = opener !== addAccountRef.current;
      wizardReturnFocusRef.current = addAccountRef.current;
    }
    setDialog(null);
  }

  const updatedAt = accounts.reduce<number | null>((latest, account) => {
    const value = account.rateLimits.updatedAt;
    return value !== null && (latest === null || value > latest) ? value : latest;
  }, null);

  return (
    <section
      ref={accountsRef}
      className="claude-accounts"
      aria-labelledby={headingId}
      aria-busy={loading || busy}
    >
      <header className="claude-accounts-heading">
        <div>
          <h2 id={headingId}>
            {provider === "Gemini"
              ? "Antigravity CLI"
              : provider === "Codex"
                ? "Codex CLI"
                : "Claude Code CLI"}
          </h2>
          <p className="claude-account-meta">
            {status?.cliVersion ?? t("Версия CLI недоступна")}
            {status && (
              <>
                {" "}
                ·{" "}
                {t("Аккаунтов: {{count}}", {
                  count: accounts.length,
                })}
              </>
            )}
          </p>
        </div>
        <div className="claude-account-actions">
          <button
            type="button"
            className="icon-button"
            aria-label={t("Обновить лимиты аккаунтов")}
            aria-busy={limitsRefreshing}
            disabled={loading || busy || limitsRefreshing}
            onClick={() =>
              void perform(
                () =>
                  provider === "Gemini"
                    ? api.refreshGeminiAccounts()
                    : provider === "Codex"
                      ? api.refreshCodexAccounts()
                      : api.refreshClaudeAccounts(),
                { refreshing: true },
              )
            }
          >
            {limitsRefreshing ? <span className="spinner small" /> : <RefreshIcon />}
          </button>
          <button
            type="button"
            ref={addAccountRef}
            className="claude-account-primary claude-add-account"
            aria-label={t("Добавить аккаунт")}
            disabled={loading || busy}
            onClick={openAdd}
          >
            <PlusIcon />
            <span className="claude-add-account-label">{t("Добавить аккаунт")}</span>
          </button>
        </div>
      </header>

      {(provider === "Codex" || provider === "Gemini") && (
        <p className="claude-account-hint">
          {t(
            "Выбор аккаунта действует для новых сессий. Запущенные задачи сохраняют свой аккаунт и подключение.",
          )}
        </p>
      )}
      {error && (
        <p className="settings-notice danger" role="alert">
          {error}
        </p>
      )}
      {loading && (
        <p role="status" className="muted">
          <span className="working-text">{t("Загружаем аккаунты…")}</span>
        </p>
      )}
      {status && (
        <div className="claude-auto-switch claude-account-surface">
          <div>
            <label htmlFor={`${headingId}-auto`}>{t("Автопереключение")}</label>
            <p>
              {t(
                "Сначала тратится аккаунт, у которого 5-часовой лимит сбросится раньше; резервные используются в последнюю очередь; при лимите или потере авторизации — другой доступный.",
              )}
            </p>
          </div>
          <input
            id={`${headingId}-auto`}
            className="claude-account-switch"
            type="checkbox"
            role="switch"
            checked={status.autoSwitch}
            disabled={busy}
            onChange={(event) =>
              void perform(() =>
                provider === "Gemini"
                  ? api.updateGeminiAutoSwitch(event.target.checked)
                  : provider === "Codex"
                    ? api.updateCodexAutoSwitch(event.target.checked)
                    : api.updateClaudeAutoSwitch(event.target.checked),
              )
            }
          />
        </div>
      )}
      {status && (
        <div className="claude-auto-switch claude-account-surface">
          <div>
            <label htmlFor={`${headingId}-warm`}>{t("Прогрев лимитов")}</label>
            <p>
              {t("Равномерно распределять сбросы 5-часовых лимитов, прогревая свободные аккаунты.")}
            </p>
          </div>
          <input
            id={`${headingId}-warm`}
            className="claude-account-switch"
            type="checkbox"
            role="switch"
            checked={status.warmLimits}
            disabled={busy}
            onChange={(event) =>
              void perform(() =>
                provider === "Gemini"
                  ? api.updateGeminiWarmLimits(event.target.checked)
                  : provider === "Codex"
                    ? api.updateCodexWarmLimits(event.target.checked)
                    : api.updateClaudeWarmLimits(event.target.checked),
              )
            }
          />
        </div>
      )}
      {!loading && status && accounts.length === 0 && (
        <div className="claude-account-surface claude-account-empty">
          <h3>
            {t(
              provider === "Gemini"
                ? "Добавьте аккаунт Gemini"
                : provider === "Codex"
                  ? "Добавьте аккаунт Codex"
                  : "Добавьте аккаунт Claude",
            )}
          </h3>
          <p>{t("Войдите через приложение и настройте подключение для аккаунта.")}</p>
          <button
            type="button"
            className="claude-account-primary"
            disabled={busy}
            onClick={openAdd}
          >
            <PlusIcon />
            {t("Добавить аккаунт")}
          </button>
        </div>
      )}
      {accounts.map((account) => (
        <AccountCard
          key={account.id}
          account={account}
          provider={provider}
          current={account.id === status?.currentAccountId}
          autoSwitch={status?.autoSwitch ?? true}
          busy={busy}
          onConfigure={(event) => {
            wizardReturnFocusRef.current = event.currentTarget;
            setDialog({ mode: "proxy", account });
          }}
          onLogin={() => {
            wizardReturnFocusRef.current = null;
            setDialog({ mode: "login", account });
          }}
          onRefresh={() =>
            void perform(
              () =>
                provider === "Gemini"
                  ? api.refreshGeminiAccounts(account.id)
                  : provider === "Codex"
                    ? api.refreshCodexAccounts(account.id)
                    : api.refreshClaudeAccounts(account.id),
              { refreshing: true },
            )
          }
          onSelect={() =>
            void perform(() =>
              provider === "Gemini"
                ? api.selectGeminiAccount(account.id)
                : provider === "Codex"
                  ? api.selectCodexAccount(account.id)
                  : api.selectClaudeAccount(account.id),
            )
          }
          onToggleReserve={() =>
            void perform(() =>
              provider === "Gemini"
                ? api.updateGeminiAccountReserve(account.id, !account.reserve)
                : provider === "Codex"
                  ? api.updateCodexAccountReserve(account.id, !account.reserve)
                  : api.updateClaudeAccountReserve(account.id, !account.reserve),
            )
          }
          onRemove={() => {
            if (
              window.confirm(
                t("Удалить аккаунт {{email}}? История чатов сохранится.", {
                  email: account.email ?? t("Без авторизации"),
                }),
              )
            ) {
              void perform(() =>
                provider === "Gemini"
                  ? api.removeGeminiAccount(account.id)
                  : provider === "Codex"
                    ? api.removeCodexAccount(account.id)
                    : api.removeClaudeAccount(account.id),
              );
            }
          }}
        />
      ))}
      {updatedAt !== null && (
        <p className="claude-account-meta claude-account-updated">
          <RefreshIcon />
          {t("Лимиты обновлены в {{time}}", { time: formatTime(updatedAt, language) })}
        </p>
      )}
      {dialog && (
        <AccountWizard
          api={api}
          dialog={dialog}
          provider={provider}
          beginStatusRequest={beginStatusRequest}
          returnFocusRef={provider === "Gemini" ? wizardReturnFocusRef : undefined}
          onClose={() => closeWizard(false)}
          onSaved={(next, request) => {
            request.apply(next);
            closeWizard(true);
          }}
        />
      )}
    </section>
  );
}

function isFocusTargetVisible(target: HTMLElement): boolean {
  const { left, top, width, height } = target.getBoundingClientRect();
  return target.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

export function AccountCard({
  account,
  current,
  autoSwitch,
  busy,
  onConfigure,
  onLogin,
  onRefresh,
  onSelect,
  onToggleReserve,
  onRemove,
  provider = "Claude",
  selectionDisabled = false,
}: {
  account: Omit<ClaudeAccount, "proxy"> & { proxy?: ClaudeProxyStatus };
  current: boolean;
  autoSwitch: boolean;
  busy: boolean;
  onConfigure?(event: MouseEvent<HTMLButtonElement>): void;
  onLogin(): void;
  onRefresh(): void;
  onSelect(): void;
  onToggleReserve?(): void;
  onRemove(): void;
  provider?: AccountsProvider;
  selectionDisabled?: boolean;
}) {
  const { language, t } = useI18n();
  const weeklyExhausted = quotaExhausted(account.rateLimits.limits?.secondary);
  const fiveHourExhausted = quotaExhausted(account.rateLimits.limits?.primary);
  const blocked =
    !account.authenticated ||
    account.connectionError !== null ||
    weeklyExhausted ||
    fiveHourExhausted;
  const label = !account.authenticated
    ? account.email
      ? t("Нужен вход")
      : null
    : weeklyExhausted
      ? t("Недельный лимит")
      : fiveHourExhausted
        ? t("Лимит на 5 часов")
        : current
          ? t("Используется")
          : account.authenticated
            ? t("Авторизован")
            : null;
  const hasKnownLimits =
    remaining(account.rateLimits.limits?.primary) !== null ||
    remaining(account.rateLimits.limits?.secondary) !== null;
  const usageFailed =
    account.authenticated && Boolean(account.connectionError || account.rateLimits.refreshError);

  function closeMenuFromAction(event: MouseEvent<HTMLButtonElement>) {
    const menu = event.currentTarget.closest("details");
    if (!menu) return;
    menu.querySelector("summary")?.focus();
    menu.open = false;
  }

  return (
    <article
      className="claude-account-surface claude-account-card"
      aria-label={account.email ?? t("Аккаунт без авторизации")}
    >
      <header className="claude-account-card-heading">
        <span aria-hidden="true" className="claude-account-avatar">
          {(account.email?.[0] ?? (provider === "Gemini" ? "G" : "C")).toUpperCase()}
        </span>
        <div className="claude-account-identity">
          <h3>{account.email ?? t("Без авторизации")}</h3>
          <p className="claude-account-meta claude-account-identity-meta">
            <span
              className={`claude-account-dot${account.authenticated ? " authenticated" : ""}`}
            />
            {account.plan ? formatPlan(account.plan) : t("Тариф неизвестен")}
            {label && (
              <span
                className={`claude-account-state${!account.authenticated || weeklyExhausted || fiveHourExhausted ? " warning" : current ? " current" : " authenticated"}`}
              >
                {label}
              </span>
            )}
            {account.reserve && (
              <span className="claude-account-state reserve">{t("Резервный")}</span>
            )}
          </p>
        </div>
        <details className="claude-account-menu">
          <summary
            aria-label={t("Действия аккаунта {{email}}", {
              email: account.email ?? t("Без авторизации"),
            })}
          >
            <MoreIcon />
          </summary>
          <div>
            {!autoSwitch && !current && (
              <button
                type="button"
                disabled={busy || blocked || selectionDisabled}
                onClick={(event) => {
                  closeMenuFromAction(event);
                  onSelect();
                }}
              >
                {t("Использовать аккаунт")}
              </button>
            )}
            {onToggleReserve && (
              <button
                type="button"
                disabled={busy}
                onClick={(event) => {
                  closeMenuFromAction(event);
                  onToggleReserve();
                }}
              >
                {t(account.reserve ? "Убрать из резерва" : "Использовать в последнюю очередь")}
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={(event) => {
                closeMenuFromAction(event);
                onLogin();
              }}
            >
              {t(
                account.authenticated
                  ? "Войти заново"
                  : provider === "Gemini"
                    ? "Войти в Google"
                    : provider === "Codex"
                      ? "Войти в Codex"
                      : "Войти в Claude",
              )}
            </button>
            <button
              type="button"
              disabled={busy || !account.authenticated}
              onClick={(event) => {
                closeMenuFromAction(event);
                onRefresh();
              }}
            >
              {t("Обновить лимиты")}
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={(event) => {
                closeMenuFromAction(event);
                onRemove();
              }}
            >
              {t("Удалить аккаунт")}
            </button>
          </div>
        </details>
      </header>
      <div className="claude-account-quota-group" role="group" aria-label={t("Остаток лимитов")}>
        <p className="claude-account-meta claude-account-quota-header">
          <span>{t("Остаток лимитов")}</span>
          {hasKnownLimits && account.rateLimits.refreshing && (
            <span className="working-text" role="status">
              {t("Обновляем…")}
            </span>
          )}
        </p>
        <div className="claude-account-quotas">
          <Quota
            label={t("5 часов")}
            window={account.rateLimits.limits?.primary}
            language={language}
            t={t}
          />
          <Quota
            label={t("7 дней")}
            window={account.rateLimits.limits?.secondary}
            language={language}
            t={t}
          />
        </div>
      </div>
      {!account.authenticated ? (
        <p className="claude-account-hint" role="status">
          {t(
            account.email
              ? "Войдите заново, чтобы вернуть аккаунт в работу."
              : "Войдите в аккаунт, чтобы получить лимиты.",
          )}
        </p>
      ) : usageFailed ? (
        <div className="claude-account-feedback" role="status">
          <div>
            <p>{t("Не удалось получить лимиты")}</p>
            {hasKnownLimits && (
              <p className="claude-account-hint">{t("Показаны последние данные.")}</p>
            )}
          </div>
          <button
            type="button"
            disabled={busy || account.rateLimits.refreshing}
            onClick={onRefresh}
          >
            {t("Повторить")}
          </button>
        </div>
      ) : (
        !hasKnownLimits && (
          <p className="claude-account-hint" role="status">
            {account.rateLimits.refreshing ? (
              <span className="working-text">{t("Получаем лимиты…")}</span>
            ) : (
              t("Лимиты ещё не получены.")
            )}
          </p>
        )
      )}
      {(account.proxy || onConfigure || !account.authenticated || !current) && (
        <footer className="claude-account-footer">
          {account.proxy && (
            <p>
              <BrowserIcon />
              <span
                className={account.proxy.enabled ? "claude-account-connection-value" : undefined}
              >
                {proxyDescription(account.proxy, t)}
              </span>
            </p>
          )}
          {account.proxy?.enabled && account.proxy.url && (
            <ProxyCopyButton value={account.proxy.url} />
          )}
          {!account.authenticated && (
            <button
              type="button"
              disabled={busy}
              onClick={onLogin}
              aria-label={t(
                provider === "Gemini"
                  ? "Войти в Google"
                  : provider === "Codex"
                    ? "Войти в Codex"
                    : "Войти в Claude",
              )}
            >
              {t(account.email ? "Войти заново" : "Войти")}
            </button>
          )}
          {onConfigure && (
            <button
              type="button"
              className="claude-configure-account"
              disabled={busy}
              onClick={onConfigure}
              aria-label={t("Настроить")}
            >
              <SlidersIcon />
              <span>{t("Настроить")}</span>
            </button>
          )}
        </footer>
      )}
    </article>
  );
}

function ProxyCopyButton({ value, disabled = false }: { value: string; disabled?: boolean }) {
  const { t } = useI18n();
  const [feedback, setFeedback] = useState<{ value: string; state: "idle" | "copied" | "failed" }>({
    value,
    state: "idle",
  });
  const result = feedback.value === value ? feedback.state : "idle";
  const label = t(
    result === "copied"
      ? "Скопировано"
      : result === "failed"
        ? "Не удалось скопировать"
        : "Скопировать прокси",
  );
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={label}
      title={label}
      disabled={disabled || !value.trim()}
      onClick={() =>
        void copyText(value).then(
          () => setFeedback({ value, state: "copied" }),
          () => setFeedback({ value, state: "failed" }),
        )
      }
    >
      {result === "copied" ? <CheckIcon /> : <CopyIcon />}
    </button>
  );
}

function Quota({
  label,
  window,
  language,
  t,
}: {
  label: string;
  window?: CodexRateLimitWindow | null;
  language: string;
  t: Translate;
}) {
  const value = remaining(window);
  return (
    <div className={`claude-account-quota${value === 0 ? " exhausted" : ""}`}>
      <div className="claude-account-quota-label">
        <span>{label}</span>
        <strong
          aria-label={
            value === null
              ? t("Лимит недоступен")
              : t("Осталось {{percent}}%", {
                  percent: value > 0 && value < 1 ? "<1" : Math.round(value),
                })
          }
        >
          {value === null ? "—" : `${value > 0 && value < 1 ? "<1" : Math.round(value)}%`}
        </strong>
      </div>
      {value !== null && (
        <div
          className="claude-account-quota-track"
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={value}
        >
          <span style={{ width: `${value}%` }} />
        </div>
      )}
      {window?.resetsAt && (
        <p className="claude-account-meta">
          {t("Сброс: {{time}}", {
            time: new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-US", {
              weekday: "short",
              hour: "2-digit",
              minute: "2-digit",
            }).format(new Date(window.resetsAt)),
          })}
        </p>
      )}
    </div>
  );
}

function AccountWizard({
  provider,
  api,
  dialog,
  beginStatusRequest,
  returnFocusRef,
  onClose,
  onSaved,
}: {
  api: ApiClient;
  dialog: AccountDialog;
  provider: AccountsProvider;
  beginStatusRequest(): AccountStatusRequest;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose(): void;
  onSaved(status: AccountsStatus, request: AccountStatusRequest): void;
}) {
  const { language, t } = useI18n();
  const account = dialog.mode === "add" ? null : dialog.account;
  const [step, setStep] = useState<"connection" | "login">(
    dialog.mode === "login" ? "login" : "connection",
  );
  const [loginMethod, setLoginMethod] = useState<"google" | "token">("google");
  const [enabled, setEnabled] = useState(account?.proxy.enabled ?? true);
  const [protocol, setProtocol] = useState<ClaudeProxyProtocol>(account?.proxy.protocol ?? "http");
  const [rawProxy, setRawProxy] = useState(account?.proxy.url ?? "");
  const [choice, setChoice] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<{ ok: boolean; latencyMs: number | null } | null>(null);
  const [login, setLogin] = useState<AnyLoginStatus | null>(null);
  const [code, setCode] = useState("");
  const [refreshToken, setRefreshToken] = useState("");
  const [tokenDetails, setTokenDetails] = useState<{
    text: string;
    open: boolean;
    restoreSubmitFocus: boolean;
  } | null>(null);
  const [copied, setCopied] = useState(false);
  const headingId = useId();
  const detailsHeadingId = useId();
  const detailsButtonRef = useRef<HTMLButtonElement>(null);
  const detailsCloseRef = useRef<HTMLButtonElement>(null);
  const tokenSubmitRef = useRef<HTMLButtonElement>(null);
  const tokenErrorRef = useRef<HTMLDivElement>(null);
  const aliveRef = useRef(true);
  const generationRef = useRef(0);
  const loginRef = useRef<AnyLoginStatus | null>(null);
  const completionRef = useRef<string | null>(null);
  const startRef = useRef<() => Promise<void>>(async () => undefined);
  loginRef.current = login;
  const stepFocusRef = useRef<HTMLInputElement>(null);
  const previousStepRef = useRef(step);

  useLayoutEffect(() => {
    if (provider === "Gemini" && step !== previousStepRef.current) {
      stepFocusRef.current?.focus();
    }
    previousStepRef.current = step;
  }, [provider, step]);

  useLayoutEffect(() => {
    const notice = tokenErrorRef.current;
    if (!notice || busy) return;

    const ownerDocument = notice.ownerDocument;
    const submit = tokenSubmitRef.current;
    if (
      tokenDetails?.restoreSubmitFocus &&
      ownerDocument.activeElement === ownerDocument.body &&
      submit &&
      !submit.disabled
    ) {
      submit.focus({ preventScroll: true });
    }

    const scrollOptions: ScrollIntoViewOptions = {
      block: "nearest",
      inline: "nearest",
      behavior: "instant",
    };
    const dialog = notice.closest('[role="dialog"]');
    const focused = ownerDocument.activeElement;
    if (
      dialog &&
      focused &&
      focused !== dialog &&
      dialog.contains(focused) &&
      !focused.matches(":disabled")
    ) {
      const focusBounds = focused.getBoundingClientRect();
      const errorBounds = notice.getBoundingClientRect();
      const visibleTop = dialog.getBoundingClientRect().top + dialog.clientTop;
      const visibleBottom = visibleTop + dialog.clientHeight;
      const { outlineWidth, outlineOffset } = getComputedStyle(focused);
      const outline = Math.max(0, parseFloat(outlineWidth) + parseFloat(outlineOffset));
      const top = Math.min(focusBounds.top - outline, errorBounds.top);
      const bottom = Math.max(focusBounds.bottom + outline, errorBounds.bottom);

      // Reveal both as a group when possible. Otherwise preserve the focused control.
      if (bottom - top <= dialog.clientHeight) {
        if (top < visibleTop) dialog.scrollTop = Math.floor(dialog.scrollTop + top - visibleTop);
        else if (bottom > visibleBottom)
          dialog.scrollTop = Math.ceil(dialog.scrollTop + bottom - visibleBottom);
      } else if (focusBounds.top < visibleTop || focusBounds.bottom > visibleBottom) {
        focused.scrollIntoView?.(scrollOptions);
      }
      return;
    }

    notice.scrollIntoView?.(scrollOptions);
  }, [busy, tokenDetails?.text, tokenDetails?.restoreSubmitFocus]);

  const parsed = useMemo(() => {
    if (!enabled || !rawProxy.trim()) return { candidates: [], error: false };
    try {
      const candidates = parseClaudeProxyCandidates(rawProxy, protocol);
      return { candidates, error: candidates.length === 0 };
    } catch {
      return { candidates: [], error: true };
    }
  }, [enabled, protocol, rawProxy]);
  const selected =
    parsed.candidates.length === 1
      ? parsed.candidates[0]
      : parsed.candidates.find((candidate) => candidate.url === choice);
  const proxy: ClaudeProxyInput = {
    enabled,
    protocol: selected?.protocol ?? protocol,
    value: enabled ? (selected?.url ?? rawProxy.trim()) : "",
  };
  const canConnect = !enabled || Boolean(selected);

  const cancelActive = useCallback(() => {
    generationRef.current += 1;
    const active = loginRef.current;
    loginRef.current = null;
    if (active && !terminalLogin(active))
      void (
        provider === "Gemini"
          ? api.cancelGeminiAccountLogin(active.id)
          : provider === "Codex"
            ? api.cancelCodexLogin(active.id)
            : api.cancelClaudeLogin(active.id)
      ).catch(() => undefined);
  }, [api, provider]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      cancelActive();
    };
  }, [cancelActive]);

  async function startLogin() {
    const generation = ++generationRef.current;
    setBusy(true);
    setError(null);
    setLogin(null);
    setCode("");
    setCopied(false);
    try {
      const requestBody =
        account && !changed
          ? { accountId: account.id }
          : { proxy, ...(account ? { accountId: account.id } : {}) };
      const next = await (provider === "Gemini"
        ? api.startGeminiAccountLogin(requestBody)
        : provider === "Codex"
          ? api.startCodexLogin(requestBody)
          : api.startClaudeLogin(requestBody));
      if (!aliveRef.current || generation !== generationRef.current) {
        if (!terminalLogin(next))
          void (
            provider === "Gemini"
              ? api.cancelGeminiAccountLogin(next.id)
              : provider === "Codex"
                ? api.cancelCodexLogin(next.id)
                : api.cancelClaudeLogin(next.id)
          ).catch(() => undefined);
        return;
      }
      loginRef.current = next;
      setLogin(next);
      setStep("login");
    } catch (caught) {
      if (aliveRef.current && generation === generationRef.current) {
        setError(
          knownError(
            caught,
            t("Не удалось начать вход. Проверьте подключение и попробуйте снова."),
            language,
          ),
        );
      }
    } finally {
      if (aliveRef.current && generation === generationRef.current) setBusy(false);
    }
  }
  startRef.current = startLogin;

  useEffect(() => {
    if (dialog.mode === "login") void startRef.current();
  }, [dialog.mode]);

  useEffect(() => {
    if (!login || terminalLogin(login)) return;
    let cancelled = false;
    const generation = generationRef.current;
    const timer = window.setTimeout(() => {
      void (
        provider === "Gemini"
          ? api.readGeminiAccountLogin(login.id)
          : provider === "Codex"
            ? api.readCodexLogin(login.id)
            : api.readClaudeLogin(login.id)
      ).then(
        (next) => {
          if (!cancelled && aliveRef.current && generation === generationRef.current) {
            setError(null);
            setLogin(next);
          }
        },
        () => {
          if (!cancelled && aliveRef.current && generation === generationRef.current) {
            setError(t("Не удалось проверить вход. Повторяем проверку…"));
            setLogin({ ...login });
          }
        },
      );
    }, 1_000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [api, login, provider, t]);

  useEffect(() => {
    if (login?.state !== "completed" || completionRef.current === login.id) return;
    completionRef.current = login.id;
    const request = beginStatusRequest();
    void (
      provider === "Gemini"
        ? api.readGeminiAccounts()
        : provider === "Codex"
          ? api.readCodexAccounts()
          : api.readClaudeAccounts()
    ).then(
      (next) => {
        if (aliveRef.current) onSaved(next, request);
      },
      () => {
        if (aliveRef.current)
          setError(
            t(
              "Вход выполнен. Не удалось обновить список аккаунтов; закройте окно и нажмите обновление.",
            ),
          );
      },
    );
  }, [api, beginStatusRequest, login, onSaved, provider, t]);

  function close() {
    cancelActive();
    onClose();
  }

  function changeConnection() {
    setChanged(true);
    setTest(null);
    setError(null);
    setChoice(null);
  }

  async function checkProxy() {
    setBusy(true);
    setError(null);
    setTest(null);
    try {
      const result = await (provider === "Gemini"
        ? api.testGeminiAccountProxy(proxy)
        : provider === "Codex"
          ? api.testCodexProxy(proxy)
          : api.testClaudeProxy(proxy));
      if (aliveRef.current) {
        setTest(result);
        if (!result.ok)
          setError(t("Подключение недоступно. Проверьте адрес, порт, логин и пароль прокси."));
      }
    } catch (caught) {
      if (aliveRef.current)
        setError(knownError(caught, t("Не удалось проверить подключение через прокси."), language));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  }

  async function saveProxy(event: FormEvent) {
    event.preventDefault();
    if (!canConnect || !account) return;
    setBusy(true);
    setError(null);
    const request = beginStatusRequest();
    try {
      const next = await (provider === "Gemini"
        ? api.updateGeminiAccountProxy(account.id, proxy)
        : provider === "Codex"
          ? api.updateCodexAccountProxy(account.id, proxy)
          : api.updateClaudeAccountProxy(account.id, proxy));
      if (aliveRef.current) onSaved(next, request);
    } catch (caught) {
      if (aliveRef.current)
        setError(knownError(caught, t("Не удалось сохранить подключение аккаунта."), language));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  }

  async function submitCode(event: FormEvent) {
    event.preventDefault();
    if (!login || !code.trim()) return;
    const generation = generationRef.current;
    setBusy(true);
    setError(null);
    try {
      const next = await (provider === "Gemini"
        ? api.submitGeminiAccountLoginCode(login.id, code.trim())
        : api.submitClaudeLoginCode(login.id, code.trim()));
      if (aliveRef.current && generation === generationRef.current) {
        setLogin(next);
        setCode("");
      }
    } catch (caught) {
      if (aliveRef.current && generation === generationRef.current)
        setError(
          knownError(
            caught,
            t("Не удалось подтвердить код. Вставьте его целиком или начните вход заново."),
            language,
          ),
        );
    } finally {
      if (aliveRef.current && generation === generationRef.current) setBusy(false);
    }
  }

  async function submitRefreshToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (provider !== "Gemini" || !refreshToken.trim() || busy) return;
    const form = event.currentTarget;
    const restoreSubmitFocus = form.contains(form.ownerDocument.activeElement);
    setBusy(true);
    setError(null);
    setTokenDetails(null);
    const generation = generationRef.current;
    const tokenValue = refreshToken.trim();
    const request = beginStatusRequest();
    try {
      const body =
        account && !changed
          ? { refreshToken: tokenValue, accountId: account.id }
          : { refreshToken: tokenValue, proxy, ...(account ? { accountId: account.id } : {}) };
      const next = await api.importGeminiAccountRefreshToken(body);
      if (aliveRef.current && generation === generationRef.current) {
        setRefreshToken("");
        onSaved(next, request);
      }
    } catch (caught) {
      if (aliveRef.current && generation === generationRef.current) {
        if (caught instanceof ApiClientError && caught.details) {
          setTokenDetails({ text: caught.details, open: false, restoreSubmitFocus });
        }
        setError(
          knownError(
            caught,
            t("Не удалось войти через выбранное подключение. Проверьте токен и прокси."),
            language,
          ),
        );
      }
    } finally {
      if (aliveRef.current && generation === generationRef.current) setBusy(false);
    }
  }

  const connection =
    account && !changed
      ? proxyDescription(account.proxy, t)
      : selected
        ? `${selected.protocol.toUpperCase()} · ${endpoint(selected.host, selected.port)}`
        : t("Без прокси");
  const title =
    step === "login"
      ? t(
          provider === "Gemini"
            ? "Войти в Google"
            : provider === "Codex"
              ? "Войти в Codex"
              : "Войти в Claude",
        )
      : dialog.mode === "proxy"
        ? t("Подключение аккаунта")
        : t("Добавить аккаунт");

  return (
    <Dialog
      titleId={headingId}
      className="claude-account-dialog"
      closeOnBackdrop
      closeOnEscape
      returnFocusRef={returnFocusRef}
      onClose={close}
    >
      <div className="dialog-header">
        <div className="dialog-heading">
          <h2 id={headingId}>{title}</h2>
          <p>
            {step === "login"
              ? t(
                  provider === "Gemini"
                    ? loginMethod === "token"
                      ? "Вставьте refresh-токен Google. Вход и обновление сессии пройдут через выбранное подключение."
                      : "Откройте страницу Google и войдите в аккаунт с подпиской Google AI Ultra. Вставьте код или URL перенаправления ниже."
                    : provider === "Codex"
                      ? "Откройте страницу ChatGPT и введите код ниже. Завершите вход в нужный аккаунт."
                      : "Откройте страницу Claude и войдите в нужный аккаунт. Вернитесь сюда, чтобы завершить подключение.",
                )
              : (account?.email ??
                t(
                  provider === "Gemini"
                    ? "Сначала настройте подключение. Почта аккаунта появится после входа в Google."
                    : provider === "Codex"
                      ? "Сначала настройте подключение. Почта аккаунта появится после входа в ChatGPT."
                      : "Сначала настройте подключение. Почта аккаунта появится после входа в Claude.",
                ))}
          </p>
        </div>
        <button type="button" className="icon-button" aria-label={t("Закрыть")} onClick={close}>
          <XIcon />
        </button>
      </div>
      {step === "connection" ? (
        <form
          className="claude-account-form"
          onSubmit={
            dialog.mode === "proxy"
              ? saveProxy
              : (event) => {
                  event.preventDefault();
                  if (canConnect) void startLogin();
                }
          }
        >
          <fieldset className="claude-connection-options" disabled={busy}>
            <legend>{t("Подключение")}</legend>
            <div>
              <label className={enabled ? "selected" : ""}>
                <input
                  type="radio"
                  name={`${headingId}-connection`}
                  ref={enabled ? stepFocusRef : undefined}
                  checked={enabled}
                  onChange={() => {
                    setEnabled(true);
                    changeConnection();
                  }}
                />
                {t("Через прокси")}
              </label>
              <label className={!enabled ? "selected" : ""}>
                <input
                  type="radio"
                  name={`${headingId}-connection`}
                  ref={!enabled ? stepFocusRef : undefined}
                  checked={!enabled}
                  onChange={() => {
                    setEnabled(false);
                    changeConnection();
                  }}
                />
                {t("Без прокси")}
              </label>
            </div>
          </fieldset>
          {account && !changed && (
            <p className="claude-account-hint">
              {t("Текущее подключение: {{connection}}", { connection })}
            </p>
          )}
          {enabled && (
            <>
              <label htmlFor={`${headingId}-proxy`}>{t("Прокси")}</label>
              <div className="claude-proxy-input">
                <input
                  id={`${headingId}-proxy`}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={rawProxy}
                  disabled={busy}
                  placeholder={
                    account
                      ? t("Вставьте новый прокси, чтобы изменить подключение")
                      : t("Вставьте прокси в любом формате")
                  }
                  onChange={(event) => {
                    const value = event.target.value;
                    setRawProxy(value);
                    const scheme = value
                      .trim()
                      .match(/^(https?|socks5h?|socks):\/\//i)?.[1]
                      ?.toLowerCase();
                    if (scheme)
                      setProtocol(
                        scheme.startsWith("socks") ? "socks5" : (scheme as ClaudeProxyProtocol),
                      );
                    changeConnection();
                  }}
                />
                <ProxyCopyButton value={selected?.url ?? rawProxy.trim()} disabled={busy} />
              </div>
              <p className="claude-account-hint">
                {t("Вставьте строку как получили от провайдера — разберём автоматически.")}
              </p>
              <label htmlFor={`${headingId}-protocol`}>{t("Тип прокси")}</label>
              <select
                id={`${headingId}-protocol`}
                disabled={busy}
                value={selected?.protocol ?? protocol}
                onChange={(event) => {
                  const next = event.target.value as ClaudeProxyProtocol;
                  setProtocol(next);
                  setRawProxy((value) =>
                    value.replace(/^(https?|socks5h?|socks):\/\//i, `${next}://`),
                  );
                  changeConnection();
                }}
              >
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
                <option value="socks5">SOCKS5</option>
              </select>
              {parsed.error && (
                <p className="claude-account-hint danger" role="status">
                  {t("Не удалось распознать прокси. Проверьте адрес и порт в строке.")}
                </p>
              )}
              {parsed.candidates.length > 1 && (
                <fieldset className="claude-proxy-candidates">
                  <legend>{t("Выберите правильный разбор прокси")}</legend>
                  {parsed.candidates.map((candidate) => (
                    <label key={candidate.url}>
                      <input
                        type="radio"
                        name={`${headingId}-candidate`}
                        checked={choice === candidate.url}
                        onChange={() => {
                          setChoice(candidate.url);
                          setTest(null);
                        }}
                      />
                      <span className="claude-account-connection-value">
                        {candidate.protocol.toUpperCase()} ·{" "}
                        {endpoint(candidate.host, candidate.port)}
                        {candidate.username && (
                          <small>
                            {t("Логин: {{username}}", { username: candidate.username })}
                          </small>
                        )}
                      </span>
                    </label>
                  ))}
                </fieldset>
              )}
              {selected && (
                <div className="claude-proxy-preview">
                  <p>
                    <CheckIcon />
                    {t("Прокси распознан")}
                  </p>
                  <dl>
                    <dt>{t("Адрес")}</dt>
                    <dd>{endpoint(selected.host, selected.port)}</dd>
                    <dt>{t("Логин")}</dt>
                    <dd>{selected.username ?? "—"}</dd>
                    <dt>{t("Пароль")}</dt>
                    <dd>{selected.password || "—"}</dd>
                  </dl>
                </div>
              )}
            </>
          )}
          <div className="claude-proxy-test">
            <button type="button" disabled={busy || !canConnect} onClick={() => void checkProxy()}>
              <BrowserIcon />
              <ActionLabel
                idle={t(enabled ? "Проверить прокси" : "Проверить подключение")}
                busy={t("Проверяем…")}
                pending={busy}
              />
            </button>
            <div className="claude-proxy-feedback">
              <p
                className="settings-notice danger claude-proxy-feedback-reserve"
                aria-hidden="true"
              >
                {t("Подключение недоступно. Проверьте адрес, порт, логин и пароль прокси.")}
              </p>
              <div className="claude-proxy-feedback-content">
                {error ? (
                  <p className="settings-notice danger" role="alert">
                    {error}
                  </p>
                ) : test?.ok ? (
                  <p className="claude-account-success" role="status">
                    <CheckIcon />
                    {test.latencyMs === null
                      ? t("Подключение доступно")
                      : t("Подключение доступно · {{latency}} мс", { latency: test.latencyMs })}
                  </p>
                ) : null}
              </div>
            </div>
          </div>
          <p className="claude-account-hint">
            {t(
              enabled
                ? provider === "Gemini"
                  ? "Запросы Gemini для этого аккаунта будут идти через выбранный прокси. При ошибке прокси прямого подключения не будет."
                  : provider === "Codex"
                    ? "Запросы Codex для этого аккаунта будут идти через выбранный прокси. При ошибке прокси прямого подключения не будет."
                    : "Запросы Claude Code для этого аккаунта будут идти через выбранный прокси."
                : provider === "Gemini"
                  ? "Запросы Gemini для этого аккаунта будут идти без прокси."
                  : provider === "Codex"
                    ? "Запросы Codex для этого аккаунта будут идти без прокси."
                    : "Запросы Claude Code для этого аккаунта будут идти без прокси.",
            )}
          </p>
          <div className="claude-dialog-actions">
            <button type="button" onClick={close}>
              {t("Отмена")}
            </button>
            <button
              type="submit"
              className="claude-account-primary"
              disabled={busy || !canConnect || (dialog.mode === "proxy" && !changed)}
            >
              <ArrowRightIcon />
              <ActionLabel
                idle={t(dialog.mode === "proxy" ? "Сохранить подключение" : "Перейти к входу")}
                busy={t("Подключаем…")}
                pending={busy}
              />
            </button>
          </div>
        </form>
      ) : (
        <div className="claude-account-form">
          <div className="claude-login-connection">
            <span className="claude-account-hint">{t("Подключение")}</span>
            <p>
              <BrowserIcon />
              <span className={enabled ? "claude-account-connection-value" : undefined}>
                {connection}
              </span>
            </p>
          </div>
          {provider === "Gemini" && (
            <fieldset className="claude-connection-options" disabled={busy}>
              <legend>{t("Способ входа")}</legend>
              <div>
                <label className={loginMethod === "google" ? "selected" : ""}>
                  <input
                    type="radio"
                    name={`${headingId}-login-method`}
                    ref={stepFocusRef}
                    checked={loginMethod === "google"}
                    onChange={() => {
                      if (loginMethod === "google") return;
                      setLoginMethod("google");
                      setRefreshToken("");
                      setTokenDetails(null);
                      setError(null);
                      void startLogin();
                    }}
                  />
                  {t("Через Google")}
                </label>
                <label className={loginMethod === "token" ? "selected" : ""}>
                  <input
                    type="radio"
                    name={`${headingId}-login-method`}
                    checked={loginMethod === "token"}
                    onChange={() => {
                      if (loginMethod === "token") return;
                      cancelActive();
                      setLogin(null);
                      setCode("");
                      setBusy(false);
                      setError(null);
                      setLoginMethod("token");
                    }}
                  />
                  {t("По токену")}
                </label>
              </div>
            </fieldset>
          )}
          {provider === "Gemini" && loginMethod === "token" ? (
            <form className="claude-login-code" onSubmit={submitRefreshToken}>
              <p className="claude-account-hint">
                {t(
                  "Antigravity CLI обменяет токен и проверит доступ к моделям через выбранное подключение.",
                )}
              </p>
              <label htmlFor={`${headingId}-refresh-token`}>{t("Refresh-токен Google")}</label>
              <input
                id={`${headingId}-refresh-token`}
                type="password"
                autoComplete="off"
                spellCheck={false}
                maxLength={4096}
                placeholder="1//0g..."
                disabled={busy}
                value={refreshToken}
                onChange={(event) => setRefreshToken(event.target.value)}
              />
              <button
                ref={tokenSubmitRef}
                type="submit"
                className="claude-account-primary"
                disabled={busy || !refreshToken.trim()}
              >
                <CheckIcon />
                <ActionLabel
                  idle={t("Подключить аккаунт")}
                  busy={t("Проверяем вход…")}
                  pending={busy}
                />
              </button>
            </form>
          ) : (
            <>
              {login?.url && (
                <>
                  <a
                    className="settings-action-link claude-login-open claude-account-primary"
                    href={login.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(event) => {
                      if (!Capacitor.isNativePlatform()) return;
                      event.preventDefault();
                      void Browser.open({ url: login.url! }).catch(() =>
                        setError(
                          t(
                            "Не удалось открыть страницу входа. Скопируйте ссылку и откройте её в браузере.",
                          ),
                        ),
                      );
                    }}
                  >
                    <BrowserIcon />
                    {t("Открыть страницу входа")}
                  </a>
                  <button
                    type="button"
                    onClick={() => {
                      void copyText(login.url!).then(
                        () => setCopied(true),
                        () => setError(t("Не удалось скопировать ссылку.")),
                      );
                    }}
                  >
                    <CopyIcon />
                    {t(copied ? "Ссылка скопирована" : "Скопировать ссылку")}
                  </button>
                </>
              )}
              <p className="claude-login-status claude-account-meta" role="status">
                <span
                  className={
                    login?.state === "checking" ||
                    !["waitingCode", "waiting", "completed", "failed", "cancelled"].includes(
                      login?.state ?? "",
                    )
                      ? "working-text"
                      : undefined
                  }
                >
                  {t(
                    login?.state === "waiting"
                      ? "Ожидаем вход в ChatGPT…"
                      : login?.state === "waitingCode"
                        ? "Ожидаем код авторизации…"
                        : login?.state === "checking"
                          ? "Проверяем авторизацию…"
                          : login?.state === "completed"
                            ? "Вход выполнен"
                            : login?.state === "failed"
                              ? "Вход не завершён. Начните заново."
                              : login?.state === "cancelled"
                                ? "Вход отменён"
                                : "Готовим страницу входа…",
                  )}
                </span>
              </p>
              {login && "userCode" in login && login.userCode && (
                <div className="claude-login-code">
                  <label htmlFor={`${headingId}-device-code`}>{t("Код для входа в ChatGPT")}</label>
                  <input
                    id={`${headingId}-device-code`}
                    value={login.userCode}
                    readOnly
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(login.userCode!).then(
                        () => setCopied(true),
                        () => setError(t("Не удалось скопировать код.")),
                      )
                    }
                  >
                    <CopyIcon />
                    {t("Скопировать код")}
                  </button>
                </div>
              )}
              {provider === "Codex" && login?.state === "failed" && (
                <p className="settings-notice danger" role="alert">
                  {knownError(
                    new Error(login.error ?? ""),
                    t(
                      "Вход Codex не завершён. Проверьте прокси и разрешите вход по коду устройства в настройках безопасности ChatGPT.",
                    ),
                    language,
                  )}
                </p>
              )}
              {provider === "Gemini" && login?.state === "failed" && login.error && (
                <p className="settings-notice danger" role="alert">
                  {knownError(
                    new Error(login.error),
                    t(
                      "Вход не завершён. Проверьте прокси и повторите вход с новой ссылкой Google.",
                    ),
                    language,
                  )}
                </p>
              )}
              {login?.state === "waitingCode" && (
                <form className="claude-login-code" onSubmit={submitCode}>
                  <p className="claude-account-hint">
                    {t(
                      provider === "Gemini"
                        ? "Страница Google использует сеть вашего браузера. После входа скопируйте код или полный URL страницы и вставьте сюда."
                        : "Скопируйте выданный Claude код целиком и вставьте сюда.",
                    )}
                  </p>
                  <label htmlFor={`${headingId}-code`}>
                    {t(provider === "Gemini" ? "Код или URL после входа" : "Код авторизации")}
                  </label>
                  <input
                    id={`${headingId}-code`}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t(
                      provider === "Gemini"
                        ? "Вставьте код или URL из браузера"
                        : "Вставьте код из браузера",
                    )}
                    disabled={busy}
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                  />
                  <button type="submit" disabled={busy || !code.trim()}>
                    <CheckIcon />
                    <ActionLabel
                      idle={t("Подтвердить код")}
                      busy={t("Проверяем…")}
                      pending={busy}
                    />
                  </button>
                </form>
              )}
              {(login?.state === "failed" || login?.state === "cancelled" || (!login && !busy)) && (
                <button
                  type="button"
                  className="claude-account-primary"
                  disabled={busy}
                  onClick={() => void startLogin()}
                >
                  {t("Начать вход заново")}
                </button>
              )}
            </>
          )}
          {error &&
            (tokenDetails ? (
              <div className="settings-notice danger gemini-token-error" ref={tokenErrorRef}>
                <p role="alert">{error}</p>
                <button
                  ref={detailsButtonRef}
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => setTokenDetails({ ...tokenDetails, open: true })}
                >
                  {t("Подробности")}
                </button>
              </div>
            ) : (
              <p className="settings-notice danger" role="alert">
                {error}
              </p>
            ))}
          {tokenDetails?.open && (
            <Dialog
              className="gemini-token-details"
              titleId={detailsHeadingId}
              closeOnBackdrop
              closeOnEscape
              initialFocusRef={detailsCloseRef}
              returnFocusRef={detailsButtonRef}
              onClose={() => setTokenDetails({ ...tokenDetails, open: false })}
            >
              <div className="dialog-header">
                <div className="dialog-heading">
                  <h2 id={detailsHeadingId}>{t("Подробности ошибки")}</h2>
                </div>
              </div>
              <pre role="region" aria-labelledby={detailsHeadingId} tabIndex={0}>
                {tokenDetails.text}
              </pre>
              <div className="dialog-actions">
                <button
                  ref={detailsCloseRef}
                  type="button"
                  onClick={() => setTokenDetails({ ...tokenDetails, open: false })}
                >
                  {t("Закрыть")}
                </button>
              </div>
            </Dialog>
          )}
          <p className="claude-account-hint claude-login-note">
            <CheckIcon />
            {t("После входа покажем почту и лимиты аккаунта.")}
          </p>
          <div className="claude-dialog-actions">
            {dialog.mode === "add" && (
              <button
                type="button"
                onClick={() => {
                  cancelActive();
                  setLogin(null);
                  setLoginMethod("google");
                  setRefreshToken("");
                  setTokenDetails(null);
                  setBusy(false);
                  setError(null);
                  setStep("connection");
                }}
              >
                {t("Назад")}
              </button>
            )}
            <button type="button" onClick={close}>
              {t("Отмена")}
            </button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function remaining(window?: CodexRateLimitWindow | null): number | null {
  return window && Number.isFinite(window.usedPercent)
    ? Math.max(0, Math.min(100, 100 - window.usedPercent))
    : null;
}

function formatPlan(plan: string): string {
  return (
    (
      {
        free: "Free",
        plus: "Plus",
        pro: "Pro",
        max: "Max",
        team: "Team",
        business: "Business",
        enterprise: "Enterprise",
      } as Record<string, string>
    )[plan.toLowerCase()] ?? plan
  );
}

function quotaExhausted(window?: CodexRateLimitWindow | null): boolean {
  return Boolean(window && Number.isFinite(window.usedPercent) && window.usedPercent >= 100);
}

function endpoint(host: string, port: number): string {
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

function proxyDescription(proxy: ClaudeProxyStatus, t: Translate): string {
  return proxy.enabled
    ? (proxy.url ??
        `${proxy.protocol.toUpperCase()} · ${proxy.host && proxy.port ? endpoint(proxy.host, proxy.port) : t("Адрес недоступен")}`)
    : t("Без прокси");
}

function terminalLogin(login: AnyLoginStatus): boolean {
  return login.state === "completed" || login.state === "failed" || login.state === "cancelled";
}

function formatTime(value: number, language: string): string {
  return new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-US", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function knownError(caught: unknown, fallback: string, language: "ru" | "en"): string {
  // Unknown backend output can contain native CLI arguments or provider credentials.
  if (!(caught instanceof Error)) return fallback;
  const translated = localizeKnownServerText("en", caught.message);
  if (
    !translated ||
    (translated === caught.message &&
      localizeKnownServerText("ru", caught.message) === caught.message)
  )
    return fallback;
  return localizeKnownServerText(language, caught.message) ?? fallback;
}
