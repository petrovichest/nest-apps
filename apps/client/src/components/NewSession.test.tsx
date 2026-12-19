import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router";

import type {
  ModelOption,
  Project,
  ThreadDraft,
  ThreadSummary,
  TranscriptionConfigResponse,
  WorkerCatalogue,
  WorkerProfile,
} from "@codexnest/protocol";
import { WORKER_ARCHITECT_ID } from "@codexnest/protocol";

import { ApiClientError } from "../api";
import { mergeProjectDraft } from "@codexnest/protocol";
import type { LocalNewSessionDraft } from "../offline-store";
import { clientReducer, initialState, type ClientAction, type ClientState } from "../state";
import { NewSession } from "./NewSession";

const connection = vi.hoisted(() => vi.fn());
const drafts = vi.hoisted(() => ({
  delete: vi.fn().mockResolvedValue(undefined),
  deleteLocal: vi.fn().mockResolvedValue(undefined),
  load: vi.fn().mockResolvedValue(null),
  loadLocal: vi.fn().mockResolvedValue(null),
  save: vi.fn().mockResolvedValue(true),
  saveLocal: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../connection", () => ({ useConnection: connection }));
vi.mock("../offline-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteLocalDraft: drafts.deleteLocal,
  deleteNewSessionDraft: drafts.delete,
  loadNewSessionDraft: drafts.load,
  loadLocalDraft: drafts.loadLocal,
  saveLocalDraft: drafts.saveLocal,
  saveNewSessionDraft: drafts.save,
}));

const project: Project = {
  id: "project",
  displayName: "CodexNest",
  path: "/work/codex-nest",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};

const thread = {
  id: "created",
  projectId: project.id,
  relation: { kind: "root" },
  settings: { collaborationMode: "default" },
} as unknown as ThreadSummary;

const connectionSettings = { baseUrl: "https://pi.local", token: "token" };
const model: ModelOption = {
  id: "gpt",
  displayName: "GPT",
  description: "",
  isDefault: true,
  reasoningEfforts: [{ value: "high", description: null, isDefault: true }],
  serviceTiers: [],
  supportsPersonality: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  drafts.delete.mockResolvedValue(undefined);
  drafts.deleteLocal.mockResolvedValue(undefined);
  drafts.load.mockResolvedValue(null);
  drafts.loadLocal.mockResolvedValue(null);
  drafts.save.mockResolvedValue(true);
  drafts.saveLocal.mockResolvedValue(undefined);
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
});

describe("NewSession", () => {
  it.each([undefined, "frontend"])(
    "stages first voice before creation (worker %s)",
    async (workerId) => {
      const microphone = installRecorder();
      const creation = deferred<{ thread: ThreadSummary }>();
      const upload = deferred<void>();
      const createProjectThread = vi.fn().mockReturnValue(creation.promise);
      const queueVoiceRecording = vi.fn().mockReturnValue(upload.promise);
      const context = mockConnection({ createProjectThread, queueVoiceRecording });
      connection.mockReturnValue(context);
      renderNewSession(voiceConfig, workerId);
      const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
      fireEvent.change(textbox, { target: { value: "Контекст перед голосом" } });
      fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
      const stop = await screen.findByRole("button", { name: "Остановить запись" });
      expect(createProjectThread).not.toHaveBeenCalled();
      const now = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
      fireEvent.click(stop);
      fireEvent.click(stop);

      expect(await screen.findByRole("status", { name: "Отправляем запись" })).toHaveTextContent(
        "Контекст перед голосом",
      );
      expect(screen.queryByRole("button", { name: "Остановить запись" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Распознаём запись" })).not.toBeInTheDocument();
      expect(context.api.transcribe).not.toHaveBeenCalled();
      await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
      const staged = drafts.save.mock.calls.find((call) => call[3]?.voiceSubmission)?.[3];
      expect(staged.voiceSubmission.recording.durationMs).toBeGreaterThanOrEqual(60_000);
      expect(staged.voiceSubmission.recording.audio.size).toBeGreaterThan(0);
      expect(drafts.save.mock.invocationCallOrder[0]).toBeLessThan(
        createProjectThread.mock.invocationCallOrder[0],
      );
      expect(drafts.delete).not.toHaveBeenCalled();
      expect(context.api.updateProjectDraft).not.toHaveBeenCalled();
      creation.resolve({ thread });
      await waitFor(() => expect(queueVoiceRecording).toHaveBeenCalledOnce());
      expect(queueVoiceRecording).toHaveBeenCalledWith(
        expect.objectContaining({
          id: staged.voiceSubmission.recording.id,
          threadId: thread.id,
          mode: "send",
          audio: staged.voiceSubmission.recording.audio,
          draft: expect.objectContaining({ input: "Контекст перед голосом" }),
        }),
      );
      if (workerId) {
        expect(createProjectThread).toHaveBeenCalledWith(
          project.id,
          expect.any(String),
          expect.objectContaining({ input: "Контекст перед голосом" }),
          workerId,
        );
        expect(context.api.readProjectDraft).not.toHaveBeenCalled();
        expect(context.api.createKanbanCard).not.toHaveBeenCalled();
      } else {
        // The recording's text is not known yet: the board reads it from the session.
        expect(context.api.createKanbanCard).toHaveBeenCalledWith(project.id, {
          description: "",
          clientCreationId: `session:${thread.id}`,
          threadId: thread.id,
        });
      }
      expect(drafts.delete).not.toHaveBeenCalled();
      expect(context.api.updateProjectDraft).not.toHaveBeenCalled();
      upload.resolve();
      await waitFor(() => expect(drafts.delete).toHaveBeenCalled());
      expect(microphone.getUserMedia).toHaveBeenCalledOnce();
      expect(microphone.start).toHaveBeenCalledOnce();
      expect(microphone.stop).toHaveBeenCalledOnce();
      expect(context.sendReliable).not.toHaveBeenCalled();
    },
  );

  it("hands the first recording to the outbox after its workspace unmounts", async () => {
    installRecorder();
    const creation = deferred<{ thread: ThreadSummary }>();
    const createProjectThread = vi.fn().mockReturnValue(creation.promise);
    const queueVoiceRecording = vi.fn().mockResolvedValue(undefined);
    const context = mockConnection({ createProjectThread, queueVoiceRecording });
    connection.mockReturnValue(context);
    const view = renderNewSession(voiceConfig);
    fireEvent.click(await screen.findByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));
    await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
    const recording = drafts.save.mock.calls.find((call) => call[3]?.voiceSubmission)?.[3]
      .voiceSubmission.recording;
    view.unmount();
    creation.resolve({ thread });
    await waitFor(() => expect(queueVoiceRecording).toHaveBeenCalledOnce());
    expect(queueVoiceRecording).toHaveBeenCalledWith(
      expect.objectContaining({
        id: recording.id,
        threadId: thread.id,
        mode: "send",
        audio: recording.audio,
      }),
    );
    await waitFor(() => expect(drafts.delete).toHaveBeenCalled());
    expect(context.sendReliable).not.toHaveBeenCalled();
  });

  it.each(["creation", "upload"])(
    "recovers voice after a %s failure and reopening without a new recording",
    async (failure) => {
      const microphone = installRecorder();
      const offline = new ApiClientError("connection_failed", "Нет связи");
      const createProjectThread =
        failure === "creation"
          ? vi.fn().mockRejectedValueOnce(offline).mockResolvedValue({ thread })
          : vi.fn().mockResolvedValue({
              thread,
              draft: { input: "", images: [], annotations: [], goalMode: false, updatedAt: 17 },
            });
      const queueVoiceRecording =
        failure === "upload"
          ? vi.fn().mockRejectedValueOnce(offline).mockResolvedValue(undefined)
          : vi.fn().mockResolvedValue(undefined);
      let persisted!: LocalNewSessionDraft;
      drafts.save.mockImplementation((_settings, _project, value, preparation) => {
        persisted = {
          ...preparation,
          value,
          voiceSubmission: preparation.voiceSubmission
            ? {
                ...preparation.voiceSubmission,
                recording: { ...preparation.voiceSubmission.recording },
              }
            : undefined,
        };
        return Promise.resolve(true);
      });
      const context = mockConnection({ createProjectThread, queueVoiceRecording });
      connection.mockReturnValue(context);
      const view = renderNewSession(voiceConfig);
      fireEvent.click(await screen.findByRole("button", { name: "Начать запись" }));
      fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));
      await screen.findByRole("button", { name: "Повторить отправку" });
      expect(drafts.delete).not.toHaveBeenCalled();
      const id = persisted.voiceSubmission!.recording.id;
      const creationId = persisted.clientCreationId;
      view.unmount();
      await act(async () => undefined);
      drafts.load.mockResolvedValue(persisted);
      renderNewSession(voiceConfig);
      await waitFor(() => expect(drafts.delete).toHaveBeenCalled());
      expect(queueVoiceRecording.mock.calls.at(-1)?.[0]).toMatchObject({
        id,
        threadId: thread.id,
        mode: "send",
        draftUpdatedAt: failure === "upload" ? 17 : null,
      });
      expect(createProjectThread).toHaveBeenCalledTimes(failure === "creation" ? 2 : 1);
      expect(createProjectThread.mock.calls.at(-1)?.[1]).toBe(creationId);
      expect(microphone.getUserMedia).toHaveBeenCalledOnce();
      expect(context.api.transcribe).not.toHaveBeenCalled();
    },
  );

  it("keeps voice available for retry when local staging fails before any network request", async () => {
    const microphone = installRecorder();
    const createProjectThread = vi.fn().mockResolvedValue({ thread });
    const queueVoiceRecording = vi.fn().mockResolvedValue(undefined);
    const context = mockConnection({ createProjectThread, queueVoiceRecording });
    connection.mockReturnValue(context);
    drafts.save.mockResolvedValue(false);
    renderNewSession(voiceConfig);
    fireEvent.click(await screen.findByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));
    const retry = await screen.findByRole("button", { name: "Повторить отправку" });
    expect(createProjectThread).not.toHaveBeenCalled();
    expect(queueVoiceRecording).not.toHaveBeenCalled();
    drafts.save.mockResolvedValue(true);
    fireEvent.click(retry);
    await waitFor(() => expect(queueVoiceRecording).toHaveBeenCalledOnce());
    expect(microphone.getUserMedia).toHaveBeenCalledOnce();
  });

  it("keeps the first voice draft, cursor, goal and transferred project files", async () => {
    installRecorder();
    const file = {
      id: "project-file",
      path: "/project/source.txt",
      name: "source.txt",
      size: 5,
      mediaType: "text/plain",
    };
    const transferred = { ...file, id: "thread-file", path: "/thread/source.txt" };
    const draft = {
      input: "До после",
      images: [{ id: "image", name: "image", url: "data:image/png;base64,aA==" }],
      files: [file],
      goalMode: true,
      annotations: [],
      updatedAt: 3,
    };
    const createProjectThread = vi
      .fn()
      .mockResolvedValue({ thread, draft: { ...draft, files: [transferred], updatedAt: 19 } });
    const upload = deferred<void>();
    const queueVoiceRecording = vi.fn().mockReturnValue(upload.promise);
    const context = mockConnection({
      readProjectDraft: vi.fn().mockResolvedValue(draft),
      createProjectThread,
      queueVoiceRecording,
    });
    connection.mockReturnValue(context);
    renderNewSession(voiceConfig);
    const textarea = (await screen.findByRole("textbox", {
      name: "Сообщение для Codex",
    })) as HTMLTextAreaElement;
    textarea.setSelectionRange(3, 3);
    fireEvent.select(textarea);
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));
    await waitFor(() => expect(queueVoiceRecording).toHaveBeenCalledOnce());
    expect(createProjectThread).toHaveBeenCalledWith(
      project.id,
      expect.any(String),
      expect.objectContaining({ files: [file] }),
    );
    expect(queueVoiceRecording).toHaveBeenCalledWith(
      expect.objectContaining({
        selectionStart: 3,
        selectionEnd: 3,
        draftUpdatedAt: 19,
        newSessionProjectId: project.id,
        draft: expect.objectContaining({
          input: draft.input,
          images: draft.images,
          files: [transferred],
          goalMode: true,
        }),
      }),
    );
    expect(context.api.updateProjectDraft).not.toHaveBeenCalled();
    upload.resolve();
    await waitFor(() => expect(drafts.delete).toHaveBeenCalled());
    expect(context.api.updateProjectDraft).toHaveBeenCalledWith(
      project.id,
      { input: draft.input, images: draft.images, files: [file], goalMode: true, annotations: [] },
      expect.objectContaining({ input: "", images: [], goalMode: false }),
      { expectedUpdatedAt: draft.updatedAt },
    );
  });

  it.each([
    { outcome: "sent", serverKeepsDraft: false },
    { outcome: "cancelled", serverKeepsDraft: true },
  ])(
    "settles the photos of a first voice message that was $outcome when only a snapshot arrives",
    async ({ serverKeepsDraft }) => {
      installRecorder();
      const images = [
        { id: "image-1", name: "first.png", url: "data:image/png;base64,aA==" },
        { id: "image-2", name: "second.png", url: "data:image/png;base64,aB==" },
      ];
      let serverDraft: ThreadDraft | null = {
        input: "",
        images,
        goalMode: false,
        annotations: [],
        updatedAt: 19,
      };
      // IndexedDB is mocked in this file: keep the local drafts in memory so a stale copy would come back.
      const localDrafts = new Map<string, unknown>();
      drafts.saveLocal.mockImplementation(async (_settings, id, value, updatedAt = Date.now()) => {
        localDrafts.set(id, { threadId: id, value, updatedAt });
      });
      drafts.loadLocal.mockImplementation(async (_settings, id) => localDrafts.get(id) ?? null);
      drafts.deleteLocal.mockImplementation(async (_settings, id) => {
        localDrafts.delete(id);
      });
      const instanceId = "instance";
      const created = {
        ...thread,
        title: "Без названия",
        cwd: project.path,
        state: "idle",
        currentTurnId: null,
        queuedMessageCount: 0,
        createdAt: 1,
        updatedAt: 2,
      } as unknown as ThreadSummary;
      let state: ClientState = {
        ...initialState,
        network: "connected",
        snapshot: {
          instanceId,
          sequence: 1,
          projects: [project],
          threads: [],
          attention: [],
          voiceTranscriptions: [],
          models: [],
          connection: { state: "ready" },
        } as unknown as ClientState["snapshot"],
      };
      const context = mockConnection({
        readProjectDraft: vi.fn().mockResolvedValue({ ...serverDraft, updatedAt: 3 }),
        createProjectThread: vi.fn().mockResolvedValue({ thread: created, draft: serverDraft }),
      });
      // The real reducer, and a page that re-renders when it changes, as the connection provider does.
      const listeners = new Set<() => void>();
      const dispatch = vi.fn((action: ClientAction) => {
        state = clientReducer(state, action);
        context.state = state as unknown as typeof context.state;
        for (const listener of listeners) listener();
      });
      Object.assign(context, {
        dispatch,
        state,
        queueVoiceRecording: vi.fn(async (recording) => {
          await drafts.saveLocal(connectionSettings, recording.threadId, recording.draft, 19);
          dispatch({
            type: "voice.accepted",
            job: {
              id: recording.id,
              threadId: recording.threadId,
              mode: "send",
              status: "queued",
              createdAt: Date.now(),
              startedAt: null,
              audioDurationMs: 1_000,
              estimatedTotalSeconds: null,
              error: null,
            },
          });
        }),
        refreshDetail: vi.fn(async () => {
          const detail = {
            version: { instanceId, sequence: state.snapshot!.sequence },
            summary: created,
            turns: [],
            queuedMessages: [],
            olderTurnsCursor: null,
            draft: serverDraft,
          };
          dispatch({ type: "detail", detail });
          return detail;
        }),
      });
      connection.mockImplementation(() => {
        useSyncExternalStore(
          (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          () => state,
        );
        return context;
      });
      renderNewSession(voiceConfig);
      await screen.findByRole("textbox", { name: "Сообщение для Codex" });
      expect(await screen.findByAltText("first.png")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
      fireEvent.click(await screen.findByRole("button", { name: "Остановить запись" }));
      await screen.findByText("Созданная сессия");
      await waitFor(() => expect(drafts.delete).toHaveBeenCalled());
      expect(state.snapshot?.voiceTranscriptions).toHaveLength(1);

      // The job is gone from the snapshot and no "removed" event came: a message with photos does not
      // fit the socket. Sent, the server dropped the draft; cancelled, it still has it.
      if (!serverKeepsDraft) serverDraft = null;
      act(() => {
        dispatch({
          type: "snapshot",
          snapshot: { ...state.snapshot!, sequence: 2, voiceTranscriptions: [] },
        });
      });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));

      if (serverKeepsDraft) {
        expect(await screen.findByAltText("first.png")).toBeInTheDocument();
        expect(screen.getByAltText("second.png")).toBeInTheDocument();
      } else {
        expect(screen.queryByAltText("first.png")).toBeNull();
        expect(screen.queryByAltText("second.png")).toBeNull();
        expect(localDrafts.has("created")).toBe(false);
      }
    },
  );

  it("cancels a first recording without creating a session or submitting audio", async () => {
    installRecorder();
    const context = mockConnection({});
    connection.mockReturnValue(context);
    renderNewSession(voiceConfig);
    fireEvent.click(await screen.findByRole("button", { name: "Начать запись" }));
    fireEvent.click(await screen.findByRole("button", { name: "Отменить запись" }));
    await screen.findByRole("button", { name: "Начать запись" });
    expect(context.api.createProjectThread).not.toHaveBeenCalled();
    expect(context.queueVoiceRecording).not.toHaveBeenCalled();
    expect(drafts.save.mock.calls.some((call) => call[3]?.voiceSubmission)).toBe(false);
  });

  it("renders composer immediately for an admitted new chat without waiting for readProjectDraft and persists a fast Enter", async () => {
    const hydration = deferred<ThreadDraft | null>();
    const creation = deferred<{ thread: ThreadSummary }>();
    const delivery = deferred<"delivered">();
    const createProjectThread = vi.fn().mockReturnValue(creation.promise);
    let commit: (() => void) | undefined;
    const sendReliable = vi.fn((_id, _body, onCommitted) => {
      commit = onCommitted;
      return delivery.promise;
    });
    connection.mockReturnValue(
      mockConnection({
        readProjectDraft: vi.fn().mockReturnValue(hydration.promise),
        createProjectThread,
        sendReliable,
      }),
    );
    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    expect(createProjectThread).not.toHaveBeenCalled();
    fireEvent.change(textbox, { target: { value: "Быстрое первое сообщение" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
    expect(drafts.save).toHaveBeenCalledWith(
      connectionSettings,
      project.id,
      expect.anything(),
      expect.objectContaining({
        submission: expect.objectContaining({
          id: expect.any(String),
          input: "Быстрое первое сообщение",
        }),
      }),
    );
    expect(textbox).toHaveValue("");
    expect(screen.getByText("Быстрое первое сообщение")).toBeInTheDocument();
    await act(async () => hydration.resolve(null));
    creation.resolve({ thread });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    act(() => commit!());
    delivery.resolve("delivered");
    await waitFor(() => expect(drafts.delete).toHaveBeenCalled());
  });

  it("applies a late readProjectDraft only when the user has not started typing", async () => {
    const remote: ThreadDraft = {
      input: "Черновик с сервера",
      images: [{ id: "remote-img", name: "remote.png", url: "data:image/png;base64,aGVsbG8=" }],
      goalMode: false,
      annotations: [],
      updatedAt: 15,
    };

    // Case 1: user has not started typing yet -> late remote draft populates the composer.
    const untouchedHydration = deferred<ThreadDraft | null>();
    connection.mockReturnValue(
      mockConnection({ readProjectDraft: vi.fn().mockReturnValue(untouchedHydration.promise) }),
    );
    const untouchedView = renderNewSession();
    const untouchedTextbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    expect(untouchedTextbox).toHaveValue("");
    await act(async () => untouchedHydration.resolve(remote));
    await waitFor(() => expect(untouchedTextbox).toHaveValue("Черновик с сервера"));
    expect(screen.getByAltText("remote.png")).toBeInTheDocument();
    untouchedView.unmount();

    // Case 2: user already started typing -> late remote draft must not overwrite local input.
    const touchedHydration = deferred<ThreadDraft | null>();
    connection.mockReturnValue(
      mockConnection({ readProjectDraft: vi.fn().mockReturnValue(touchedHydration.promise) }),
    );
    renderNewSession();
    const touchedTextbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(touchedTextbox, { target: { value: "Уже печатаю новое" } });
    await act(async () => touchedHydration.resolve(remote));
    expect(touchedTextbox).toHaveValue("Уже печатаю новое");
    expect(screen.queryByAltText("remote.png")).not.toBeInTheDocument();
  });

  it("stages the first new-chat message immediately without waiting for updateProjectDraft or thread creation", async () => {
    const inFlightProjectDraft = deferred<ThreadDraft>();
    const clearedDraft = deferred<ThreadDraft>();
    const updateProjectDraft = vi
      .fn()
      .mockReturnValueOnce(inFlightProjectDraft.promise)
      .mockReturnValueOnce(clearedDraft.promise);
    const creation = deferred<{ thread: ThreadSummary }>();
    const delivery = deferred<"delivered">();
    let commit: (() => void) | undefined;
    const sendReliable = vi.fn((_id, _body, onCommitted) => {
      commit = onCommitted;
      return delivery.promise;
    });
    const context = mockConnection({
      updateProjectDraft,
      createProjectThread: vi.fn().mockReturnValue(creation.promise),
      sendReliable,
    });
    connection.mockReturnValue(context);

    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Мгновенное первое сообщение" } });
    // Blur starts an in-flight PUT /projects/:id/draft that stays pending while user clicks Send.
    fireEvent.blur(textbox);
    await waitFor(() => expect(updateProjectDraft).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    // Staging completes via local IndexedDB without waiting for PUT /projects/:id/draft or POST /threads.
    await waitFor(() => expect(textbox).toHaveValue(""));
    expect(screen.getByText("Мгновенное первое сообщение")).toBeInTheDocument();
    expect(updateProjectDraft).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(context.api.createProjectThread).toHaveBeenCalledOnce());

    // Finish session creation & delivery while the old PUT /projects/:id/draft is still hanging.
    creation.resolve({ thread });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    act(() => commit?.());
    await act(async () => delivery.resolve("delivered"));
    expect(textbox).toHaveValue("");

    // When the stale in-flight PUT /projects/:id/draft finally resolves after delivery,
    // it must not restore the sent text and must clear the stale server project draft via CAS.
    await act(async () =>
      inFlightProjectDraft.resolve({
        input: "Мгновенное первое сообщение",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 99,
      }),
    );
    expect(textbox).toHaveValue("");
    await waitFor(() =>
      expect(updateProjectDraft).toHaveBeenCalledWith(
        project.id,
        expect.objectContaining({ input: "Мгновенное первое сообщение" }),
        expect.objectContaining({ input: "", images: [], goalMode: false, annotations: [] }),
        { expectedUpdatedAt: 99 },
      ),
    );
    await act(async () =>
      clearedDraft.resolve({
        input: "",
        images: [],
        goalMode: false,
        annotations: [],
        updatedAt: 100,
      }),
    );
  });

  it("does not leak a sent message into a reopened /new when slow PUT #1 and WS projectDraft.changed settle after reopening (Variant A)", async () => {
    const staleDraft: ThreadDraft = {
      input: "Уже отправленный текст",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 99,
    };
    const emptyClearedDraft: ThreadDraft = {
      input: "",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 100,
    };
    let serverDraft: ThreadDraft | null = null;
    const put1 = deferred<ThreadDraft>();
    const put2 = deferred<ThreadDraft>();
    const readProjectDraft = vi.fn(async () => serverDraft);
    const updateProjectDraft = vi
      .fn()
      .mockReturnValueOnce(put1.promise)
      .mockReturnValueOnce(put2.promise);
    const createProjectThread = vi.fn().mockResolvedValue({ thread });
    const sendReliable = vi.fn(async (_id, _body, onCommitted) => {
      onCommitted?.();
      return "delivered";
    });
    const context = mockConnection({
      readProjectDraft,
      updateProjectDraft,
      createProjectThread,
      sendReliable,
    });
    const listeners = new Set<() => void>();
    const dispatch = vi.fn((action: ClientAction) => {
      if (action.type === "projectDraft") {
        Object.assign(context.state, {
          projectDrafts: {
            ...(context.state as { projectDrafts?: Record<string, ThreadDraft> }).projectDrafts,
            [action.projectId]: action.draft,
          },
        });
        for (const listener of listeners) listener();
      }
    });
    context.dispatch = dispatch;
    connection.mockImplementation(() => {
      useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => (context.state as { projectDrafts?: Record<string, ThreadDraft> }).projectDrafts,
      );
      return context;
    });

    // 1. First /new: type text, start slow PUT #1, send and transition to /threads/created.
    const firstView = renderNewSession();
    const firstTextbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(firstTextbox, { target: { value: "Уже отправленный текст" } });
    fireEvent.blur(firstTextbox);
    await waitFor(() => expect(updateProjectDraft).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await screen.findByText("Созданная сессия");
    firstView.unmount();
    readProjectDraft.mockClear();

    // 2. Reopen /new in the same project while PUT #1 is still in flight.
    const secondView = renderNewSession();
    const secondTextbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    expect(secondTextbox).toHaveValue("");
    expect(readProjectDraft).not.toHaveBeenCalled();

    // 3. Server processes PUT #1 and publishes WS projectDraft.changed before PUT #1 HTTP resolves.
    serverDraft = staleDraft;
    act(() => {
      dispatch({ type: "projectDraft", projectId: project.id, draft: staleDraft });
    });
    expect(secondTextbox).toHaveValue("");

    // 4. PUT #1 HTTP resolves: must NOT dispatch stale draft and must start cleanup PUT #2 inside
    // pendingNewSessionDraftSaves, so second /new still waits before issuing GET /projects/:id/draft.
    const dispatchCallsBeforePut1 = dispatch.mock.calls.length;
    await act(async () => put1.resolve(staleDraft));
    await waitFor(() => expect(updateProjectDraft).toHaveBeenCalledTimes(2));
    expect(dispatch.mock.calls.slice(dispatchCallsBeforePut1)).toEqual([]);
    expect(readProjectDraft).not.toHaveBeenCalled();
    expect(secondTextbox).toHaveValue("");

    // 5. Cleanup PUT #2 completes on the server -> GET runs afterwards and composer stays empty.
    serverDraft = emptyClearedDraft;
    await act(async () => put2.resolve(emptyClearedDraft));
    await waitFor(() => expect(readProjectDraft).toHaveBeenCalledOnce());
    expect(secondTextbox).toHaveValue("");
    secondView.unmount();
  });

  it("does not leak a sent message into a reopened /new while cleanup PUT #2 is still in flight (Variant B1)", async () => {
    const staleDraft: ThreadDraft = {
      input: "Текст из первого чата",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 101,
    };
    const emptyClearedDraft: ThreadDraft = {
      input: "",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 102,
    };
    let serverDraft: ThreadDraft | null = null;
    const put1 = deferred<ThreadDraft>();
    const put2 = deferred<ThreadDraft>();
    const readProjectDraft = vi.fn(async () => serverDraft);
    const updateProjectDraft = vi
      .fn()
      .mockReturnValueOnce(put1.promise)
      .mockReturnValueOnce(put2.promise);
    const context = mockConnection({
      readProjectDraft,
      updateProjectDraft,
      createProjectThread: vi.fn().mockResolvedValue({ thread }),
      sendReliable: vi.fn(async (_id, _body, onCommitted) => {
        onCommitted?.();
        return "delivered";
      }),
    });
    const listeners = new Set<() => void>();
    const dispatch = vi.fn((action: ClientAction) => {
      if (action.type === "projectDraft") {
        Object.assign(context.state, {
          projectDrafts: {
            ...(context.state as { projectDrafts?: Record<string, ThreadDraft> }).projectDrafts,
            [action.projectId]: action.draft,
          },
        });
        for (const listener of listeners) listener();
      }
    });
    context.dispatch = dispatch;
    connection.mockImplementation(() => {
      useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => (context.state as { projectDrafts?: Record<string, ThreadDraft> }).projectDrafts,
      );
      return context;
    });

    // 1. Send first message and wait for PUT #1 to settle on /threads/created while PUT #2 stays pending.
    const firstView = renderNewSession();
    const firstTextbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(firstTextbox, { target: { value: "Текст из первого чата" } });
    fireEvent.blur(firstTextbox);
    await waitFor(() => expect(updateProjectDraft).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await screen.findByText("Созданная сессия");

    // Server accepted PUT #1 and broadcast WS projectDraft.changed; cleanup PUT #2 is still in flight.
    serverDraft = staleDraft;
    act(() => {
      dispatch({ type: "projectDraft", projectId: project.id, draft: staleDraft });
    });
    await act(async () => put1.resolve(staleDraft));
    await waitFor(() => expect(updateProjectDraft).toHaveBeenCalledTimes(2));
    firstView.unmount();
    readProjectDraft.mockClear();

    // 2. Open second /new while PUT #2 is still pending and state.projectDrafts holds WS staleDraft.
    const secondView = renderNewSession();
    const secondTextbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    expect(secondTextbox).toHaveValue("");
    expect(readProjectDraft).not.toHaveBeenCalled();

    // 3. PUT #2 completes -> GET runs afterwards and composer remains empty.
    serverDraft = emptyClearedDraft;
    await act(async () => put2.resolve(emptyClearedDraft));
    await waitFor(() => expect(readProjectDraft).toHaveBeenCalledOnce());
    expect(secondTextbox).toHaveValue("");
    secondView.unmount();
  });

  it("suppresses a stale sent draft on reopened /new and retries cleanup when cleanup PUT #2 failed (Variant B2)", async () => {
    const staleDraft: ThreadDraft = {
      input: "Текст после падения очистки",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 201,
    };
    const emptyClearedDraft: ThreadDraft = {
      input: "",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 202,
    };
    let serverDraft: ThreadDraft | null = null;
    const put1 = deferred<ThreadDraft>();
    const put2 = deferred<ThreadDraft>();
    const put3 = deferred<ThreadDraft>();
    const readProjectDraft = vi.fn(async () => serverDraft);
    const updateProjectDraft = vi
      .fn()
      .mockReturnValueOnce(put1.promise)
      .mockReturnValueOnce(put2.promise)
      .mockReturnValueOnce(put3.promise);
    const context = mockConnection({
      readProjectDraft,
      updateProjectDraft,
      createProjectThread: vi.fn().mockResolvedValue({ thread }),
      sendReliable: vi.fn(async (_id, _body, onCommitted) => {
        onCommitted?.();
        return "delivered";
      }),
    });
    connection.mockReturnValue(context);

    // 1. Send first message, PUT #1 resolves, cleanup PUT #2 fails.
    const firstView = renderNewSession();
    const firstTextbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(firstTextbox, { target: { value: "Текст после падения очистки" } });
    fireEvent.blur(firstTextbox);
    await waitFor(() => expect(updateProjectDraft).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    await screen.findByText("Созданная сессия");

    serverDraft = staleDraft;
    Object.assign(context.state, { projectDrafts: { [project.id]: staleDraft } });
    await act(async () => put1.resolve(staleDraft));
    await waitFor(() => expect(updateProjectDraft).toHaveBeenCalledTimes(2));
    await act(async () => put2.reject(new Error("Temporary network error")));
    firstView.unmount();
    readProjectDraft.mockClear();

    // 2. Reopen /new: server GET and WS state still hold staleDraft (updatedAt: 201).
    // Composer must stay empty and retry CAS cleanup (PUT #3) in the background.
    const secondView = renderNewSession();
    const secondTextbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    await waitFor(() => expect(readProjectDraft).toHaveBeenCalledOnce());
    expect(secondTextbox).toHaveValue("");
    await waitFor(() =>
      expect(updateProjectDraft).toHaveBeenNthCalledWith(
        3,
        project.id,
        expect.objectContaining({ input: "Текст после падения очистки" }),
        expect.objectContaining({ input: "", images: [], goalMode: false, annotations: [] }),
        { expectedUpdatedAt: 201 },
      ),
    );
    serverDraft = emptyClearedDraft;
    await act(async () => put3.resolve(emptyClearedDraft));
    expect(secondTextbox).toHaveValue("");
    secondView.unmount();
  });

  it("continues a persisted first submission with its original id after reopening", async () => {
    const draft = { input: "Сохранённая отправка", images: [], goalMode: false, annotations: [] };
    drafts.load.mockResolvedValue({
      projectId: project.id,
      value: draft,
      threadId: thread.id,
      thread,
      phase: "transferring",
      revision: 1,
      submission: { id: "persisted-id", intent: "queue", input: draft.input, draft },
    });
    const createProjectThread = vi.fn();
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    connection.mockReturnValue(mockConnection({ createProjectThread, sendReliable }));
    renderNewSession();
    await waitFor(() =>
      expect(sendReliable).toHaveBeenCalledWith(
        thread.id,
        expect.objectContaining({ clientMessageId: "persisted-id", input: draft.input }),
        expect.any(Function),
        expect.objectContaining({ projectId: project.id }),
      ),
    );
    expect(createProjectThread).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("");
  });

  it("automatically retries creation without losing the first submission identity", async () => {
    const createProjectThread = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiClientError("app_server_unavailable", "Временно недоступно", 503),
      )
      .mockResolvedValue({ thread });
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    connection.mockReturnValue(mockConnection({ createProjectThread, sendReliable }));
    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Повтори после сбоя" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() =>
      expect(
        screen.getByText("Сервер временно недоступен — повторим отправку"),
      ).toBeInTheDocument(),
    );
    const firstSubmission = drafts.save.mock.calls.find((call) => call[3]?.submission)?.[3]
      .submission;
    expect(firstSubmission?.id).toEqual(expect.any(String));
    expect(textbox).toHaveValue("");
    expect(screen.getByText("Повтори после сбоя")).toBeInTheDocument();
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce(), { timeout: 2500 });
    expect(sendReliable.mock.calls[0]?.[1].clientMessageId).toBe(firstSubmission.id);
    expect(createProjectThread).toHaveBeenCalledTimes(2);
  });

  it("finishes an Enter across a workspace remount without recovering the same send twice", async () => {
    let stored: LocalNewSessionDraft | null = null;
    drafts.load.mockImplementation(async () => stored);
    drafts.delete.mockImplementation(async () => {
      stored = null;
    });
    drafts.save.mockImplementation(async (_settings, projectId, value, preparation) => {
      stored = structuredClone({
        key: "new",
        connectionKey: "test",
        projectId,
        value,
        ...preparation,
        updatedAt: 1,
      });
      return true;
    });
    const firstCreation = deferred<{ thread: ThreadSummary }>();
    const createProjectThread = vi
      .fn()
      .mockReturnValueOnce(firstCreation.promise)
      .mockResolvedValue({ thread });
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    connection.mockReturnValue(mockConnection({ createProjectThread, sendReliable }));
    const view = renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Пережить перезагрузку" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
    const messageId = stored!.submission!.id;
    view.unmount();
    renderNewSession();
    await act(async () => Promise.resolve());
    expect(createProjectThread).toHaveBeenCalledOnce();
    await act(async () => firstCreation.resolve({ thread }));
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(sendReliable.mock.calls[0]?.[1]).toMatchObject({
      input: "Пережить перезагрузку",
      clientMessageId: messageId,
    });
    expect(createProjectThread).toHaveBeenCalledOnce();
    expect(sendReliable).toHaveBeenCalledOnce();
  });

  it("carries immediate submission through session creation", async () => {
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    const sendQueuedNow = vi.fn().mockResolvedValue({ turnId: "turn" });
    const createKanbanCard = vi.fn().mockResolvedValue({});
    connection.mockReturnValue(
      mockConnection({
        createProjectThread: vi.fn().mockResolvedValue({ thread }),
        createKanbanCard,
        sendQueuedNow,
        sendReliable,
      }),
    );
    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });

    fireEvent.change(textbox, { target: { value: "Отправь сразу" } });
    fireEvent.keyDown(textbox, { key: "Enter", metaKey: true });

    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    const clientMessageId = sendReliable.mock.calls[0]?.[1].clientMessageId;
    expect(clientMessageId).toEqual(expect.any(String));
    expect(sendQueuedNow).toHaveBeenCalledWith(thread.id, clientMessageId);
    // The new session is a task in progress on its project's board.
    expect(createKanbanCard).toHaveBeenCalledWith(thread.projectId, {
      description: "Отправь сразу",
      clientCreationId: `session:${thread.id}`,
      threadId: thread.id,
    });
  });

  it("retains the first draft and does not create a session when local persistence fails", async () => {
    drafts.save.mockResolvedValue(false);
    const createProjectThread = vi.fn();
    const sendReliable = vi.fn();
    connection.mockReturnValue(mockConnection({ createProjectThread, sendReliable }));
    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Не очищать без копии" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByText("Не удалось сохранить черновик на устройстве")).toBeInTheDocument(),
    );
    expect(textbox).toHaveValue("Не очищать без копии");
    expect(createProjectThread).not.toHaveBeenCalled();
    expect(sendReliable).not.toHaveBeenCalled();
  });

  it("keeps the next draft separate while the first message waits for session creation", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const delivery = deferred<"delivered">();
    const sendReliable = vi.fn((_id, _body, commit) => {
      commit();
      return delivery.promise;
    });
    connection.mockReturnValue(
      mockConnection({
        createProjectThread: vi.fn().mockReturnValue(creation.promise),
        sendReliable,
      }),
    );
    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Первое" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(textbox).toHaveValue(""));
    fireEvent.change(textbox, { target: { value: "Следующее" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    expect(sendReliable).not.toHaveBeenCalled();
    expect(screen.getByText("Первое")).toBeInTheDocument();
    creation.resolve({ thread });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(sendReliable.mock.calls[0]?.[1].input).toBe("Первое");
    expect(textbox).toHaveValue("Следующее");
    expect(drafts.save).toHaveBeenCalledWith(
      connectionSettings,
      project.id,
      expect.objectContaining({ input: "Следующее" }),
      expect.objectContaining({
        submission: expect.objectContaining({ input: "Первое", staged: true }),
      }),
    );
    await act(async () => delivery.resolve("delivered"));
    expect(textbox).toHaveValue("Следующее");
  });

  it("retains a permanently rejected first submission for explicit retry", async () => {
    const creation = deferred<{ thread: ThreadSummary }>();
    const createProjectThread = vi
      .fn()
      .mockRejectedValueOnce(new ApiClientError("invalid", "Cannot create", 400))
      .mockReturnValue(creation.promise);
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    connection.mockReturnValue(mockConnection({ createProjectThread, sendReliable }));
    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Повторить вручную" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    expect(await screen.findByText("Не отправлено")).toBeInTheDocument();
    expect(screen.getByText("Повторить вручную")).toBeInTheDocument();
    expect(textbox).toHaveValue("");
    const id = drafts.save.mock.calls.find((call) => call[3]?.submission)?.[3].submission.id;
    expect(createProjectThread).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Повторить отправку" }));
    await waitFor(() => expect(createProjectThread).toHaveBeenCalledTimes(2));
    creation.resolve({ thread });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(sendReliable.mock.calls[0]?.[1].clientMessageId).toBe(id);
  });

  it("keeps the project draft on the server across reopening without starting a session", async () => {
    let shared: ThreadDraft | null = null;
    const readProjectDraft = vi.fn(async () => shared);
    const updateProjectDraft = vi.fn(async (_id, base, value) => {
      shared = { ...mergeProjectDraft(shared ?? base, base, value), updatedAt: Date.now() };
      return shared;
    });
    const createProjectThread = vi.fn().mockResolvedValue({ thread });
    const sendReliable = vi.fn().mockImplementation(async () => {
      shared = null;
      return "delivered";
    });
    connection.mockReturnValue(
      mockConnection({ readProjectDraft, updateProjectDraft, createProjectThread, sendReliable }),
    );
    let view = renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Не потерять черновик" } });
    view.unmount();
    await waitFor(() => expect(shared?.input).toBe("Не потерять черновик"));
    expect(createProjectThread).not.toHaveBeenCalled();
    expect(drafts.save).not.toHaveBeenCalled();
    view = renderNewSession();
    expect(await screen.findByDisplayValue("Не потерять черновик")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      key: "Enter",
    });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(sendReliable.mock.calls[0]?.[1]).toMatchObject({
      projectDraft: { projectId: project.id, updatedAt: expect.any(Number) },
    });
    await waitFor(() => expect(drafts.delete).toHaveBeenCalled());
    view.unmount();
    renderNewSession();
    expect(await screen.findByRole("textbox", { name: "Сообщение для Codex" })).toHaveValue("");
    expect(createProjectThread).toHaveBeenCalledOnce();
  });

  it("uploads files to the project without creating a session and sends transferred files", async () => {
    const projectFile = {
      id: "project-file",
      name: "notes.txt",
      path: "/project/notes.txt",
      size: 5,
      mediaType: "text/plain",
    };
    const nativeFile = { ...projectFile, id: "native-file", path: "/thread/notes.txt" };
    const uploadProjectAttachment = vi.fn().mockResolvedValue(projectFile);
    const createProjectThread = vi.fn(async (_id, _key, draft) => ({
      thread,
      draft: { ...draft, files: [nativeFile], updatedAt: 1 },
    }));
    const uploadAttachment = vi.fn();
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    connection.mockReturnValue(
      mockConnection({
        createProjectThread,
        sendReliable,
        uploadAttachment,
        uploadProjectAttachment,
      }),
    );
    const view = renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["hello"], "notes.txt", { type: "text/plain" })] },
    });
    expect(
      await screen.findByRole("button", { name: "Удалить файл notes.txt" }),
    ).toBeInTheDocument();
    expect(uploadProjectAttachment).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({ name: "notes.txt", size: 5 }),
    );
    expect(createProjectThread).not.toHaveBeenCalled();
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(createProjectThread.mock.calls[0]?.[2].files).toEqual([projectFile]);
    expect(sendReliable.mock.calls[0]?.[1].files).toEqual([nativeFile]);
    expect(uploadAttachment).not.toHaveBeenCalled();
  });

  it("uses server state instead of a stale local draft and legacy thread binding", async () => {
    drafts.load.mockResolvedValue({
      projectId: project.id,
      clientCreationId: "obsolete-id",
      threadId: "missing",
      value: { input: "Старый черновик", images: [], annotations: [], goalMode: false },
    });
    const readProjectDraft = vi.fn().mockResolvedValue({
      input: "Серверный черновик",
      images: [],
      annotations: [],
      goalMode: false,
      updatedAt: 5,
    });
    const createProjectThread = vi.fn().mockResolvedValue({ thread });
    const readThread = vi.fn();
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    connection.mockReturnValue(
      mockConnection({ readProjectDraft, createProjectThread, readThread, sendReliable }),
    );
    renderNewSession();
    expect(await screen.findByDisplayValue("Серверный черновик")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Сообщение для Codex" }), {
      key: "Enter",
    });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(createProjectThread.mock.calls[0]?.[1]).not.toBe("obsolete-id");
    expect(readThread).not.toHaveBeenCalled();
  });

  it("loads text from one device, adds an image on another and sends both", async () => {
    const remote = {
      input: "Текст с первого устройства",
      images: [],
      files: [],
      annotations: [],
      goalMode: false,
      updatedAt: 7,
    };
    const readProjectDraft = vi.fn().mockResolvedValue(remote);
    const updateProjectDraft = vi.fn(async (_id, base, value) => ({
      ...mergeProjectDraft(remote, base, value),
      updatedAt: 8,
    }));
    const createProjectThread = vi.fn().mockResolvedValue({ thread });
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    connection.mockReturnValue(
      mockConnection({ readProjectDraft, updateProjectDraft, createProjectThread, sendReliable }),
    );
    const view = renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    expect(textbox).toHaveValue(remote.input);
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "second.png", { type: "image/png" })] },
    });
    expect(await screen.findByAltText("second.png")).toBeInTheDocument();
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(sendReliable.mock.calls[0]?.[1]).toMatchObject({
      input: remote.input,
      images: [expect.stringMatching(/^data:image\/png/)],
      projectDraft: { projectId: project.id, updatedAt: 7 },
    });
  });

  it("keeps input unavailable after a failed server load on direct /new visit and retries", async () => {
    const readProjectDraft = vi
      .fn()
      .mockRejectedValueOnce(new Error("Не удалось загрузить черновик"))
      .mockResolvedValue({
        input: "Восстановлен с сервера",
        images: [],
        annotations: [],
        goalMode: false,
        updatedAt: 1,
      });
    connection.mockReturnValue(mockConnection({ readProjectDraft }));
    render(
      <MemoryRouter initialEntries={["/new?projectId=project"]}>
        <Routes>
          <Route
            path="*"
            element={<NewSession projects={[project]} onOpenNavigation={() => undefined} />}
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText("Не удалось загрузить черновик")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Сообщение для Codex" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(await screen.findByDisplayValue("Восстановлен с сервера")).toBeInTheDocument();
    expect(readProjectDraft).toHaveBeenCalledTimes(2);
  });

  it("applies broadcasts to an open composer while preserving unsaved local text", async () => {
    const empty = { input: "", images: [], annotations: [], goalMode: false, updatedAt: 1 };
    const mock = mockConnection({ readProjectDraft: vi.fn().mockResolvedValue(empty) });
    connection.mockReturnValue(mock);
    const view = renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Локальный текст" } });
    const image = { id: "remote-image", name: "remote.png", url: "data:image/png;base64,aGVsbG8=" };
    Object.assign(mock.state, {
      projectDrafts: { [project.id]: { ...empty, images: [image], updatedAt: 2 } },
    });
    view.rerender(newSessionElement());
    expect(await screen.findByAltText("remote.png")).toBeInTheDocument();
    expect(textbox).toHaveValue("Локальный текст");
    Object.assign(mock.state, {
      projectDrafts: {
        [project.id]: {
          ...empty,
          input: "Текст на другом устройстве",
          images: [image],
          updatedAt: 3,
        },
      },
    });
    fireEvent.change(textbox, { target: { value: "" } });
    view.rerender(newSessionElement());
    // Returning to the base text leaves that field free to follow the server.
    expect(textbox).toHaveValue("Текст на другом устройстве");
  });

  it("does not create a session when /new is opened directly", async () => {
    const createProjectThread = vi.fn();
    connection.mockReturnValue(mockConnection({ createProjectThread }));

    render(
      <MemoryRouter initialEntries={["/new?projectId=project"]}>
        <Routes>
          <Route
            path="/new"
            element={<NewSession projects={[project]} onOpenNavigation={() => undefined} />}
          />
          <Route path="/" element={<div>Главная</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText("Главная")).toBeInTheDocument();
    expect(createProjectThread).not.toHaveBeenCalled();
  });

  it.each([
    { defaultTier: undefined, expectedTier: "fast" },
    { defaultTier: "fast", expectedTier: null },
    { defaultTier: undefined, expectedTier: "ultrafast" },
  ])(
    "applies a pending Fast change to $expectedTier before the first message",
    async ({ defaultTier, expectedTier }) => {
      const creation = deferred<{ thread: ThreadSummary }>();
      const createProjectThread = vi.fn().mockReturnValue(creation.promise);
      const updateThreadSettings = vi.fn().mockResolvedValue({
        ...thread,
        settings: {
          collaborationMode: "default",
          ...(expectedTier ? { serviceTier: expectedTier } : {}),
        },
      });
      const context = mockConnection({
        createProjectThread,
        updateThreadSettings,
        models: [
          {
            ...model,
            serviceTiers: [
              { id: "priority", displayName: "Fast" },
              { id: "ultrafast", displayName: "Ultrafast" },
            ],
          },
        ],
        taskDefaults: { serviceTier: defaultTier },
      });
      connection.mockReturnValue(context);
      renderNewSession();
      const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
      fireEvent.click(screen.getByRole("button", { name: "Модель и уровень рассуждений" }));
      fireEvent.change(screen.getByRole("combobox", { name: "Скорость" }), {
        target: { value: expectedTier ?? "" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Закрыть" }));
      expect(updateThreadSettings).not.toHaveBeenCalled();
      fireEvent.change(textbox, { target: { value: "Первое сообщение" } });
      fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
      await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
      creation.resolve({
        thread: {
          ...thread,
          settings: {
            collaborationMode: "default",
            ...(defaultTier ? { serviceTier: defaultTier } : {}),
          },
        },
      });
      await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
      expect(updateThreadSettings).toHaveBeenCalledWith(thread.id, { serviceTier: expectedTier });
      expect(updateThreadSettings.mock.invocationCallOrder[0]).toBeLessThan(
        context.sendReliable.mock.invocationCallOrder[0],
      );
    },
  );

  it.each([
    { restoredTier: undefined, defaultTier: "fast", createdTier: "fast", expectedTier: null },
    {
      restoredTier: "priority",
      defaultTier: undefined,
      createdTier: undefined,
      expectedTier: "fast",
    },
  ])(
    "restores saved Fast $restoredTier against a newer default $defaultTier",
    async ({ restoredTier, defaultTier, createdTier, expectedTier }) => {
      drafts.load.mockResolvedValue({
        value: { input: "Сохранённое сообщение", images: [], annotations: [], goalMode: false },
        settings: {
          collaborationMode: "plan",
          ...(restoredTier ? { serviceTier: restoredTier } : {}),
        },
        submission: {
          id: "saved-message",
          input: "Сохранённое сообщение",
          intent: "queue",
          draft: { input: "Сохранённое сообщение", images: [], annotations: [], goalMode: false },
        },
        phase: "creating",
        threadId: null,
        thread: null,
        revision: 1,
      });
      const created = {
        ...thread,
        settings: {
          collaborationMode: "plan" as const,
          ...(createdTier ? { serviceTier: createdTier } : {}),
        },
      };
      const updateThreadSettings = vi.fn().mockResolvedValue({
        ...thread,
        settings: {
          collaborationMode: "plan",
          ...(expectedTier ? { serviceTier: expectedTier } : {}),
        },
      });
      const creation = deferred<{ thread: ThreadSummary }>();
      const createProjectThread = vi.fn().mockReturnValue(creation.promise);
      const context = mockConnection({
        models: [
          {
            ...model,
            serviceTiers: [
              { id: "priority", displayName: "Fast" },
              { id: "ultrafast", displayName: "Ultrafast" },
            ],
          },
        ],
        taskDefaults: { serviceTier: defaultTier },
        createProjectThread,
        updateThreadSettings,
      });
      connection.mockReturnValue(context);
      renderNewSession();
      await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
      const opener = screen.getByRole("button", { name: "Модель и уровень рассуждений" });
      if (restoredTier) expect(opener).toHaveTextContent("Fast");
      else expect(opener).not.toHaveTextContent("Fast");
      creation.resolve({ thread: created });
      await waitFor(() =>
        expect(updateThreadSettings).toHaveBeenCalledWith(thread.id, { serviceTier: expectedTier }),
      );
      await waitFor(() => expect(context.sendReliable).toHaveBeenCalledOnce());
      expect(updateThreadSettings.mock.invocationCallOrder[0]).toBeLessThan(
        context.sendReliable.mock.invocationCallOrder[0],
      );
    },
  );

  it("sends an early submission after leaving with its images and Fast off on an unsupported model", async () => {
    let stored: {
      projectId: string;
      value: ThreadDraft;
      settings?: ThreadSummary["settings"];
      phase: "creating" | "transferring";
      threadId: string | null;
      thread: ThreadSummary | null;
      revision: number;
    } | null = null;
    drafts.load.mockImplementation(async () => stored);
    drafts.save.mockImplementation(
      async (
        _settings,
        projectId,
        value,
        preparation: Omit<NonNullable<typeof stored>, "projectId" | "value">,
      ) => {
        stored = {
          projectId,
          value: structuredClone(value),
          ...structuredClone(preparation),
        };
        return true;
      },
    );
    const abandonedCreation = deferred<{ thread: ThreadSummary }>();
    const createProjectThread = vi
      .fn()
      .mockReturnValueOnce(abandonedCreation.promise)
      .mockReturnValue(new Promise(() => undefined));
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    const updateThreadSettings = vi.fn().mockResolvedValue({
      ...thread,
      id: "abandoned",
      settings: { collaborationMode: "plan", personality: "friendly" },
    });
    connection.mockReturnValue(
      mockConnection({
        createProjectThread,
        models: [model],
        sendReliable,
        updateThreadSettings,
        taskDefaults: { serviceTier: "fast", personality: "friendly" },
      }),
    );

    const view = render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/new",
            search: "?projectId=project",
            state: { newSessionProjectId: project.id, newSessionWorkspaceId: "first" },
          },
        ]}
      >
        <Routes>
          <Route
            path="/new"
            element={
              <>
                <NewSession projects={[project]} onOpenNavigation={() => undefined} />
                <Link to="/away">Покинуть подготовку</Link>
              </>
            }
          />
          <Route
            path="/away"
            element={<Link to="/new?projectId=project">Открыть проект снова</Link>}
          />
        </Routes>
      </MemoryRouter>,
    );

    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Сохрани после ухода" } });
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "saved.png", { type: "image/png" })] },
    });
    expect(await screen.findByAltText("saved.png")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Включить режим планирования" }));
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    expect(textbox).toHaveValue("Сохрани после ухода");

    fireEvent.click(screen.getByRole("link", { name: "Покинуть подготовку" }));
    expect(await screen.findByRole("link", { name: "Открыть проект снова" })).toBeInTheDocument();
    await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
    expect(drafts.save).toHaveBeenCalledWith(
      connectionSettings,
      project.id,
      expect.anything(),
      expect.objectContaining({
        submission: expect.objectContaining({
          draft: expect.objectContaining({
            input: "Сохрани после ухода",
            images: [
              expect.objectContaining({
                name: "saved.png",
                url: expect.stringMatching(/^data:image\/png/),
              }),
            ],
          }),
        }),
        settings: {
          collaborationMode: "plan",
          personality: "friendly",
        },
      }),
    );
    await act(async () => {
      abandonedCreation.resolve({
        thread: { ...thread, id: "abandoned", title: "Оставленная задача" },
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(sendReliable).toHaveBeenCalledWith(
      "abandoned",
      expect.objectContaining({
        input: "Сохрани после ухода",
        images: [expect.stringMatching(/^data:image\/png/)],
      }),
      expect.any(Function),
      expect.anything(),
    );
    expect(updateThreadSettings).toHaveBeenCalledWith("abandoned", {
      collaborationMode: "plan",
    });
    await waitFor(() => expect(drafts.delete).toHaveBeenCalled());
    expect(screen.getByRole("link", { name: "Открыть проект снова" })).toBeInTheDocument();
  });

  it("warns when the preparation cannot be stored locally", async () => {
    drafts.save.mockResolvedValue(false);
    connection.mockReturnValue(
      mockConnection({
        createProjectThread: vi.fn().mockReturnValue(new Promise(() => undefined)),
      }),
    );

    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Отправить" } });
    fireEvent.keyDown(textbox, { key: "Enter" });

    expect(
      await screen.findByText(
        "Локальное сохранение недоступно. Не закрывайте страницу до отправки сообщения.",
      ),
    ).toBeInTheDocument();
  });

  it("keeps the inspector closed until the user opens it", async () => {
    connection.mockReturnValue(
      mockConnection({
        createProjectThread: vi.fn().mockReturnValue(new Promise(() => undefined)),
      }),
    );
    renderNewSession();

    expect(screen.queryByLabelText("Сведения о новой задаче")).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Показать сведения" }));
    expect(await screen.findByLabelText("Сведения о новой задаче")).toBeInTheDocument();
  });

  it("strips the submitted message and keeps only a trailing character typed before staging completes", async () => {
    const stagingSave = deferred<boolean>();
    drafts.save.mockReturnValueOnce(stagingSave.promise).mockResolvedValue(true);
    const updateThreadDraft = vi.fn().mockResolvedValue(null);
    const delivery = deferred<"delivered">();
    let commit: (() => void) | undefined;
    const sendReliable = vi.fn((_id, _body, onCommitted) => {
      commit = onCommitted;
      return delivery.promise;
    });
    connection.mockReturnValue(
      mockConnection({
        updateThreadDraft,
        createProjectThread: vi.fn().mockResolvedValue({ thread }),
        sendReliable,
      }),
    );

    const view = renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Я вообще не знаю, помоги пожалуйста" } });
    fireEvent.change(view.container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["image"], "gift.png", { type: "image/png" })] },
    });
    expect(await screen.findByAltText("gift.png")).toBeInTheDocument();

    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(drafts.save).toHaveBeenCalledOnce());
    expect(textbox).toHaveValue("Я вообще не знаю, помоги пожалуйста");

    fireEvent.change(textbox, { target: { value: "Я вообще не знаю, помоги пожалуйстав" } });
    expect(textbox).toHaveValue("Я вообще не знаю, помоги пожалуйстав");

    await act(async () => {
      stagingSave.resolve(true);
    });

    await waitFor(() => expect(textbox).toHaveValue("в"));
    expect(screen.queryByAltText("gift.png")).not.toBeInTheDocument();
    expect(drafts.save).toHaveBeenCalledWith(
      connectionSettings,
      project.id,
      expect.objectContaining({ input: "в", images: [] }),
      expect.objectContaining({
        submission: expect.objectContaining({
          input: "Я вообще не знаю, помоги пожалуйста",
          staged: true,
        }),
      }),
    );

    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(sendReliable.mock.calls[0]?.[1]).toMatchObject({
      input: "Я вообще не знаю, помоги пожалуйста",
      images: [expect.stringMatching(/^data:image\/png/)],
    });
    act(() => commit?.());
    await act(async () => delivery.resolve("delivered"));
    expect(textbox).toHaveValue("в");
    await waitFor(() =>
      expect(updateThreadDraft).toHaveBeenCalledWith(
        thread.id,
        expect.objectContaining({ input: "в", images: [] }),
        expect.anything(),
      ),
    );
  });

  it("retains submitted text and a fast extra character when local persistence fails", async () => {
    const firstSave = deferred<boolean>();
    drafts.save.mockReturnValueOnce(firstSave.promise).mockResolvedValue(false);
    const createProjectThread = vi.fn();
    const sendReliable = vi.fn();
    connection.mockReturnValue(mockConnection({ createProjectThread, sendReliable }));

    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Я вообще не знаю, помоги пожалуйста" } });
    fireEvent.keyDown(textbox, { key: "Enter" });

    await waitFor(() => expect(drafts.save).toHaveBeenCalledOnce());
    fireEvent.change(textbox, { target: { value: "Я вообще не знаю, помоги пожалуйстав" } });
    await act(async () => firstSave.resolve(false));

    await waitFor(() =>
      expect(screen.getByText("Не удалось сохранить черновик на устройстве")).toBeInTheDocument(),
    );
    expect(textbox).toHaveValue("Я вообще не знаю, помоги пожалуйстав");
    expect(createProjectThread).not.toHaveBeenCalled();
    expect(sendReliable).not.toHaveBeenCalled();
  });

  it("restores submitted text merged with a pre-staging keystroke when delivery rejects after commit", async () => {
    const stagingSave = deferred<boolean>();
    drafts.save.mockReturnValueOnce(stagingSave.promise).mockResolvedValue(true);
    const delivery = deferred<"delivered">();
    let commit: (() => void) | undefined;
    const sendReliable = vi.fn((_id, _body, onCommitted) => {
      commit = onCommitted;
      return delivery.promise;
    });
    connection.mockReturnValue(
      mockConnection({
        createProjectThread: vi.fn().mockResolvedValue({ thread }),
        sendReliable,
      }),
    );

    renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Я вообще не знаю, помоги пожалуйста" } });
    fireEvent.keyDown(textbox, { key: "Enter" });
    await waitFor(() => expect(drafts.save).toHaveBeenCalledOnce());
    fireEvent.change(textbox, { target: { value: "Я вообще не знаю, помоги пожалуйстав" } });

    await act(async () => {
      stagingSave.resolve(true);
    });

    await waitFor(() => expect(textbox).toHaveValue("в"));
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    act(() => commit?.());
    await act(async () => delivery.reject(new Error("Delivery rejected")));

    await screen.findByText("Delivery rejected");
    expect(textbox).toHaveValue("Я вообще не знаю, помоги пожалуйста\n\nв");
  });
  it("renders only project workers in saved order and hides picker when empty, failed, or URL has workerId", async () => {
    const workers: WorkerProfile[] = [
      {
        id: "second",
        projectKey: "codex-nest",
        name: "Фронтенд",
        role: "Клиент и UI",
        instructions: "",
        settings: {},
        revision: 1,
      },
      {
        id: "first",
        projectKey: "codex-nest",
        name: "Бэкенд",
        role: "Сервер и API",
        instructions: "",
        settings: {},
        revision: 1,
      },
    ];
    const architect: WorkerProfile = {
      id: WORKER_ARCHITECT_ID,
      projectKey: null,
      name: "Архитектор",
      role: "Помогает создать работника",
      instructions: "",
      settings: {},
      revision: 1,
    };
    const catalogue: WorkerCatalogue = {
      common: [architect],
      projects: [
        { projectId: project.id, workers },
        {
          projectId: "other-project",
          workers: [{ ...workers[0]!, id: "foreign", name: "Чужой работник" }],
        },
      ],
    };
    const workerCatalogue = vi.fn().mockResolvedValue(catalogue);
    connection.mockReturnValue(mockConnection({ workerCatalogue }));
    const firstRender = renderNewSession();
    const picker = await screen.findByRole("group", { name: "Выбрать работника" });
    expect(workerCatalogue).toHaveBeenCalledWith([project.id]);
    const buttons = Array.from(picker.querySelectorAll("button"));
    expect(buttons.map((button) => button.textContent)).toEqual(["Фронтенд", "Бэкенд"]);
    expect(buttons.every((button) => button.getAttribute("aria-pressed") === "false")).toBe(true);
    expect(screen.queryByText("Архитектор")).not.toBeInTheDocument();
    expect(screen.queryByText("Чужой работник")).not.toBeInTheDocument();
    expect(document.querySelector(".workspace-worker")).toBeNull();
    firstRender.unmount();

    // Empty project worker list hides the strip.
    const emptyCatalogue = vi.fn().mockResolvedValue({
      common: [architect],
      projects: [{ projectId: project.id, workers: [] }],
    });
    connection.mockReturnValue(mockConnection({ workerCatalogue: emptyCatalogue }));
    const emptyRender = renderNewSession();
    await waitFor(() => expect(emptyCatalogue).toHaveBeenCalledWith([project.id]));
    expect(screen.queryByRole("group", { name: "Выбрать работника" })).not.toBeInTheDocument();
    emptyRender.unmount();

    // Failed workerCatalogue fails silently without error alert.
    const failedCatalogue = vi.fn().mockRejectedValue(new Error("Catalogue unavailable"));
    connection.mockReturnValue(mockConnection({ workerCatalogue: failedCatalogue }));
    const failedRender = renderNewSession();
    await waitFor(() => expect(failedCatalogue).toHaveBeenCalledWith([project.id]));
    expect(screen.queryByRole("group", { name: "Выбрать работника" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    failedRender.unmount();

    // URL with workerId never loads or renders the picker.
    const urlWorkerCatalogue = vi.fn().mockResolvedValue(catalogue);
    connection.mockReturnValue(mockConnection({ workerCatalogue: urlWorkerCatalogue }));
    renderNewSession(undefined, "second");
    await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    expect(urlWorkerCatalogue).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "Выбрать работника" })).not.toBeInTheDocument();
  });

  it("toggles project workers while preserving composer text, focus, and manually touched settings", async () => {
    const models: ModelOption[] = [
      {
        id: "gpt-default",
        displayName: "GPT Default",
        description: "",
        isDefault: true,
        reasoningEfforts: [
          { value: "low", description: null, isDefault: false },
          { value: "medium", description: null, isDefault: true },
          { value: "high", description: null, isDefault: false },
        ],
        serviceTiers: [],
        supportsPersonality: true,
      },
      {
        id: "gpt-alpha",
        displayName: "GPT Alpha",
        description: "",
        isDefault: false,
        reasoningEfforts: [
          { value: "low", description: null, isDefault: false },
          { value: "high", description: null, isDefault: true },
        ],
        serviceTiers: [],
        supportsPersonality: true,
      },
      {
        id: "gpt-beta",
        displayName: "GPT Beta",
        description: "",
        isDefault: false,
        reasoningEfforts: [
          { value: "low", description: null, isDefault: false },
          { value: "xhigh", description: null, isDefault: true },
        ],
        serviceTiers: [],
        supportsPersonality: true,
      },
    ];
    const alpha: WorkerProfile = {
      id: "alpha",
      projectKey: "codex-nest",
      name: "Фронтенд",
      role: "Клиент и UI",
      instructions: "",
      settings: {
        codex: {
          model: "gpt-alpha",
          reasoningEffort: "high",
          collaborationMode: "plan",
        },
      },
      revision: 1,
    };
    const beta: WorkerProfile = {
      id: "beta",
      projectKey: "codex-nest",
      name: "Бэкенд",
      role: "Сервер и API",
      instructions: "",
      settings: {
        codex: {
          model: "gpt-beta",
          reasoningEffort: "xhigh",
          collaborationMode: "default",
        },
      },
      revision: 1,
    };
    const workerCatalogue = vi.fn().mockResolvedValue({
      common: [],
      projects: [{ projectId: project.id, workers: [alpha, beta] }],
    });
    const updateThreadSettings = vi.fn(async (_id, patch) => ({
      ...thread,
      settings: { ...thread.settings, ...patch },
    }));
    const createProjectThread = vi.fn().mockResolvedValue({
      thread: {
        ...thread,
        workerSession: { workerId: beta.id, name: beta.name, projectKey: beta.projectKey },
        settings: { model: "gpt-beta", reasoningEffort: "xhigh", collaborationMode: "default" },
      },
    });
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    connection.mockReturnValue(
      mockConnection({
        models,
        workerCatalogue,
        updateThreadSettings,
        createProjectThread,
        sendReliable,
      }),
    );

    renderNewSession();
    const textbox = (await screen.findByRole("textbox", {
      name: "Сообщение для Codex",
    })) as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: "Не теряй набранный текст" } });
    textbox.focus();
    expect(document.activeElement).toBe(textbox);

    const alphaButton = await screen.findByRole("button", { name: "Фронтенд" });
    const betaButton = screen.getByRole("button", { name: "Бэкенд" });
    expect(alphaButton).toHaveAttribute("title", "Фронтенд — Клиент и UI");

    // MouseDown on chip keeps focus in the composer textarea.
    const mouseDownEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    alphaButton.dispatchEvent(mouseDownEvent);
    expect(mouseDownEvent.defaultPrevented).toBe(true);
    fireEvent.click(alphaButton);

    expect(alphaButton).toHaveAttribute("aria-pressed", "true");
    expect(betaButton).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelector(".workspace-worker-name")).toHaveTextContent("Фронтенд");
    expect(textbox.value).toBe("Не теряй набранный текст");
    expect(screen.getByRole("button", { name: "Выключить режим планирования" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const modelButton = screen.getByRole("button", { name: "Модель и уровень рассуждений" });
    expect(modelButton).toHaveAttribute("title", "GPT Alpha · high");

    // Manually change reasoning effort to low; this manual edit must survive worker switching/deselection.
    fireEvent.click(modelButton);
    fireEvent.click(await screen.findByRole("radio", { name: "low" }));
    fireEvent.click(modelButton);
    expect(modelButton).toHaveAttribute("title", "GPT Alpha · low");

    // Switch to Beta: untouched model & collaborationMode update to Beta; manual reasoningEffort stays low.
    fireEvent.click(betaButton);
    expect(betaButton).toHaveAttribute("aria-pressed", "true");
    expect(alphaButton).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelector(".workspace-worker-name")).toHaveTextContent("Бэкенд");
    expect(screen.getByRole("button", { name: "Включить режим планирования" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(modelButton).toHaveAttribute("title", "GPT Beta · low");
    expect(textbox.value).toBe("Не теряй набранный текст");

    // Clicking Beta again deselects it: header resets, untouched model returns to default, manual effort persists.
    fireEvent.click(betaButton);
    expect(betaButton).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelector(".workspace-worker")).toBeNull();
    expect(modelButton).toHaveAttribute("title", "GPT Default · low");
    expect(textbox.value).toBe("Не теряй набранный текст");

    // Re-select Beta and send: manual reasoningEffort=low overrides Beta's server default xhigh.
    fireEvent.click(betaButton);
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
    expect(createProjectThread).toHaveBeenCalledWith(
      project.id,
      expect.any(String),
      expect.objectContaining({ input: "Не теряй набранный текст" }),
      "beta",
    );
    await waitFor(() =>
      expect(updateThreadSettings).toHaveBeenCalledWith(thread.id, { reasoningEffort: "low" }),
    );
  });

  it("sends text with picked worker without Kanban card and clears shared project draft", async () => {
    const worker: WorkerProfile = {
      id: "frontend",
      projectKey: "codex-nest",
      name: "Фронтенд",
      role: "UI",
      instructions: "",
      settings: {},
      revision: 1,
    };
    const creation = deferred<{ thread: ThreadSummary }>();
    const createProjectThread = vi.fn().mockReturnValue(creation.promise);
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    const readProjectDraft = vi.fn().mockResolvedValue({
      input: "Сохранённый черновик проекта",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 42,
    } satisfies ThreadDraft);
    const workerCatalogue = vi.fn().mockResolvedValue({
      common: [],
      projects: [{ projectId: project.id, workers: [worker] }],
    });
    const context = mockConnection({
      createProjectThread,
      sendReliable,
      readProjectDraft,
      workerCatalogue,
    });
    connection.mockReturnValue(context);

    renderNewSession();
    const textbox = (await screen.findByRole("textbox", {
      name: "Сообщение для Codex",
    })) as HTMLTextAreaElement;
    await waitFor(() => expect(textbox.value).toBe("Сохранённый черновик проекта"));

    const chip = await screen.findByRole("button", { name: "Фронтенд" });
    fireEvent.click(chip);
    expect(textbox.value).toBe("Сохранённый черновик проекта");

    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));
    // Picker hides as soon as submission starts.
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "Выбрать работника" })).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
    expect(createProjectThread).toHaveBeenCalledWith(
      project.id,
      expect.any(String),
      expect.objectContaining({ input: "Сохранённый черновик проекта" }),
      "frontend",
    );

    creation.resolve({
      thread: {
        ...thread,
        workerSession: { workerId: worker.id, name: worker.name, projectKey: worker.projectKey },
      },
    });
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(context.api.createKanbanCard).not.toHaveBeenCalled();
    expect(sendReliable).toHaveBeenCalledWith(
      thread.id,
      expect.objectContaining({
        input: "Сохранённый черновик проекта",
        projectDraft: { projectId: project.id, updatedAt: 42 },
      }),
      expect.any(Function),
      expect.objectContaining({ projectId: project.id }),
    );
    expect(sendReliable.mock.calls[0]?.[3]?.workerId).toBeUndefined();
    await waitFor(() =>
      expect(drafts.delete).toHaveBeenCalledWith(connectionSettings, project.id, undefined),
    );
  });

  it("sends text as ordinary session with Kanban card when no worker is selected", async () => {
    const worker: WorkerProfile = {
      id: "frontend",
      projectKey: "codex-nest",
      name: "Фронтенд",
      role: "UI",
      instructions: "",
      settings: {},
      revision: 1,
    };
    const createProjectThread = vi.fn().mockResolvedValue({ thread });
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    const workerCatalogue = vi.fn().mockResolvedValue({
      common: [],
      projects: [{ projectId: project.id, workers: [worker] }],
    });
    const context = mockConnection({ createProjectThread, sendReliable, workerCatalogue });
    connection.mockReturnValue(context);

    renderNewSession();
    const chip = await screen.findByRole("button", { name: "Фронтенд" });
    // Select then deselect to confirm full return to ordinary session.
    fireEvent.click(chip);
    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-pressed", "false");

    const textbox = screen.getByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Обычная задача" } });
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
    expect(createProjectThread).toHaveBeenCalledWith(project.id, expect.any(String), undefined);
    await waitFor(() =>
      expect(context.api.createKanbanCard).toHaveBeenCalledWith(project.id, {
        description: "Обычная задача",
        clientCreationId: `session:${thread.id}`,
        threadId: thread.id,
      }),
    );
  });

  it("sends first voice message with a picked worker without creating a Kanban card", async () => {
    const worker: WorkerProfile = {
      id: "frontend",
      projectKey: "codex-nest",
      name: "Фронтенд",
      role: "UI",
      instructions: "",
      settings: {},
      revision: 1,
    };
    installRecorder();
    const creation = deferred<{ thread: ThreadSummary }>();
    const upload = deferred<void>();
    const createProjectThread = vi.fn().mockReturnValue(creation.promise);
    const queueVoiceRecording = vi.fn().mockReturnValue(upload.promise);
    const readProjectDraft = vi.fn().mockResolvedValue({
      input: "Контекст голосом",
      images: [],
      goalMode: false,
      annotations: [],
      updatedAt: 77,
    } satisfies ThreadDraft);
    const workerCatalogue = vi.fn().mockResolvedValue({
      common: [],
      projects: [{ projectId: project.id, workers: [worker] }],
    });
    const context = mockConnection({
      createProjectThread,
      queueVoiceRecording,
      readProjectDraft,
      workerCatalogue,
    });
    connection.mockReturnValue(context);

    renderNewSession(voiceConfig);
    const textbox = (await screen.findByRole("textbox", {
      name: "Сообщение для Codex",
    })) as HTMLTextAreaElement;
    await waitFor(() => expect(textbox.value).toBe("Контекст голосом"));

    fireEvent.click(await screen.findByRole("button", { name: "Фронтенд" }));
    fireEvent.click(screen.getByRole("button", { name: "Начать запись" }));
    const stop = await screen.findByRole("button", { name: "Остановить запись" });
    fireEvent.click(stop);

    expect(await screen.findByRole("status", { name: "Отправляем запись" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Выбрать работника" })).not.toBeInTheDocument();

    await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
    expect(createProjectThread).toHaveBeenCalledWith(
      project.id,
      expect.any(String),
      expect.objectContaining({ input: "Контекст голосом" }),
      "frontend",
    );

    creation.resolve({
      thread: {
        ...thread,
        workerSession: { workerId: worker.id, name: worker.name, projectKey: worker.projectKey },
      },
    });
    await waitFor(() => expect(queueVoiceRecording).toHaveBeenCalledOnce());
    expect(context.api.createKanbanCard).not.toHaveBeenCalled();

    upload.resolve();
    await waitFor(() =>
      expect(drafts.delete).toHaveBeenCalledWith(connectionSettings, project.id, undefined),
    );
    await waitFor(() =>
      expect(context.api.updateProjectDraft).toHaveBeenCalledWith(
        project.id,
        expect.objectContaining({ input: "Контекст голосом" }),
        expect.objectContaining({ input: "" }),
        { expectedUpdatedAt: 77 },
      ),
    );
  });

  it("scrolls overflowing worker picker horizontally on vertical wheel and reveals chips on focus or click", async () => {
    const workers: WorkerProfile[] = [
      {
        id: "w1",
        projectKey: "codex-nest",
        name: "Тимлид",
        role: "Координация",
        instructions: "",
        settings: {},
        revision: 1,
      },
      {
        id: "w2",
        projectKey: "codex-nest",
        name: "Фронтенд",
        role: "Клиент",
        instructions: "",
        settings: {},
        revision: 1,
      },
      {
        id: "w3",
        projectKey: "codex-nest",
        name: "Бэкенд",
        role: "Сервер",
        instructions: "",
        settings: {},
        revision: 1,
      },
    ];
    const workerCatalogue = vi.fn().mockResolvedValue({
      common: [],
      projects: [{ projectId: project.id, workers }],
    });
    connection.mockReturnValue(mockConnection({ workerCatalogue }));

    renderNewSession();
    const picker = await screen.findByRole("group", { name: "Выбрать работника" });
    Object.defineProperty(picker, "clientWidth", { configurable: true, value: 300 });
    Object.defineProperty(picker, "scrollWidth", { configurable: true, value: 300 });
    picker.scrollLeft = 0;

    // Non-overflowing strip disables overflow and edge masks so shadows are never clipped.
    fireEvent.scroll(picker);
    expect(picker.dataset.overflow).toBe("false");
    expect(picker.style.getPropertyValue("--worker-picker-fade-left")).toBe("0px");
    expect(picker.style.getPropertyValue("--worker-picker-fade-right")).toBe("0px");

    // Overflowing strip activates directional fade (outer shadow tail at 0, full fade where hidden).
    Object.defineProperty(picker, "scrollWidth", { configurable: true, value: 600 });
    fireEvent.scroll(picker);
    expect(picker.dataset.overflow).toBe("true");
    expect(picker.style.getPropertyValue("--worker-picker-fade-left")).toBe("16px");
    expect(picker.style.getPropertyValue("--worker-picker-fade-right")).toBe("32px");

    // Vertical wheel translates into horizontal scrollLeft and prevents default vertical scroll.
    const wheelEvent = new WheelEvent("wheel", {
      deltaY: 120,
      deltaX: 0,
      bubbles: true,
      cancelable: true,
    });
    picker.dispatchEvent(wheelEvent);
    expect(wheelEvent.defaultPrevented).toBe(true);
    expect(picker.scrollLeft).toBe(120);
    expect(picker.style.getPropertyValue("--worker-picker-fade-left")).toBe("32px");
    expect(picker.style.getPropertyValue("--worker-picker-fade-right")).toBe("32px");

    // Horizontal wheel is not hijacked.
    const horizontalWheel = new WheelEvent("wheel", {
      deltaX: 80,
      deltaY: 10,
      bubbles: true,
      cancelable: true,
    });
    picker.dispatchEvent(horizontalWheel);
    expect(horizontalWheel.defaultPrevented).toBe(false);

    // Focusing a partially clipped right chip explicitly scrolls container clear of the fade zone.
    const thirdChip = screen.getByRole("button", { name: "Бэкенд" });
    vi.spyOn(picker, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 300,
      top: 0,
      bottom: 50,
      width: 300,
      height: 50,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(thirdChip, "getBoundingClientRect").mockReturnValue({
      left: 240,
      right: 330,
      top: 10,
      bottom: 44,
      width: 90,
      height: 34,
      x: 240,
      y: 10,
      toJSON: () => ({}),
    });
    fireEvent.focus(thirdChip);
    // itemRight = 120 + 330 = 450; target = 450 - 300 + (32 + 10) = 192.
    expect(picker.scrollLeft).toBe(192);
  });

  it("persists picked worker across reload during pending text submission without creating a Kanban card", async () => {
    const worker: WorkerProfile = {
      id: "frontend",
      projectKey: "codex-nest",
      name: "Фронтенд",
      role: "UI",
      instructions: "",
      settings: {},
      revision: 1,
    };
    const pendingCreation = deferred<{ thread: ThreadSummary }>();
    const createProjectThread = vi.fn().mockReturnValue(pendingCreation.promise);
    const workerCatalogue = vi.fn().mockResolvedValue({
      common: [],
      projects: [{ projectId: project.id, workers: [worker] }],
    });
    const firstContext = mockConnection({ createProjectThread, workerCatalogue });
    connection.mockReturnValue(firstContext);

    const firstRender = renderNewSession();
    const textbox = await screen.findByRole("textbox", { name: "Сообщение для Codex" });
    fireEvent.change(textbox, { target: { value: "Перезагрузка при создании" } });
    fireEvent.click(await screen.findByRole("button", { name: "Фронтенд" }));
    fireEvent.click(screen.getByRole("button", { name: "Отправить" }));

    await waitFor(() =>
      expect(drafts.save.mock.calls.some((call) => call[3]?.submission?.staged)).toBe(true),
    );
    const stagedSave = drafts.save.mock.calls.find((call) => call[3]?.submission?.staged)![3];
    expect(stagedSave.workerId).toBeUndefined();
    expect(stagedSave.selectedWorkerId).toBe("frontend");
    expect(stagedSave.selectedWorkerSession).toEqual({
      workerId: "frontend",
      name: "Фронтенд",
      projectKey: "codex-nest",
    });
    firstRender.unmount();

    // Simulate reload on /new?projectId=project with the saved local draft.
    const storedDraft: LocalNewSessionDraft = {
      key: `new-session:${project.id}`,
      connectionKey: "k",
      projectId: project.id,
      selectedWorkerId: stagedSave.selectedWorkerId,
      selectedWorkerSession: stagedSave.selectedWorkerSession,
      clientCreationId: stagedSave.clientCreationId,
      value: { input: "", images: [], goalMode: false, annotations: [] },
      phase: "creating",
      threadId: null,
      thread: null,
      revision: 1,
      settings: stagedSave.settings,
      submission: stagedSave.submission,
      updatedAt: Date.now(),
    };
    drafts.load.mockResolvedValue(storedDraft);
    const recoveredCreate = vi.fn().mockResolvedValue({
      thread: {
        ...thread,
        workerSession: { workerId: worker.id, name: worker.name, projectKey: worker.projectKey },
      },
    });
    const sendReliable = vi.fn().mockResolvedValue("delivered");
    const reloadContext = mockConnection({
      createProjectThread: recoveredCreate,
      sendReliable,
      workerCatalogue,
    });
    connection.mockReturnValue(reloadContext);

    renderNewSession();
    await waitFor(() => expect(recoveredCreate).toHaveBeenCalledOnce());
    expect(document.querySelector(".workspace-worker-name")).toHaveTextContent("Фронтенд");
    expect(recoveredCreate).toHaveBeenCalledWith(
      project.id,
      stagedSave.clientCreationId,
      expect.objectContaining({ input: "Перезагрузка при создании" }),
      "frontend",
    );
    await waitFor(() => expect(sendReliable).toHaveBeenCalledOnce());
    expect(reloadContext.api.createKanbanCard).not.toHaveBeenCalled();
  });

  it("persists picked worker across reload during pending voice submission without creating a Kanban card", async () => {
    const worker: WorkerProfile = {
      id: "frontend",
      projectKey: "codex-nest",
      name: "Фронтенд",
      role: "UI",
      instructions: "",
      settings: {},
      revision: 1,
    };
    const storedVoiceDraft: LocalNewSessionDraft = {
      key: `new-session:${project.id}`,
      connectionKey: "k",
      projectId: project.id,
      selectedWorkerId: "frontend",
      selectedWorkerSession: {
        workerId: "frontend",
        name: "Фронтенд",
        projectKey: "codex-nest",
      },
      clientCreationId: "voice-creation-id",
      value: { input: "Голосовой контекст", images: [], goalMode: false, annotations: [] },
      phase: "creating",
      threadId: null,
      thread: null,
      revision: 1,
      settings: { collaborationMode: "default" },
      voiceSubmission: {
        recording: {
          id: "rec-1",
          audio: new Blob(["voice"], { type: "audio/webm" }),
          durationMs: 12_000,
          selection: { start: 0, end: 0 },
        },
        draft: { input: "Голосовой контекст", images: [], goalMode: false, annotations: [] },
      },
      updatedAt: Date.now(),
    };
    drafts.load.mockResolvedValue(storedVoiceDraft);
    const createProjectThread = vi.fn().mockResolvedValue({
      thread: {
        ...thread,
        workerSession: { workerId: worker.id, name: worker.name, projectKey: worker.projectKey },
      },
    });
    const queueVoiceRecording = vi.fn().mockResolvedValue(undefined);
    const reloadContext = mockConnection({ createProjectThread, queueVoiceRecording });
    connection.mockReturnValue(reloadContext);

    renderNewSession(voiceConfig);
    await waitFor(() => expect(createProjectThread).toHaveBeenCalledOnce());
    expect(createProjectThread).toHaveBeenCalledWith(
      project.id,
      "voice-creation-id",
      expect.objectContaining({ input: "Голосовой контекст" }),
      "frontend",
    );
    await waitFor(() => expect(queueVoiceRecording).toHaveBeenCalledOnce());
    expect(reloadContext.api.createKanbanCard).not.toHaveBeenCalled();
  });
});

function renderNewSession(transcriptionConfig?: TranscriptionConfigResponse, workerId?: string) {
  return render(newSessionElement(transcriptionConfig, workerId));
}

function newSessionElement(transcriptionConfig?: TranscriptionConfigResponse, workerId?: string) {
  return (
    <MemoryRouter
      initialEntries={[
        {
          pathname: "/new",
          search: workerId ? `?projectId=project&workerId=${workerId}` : "?projectId=project",
          state: { newSessionProjectId: project.id },
        },
      ]}
    >
      <Routes>
        <Route
          path="*"
          element={<PersistentNewSessionRoute transcriptionConfig={transcriptionConfig} />}
        />
      </Routes>
    </MemoryRouter>
  );
}

function PersistentNewSessionRoute({
  transcriptionConfig,
}: {
  transcriptionConfig?: TranscriptionConfigResponse;
}) {
  const location = useLocation();
  return (
    <>
      <NewSession
        projects={[project]}
        onOpenNavigation={() => undefined}
        transcriptionConfig={transcriptionConfig}
        transcriptionProvider={transcriptionConfig?.provider}
      />
      {location.pathname.startsWith("/threads/") && <div>Созданная сессия</div>}
    </>
  );
}

function mockConnection({
  readProjectDraft = vi.fn().mockResolvedValue(null),
  updateProjectDraft = vi.fn(async (_id, base, value) => ({
    ...mergeProjectDraft(base, base, value),
    updatedAt: Date.now(),
  })),
  uploadProjectAttachment = vi.fn(),
  createProjectThread = vi.fn(),
  uploadAttachment = vi.fn(),
  models = [],
  readThread = vi.fn(),
  sendQueuedNow = vi.fn(),
  sendReliable = vi.fn(),
  taskDefaults,
  updateThreadSettings = vi.fn(),
  updateThreadDraft = vi.fn(),
  dispatch = vi.fn(),
  queueVoiceRecording = vi.fn(),
  createKanbanCard = vi.fn().mockResolvedValue({}),
  workerCatalogue = vi.fn().mockResolvedValue({ common: [], projects: [] }),
}: {
  readProjectDraft?: ReturnType<typeof vi.fn>;
  updateProjectDraft?: ReturnType<typeof vi.fn>;
  uploadProjectAttachment?: ReturnType<typeof vi.fn>;
  createProjectThread?: ReturnType<typeof vi.fn>;
  uploadAttachment?: ReturnType<typeof vi.fn>;
  models?: ModelOption[];
  readThread?: ReturnType<typeof vi.fn>;
  sendQueuedNow?: ReturnType<typeof vi.fn>;
  sendReliable?: ReturnType<typeof vi.fn>;
  taskDefaults?: {
    model?: string;
    titleModel?: string;
    serviceTier?: string;
    personality?: string;
  };
  updateThreadSettings?: ReturnType<typeof vi.fn>;
  updateThreadDraft?: ReturnType<typeof vi.fn>;
  dispatch?: ReturnType<typeof vi.fn>;
  queueVoiceRecording?: ReturnType<typeof vi.fn>;
  createKanbanCard?: ReturnType<typeof vi.fn>;
  workerCatalogue?: ReturnType<typeof vi.fn>;
}) {
  return {
    api: {
      readProjectDraft,
      updateProjectDraft,
      uploadProjectAttachment,
      createProjectThread,
      createKanbanCard,
      workerCatalogue,
      uploadAttachment,
      readThread,
      sendQueuedNow,
      settings: connectionSettings,
      transcribe: vi.fn(),
      updateThreadDraft,
      updateThreadSettings,
    },
    dispatch,
    sendReliable,
    queueVoiceRecording,
    state: {
      details: {},
      snapshot: { connection: { state: "ready" }, models, taskDefaults, threads: [] },
      network: "connected",
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

const voiceConfig = {
  providers: ["local"],
  provider: "local",
  inputMode: "record",
  vocabulary: "",
  maxRecordingSeconds: 300,
  maxUploadBytes: 24 * 1024 * 1024,
} as TranscriptionConfigResponse;

function installRecorder() {
  const start = vi.fn();
  const stop = vi.fn();
  class Recorder extends EventTarget {
    static isTypeSupported() {
      return true;
    }
    state = "inactive";
    constructor(
      _stream: MediaStream,
      readonly options: MediaRecorderOptions,
    ) {
      super();
    }
    start() {
      this.state = "recording";
      start();
    }
    stop() {
      if (this.state === "inactive") return;
      this.state = "inactive";
      stop();
      const event = new Event("dataavailable");
      Object.defineProperty(event, "data", {
        value: new Blob(["voice"], { type: this.options.mimeType }),
      });
      this.dispatchEvent(event);
      this.dispatchEvent(new Event("stop"));
    }
  }
  vi.stubGlobal("MediaRecorder", Recorder);
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop() {} }] }));
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  return { start, stop, getUserMedia };
}
