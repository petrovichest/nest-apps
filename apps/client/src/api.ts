import { application } from "./application";
import { pastedText } from "@codexnest/protocol";
import type {
  AppUpdateStatus,
  AttentionResponse,
  UpdateUserInputDraftRequest,
  UserInputDraft,
  UserInputVoiceTarget,
  CodexRateLimitsResponse,
  CodexManagementStatus,
  CodexAccountsStatus,
  CodexLoginStatus,
  ClaudeAccountsStatus,
  ClaudeLoginStatus,
  ClaudeProxyInput,
  ClaudeProxyTestResult,
  CreateClaudeLoginRequest,
  CreateDirectoryRequest,
  CreateGeminiLoginRequest,
  CreateProjectRequest,
  CreateProjectThreadResponse,
  DirectoryListing,
  DismissPlanRequest,
  ForceRestartAccepted,
  GeminiAccountLoginStatus,
  GeminiAccountsStatus,
  GeminiConnectionStatus,
  GitChangesSummary,
  GlobalPermissionSettings,
  HealthResponse,
  ImportGeminiTokenRequest,
  OpenConnectionStatus,
  OpenRouterEndpoint,
  OpenProxyStatus,
  OpenProxyTestResult,
  MarkReadRequest,
  MarkViewedRequest,
  MoveProjectRequest,
  Project,
  QueuedMessage,
  QueueMessageRequest,
  RefreshThreadResponse,
  StartTurnRequest,
  SkillsCatalogResponse,
  SummaryResponse,
  SessionReference,
  ThreadDetail,
  ThreadArtifactsResponse,
  ThreadDraft,
  ThreadGoal,
  ThreadFileAttachment,
  ThreadHistoryPage,
  ThreadSummary,
  ThreadSearchPage,
  ThreadSearchScope,
  ThreadOccurrencesPage,
  ThreadSearchTurn,
  TurnItemsResponse,
  TranscriptionConfigResponse,
  TranscriptionResponse,
  UpdateTranscriptionSettingsRequest,
  TurnStartResult,
  UiLanguageSettings,
  UpdateGlobalPermissionSettingsRequest,
  UpdateCodexProxyRequest,
  UpdateQueuedMessageRequest,
  UpdateSkillConfigRequest,
  UpdateSkillConfigResponse,
  UpdateTaskDefaultsRequest,
  UpdateThreadDraftRequest,
  UpdateThreadGoalRequest,
  UpdateThreadSettingsRequest,
  UpdateThreadRequest,
  UpdateUiLanguageRequest,
  TaskDefaults,
  TelegramBotConfigResponse,
  TelegramBotTestRequest,
  TelegramBotTestResponse,
  UpdateTelegramBotConfigRequest,
  VoiceTranscriptionJob,
  VoiceTranscriptionMode,
  KanbanBoard,
  UpdateWorkerRequest,
  WorkerCatalogue,
  WorkerProcess,
  WorkerDetails,
  WorkerMemoryEntry,
  WorkerProfile,
  WorkerProposal,
  KanbanImageInput,
  CreateKanbanCardRequest,
  UpdateKanbanCardRequest,
  CreateKanbanStageRequest,
  UpdateKanbanStageRequest,
  KanbanActionRequest,
  ApproveScheduledTaskProposalRequest,
  ApproveScheduledTaskProposalResponse,
  CreateScheduledTaskRequest,
  ScheduledTask,
  ScheduledTaskProposalResponse,
  ScheduledTasksResponse,
  TransferScheduledTaskRequest,
  UpdateScheduledTaskMemoryRequest,
  UpdateScheduledTaskRequest,
} from "@codexnest/protocol";

import type { ConnectionSettings } from "./storage";
import { readInitialLanguage, translate } from "./i18n";
import {
  normalizeForkOperationDetail,
  type ForkEstimateResponse,
  type ForkMode,
  type ForkOperationDetail,
  type ForkOperationSummary,
} from "./forks";

export class ApiClient {
  constructor(public readonly settings: ConnectionSettings) {}

  health(): Promise<HealthResponse> {
    return this.request("/api/v1/health", { authenticated: !application.isCodex });
  }

  summary(): Promise<SummaryResponse> {
    return this.request("/api/v1/summary");
  }

  readSessionReference(threadId: string): Promise<SessionReference> {
    return this.request(`/api/v1/threads/${encodeURIComponent(threadId)}/reference`);
  }

  searchThreads(
    query: string,
    archived: boolean,
    cursor?: string,
    scope: ThreadSearchScope = "messages",
  ): Promise<ThreadSearchPage> {
    const params = new URLSearchParams({ q: query, archived: String(archived), scope });
    if (cursor) params.set("cursor", cursor);
    return this.request(`/api/v1/threads/search?${params}`);
  }

  searchOccurrences(
    threadId: string,
    query: string,
    cursor?: string,
  ): Promise<ThreadOccurrencesPage> {
    const params = new URLSearchParams({ q: query });
    if (cursor) params.set("cursor", cursor);
    return this.request(`/api/v1/threads/${encodeURIComponent(threadId)}/search?${params}`);
  }

  readSearchTurn(threadId: string, turnId: string, cursor: string): Promise<ThreadSearchTurn> {
    const params = new URLSearchParams({ cursor });
    return this.request(
      `/api/v1/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}?${params}`,
    );
  }

  readAppSettings(): Promise<AppUpdateStatus> {
    return this.request("/api/v1/settings/app");
  }

  checkAppUpdate(): Promise<AppUpdateStatus> {
    return this.request("/api/v1/settings/app/check", { method: "POST", timeoutMs: null });
  }

  updateApp(): Promise<AppUpdateStatus> {
    return this.request("/api/v1/settings/app/update", { method: "POST", timeoutMs: null });
  }

  forceRestartApp(): Promise<ForceRestartAccepted> {
    return this.request("/api/v1/settings/app/force-restart", {
      method: "POST",
      timeoutMs: 10_000,
    });
  }

  readTranscriptionConfig(): Promise<TranscriptionConfigResponse> {
    return this.request("/api/v1/transcriptions/config");
  }

  updateTranscriptionSettings(
    body: UpdateTranscriptionSettingsRequest,
  ): Promise<TranscriptionConfigResponse> {
    return this.request("/api/v1/settings/transcription", { method: "PUT", body });
  }

  transcribe(audio: Blob, recordingDurationMs?: number): Promise<TranscriptionResponse> {
    return this.request("/api/v1/transcriptions", {
      method: "POST",
      rawBody: audio,
      contentType: audio.type,
      headers:
        recordingDurationMs === undefined
          ? undefined
          : {
              "X-CodexNest-Audio-Duration-Ms": String(Math.max(1, Math.round(recordingDurationMs))),
            },
      timeoutMs: null,
    });
  }

  async createVoiceTranscription(
    threadId: string,
    audio: Blob,
    options: {
      recordingDurationMs: number;
      mode: VoiceTranscriptionMode;
      selectionStart: number;
      selectionEnd: number;
      draftUpdatedAt: number | null;
      clientUploadId: string;
      dismissUserInput?: QueuedMessage["dismissUserInput"];
      userInput?: UserInputVoiceTarget;
    },
  ): Promise<VoiceTranscriptionJob | null> {
    const query = new URLSearchParams({
      mode: options.mode,
      selectionStart: String(options.selectionStart),
      selectionEnd: String(options.selectionEnd),
      draftUpdatedAt: options.draftUpdatedAt === null ? "none" : String(options.draftUpdatedAt),
      clientUploadId: options.clientUploadId,
    });
    if (options.dismissUserInput) {
      query.set("dismissUserInput", JSON.stringify(options.dismissUserInput));
    }
    if (options.userInput) query.set("userInput", JSON.stringify(options.userInput));
    const response = await this.request<
      VoiceTranscriptionJob | { job?: VoiceTranscriptionJob | null } | null | undefined
    >(`/api/v1/threads/${encodeURIComponent(threadId)}/voice-transcriptions?${query}`, {
      method: "POST",
      rawBody: audio,
      contentType: audio.type,
      headers: {
        "X-CodexNest-Audio-Duration-Ms": String(
          Math.max(1, Math.round(options.recordingDurationMs)),
        ),
      },
      timeoutMs: 60_000,
    });
    return normalizeVoiceTranscriptionResponse(response);
  }

  cancelVoiceTranscription(threadId: string): Promise<void> {
    return this.request(`/api/v1/threads/${encodeURIComponent(threadId)}/voice-transcriptions`, {
      method: "DELETE",
    });
  }

  submitUserInputVoices(
    threadId: string,
    draftKey: string,
    body: { draft: UpdateUserInputDraftRequest; recordingIds: string[]; clientMessageId: string },
  ): Promise<void> {
    return this.request(
      `/api/v1/threads/${encodeURIComponent(threadId)}/user-input/${encodeURIComponent(draftKey)}/submit`,
      { method: "POST", body },
    );
  }

  cancelUserInputSubmission(threadId: string, draftKey: string): Promise<void> {
    return this.request(
      `/api/v1/threads/${encodeURIComponent(threadId)}/user-input/${encodeURIComponent(draftKey)}/submit`,
      { method: "DELETE" },
    );
  }

  retryVoiceTranscription(threadId: string, jobId: string): Promise<void> {
    return this.request(
      `/api/v1/threads/${encodeURIComponent(threadId)}/voice-transcriptions/${encodeURIComponent(jobId)}/retry`,
      { method: "POST" },
    );
  }

  retryUserInputRecording(threadId: string, jobId: string): Promise<void> {
    return this.retryVoiceTranscription(threadId, jobId);
  }

  readCodexRateLimits(): Promise<CodexRateLimitsResponse> {
    return this.request("/api/v1/codex/rate-limits");
  }

  readCodexSettings(): Promise<CodexManagementStatus> {
    return this.request("/api/v1/settings/codex");
  }

  readClaudeAccounts(): Promise<ClaudeAccountsStatus> {
    return this.request("/api/v1/settings/claude");
  }

  readCodexAccounts(): Promise<CodexAccountsStatus> {
    return this.request("/api/v1/settings/codex/accounts");
  }

  refreshCodexAccounts(accountId?: string): Promise<CodexAccountsStatus> {
    return this.request("/api/v1/settings/codex/accounts/refresh", {
      method: "POST",
      body: accountId ? { accountId } : {},
      timeoutMs: null,
    });
  }

  selectCodexAccount(accountId: string): Promise<CodexAccountsStatus> {
    return this.request(`/api/v1/settings/codex/accounts/${encodeURIComponent(accountId)}/select`, {
      method: "POST",
      timeoutMs: null,
    });
  }

  removeCodexAccount(accountId: string): Promise<CodexAccountsStatus> {
    return this.request(`/api/v1/settings/codex/accounts/${encodeURIComponent(accountId)}`, {
      method: "DELETE",
    });
  }

  updateCodexAutoSwitch(autoSwitch: boolean): Promise<CodexAccountsStatus> {
    return this.request("/api/v1/settings/codex/accounts", {
      method: "PATCH",
      body: { autoSwitch },
    });
  }
  updateCodexWarmLimits(warmLimits: boolean): Promise<CodexAccountsStatus> {
    return this.request("/api/v1/settings/codex/accounts", {
      method: "PATCH",
      body: { warmLimits },
    });
  }
  updateCodexAccountProxy(
    accountId: string,
    proxy: ClaudeProxyInput,
  ): Promise<CodexAccountsStatus> {
    return this.request(`/api/v1/settings/codex/accounts/${encodeURIComponent(accountId)}`, {
      method: "PATCH",
      body: { proxy },
      timeoutMs: null,
    });
  }
  updateCodexAccountReserve(accountId: string, reserve: boolean): Promise<CodexAccountsStatus> {
    return this.request(`/api/v1/settings/codex/accounts/${encodeURIComponent(accountId)}`, {
      method: "PATCH",
      body: { reserve },
    });
  }
  testCodexProxy(proxy: ClaudeProxyInput): Promise<ClaudeProxyTestResult> {
    return this.request("/api/v1/settings/codex/accounts/proxy/test", {
      method: "POST",
      body: { proxy },
      timeoutMs: 25_000,
    });
  }
  startCodexLogin(
    input: { accountId?: string; proxy?: ClaudeProxyInput } = {},
  ): Promise<CodexLoginStatus> {
    return this.request("/api/v1/settings/codex/accounts/logins", {
      method: "POST",
      body: input,
      timeoutMs: null,
    });
  }

  readCodexLogin(id: string): Promise<CodexLoginStatus> {
    return this.request(`/api/v1/settings/codex/accounts/logins/${encodeURIComponent(id)}`);
  }

  cancelCodexLogin(id: string): Promise<CodexLoginStatus> {
    return this.request(`/api/v1/settings/codex/accounts/logins/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  readOpenRouterEndpoints(model: string): Promise<OpenRouterEndpoint[]> {
    return this.request(`/api/v1/openrouter/endpoints?${new URLSearchParams({ model })}`);
  }

  readOpenConnection(): Promise<OpenConnectionStatus> {
    return this.request("/api/v1/settings/open");
  }

  saveOpenKey(apiKey: string): Promise<OpenConnectionStatus> {
    return this.request("/api/v1/settings/open", { method: "PUT", body: { apiKey } });
  }

  testOpenConnection(): Promise<OpenConnectionStatus> {
    return this.request("/api/v1/settings/open/test", { method: "POST", timeoutMs: 30_000 });
  }

  readOpenProxy(): Promise<OpenProxyStatus> {
    return this.request("/api/v1/settings/open/proxy");
  }

  saveOpenProxy(proxy: string | null): Promise<OpenProxyStatus> {
    return this.request("/api/v1/settings/open/proxy", {
      method: "PUT",
      body: { proxy },
      timeoutMs: 45_000,
    });
  }

  testOpenProxy(): Promise<OpenProxyTestResult> {
    return this.request("/api/v1/settings/open/proxy/test", { method: "POST", timeoutMs: 30_000 });
  }

  readGeminiConnection(): Promise<GeminiConnectionStatus> {
    return this.request("/api/v1/settings/gemini");
  }
  saveGeminiProxy(proxy: string): Promise<GeminiConnectionStatus> {
    return this.request("/api/v1/settings/gemini/proxy", { method: "PUT", body: { proxy } });
  }
  testGeminiProxy(): Promise<{ ok: boolean; message: string }> {
    return this.request("/api/v1/settings/gemini/proxy/test", {
      method: "POST",
      timeoutMs: 20_000,
    });
  }
  startGeminiLogin(): Promise<GeminiConnectionStatus> {
    return this.request("/api/v1/settings/gemini/logins", { method: "POST" });
  }
  importGeminiRefreshToken(refreshToken: string): Promise<GeminiConnectionStatus> {
    return this.request("/api/v1/settings/gemini/logins/token", {
      method: "POST",
      body: { refreshToken },
      timeoutMs: 50_000,
    });
  }
  submitGeminiLoginCode(id: string, code: string): Promise<GeminiConnectionStatus> {
    return this.request(`/api/v1/settings/gemini/logins/${encodeURIComponent(id)}/code`, {
      method: "POST",
      body: { code },
    });
  }
  cancelGeminiLogin(): Promise<GeminiConnectionStatus> {
    return this.request("/api/v1/settings/gemini/logins/current", { method: "DELETE" });
  }

  readGeminiAccounts(): Promise<GeminiAccountsStatus> {
    return this.request("/api/v1/settings/gemini/accounts");
  }

  refreshGeminiAccounts(accountId?: string): Promise<GeminiAccountsStatus> {
    return this.request("/api/v1/settings/gemini/accounts/refresh", {
      method: "POST",
      body: accountId ? { accountId } : {},
      timeoutMs: null,
    });
  }

  updateGeminiAutoSwitch(autoSwitch: boolean): Promise<GeminiAccountsStatus> {
    return this.request("/api/v1/settings/gemini/accounts", {
      method: "PATCH",
      body: { autoSwitch },
    });
  }

  updateGeminiWarmLimits(warmLimits: boolean): Promise<GeminiAccountsStatus> {
    return this.request("/api/v1/settings/gemini/accounts", {
      method: "PATCH",
      body: { warmLimits },
    });
  }

  selectGeminiAccount(accountId: string): Promise<GeminiAccountsStatus> {
    return this.request(
      `/api/v1/settings/gemini/accounts/${encodeURIComponent(accountId)}/select`,
      { method: "POST" },
    );
  }

  removeGeminiAccount(accountId: string): Promise<GeminiAccountsStatus> {
    return this.request(`/api/v1/settings/gemini/accounts/${encodeURIComponent(accountId)}`, {
      method: "DELETE",
    });
  }

  updateGeminiAccountProxy(
    accountId: string,
    proxy: ClaudeProxyInput,
  ): Promise<GeminiAccountsStatus> {
    return this.request(`/api/v1/settings/gemini/accounts/${encodeURIComponent(accountId)}`, {
      method: "PATCH",
      body: { proxy },
    });
  }

  updateGeminiAccountReserve(accountId: string, reserve: boolean): Promise<GeminiAccountsStatus> {
    return this.request(`/api/v1/settings/gemini/accounts/${encodeURIComponent(accountId)}`, {
      method: "PATCH",
      body: { reserve },
    });
  }

  testGeminiAccountProxy(proxy: ClaudeProxyInput): Promise<ClaudeProxyTestResult> {
    return this.request("/api/v1/settings/gemini/accounts/proxy/test", {
      method: "POST",
      body: { proxy },
      timeoutMs: 25_000,
    });
  }

  startGeminiAccountLogin(body: CreateGeminiLoginRequest = {}): Promise<GeminiAccountLoginStatus> {
    return this.request("/api/v1/settings/gemini/accounts/logins", {
      method: "POST",
      body,
      timeoutMs: null,
    });
  }

  readGeminiAccountLogin(loginId: string): Promise<GeminiAccountLoginStatus> {
    return this.request(`/api/v1/settings/gemini/accounts/logins/${encodeURIComponent(loginId)}`);
  }

  submitGeminiAccountLoginCode(loginId: string, code: string): Promise<GeminiAccountLoginStatus> {
    return this.request(
      `/api/v1/settings/gemini/accounts/logins/${encodeURIComponent(loginId)}/code`,
      {
        method: "POST",
        body: { code },
      },
    );
  }

  cancelGeminiAccountLogin(loginId: string): Promise<GeminiAccountLoginStatus> {
    return this.request(`/api/v1/settings/gemini/accounts/logins/${encodeURIComponent(loginId)}`, {
      method: "DELETE",
    });
  }

  importGeminiAccountRefreshToken(body: ImportGeminiTokenRequest): Promise<GeminiAccountsStatus> {
    return this.request(geminiTokenLoginPath, {
      method: "POST",
      body,
      timeoutMs: 50_000,
    });
  }

  refreshClaudeAccounts(accountId?: string): Promise<ClaudeAccountsStatus> {
    return this.request("/api/v1/settings/claude/refresh", {
      method: "POST",
      body: accountId ? { accountId } : {},
      timeoutMs: null,
    });
  }

  updateClaudeAutoSwitch(autoSwitch: boolean): Promise<ClaudeAccountsStatus> {
    return this.request("/api/v1/settings/claude", { method: "PATCH", body: { autoSwitch } });
  }

  updateClaudeWarmLimits(warmLimits: boolean): Promise<ClaudeAccountsStatus> {
    return this.request("/api/v1/settings/claude", { method: "PATCH", body: { warmLimits } });
  }

  selectClaudeAccount(accountId: string): Promise<ClaudeAccountsStatus> {
    return this.request(
      `/api/v1/settings/claude/accounts/${encodeURIComponent(accountId)}/select`,
      {
        method: "POST",
      },
    );
  }

  removeClaudeAccount(accountId: string): Promise<ClaudeAccountsStatus> {
    return this.request(`/api/v1/settings/claude/accounts/${encodeURIComponent(accountId)}`, {
      method: "DELETE",
    });
  }

  updateClaudeAccountProxy(
    accountId: string,
    proxy: ClaudeProxyInput,
  ): Promise<ClaudeAccountsStatus> {
    return this.request(`/api/v1/settings/claude/accounts/${encodeURIComponent(accountId)}`, {
      method: "PATCH",
      body: { proxy },
    });
  }

  updateClaudeAccountReserve(accountId: string, reserve: boolean): Promise<ClaudeAccountsStatus> {
    return this.request(`/api/v1/settings/claude/accounts/${encodeURIComponent(accountId)}`, {
      method: "PATCH",
      body: { reserve },
    });
  }

  testClaudeProxy(proxy: ClaudeProxyInput): Promise<ClaudeProxyTestResult> {
    return this.request("/api/v1/settings/claude/proxy/test", {
      method: "POST",
      body: { proxy },
      timeoutMs: null,
    });
  }

  startClaudeLogin(body: CreateClaudeLoginRequest): Promise<ClaudeLoginStatus> {
    return this.request("/api/v1/settings/claude/logins", {
      method: "POST",
      body,
      timeoutMs: null,
    });
  }

  readClaudeLogin(loginId: string): Promise<ClaudeLoginStatus> {
    return this.request(`/api/v1/settings/claude/logins/${encodeURIComponent(loginId)}`);
  }

  submitClaudeLoginCode(loginId: string, code: string): Promise<ClaudeLoginStatus> {
    return this.request(`/api/v1/settings/claude/logins/${encodeURIComponent(loginId)}/code`, {
      method: "POST",
      body: { code },
      timeoutMs: null,
    });
  }

  cancelClaudeLogin(loginId: string): Promise<ClaudeLoginStatus> {
    return this.request(`/api/v1/settings/claude/logins/${encodeURIComponent(loginId)}`, {
      method: "DELETE",
    });
  }

  checkCodex(): Promise<CodexManagementStatus> {
    return this.request("/api/v1/settings/codex/check", { method: "POST", timeoutMs: null });
  }

  updateCodexProxy(body: UpdateCodexProxyRequest): Promise<CodexManagementStatus> {
    return this.request("/api/v1/settings/codex/proxy", {
      method: "PUT",
      body,
      timeoutMs: null,
    });
  }

  updateCodex(): Promise<CodexManagementStatus> {
    return this.request("/api/v1/settings/codex/update", { method: "POST", timeoutMs: null });
  }

  restartCodex(): Promise<CodexManagementStatus> {
    return this.request("/api/v1/settings/codex/restart", { method: "POST", timeoutMs: null });
  }

  forceRestartCodex(): Promise<CodexManagementStatus> {
    return this.request("/api/v1/settings/codex/force-restart", {
      method: "POST",
      timeoutMs: null,
    });
  }

  readPermissionSettings(): Promise<GlobalPermissionSettings> {
    return this.request("/api/v1/settings/permissions");
  }

  updatePermissionSettings(
    body: UpdateGlobalPermissionSettingsRequest,
  ): Promise<GlobalPermissionSettings> {
    return this.request("/api/v1/settings/permissions", { method: "PUT", body });
  }

  updateTaskDefaults(body: UpdateTaskDefaultsRequest): Promise<TaskDefaults> {
    return this.request("/api/v1/settings/task-defaults", { method: "PUT", body });
  }

  updateUiLanguage(body: UpdateUiLanguageRequest): Promise<UiLanguageSettings> {
    return this.request("/api/v1/settings/ui-language", { method: "PUT", body });
  }

  readTelegramSettings(): Promise<TelegramBotConfigResponse> {
    return this.request("/api/v1/settings/telegram");
  }

  updateTelegramSettings(
    input: UpdateTelegramBotConfigRequest,
  ): Promise<TelegramBotConfigResponse> {
    return this.request("/api/v1/settings/telegram", {
      method: "PATCH",
      body: input,
    });
  }

  testTelegramSettings(input?: TelegramBotTestRequest): Promise<TelegramBotTestResponse> {
    return this.request("/api/v1/settings/telegram/test", {
      method: "POST",
      body: input ?? {},
      timeoutMs: 30_000,
    });
  }

  listDirectories(path?: string): Promise<DirectoryListing> {
    const query = path === undefined ? "" : `?${new URLSearchParams({ path })}`;
    return this.request(`/api/v1/directories${query}`);
  }

  listSkills(cwd: string, forceReload = false): Promise<SkillsCatalogResponse> {
    const query = new URLSearchParams({ cwd, forceReload: String(forceReload) });
    return this.request(`/api/v1/skills?${query}`);
  }

  updateSkillConfig(body: UpdateSkillConfigRequest): Promise<UpdateSkillConfigResponse> {
    return this.request("/api/v1/skills/config", { method: "PUT", body });
  }

  createDirectory(body: CreateDirectoryRequest): Promise<DirectoryListing> {
    return this.request("/api/v1/directories", { method: "POST", body });
  }

  createProject(body: CreateProjectRequest): Promise<Project> {
    return this.request("/api/v1/projects", { method: "POST", body });
  }

  moveProject(id: string, body: MoveProjectRequest): Promise<Project[]> {
    return this.request(`/api/v1/projects/${encodeURIComponent(id)}/move`, {
      method: "POST",
      body,
    });
  }

  deleteProject(id: string): Promise<void> {
    return this.request(`/api/v1/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  readKanban(projectId: string): Promise<KanbanBoard> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/kanban`, {
      cache: "no-store",
    });
  }

  workerCatalogue(projectIds: string[]): Promise<WorkerCatalogue> {
    return this.request("/api/v1/workers/catalog", {
      method: "POST",
      body: { projectIds, summary: true },
    });
  }

  moveWorker(projectId: string, workerId: string, targetIndex: number): Promise<WorkerProfile[]> {
    return this.request(`/api/v1/workers/order?projectId=${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      body: { workerId, targetIndex },
    });
  }

  workerProcesses(processId?: string): Promise<WorkerProcess[]> {
    return this.request(
      `/api/v1/workers/processes${processId ? `?processId=${encodeURIComponent(processId)}` : ""}`,
      { cache: "no-store" },
    );
  }

  readWorkerProposal(id: string): Promise<WorkerProposal> {
    return this.request(`/api/v1/workers/proposals/${encodeURIComponent(id)}`, {
      cache: "no-store",
    });
  }

  approveWorkerProposal(id: string): Promise<WorkerProfile> {
    return this.request(`/api/v1/workers/proposals/${encodeURIComponent(id)}/approve`, {
      method: "POST",
    });
  }

  readWorker(id: string, projectId?: string): Promise<WorkerDetails> {
    return this.request(workerPath(id, projectId), { cache: "no-store" });
  }

  updateWorker(
    id: string,
    projectId: string | undefined,
    body: UpdateWorkerRequest,
  ): Promise<WorkerProfile> {
    return this.request(workerPath(id, projectId), { method: "PATCH", body });
  }

  updateWorkerMemory(
    id: string,
    projectId: string | undefined,
    entry: WorkerMemoryEntry,
    text: string | null,
  ): Promise<WorkerMemoryEntry[]> {
    return this.request(workerPath(id, projectId, `/memory/${encodeURIComponent(entry.id)}`), {
      method: text === null ? "DELETE" : "PATCH",
      body: { expectedText: entry.text, ...(text === null ? {} : { text }) },
    });
  }

  listSchedules(filter?: {
    projectId?: string;
    projectPath?: string;
  }): Promise<ScheduledTasksResponse> {
    const params = new URLSearchParams();
    if (filter?.projectId) params.set("projectId", filter.projectId);
    if (filter?.projectPath) params.set("projectPath", filter.projectPath);
    const query = params.toString();
    return this.request(`/api/v1/schedules${query ? `?${query}` : ""}`, {
      cache: "no-store",
    });
  }

  readSchedule(id: string): Promise<ScheduledTask> {
    return this.request(`/api/v1/schedules/${encodeURIComponent(id)}`, {
      cache: "no-store",
    });
  }

  createSchedule(body: CreateScheduledTaskRequest): Promise<ScheduledTask> {
    return this.request("/api/v1/schedules", {
      method: "POST",
      body,
    });
  }

  updateSchedule(id: string, body: UpdateScheduledTaskRequest): Promise<ScheduledTask> {
    return this.request(`/api/v1/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body,
    });
  }

  transferSchedule(id: string, body?: TransferScheduledTaskRequest): Promise<ScheduledTask> {
    return this.request(`/api/v1/schedules/${encodeURIComponent(id)}/transfer`, {
      method: "POST",
      body: body ?? {},
    });
  }

  updateScheduleMemory(id: string, body: UpdateScheduledTaskMemoryRequest): Promise<ScheduledTask> {
    return this.request(`/api/v1/schedules/${encodeURIComponent(id)}/memory`, {
      method: "PATCH",
      body,
    });
  }

  runScheduleNow(id: string): Promise<ScheduledTask> {
    return this.request(`/api/v1/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
    });
  }

  deleteSchedule(id: string): Promise<{ deleted: true; id: string }> {
    return this.request(`/api/v1/schedules/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  readScheduleProposal(proposalId: string): Promise<ScheduledTaskProposalResponse> {
    return this.request(`/api/v1/schedules/proposals/${encodeURIComponent(proposalId)}`, {
      cache: "no-store",
    });
  }

  approveScheduleProposal(
    proposalId: string,
    body?: ApproveScheduledTaskProposalRequest,
  ): Promise<ApproveScheduledTaskProposalResponse> {
    return this.request(`/api/v1/schedules/proposals/${encodeURIComponent(proposalId)}/approve`, {
      method: "POST",
      body: body ?? {},
    });
  }

  rejectScheduleProposal(proposalId: string): Promise<{ rejected: true; proposalId: string }> {
    return this.request(`/api/v1/schedules/proposals/${encodeURIComponent(proposalId)}/reject`, {
      method: "POST",
    });
  }

  createKanbanCard(projectId: string, body: CreateKanbanCardRequest): Promise<KanbanBoard> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/kanban/cards`, {
      method: "POST",
      body,
      // Pictures and recordings can take longer than an ordinary request to upload.
      timeoutMs: body.image || body.images?.length || body.audio ? null : undefined,
      retry: true,
    });
  }

  readKanbanImage(projectId: string, cardId: string, index = 0): Promise<KanbanImageInput> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/kanban/cards/${encodeURIComponent(cardId)}/image${index ? `?index=${index}` : ""}`,
      {
        cache: "no-store",
      },
    );
  }

  updateKanbanCard(
    projectId: string,
    cardId: string,
    body: UpdateKanbanCardRequest,
  ): Promise<KanbanBoard> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/kanban/cards/${encodeURIComponent(cardId)}`,
      {
        method: "PATCH",
        body,
      },
    );
  }

  createKanbanStage(projectId: string, body: CreateKanbanStageRequest): Promise<KanbanBoard> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/kanban/stages`, {
      method: "POST",
      body,
    });
  }

  deleteKanbanCard(projectId: string, cardId: string): Promise<KanbanBoard> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/kanban/cards/${encodeURIComponent(cardId)}`,
      { method: "DELETE" },
    );
  }

  updateKanbanStage(
    projectId: string,
    stageId: string,
    body: UpdateKanbanStageRequest,
  ): Promise<KanbanBoard> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/kanban/stages/${encodeURIComponent(stageId)}`,
      { method: "PATCH", body },
    );
  }

  deleteKanbanStage(projectId: string, stageId: string): Promise<KanbanBoard> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/kanban/stages/${encodeURIComponent(stageId)}`,
      { method: "DELETE" },
    );
  }

  kanbanAction(projectId: string, body: KanbanActionRequest): Promise<KanbanBoard> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/kanban/actions`, {
      method: "POST",
      body,
      timeoutMs: body.images?.length || body.audio ? null : undefined,
      retry: true,
    });
  }

  createProjectThread(
    projectId: string,
    clientCreationId: string = globalThis.crypto?.randomUUID?.() ??
      `${Date.now()}-${Math.random()}`,
    draft?: UpdateThreadDraftRequest,
    workerId?: string,
  ): Promise<CreateProjectThreadResponse> {
    return this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/threads`, {
      method: "POST",
      body: { clientCreationId, ...(workerId ? { workerId } : {}), ...(draft ? { draft } : {}) },
      timeoutMs: draft?.images.length ? null : undefined,
      retry: true,
    });
  }

  readProjectDraft(id: string): Promise<ThreadDraft | null> {
    return this.request(`/api/v1/projects/${encodeURIComponent(id)}/draft`, { cache: "no-store" });
  }

  updateProjectDraft(
    id: string,
    base: UpdateThreadDraftRequest,
    value: UpdateThreadDraftRequest,
    options?: { keepalive?: boolean; expectedUpdatedAt?: number },
  ): Promise<ThreadDraft> {
    const query =
      options?.expectedUpdatedAt !== undefined
        ? `?expectedUpdatedAt=${options.expectedUpdatedAt}`
        : "";
    return this.request(`/api/v1/projects/${encodeURIComponent(id)}/draft${query}`, {
      method: "PUT",
      body: { base, value },
      keepalive:
        Boolean(options?.keepalive) &&
        new TextEncoder().encode(JSON.stringify({ base, value })).byteLength < 60_000,
      timeoutMs: base.images.length || value.images.length ? null : 15_000,
    });
  }

  uploadProjectAttachment(id: string, file: File): Promise<ThreadFileAttachment> {
    const query = new URLSearchParams({
      name: file.name || "file",
      mediaType: file.type || "application/octet-stream",
    });
    return this.request(`/api/v1/projects/${encodeURIComponent(id)}/attachments?${query}`, {
      method: "POST",
      rawBody: file,
      contentType: "application/octet-stream",
      timeoutMs: null,
    });
  }

  readThread(id: string, options?: { fresh?: boolean }): Promise<ThreadDetail> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}`, {
      cache: options?.fresh ? "no-store" : undefined,
    });
  }

  readLegacyThreadPage(id: string, cursor: string): Promise<ThreadDetail> {
    const query = new URLSearchParams({ cursor });
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}?${query}`, {
      cache: "no-store",
    });
  }

  refreshThread(id: string): Promise<RefreshThreadResponse> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/refresh`, {
      method: "POST",
    });
  }

  readTurnItems(threadId: string, turnId: string): Promise<TurnItemsResponse> {
    return this.request(
      `/api/v1/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}/items`,
    );
  }

  readThreadHistory(id: string, cursor: string, anchorTurnId: string): Promise<ThreadHistoryPage> {
    const query = new URLSearchParams({
      cursor,
      anchorTurnId,
    });
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/history?${query}`, {
      cache: "no-store",
    });
  }

  async updateThreadDraft(
    id: string,
    body: UpdateThreadDraftRequest,
    options?: {
      keepalive?: boolean;
      retry?: boolean;
      expectedUpdatedAt?: number | null;
    },
  ): Promise<ThreadDraft | null> {
    const params = new URLSearchParams();
    if (options && Object.prototype.hasOwnProperty.call(options, "expectedUpdatedAt")) {
      params.set(
        "expectedUpdatedAt",
        options.expectedUpdatedAt === null ? "none" : String(options.expectedUpdatedAt),
      );
    }
    params.set("response", "meta");
    const payload: UpdateThreadDraftRequest = {
      input: body.input,
      ...pastedText(body),
      images: body.images,
      ...(body.files?.length ? { files: body.files } : {}),
      goalMode: body.goalMode,
      annotations: body.annotations,
    };
    const response = await this.request<ThreadDraft | { updatedAt: number } | null>(
      `/api/v1/threads/${encodeURIComponent(id)}/draft?${params}`,
      {
        method: "PUT",
        body: payload,
        keepalive:
          Boolean(options?.keepalive) &&
          new TextEncoder().encode(JSON.stringify(payload)).byteLength < 60_000,
        timeoutMs: body.images.length ? null : 15_000,
        retry: options?.retry ?? false,
      },
    );
    if (!response || typeof response !== "object") return response;
    if (
      "input" in response &&
      typeof response.input === "string" &&
      Array.isArray(response.images)
    ) {
      return response;
    }
    if ("updatedAt" in response && typeof response.updatedAt === "number") {
      return { ...payload, updatedAt: response.updatedAt };
    }
    return response as ThreadDraft | null;
  }

  readGitChanges(id: string): Promise<GitChangesSummary> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/git-changes`);
  }

  uploadAttachment(id: string, file: File): Promise<ThreadFileAttachment> {
    const query = new URLSearchParams({
      name: file.name || "file",
      mediaType: file.type || "application/octet-stream",
    });
    return this.request(
      `/api/v1/threads/${encodeURIComponent(id)}/attachments?${query.toString()}`,
      {
        method: "POST",
        rawBody: file,
        contentType: "application/octet-stream",
        timeoutMs: null,
      },
    );
  }

  deleteAttachment(id: string, attachmentId: string): Promise<void> {
    return this.request(
      `/api/v1/threads/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`,
      { method: "DELETE" },
    );
  }

  readThreadArtifacts(id: string): Promise<ThreadArtifactsResponse> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/artifacts`, {
      cache: "no-store",
    });
  }

  createDownload(id: string, path: string): Promise<DownloadTicketResponse> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/downloads`, {
      method: "POST",
      body: { path },
    });
  }

  estimateFork(
    id: string,
    body: { lastTurnId: string; agentMessageId: string },
  ): Promise<ForkEstimateResponse> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/fork-estimate`, {
      method: "POST",
      body,
      timeoutMs: null,
    });
  }

  createForkOperation(
    id: string,
    body: {
      operationId: string;
      lastTurnId: string;
      agentMessageId: string;
      mode: ForkMode;
    },
  ): Promise<{ operation: ForkOperationSummary }> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/fork-operations`, {
      method: "POST",
      body,
      timeoutMs: null,
    });
  }

  async readForkOperation(id: string): Promise<ForkOperationDetail> {
    const response = await this.request<
      | ForkOperationSummary
      | ForkOperationDetail
      | {
          operation: ForkOperationSummary;
          queuedMessages?: QueuedMessage[];
          draft?: ThreadDraft | null;
        }
    >(`/api/v1/fork-operations/${encodeURIComponent(id)}`, { cache: "no-store", retry: true });
    return normalizeForkOperationDetail(response);
  }

  updateForkOperationDraft(
    id: string,
    body: UpdateThreadDraftRequest,
    options?: { keepalive?: boolean },
  ): Promise<ThreadDraft | null> {
    const payload: UpdateThreadDraftRequest = {
      input: body.input,
      ...pastedText(body),
      images: body.images,
      ...(body.files?.length ? { files: body.files } : {}),
      goalMode: body.goalMode,
      annotations: body.annotations,
    };
    return this.request(`/api/v1/fork-operations/${encodeURIComponent(id)}/draft`, {
      method: "PUT",
      body: payload,
      keepalive:
        Boolean(options?.keepalive) &&
        new TextEncoder().encode(JSON.stringify(payload)).byteLength < 60_000,
      timeoutMs: body.images.length ? null : 15_000,
    });
  }

  enqueueForkOperation(id: string, body: QueueMessageRequest): Promise<QueuedMessage> {
    return this.request(`/api/v1/fork-operations/${encodeURIComponent(id)}/queue`, {
      method: "POST",
      body,
      timeoutMs: body.images?.length ? null : 15_000,
    });
  }

  updateForkOperationQueued(
    id: string,
    messageId: string,
    body: UpdateQueuedMessageRequest,
  ): Promise<QueuedMessage> {
    return this.request(
      `/api/v1/fork-operations/${encodeURIComponent(id)}/queue/${encodeURIComponent(messageId)}`,
      { method: "PATCH", body },
    );
  }

  deleteForkOperationQueued(id: string, messageId: string): Promise<void> {
    return this.request(
      `/api/v1/fork-operations/${encodeURIComponent(id)}/queue/${encodeURIComponent(messageId)}`,
      { method: "DELETE" },
    );
  }

  retryForkOperation(
    operation: ForkOperationSummary,
  ): Promise<{ operation: ForkOperationSummary }> {
    return this.createForkOperation(operation.sourceThreadId, {
      operationId: operation.id,
      lastTurnId: operation.lastTurnId,
      agentMessageId: operation.agentMessageId,
      mode: operation.mode,
    });
  }

  removeForkOperation(id: string): Promise<void> {
    return this.request(`/api/v1/fork-operations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  updateThread(id: string, body: UpdateThreadRequest): Promise<ThreadSummary> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}`, { method: "PATCH", body });
  }

  updateThreadSettings(id: string, body: UpdateThreadSettingsRequest): Promise<ThreadSummary> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/settings`, {
      method: "PATCH",
      body,
    });
  }

  startTurn(id: string, body: StartTurnRequest): Promise<TurnStartResult> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/turns`, {
      method: "POST",
      body,
      timeoutMs: null,
      retry: Boolean(body.clientMessageId),
    });
  }

  enqueue(id: string, body: QueueMessageRequest): Promise<QueuedMessage> {
    const action =
      application.supportsSteering && body.deliveryMode === "steer" ? "steer" : "queue";
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/${action}`, {
      method: "POST",
      body,
      timeoutMs: body.images?.length ? null : 15_000,
    });
  }

  readGoal(id: string): Promise<ThreadGoal | null> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/goal`);
  }

  updateGoal(id: string, body: UpdateThreadGoalRequest): Promise<ThreadGoal> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/goal`, {
      method: "PATCH",
      body,
    });
  }

  clearGoal(id: string): Promise<void> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/goal`, {
      method: "DELETE",
    });
  }

  sendQueuedNow(
    id: string,
    messageId: string,
    retryUnconfirmed = false,
  ): Promise<{ turnId: string; thread?: ThreadSummary }> {
    return this.request(
      `/api/v1/threads/${encodeURIComponent(id)}/queue/${encodeURIComponent(messageId)}/send`,
      { method: "POST", ...(retryUnconfirmed ? { body: { retryUnconfirmed: true } } : {}) },
    );
  }

  updateQueued(
    id: string,
    messageId: string,
    body: UpdateQueuedMessageRequest,
  ): Promise<QueuedMessage> {
    return this.request(
      `/api/v1/threads/${encodeURIComponent(id)}/queue/${encodeURIComponent(messageId)}`,
      { method: "PATCH", body },
    );
  }

  deleteQueued(id: string, messageId: string): Promise<void> {
    return this.request(
      `/api/v1/threads/${encodeURIComponent(id)}/queue/${encodeURIComponent(messageId)}`,
      { method: "DELETE" },
    );
  }

  interrupt(id: string, turnId?: string): Promise<void> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/interrupt`, {
      method: "POST",
      body: turnId ? { turnId } : {},
    });
  }

  compact(id: string): Promise<void> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/compact`, { method: "POST" });
  }

  archive(id: string, archived: boolean): Promise<void> {
    return this.request(
      `/api/v1/threads/${encodeURIComponent(id)}/${archived ? "archive" : "unarchive"}`,
      { method: "POST" },
    );
  }

  markRead(id: string, body: MarkReadRequest): Promise<void> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/read`, { method: "PUT", body });
  }

  dismissPlan(id: string, body: DismissPlanRequest): Promise<ThreadSummary> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/plan/dismiss`, {
      method: "POST",
      body,
    });
  }

  markViewed(id: string, body: MarkViewedRequest): Promise<void> {
    return this.request(`/api/v1/threads/${encodeURIComponent(id)}/viewed`, {
      method: "PUT",
      body,
      retry: true,
    });
  }

  respond(attentionId: string, body: AttentionResponse): Promise<void> {
    return this.request(`/api/v1/attention/${encodeURIComponent(attentionId)}/respond`, {
      method: "POST",
      body,
    });
  }

  updateUserInputDraft(
    attentionId: string,
    body: UpdateUserInputDraftRequest,
  ): Promise<UserInputDraft> {
    return this.request(`/api/v1/attention/${encodeURIComponent(attentionId)}/draft`, {
      method: "PUT",
      body,
      keepalive: true,
    });
  }

  webSocketUrl(): string {
    const url = new URL(application.eventsPath, `${this.settings.baseUrl}/`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  }

  transcriptionStreamUrl(): string {
    const url = new URL("/api/v1/transcriptions/stream", `${this.settings.baseUrl}/`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  }

  private async request<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      rawBody?: BodyInit;
      contentType?: string;
      authenticated?: boolean;
      timeoutMs?: number | null;
      keepalive?: boolean;
      headers?: Record<string, string>;
      cache?: RequestCache;
      retry?: boolean;
    } = {},
  ): Promise<T> {
    const retryDelays = [1_000, 2_000, 4_000];
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.requestOnce<T>(path, options);
      } catch (error) {
        if (!options.retry || attempt >= retryDelays.length || !isRetryableApiError(error)) {
          throw error;
        }
        await delay(retryDelays[attempt]!);
      }
    }
  }

  private async requestOnce<T>(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      rawBody?: BodyInit;
      contentType?: string;
      authenticated?: boolean;
      timeoutMs?: number | null;
      keepalive?: boolean;
      headers?: Record<string, string>;
      cache?: RequestCache;
    },
  ): Promise<T> {
    const headers = new Headers({ Accept: "application/json" });
    for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
    if (options.authenticated !== false)
      headers.set("Authorization", `Bearer ${this.settings.token}`);
    if (options.rawBody !== undefined) {
      headers.set("Content-Type", options.contentType || "application/octet-stream");
    } else if (options.body !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    const controller = new AbortController();
    const timeout =
      options.timeoutMs === null
        ? null
        : window.setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
    try {
      let response: Response;
      try {
        response = await fetch(new URL(path, `${this.settings.baseUrl}/`), {
          method: options.method ?? "GET",
          headers,
          body:
            options.rawBody ??
            (options.body === undefined ? undefined : JSON.stringify(options.body)),
          signal: controller.signal,
          keepalive: options.keepalive,
          cache: options.cache,
        });
      } catch {
        throw new ApiClientError(
          "connection_failed",
          translate(readInitialLanguage(), "Не удалось подключиться к серверу"),
        );
      }
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as {
          error?: { code?: unknown; message?: unknown; details?: unknown };
        } | null;
        const { code, message, details } = payload?.error ?? {};
        throw new ApiClientError(
          typeof code === "string" ? code : "http_error",
          typeof message === "string" ? message : `HTTP ${response.status}`,
          response.status,
          path === geminiTokenLoginPath &&
            options.method === "POST" &&
            response.status === 400 &&
            code === "invalid_request" &&
            typeof message === "string" &&
            typeof details === "string" &&
            details.trim()
            ? details
            : undefined,
        );
      }
      if (response.status === 204) return undefined as T;
      return (await response.json()) as T;
    } finally {
      if (timeout !== null) window.clearTimeout(timeout);
    }
  }
}

export interface DownloadTicketResponse {
  downloadUrl: string;
  expiresAt: number;
  fileName: string;
  size: number;
}

function workerPath(id: string, projectId?: string, child = ""): string {
  const query = projectId ? `?${new URLSearchParams({ projectId })}` : "";
  return `/api/v1/workers/${encodeURIComponent(id)}${child}${query}`;
}

const geminiTokenLoginPath = "/api/v1/settings/gemini/accounts/logins/token";

export class ApiClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status?: number,
    public readonly details?: string,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

export function isRetryableApiError(error: unknown): boolean {
  if (!(error instanceof ApiClientError)) return false;
  return (
    error.code === "connection_failed" ||
    error.status === 408 ||
    error.status === 425 ||
    error.status === 429 ||
    (typeof error.status === "number" && error.status >= 500)
  );
}

const RETRYABLE_VOICE_CONFLICT_MESSAGES = new Set([
  "voice transcription is already active in this session",
  "a voice transcription is already active in this thread",
  "voice transcription queue is full",
]);

function isTemporaryVoiceUploadConflict(error: ApiClientError): boolean {
  if (error.status !== 409 || error.code === "draft_conflict") return false;
  return RETRYABLE_VOICE_CONFLICT_MESSAGES.has(error.message.trim().toLowerCase());
}

export function isRetryableVoiceRecoveryError(error: unknown): boolean {
  if (isRetryableApiError(error)) return true;
  return error instanceof ApiClientError && isTemporaryVoiceUploadConflict(error);
}

function normalizeVoiceTranscriptionResponse(
  response: VoiceTranscriptionJob | { job?: VoiceTranscriptionJob | null } | null | undefined,
): VoiceTranscriptionJob | null {
  if (!response || typeof response !== "object") return null;
  if ("id" in response && typeof response.id === "string") return response;
  if ("job" in response) return response.job ?? null;
  return null;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}
