import { application } from "../application";
import { Browser } from "@capacitor/browser";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  appendUserInputRecordings,
  buildGeminiElicitationContent,
  geminiQuestionsToUserInput,
  parseGeminiQuestionSchema,
} from "@codexnest/protocol";
import type {
  UpdateUserInputDraftRequest,
  UserInputQuestion,
  UserInputVoiceTarget,
  AttentionRequest,
  AttentionResponse,
  ElicitationPrimitive,
  PermissionGrant,
  TranscriptionConfigResponse,
  TranscriptionProvider,
  TranscriptionTimingEstimate,
} from "@codexnest/protocol";

import { useConnection } from "../connection";
import { localizeKnownServerText, useI18n, type Translate } from "../i18n";
import { useTypography } from "../typography";
import { UserInputVoiceQueue, type QuestionVoiceRecording } from "./UserInputVoiceQueue";
import { AlertIcon, MicrophoneIcon, XIcon } from "./Icons";
import {
  applyRealtimeTranscript,
  estimatedTranscriptionSeconds,
  formatTranscriptionTimer,
  formatTimerSeconds,
  insertTranscriptAtSelection,
  isRealtimeSpeechEnabled,
  microphoneUnavailableReason,
  recordingErrorMessage,
  recordingMimeType,
  type TextSelection,
} from "./speech-input";
import {
  RealtimeSpeechError,
  startRealtimeSpeechSession,
  type RealtimeSpeechSession,
} from "./realtime-speech";

export function AttentionPanel({
  requests,
  hiddenRequestIds = [],
  transcriptionConfig = null,
  transcriptionProvider = null,
  onTranscriptionTimingEstimateChange,
  onInteract,
}: {
  requests: AttentionRequest[];
  hiddenRequestIds?: readonly string[];
  transcriptionConfig?: TranscriptionConfigResponse | null;
  transcriptionProvider?: TranscriptionProvider | null;
  onTranscriptionTimingEstimateChange?(estimate: TranscriptionTimingEstimate): void;
  onInteract?(requestId: string): void;
}) {
  const { t } = useI18n();
  if (!requests.length) return null;
  return (
    <section
      className="attention-stack"
      aria-label={t("Требуется внимание")}
      hidden={requests.every((request) => hiddenRequestIds.includes(request.id))}
    >
      {requests.map((request) => (
        <AttentionCard
          request={request}
          hidden={hiddenRequestIds.includes(request.id)}
          transcriptionConfig={transcriptionConfig}
          transcriptionProvider={transcriptionProvider}
          onTranscriptionTimingEstimateChange={onTranscriptionTimingEstimateChange}
          onInteract={onInteract}
          key={request.id}
        />
      ))}
    </section>
  );
}

function AttentionCard({
  request,
  hidden,
  transcriptionConfig,
  transcriptionProvider,
  onTranscriptionTimingEstimateChange,
  onInteract,
}: {
  request: AttentionRequest;
  hidden: boolean;
  transcriptionConfig: TranscriptionConfigResponse | null;
  transcriptionProvider: TranscriptionProvider | null;
  onTranscriptionTimingEstimateChange?(estimate: TranscriptionTimingEstimate): void;
  onInteract?(requestId: string): void;
}) {
  const connection = useConnection();
  const { api } = connection;
  const { language, t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const geminiQuestions = useMemo(
    () =>
      application.isGemini && request.kind === "elicitation" && request.mode === "form"
        ? parseGeminiQuestionSchema(request.schema)
        : null,
    [request],
  );
  const geminiFallbackRequest = useMemo<Extract<AttentionRequest, { kind: "userInput" }> | null>(
    () =>
      geminiQuestions && request.kind === "elicitation"
        ? {
            id: request.id,
            threadId: request.threadId,
            turnId: request.turnId,
            itemId: request.itemId,
            createdAt: request.createdAt,
            kind: "userInput",
            isBlocking: true,
            autoResolutionMs: null,
            questions: geminiQuestionsToUserInput(geminiQuestions),
          }
        : null,
    [geminiQuestions, request],
  );

  async function respond(response: AttentionResponse) {
    setBusy(true);
    setError(null);
    try {
      if (
        application.isCodex &&
        response.kind === "userInput" &&
        request.kind === "userInput" &&
        request.threadId &&
        request.turnId &&
        request.itemId
      ) {
        let clientMessageId = request.clientMessageId;
        if (!clientMessageId) {
          const digest = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(
              JSON.stringify([request.threadId, request.turnId, request.itemId]),
            ),
          );
          clientMessageId = `user-input:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
        }
        await connection.sendReliable(
          request.threadId,
          {
            clientMessageId,
            input: request.questions
              .map(
                (question) =>
                  `${question.question}\n${(response.answers[question.id] ?? []).join("\n")}`,
              )
              .join("\n\n"),
            replyToUserInput: {
              turnId: request.turnId,
              itemId: request.itemId,
              answers: response.answers,
            },
          },
          () => connection.clearUserInputDraft?.(request.id),
        );
      } else {
        await api.respond(request.id, response);
        if (response.kind === "userInput") connection.clearUserInputDraft?.(request.id);
      }
    } catch (caught) {
      setError(
        caught instanceof Error
          ? (localizeKnownServerText(language, caught.message) ?? caught.message)
          : t("Запрос уже закрыт"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <article
      className={`attention-card${request.kind === "userInput" || geminiQuestions ? " user-input-card" : ""}`}
      hidden={hidden}
      onFocusCapture={() => onInteract?.(request.id)}
      onPointerDownCapture={() => onInteract?.(request.id)}
    >
      <div className="attention-heading">
        <AlertIcon />
        {request.kind === "userInput" &&
        (request.draft?.submission ||
          connection.pendingUserInputSubmissions?.some(
            (message) =>
              message.threadId === request.threadId &&
              message.userInputSubmission?.draftKey === request.draftKey,
          ))
          ? t("Ответы подтверждены")
          : request.kind === "userInput" && request.isBlocking === false
            ? t("Можно ответить, пока Codex работает")
            : t("Требуется внимание")}
      </div>
      {request.kind === "commandApproval" && (
        <>
          <h3>{t("Разрешить команду?")}</h3>
          {request.reason && <p>{request.reason}</p>}
          <pre>{request.command ?? t("Команда не указана")}</pre>
          {request.cwd && <div className="path">{request.cwd}</div>}
          {request.networkHost && (
            <div className="path">{t("Сетевой host: {{host}}", { host: request.networkHost })}</div>
          )}
          {application.capabilities.sessionApprovalGrants &&
            !!request.proposedPolicyChanges.length && (
              <div className="policy-change">
                <strong>{t("Отдельные изменения policy")}</strong>
                {request.proposedPolicyChanges.map((change) => (
                  <button
                    key={change.id}
                    disabled={busy}
                    onClick={() =>
                      void respond({ kind: "approvalAmendment", amendmentId: change.id })
                    }
                  >
                    {localizeKnownServerText(language, change.label) ?? change.label}
                  </button>
                ))}
                <small>{t("Обычное подтверждение эти правила не применяет.")}</small>
              </div>
            )}
          <ApprovalButtons
            busy={busy}
            canSession={
              application.capabilities.sessionApprovalGrants && request.canAcceptForSession
            }
            respond={respond}
          />
        </>
      )}
      {request.kind === "fileChangeApproval" && (
        <>
          <h3>{t("Разрешить изменения файлов?")}</h3>
          {request.reason && <p>{request.reason}</p>}
          {request.grantRoot && (
            <div className="path">
              {t("Запрошенный корень: {{root}}", { root: request.grantRoot })}
            </div>
          )}
          <ApprovalButtons
            busy={busy}
            canSession={
              application.capabilities.sessionApprovalGrants && request.canAcceptForSession
            }
            respond={respond}
          />
        </>
      )}
      {request.kind === "permissionApproval" && (
        <PermissionForm request={request} busy={busy} respond={respond} />
      )}
      {request.kind === "userInput" && (
        <UserInputForm
          request={request}
          busy={busy}
          transcriptionConfig={transcriptionConfig}
          transcriptionProvider={transcriptionProvider}
          onTranscriptionTimingEstimateChange={onTranscriptionTimingEstimateChange}
          respond={respond}
        />
      )}
      {request.kind === "elicitation" &&
        (geminiFallbackRequest && geminiQuestions ? (
          <UserInputForm
            request={geminiFallbackRequest}
            busy={busy}
            persistDraft={false}
            transcriptionConfig={transcriptionConfig}
            transcriptionProvider={transcriptionProvider}
            onTranscriptionTimingEstimateChange={onTranscriptionTimingEstimateChange}
            respond={async (response) => {
              if (response.kind !== "userInput") return;
              const { content } = buildGeminiElicitationContent(
                geminiQuestions,
                response.answers,
                response.otherAnswers,
              );
              await respond({ kind: "elicitation", action: "accept", content });
            }}
          />
        ) : (
          <ElicitationForm request={request} busy={busy} respond={respond} />
        ))}
      {request.kind === "unsupported" && (
        <>
          <h3>{t("Несовместимое действие")}</h3>
          <p>{localizeKnownServerText(language, request.message) ?? request.message}</p>
          <code>{request.method}</code>
        </>
      )}
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
    </article>
  );
}

function ApprovalButtons({
  busy,
  canSession,
  respond,
}: {
  busy: boolean;
  canSession: boolean;
  respond(response: AttentionResponse): Promise<void>;
}) {
  const { t } = useI18n();
  const decision = (value: "accept" | "acceptForSession" | "decline" | "cancel") =>
    void respond({ kind: "approval", decision: value });
  return (
    <div className="button-row">
      <button className="primary" disabled={busy} onClick={() => decision("accept")}>
        {t("Разрешить один раз")}
      </button>
      {application.capabilities.sessionApprovalGrants && canSession && (
        <button disabled={busy} onClick={() => decision("acceptForSession")}>
          {t("На сессию")}
        </button>
      )}
      <button className="danger" disabled={busy} onClick={() => decision("decline")}>
        {t("Отказать")}
      </button>
      <button disabled={busy} onClick={() => decision("cancel")}>
        {t("Отменить turn")}
      </button>
    </div>
  );
}

function PermissionForm({
  request,
  busy,
  respond,
}: {
  request: Extract<AttentionRequest, { kind: "permissionApproval" }>;
  busy: boolean;
  respond(response: AttentionResponse): Promise<void>;
}) {
  const { t } = useI18n();
  const [grant, setGrant] = useState<PermissionGrant>({});
  const paths = [
    ...(request.permissions.fileSystem?.read ?? []).map((path) => ({
      mode: "read" as const,
      path,
    })),
    ...(request.permissions.fileSystem?.write ?? []).map((path) => ({
      mode: "write" as const,
      path,
    })),
  ];
  function togglePath(mode: "read" | "write", path: string, checked: boolean) {
    const current = grant.fileSystem?.[mode] ?? [];
    setGrant({
      ...grant,
      fileSystem: {
        ...grant.fileSystem,
        [mode]: checked ? [...current, path] : current.filter((candidate) => candidate !== path),
      },
    });
  }
  return (
    <>
      <h3>{t("Дополнительные разрешения")}</h3>
      {request.reason && <p>{request.reason}</p>}
      <div className="path">{request.cwd}</div>
      {request.permissions.network?.enabled && (
        <label className="check">
          <input
            type="checkbox"
            checked={grant.network?.enabled ?? false}
            onChange={(event) => setGrant({ ...grant, network: { enabled: event.target.checked } })}
          />
          {t("Сеть")}
        </label>
      )}
      {paths.map(({ mode, path }) => (
        <label className="check" key={`${mode}-${path}`}>
          <input
            type="checkbox"
            checked={grant.fileSystem?.[mode]?.includes(path) ?? false}
            onChange={(event) => togglePath(mode, path, event.target.checked)}
          />
          {mode === "read" ? t("Чтение") : t("Запись")}: {path}
        </label>
      ))}
      <div className="button-row">
        <button
          className="primary"
          disabled={busy}
          onClick={() => void respond({ kind: "permission", permissions: grant, scope: "turn" })}
        >
          {t("Выдать на turn")}
        </button>
        {application.capabilities.sessionApprovalGrants && (
          <button
            disabled={busy}
            onClick={() =>
              void respond({ kind: "permission", permissions: grant, scope: "session" })
            }
          >
            {t("На сессию")}
          </button>
        )}
        <button
          className="danger"
          disabled={busy}
          onClick={() => void respond({ kind: "permission", permissions: {}, scope: "turn" })}
        >
          {t("Отказать")}
        </button>
      </div>
    </>
  );
}

function UserInputForm({
  request,
  busy,
  persistDraft = true,
  transcriptionConfig,
  transcriptionProvider,
  onTranscriptionTimingEstimateChange,
  respond,
}: {
  request: Extract<AttentionRequest, { kind: "userInput" }>;
  busy: boolean;
  persistDraft?: boolean;
  transcriptionConfig: TranscriptionConfigResponse | null;
  transcriptionProvider: TranscriptionProvider | null;
  onTranscriptionTimingEstimateChange?(estimate: TranscriptionTimingEstimate): void;
  respond(response: AttentionResponse): Promise<void>;
}) {
  const connection = useConnection();
  const { api } = connection;
  const updateUserInputDraft = connection.updateUserInputDraft;
  const flushUserInputDraft = connection.flushUserInputDraft;
  const { language, t } = useI18n();
  const { message: messageFontSize, ui: uiFontSize } = useTypography();
  const providerDraft = persistDraft ? connection.state?.userInputDrafts?.[request.id] : undefined;
  const [viewDraft, setViewDraft] = useState(() => initialUserInputDraft(request, providerDraft));
  const [validationInvalid, setValidationInvalid] = useState(false);
  const [speechState, setSpeechState] = useState<
    "idle" | "requesting" | "recording" | "transcribing"
  >("idle");
  const [speechSeconds, setSpeechSeconds] = useState(0);
  const [speechEstimatedTotalSeconds, setSpeechEstimatedTotalSeconds] = useState<number | null>(
    null,
  );
  const [speechError, setSpeechError] = useState<string | null>(null);
  const answerInputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const nativeFieldSizing = useMemo(
    () => typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"),
    [],
  );
  const [submitting, setSubmitting] = useState(false);
  const submissionPendingRef = useRef(false);
  const recordingOrdersRef = useRef(new Map<string, number>());
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const audioBytesRef = useRef(0);
  const discardRecordingRef = useRef(false);
  const recordingStartedAtRef = useRef(0);
  const recordingDurationMsRef = useRef(0);
  const speechTimerStartedAtRef = useRef(0);
  const speechTimerRef = useRef<number | undefined>(undefined);
  const recordingLimitRef = useRef<number | undefined>(undefined);
  const aliveRef = useRef(true);
  const timingEstimateRef = useRef<TranscriptionTimingEstimate | null>(
    transcriptionConfig?.timingEstimate ?? null,
  );
  const recordingTargetRef = useRef<{
    questionId: string;
    selection: TextSelection;
    value: string;
  } | null>(null);
  const realtimeCaptureRef = useRef<{
    questionId: string;
    baseValue: string;
    selection: TextSelection;
    session: RealtimeSpeechSession | null;
    cancelled: boolean;
    stopping: boolean;
    abortController: AbortController;
  } | null>(null);
  const localizationRef = useRef({ language, t });
  localizationRef.current = { language, t };
  const serverRecordings = (
    connection.state?.snapshot?.voiceTranscriptions ??
    request.draft?.recordings ??
    []
  ).filter(
    (recording) =>
      recording.threadId === request.threadId && recording.userInput?.draftKey === request.draftKey,
  );
  const uploads = (connection.pendingQuestionRecordings ?? []).filter(
    (recording) =>
      recording.threadId === request.threadId && recording.userInput?.draftKey === request.draftKey,
  );
  const recordings: QuestionVoiceRecording[] = [
    ...serverRecordings,
    ...uploads
      .filter((recording) => !serverRecordings.some((server) => server.id === recording.id))
      .map((recording): QuestionVoiceRecording => ({
        id: recording.id,
        threadId: recording.threadId,
        mode: "draft",
        userInput: recording.userInput,
        createdAt: recording.createdAt,
        startedAt: null,
        audioDurationMs: recording.durationMs,
        estimatedTotalSeconds: null,
        status: "uploading",
        error: recording.lastError,
      })),
  ];
  const localSubmission = (connection.pendingUserInputSubmissions ?? []).find(
    (message) =>
      message.threadId === request.threadId &&
      message.userInputSubmission?.draftKey === request.draftKey,
  );
  const submission = request.draft?.submission;
  const showVoiceQueue = Boolean(submitting || submission || localSubmission);
  const locked = busy || submitting || Boolean(submission || localSubmission);
  const backgroundVoice = Boolean(
    application.isCodex && request.threadId && request.draftKey && connection.queueVoiceRecording,
  );
  const AnswerInput = questionInputTag(
    request.questions.find((candidate) => candidate.id === viewDraft.currentQuestionId)?.isSecret,
  );
  const requestedQuestionIndex = request.questions.findIndex(
    (candidate) => candidate.id === viewDraft.currentQuestionId,
  );
  const questionIndex = requestedQuestionIndex >= 0 ? requestedQuestionIndex : 0;
  const question = request.questions[questionIndex];
  const currentQuestionIdRef = useRef(question?.id ?? null);
  currentQuestionIdRef.current = question?.id ?? null;
  const isLastQuestion = questionIndex === request.questions.length - 1;
  const answers = viewDraft.answers;
  const otherAnswers = viewDraft.otherAnswers;
  const currentAnswer = Boolean(question && hasQuestionAnswer(question.id, answers, otherAnswers));
  const keepOtherWithSelection = keepsOtherWithSelection(question);
  const selectedOption =
    !keepOtherWithSelection &&
    Boolean(question?.options?.some((option) => option.label === answers[question.id]?.[0]));
  const freeformAnswer = keepOtherWithSelection
    ? question && otherAnswers && Object.hasOwn(otherAnswers, question.id)
      ? (otherAnswers[question.id] ?? "")
      : ""
    : selectedOption
      ? ""
      : question
        ? (answers[question.id]?.[0] ?? "")
        : "";
  const missingField =
    validationInvalid && question ? missingRequiredField(question, answers, otherAnswers) : null;
  const validationErrorId = question ? `${request.id}-${question.id}-error` : undefined;
  const resizeAnswer = useCallback(() => {
    const field = answerInputRef.current;
    if (nativeFieldSizing || field?.tagName !== "TEXTAREA" || !field.clientWidth) return;
    const scrollTop = field.scrollTop;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
    field.scrollTop = scrollTop;
  }, [nativeFieldSizing]);

  useLayoutEffect(() => {
    resizeAnswer();
  }, [freeformAnswer, question?.id, showVoiceQueue, resizeAnswer, messageFontSize, uiFontSize]);

  useEffect(() => {
    const field = answerInputRef.current;
    if (nativeFieldSizing || field?.tagName !== "TEXTAREA") return;
    let width = field.getBoundingClientRect().width;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            const nextWidth = field.getBoundingClientRect().width;
            if (nextWidth === width) return;
            width = nextWidth;
            resizeAnswer();
          });
    observer?.observe(field);
    window.addEventListener("resize", resizeAnswer);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", resizeAnswer);
    };
  }, [question?.id, showVoiceQueue, nativeFieldSizing, resizeAnswer]);

  const speechBusy = speechState !== "idle";
  const realtimeSpeech = isRealtimeSpeechEnabled(transcriptionConfig, transcriptionProvider);
  const speechUnavailable = microphoneUnavailableReason(
    transcriptionConfig,
    transcriptionProvider,
    realtimeSpeech ? Boolean(api?.transcriptionStreamUrl) : true,
    t,
  );
  const speechTimerText =
    speechState === "recording"
      ? formatTimerSeconds(speechSeconds)
      : speechState === "transcribing"
        ? formatTranscriptionTimer(speechSeconds, speechEstimatedTotalSeconds)
        : null;

  function updateDraft(draft: UpdateUserInputDraftRequest, timing: "immediate" | "debounced") {
    const merged = appendUserInputRecordings(
      { ...draft, appliedRecordingIds: draft.appliedRecordingIds ?? viewDraft.appliedRecordingIds },
      serverRecordings,
    );
    setViewDraft(merged);
    if (persistDraft) updateUserInputDraft?.(request.id, merged, timing);
  }

  function updateAnswer(questionId: string, answer: string, timing: "immediate" | "debounced") {
    const targetQuestion = request.questions.find((candidate) => candidate.id === questionId);
    setValidationInvalid(false);
    if (keepsOtherWithSelection(targetQuestion)) {
      const nextOtherAnswers = { ...(otherAnswers ?? {}) };
      if (answer.length > 0) nextOtherAnswers[questionId] = answer;
      else delete nextOtherAnswers[questionId];
      updateDraft(
        withOtherAnswers({ answers, currentQuestionId: question?.id ?? null }, nextOtherAnswers),
        timing,
      );
      return;
    }
    updateDraft(
      withOtherAnswers(
        {
          answers: {
            ...answers,
            [questionId]: [answer],
          },
          currentQuestionId: question?.id ?? null,
        },
        otherAnswers,
      ),
      timing,
    );
  }

  const updateAnswerRef = useRef(updateAnswer);
  updateAnswerRef.current = updateAnswer;

  function toggleOption(questionId: string, answer: string) {
    setValidationInvalid(false);
    if (!question?.multiSelect) {
      if (question?.allowOtherWithSelection) {
        updateDraft(
          withOtherAnswers(
            {
              answers: {
                ...answers,
                [questionId]: [answer],
              },
              currentQuestionId: questionId,
            },
            otherAnswers,
          ),
          "immediate",
        );
        return;
      }
      updateAnswer(questionId, answer, "immediate");
      return;
    }
    const current = answers[questionId] ?? [];
    updateDraft(
      withOtherAnswers(
        {
          answers: {
            ...answers,
            [questionId]: current.includes(answer)
              ? current.filter((value) => value !== answer)
              : [...current, answer],
          },
          currentQuestionId: questionId,
        },
        otherAnswers,
      ),
      "immediate",
    );
  }

  function deselectSingleOption(questionId: string, optionLabel: string) {
    if (!question?.allowOtherWithSelection || question.multiSelect || locked || speechBusy) {
      return;
    }
    const current = answers[questionId] ?? [];
    if (!current.includes(optionLabel)) return;
    setValidationInvalid(false);
    updateDraft(
      withOtherAnswers(
        {
          answers: {
            ...answers,
            [questionId]: current.filter((value) => value !== optionLabel),
          },
          currentQuestionId: questionId,
        },
        otherAnswers,
      ),
      "immediate",
    );
  }

  function navigateTo(index: number, keepValidationError = false) {
    const target = request.questions[index];
    if (!target || locked || speechBusy) return;
    setSpeechError(null);
    if (!keepValidationError) setValidationInvalid(false);
    recordingTargetRef.current = null;
    updateDraft(
      withOtherAnswers({ answers, currentQuestionId: target.id }, otherAnswers),
      "immediate",
    );
  }

  function clearAnswer() {
    if (!question || locked || speechBusy) return;
    const nextAnswers = { ...answers };
    delete nextAnswers[question.id];
    const nextOtherAnswers = otherAnswers ? { ...otherAnswers } : undefined;
    if (nextOtherAnswers) delete nextOtherAnswers[question.id];
    setSpeechError(null);
    setValidationInvalid(false);
    recordingTargetRef.current = null;
    updateDraft(
      withOtherAnswers({ answers: nextAnswers, currentQuestionId: question.id }, nextOtherAnswers),
      "immediate",
    );
  }

  function captureAnswerSelection() {
    if (!question) return;
    const input = answerInputRef.current;
    recordingTargetRef.current = {
      questionId: question.id,
      value: freeformAnswer,
      selection: input
        ? {
            start: input.selectionStart ?? freeformAnswer.length,
            end: input.selectionEnd ?? freeformAnswer.length,
          }
        : { start: freeformAnswer.length, end: freeformAnswer.length },
    };
  }

  function clearSpeechTimer() {
    if (speechTimerRef.current === undefined) return;
    window.clearInterval(speechTimerRef.current);
    speechTimerRef.current = undefined;
  }

  function clearRecordingLimit() {
    if (recordingLimitRef.current === undefined) return;
    window.clearTimeout(recordingLimitRef.current);
    recordingLimitRef.current = undefined;
  }

  function stopMediaStream() {
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
  }

  function startSpeechTimer(startedAt: number) {
    clearSpeechTimer();
    speechTimerStartedAtRef.current = startedAt;
    setSpeechSeconds(0);
    speechTimerRef.current = window.setInterval(() => {
      setSpeechSeconds(
        Math.max(0, Math.floor((Date.now() - speechTimerStartedAtRef.current) / 1_000)),
      );
    }, 250);
  }

  async function startRecording() {
    if (!question || speechState !== "idle" || locked || speechUnavailable) return;
    const realtime = isRealtimeSpeechEnabled(transcriptionConfig, transcriptionProvider);
    if (realtime) {
      captureAnswerSelection();
      const target = recordingTargetRef.current ?? {
        questionId: question.id,
        value: freeformAnswer,
        selection: { start: freeformAnswer.length, end: freeformAnswer.length },
      };
      const capture = {
        questionId: target.questionId,
        baseValue: target.value,
        selection: target.selection,
        session: null as RealtimeSpeechSession | null,
        cancelled: false,
        stopping: false,
        abortController: new AbortController(),
      };
      realtimeCaptureRef.current = capture;
      setSpeechError(null);
      setSpeechEstimatedTotalSeconds(null);
      setSpeechState("requesting");
      try {
        const session = await startRealtimeSpeechSession({
          url: api.transcriptionStreamUrl(),
          token: api.settings?.token ?? "",
          language: transcriptionConfig?.language ?? null,
          maxRecordingSeconds: transcriptionConfig?.maxRecordingSeconds ?? 300,
          signal: capture.abortController.signal,
          onTranscript(text) {
            if (
              capture.cancelled ||
              realtimeCaptureRef.current !== capture ||
              !aliveRef.current ||
              currentQuestionIdRef.current !== capture.questionId
            ) {
              return;
            }
            const applied = applyRealtimeTranscript(capture.baseValue, capture.selection, text);
            updateAnswerRef.current(capture.questionId, applied.value, "debounced");
          },
          onDone(finalText) {
            if (capture.cancelled || realtimeCaptureRef.current !== capture) return;
            realtimeCaptureRef.current = null;
            clearSpeechTimer();
            clearRecordingLimit();
            if (!aliveRef.current) return;
            if (currentQuestionIdRef.current === capture.questionId) {
              if (finalText.trim()) {
                const applied = applyRealtimeTranscript(
                  capture.baseValue,
                  capture.selection,
                  finalText,
                );
                updateAnswerRef.current(capture.questionId, applied.value, "debounced");
                setSpeechError(null);
                window.setTimeout(() => {
                  if (!aliveRef.current || currentQuestionIdRef.current !== capture.questionId) {
                    return;
                  }
                  answerInputRef.current?.focus();
                  answerInputRef.current?.setSelectionRange(applied.caret, applied.caret);
                });
              } else {
                updateAnswerRef.current(capture.questionId, capture.baseValue, "debounced");
              }
            }
            setSpeechSeconds(0);
            setSpeechState("idle");
          },
          onError(message) {
            if (capture.cancelled || realtimeCaptureRef.current !== capture) return;
            realtimeCaptureRef.current = null;
            clearSpeechTimer();
            clearRecordingLimit();
            if (!aliveRef.current) return;
            setSpeechSeconds(0);
            setSpeechState("idle");
            setSpeechError(
              localizeKnownServerText(localizationRef.current.language, message) ?? message,
            );
          },
        });
        if (
          capture.cancelled ||
          realtimeCaptureRef.current !== capture ||
          !aliveRef.current ||
          currentQuestionIdRef.current !== capture.questionId
        ) {
          session.cancel();
          return;
        }
        capture.session = session;
        recordingStartedAtRef.current = Date.now();
        startSpeechTimer(recordingStartedAtRef.current);
        setSpeechState("recording");
      } catch (caught) {
        if (capture.cancelled) return;
        if (realtimeCaptureRef.current === capture) realtimeCaptureRef.current = null;
        clearSpeechTimer();
        if (aliveRef.current) {
          setSpeechSeconds(0);
          setSpeechState("idle");
          if (!(caught instanceof RealtimeSpeechError)) {
            setSpeechError(recordingErrorMessage(caught, localizationRef.current.t));
          }
        }
      }
      return;
    }
    const mimeType = recordingMimeType();
    if (!mimeType) {
      setSpeechError(t("Этот браузер не поддерживает запись WebM или MP4"));
      return;
    }
    captureAnswerSelection();
    setSpeechError(null);
    setSpeechEstimatedTotalSeconds(null);
    setSpeechState("requesting");
    discardRecordingRef.current = false;
    recordingDurationMsRef.current = 0;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!aliveRef.current || currentQuestionIdRef.current !== question.id) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const recorder = new MediaRecorder(stream, { mimeType });
      const previousOrder = Math.max(
        recordingOrdersRef.current.get(question.id) ?? 0,
        ...recordings
          .filter((recording) => recording.userInput?.questionId === question.id)
          .map((recording) => recording.userInput!.order),
      );
      const voiceTarget: UserInputVoiceTarget | undefined = backgroundVoice
        ? { draftKey: request.draftKey!, questionId: question.id, order: previousOrder + 1 }
        : undefined;
      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];
      audioBytesRef.current = 0;
      recorder.addEventListener("dataavailable", (event) => {
        if (!event.data.size) return;
        audioChunksRef.current.push(event.data);
        audioBytesRef.current += event.data.size;
        if (audioBytesRef.current >= (transcriptionConfig?.maxUploadBytes ?? 24 * 1024 * 1024)) {
          stopRecording();
        }
      });
      recorder.addEventListener("error", () => {
        discardRecordingRef.current = true;
        clearSpeechTimer();
        clearRecordingLimit();
        stopMediaStream();
        mediaRecorderRef.current = null;
        if (aliveRef.current) {
          setSpeechState("idle");
          setSpeechError(t("Не удалось записать аудио"));
        }
      });
      recorder.addEventListener("stop", () => void finishRecording(mimeType, voiceTarget));
      recorder.start(1_000);
      recordingStartedAtRef.current = Date.now();
      startSpeechTimer(recordingStartedAtRef.current);
      setSpeechState("recording");
      recordingLimitRef.current = window.setTimeout(
        stopRecording,
        (transcriptionConfig?.maxRecordingSeconds ?? 300) * 1_000,
      );
    } catch (caught) {
      stopMediaStream();
      if (aliveRef.current) {
        setSpeechState("idle");
        setSpeechError(recordingErrorMessage(caught, t));
      }
    }
  }

  function stopRecording() {
    const realtime = realtimeCaptureRef.current;
    if (realtime) {
      if (realtime.stopping || realtime.cancelled || !realtime.session) return;
      realtime.stopping = true;
      clearSpeechTimer();
      clearRecordingLimit();
      setSpeechState("requesting");
      void realtime.session.stop();
      return;
    }
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === "inactive") return;
    recordingDurationMsRef.current = Math.max(1, Date.now() - recordingStartedAtRef.current);
    setSpeechEstimatedTotalSeconds(
      estimatedTranscriptionSeconds(timingEstimateRef.current, recordingDurationMsRef.current),
    );
    clearSpeechTimer();
    clearRecordingLimit();
    setSpeechState("transcribing");
    startSpeechTimer(Date.now());
    recorder.stop();
    stopMediaStream();
  }

  function cancelRecording() {
    const realtime = realtimeCaptureRef.current;
    if (realtime) {
      realtime.cancelled = true;
      realtimeCaptureRef.current = null;
      realtime.abortController.abort();
      realtime.session?.cancel();
      clearSpeechTimer();
      clearRecordingLimit();
      if (currentQuestionIdRef.current === realtime.questionId) {
        updateAnswerRef.current(realtime.questionId, realtime.baseValue, "debounced");
      }
      setSpeechSeconds(0);
      setSpeechError(null);
      setSpeechState("idle");
      return;
    }
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === "inactive") return;
    discardRecordingRef.current = true;
    setSpeechEstimatedTotalSeconds(null);
    clearSpeechTimer();
    clearRecordingLimit();
    recorder.stop();
    stopMediaStream();
  }

  async function finishRecording(mimeType: string, voiceTarget?: UserInputVoiceTarget) {
    clearRecordingLimit();
    stopMediaStream();
    mediaRecorderRef.current = null;
    const chunks = audioChunksRef.current;
    const bytes = audioBytesRef.current;
    audioChunksRef.current = [];
    audioBytesRef.current = 0;
    if (discardRecordingRef.current) {
      clearSpeechTimer();
      if (aliveRef.current) {
        setSpeechSeconds(0);
        setSpeechState("idle");
      }
      return;
    }
    if (!chunks.length || !bytes) {
      clearSpeechTimer();
      if (aliveRef.current) {
        setSpeechState("idle");
        setSpeechError(t("Запись не содержит аудио"));
      }
      return;
    }
    if (bytes > (transcriptionConfig?.maxUploadBytes ?? 24 * 1024 * 1024)) {
      clearSpeechTimer();
      if (aliveRef.current) {
        setSpeechState("idle");
        setSpeechError(t("Запись слишком большая"));
      }
      return;
    }
    if (voiceTarget && request.threadId) {
      const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
      const durationMs =
        recordingDurationMsRef.current || Math.max(1, Date.now() - recordingStartedAtRef.current);
      recordingOrdersRef.current.set(voiceTarget.questionId, voiceTarget.order);
      clearSpeechTimer();
      if (aliveRef.current) setSpeechState("idle");
      // The provider retains the immutable target and audio after this form unmounts.
      void connection
        .queueVoiceRecording({
          id,
          threadId: request.threadId,
          audio: new Blob(chunks, { type: mimeType }),
          durationMs,
          mode: "draft",
          userInput: voiceTarget,
          selectionStart: 0,
          selectionEnd: 0,
          draftUpdatedAt: null,
          draft: { input: "", images: [], goalMode: false, annotations: [] },
        })
        .catch(() => undefined);
      return;
    }
    const target = recordingTargetRef.current;
    try {
      const response = await api.transcribe(
        new Blob(chunks, { type: mimeType }),
        recordingDurationMsRef.current || Math.max(1, Date.now() - recordingStartedAtRef.current),
      );
      timingEstimateRef.current = response.timingEstimate;
      onTranscriptionTimingEstimateChange?.(response.timingEstimate);
      if (!aliveRef.current || !target || currentQuestionIdRef.current !== target.questionId) {
        return;
      }
      const inserted = insertTranscriptAtSelection(target.value, response.text, target.selection);
      if (!inserted) throw new Error(t("Распознавание не вернуло текст"));
      updateAnswer(target.questionId, inserted.value, "debounced");
      setSpeechError(null);
      window.setTimeout(() => {
        if (!aliveRef.current || currentQuestionIdRef.current !== target.questionId) return;
        answerInputRef.current?.focus();
        answerInputRef.current?.setSelectionRange(inserted.caret, inserted.caret);
      });
    } catch (caught) {
      if (aliveRef.current) {
        setSpeechError(
          caught instanceof Error
            ? (localizeKnownServerText(language, caught.message) ?? caught.message)
            : t("Не удалось распознать запись"),
        );
      }
    } finally {
      clearSpeechTimer();
      if (aliveRef.current) setSpeechState("idle");
    }
  }

  useEffect(() => {
    timingEstimateRef.current = transcriptionConfig?.timingEstimate ?? null;
  }, [transcriptionConfig?.timingEstimate]);

  useEffect(() => {
    if (!providerDraft && !request.draft) return;
    setViewDraft(initialUserInputDraft(request, providerDraft));
  }, [providerDraft, request]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      if (persistDraft) flushUserInputDraft?.(request.id);
      aliveRef.current = false;
      const realtime = realtimeCaptureRef.current;
      if (realtime) {
        realtime.cancelled = true;
        realtimeCaptureRef.current = null;
        realtime.abortController.abort();
        realtime.session?.cancel();
      }
      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state !== "inactive") discardRecordingRef.current = true;
      clearSpeechTimer();
      clearRecordingLimit();
      if (recorder && recorder.state !== "inactive") recorder.stop();
      stopMediaStream();
    };
  }, [flushUserInputDraft, persistDraft, request.id]);

  async function submitAnswers() {
    if (submissionPendingRef.current || locked || speechBusy) return;
    const payload = buildUserInputSubmission(
      viewDraft.answers,
      viewDraft.otherAnswers,
      request.questions,
    );
    if (!backgroundVoice || !recordings.length) {
      await respond({
        kind: "userInput",
        ...payload,
      });
      return;
    }
    submissionPendingRef.current = true;
    setSubmitting(true);
    setSpeechError(null);
    const draft = {
      ...viewDraft,
      answers: payload.answers,
    };
    try {
      let clientMessageId = request.clientMessageId;
      if (!clientMessageId) {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(
            JSON.stringify([request.threadId, request.turnId, request.itemId]),
          ),
        );
        clientMessageId = `user-input:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
      }
      await connection.sendReliable(request.threadId!, {
        input: "",
        clientMessageId,
        userInputSubmission: {
          draftKey: request.draftKey!,
          draft,
          recordingIds: recordings.map((recording) => recording.id),
        },
      });
    } catch (error) {
      setSpeechError(error instanceof Error ? error.message : t("Не удалось отправить ответ"));
    } finally {
      setSubmitting(false);
      submissionPendingRef.current = false;
    }
  }

  async function editAnswers() {
    if (!request.threadId || !request.draftKey) return;
    setSpeechError(null);
    try {
      // The provider waits for an in-flight acceptance before canceling its durable intent.
      if (localSubmission)
        await connection.forgetReliableMessage(request.threadId, localSubmission.id);
      else await api.cancelUserInputSubmission(request.threadId, request.draftKey);
    } catch (error) {
      setSpeechError(error instanceof Error ? error.message : t("Не удалось отправить ответ"));
    }
  }

  async function retryRecording(recording: QuestionVoiceRecording) {
    try {
      if (recording.status === "uploading") await connection.retryQuestionUpload(recording.id);
      else await api.retryUserInputRecording(recording.threadId, recording.id);
      if (localSubmission && !localSubmission.accepted)
        await connection.retryReliableMessage(recording.threadId, localSubmission.id);
    } catch (error) {
      setSpeechError(error instanceof Error ? error.message : t("Не удалось распознать запись"));
    }
  }

  if (showVoiceQueue)
    return (
      <UserInputVoiceQueue
        questions={request.questions}
        recordings={recordings}
        answers={viewDraft.answers}
        sending={submission?.status === "sending"}
        error={speechError ?? submission?.error ?? localSubmission?.lastError}
        onRetry={(recording) => void retryRecording(recording)}
        onEdit={() => void editAnswers()}
      />
    );

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!question || locked || speechBusy) return;
        if (!isLastQuestion) {
          if (missingRequiredField(question, answers, otherAnswers)) {
            setValidationInvalid(true);
            return;
          }
          navigateTo(questionIndex + 1);
          return;
        }
        const firstMissingIndex = request.questions.findIndex((candidate) =>
          Boolean(missingRequiredField(candidate, answers, otherAnswers)),
        );
        if (firstMissingIndex !== -1) {
          if (firstMissingIndex !== questionIndex) {
            navigateTo(firstMissingIndex, true);
          }
          setValidationInvalid(true);
          return;
        }
        void submitAnswers();
      }}
    >
      <h3>{t("Codex просит уточнение")}</h3>
      {request.isBlocking !== false && request.autoResolutionMs != null && (
        <Countdown deadline={request.createdAt + request.autoResolutionMs} />
      )}
      {question && (
        <>
          <div className="user-input-overview">
            <div className="user-input-progress">
              {t("Вопрос {{current}} из {{total}}", {
                current: questionIndex + 1,
                total: request.questions.length,
              })}
            </div>
            <nav className="user-input-steps" aria-label={t("Навигация по вопросам")}>
              {request.questions.map((candidate, index) => {
                const answered = hasQuestionAnswer(candidate.id, answers, otherAnswers);
                const current = index === questionIndex;
                return (
                  <button
                    aria-current={current ? "step" : undefined}
                    aria-label={t("Вопрос {{current}} из {{total}}: {{header}}{{answered}}", {
                      current: index + 1,
                      total: request.questions.length,
                      header: candidate.header || candidate.question,
                      answered: answered ? t(", есть ответ") : t(", без ответа"),
                    })}
                    className={`${current ? "current" : ""}${answered ? " answered" : ""}`}
                    disabled={locked || speechBusy}
                    key={candidate.id}
                    type="button"
                    onClick={() => navigateTo(index)}
                  >
                    {index + 1}
                  </button>
                );
              })}
            </nav>
          </div>
          <fieldset
            key={question.id}
            aria-describedby={missingField ? validationErrorId : undefined}
          >
            {question.header ? (
              <legend>{question.header}</legend>
            ) : (
              <legend className="sr-only">{question.question}</legend>
            )}
            <p>{question.question}</p>
            {question.options?.map((option) => {
              const checked =
                question.multiSelect || question.allowOtherWithSelection
                  ? (answers[question.id]?.includes(option.label) ?? false)
                  : answers[question.id]?.[0] === option.label;
              return (
                <label className="check" key={option.label}>
                  <input
                    type={question.multiSelect ? "checkbox" : "radio"}
                    name={question.id}
                    value={option.label}
                    checked={checked}
                    aria-invalid={missingField === "option" ? true : undefined}
                    onChange={() => toggleOption(question.id, option.label)}
                    onClick={
                      !question.multiSelect && question.allowOtherWithSelection
                        ? () => {
                            if (checked) deselectSingleOption(question.id, option.label);
                          }
                        : undefined
                    }
                    onKeyDown={
                      !question.multiSelect && question.allowOtherWithSelection
                        ? (event) => {
                            if (event.key === " " && !event.repeat && checked) {
                              event.preventDefault();
                              deselectSingleOption(question.id, option.label);
                            }
                          }
                        : undefined
                    }
                    disabled={locked || speechBusy}
                  />
                  <span>
                    {option.label}
                    {option.description && <small>{option.description}</small>}
                  </span>
                </label>
              );
            })}
            {(question.isOther || !question.options) && (
              <>
                <label
                  className="user-input-freeform-label"
                  htmlFor={`${request.id}-${question.id}-answer`}
                >
                  {t("Свой ответ")}
                </label>
                <div className="user-input-freeform">
                  <AnswerInput
                    ref={(node: HTMLInputElement | HTMLTextAreaElement | null) => {
                      answerInputRef.current = node;
                    }}
                    id={`${request.id}-${question.id}-answer`}
                    {...(question.isSecret ? { type: "password" } : { rows: 1 })}
                    value={freeformAnswer}
                    aria-invalid={
                      missingField === "text" || missingField === "other" ? true : undefined
                    }
                    aria-describedby={
                      missingField === "text" || missingField === "other"
                        ? validationErrorId
                        : undefined
                    }
                    onChange={(event) => updateAnswer(question.id, event.target.value, "debounced")}
                    onSelect={captureAnswerSelection}
                    onKeyDown={(
                      event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
                    ) => {
                      if (
                        event.key !== "Enter" ||
                        event.shiftKey ||
                        event.altKey ||
                        event.nativeEvent.isComposing
                      ) {
                        return;
                      }
                      event.preventDefault();
                      if (!event.repeat) event.currentTarget.form?.requestSubmit();
                    }}
                    disabled={locked}
                    readOnly={speechBusy}
                  />
                  {transcriptionConfig && (
                    <div className="user-input-voice-actions">
                      <button
                        aria-label={
                          speechState === "recording"
                            ? t("Остановить запись")
                            : speechState === "requesting"
                              ? t("Запрашиваем доступ к микрофону")
                              : speechState === "transcribing"
                                ? t("Распознаём запись")
                                : speechUnavailable
                                  ? speechUnavailable
                                  : t("Начать запись")
                        }
                        aria-pressed={speechState === "recording"}
                        className={`composer-action microphone user-input-microphone${speechState === "recording" ? " recording" : ""}${speechTimerText ? " timing" : ""}`}
                        disabled={
                          speechState === "requesting" ||
                          speechState === "transcribing" ||
                          (speechState === "idle" && (busy || Boolean(speechUnavailable)))
                        }
                        title={speechUnavailable ?? undefined}
                        type="button"
                        onPointerDown={speechState === "idle" ? captureAnswerSelection : undefined}
                        onClick={() =>
                          speechState === "recording" ? stopRecording() : void startRecording()
                        }
                      >
                        {speechTimerText ? (
                          <span className="composer-action-timer" aria-hidden="true">
                            {speechTimerText}
                          </span>
                        ) : speechState === "requesting" ? (
                          <span className="spinner small" />
                        ) : (
                          <MicrophoneIcon />
                        )}
                      </button>
                      {speechState === "recording" && (
                        <button
                          aria-label={t("Отменить запись")}
                          className="composer-action stop"
                          type="button"
                          onClick={cancelRecording}
                        >
                          <XIcon />
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {backgroundVoice && (
                  <UserInputVoiceQueue
                    compact
                    questions={[question]}
                    recordings={recordings}
                    answers={answers}
                    onRetry={(recording) => void retryRecording(recording)}
                  />
                )}
                {speechError && (
                  <div className="user-input-speech-error" role="alert">
                    {speechError}
                  </div>
                )}
              </>
            )}
            {missingField && (
              <div className="error-banner" id={validationErrorId} role="alert">
                {missingField === "option" ? t("Выберите вариант ответа.") : t("Введите ответ.")}
              </div>
            )}
          </fieldset>
          <div className="user-input-actions">
            {currentAnswer && (
              <button
                className="user-input-clear"
                disabled={locked || speechBusy}
                type="button"
                onClick={clearAnswer}
              >
                {t("Очистить ответ")}
              </button>
            )}
            <span className="user-input-navigation">
              {questionIndex > 0 && (
                <button
                  disabled={locked || speechBusy}
                  type="button"
                  onClick={() => navigateTo(questionIndex - 1)}
                >
                  {t("Назад")}
                </button>
              )}
              <button className="primary" disabled={locked || speechBusy}>
                {isLastQuestion ? t("Отправить ответы") : t("Далее")}
              </button>
            </span>
          </div>
          {providerDraft?.error && (
            <div className="user-input-draft-error" role="status">
              {t("Не удалось сохранить черновик. Повторим при следующем изменении.")}
            </div>
          )}
        </>
      )}
    </form>
  );
}

function keepsOtherWithSelection(question: UserInputQuestion | undefined): boolean {
  return Boolean(question?.multiSelect || question?.allowOtherWithSelection);
}

function withOtherAnswers(
  base: Omit<UpdateUserInputDraftRequest, "otherAnswers">,
  otherAnswers: Record<string, string> | undefined,
): UpdateUserInputDraftRequest {
  if (!otherAnswers) return base;
  const entries = Object.entries(otherAnswers).filter(([, value]) => value.length > 0);
  return entries.length > 0 ? { ...base, otherAnswers: Object.fromEntries(entries) } : base;
}

function hasQuestionAnswer(
  questionId: string,
  answers: Record<string, string[]>,
  otherAnswers?: Record<string, string>,
): boolean {
  const hasMain =
    Object.hasOwn(answers, questionId) &&
    Boolean(answers[questionId]?.some((value) => value.trim().length > 0));
  const hasOther =
    Boolean(otherAnswers && Object.hasOwn(otherAnswers, questionId)) &&
    Boolean(otherAnswers![questionId]?.trim().length);
  return hasMain || hasOther;
}

function initialUserInputDraft(
  request: Extract<AttentionRequest, { kind: "userInput" }>,
  draft: UpdateUserInputDraftRequest | null | undefined,
): UpdateUserInputDraftRequest {
  const source = draft ?? request.draft;
  const requestedId = source?.currentQuestionId;
  const hasExplicitOther = source?.otherAnswers !== undefined;
  const answers: Record<string, string[]> = {};
  const otherAnswers: Record<string, string> = {};
  if (source?.otherAnswers) {
    for (const [id, value] of Object.entries(source.otherAnswers)) {
      if (value.length > 0) otherAnswers[id] = value;
    }
  }
  for (const [id, values] of Object.entries(source?.answers ?? {})) {
    const question = request.questions.find((candidate) => candidate.id === id);
    if (!hasExplicitOther && keepsOtherWithSelection(question) && question?.options?.length) {
      const optionLabels = new Set(question.options.map((option) => option.label));
      const selectedOptions: string[] = [];
      const legacyOther: string[] = [];
      for (const value of values) {
        if (optionLabels.has(value)) selectedOptions.push(value);
        else if (value.trim().length > 0) legacyOther.push(value);
      }
      if (selectedOptions.length > 0) answers[id] = selectedOptions;
      if (legacyOther.length > 0) otherAnswers[id] = legacyOther.join("\n");
    } else {
      answers[id] = [...values];
    }
  }
  return appendUserInputRecordings(
    withOtherAnswers(
      {
        ...(source?.appliedRecordingIds
          ? { appliedRecordingIds: [...source.appliedRecordingIds] }
          : {}),
        answers,
        currentQuestionId: request.questions.some((question) => question.id === requestedId)
          ? (requestedId ?? null)
          : (request.questions[0]?.id ?? null),
      },
      otherAnswers,
    ),
    request.draft?.recordings ?? [],
  );
}

function questionInputTag(secret: boolean | undefined): "input" | "textarea" {
  return secret ? "input" : "textarea";
}

function missingRequiredField(
  question: UserInputQuestion,
  answers: Record<string, string[]>,
  otherAnswers?: Record<string, string>,
): "option" | "text" | "other" | null {
  const values = Object.hasOwn(answers, question.id) ? (answers[question.id] ?? []) : [];
  const hasOptions = Boolean(question.options?.length);
  const keepOther = keepsOtherWithSelection(question);
  if (question.required) {
    if (hasOptions) {
      const hasSelectedOption = values.some((value) =>
        question.options!.some((option) => option.label === value),
      );
      if (!hasSelectedOption) return "option";
    } else {
      const hasText = values.some((value) => value.trim().length > 0);
      if (!hasText) return "text";
    }
  }
  if (question.otherRequired) {
    const hasOtherText = keepOther
      ? Boolean(
          otherAnswers &&
          Object.hasOwn(otherAnswers, question.id) &&
          otherAnswers[question.id]?.trim().length,
        )
      : values.some((value) => value.trim().length > 0);
    if (!hasOtherText) return "other";
  }
  return null;
}

function buildUserInputSubmission(
  answers: Record<string, string[]>,
  otherAnswers: Record<string, string> | undefined,
  questions: Extract<AttentionRequest, { kind: "userInput" }>["questions"],
): { answers: Record<string, string[]>; otherAnswers?: Record<string, string> } {
  const nextAnswers: Record<string, string[]> = {};
  const nextOtherAnswers: Record<string, string> = {};
  for (const question of questions) {
    const rawValues = Object.hasOwn(answers, question.id) ? (answers[question.id] ?? []) : [];
    const rawOther =
      otherAnswers && Object.hasOwn(otherAnswers, question.id)
        ? otherAnswers[question.id]
        : undefined;
    const hasOther = typeof rawOther === "string" && rawOther.trim().length > 0;
    if (question.allowOtherWithSelection) {
      const selected = rawValues.filter((value) => value.trim().length > 0);
      if (selected.length > 0) nextAnswers[question.id] = selected;
      if (hasOther) nextOtherAnswers[question.id] = rawOther;
    } else if (question.multiSelect) {
      const merged = [
        ...rawValues.filter((value) => value.trim().length > 0),
        ...(hasOther ? [rawOther] : []),
      ];
      if (merged.length > 0) nextAnswers[question.id] = merged;
    } else {
      const single = rawValues.slice(0, 1).filter((value) => value.trim().length > 0);
      if (single.length > 0) nextAnswers[question.id] = single;
    }
  }
  return {
    answers: nextAnswers,
    ...(Object.keys(nextOtherAnswers).length > 0 ? { otherAnswers: nextOtherAnswers } : {}),
  };
}

function Countdown({ deadline }: { deadline: number }) {
  const { t } = useI18n();
  const [seconds, setSeconds] = useState(() =>
    Math.max(0, Math.ceil((deadline - Date.now()) / 1_000)),
  );
  useEffect(() => {
    const timer = window.setInterval(() => {
      setSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1_000)));
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [deadline]);
  return (
    <div className="timer">
      {seconds > 0
        ? t("Автовыбор через {{seconds}} сек.", { seconds })
        : t("Время автовыбора истекло")}
    </div>
  );
}

function ElicitationForm({
  request,
  busy,
  respond,
}: {
  request: Extract<AttentionRequest, { kind: "elicitation" }>;
  busy: boolean;
  respond(response: AttentionResponse): Promise<void>;
}) {
  const { t } = useI18n();
  const [content, setContent] = useState<Record<string, unknown>>({});
  const [validationError, setValidationError] = useState<string | null>(null);
  if (request.mode === "url") {
    return (
      <>
        <h3>{t("Действие во внешнем сервисе")}</h3>
        <p>{request.message}</p>
        <div className="button-row">
          <button
            className="primary"
            disabled={!request.url}
            onClick={() => request.url && void Browser.open({ url: request.url })}
          >
            {t("Открыть в браузере")}
          </button>
          <button
            className="danger"
            disabled={busy}
            onClick={() => void respond({ kind: "elicitation", action: "decline", content: null })}
          >
            {t("Отказать")}
          </button>
          <button
            disabled={busy}
            onClick={() => void respond({ kind: "elicitation", action: "cancel", content: null })}
          >
            {t("Отменить")}
          </button>
        </div>
      </>
    );
  }
  function submitForm() {
    const message = request.schema ? validateElicitation(request.schema, content, t) : null;
    if (message) {
      setValidationError(message);
      return;
    }
    void respond({ kind: "elicitation", action: "accept", content });
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submitForm();
      }}
    >
      <h3>{t("Форма инструмента")}</h3>
      <p>{request.message}</p>
      {request.schema &&
        Object.entries(request.schema.properties).map(([name, schema]) => (
          <ElicitationField
            key={name}
            name={name}
            schema={schema}
            required={request.schema!.required?.includes(name) ?? false}
            value={content[name]}
            onChange={(value) => setContent({ ...content, [name]: value })}
          />
        ))}
      {validationError && <div className="error-banner">{validationError}</div>}
      <div className="button-row">
        <button className="primary" disabled={busy}>
          {t("Отправить")}
        </button>
        <button
          type="button"
          className="danger"
          disabled={busy}
          onClick={() => void respond({ kind: "elicitation", action: "decline", content: null })}
        >
          {t("Отказать")}
        </button>
      </div>
    </form>
  );
}

function ElicitationField({
  name,
  schema,
  required,
  value,
  onChange,
}: {
  name: string;
  schema: ElicitationPrimitive;
  required: boolean;
  value: unknown;
  onChange(value: unknown): void;
}) {
  const { t } = useI18n();
  const label = schema.title ?? name;
  if (schema.type === "boolean") {
    return (
      <label className="check">
        <input
          type="checkbox"
          checked={Boolean(value ?? schema.default)}
          onChange={(event) => onChange(event.target.checked)}
        />
        {label}
      </label>
    );
  }
  if (schema.type === "array") {
    return (
      <fieldset>
        <legend>{label}</legend>
        {schema.items.enum?.map((option) => (
          <label className="check" key={option}>
            <input
              type="checkbox"
              checked={Array.isArray(value) && value.includes(option)}
              onChange={(event) => {
                const current = Array.isArray(value) ? value : [];
                onChange(
                  event.target.checked
                    ? [...current, option]
                    : current.filter((item) => item !== option),
                );
              }}
            />
            {option}
          </label>
        ))}
      </fieldset>
    );
  }
  if (schema.type === "string" && schema.enum) {
    return (
      <label>
        {label}
        <select
          required={required}
          value={String(value ?? schema.default ?? "")}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">{t("Выберите")}</option>
          {schema.enum.map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      </label>
    );
  }
  return (
    <label>
      {label}
      <input
        type={
          schema.type === "string" ? (schema.format === "password" ? "password" : "text") : "number"
        }
        required={required}
        min={"minimum" in schema ? schema.minimum : undefined}
        max={"maximum" in schema ? schema.maximum : undefined}
        minLength={"minLength" in schema ? schema.minLength : undefined}
        maxLength={"maxLength" in schema ? schema.maxLength : undefined}
        value={String(value ?? schema.default ?? "")}
        onChange={(event) =>
          onChange(schema.type === "string" ? event.target.value : Number(event.target.value))
        }
      />
    </label>
  );
}

function validateElicitation(
  schema: NonNullable<Extract<AttentionRequest, { kind: "elicitation" }>["schema"]>,
  content: Record<string, unknown>,
  t: Translate,
): string | null {
  for (const name of schema.required ?? []) {
    const field = schema.properties[name];
    const value = content[name] ?? (field ? elicitationDefault(field) : undefined);
    if (value === undefined || value === "" || (Array.isArray(value) && !value.length)) {
      return t("Заполните обязательное поле «{{field}}»", {
        field: schema.properties[name]?.title ?? name,
      });
    }
  }
  for (const [name, field] of Object.entries(schema.properties)) {
    const value = content[name] ?? elicitationDefault(field);
    if (field.type === "array" && Array.isArray(value)) {
      if (field.minItems !== undefined && value.length < field.minItems)
        return t("Выберите больше значений в поле «{{field}}»", {
          field: field.title ?? name,
        });
      if (field.maxItems !== undefined && value.length > field.maxItems)
        return t("Выберите меньше значений в поле «{{field}}»", {
          field: field.title ?? name,
        });
    }
  }
  return null;
}

function elicitationDefault(field: ElicitationPrimitive): unknown {
  return "default" in field ? field.default : undefined;
}
