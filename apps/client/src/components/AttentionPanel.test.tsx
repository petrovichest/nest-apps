import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AttentionRequest,
  VoiceTranscriptionJob,
  TranscriptionConfigResponse,
} from "@codexnest/protocol";

import { AttentionPanel } from "./AttentionPanel";

const connection = vi.hoisted(() => vi.fn());

vi.mock("../connection", () => ({ useConnection: connection }));

afterEach(() => vi.unstubAllGlobals());

describe("AttentionPanel", () => {
  it.each([false, true])(
    "records several questions and submits (without secure crypto: %s)",
    async (withoutSecureCrypto) => {
      if (withoutSecureCrypto) vi.stubGlobal("crypto", {});
      installMediaRecorder(async () => ({ getTracks: () => [] }) as unknown as MediaStream);
      const request = {
        ...freeformRequest(),
        draftKey: "a".repeat(64),
        clientMessageId: `user-input:${"b".repeat(64)}`,
        questions: [
          freeformRequest().questions[0]!,
          {
            ...freeformRequest().questions[0]!,
            id: "second",
            header: "Отправка",
            question: "Когда отправлять?",
          },
        ],
      };
      const pending: Array<Record<string, unknown>> = [];
      const sendReliable = vi.fn(() => new Promise(() => undefined));
      const queueVoiceRecording = vi.fn((recording) => {
        pending.push({ ...recording, createdAt: Date.now(), lastError: null });
        return new Promise<void>(() => undefined);
      });
      connection.mockReturnValue({
        api: { transcribe: vi.fn() },
        queueVoiceRecording,
        sendReliable,
        pendingQuestionRecordings: pending,
      });
      render(
        <AttentionPanel
          requests={[request]}
          transcriptionConfig={transcriptionConfig}
          transcriptionProvider="local"
        />,
      );
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Написанный ответ" } });
      fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Остановить запись" })).toBeEnabled(),
      );
      expect(screen.getByRole("button", { name: "Далее" })).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Остановить запись" }));
      await waitFor(() => expect(queueVoiceRecording).toHaveBeenCalledOnce());
      expect(screen.getByRole("button", { name: "Далее" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Далее" }));
      fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Остановить запись" })).toBeEnabled(),
      );
      fireEvent.click(screen.getByRole("button", { name: "Остановить запись" }));
      await waitFor(() => expect(queueVoiceRecording).toHaveBeenCalledTimes(2));
      expect(queueVoiceRecording.mock.calls[0]?.[0].id).toEqual(expect.any(String));
      expect(queueVoiceRecording.mock.calls[1]?.[0].id).not.toBe(
        queueVoiceRecording.mock.calls[0]?.[0].id,
      );
      expect(queueVoiceRecording.mock.calls.map(([recording]) => recording.userInput)).toEqual([
        { draftKey: request.draftKey, questionId: "details", order: 1 },
        { draftKey: request.draftKey, questionId: "second", order: 1 },
      ]);
      fireEvent.click(screen.getByRole("button", { name: "Назад" }));
      expect(screen.getByRole("textbox")).toHaveValue("Написанный ответ");
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Исправленный ответ" } });
      fireEvent.click(screen.getByRole("button", { name: "Далее" }));
      fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
      await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
      expect(sendReliable.mock.calls[0]).toEqual([
        "thread",
        expect.objectContaining({
          clientMessageId: request.clientMessageId,
          userInputSubmission: {
            draftKey: request.draftKey,
            draft: expect.objectContaining({ answers: { details: ["Исправленный ответ"] } }),
            recordingIds: pending.map((recording) => recording.id),
          },
        }),
      ]);
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      expect(screen.getByText("Что учесть?")).toBeInTheDocument();
      expect(screen.getByText("Когда отправлять?")).toBeInTheDocument();
      expect(screen.getAllByText("Запись 1")).toHaveLength(2);
    },
  );

  it("retries question answers with the server ID without secure crypto", async () => {
    vi.stubGlobal("crypto", {});
    const request = {
      ...freeformRequest(),
      clientMessageId: `user-input:${"b".repeat(64)}`,
    };
    const sendReliable = vi
      .fn()
      .mockRejectedValueOnce(new Error("Соединение потеряно"))
      .mockResolvedValueOnce("delivered");
    connection.mockReturnValue({ api: {}, sendReliable });
    render(<AttentionPanel requests={[request]} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Ответ" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    expect(await screen.findByText("Соединение потеряно")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));

    await waitFor(() => expect(sendReliable).toHaveBeenCalledTimes(2));
    for (const call of sendReliable.mock.calls) {
      expect(call).toEqual([
        "thread",
        expect.objectContaining({
          clientMessageId: request.clientMessageId,
          replyToUserInput: {
            turnId: "turn",
            itemId: "item",
            answers: { details: ["Ответ"] },
          },
        }),
        expect.any(Function),
      ]);
    }
  });

  it("shows each completed transcript under its recording and keeps questions visible", () => {
    const job: VoiceTranscriptionJob = {
      id: "clip",
      threadId: "thread",
      mode: "draft",
      userInput: { draftKey: "a".repeat(64), questionId: "details", order: 1 },
      status: "completed",
      transcript: "Распознанный текст",
      createdAt: 1,
      startedAt: 2,
      audioDurationMs: 1000,
      estimatedTotalSeconds: 1,
      error: null,
    };
    const request: Extract<AttentionRequest, { kind: "userInput" }> = {
      ...freeformRequest(),
      draftKey: job.userInput!.draftKey,
      draft: {
        answers: { details: ["Распознанный текст"] },
        currentQuestionId: "details",
        revision: 2,
        updatedAt: 2,
        appliedRecordingIds: [job.id],
        recordings: [job],
        submission: { recordingIds: [job.id], clientMessageId: "reply", status: "waiting" },
      },
    };
    connection.mockReturnValue({ api: {} });
    render(<AttentionPanel requests={[request]} />);
    expect(screen.getByText("Что учесть?")).toBeInTheDocument();
    expect(screen.getByText("Запись 1")).toBeInTheDocument();
    expect(screen.getByText("Распознанный текст")).toBeInTheDocument();
    expect(screen.queryByText("Ваш ответ")).not.toBeInTheDocument();
    expect(screen.queryByText("Готово")).not.toBeInTheDocument();
  });

  it.each([undefined, true, false])(
    "keeps countdowns only for blocking requests (%s)",
    (isBlocking) => {
      connection.mockReturnValue({ api: { respond: vi.fn() } });
      render(
        <AttentionPanel
          requests={[
            {
              ...multiQuestionRequest(),
              isBlocking,
              createdAt: Date.now(),
              autoResolutionMs: 60_000,
            },
          ]}
        />,
      );
      if (isBlocking === false) {
        expect(screen.queryByText(/Автовыбор через/)).not.toBeInTheDocument();
        expect(screen.getByText("Можно ответить, пока Codex работает")).toBeInTheDocument();
      } else {
        expect(screen.getByText(/Автовыбор через/)).toBeInTheDocument();
        expect(screen.getByText("Требуется внимание")).toBeInTheDocument();
      }
    },
  );

  it("responds to approvals through the existing API", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    connection.mockReturnValue({ api: { respond } });
    render(
      <AttentionPanel
        requests={[
          {
            id: "attention",
            threadId: "thread",
            turnId: "turn",
            itemId: "item",
            createdAt: 1,
            kind: "commandApproval",
            command: "npm test",
            cwd: "/work",
            reason: "Нужно проверить изменения",
            networkHost: null,
            canAcceptForSession: true,
            proposedPolicyChanges: [],
          },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Разрешить один раз" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledWith("attention", {
        kind: "approval",
        decision: "accept",
      }),
    );
  });

  it("shows user-input questions one at a time and submits all answers at the end", async () => {
    const sendReliable = vi.fn().mockResolvedValue("pending");
    connection.mockReturnValue({ api: { respond: vi.fn() }, sendReliable });
    render(
      <AttentionPanel
        requests={[
          {
            id: "questions",
            threadId: "thread",
            turnId: "turn",
            itemId: "item",
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            questions: [
              {
                id: "storage",
                header: "Хранение",
                question: "Где хранить вложения?",
                isOther: true,
                isSecret: false,
                options: [
                  { label: "На сервере", description: "Единое хранилище." },
                  { label: "В проекте", description: "Только локальные файлы." },
                ],
              },
              {
                id: "source",
                header: "Источники",
                question: "Как выбирать изображение?",
                isOther: false,
                isSecret: false,
                options: [
                  { label: "Камера", description: "Сделать новый снимок." },
                  { label: "Галерея", description: "Выбрать готовый файл." },
                ],
              },
            ],
          },
        ]}
      />,
    );

    expect(screen.getByText("Вопрос 1 из 2")).toBeInTheDocument();
    expect(screen.getByText("Где хранить вложения?")).toBeInTheDocument();
    expect(screen.queryByText("Как выбирать изображение?")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Далее" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Вопрос 1 из 2: Хранение/ })).toHaveAttribute(
      "aria-current",
      "step",
    );

    fireEvent.click(screen.getByRole("radio", { name: /На сервере/ }));
    fireEvent.click(screen.getByRole("button", { name: "Далее" }));

    expect(screen.getByText("Вопрос 2 из 2")).toBeInTheDocument();
    expect(screen.queryByText("Где хранить вложения?")).not.toBeInTheDocument();
    expect(screen.getByText("Как выбирать изображение?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Отправить ответы" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Назад" })).toBeEnabled();
    expect(sendReliable).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("radio", { name: /Галерея/ }));
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));

    await waitFor(() =>
      expect(sendReliable).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          clientMessageId: expect.stringMatching(/^user-input:[a-f0-9]{64}$/u),
          replyToUserInput: {
            turnId: "turn",
            itemId: "item",
            answers: { storage: ["На сервере"], source: ["Галерея"] },
          },
        }),
        expect.any(Function),
      ),
    );
  });

  it("supports direct unanswered navigation, clearing, and an empty final submit", async () => {
    const sendReliable = vi.fn().mockResolvedValue("pending");
    const updateUserInputDraft = vi.fn();
    connection.mockReturnValue({
      api: { respond: vi.fn() },
      sendReliable,
      updateUserInputDraft,
      clearUserInputDraft: vi.fn(),
    });
    render(<AttentionPanel requests={[multiQuestionRequest()]} />);

    fireEvent.click(screen.getByRole("button", { name: /Вопрос 3 из 3: Итог/ }));
    expect(screen.getByText("Что отправить?")).toBeInTheDocument();
    expect(updateUserInputDraft).toHaveBeenLastCalledWith(
      "questions",
      { answers: {}, currentQuestionId: "final" },
      "immediate",
    );

    fireEvent.click(screen.getByRole("button", { name: /Вопрос 1 из 3: Режим/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Быстро/ }));
    expect(screen.getByRole("button", { name: "Очистить ответ" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Очистить ответ" }));
    expect(screen.queryByRole("button", { name: "Очистить ответ" })).toBeNull();
    expect(updateUserInputDraft).toHaveBeenLastCalledWith(
      "questions",
      { answers: {}, currentQuestionId: "mode" },
      "immediate",
    );
    fireEvent.click(screen.getByRole("button", { name: /Вопрос 2 из 3: Детали/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "   " },
    });
    expect(screen.queryByRole("button", { name: "Очистить ответ" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Вопрос 3 из 3: Итог/ }));
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    await waitFor(() =>
      expect(sendReliable).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          clientMessageId: expect.stringMatching(/^user-input:[a-f0-9]{64}$/u),
          replyToUserInput: { turnId: "turn", itemId: "item", answers: {} },
        }),
        expect.any(Function),
      ),
    );
  });

  it("debounces freeform persistence mode and blocks navigation while speech is requesting", async () => {
    installMediaRecorder(() => new Promise<MediaStream>(() => undefined));
    const updateUserInputDraft = vi.fn();
    connection.mockReturnValue({
      api: { respond: vi.fn(), transcribe: vi.fn() },
      updateUserInputDraft,
    });
    render(
      <AttentionPanel
        requests={[multiQuestionRequest()]}
        transcriptionConfig={transcriptionConfig}
        transcriptionProvider="local"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Вопрос 2 из 3: Детали/ }));
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "Текст" },
    });
    expect(updateUserInputDraft).toHaveBeenLastCalledWith(
      "questions",
      { answers: { details: ["Текст"] }, currentQuestionId: "details" },
      "debounced",
    );

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    expect(screen.getByRole("button", { name: "Назад" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Далее" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Очистить ответ" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Вопрос 1 из 3/ })).toBeDisabled();
  });

  it("replaces clean answers and jumps when a newer provider draft arrives", async () => {
    const request = multiQuestionRequest();
    const providerDraft = (answers: Record<string, string[]>, currentQuestionId: string) => ({
      answers,
      currentQuestionId,
      serverRevision: 1,
      localVersion: 0,
      savedVersion: 0,
      saving: false,
      error: null,
    });
    connection.mockReturnValue({
      api: { respond: vi.fn() },
      state: { userInputDrafts: { questions: providerDraft({ mode: ["Быстро"] }, "mode") } },
    });
    const view = render(<AttentionPanel requests={[request]} />);
    expect(screen.getByText("Как работать?")).toBeInTheDocument();

    connection.mockReturnValue({
      api: { respond: vi.fn() },
      state: { userInputDrafts: { questions: providerDraft({ final: ["Всё"] }, "final") } },
    });
    view.rerender(<AttentionPanel requests={[request]} />);
    expect(await screen.findByText("Что отправить?")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Всё/ })).toBeChecked();
    expect(screen.getByRole("button", { name: /Вопрос 1 из 3/ })).not.toHaveClass("answered");
  });

  it("records a freeform answer, inserts the transcript at the cursor, and waits for submit", async () => {
    const track = { stop: vi.fn() };
    installMediaRecorder(async () => ({ getTracks: () => [track] }) as unknown as MediaStream);
    const sendReliable = vi.fn().mockResolvedValue("pending");
    const updatedTimingEstimate = {
      sampleCount: 6,
      estimatedFixedProcessingMs: 1_500,
      estimatedProcessingMsPerAudioSecond: 3_000,
    };
    let resolveTranscription:
      | ((response: { text: string; timingEstimate: typeof updatedTimingEstimate }) => void)
      | undefined;
    const transcribe = vi.fn(
      () =>
        new Promise<{ text: string; timingEstimate: typeof updatedTimingEstimate }>((resolve) => {
          resolveTranscription = resolve;
        }),
    );
    const timingChanged = vi.fn();
    connection.mockReturnValue({ sendReliable, api: { transcribe } });
    render(
      <AttentionPanel
        requests={[
          {
            id: "questions",
            threadId: "thread",
            turnId: "turn",
            itemId: "item",
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            questions: [
              {
                id: "details",
                header: "Детали",
                question: "Что учесть?",
                isOther: true,
                isSecret: false,
                options: [{ label: "Ничего", description: "Оставить как есть." }],
              },
            ],
          },
        ]}
        transcriptionConfig={{
          ...transcriptionConfig,
          timingEstimate: {
            sampleCount: 5,
            estimatedFixedProcessingMs: 2_000,
            estimatedProcessingMsPerAudioSecond: 0,
          },
        }}
        transcriptionProvider="local"
        onTranscriptionTimingEstimateChange={timingChanged}
      />,
    );

    const input = screen.getByRole("textbox", { name: "Свой ответ" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Начало конец" } });
    input.focus();
    input.setSelectionRange(7, 7);
    fireEvent.select(input);

    const start = screen.getByRole("button", { name: "Начать запись" });
    fireEvent.pointerDown(start);
    fireEvent.click(start);
    const stop = await screen.findByRole("button", { name: "Остановить запись" });
    expect(input).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Отправить ответы" })).toBeDisabled();

    fireEvent.click(stop);
    expect(await screen.findByRole("button", { name: "Распознаём запись" })).toHaveTextContent(
      "≈2",
    );
    await act(async () =>
      resolveTranscription?.({
        text: "голос",
        timingEstimate: updatedTimingEstimate,
      }),
    );
    await waitFor(() => expect(input).toHaveValue("Начало голос конец"));
    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ type: "audio/webm;codecs=opus" }),
      expect.any(Number),
    );
    expect(sendReliable).not.toHaveBeenCalled();
    expect(timingChanged).toHaveBeenCalledWith(updatedTimingEstimate);
    expect(track.stop).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    await waitFor(() =>
      expect(sendReliable).toHaveBeenCalledWith(
        "thread",
        expect.objectContaining({
          clientMessageId: expect.stringMatching(/^user-input:[a-f0-9]{64}$/u),
          replyToUserInput: {
            turnId: "turn",
            itemId: "item",
            answers: { details: ["Начало голос конец"] },
          },
        }),
        expect.any(Function),
      ),
    );
  });

  it("offers voice only for freeform answers, including secret questions", () => {
    installMediaRecorder(async () => ({ getTracks: () => [] }) as unknown as MediaStream);
    const respond = vi.fn().mockResolvedValue(undefined);
    connection.mockReturnValue({ api: { respond, transcribe: vi.fn() } });
    render(
      <AttentionPanel
        requests={[
          {
            id: "questions",
            threadId: "thread",
            turnId: "turn",
            itemId: "item",
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            questions: [
              {
                id: "choice",
                header: "Режим",
                question: "Какой режим?",
                isOther: false,
                isSecret: false,
                options: [{ label: "Обычный", description: "Без дополнений." }],
              },
              {
                id: "token",
                header: "Токен",
                question: "Какой токен?",
                isOther: true,
                isSecret: true,
                options: null,
              },
            ],
          },
        ]}
        transcriptionConfig={transcriptionConfig}
        transcriptionProvider="local"
      />,
    );

    expect(screen.queryByRole("button", { name: "Начать запись" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /Обычный/ }));
    fireEvent.click(screen.getByRole("button", { name: "Далее" }));

    const secret = screen.getByLabelText("Свой ответ");
    expect(secret).toHaveAttribute("type", "password");
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeInTheDocument();
  });

  it.each([true, false])(
    "uses seconds for question recording and transcription (estimate: %s)",
    async (estimated) => {
      vi.useFakeTimers();
      const track = { stop: vi.fn() };
      installMediaRecorder(async () => ({ getTracks: () => [track] }) as unknown as MediaStream);
      const transcribe = vi.fn(() => new Promise(() => undefined));
      connection.mockReturnValue({ api: { respond: vi.fn(), transcribe } });
      const view = render(
        <AttentionPanel
          requests={[freeformRequest()]}
          transcriptionConfig={{
            ...transcriptionConfig,
            timingEstimate: estimated
              ? {
                  sampleCount: 1,
                  estimatedFixedProcessingMs: 8000,
                  estimatedProcessingMsPerAudioSecond: 0,
                }
              : {
                  sampleCount: 0,
                  estimatedFixedProcessingMs: null,
                  estimatedProcessingMsPerAudioSecond: null,
                },
          }}
          transcriptionProvider="local"
        />,
      );
      try {
        const input = screen.getByRole("textbox", { name: "Свой ответ" });
        fireEvent.change(input, { target: { value: "Сохранить ответ" } });
        await act(async () =>
          fireEvent.click(screen.getByRole("button", { name: "Начать запись" })),
        );
        const recording = screen.getByRole("button", { name: "Остановить запись" });
        let elapsed = 0;
        for (const seconds of [5, 59, 60, 99, 100, 125]) {
          await act(async () => vi.advanceTimersByTime((seconds - elapsed) * 1000));
          expect(recording).toHaveTextContent(new RegExp(`^${seconds}$`));
          elapsed = seconds;
        }
        fireEvent.click(recording);
        const processing = screen.getByRole("button", { name: "Распознаём запись" });
        expect(processing).toHaveTextContent(estimated ? /^≈8$/ : /^0$/);
        await act(async () => vi.advanceTimersByTime(11000));
        expect(processing).toHaveTextContent(estimated ? /^\+3$/ : /^11$/);
        expect(input).toHaveValue("Сохранить ответ");
        expect(track.stop).toHaveBeenCalledOnce();
      } finally {
        view.unmount();
        vi.useRealTimers();
      }
    },
  );

  it("cancels an active answer recording without changing the answer", async () => {
    const track = { stop: vi.fn() };
    installMediaRecorder(async () => ({ getTracks: () => [track] }) as unknown as MediaStream);
    const transcribe = vi.fn();
    connection.mockReturnValue({
      api: { respond: vi.fn().mockResolvedValue(undefined), transcribe },
    });
    render(
      <AttentionPanel
        requests={[freeformRequest()]}
        transcriptionConfig={transcriptionConfig}
        transcriptionProvider="local"
      />,
    );
    const input = screen.getByRole("textbox", { name: "Свой ответ" });
    fireEvent.change(input, { target: { value: "Не менять" } });

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await screen.findByRole("button", { name: "Остановить запись" });
    fireEvent.click(screen.getByRole("button", { name: "Отменить запись" }));

    await screen.findByRole("button", { name: "Начать запись" });
    expect(input).toHaveValue("Не менять");
    expect(transcribe).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("preserves the answer and recovers after transcription errors", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    connection.mockReturnValue({
      api: {
        respond: vi.fn().mockResolvedValue(undefined),
        transcribe: vi.fn().mockRejectedValue(new Error("STT недоступен")),
      },
    });
    render(
      <AttentionPanel
        requests={[freeformRequest()]}
        transcriptionConfig={transcriptionConfig}
        transcriptionProvider="local"
      />,
    );
    const input = screen.getByRole("textbox", { name: "Свой ответ" });
    fireEvent.change(input, { target: { value: "Сохранить" } });

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("STT недоступен");
    expect(input).toHaveValue("Сохранить");
    expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled();
  });

  it("disables voice when STT is not configured and releases the microphone on unmount", async () => {
    connection.mockReturnValue({
      api: { respond: vi.fn().mockResolvedValue(undefined), transcribe: vi.fn() },
    });
    const disabled = render(
      <AttentionPanel
        requests={[freeformRequest()]}
        transcriptionConfig={{ ...transcriptionConfig, providers: [], provider: null }}
      />,
    );
    expect(screen.getByRole("button", { name: "Распознавание речи не настроено" })).toBeDisabled();
    disabled.unmount();

    const track = { stop: vi.fn() };
    installMediaRecorder(async () => ({ getTracks: () => [track] }) as unknown as MediaStream);
    const active = render(
      <AttentionPanel
        requests={[freeformRequest()]}
        transcriptionConfig={transcriptionConfig}
        transcriptionProvider="local"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await screen.findByRole("button", { name: "Остановить запись" });
    active.unmount();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("keeps radio selection and freeform text independent for allowOtherWithSelection and supports toggling radio off", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    connection.mockReturnValue({ api: { respond } });
    render(
      <AttentionPanel
        requests={[
          {
            id: "gemini-style",
            threadId: "thread",
            turnId: null,
            itemId: null,
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            questions: [
              {
                id: "q1",
                header: "",
                question: "Какую политику выбрать?",
                isOther: true,
                isSecret: false,
                allowOtherWithSelection: true,
                options: [
                  { label: "Текущую", description: "" },
                  { label: "Общую", description: "" },
                ],
              },
            ],
          },
        ]}
      />,
    );

    const current = screen.getByRole("radio", { name: "Текущую" });
    const shared = screen.getByRole("radio", { name: "Общую" });
    const input = screen.getByRole("textbox", { name: "Свой ответ" });

    fireEvent.click(current);
    expect(current).toBeChecked();
    expect(screen.getByRole("button", { name: "Очистить ответ" })).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "  Только для новых отчётов  " } });
    expect(current).toBeChecked();
    expect(input).toHaveValue("  Только для новых отчётов  ");

    fireEvent.click(shared);
    expect(shared).toBeChecked();
    expect(current).not.toBeChecked();
    expect(input).toHaveValue("  Только для новых отчётов  ");

    // Clicking the already-selected radio clears only the radio choice, preserving text.
    fireEvent.click(shared);
    expect(shared).not.toBeChecked();
    expect(input).toHaveValue("  Только для новых отчётов  ");
    expect(screen.getByRole("button", { name: "Очистить ответ" })).toBeInTheDocument();

    // Selecting again and pressing Space on the checked radio also deselects without losing text.
    fireEvent.click(current);
    expect(current).toBeChecked();
    fireEvent.keyDown(current, { key: " " });
    expect(current).not.toBeChecked();
    expect(input).toHaveValue("  Только для новых отчётов  ");

    fireEvent.click(shared);
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("gemini-style", {
        kind: "userInput",
        answers: { q1: ["Общую"] },
        otherAnswers: { q1: "  Только для новых отчётов  " },
      }),
    );
  });

  it("preserves the selected radio during synchronous voice transcription when allowOtherWithSelection is enabled", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const respond = vi.fn().mockResolvedValue(undefined);
    const transcribe = vi.fn().mockResolvedValue({
      text: "Проверить лимиты",
      timingEstimate: transcriptionConfig.timingEstimate,
    });
    connection.mockReturnValue({ api: { respond, transcribe } });
    render(
      <AttentionPanel
        requests={[
          {
            id: "voice-combined",
            threadId: "thread",
            turnId: null,
            itemId: null,
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            questions: [
              {
                id: "q1",
                header: "",
                question: "Какую политику выбрать?",
                isOther: true,
                isSecret: false,
                allowOtherWithSelection: true,
                options: [
                  { label: "Текущую", description: "" },
                  { label: "Общую", description: "" },
                ],
              },
            ],
          },
        ]}
        transcriptionConfig={transcriptionConfig}
        transcriptionProvider="local"
      />,
    );

    const shared = screen.getByRole("radio", { name: "Общую" });
    fireEvent.click(shared);
    expect(shared).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    const input = screen.getByRole("textbox", { name: "Свой ответ" });
    await waitFor(() => expect(input).toHaveValue("Проверить лимиты"));
    expect(shared).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("voice-combined", {
        kind: "userInput",
        answers: { q1: ["Общую"] },
        otherAnswers: { q1: "Проверить лимиты" },
      }),
    );
  });

  it("enforces required and otherRequired fields with accessible alerts and jumps to the first missing step on submit", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    connection.mockReturnValue({ api: { respond } });
    render(
      <AttentionPanel
        requests={[
          {
            id: "required-questions",
            threadId: "thread",
            turnId: null,
            itemId: null,
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            questions: [
              {
                id: "q1",
                header: "",
                question: "Выберите режим",
                isOther: true,
                isSecret: false,
                allowOtherWithSelection: true,
                required: true,
                otherRequired: true,
                options: [{ label: "Общая", description: "" }],
              },
              {
                id: "q2",
                header: "",
                question: "Укажите комментарий",
                isOther: true,
                isSecret: false,
                required: true,
                options: null,
              },
            ],
          },
        ]}
      />,
    );

    // Entering only freeform text still fails required option validation.
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "Дополнение" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Далее" }));
    const optionAlert = screen.getByRole("alert");
    expect(optionAlert).toHaveTextContent("Выберите вариант ответа.");
    expect(screen.getByRole("radio", { name: "Общая" })).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("group")).toHaveAttribute("aria-describedby", optionAlert.id);

    // Selecting the option clears the error; clearing freeform triggers otherRequired validation.
    fireEvent.click(screen.getByRole("radio", { name: "Общая" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Далее" }));
    const otherAlert = screen.getByRole("alert");
    expect(otherAlert).toHaveTextContent("Введите ответ.");
    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveAttribute(
      "aria-describedby",
      otherAlert.id,
    );

    // Navigating directly to step 2 clears validation; submitting jumps back to step 1.
    fireEvent.click(screen.getByRole("button", { name: /Вопрос 2 из 2/ }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    expect(screen.getByText("Вопрос 1 из 2")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Введите ответ.");
    expect(respond).not.toHaveBeenCalled();

    // Completing step 1 advances to step 2; whitespace-only freeform blocks step 2.
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "Пояснение" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Далее" }));
    expect(screen.getByText("Вопрос 2 из 2")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Введите ответ.");
    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveAttribute(
      "aria-invalid",
      "true",
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Свой ответ" }), {
      target: { value: "Готово" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("required-questions", {
        kind: "userInput",
        answers: { q1: ["Общая"], q2: ["Готово"] },
        otherAnswers: { q1: "Пояснение" },
      }),
    );
  });

  it("keeps otherAnswers separate when typed text exactly matches an option label (with/without radio and otherRequired)", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    const updateUserInputDraft = vi.fn();
    connection.mockReturnValue({ api: { respond }, updateUserInputDraft });
    const request: Extract<AttentionRequest, { kind: "userInput" }> = {
      id: "option-collision",
      threadId: "thread",
      turnId: null,
      itemId: null,
      createdAt: 1,
      kind: "userInput",
      autoResolutionMs: null,
      questions: [
        {
          id: "q1",
          header: "",
          question: "Подтвердить?",
          isOther: true,
          isSecret: false,
          allowOtherWithSelection: true,
          required: true,
          otherRequired: true,
          options: [
            { label: "Да", description: "" },
            { label: "Нет", description: "" },
          ],
        },
        {
          id: "q2",
          header: "",
          question: "Дополнительный шаг",
          isOther: true,
          isSecret: false,
          allowOtherWithSelection: true,
          options: [
            { label: "Да", description: "" },
            { label: "Нет", description: "" },
          ],
        },
      ],
    };

    render(<AttentionPanel requests={[request]} />);
    const yesRadio = screen.getByRole("radio", { name: "Да" });
    const noRadio = screen.getByRole("radio", { name: "Нет" });
    const input = screen.getByRole("textbox", { name: "Свой ответ" });

    // Typing "Да" without selecting a radio must NOT check the radio or clear the textarea.
    fireEvent.change(input, { target: { value: "Да" } });
    expect(input).toHaveValue("Да");
    expect(yesRadio).not.toBeChecked();
    expect(noRadio).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Очистить ответ" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Вопрос 1 из 2/ })).toHaveClass("answered");
    expect(updateUserInputDraft).toHaveBeenLastCalledWith(
      "option-collision",
      { answers: {}, otherAnswers: { q1: "Да" }, currentQuestionId: "q1" },
      "debounced",
    );

    // Still fails required option validation because no radio is selected.
    fireEvent.click(screen.getByRole("button", { name: "Далее" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Выберите вариант ответа.");
    expect(input).toHaveValue("Да");

    // Selecting a different radio ("Нет") satisfies both required and otherRequired even though text === "Да".
    fireEvent.click(noRadio);
    expect(noRadio).toBeChecked();
    expect(yesRadio).not.toBeChecked();
    expect(input).toHaveValue("Да");
    expect(updateUserInputDraft).toHaveBeenLastCalledWith(
      "option-collision",
      { answers: { q1: ["Нет"] }, otherAnswers: { q1: "Да" }, currentQuestionId: "q1" },
      "immediate",
    );

    // Selecting the SAME radio ("Да") also preserves "Да" in textarea and satisfies otherRequired.
    fireEvent.click(yesRadio);
    expect(yesRadio).toBeChecked();
    expect(input).toHaveValue("Да");

    fireEvent.click(screen.getByRole("button", { name: "Далее" }));
    expect(screen.getByText("Вопрос 2 из 2")).toBeInTheDocument();

    // On optional q2, entering only "Нет" in Other leaves radios unchecked and submits in otherAnswers.
    const q2Input = screen.getByRole("textbox", { name: "Свой ответ" });
    fireEvent.change(q2Input, { target: { value: "Нет" } });
    expect(q2Input).toHaveValue("Нет");
    expect(screen.getByRole("radio", { name: "Нет" })).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("option-collision", {
        kind: "userInput",
        answers: { q1: ["Да"] },
        otherAnswers: { q1: "Да", q2: "Нет" },
      }),
    );

    // Clearing removes both selected option and otherAnswers.
    fireEvent.click(screen.getByRole("button", { name: "Назад" }));
    fireEvent.click(screen.getByRole("button", { name: "Очистить ответ" }));
    expect(screen.getByRole("radio", { name: "Да" })).not.toBeChecked();
    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue("");
    expect(updateUserInputDraft).toHaveBeenLastCalledWith(
      "option-collision",
      { answers: {}, otherAnswers: { q2: "Нет" }, currentQuestionId: "q1" },
      "immediate",
    );
  });

  it("keeps option label collisions separate during synchronous voice dictation", async () => {
    installMediaRecorder(
      async () => ({ getTracks: () => [{ stop: vi.fn() }] }) as unknown as MediaStream,
    );
    const respond = vi.fn().mockResolvedValue(undefined);
    const transcribe = vi.fn().mockResolvedValue({
      text: "Да",
      timingEstimate: transcriptionConfig.timingEstimate,
    });
    connection.mockReturnValue({ api: { respond, transcribe } });
    render(
      <AttentionPanel
        requests={[
          {
            id: "voice-collision",
            threadId: "thread",
            turnId: null,
            itemId: null,
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            questions: [
              {
                id: "q1",
                header: "",
                question: "Подтвердить?",
                isOther: true,
                isSecret: false,
                allowOtherWithSelection: true,
                options: [
                  { label: "Да", description: "" },
                  { label: "Нет", description: "" },
                ],
              },
            ],
          },
        ]}
        transcriptionConfig={transcriptionConfig}
        transcriptionProvider="local"
      />,
    );

    const noRadio = screen.getByRole("radio", { name: "Нет" });
    fireEvent.click(noRadio);
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));

    const input = screen.getByRole("textbox", { name: "Свой ответ" });
    await waitFor(() => expect(input).toHaveValue("Да"));
    expect(noRadio).toBeChecked();
    expect(screen.getByRole("radio", { name: "Да" })).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("voice-collision", {
        kind: "userInput",
        answers: { q1: ["Нет"] },
        otherAnswers: { q1: "Да" },
      }),
    );
  });

  it("keeps multiSelect freeform independent while editing and merges into answers without otherAnswers when allowOtherWithSelection is false", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    connection.mockReturnValue({ api: { respond } });
    render(
      <AttentionPanel
        requests={[
          {
            id: "claude-multi",
            threadId: "thread",
            turnId: null,
            itemId: null,
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            questions: [
              {
                id: "q1",
                header: "Проверки",
                question: "Что включить?",
                isOther: true,
                isSecret: false,
                multiSelect: true,
                options: [
                  { label: "Да", description: "" },
                  { label: "Нет", description: "" },
                ],
              },
            ],
          },
        ]}
      />,
    );

    const yesBox = screen.getByRole("checkbox", { name: "Да" });
    const noBox = screen.getByRole("checkbox", { name: "Нет" });
    const input = screen.getByRole("textbox", { name: "Свой ответ" });

    fireEvent.change(input, { target: { value: "Да" } });
    expect(input).toHaveValue("Да");
    expect(yesBox).not.toBeChecked();

    fireEvent.click(noBox);
    fireEvent.click(yesBox);
    expect(yesBox).toBeChecked();
    expect(noBox).toBeChecked();
    expect(input).toHaveValue("Да");

    fireEvent.click(yesBox);
    expect(yesBox).not.toBeChecked();
    expect(noBox).toBeChecked();
    expect(input).toHaveValue("Да");

    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("claude-multi", {
        kind: "userInput",
        answers: { q1: ["Нет", "Да"] },
      }),
    );
    expect("otherAnswers" in (respond.mock.calls[0]?.[1] as object)).toBe(false);
  });

  it("hydrates drafts with explicit otherAnswers and migrates legacy drafts without otherAnswers", async () => {
    const respond = vi.fn().mockResolvedValue(undefined);
    connection.mockReturnValue({ api: { respond } });
    const baseQuestion = {
      id: "q1",
      header: "",
      question: "Подтвердить?",
      isOther: true,
      isSecret: false,
      allowOtherWithSelection: true,
      options: [
        { label: "Да", description: "" },
        { label: "Нет", description: "" },
      ],
    };

    const view = render(
      <AttentionPanel
        requests={[
          {
            id: "draft-explicit",
            threadId: "thread",
            turnId: null,
            itemId: null,
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            draft: {
              answers: { q1: ["Нет"] },
              otherAnswers: { q1: "Да" },
              currentQuestionId: "q1",
              revision: 1,
              updatedAt: 1,
            },
            questions: [baseQuestion],
          },
        ]}
      />,
    );

    expect(screen.getByRole("radio", { name: "Нет" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Да" })).not.toBeChecked();
    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue("Да");

    view.unmount();

    render(
      <AttentionPanel
        requests={[
          {
            id: "draft-legacy",
            threadId: "thread",
            turnId: null,
            itemId: null,
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            draft: {
              answers: { q1: ["Нет", "Старый комментарий"] },
              currentQuestionId: "q1",
              revision: 1,
              updatedAt: 1,
            },
            questions: [baseQuestion],
          },
        ]}
      />,
    );

    expect(screen.getByRole("radio", { name: "Нет" })).toBeChecked();
    expect(screen.getByRole("textbox", { name: "Свой ответ" })).toHaveValue("Старый комментарий");

    fireEvent.click(screen.getByRole("button", { name: "Отправить ответы" }));
    await waitFor(() =>
      expect(respond).toHaveBeenCalledExactlyOnceWith("draft-legacy", {
        kind: "userInput",
        answers: { q1: ["Нет"] },
        otherAnswers: { q1: "Старый комментарий" },
      }),
    );
  });

  it("omits empty legend space and empty option descriptions cleanly", () => {
    connection.mockReturnValue({ api: { respond: vi.fn() } });
    const { container } = render(
      <AttentionPanel
        requests={[
          {
            id: "empty-meta",
            threadId: "thread",
            turnId: "turn",
            itemId: "item",
            createdAt: 1,
            kind: "userInput",
            autoResolutionMs: null,
            questions: [
              {
                id: "q1",
                header: "",
                question: "Какой вариант выбрать?",
                isOther: false,
                isSecret: false,
                options: [
                  { label: "Без описания", description: "" },
                  { label: "С описанием", description: "Короткое пояснение" },
                ],
              },
            ],
          },
        ]}
      />,
    );

    const legend = container.querySelector("fieldset > legend");
    expect(legend).toHaveClass("sr-only");
    expect(legend).toHaveTextContent("Какой вариант выбрать?");
    expect(container.querySelector("fieldset > p")).toHaveTextContent("Какой вариант выбрать?");
    expect(
      screen.getByRole("button", { name: "Вопрос 1 из 1: Какой вариант выбрать?, без ответа" }),
    ).toBeInTheDocument();
    expect(container.querySelectorAll(".check small")).toHaveLength(1);
    expect(container.querySelector(".check small")).toHaveTextContent("Короткое пояснение");
  });

  it("streams realtime speech directly into the freeform answer and finalizes on stop", async () => {
    const sockets: Array<{
      sent: Array<string | ArrayBuffer>;
      open(): void;
      receiveJson(payload: unknown): void;
    }> = [];
    class FakeWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeWebSocket.CONNECTING;
      binaryType = "blob";
      sent: Array<string | ArrayBuffer> = [];
      constructor(readonly url: string) {
        super();
        sockets.push(this);
      }
      send(data: string | ArrayBuffer) {
        this.sent.push(data);
      }
      open() {
        this.readyState = FakeWebSocket.OPEN;
        this.dispatchEvent(new Event("open"));
      }
      receiveJson(payload: unknown) {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
      }
      close() {
        this.readyState = FakeWebSocket.CLOSED;
      }
    }
    class FakeAudioContext {
      sampleRate = 16_000;
      state: AudioContextState = "running";
      destination = {};
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }));
      createScriptProcessor = vi.fn(() => ({
        onaudioprocess: null,
        connect: vi.fn(),
        disconnect: vi.fn(),
      }));
    }
    const track = { stop: vi.fn() };
    vi.stubGlobal("MediaRecorder", undefined);
    vi.stubGlobal("AudioWorkletNode", undefined);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("AudioContext", FakeAudioContext);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi
          .fn()
          .mockResolvedValue({ getTracks: () => [track] } as unknown as MediaStream),
      },
    });

    const transcribe = vi.fn();
    const queueVoiceRecording = vi.fn();
    connection.mockReturnValue({
      api: {
        settings: { baseUrl: "http://127.0.0.1:4310", token: "tok" },
        transcriptionStreamUrl: () => "ws://127.0.0.1:4310/api/v1/transcriptions/stream",
        respond: vi.fn().mockResolvedValue(undefined),
        transcribe,
      },
      queueVoiceRecording,
    });

    render(
      <AttentionPanel
        requests={[freeformRequest()]}
        transcriptionConfig={{ ...transcriptionConfig, inputMode: "realtime" }}
        transcriptionProvider="local"
      />,
    );

    const input = screen.getByLabelText("Свой ответ");
    fireEvent.change(input, { target: { value: "Ответ:" } });
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    await waitFor(() => expect(sockets).toHaveLength(1));
    act(() => {
      sockets[0]!.open();
      sockets[0]!.receiveJson({ type: "ready" });
    });

    const stop = await screen.findByRole("button", { name: "Остановить запись" });
    act(() => {
      sockets[0]!.receiveJson({ type: "interim", committed: "", interim: "всё хорошо" });
    });
    expect(input).toHaveValue("Ответ: всё хорошо");

    fireEvent.click(stop);
    act(() => {
      sockets[0]!.receiveJson({ type: "done", committed: "всё отлично", interim: "" });
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Начать запись" })).toBeEnabled(),
    );
    expect(input).toHaveValue("Ответ: всё отлично");
    expect(transcribe).not.toHaveBeenCalled();
    expect(queueVoiceRecording).not.toHaveBeenCalled();
    expect(track.stop).toHaveBeenCalledOnce();
  });
});

const transcriptionConfig: TranscriptionConfigResponse = {
  providers: ["local"],
  provider: "local",
  localUrl: "http://127.0.0.1:8178/inference",
  inputMode: "record",
  vocabulary: "",
  openAiApiKeyConfigured: false,
  openAiModel: "gpt-4o-transcribe",
  language: "ru",
  refineLocal: false,
  refinementModel: "gpt-5.6-luna",
  maxRecordingSeconds: 300,
  maxUploadBytes: 24 * 1024 * 1024,
  timingEstimate: {
    sampleCount: 0,
    estimatedFixedProcessingMs: null,
    estimatedProcessingMsPerAudioSecond: null,
  },
};

function freeformRequest() {
  return {
    id: "questions",
    threadId: "thread",
    turnId: "turn",
    itemId: "item",
    createdAt: 1,
    kind: "userInput" as const,
    autoResolutionMs: null,
    questions: [
      {
        id: "details",
        header: "Детали",
        question: "Что учесть?",
        isOther: true,
        isSecret: false,
        options: null,
      },
    ],
  };
}

function multiQuestionRequest() {
  return {
    id: "questions",
    threadId: "thread",
    turnId: "turn",
    itemId: "item",
    createdAt: 1,
    kind: "userInput" as const,
    autoResolutionMs: null,
    questions: [
      {
        id: "mode",
        header: "Режим",
        question: "Как работать?",
        isOther: false,
        isSecret: false,
        options: [{ label: "Быстро", description: "Без задержек." }],
      },
      {
        id: "details",
        header: "Детали",
        question: "Что учесть?",
        isOther: true,
        isSecret: false,
        options: null,
      },
      {
        id: "final",
        header: "Итог",
        question: "Что отправить?",
        isOther: false,
        isSecret: false,
        options: [{ label: "Всё", description: "Отправить всё." }],
      },
    ],
  };
}

function installMediaRecorder(getUserMedia: () => Promise<MediaStream>) {
  class FakeMediaRecorder extends EventTarget {
    static isTypeSupported = vi.fn(() => true);
    readonly mimeType: string;
    state: RecordingState = "inactive";

    constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
      super();
      this.mimeType = options?.mimeType ?? "audio/webm";
    }

    start() {
      this.state = "recording";
    }

    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      const data = new Blob(["audio"], { type: this.mimeType });
      const dataEvent = new Event("dataavailable") as BlobEvent;
      Object.defineProperty(dataEvent, "data", { value: data });
      this.dispatchEvent(dataEvent);
      this.dispatchEvent(new Event("stop"));
    }
  }

  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(getUserMedia) },
  });
}
