import { useId, useLayoutEffect, useRef, useState } from "react";
import type { AttentionResponse, ElicitationSchema } from "@codexnest/protocol";

import { useI18n } from "../i18n";
import { ActionLabel } from "./ActionLabel";

type Choice = { const: string; title: string };

type GeminiQuestion = {
  key: string;
  title: string;
  mode: "single" | "multiple" | "text";
  options: Choice[];
  otherKey?: string;
};

type GeminiQuestions = { steps: GeminiQuestion[]; required: ReadonlySet<string> };

function readChoices(value: unknown): Choice[] | null {
  if (!Array.isArray(value) || !value.length) return null;
  const choices: Choice[] = [];
  const values = new Set<string>();
  for (const option of value) {
    if (
      !option ||
      typeof option !== "object" ||
      typeof option.const !== "string" ||
      typeof option.title !== "string" ||
      !option.title.trim() ||
      values.has(option.const)
    ) {
      return null;
    }
    values.add(option.const);
    choices.push({ const: option.const, title: option.title });
  }
  return choices;
}

/** Antigravity's question fields share the elicitation channel with ordinary MCP forms. */
export function parseGeminiQuestions(schema: ElicitationSchema | null): GeminiQuestions | null {
  if (!schema) return null;
  const steps: GeminiQuestion[] = [];
  const otherFields = new Map<string, string>();
  const required = new Set(schema.required ?? []);
  for (const [key, field] of Object.entries(schema.properties)) {
    const match = /^(q[0-9]+)(_other)?$/u.exec(key);
    if (!match || !field) return null;
    if (field.type === "string") {
      if (
        field.enum !== undefined ||
        field.format !== undefined ||
        field.default !== undefined ||
        field.minLength !== undefined ||
        field.maxLength !== undefined
      ) {
        return null;
      }
      if (match[2]) {
        if ("oneOf" in field) return null;
        otherFields.set(match[1]!, key);
      } else {
        if (typeof field.title !== "string" || !field.title.trim()) return null;
        const options = "oneOf" in field ? readChoices(field.oneOf) : [];
        if (!options) return null;
        steps.push({ key, title: field.title, mode: options.length ? "single" : "text", options });
      }
    } else if (
      !match[2] &&
      field.type === "array" &&
      typeof field.title === "string" &&
      field.title.trim() &&
      field.items &&
      field.items.enum === undefined &&
      field.minItems === undefined &&
      field.maxItems === undefined &&
      "anyOf" in field.items
    ) {
      const options = readChoices(field.items.anyOf);
      if (!options) return null;
      steps.push({ key, title: field.title, mode: "multiple", options });
    } else {
      return null;
    }
  }
  if (!steps.length) return null;
  for (const step of steps) {
    if (!otherFields.has(step.key)) continue;
    const otherKey = otherFields.get(step.key)!;
    step.otherKey = otherKey;
    otherFields.delete(step.key);
  }
  if (otherFields.size || [...required].some((key) => !Object.hasOwn(schema.properties, key))) {
    return null;
  }
  return { steps, required };
}

type Answer = { selected: string[]; other: boolean; text: string; otherText: string };

const emptyAnswer: Answer = { selected: [], other: false, text: "", otherText: "" };

export function GeminiElicitationForm({
  questions,
  respond,
}: {
  questions: GeminiQuestions;
  respond(response: Extract<AttentionResponse, { kind: "elicitation" }>): Promise<void>;
}) {
  const { t } = useI18n();
  const [step, setIndex] = useState(0);
  const { steps, required } = questions;
  const index = Math.min(step, steps.length - 1);
  const [error, setError] = useState(false);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [invalid, setInvalid] = useState(false);
  const [pending, setPending] = useState<"accept" | "decline" | null>(null);
  const inFlight = useRef(false);
  const busy = pending !== null;
  const formRef = useRef<HTMLFormElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const lastRadioRef = useRef<HTMLInputElement>(null);
  const legendRef = useRef<HTMLLegendElement>(null);
  const scrollIntent = useRef<"question" | "actions" | "clear-selection" | null>(null);
  const question = steps[index]!;
  const answer = answers[question.key] ?? emptyAnswer;
  const multiple = question.mode === "multiple";
  const { options } = question;
  const freeText = question.mode === "text";
  const last = index === steps.length - 1;
  const fieldId = useId();

  useLayoutEffect(() => {
    const intent = scrollIntent.current;
    scrollIntent.current = null;
    if (intent === "actions") {
      revealActions();
    } else if (intent === "clear-selection") {
      lastRadioRef.current?.focus({ preventScroll: true });
      lastRadioRef.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
    } else if (intent === "question") {
      const form = formRef.current;
      const scroller = form?.closest(".conversation-scroll");
      if (form && scroller) {
        const { scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(scroller);
        const availableHeight =
          scroller.clientHeight - parseFloat(scrollPaddingTop) - parseFloat(scrollPaddingBottom);
        form.scrollIntoView({
          block: form.offsetHeight > availableHeight ? "start" : "nearest",
          inline: "nearest",
          behavior: "instant",
        });
      }
      // Focus after scrolling so the chat can recognize that the reader has left the tail.
      legendRef.current?.focus({ preventScroll: true });
    }
  }, [index, answers]);

  useLayoutEffect(() => {
    if (error && actionsRef.current?.contains(document.activeElement)) revealActions();
  }, [error]);

  async function send(response: Extract<AttentionResponse, { kind: "elicitation" }>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setError(false);
    setPending(response.action === "decline" ? "decline" : "accept");
    try {
      await respond(response);
    } catch {
      inFlight.current = false;
      setPending(null);
      setError(true);
    }
  }

  function revealActions() {
    actionsRef.current?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      behavior: "instant",
    });
  }

  function stepContent(at: number) {
    const candidate = steps[at]!;
    const draft = answers[candidate.key] ?? emptyAnswer;
    const content: Record<string, string | string[]> = {};
    if (candidate.mode === "text" && draft.text.trim()) content[candidate.key] = draft.text;
    if (draft.selected.length) {
      content[candidate.key] = candidate.mode === "multiple" ? draft.selected : draft.selected[0]!;
    }
    if (candidate.otherKey && draft.other && draft.otherText.trim()) {
      content[candidate.otherKey] = draft.otherText;
    }
    return content;
  }

  function missingRequired(at: number) {
    const candidate = steps[at]!;
    const content = stepContent(at);
    if (required.has(candidate.key) && !Object.hasOwn(content, candidate.key)) return candidate.key;
    if (
      candidate.otherKey &&
      required.has(candidate.otherKey) &&
      !Object.hasOwn(content, candidate.otherKey)
    ) {
      return candidate.otherKey;
    }
    return undefined;
  }

  function navigate(to: number) {
    if (to !== index) {
      scrollIntent.current = "question";
      setIndex(to);
    }
    setInvalid(false);
  }

  function updateAnswer(patch: Partial<Answer>, keepActionsVisible = patch.selected === undefined) {
    if (keepActionsVisible) scrollIntent.current = "actions";
    setAnswers((previous) => ({
      ...previous,
      [question.key]: { ...answer, ...patch },
    }));
    setInvalid(false);
  }

  function keepActionsVisibleAfterChoosing(input: HTMLInputElement) {
    // The clear-selection button adds a row after the first radio choice.
    // Preserve an already visible footer when that choice was made by pointer.
    if (multiple || answer.selected.length || input.matches(":focus-visible")) return false;
    const actions = actionsRef.current;
    const composer = actions?.closest(".thread-workspace")?.querySelector(".composer");
    return Boolean(
      actions &&
      composer &&
      actions.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top,
    );
  }

  function advance() {
    if (inFlight.current) return;
    if (!last) {
      if (missingRequired(index)) setInvalid(true);
      else navigate(index + 1);
      return;
    }
    const firstMissing = steps.findIndex((_candidate, at) => missingRequired(at));
    if (firstMissing !== -1) {
      navigate(firstMissing);
      setInvalid(true);
      return;
    }

    const content = Object.fromEntries(
      steps.flatMap((_candidate, at) => Object.entries(stepContent(at))),
    );
    void send({ kind: "elicitation", action: "accept", content });
  }

  const missing = invalid ? missingRequired(index) : undefined;

  return (
    <form
      ref={formRef}
      style={{ minInlineSize: 0, overflowWrap: "anywhere" }}
      onSubmit={(event) => event.preventDefault()}
    >
      <div className="user-input-overview">
        <div className="user-input-progress">
          {t("Вопрос {{current}} из {{total}}", {
            current: index + 1,
            total: steps.length,
          })}
        </div>
        <nav className="user-input-steps" aria-label={t("Навигация по вопросам")}>
          {steps.map((candidate, step) => {
            const answered = Object.keys(stepContent(step)).length > 0;
            return (
              <button
                type="button"
                key={candidate.key}
                disabled={busy}
                aria-current={step === index ? "step" : undefined}
                aria-label={t("Вопрос {{current}} из {{total}}: {{header}}{{answered}}", {
                  current: step + 1,
                  total: steps.length,
                  header: candidate.title,
                  answered: answered ? t(", есть ответ") : t(", без ответа"),
                })}
                className={`${step === index ? "current" : ""}${answered ? " answered" : ""}`}
                onClick={() => navigate(step)}
              >
                {step + 1}
              </button>
            );
          })}
        </nav>
      </div>
      <fieldset
        key={question.key}
        disabled={busy}
        aria-describedby={invalid ? `${fieldId}-error` : undefined}
      >
        <legend ref={legendRef} tabIndex={-1} style={{ maxInlineSize: "100%" }}>
          {question.title}
        </legend>
        {options.map(({ const: value, title }, optionIndex) => (
          <label className="check" key={value}>
            <input
              ref={!multiple && optionIndex === options.length - 1 ? lastRadioRef : undefined}
              type={multiple ? "checkbox" : "radio"}
              name={question.key}
              value={value}
              checked={answer.selected.includes(value)}
              onChange={(event) =>
                updateAnswer(
                  multiple
                    ? {
                        selected: event.target.checked
                          ? [...answer.selected, value]
                          : answer.selected.filter((item) => item !== value),
                      }
                    : { selected: [value] },
                  keepActionsVisibleAfterChoosing(event.currentTarget),
                )
              }
            />
            <span>{title}</span>
          </label>
        ))}
        {!multiple && answer.selected.length > 0 && (
          <button
            type="button"
            className="user-input-clear"
            onClick={() => {
              updateAnswer({ selected: [] });
              scrollIntent.current = "clear-selection";
            }}
          >
            {t("Очистить выбор")}
          </button>
        )}
        {freeText && (
          <>
            <label className="user-input-freeform-label" htmlFor={fieldId}>
              {t("Ваш ответ")}
            </label>
            <div className="user-input-freeform">
              <textarea
                id={fieldId}
                rows={1}
                value={answer.text}
                aria-invalid={missing === question.key || undefined}
                onChange={(event) => updateAnswer({ text: event.target.value })}
              />
            </div>
          </>
        )}
        {question.otherKey && (
          <label className="check">
            <input
              type="checkbox"
              name={question.otherKey}
              checked={answer.other}
              onChange={(event) => updateAnswer({ other: event.target.checked })}
            />
            <span>{t("Свой ответ")}</span>
          </label>
        )}
        {answer.other && question.otherKey && (
          <>
            <label className="sr-only" htmlFor={`${fieldId}-other`}>
              {t(freeText ? "Дополнение к ответу" : "Ваш ответ")}
            </label>
            <div className="user-input-freeform">
              <textarea
                id={`${fieldId}-other`}
                rows={1}
                value={answer.otherText}
                aria-invalid={missing === question.otherKey || undefined}
                onChange={(event) => updateAnswer({ otherText: event.target.value })}
              />
            </div>
          </>
        )}
        {invalid && (
          <div className="error-banner" id={`${fieldId}-error`} role="alert">
            {freeText || missing === question.otherKey
              ? t("Введите ответ.")
              : t("Выберите вариант ответа.")}
          </div>
        )}
      </fieldset>
      <div
        ref={actionsRef}
        style={{ scrollMarginBlockEnd: "var(--space-4)" }}
        onFocusCapture={(event) => {
          // Touch can focus the button between pointerup and click.
          if (event.target.matches(":focus-visible")) revealActions();
        }}
      >
        {error && (
          <div className="error-banner" role="alert">
            {t("Не удалось выполнить действие. Повторите попытку.")}
          </div>
        )}
        <div className="user-input-actions">
          <button
            type="button"
            className="user-input-clear"
            aria-disabled={busy || undefined}
            onClick={() => void send({ kind: "elicitation", action: "decline", content: null })}
          >
            <ActionLabel
              idle={t("Отказать")}
              busy={t("Отправляем…")}
              pending={pending === "decline"}
            />
          </button>
          <div className="user-input-navigation">
            {index > 0 && (
              <button type="button" disabled={busy} onClick={() => navigate(index - 1)}>
                {t("Назад")}
              </button>
            )}
            <button
              type="button"
              className="primary"
              aria-disabled={busy || undefined}
              aria-label={pending === "accept" ? t("Отправляем ответы") : undefined}
              onClick={advance}
            >
              {last ? (
                <ActionLabel
                  idle={t("Отправить ответы")}
                  busy={t("Отправляем…")}
                  pending={pending === "accept"}
                />
              ) : (
                t("Далее")
              )}
            </button>
          </div>
        </div>
        <div className="sr-only" role="status">
          {pending === "accept" ? t("Отправляем ответы") : pending ? t("Отправляем…") : ""}
        </div>
      </div>
    </form>
  );
}
