import { Capacitor } from "@capacitor/core";
import { onBeforeAppReload } from "../app-reload";
import { application } from "../application";
import { commandLabel } from "../activity-command";
import { sameDraftContent, subtractSubmittedDraft } from "../composer-draft";
import { useTypography } from "../typography";
import { PasteBlocks } from "./PasteBlocks";
import { isNativeSubagentLaunch, NativeSubagentLaunchCard } from "./NativeSubagentLaunchCard";
import { SubagentActivityBar } from "./SubagentActivityBar";
import { SessionReferenceCopy } from "./SessionReferenceCopy";
import { PasteMessageEditor } from "./PasteEditor";
import { PastedMarkdown } from "./PastedMarkdown";
import {
  pastedText,
  mergeProjectDraft,
  rebasePastedText,
  replacePasteRanges,
  trimPastedMessage,
  copyPastedMessage,
  type PastedText,
} from "@codexnest/protocol";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { defaultUrlTransform, type Components as MarkdownComponents } from "react-markdown";
import type { Root, RootContent } from "mdast";
import { Link, matchPath, Navigate, useLocation, useNavigate, useParams } from "react-router";

import {
  DEFAULT_SESSION_SETTINGS,
  WORKER_ARCHITECT_ID,
  collectFinishableDescendantThreadIds,
  parseWorkerMemorySave,
  canonicalServiceTier,
  modelServiceTier,
} from "@codexnest/protocol";
import type {
  ActivityItem,
  AttentionRequest,
  GitChangesSummary,
  ModelOption,
  Project,
  QueuedMessage,
  SessionSettings,
  TaskDefaults,
  ThreadDetail,
  ThreadDraft,
  ThreadFileAttachment,
  ThreadSummary,
  ThreadState,
  TranscriptionConfigResponse,
  TranscriptionProvider,
  TranscriptionTimingEstimate,
  TurnProgress,
  TurnView,
  UiLanguage,
  UpdateThreadDraftRequest,
  UpdateThreadGoalRequest,
  UpdateThreadSettingsRequest,
  VoiceTranscriptionMode,
  VoiceTranscriptionStatus,
  WorkerProfile,
  WorkerSessionSummary,
} from "@codexnest/protocol";

import {
  artifactDescriptor,
  type ArtifactDescriptor,
  type SessionArtifact,
  fileArtifact,
  localFileReference,
  localImagePath,
  markdownFileUrl,
  sessionArtifacts,
  type ThreadArtifactsResponse,
} from "../artifacts";
import {
  type AnnotationDraft,
  formatAnnotatedMessage,
  loadPendingAnnotations,
  type PendingAnnotation,
  rangeOffsets,
  rangeWithin,
  resolveAnnotationRange,
  savePendingAnnotations,
} from "../annotations";
import { copyMarkdown, copyText } from "../clipboard";
import { useConnection } from "../connection";
import {
  type ApiClient,
  ApiClientError,
  isRetryableApiError,
  isRetryableVoiceRecoveryError,
} from "../api";
import { openDownloadUrl } from "../downloads";
import { forkOperationsFromSnapshot } from "../forks";
import { localizeKnownServerText, type Translate, useI18n } from "../i18n";
import {
  checkpointWorkerDraftText,
  confirmLocalDraft,
  deleteLocalDraft,
  deleteNewSessionDraft,
  loadLocalDraft,
  loadNewSessionDraft,
  newSessionScopeKey,
  saveLocalDraft,
  saveNewSessionDraft,
  type NewSessionSubmission,
  type NewSessionAttachment,
  type NewSessionVoiceSubmission,
} from "../offline-store";
import { acknowledgePendingThread, releaseActiveThread } from "../push";
import {
  hasBlockingPendingVoiceError,
  hasMaterializedVoiceMessage,
  reconcileSteeringAttentionDismissals,
  reconcileVoiceAttentionDismissals,
  type OptimisticMessage,
  type SteeringAttentionDismissal,
  type VoiceAttentionDismissal,
} from "../state";
import { threadStatusClasses } from "../thread-status";
import { workerMessagePresentation } from "../worker-message";
import {
  isThoughtGroupEntry,
  isWorkerHandoffEvent,
  mergeWorkerHandoffs,
  workerHandoffTimeline,
  type ThoughtGroupEntry,
  type ThoughtGroupItem,
  type TurnEntry,
} from "../worker-handoff";
import { useWorkerChildren } from "../use-worker-children";
import { AttentionPanel } from "./AttentionPanel";
import { AsyncQuestionCard } from "./AsyncQuestionCard";
import { searchTargetFromState, type SearchTarget } from "./ThreadSearchDialog";
import { ArtifactViewer, type ArtifactLoadResult } from "./ArtifactViewer";
import { InlineFileButton } from "./InlineFileButton";
import {
  Composer,
  type ComposerImage,
  type ComposerRecording,
  type ComposerSubmitIntent,
} from "./Composer";
import { Dialog } from "./Dialog";
import { ForkDialog } from "./ForkDialog";
import {
  ArchiveIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  BrowserIcon,
  KanbanIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CopyIcon,
  FileIcon,
  GitBranchIcon,
  MoreIcon,
  MicrophoneIcon,
  NewTaskIcon,
  PencilIcon,
  PinIcon,
  RefreshIcon,
  ScheduleIcon,
  SendIcon,
  SearchIcon,
  StopIcon,
  TargetIcon,
  TeamIcon,
  TerminalIcon,
  ToolIcon,
  TrashIcon,
  WorkerIcon,
  XIcon,
} from "./Icons";
import { ImageViewer } from "./ImageViewer";
import {
  GalleryImageLink,
  type LocalImageLoader,
  MessageImageGallery,
  MessageImageProvider,
  useMessageImageGallery,
} from "./MessageImageGallery";
import {
  type ArtifactLoadState,
  type GitChangesView,
  type InspectorTab,
  NewSessionInspector,
  SessionInspector,
} from "./SessionInspector";
import { WorkerAvatar } from "./WorkerAvatar";
import { WorkerHandoff } from "./WorkerHandoff";
import { WorkspaceHeader } from "./WorkspaceHeader";
import { ActionLabel } from "./ActionLabel";

type ComposerDraftState = {
  threadId: string;
  value: UpdateThreadDraftRequest;
};

type VoiceRecordingContext = {
  draft: UpdateThreadDraftRequest;
  draftUpdatedAt: number | null;
  mode: VoiceTranscriptionMode;
};

type LocalArtifactOpener = (artifact: ArtifactDescriptor, opener: HTMLElement | null) => void;

const ORCHESTRATION_CHANGED_PATH_LIMIT = 20;
// A reopened project must await the previous workspace's final local/remote draft write.
const pendingNewSessionLocalSaves = new Map<string, Promise<void>>();
const pendingNewSessionDraftSaves = new Map<string, Promise<void>>();
// A reopened project must not recover a submission still owned by its previous workspace.
const pendingNewSessionSubmissions = new WeakMap<ApiClient, Map<string, Promise<void>>>();
type StaleDraftGuard = {
  supersededPayloads: Map<string, number>;
  supersededUpdatedAts: Set<number>;
};
// Suppresses stale drafts (from a superseded in-flight PUT, WS broadcast, or failed cleanup PUT)
// across both /new project drafts and existing thread drafts on the same connection.
const staleDraftGuards = new WeakMap<ApiClient, Map<string, StaleDraftGuard>>();
function newSessionDraftSaveKey(
  settings: ApiClient["settings"],
  projectId: string,
  workerId?: string,
): string {
  return `${settings.baseUrl}\0${settings.token}\0${newSessionScopeKey(projectId, workerId)}`;
}
function threadDraftScopeKey(threadId: string): string {
  return `thread:${threadId}`;
}
function draftPayloadKey(value: UpdateThreadDraftRequest): string {
  return JSON.stringify(normalizeNewSessionDraft(value));
}
function getOrCreateStaleDraftGuard(api: ApiClient, scope: string): StaleDraftGuard {
  let byScope = staleDraftGuards.get(api);
  if (!byScope) {
    byScope = new Map();
    staleDraftGuards.set(api, byScope);
  }
  let guard = byScope.get(scope);
  if (!guard) {
    guard = { supersededPayloads: new Map(), supersededUpdatedAts: new Set() };
    byScope.set(scope, guard);
  }
  return guard;
}
function pruneStaleDraftGuard(api: ApiClient, scope: string): void {
  const byScope = staleDraftGuards.get(api);
  const guard = byScope?.get(scope);
  if (guard && guard.supersededPayloads.size === 0 && guard.supersededUpdatedAts.size === 0) {
    byScope!.delete(scope);
  }
}
function trackSupersededDraftPayload(
  api: ApiClient,
  scope: string,
  payloadKey: string,
): () => void {
  const guard = getOrCreateStaleDraftGuard(api, scope);
  guard.supersededPayloads.set(payloadKey, (guard.supersededPayloads.get(payloadKey) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = staleDraftGuards.get(api)?.get(scope);
    if (!current) return;
    const count = (current.supersededPayloads.get(payloadKey) ?? 1) - 1;
    if (count <= 0) current.supersededPayloads.delete(payloadKey);
    else current.supersededPayloads.set(payloadKey, count);
    pruneStaleDraftGuard(api, scope);
  };
}
function markSupersededDraftUpdatedAt(api: ApiClient, scope: string, updatedAt: number): void {
  const guard = getOrCreateStaleDraftGuard(api, scope);
  guard.supersededUpdatedAts.add(updatedAt);
  if (guard.supersededUpdatedAts.size > 32) {
    const oldest = guard.supersededUpdatedAts.values().next().value;
    if (oldest !== undefined) guard.supersededUpdatedAts.delete(oldest);
  }
}
function isStaleDraftPayload(
  api: ApiClient,
  scope: string,
  value: UpdateThreadDraftRequest | null,
): boolean {
  if (!value || !composerDraftHasContent(value)) return false;
  const guard = staleDraftGuards.get(api)?.get(scope);
  if (!guard || guard.supersededPayloads.size === 0) return false;
  return guard.supersededPayloads.has(draftPayloadKey(value));
}
function isStaleDraft(api: ApiClient, scope: string, draft: ThreadDraft | null): boolean {
  if (!draft || !composerDraftHasContent(draft)) return false;
  const guard = staleDraftGuards.get(api)?.get(scope);
  if (!guard) return false;
  if (guard.supersededUpdatedAts.has(draft.updatedAt)) return true;
  if (guard.supersededPayloads.size > 0) {
    return guard.supersededPayloads.has(draftPayloadKey(draft));
  }
  return false;
}
const QUESTION_REPLY_MESSAGE_ID_PREFIXES = ["user-input:", "async-answer:"] as const;

type NewSessionPreparation = {
  active: boolean;
  projectId: string;
  workerId?: string;
  workerSession?: WorkerSessionSummary;
  workerDraftUpdatedAt?: number;
  clientCreationId: string;
  value: UpdateThreadDraftRequest;
  settings: SessionSettings;
  phase: "creating" | "transferring";
  threadId: string | null;
  thread: ThreadSummary | null;
  threadDraftUpdatedAt?: number | null;
  revision: number;
  sharedBase?: ThreadDraft | null;
  sharedDraftUpdatedAt?: number;
  submission?: NewSessionSubmission;
  voiceSubmission?: NewSessionVoiceSubmission;
  attachments?: NewSessionAttachment[];
};

type EarlySubmission = {
  id: string;
  intent: ComposerSubmitIntent;
  input: string;
  attachmentScope: number;
  claimedRevision: number;
  originalDraft: UpdateThreadDraftRequest;
  draft: UpdateThreadDraftRequest;
  editRevision: number;
  staged?: boolean;
  composerCleared?: boolean;
};

type PendingSettingsField = keyof UpdateThreadSettingsRequest;
type ClientSessionSettings = SessionSettings;

export type QueueAction = {
  messageId: string;
  kind: "send" | "update" | "delete";
};

export type QueuedMessageView = QueuedMessage & {
  confirmed: boolean;
  serverAccepted?: boolean;
  readOnly?: boolean;
};

type SubmittedMessageIdentity = PastedText & {
  text: string;
  images: readonly string[];
  files: ReadonlyArray<{ name: string; path: string }>;
  goal: boolean;
};

type GoalAwareOptimisticMessage = OptimisticMessage & {
  goal?: boolean;
};

type VoiceUploadState = {
  mode: VoiceTranscriptionMode;
  startedAt: number;
  dismissUserInput?: QueuedMessage["dismissUserInput"];
};

function isBlockingApprovalAttention(request: AttentionRequest): boolean {
  return (
    request.kind === "commandApproval" ||
    request.kind === "fileChangeApproval" ||
    request.kind === "permissionApproval"
  );
}

function blockingUserInputAttentionIds(
  attention: readonly AttentionRequest[] | undefined,
  targetThreadId: string,
): string[] {
  if (!attention?.length) return [];
  return attention
    .filter(
      (request) =>
        request.threadId === targetThreadId &&
        request.kind === "userInput" &&
        request.isBlocking !== false,
    )
    .map((request) => request.id);
}

function hasBlockingApprovalAttention(
  attention: readonly AttentionRequest[] | undefined,
  targetThreadId: string,
): boolean {
  return Boolean(
    attention?.some(
      (request) => request.threadId === targetThreadId && isBlockingApprovalAttention(request),
    ),
  );
}

type VoiceProgress = {
  status: "uploading" | Exclude<VoiceTranscriptionStatus, "failed">;
  elapsedSeconds: number;
  estimatedTotalSeconds: number | null;
};

function emptyComposerDraft(): UpdateThreadDraftRequest {
  return { input: "", images: [], goalMode: false, annotations: [] };
}

function composerDraftHasContent(value: UpdateThreadDraftRequest): boolean {
  return (
    Boolean(value.input) ||
    !!value.pasteBlocks?.length ||
    value.images.length > 0 ||
    (value.files?.length ?? 0) > 0 ||
    value.goalMode ||
    value.annotations.length > 0
  );
}

function submittedMessageFingerprint(identity: SubmittedMessageIdentity): string {
  return JSON.stringify([
    identity.text.trim(),
    identity.images,
    identity.files.map(({ name, path }) => ({ name, path })),
    identity.goal,
    pastedText(identity),
  ]);
}

function latestRootUserMessage(detail: ThreadDetail | undefined): ActivityItem | null {
  for (let turnIndex = (detail?.turns.length ?? 0) - 1; turnIndex >= 0; turnIndex -= 1) {
    const items = detail!.turns[turnIndex]!.items;
    for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const item = items[itemIndex]!;
      if (item.type === "userMessage") return item;
    }
  }
  return null;
}

function normalizeNewSessionDraft(value: UpdateThreadDraftRequest): UpdateThreadDraftRequest {
  return structuredClone({
    input: value.input,
    ...pastedText(value),
    images: value.images,
    ...(value.files?.length ? { files: value.files } : {}),
    goalMode: value.goalMode,
    annotations: value.annotations,
  });
}

export function initialSessionSettings(
  defaultReasoningEffort: string | undefined,
  models: ModelOption[],
  taskDefaults?: TaskDefaults,
): ClientSessionSettings {
  const explicitModel = taskDefaults?.model
    ? models.find((candidate) => candidate.id === taskDefaults.model)
    : undefined;
  const model = explicitModel ?? effectiveDefaultModel(models);
  const settings = {
    ...DEFAULT_SESSION_SETTINGS,
    ...(explicitModel ? { model: explicitModel.id } : {}),
    ...(!application.supportsSteering && modelServiceTier(model, taskDefaults?.serviceTier)
      ? { serviceTier: canonicalServiceTier(taskDefaults?.serviceTier) }
      : {}),
    ...(taskDefaults?.personality && (!model || model.supportsPersonality)
      ? { personality: taskDefaults.personality }
      : {}),
  };
  const effort =
    taskDefaults?.reasoningEffort ??
    (application.supportsSteering ? undefined : defaultReasoningEffort);
  if (effort && (!model || model.reasoningEfforts.some((option) => option.value === effort))) {
    settings.reasoningEffort = effort;
  }
  return settings;
}

function clientSessionSettings(value: SessionSettings): ClientSessionSettings {
  const next = { ...value };
  if (!application.supportsSteering && canonicalServiceTier(next.serviceTier))
    next.serviceTier = canonicalServiceTier(next.serviceTier);
  else delete next.serviceTier;
  return next;
}

export function clientSessionSettingsPatch(
  value: UpdateThreadSettingsRequest,
): UpdateThreadSettingsRequest {
  const next = { ...value };
  if (application.supportsSteering) delete next.serviceTier;
  else if (canonicalServiceTier(next.serviceTier))
    next.serviceTier = canonicalServiceTier(next.serviceTier);
  else if (next.serviceTier !== null) delete next.serviceTier;
  return next;
}

export function applySessionSettingsPatch(
  current: ClientSessionSettings,
  patch: UpdateThreadSettingsRequest,
): ClientSessionSettings {
  const next = { ...current };
  if (patch.collaborationMode !== undefined) {
    next.collaborationMode = patch.collaborationMode;
  }
  for (const key of [
    "model",
    "openRouterEndpoint",
    "reasoningEffort",
    "serviceTier",
    "personality",
  ] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

function mergePendingWorkerSettings(
  baseSettings: ClientSessionSettings,
  currentSettings: ClientSessionSettings,
  workerSettings: SessionSettings | undefined,
  touched: ReadonlySet<PendingSettingsField>,
): ClientSessionSettings {
  const target = clientSessionSettings({
    ...baseSettings,
    ...workerSettings,
  });
  return applySessionSettingsPatch(target, settingsPatchBetween(target, currentSettings, touched));
}

function settingsPatchBetween(
  current: SessionSettings,
  target: ClientSessionSettings,
  touched: ReadonlySet<PendingSettingsField>,
): UpdateThreadSettingsRequest {
  current = clientSessionSettings(current);
  const patch: UpdateThreadSettingsRequest = {};
  if (touched.has("collaborationMode") && current.collaborationMode !== target.collaborationMode) {
    patch.collaborationMode = target.collaborationMode;
  }
  for (const key of [
    "model",
    "openRouterEndpoint",
    "reasoningEffort",
    "serviceTier",
    "personality",
  ] as const) {
    if (!touched.has(key) || current[key] === target[key]) continue;
    patch[key] = target[key] ?? null;
  }
  return patch;
}

/**
 * Changing the model drops an explicit provider pin in favour of the default, while an explicit
 * Auto choice survives. Mirrors the Claude server so the pending settings show the same value.
 */
export function resolveEndpointOnModelChange(
  patch: UpdateThreadSettingsRequest,
  currentModel: string | undefined,
  currentEndpoint: string | null | undefined,
  defaultEndpoint: string | undefined,
): UpdateThreadSettingsRequest {
  if (patch.model === undefined || patch.openRouterEndpoint !== undefined) return patch;
  if ((patch.model ?? undefined) === currentModel) return patch;
  if (currentEndpoint === null) return patch;
  // Without a pin or a default there is nothing to resolve; other runtimes reject the field.
  if (currentEndpoint === undefined && defaultEndpoint === undefined) return patch;
  return { ...patch, openRouterEndpoint: defaultEndpoint ?? null };
}

function mergeComposerImages(
  first: readonly ComposerImage[],
  second: readonly ComposerImage[],
): ComposerImage[] {
  const merged = [...first];
  const known = new Set(first.map((image) => image.id || image.url));
  for (const image of second) {
    const key = image.id || image.url;
    if (known.has(key)) continue;
    known.add(key);
    merged.push(image);
  }
  return merged;
}

function mergeComposerFiles(
  first: readonly ThreadFileAttachment[],
  second: readonly ThreadFileAttachment[],
): ThreadFileAttachment[] {
  const merged = [...first];
  const known = new Set(first.map((file) => file.id));
  for (const file of second) {
    if (known.has(file.id)) continue;
    known.add(file.id);
    merged.push(file);
  }
  return merged;
}

function mergeComposerDrafts(
  submitted: UpdateThreadDraftRequest,
  newer: UpdateThreadDraftRequest,
): UpdateThreadDraftRequest {
  const submittedInput = submitted.input.trimEnd();
  const newerInput = newer.input.trimStart();
  const input =
    !submittedInput || !newerInput || submittedInput === newerInput
      ? submittedInput || newerInput
      : `${submittedInput}\n\n${newerInput}`;
  const firstPastes = rebasePastedText(submitted.input, submittedInput, submitted);
  const nextPastes = rebasePastedText(newer.input, newerInput, newer);
  const blockIds = new Set(submitted.pasteBlocks?.map((block) => block.id));
  const inlinePastes = !submittedInput
    ? nextPastes.inlinePastes
    : !newerInput || submittedInput === newerInput
      ? firstPastes.inlinePastes
      : [
          ...(firstPastes.inlinePastes ?? []),
          ...(nextPastes.inlinePastes ?? []).map((range) => ({
            ...range,
            start: range.start + submittedInput.length + 2,
            end: range.end + submittedInput.length + 2,
          })),
        ];
  const annotationIds = new Set(submitted.annotations.map((annotation) => annotation.id));
  const files = mergeComposerFiles(submitted.files ?? [], newer.files ?? []);
  return {
    input,
    ...pastedText({
      inlinePastes,
      pasteBlocks: [
        ...(submitted.pasteBlocks ?? []),
        ...(newer.pasteBlocks ?? []).filter((block) => !blockIds.has(block.id)),
      ],
    }),
    images: mergeComposerImages(submitted.images, newer.images),
    ...(files.length ? { files } : {}),
    goalMode: newer.goalMode || (!newerInput && submitted.goalMode),
    annotations: [
      ...submitted.annotations,
      ...newer.annotations.filter((annotation) => !annotationIds.has(annotation.id)),
    ],
  };
}

const PREPARATION_SUPERSEDED = Symbol("preparation superseded");

function pendingThreadSummary(project: Project, settings: SessionSettings): ThreadSummary {
  return {
    id: "",
    projectId: project.id,
    title: "Новая задача",
    preview: "",
    cwd: project.path,
    state: "idle",
    unread: false,
    unseen: false,
    pinned: false,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
    currentTurnId: null,
    queuedMessageCount: 0,
    browserStatus: "disabled",
    settings,
    relation: { kind: "session", sessionId: "" },
  };
}

const DETAIL_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
const TAIL_FOLLOW_THRESHOLD_PX = 1.5;
const SCROLL_GESTURE_THRESHOLD_PX = 6;
const OVERLAY_SCROLLBAR_EDGE_PX = 16;
const MANUAL_SCROLL_INTENT_MS = 400;
const TAB_SCROLL_INTENT_MS = 100;
const SCROLLBAR_RELEASE_GRACE_MS = 150;
const SCROLLBAR_IDLE_FALLBACK_MS = 1_500;
const SMOOTH_TAIL_SETTLE_MS = 250;
const DRAFT_SAVE_DELAY_MS = 500;
// A ClaudeNest session arrives with its whole history. Drawing hundreds of turns at once froze
// the page on every switch, so only the tail is drawn and earlier turns follow on scroll up.
const RENDERED_TURNS_PAGE = 20;

function forkChildPriority(thread: ThreadSummary): number {
  if (thread.archived) return 4;
  if (thread.state === "needsAttention") return 0;
  if (thread.state === "running") return 1;
  if (thread.state === "queued") return 2;
  return 3;
}

function sortForkChildren(threads: ThreadSummary[]): ThreadSummary[] {
  return [...threads].sort((left, right) => {
    const priority = forkChildPriority(left) - forkChildPriority(right);
    if (priority !== 0) return priority;
    return right.updatedAt - left.updatedAt || left.id.localeCompare(right.id);
  });
}

function forkChildStateLabel(state: ThreadState, t: Translate): string {
  switch (state) {
    case "needsAttention":
      return t("Требуется внимание");
    case "running":
      return t("Выполняется");
    case "queued":
      return t("В очереди");
    case "completed":
      return t("Завершена");
    case "failed":
      return t("Ошибка");
    case "interrupted":
      return t("Прервана");
    case "unavailable":
      return t("Недоступна");
    case "idle":
      return t("Готова");
  }
}

function resolveVoiceTranscriptionMode(
  currentTurnId: string | null,
  ownerRunning = false,
): VoiceTranscriptionMode {
  return currentTurnId || (application.supportsSteering && ownerRunning) ? "steer" : "send";
}

/** The session is working, so the composer queues messages and the context cannot be compacted. */
function sessionIsRunning(summary: ThreadSummary): boolean {
  return (
    Boolean(summary.currentTurnId) ||
    (application.supportsSteering && summary.state === "running") ||
    Boolean(summary.capacityRetry) ||
    (summary.settings.collaborationMode === "team" && summary.state === "running")
  );
}

export function ThreadPage({
  collapseThoughts = true,
  navigationOpen = false,
  projects,
  transcriptionConfig = null,
  transcriptionProvider = null,
  onTranscriptionTimingEstimateChange,
  onOpenNavigation,
}: {
  collapseThoughts?: boolean;
  navigationOpen?: boolean;
  projects?: Project[];
  transcriptionConfig?: TranscriptionConfigResponse | null;
  transcriptionProvider?: TranscriptionProvider | null;
  onTranscriptionTimingEstimateChange?(estimate: TranscriptionTimingEstimate): void;
  onOpenNavigation(): void;
}) {
  const { threadId: parameterThreadId = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const newSessionRoute = location.pathname === "/new";
  const newSessionParams = new URLSearchParams(newSessionRoute ? location.search : "");
  const requestedProjectId = newSessionParams.get("projectId") ?? "";
  const requestedWorkerId = newSessionParams.get("workerId") || undefined;
  const selectedWorker = (
    location.state as {
      newSessionWorker?: WorkerSessionSummary & { settings?: SessionSettings };
    } | null
  )?.newSessionWorker;
  const initialNewSessionRef = useRef({
    active: newSessionRoute,
    projectId: requestedProjectId,
    workerId: requestedWorkerId,
    worker: selectedWorker?.workerId === requestedWorkerId ? selectedWorker : undefined,
    workspaceId:
      typeof (location.state as { newSessionWorkspaceId?: unknown } | null)
        ?.newSessionWorkspaceId === "string"
        ? (
            location.state as {
              newSessionWorkspaceId: string;
            }
          ).newSessionWorkspaceId
        : `direct:${location.search}`,
    admitted:
      (location.state as { newSessionProjectId?: unknown } | null)?.newSessionProjectId ===
      requestedProjectId,
  });
  const [createdThreadId, setCreatedThreadId] = useState<string | null>(null);
  const matchedThreadId = matchPath("/threads/:threadId", location.pathname)?.params.threadId ?? "";
  const threadId = parameterThreadId || matchedThreadId || createdThreadId || "";
  const { language, t } = useI18n();
  const languageRef = useRef(language);
  languageRef.current = language;
  const {
    api,
    state,
    appActive,
    foregroundEpoch,
    streamRecoveryEpoch,
    dispatch,
    hydrateCachedDetail = async () => undefined,
    refreshDetail,
    forceRefreshDetail,
    loadOlderDetail,
    loadTurnItems,
    sendReliable,
    retryReliableMessage = async () => undefined,
    forgetReliableMessage = async () => undefined,
    queueVoiceRecording,
    pendingVoiceRecordingThreadIds = [],
    pendingVoiceRecordingIds = [],
    isVoiceRecordingPersisted,
    pendingVoiceRecordingErrors = {},
    pendingVoiceRecordingRetrying = {},
    pendingVoiceInputDismissals = {},
    steeringAttentionDismissals: connectionSteeringAttentionDismissals,
    voiceAttentionDismissals: connectionVoiceAttentionDismissals,
    setSteeringAttentionDismissals: connectionSetSteeringAttentionDismissals,
    setVoiceAttentionDismissals: connectionSetVoiceAttentionDismissals,
    managesAttentionDismissals = false,
    retryPendingVoiceRecording = async () => undefined,
    discardPendingVoiceRecording = async () => undefined,
  } = useConnection();
  const latestStateRef = useRef(state);
  latestStateRef.current = state;
  const activeThreadIdRef = useRef(threadId);
  activeThreadIdRef.current = threadId;
  const viewedThreadVersionRef = useRef<string | null>(null);
  const availableProjects = projects ?? state.snapshot?.projects ?? [];
  const newSessionProject =
    availableProjects.find(
      (candidate) => candidate.id === initialNewSessionRef.current.projectId,
    ) ?? null;
  const [newSessionAdmitted, setNewSessionAdmitted] = useState(
    initialNewSessionRef.current.admitted,
  );
  const [newSessionRejected, setNewSessionRejected] = useState(false);
  const [newSessionHydrated, setNewSessionHydrated] = useState(
    !initialNewSessionRef.current.active,
  );
  const [preparationRetry, setPreparationRetry] = useState(0);
  const [storageWarning, setStorageWarning] = useState(false);
  const [projectWorkers, setProjectWorkers] = useState<WorkerProfile[]>([]);
  const [pickedWorker, setPickedWorker] = useState<WorkerProfile | null>(null);
  const [recoveredWorkerSession, setRecoveredWorkerSession] = useState<
    WorkerSessionSummary | undefined
  >(undefined);
  const [workerPickerEl, setWorkerPickerEl] = useState<HTMLDivElement | null>(null);
  const workerPickerRevealFrameRef = useRef<number | null>(null);
  const [pendingSettings, setPendingSettings] = useState<ClientSessionSettings>(() =>
    clientSessionSettings({
      ...initialSessionSettings(
        state.snapshot?.defaultReasoningEffort,
        state.snapshot?.models ?? [],
        state.snapshot?.taskDefaults,
      ),
      ...initialNewSessionRef.current.worker?.settings,
    }),
  );
  const pendingSettingsRef = useRef(pendingSettings);
  const preparationRef = useRef<NewSessionPreparation>({
    active: initialNewSessionRef.current.active,
    projectId: initialNewSessionRef.current.projectId,
    workerId: initialNewSessionRef.current.workerId,
    clientCreationId: createClientMessageId(),
    value: emptyComposerDraft(),
    settings: pendingSettings,
    phase: "creating",
    threadId: null,
    thread: null,
    revision: 0,
  });
  const pendingSettingsRevisionRef = useRef(0);
  const pendingSettingsTouchedRef = useRef(new Set<PendingSettingsField>());
  const appliedSettingsRevisionRef = useRef(0);
  const settingsApplyPromiseRef = useRef<Promise<ThreadSummary> | null>(null);
  const creationPromiseRef = useRef<Promise<ThreadSummary> | null>(null);
  const preparationOperationRef = useRef<Promise<void> | null>(null);
  const preparationVoiceOperationRef = useRef<Promise<void> | null>(null);
  const preparationGenerationRef = useRef(1);
  const preparationAliveRef = useRef(true);
  const preparationDiscardRef = useRef(false);
  const preparationDraftTouchedRef = useRef(false);
  const savedWorkerDraftUpdatedAtRef = useRef(0);
  const preparationDraftTimerRef = useRef<number | null>(null);
  const preparationLocalSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const preparationDraftSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const projectSubmissionSentRef = useRef(false);
  const projectSubmissionAcceptedRef = useRef(false);
  const sentProjectDraftUpdatedAtRef = useRef<number | undefined>(undefined);
  const staleProjectDraftRef = useRef<ThreadDraft | null>(null);
  const inFlightProjectDraftSupersedersRef = useRef(new Set<() => void>());
  const preparationHydrationRef = useRef<Promise<void> | null>(null);
  const preparationSendRetryRef = useRef<number | null>(null);
  const preparationSendAttemptsRef = useRef(0);
  const [attachmentScope, setAttachmentScope] = useState(0);
  const attachmentScopeRef = useRef(attachmentScope);
  const pendingAttachmentScopesRef = useRef(new Set<number>());
  const attachmentWaitersRef = useRef(new Set<{ scope: number | null; resolve: () => void }>());
  const earlySubmitRef = useRef(false);
  const preparationClaimedForSubmitRef = useRef(false);
  const earlySubmissionRef = useRef<EarlySubmission | null>(null);
  const messageClaimsRef = useRef(new Set<string>());
  const activeMessageFingerprintsRef = useRef(new Set<string>());
  const submittedGoalMessageIdsRef = useRef(new Set<string>());
  const planAcceptanceInFlightRef = useRef(false);
  const planDismissalInFlightRef = useRef(false);
  const composerEditRevisionRef = useRef(0);
  const createdInWorkspaceRef = useRef<string | null>(null);
  const skipInitialCreatedDetailRef = useRef<string | null>(null);
  const [detailLoadError, setDetailLoadError] = useState<string | null>(null);
  const [detailRetry, setDetailRetry] = useState(0);
  const [pendingOptimisticMessage, setPendingOptimisticMessage] =
    useState<OptimisticMessage | null>(null);
  const detail = state.details?.[threadId];
  const searchTarget = useMemo(
    () =>
      application.capabilities.fullTextSearch
        ? searchTargetFromState(location.state, threadId)
        : null,
    [location.state, threadId],
  );
  const summary = reconcileVisibleThreadSummary(
    state.snapshot?.threads.find((thread) => thread.id === threadId),
    detail,
    state.snapshot?.instanceId,
    state.snapshot?.sequence,
  );
  const workerJournal = Boolean(summary?.workerSession);
  const {
    children: workerChildren,
    queuedFollowUps: workerQueuedFollowUps,
    projectKey: workerProjectKey,
  } = useWorkerChildren(
    threadId,
    searchTarget ? undefined : summary?.workerSession,
    summary?.currentTurnId,
  );
  const handoffTimeline = useMemo(
    () =>
      workerJournal
        ? workerHandoffTimeline(detail?.turns, detail?.olderTurnsCursor, workerChildren)
        : null,
    [detail?.turns, detail?.olderTurnsCursor, workerChildren, workerJournal],
  );
  const parentThreadId =
    summary?.relation.kind === "subagent" ? summary.relation.parentThreadId : null;
  const isSubagent = parentThreadId !== null;
  const childSubagents = useMemo(
    () =>
      (state.snapshot?.threads ?? []).filter(
        (thread) =>
          thread.relation.kind === "subagent" && thread.relation.parentThreadId === threadId,
      ),
    [state.snapshot?.threads, threadId],
  );
  const hasFinishableDescendants = useMemo(
    () =>
      Boolean(threadId) &&
      collectFinishableDescendantThreadIds(threadId, state.snapshot?.threads ?? []).length > 0,
    [state.snapshot?.threads, threadId],
  );
  const inputUnavailable = summary?.canAcceptDirectInput === false;
  const parentSummary = parentThreadId
    ? state.snapshot?.threads.find((thread) => thread.id === parentThreadId)
    : undefined;
  const forkedFromId =
    summary?.relation.kind === "session" ? (summary.relation.forkedFromId ?? null) : null;
  const forkParentSummary = forkedFromId
    ? state.snapshot?.threads.find((thread) => thread.id === forkedFromId)
    : undefined;
  const forkChildren = useMemo(
    () =>
      sortForkChildren(
        (state.snapshot?.threads ?? []).filter(
          (thread) =>
            thread.relation.kind === "session" && thread.relation.forkedFromId === threadId,
        ),
      ),
    [state.snapshot?.threads, threadId],
  );
  const pendingForkOperations = useMemo(
    () =>
      forkOperationsFromSnapshot(state.snapshot).filter(
        (operation) => operation.sourceThreadId === threadId && operation.status !== "ready",
      ),
    [state.snapshot, threadId],
  );
  const forkChildrenMenuRef = useRef<HTMLDetailsElement>(null);
  const project =
    newSessionProject ??
    state.snapshot?.projects.find((candidate) => candidate.id === summary?.projectId) ??
    null;
  const supportsArtifacts =
    state.snapshot?.capabilities?.artifacts ?? application.capabilities.artifacts;
  const [artifactShelf, setArtifactShelf] = useState<{
    threadId: string;
    response: ThreadArtifactsResponse;
  } | null>(null);
  const artifactResponse =
    artifactShelf && artifactShelf.threadId === threadId ? artifactShelf.response : null;
  const threadArtifacts = useMemo(() => sessionArtifacts(artifactResponse), [artifactResponse]);
  const [composerDraftState, setComposerDraftState] = useState<ComposerDraftState>(() => ({
    threadId,
    value:
      detail?.draft && !isStaleDraft(api, threadDraftScopeKey(threadId), detail.draft)
        ? {
            input: detail.draft.input,
            ...pastedText(detail.draft),
            images: detail.draft.images,
            files: detail.draft.files ?? [],
            goalMode: detail.draft.goalMode,
            annotations: detail.draft.annotations,
          }
        : emptyComposerDraft(),
  }));
  const composerDraftRef = useRef<ComposerDraftState>(composerDraftState);
  const activeComposerDraft =
    composerDraftRef.current.threadId === threadId
      ? composerDraftRef.current.value
      : emptyComposerDraft();
  const { input, images, files = [], goalMode, annotations } = activeComposerDraft;
  const [composerInputSyncRevision, setComposerInputSyncRevision] = useState(0);
  const [goalBusy, setGoalBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [forkDialogTarget, setForkDialogTarget] = useState<{
    lastTurnId: string;
    agentMessageId: string;
  } | null>(null);
  const forkDialogOpenerRef = useRef<HTMLElement | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [compactRequested, setCompactRequested] = useState(false);
  const compactSawRunningRef = useRef(false);
  const summaryRunning = summary ? sessionIsRunning(summary) : false;
  useEffect(() => {
    setCompactRequested(false);
    compactSawRunningRef.current = false;
  }, [threadId]);
  useEffect(() => {
    // The spinner covers the compaction turn; it ends when that turn does, or after a grace
    // period if the session never started one.
    if (!compactRequested) return;
    if (summaryRunning) {
      compactSawRunningRef.current = true;
      return;
    }
    if (compactSawRunningRef.current) {
      compactSawRunningRef.current = false;
      setCompactRequested(false);
      return;
    }
    const timer = window.setTimeout(() => setCompactRequested(false), 20_000);
    return () => window.clearTimeout(timer);
  }, [compactRequested, summaryRunning]);
  const [refreshing, setRefreshing] = useState(false);
  const [browserUpdating, setBrowserUpdating] = useState(false);
  const [pinUpdating, setPinUpdating] = useState(false);
  const [queueAction, setQueueAction] = useState<QueueAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [teamUpgradeRequired, setTeamUpgradeRequired] = useState(false);
  const [threadMissing, setThreadMissing] = useState(false);
  const currentTurnIdRef = useRef(summary?.currentTurnId ?? null);
  currentTurnIdRef.current = summary?.currentTurnId ?? null;
  const [voiceUploads, setVoiceUploads] = useState<Record<string, VoiceUploadState>>({});
  const [fallbackSteeringAttentionDismissals, setFallbackSteeringAttentionDismissals] = useState<
    SteeringAttentionDismissal[]
  >([]);
  const [fallbackVoiceAttentionDismissals, setFallbackVoiceAttentionDismissals] = useState<
    Record<string, VoiceAttentionDismissal>
  >({});
  const [, setDismissalTick] = useState(0);
  const steeringAttentionDismissals =
    connectionSteeringAttentionDismissals ?? fallbackSteeringAttentionDismissals;
  const voiceAttentionDismissals =
    connectionVoiceAttentionDismissals ?? fallbackVoiceAttentionDismissals;
  const updateSteeringAttentionDismissals = useCallback(
    (
      updater:
        | SteeringAttentionDismissal[]
        | ((current: SteeringAttentionDismissal[]) => SteeringAttentionDismissal[]),
    ) => {
      if (connectionSetSteeringAttentionDismissals) {
        connectionSetSteeringAttentionDismissals(updater);
        if (!managesAttentionDismissals) setDismissalTick((value) => value + 1);
      } else {
        setFallbackSteeringAttentionDismissals(updater);
      }
    },
    [connectionSetSteeringAttentionDismissals, managesAttentionDismissals],
  );
  const updateVoiceAttentionDismissals = useCallback(
    (
      updater:
        | Record<string, VoiceAttentionDismissal>
        | ((
            current: Record<string, VoiceAttentionDismissal>,
          ) => Record<string, VoiceAttentionDismissal>),
    ) => {
      if (connectionSetVoiceAttentionDismissals) {
        connectionSetVoiceAttentionDismissals(updater);
        if (!managesAttentionDismissals) setDismissalTick((value) => value + 1);
      } else {
        setFallbackVoiceAttentionDismissals(updater);
      }
    },
    [connectionSetVoiceAttentionDismissals, managesAttentionDismissals],
  );
  const localVoiceJobIdsRef = useRef(new Set<string>());
  const [voiceCancellationPendingThreads, setVoiceCancellationPendingThreads] = useState<
    Record<string, boolean>
  >({});
  const [voiceRetryPendingThreads, setVoiceRetryPendingThreads] = useState<Record<string, boolean>>(
    {},
  );
  const [voiceTranscriptionActionErrors, setVoiceTranscriptionActionErrors] = useState<
    Record<string, { jobId: string; message: string }>
  >({});
  const [voiceRecoveryPendingThreads, setVoiceRecoveryPendingThreads] = useState<
    Record<string, boolean>
  >({});
  const [voiceDiscardPendingThreads, setVoiceDiscardPendingThreads] = useState<
    Record<string, boolean>
  >({});
  const [voiceRecoveryErrors, setVoiceRecoveryErrors] = useState<Record<string, string>>({});
  const voiceCancellationPending = Boolean(threadId && voiceCancellationPendingThreads[threadId]);
  const voiceRetryPending = Boolean(threadId && voiceRetryPendingThreads[threadId]);
  const voiceRecoveryPending = Boolean(threadId && voiceRecoveryPendingThreads[threadId]);
  const voiceDiscardPending = Boolean(threadId && voiceDiscardPendingThreads[threadId]);
  const voiceRecoveryError = (threadId && voiceRecoveryErrors[threadId]) || null;
  const hasPendingVoiceRecording = Boolean(
    threadId && pendingVoiceRecordingThreadIds.includes(threadId),
  );
  useEffect(() => {
    const failedJobsByThread = new Map<string, string>();
    for (const job of state.snapshot?.voiceTranscriptions ?? []) {
      if (!job.userInput && job.status === "failed") {
        failedJobsByThread.set(job.threadId, job.id);
      }
    }
    setVoiceTranscriptionActionErrors((current) => {
      let changed = false;
      const next: Record<string, { jobId: string; message: string }> = {};
      for (const [id, entry] of Object.entries(current)) {
        if (failedJobsByThread.get(id) === entry.jobId) {
          next[id] = entry;
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [state.snapshot?.voiceTranscriptions]);
  useEffect(() => {
    setVoiceRecoveryErrors((current) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [id, message] of Object.entries(current)) {
        if (pendingVoiceRecordingThreadIds.includes(id)) {
          next[id] = message;
        } else {
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [pendingVoiceRecordingThreadIds]);
  const [transcriptionElapsedSeconds, setTranscriptionElapsedSeconds] = useState(0);
  const handledVoiceRemovalsRef = useRef(new Set<string>());
  const [renaming, setRenaming] = useState(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [showTaskAnchor, setShowTaskAnchor] = useState(false);
  const [highlightedMessageId, setHighlightedMessageId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const anchorScrollGuardRef = useRef(false);
  const anchorScrollGuardTimerRef = useRef<number | null>(null);
  const conversationPaneRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const initialScrollThread = useRef<string | null>(null);
  const followsTail = useRef(true);
  const tailCorrectionFrame = useRef<number | null>(null);
  const smoothTailScroll = useRef(false);
  const smoothTailSettleTimer = useRef<number | null>(null);
  const manualScrollIntent = useRef<{
    kind: "scrollbar" | "tab" | "gesture";
    pointerActive: boolean;
    referenceScrollTop: number;
    timer: number | null;
    cleanupPointerListeners: (() => void) | null;
  } | null>(null);
  const scrollTouchState = useRef<{
    anchorX: number;
    anchorY: number;
    lastX: number;
    lastY: number;
    direction: -1 | 0 | 1;
    target: EventTarget | null;
  } | null>(null);
  const locationNoticeHandled = useRef<string | null>(null);
  const scrollTargetMessageId = useRef<string | null>(null);
  const olderScrollAnchor = useRef<{
    threadId: string;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  // Anchor to a turn, not an index: a live/cache preview may later gain older history.
  // Null explicitly includes all loaded turns after the reader asks for earlier history.
  const [renderedTurnsStart, setRenderedTurnsStart] = useState<{
    threadId: string;
    firstTurnId: string | null;
  } | null>(null);
  const tailTurnsStart = Math.max(0, (detail?.turns.length ?? 0) - RENDERED_TURNS_PAGE);
  const anchoredTurnsStart =
    renderedTurnsStart?.threadId === threadId
      ? renderedTurnsStart.firstTurnId === null
        ? 0
        : (detail?.turns.findIndex((turn) => turn.id === renderedTurnsStart.firstTurnId) ?? -1)
      : -1;
  const turnsStart =
    anchoredTurnsStart < 0 ? tailTurnsStart : Math.min(anchoredTurnsStart, tailTurnsStart);
  const firstRenderedTurnId = detail?.turns[turnsStart]?.id;
  if (
    firstRenderedTurnId &&
    (renderedTurnsStart?.threadId !== threadId ||
      (renderedTurnsStart.firstTurnId !== null &&
        renderedTurnsStart.firstTurnId !== firstRenderedTurnId))
  ) {
    setRenderedTurnsStart({ threadId, firstTurnId: firstRenderedTurnId });
  }
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("overview");
  const [artifactLoadState, setArtifactLoadState] = useState<ArtifactLoadState>("idle");
  const artifactRequestRun = useRef(0);
  const [artifactViewer, setArtifactViewer] = useState<{
    artifact: ArtifactDescriptor;
    opener: HTMLElement | null;
    returnToInspector: boolean;
  } | null>(null);
  const artifactViewerRef = useRef(artifactViewer);
  artifactViewerRef.current = artifactViewer;
  useEffect(() => {
    artifactRequestRun.current += 1;
    setArtifactShelf(null);
    setArtifactLoadState("idle");
    setArtifactViewer(null);
    setInspectorTab("overview");
  }, [threadId]);
  useEffect(() => {
    if (supportsArtifacts) return;
    artifactRequestRun.current += 1;
    setArtifactShelf(null);
    setArtifactLoadState("idle");
    setInspectorTab("overview");
  }, [supportsArtifacts]);
  const [gitChangesState, setGitChangesState] = useState<{
    threadId: string;
    value: GitChangesView;
  } | null>(null);
  const gitChangesRequest = useRef(0);
  const draftTimerRef = useRef<{ threadId: string; timer: number } | null>(null);
  const pendingDraftsRef = useRef(
    new Map<
      string,
      { revision: number; value: UpdateThreadDraftRequest; localUpdatedAt: number }
    >(),
  );
  const savedDraftUpdatedAtRef = useRef(new Map<string, number | null>());
  const savedDraftValueRef = useRef(new Map<string, ThreadDraft | null>());
  const observedDetailDraftRef = useRef(new Map<string, ThreadDraft | null>());
  const activeVoiceUploadThreadsRef = useRef(new Set<string>());
  const pendingVoiceRecordingThreadIdsRef = useRef(new Set<string>());
  pendingVoiceRecordingThreadIdsRef.current = new Set(pendingVoiceRecordingThreadIds);
  const draftRevisionRef = useRef(0);
  const draftSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const draftSendGenerationRef = useRef(new Map<string, number>());
  const activeThreadSendsRef = useRef(new Map<string, number>());
  const lastAcceptedSendGenerationRef = useRef(new Map<string, number>());
  const staleServerDraftUpdatedAtRef = useRef(new Map<string, number>());
  const inFlightThreadDraftSupersedersRef = useRef(new Map<string, Set<() => void>>());
  const inFlightStaleServerClearsRef = useRef(new Set<string>());
  const flushComposerDraftRef = useRef<
    (targetThreadId?: string, keepalive?: boolean) => Promise<void>
  >(() => Promise.resolve());
  const flushComposerDraftEvent = useCallback(
    (targetThreadId?: string, keepalive = false) =>
      flushComposerDraftRef.current(targetThreadId, keepalive),
    [],
  );
  const onDraftFlush = useCallback(() => {
    void flushComposerDraftEvent().catch((caught: unknown) => {
      if (preparationAliveRef.current)
        setError(caught instanceof Error ? caught.message : String(caught));
    });
  }, [flushComposerDraftEvent]);
  const draftTouchedThreadsRef = useRef(new Set<string>());
  const hydratedDraftSourcesRef = useRef(new Map<string, ThreadDraft | null>());
  const legacyAnnotationThreadsRef = useRef(new Set<string>());
  const annotationActionsRef = useRef<{
    create(draft: AnnotationDraft): boolean;
    update(annotationId: string, comment: string): boolean;
    delete(annotationId: string): boolean;
  } | null>(null);
  const createAnnotationEvent = useCallback(
    (draft: AnnotationDraft) => annotationActionsRef.current?.create(draft) ?? false,
    [],
  );
  const updateAnnotationEvent = useCallback(
    (annotationId: string, comment: string) =>
      annotationActionsRef.current?.update(annotationId, comment) ?? false,
    [],
  );
  const deleteAnnotationEvent = useCallback(
    (annotationId: string) => annotationActionsRef.current?.delete(annotationId) ?? false,
    [],
  );
  const attention = useMemo(
    () => state.snapshot?.attention?.filter((item) => item.threadId === threadId) ?? [],
    [state.snapshot?.attention, threadId],
  );
  // Keep an interacted-with standalone form in place until it is answered.
  // A late history response must not reparent it and discard input or focus.
  const standaloneAttentionIds = useRef(new Set<string>());
  const attentionIds = new Set(attention.map((request) => request.id));
  for (const id of standaloneAttentionIds.current) {
    if (!attentionIds.has(id)) standaloneAttentionIds.current.delete(id);
  }
  function userInputToDismiss(targetThreadId: string): QueuedMessage["dismissUserInput"] {
    if (application.supportsSteering) return undefined;
    const request = state.snapshot?.attention?.find(
      (item) =>
        item.threadId === targetThreadId && item.kind === "userInput" && item.turnId && item.itemId,
    );
    return request?.turnId && request.itemId
      ? { turnId: request.turnId, itemId: request.itemId }
      : undefined;
  }
  const goal = state.goals?.[threadId];
  const voiceJob =
    state.snapshot?.voiceTranscriptions?.find(
      (job) => job.threadId === threadId && !job.userInput,
    ) ?? null;
  const voiceRemoval = state.voiceRemovals?.[threadId];
  const activeVoiceJob = voiceJob?.status === "failed" ? null : voiceJob;
  const localActiveVoiceJob =
    activeVoiceJob && localVoiceJobIdsRef.current.has(activeVoiceJob.id) ? activeVoiceJob : null;
  const voiceUpload = voiceUploads[threadId] ?? null;
  const preparingVoiceSubmission = preparationRef.current.active
    ? preparationRef.current.voiceSubmission
    : undefined;
  const threadOptimisticMessages = state.optimisticMessages?.[threadId];
  const optimisticMessages = threadOptimisticMessages ?? [];
  const optimisticTurnMessages: OptimisticMessage[] = optimisticMessages.filter(
    (message) => message.destination === "turn",
  );
  let turnMessagesNeedSort = false;
  if (application.supportsSteering) {
    for (const message of detail?.queuedMessages ?? []) {
      if (message.deliveryMode !== "steer") continue;
      const optimisticIndex = optimisticTurnMessages.findIndex((item) => item.id === message.id);
      if (optimisticIndex !== -1) {
        optimisticTurnMessages[optimisticIndex] = {
          ...optimisticTurnMessages[optimisticIndex]!,
          deliveryError: message.deliveryError,
          serverAccepted: true,
        };
        continue;
      }
      optimisticTurnMessages.push({
        ...message,
        images: message.images ?? [],
        destination: "turn",
        turnId: summary?.currentTurnId ?? null,
        serverAccepted: true,
      });
      turnMessagesNeedSort = true;
    }
  }
  if (turnMessagesNeedSort) optimisticTurnMessages.sort((a, b) => a.createdAt - b.createdAt);
  const optimisticQueuedMessages = optimisticMessages.filter(
    (message) => message.destination === "queue",
  );
  const workerFollowUpMessages = useMemo<QueuedMessageView[]>(() => {
    if (!workerQueuedFollowUps.length) return [];
    const existingIds = new Set<string>();
    for (const message of detail?.queuedMessages ?? []) {
      existingIds.add(message.id);
    }
    for (const turn of detail?.turns ?? []) {
      for (const item of turn.items) {
        if (item.type !== "userMessage") continue;
        existingIds.add(item.id);
        if (item.deliveryReceipt?.clientId) existingIds.add(item.deliveryReceipt.clientId);
      }
    }
    const projected: QueuedMessageView[] = [];
    for (const followUp of workerQueuedFollowUps) {
      const id = `kanban:${followUp.id}:resume`;
      if (existingIds.has(id)) continue;
      existingIds.add(id);
      projected.push({
        id,
        threadId,
        text: followUp.senderName
          ? `${t("Продолжение от «{{worker}}»", { worker: followUp.senderName })}\n${followUp.message}`
          : followUp.message,
        createdAt: followUp.createdAt,
        status: "queued",
        confirmed: true,
        serverAccepted: true,
        readOnly: true,
      });
    }
    return projected;
  }, [detail?.queuedMessages, detail?.turns, t, threadId, workerQueuedFollowUps]);
  const userQueuedMessages = preparationRef.current.active
    ? []
    : mergeOptimisticQueue(detail?.queuedMessages ?? [], optimisticQueuedMessages).filter(
        (message) =>
          message.deliveryMode !== "steer" &&
          (!isQuestionReplyDelivery(message) || Boolean(message.deliveryError)),
      );
  const queuedMessages = preparationRef.current.active
    ? []
    : workerFollowUpMessages.length
      ? [...userQueuedMessages, ...workerFollowUpMessages].sort(
          (left, right) => left.createdAt - right.createdAt,
        )
      : userQueuedMessages;
  const queuedShortcutMessage =
    queueAction === null &&
    userQueuedMessages[0]?.confirmed &&
    userQueuedMessages[0].status === "queued" &&
    !userQueuedMessages[0].readOnly
      ? userQueuedMessages[0]
      : null;
  const dismissalReferences = [
    ...queuedMessages
      .filter((message) => message.deliveryError?.retryable !== false)
      .map((message) => message.dismissUserInput),
    voiceUpload?.mode !== "draft" ? voiceUpload?.dismissUserInput : undefined,
    activeVoiceJob?.mode !== "draft" && !activeVoiceJob?.error
      ? activeVoiceJob?.dismissUserInput
      : undefined,
    pendingVoiceInputDismissals[threadId],
  ];
  const hiddenSteeringAttentionIds = new Set<string>();
  if (application.supportsSteering) {
    const materializedUserMessageIds = new Set<string>();
    for (const turn of detail?.turns ?? []) {
      for (const item of turn.items) {
        if (item.type === "userMessage") materializedUserMessageIds.add(item.id);
      }
    }
    const trackedMessagesById = new Map<
      string,
      { deliveryError?: QueuedMessage["deliveryError"] }
    >();
    for (const message of detail?.queuedMessages ?? []) {
      trackedMessagesById.set(message.id, message);
    }
    for (const message of optimisticTurnMessages) {
      trackedMessagesById.set(message.id, message);
    }
    for (const message of optimisticTurnMessages) {
      if (message.deliveryError?.retryable === false) continue;
      for (const id of message.dismissedAttentionIds ?? []) {
        hiddenSteeringAttentionIds.add(id);
      }
    }
    for (const dismissal of steeringAttentionDismissals) {
      if (dismissal.threadId !== threadId) continue;
      const trackedMessage = trackedMessagesById.get(dismissal.messageId);
      const deliveredExpired =
        dismissal.status === "delivered" &&
        Boolean(
          (dismissal.tracksOptimistic && dismissal.seenInTrackedMessages) ||
          (dismissal.deliveredAtSnapshotEpoch !== undefined &&
            state.snapshotEpoch > dismissal.deliveredAtSnapshotEpoch) ||
          (dismissal.deliveredAtDetailSequence !== undefined &&
            dismissal.deliveredAtDetailSequence !== null &&
            (detail?.version?.sequence ?? 0) > dismissal.deliveredAtDetailSequence),
        );
      const active =
        !dismissal.tracksOptimistic && dismissal.status === "inFlight"
          ? true
          : trackedMessage
            ? trackedMessage.deliveryError?.retryable !== false
            : materializedUserMessageIds.has(dismissal.messageId) ||
              dismissal.status === "inFlight" ||
              (dismissal.status === "delivered" && !deliveredExpired);
      if (!active) continue;
      for (const id of dismissal.attentionIds) {
        hiddenSteeringAttentionIds.add(id);
      }
    }
    const voiceDismissal = voiceAttentionDismissals[threadId];
    if (
      voiceDismissal &&
      !hasBlockingPendingVoiceError(voiceDismissal, pendingVoiceRecordingErrors[threadId])
    ) {
      const relevantVoiceRemoval =
        voiceRemoval &&
        (voiceDismissal.jobId !== null
          ? voiceRemoval.jobId === voiceDismissal.jobId
          : voiceRemoval.jobId !== voiceDismissal.previousVoiceRemovalJobId)
          ? voiceRemoval
          : undefined;
      let voiceActive: boolean;
      if (voiceDismissal.uploading) {
        voiceActive = voiceUpload?.mode !== "draft";
      } else if (voiceJob) {
        voiceActive = voiceJob.status !== "failed" && voiceJob.mode !== "draft" && !voiceJob.error;
      } else if (
        relevantVoiceRemoval?.outcome === "cancelled" ||
        relevantVoiceRemoval?.outcome === "draft"
      ) {
        voiceActive = false;
      } else if (relevantVoiceRemoval?.outcome === "send") {
        voiceActive = true;
      } else if (voiceDismissal.jobId !== null) {
        voiceActive = hasMaterializedVoiceMessage(detail, optimisticMessages, voiceDismissal.jobId);
      } else {
        voiceActive = voiceDismissal.awaitingJob;
      }
      if (voiceActive) {
        for (const id of voiceDismissal.attentionIds) {
          hiddenSteeringAttentionIds.add(id);
        }
      }
    }
  }
  const hiddenAttentionIds = attention
    .filter(
      (request) =>
        request.kind === "userInput" &&
        ((request.isBlocking !== false && hiddenSteeringAttentionIds.has(request.id)) ||
          dismissalReferences.some(
            (reference) =>
              reference &&
              reference.turnId === request.turnId &&
              reference.itemId === request.itemId,
          )),
    )
    .map((request) => request.id);
  const activeMessageFingerprints = new Set<string>();
  const addActiveMessage = (identity: SubmittedMessageIdentity) => {
    activeMessageFingerprints.add(submittedMessageFingerprint(identity));
  };
  for (const message of optimisticMessages) {
    addActiveMessage({
      text: message.text,
      ...pastedText(message),
      images: message.images,
      files: message.files ?? [],
      goal:
        submittedGoalMessageIdsRef.current.has(message.id) ||
        Boolean((message as GoalAwareOptimisticMessage).goal),
    });
  }
  for (const message of detail?.queuedMessages ?? []) {
    addActiveMessage({
      text: message.text,
      ...pastedText(message),
      images: message.images ?? [],
      files: message.files ?? [],
      goal: Boolean(message.goal),
    });
  }
  const activeTurn = summary?.currentTurnId
    ? detail?.turns.find((turn) => turn.id === summary.currentTurnId)
    : null;
  for (const item of activeTurn?.items ?? []) {
    if (item.type !== "userMessage") continue;
    addActiveMessage({
      text: item.text,
      ...pastedText(item),
      images: item.images,
      files: item.files ?? [],
      goal: submittedGoalMessageIdsRef.current.has(item.id),
    });
  }
  if (
    summary?.settings.collaborationMode === "team" &&
    summary.state === "running" &&
    !summary.currentTurnId
  ) {
    const message = latestRootUserMessage(detail);
    if (message?.type === "userMessage") {
      addActiveMessage({
        text: message.text,
        ...pastedText(message),
        images: message.images,
        files: message.files ?? [],
        goal: submittedGoalMessageIdsRef.current.has(message.id),
      });
    }
  }
  activeMessageFingerprintsRef.current = activeMessageFingerprints;
  const latestPlan = useMemo(() => {
    if (isSubagent) return null;
    const plan = findLatestPlan(detail?.turns);
    return summary?.settings.collaborationMode === "plan" ||
      summary?.awaitingPlanResponse ||
      (plan?.ready && summary?.dismissedPlanTurnId === plan.turn.id)
      ? plan
      : null;
  }, [
    detail?.turns,
    isSubagent,
    summary?.settings.collaborationMode,
    summary?.awaitingPlanResponse,
    summary?.dismissedPlanTurnId,
  ]);
  // Codex projects the receipt itself because its initial history omits command output.
  const showMemoryToolReceipts =
    application.provider !== "codex" && Boolean(summary?.workerSession);
  const groupedTurnActivities = useMemo(
    () =>
      new Map(
        (detail?.turns ?? []).map((turn) => {
          const rawForDisplay = activitiesForThreadDisplay(turn.items, isSubagent).map(
            (item): ActivityItem => {
              if (!showMemoryToolReceipts) return item;
              const memorySave = parseWorkerMemorySave(item);
              if (!memorySave) return item;
              return {
                type: "workerMemorySaved",
                id: `memory-saved:${item.id}`,
                status: "completed",
                timestamp: turn.startedAt ?? 0,
                afterItemId: item.id,
                ...(memorySave.target ? { target: memorySave.target } : {}),
                ...(memorySave.scope ? { scope: memorySave.scope } : {}),
                ...(memorySave.changes.length ? { changes: memorySave.changes } : {}),
              };
            },
          );
          const filtered = rawForDisplay.filter(
            (item) =>
              (!isTechnicalActivity(item) || (collapseThoughts && item.type === "reasoning")) &&
              !(
                item.type === "error" &&
                (item.failureKind === "modelCapacity" ||
                  turn.id === summary?.capacityRetry?.failedTurnId)
              ),
          );
          const displayed = activitiesForDisplay(filtered).filter(hasVisibleActivity);
          const protectedAnswerId = findProtectedAnswerId(
            rawForDisplay,
            displayed,
            turn.status,
            application.supportsSteering,
          );
          const entries = groupActivities(filtered, {
            collapseThoughts,
            protectedAnswerId,
          });
          const completionResponseId =
            turn.status === "completed" && !turn.backgroundCommand
              ? entries
                  .flatMap((entry) =>
                    Array.isArray(entry) ? entry : isThoughtGroupEntry(entry) ? [] : [entry],
                  )
                  .reverse()
                  .find(
                    (item) =>
                      (item.type === "agentMessage" || item.type === "plan") &&
                      item.status === "completed" &&
                      Boolean(item.text.trim()),
                  )?.id
              : undefined;
          return [turn.id, { entries, completionResponseId }] as const;
        }),
      ),
    [
      collapseThoughts,
      detail?.turns,
      isSubagent,
      showMemoryToolReceipts,
      summary?.capacityRetry?.failedTurnId,
    ],
  );
  const loadTurnJournal = useCallback(
    (turnId: string) => loadTurnItems(threadId, turnId),
    [loadTurnItems, threadId],
  );
  const technicalTurnActivities = useMemo(
    () =>
      new Map(
        (detail?.turns ?? []).map(
          (turn) =>
            [
              turn.id,
              isSubagent
                ? []
                : turn.items.filter(
                    (item) =>
                      isTechnicalActivity(item) ||
                      (item.type === "error" &&
                        (item.failureKind === "modelCapacity" ||
                          turn.id === summary?.capacityRetry?.failedTurnId)),
                  ),
            ] as const,
        ),
      ),
    [detail?.turns, isSubagent, summary?.capacityRetry?.failedTurnId],
  );
  const forkFromTurnEvent = useCallback(
    (lastTurnId: string, agentMessageId: string, opener?: HTMLElement) => {
      forkDialogOpenerRef.current = opener ?? null;
      setForkDialogTarget({ lastTurnId, agentMessageId });
    },
    [],
  );
  const supportsForks = state.snapshot?.capabilities?.forks ?? application.capabilities.forks;
  const supportsGoal = state.snapshot?.capabilities?.goal ?? application.capabilities.goal;
  const supportsTeam = state.snapshot?.capabilities?.team ?? application.capabilities.team;
  const completedTurnForkActions = useMemo(() => {
    const actions = new Map<
      string,
      { responseId: string; action: { disabled: boolean; onFork(opener?: HTMLElement): void } }
    >();
    if (isSubagent || !supportsForks) return actions;
    for (const turn of detail?.turns ?? []) {
      const responseId = findForkResponseId(turn);
      if (!responseId) continue;
      actions.set(turn.id, {
        responseId,
        action: {
          disabled: false,
          onFork: (opener) => forkFromTurnEvent(turn.id, responseId, opener),
        },
      });
    }
    return actions;
  }, [detail?.turns, forkFromTurnEvent, isSubagent, supportsForks]);
  const latestAnnotatableId = useMemo(
    () => findLatestAnnotatable(detail, summary?.currentTurnId ?? null),
    [detail, summary?.currentTurnId],
  );
  const voiceMessageMaterialized = activeVoiceJob
    ? hasMaterializedVoiceMessage(detail, optimisticMessages, activeVoiceJob.id)
    : false;
  const draftVoiceProgress: VoiceProgress | null =
    localActiveVoiceJob?.mode === "draft"
      ? {
          status: localActiveVoiceJob.status as Exclude<VoiceTranscriptionStatus, "failed">,
          elapsedSeconds: transcriptionElapsedSeconds,
          estimatedTotalSeconds: localActiveVoiceJob.estimatedTotalSeconds,
        }
      : voiceUpload?.mode === "draft"
        ? {
            status: "uploading",
            elapsedSeconds: transcriptionElapsedSeconds,
            estimatedTotalSeconds: null,
          }
        : null;
  const autoVoiceProgress: VoiceProgress | null =
    activeVoiceJob && activeVoiceJob.mode !== "draft" && !voiceMessageMaterialized
      ? {
          status: activeVoiceJob.status as Exclude<VoiceTranscriptionStatus, "failed">,
          elapsedSeconds: transcriptionElapsedSeconds,
          estimatedTotalSeconds: activeVoiceJob.estimatedTotalSeconds,
        }
      : voiceUpload && voiceUpload.mode !== "draft"
        ? {
            status: "uploading",
            elapsedSeconds: transcriptionElapsedSeconds,
            estimatedTotalSeconds: null,
          }
        : preparingVoiceSubmission
          ? {
              status: "uploading",
              elapsedSeconds: transcriptionElapsedSeconds,
              estimatedTotalSeconds: null,
            }
          : null;
  const autoVoiceProgressKey = autoVoiceProgress
    ? `${activeVoiceJob?.id ?? `upload:${threadId}`}:${autoVoiceProgress.status}`
    : null;
  const pendingVoiceSendRemoval =
    voiceRemoval?.outcome === "send" && !handledVoiceRemovalsRef.current.has(voiceRemoval.jobId);
  const hideVoiceDraftInComposer =
    (activeVoiceJob !== null && activeVoiceJob.mode !== "draft") ||
    (voiceUpload !== null && voiceUpload.mode !== "draft") ||
    Boolean(preparingVoiceSubmission) ||
    pendingVoiceSendRemoval;
  const activeProgress = summary?.currentTurnId
    ? detail?.turns.find((turn) => turn.id === summary.currentTurnId)?.progress
    : undefined;
  const gitChangesRefreshKey = summary?.currentTurnId
    ? [
        summary.currentTurnId,
        activeProgress?.filesChanged ?? 0,
        activeProgress?.additions ?? 0,
        activeProgress?.deletions ?? 0,
      ].join(":")
    : "idle";

  const downloadFile = useCallback(
    async (path: string) => {
      const ticket = await api.createDownload(threadId, path);
      await openDownloadUrl(api.settings.baseUrl, ticket.downloadUrl);
    },
    [api, threadId],
  );

  const openInspectorArtifact = useCallback(
    (artifact: SessionArtifact, opener: HTMLButtonElement) => {
      setInspectorOpen(false);
      setArtifactViewer({ artifact: artifact.preview, opener, returnToInspector: true });
    },
    [],
  );
  const openLinkedArtifact = useCallback<LocalArtifactOpener>((artifact, opener) => {
    setInspectorOpen(false);
    setArtifactViewer({ artifact, opener, returnToInspector: false });
  }, []);
  const closeArtifact = useCallback(() => {
    const returnToInspector = artifactViewerRef.current?.returnToInspector ?? false;
    setArtifactViewer(null);
    if (returnToInspector) {
      setInspectorTab(supportsArtifacts ? "artifacts" : "overview");
      setInspectorOpen(true);
    }
  }, [supportsArtifacts]);

  const loadArtifact = useCallback(
    async (artifact: ArtifactDescriptor): Promise<ArtifactLoadResult> => {
      const ticket = await api.createDownload(threadId, artifact.path);
      const fileName = ticket.fileName || artifact.fileName;
      if (typeof ticket.size === "number" && ticket.size > artifact.maxBytes) {
        return { state: "tooLarge", fileName, size: ticket.size };
      }
      const response = await fetch(new URL(ticket.downloadUrl, `${api.settings.baseUrl}/`), {
        cache: "no-store",
      });
      if (!response.ok) throw new Error(`Artifact download failed with HTTP ${response.status}`);
      const data = await response.arrayBuffer();
      const size = typeof ticket.size === "number" ? ticket.size : data.byteLength;
      if (size > artifact.maxBytes) return { state: "tooLarge", fileName, size };
      return { state: "ready", data, fileName, size };
    },
    [api, threadId],
  );

  const localImageLoadsRef = useRef({ threadId, values: new Map<string, Promise<Blob>>() });
  if (localImageLoadsRef.current.threadId !== threadId) {
    localImageLoadsRef.current = { threadId, values: new Map() };
  }
  const loadLocalImage = useCallback<LocalImageLoader>(
    (path, options) => {
      if (options?.bypassCache) {
        localImageLoadsRef.current.values.delete(path);
      } else {
        const cached = localImageLoadsRef.current.values.get(path);
        if (cached) return cached;
      }
      const request = (async () => {
        const descriptor = artifactDescriptor(path);
        if (descriptor?.kind !== "image") throw new Error("Unsupported local image format");
        const result = await loadArtifact(descriptor);
        if (result.state !== "ready") throw new Error("Local image is too large");
        if (result.data.byteLength === 0) throw new Error("Local image is empty");
        return new Blob([result.data], { type: localImageMimeType(path) });
      })();
      localImageLoadsRef.current.values.set(path, request);
      void request.catch(() => {
        if (localImageLoadsRef.current.values.get(path) === request) {
          localImageLoadsRef.current.values.delete(path);
        }
      });
      return request;
    },
    [loadArtifact],
  );

  function snapshotPreparation(): NewSessionPreparation {
    const current = preparationRef.current;
    const claimed = earlySubmissionRef.current;
    const claimedDraft = claimed?.draft;
    let value: UpdateThreadDraftRequest;
    if (claimed?.staged) {
      value = claimed.composerCleared
        ? current.value
        : composerEditRevisionRef.current === claimed.editRevision
          ? emptyComposerDraft()
          : subtractSubmittedDraft(current.value, claimed.originalDraft, claimedDraft);
    } else if (claimed && claimedDraft) {
      const remaining = claimed.composerCleared
        ? current.value
        : composerEditRevisionRef.current === claimed.editRevision
          ? emptyComposerDraft()
          : subtractSubmittedDraft(current.value, claimed.originalDraft, claimedDraft);
      value = composerDraftHasContent(remaining)
        ? mergeComposerDrafts(claimedDraft, remaining)
        : claimedDraft;
    } else {
      value = current.value;
    }
    return {
      ...current,
      value: structuredClone(value),
      settings: structuredClone(current.settings),
      submission: earlySubmissionRef.current
        ? structuredClone({
            id: earlySubmissionRef.current.id,
            intent: earlySubmissionRef.current.intent,
            input: earlySubmissionRef.current.input,
            draft: earlySubmissionRef.current.draft,
            staged: earlySubmissionRef.current.staged,
          })
        : current.submission,
    };
  }

  function preparationGenerationActive(generation: number): boolean {
    return (
      (preparationAliveRef.current ||
        preparationOperationRef.current !== null ||
        preparationVoiceOperationRef.current !== null) &&
      preparationGenerationRef.current === generation &&
      preparationRef.current.active &&
      !preparationDiscardRef.current
    );
  }

  function assertPreparationGeneration(generation: number): void {
    if (!preparationGenerationActive(generation)) throw PREPARATION_SUPERSEDED;
  }

  function invalidatePreparation(): void {
    preparationAliveRef.current = false;
    // Navigation releases the view, not a send the user has already requested.
    if (preparationOperationRef.current || preparationVoiceOperationRef.current) return;
    preparationGenerationRef.current += 1;
    for (const waiter of attachmentWaitersRef.current) waiter.resolve();
    attachmentWaitersRef.current.clear();
  }

  function trackPreparationOperation(operation: Promise<void>): void {
    let submissions = pendingNewSessionSubmissions.get(api);
    if (!submissions) {
      submissions = new Map();
      pendingNewSessionSubmissions.set(api, submissions);
    }
    const { projectId } = preparationRef.current;
    const scope = newSessionScopeKey(projectId, initialNewSessionRef.current.workerId);
    submissions.set(scope, operation);
    void operation
      .finally(() => {
        if (submissions.get(scope) === operation) submissions.delete(scope);
      })
      .catch(() => undefined);
  }

  function takeStaleProjectDraft(): ThreadDraft | null {
    const stale = staleProjectDraftRef.current;
    staleProjectDraftRef.current = null;
    return stale;
  }

  async function performClearStaleProjectDraft(
    projectId: string,
    stale: ThreadDraft,
    scope: string,
  ): Promise<void> {
    if (!composerDraftHasContent(stale)) return;
    markSupersededDraftUpdatedAt(api, scope, stale.updatedAt);
    try {
      const cleared = await api.updateProjectDraft(
        projectId,
        normalizeNewSessionDraft(stale),
        emptyComposerDraft(),
        { expectedUpdatedAt: stale.updatedAt },
      );
      dispatch({ type: "projectDraft", projectId, draft: cleared });
    } catch {
      // Keep stale.updatedAt guarded so reopening /new ignores it and retries cleanup.
    }
  }

  function enqueueClearStaleProjectDraft(
    projectId: string,
    stale: ThreadDraft,
    saveKey: string,
    scope: string,
  ): Promise<void> {
    if (!composerDraftHasContent(stale)) return Promise.resolve();
    markSupersededDraftUpdatedAt(api, scope, stale.updatedAt);
    const completion = (
      pendingNewSessionDraftSaves.get(saveKey) ?? preparationDraftSaveChainRef.current
    )
      .catch(() => undefined)
      .then(() => performClearStaleProjectDraft(projectId, stale, scope))
      .finally(() => {
        if (pendingNewSessionDraftSaves.get(saveKey) === completion) {
          pendingNewSessionDraftSaves.delete(saveKey);
        }
      });
    preparationDraftSaveChainRef.current = completion;
    pendingNewSessionDraftSaves.set(saveKey, completion);
    return completion;
  }

  function enqueuePreparationLocalSave(snapshot: NewSessionPreparation): Promise<boolean> {
    const draftWorkerId = initialNewSessionRef.current.workerId;
    const key = newSessionDraftSaveKey(api.settings, snapshot.projectId, draftWorkerId);
    const request = (pendingNewSessionLocalSaves.get(key) ?? preparationLocalSaveChainRef.current)
      .catch(() => undefined)
      .then(async () => {
        if (!draftWorkerId && !snapshot.submission && !snapshot.voiceSubmission) return true;
        const saved = await saveNewSessionDraft(
          api.settings,
          snapshot.projectId,
          snapshot.value,
          {
            ...(draftWorkerId ? { workerId: draftWorkerId } : {}),
            ...(!draftWorkerId && snapshot.workerId ? { selectedWorkerId: snapshot.workerId } : {}),
            ...(!draftWorkerId && snapshot.workerSession
              ? { selectedWorkerSession: snapshot.workerSession }
              : {}),
            clientCreationId: snapshot.clientCreationId,
            phase: snapshot.phase,
            threadId: snapshot.threadId,
            thread: snapshot.thread,
            ...(snapshot.threadDraftUpdatedAt !== undefined
              ? { threadDraftUpdatedAt: snapshot.threadDraftUpdatedAt }
              : {}),
            revision: snapshot.revision,
            settings: snapshot.settings,
            submission: snapshot.submission,
            voiceSubmission: snapshot.voiceSubmission,
            sharedDraftUpdatedAt: snapshot.sharedDraftUpdatedAt,
            attachments: snapshot.attachments,
          },
          ...(snapshot.workerDraftUpdatedAt === undefined
            ? ([] as const)
            : ([snapshot.workerDraftUpdatedAt] as const)),
        );
        if (saved && snapshot.workerDraftUpdatedAt !== undefined) {
          savedWorkerDraftUpdatedAtRef.current = Math.max(
            savedWorkerDraftUpdatedAtRef.current,
            snapshot.workerDraftUpdatedAt,
          );
        }
        if (!saved && preparationAliveRef.current) setStorageWarning(true);
        return saved;
      });
    const completion = request
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (pendingNewSessionLocalSaves.get(key) === completion)
          pendingNewSessionLocalSaves.delete(key);
      });
    preparationLocalSaveChainRef.current = completion;
    pendingNewSessionLocalSaves.set(key, completion);
    return request;
  }

  function enqueuePreparationSave(
    snapshot: NewSessionPreparation,
    keepalive = false,
  ): Promise<boolean> {
    // Staging and voice submissions must persist locally right away without waiting
    // behind any in-flight network PUT /projects/:id/draft.
    if (
      snapshot.submission?.staged ||
      snapshot.voiceSubmission ||
      snapshot.sharedBase === undefined
    ) {
      return enqueuePreparationLocalSave(snapshot);
    }
    const draftWorkerId = initialNewSessionRef.current.workerId;
    const key = newSessionDraftSaveKey(api.settings, snapshot.projectId, draftWorkerId);
    const localSave = enqueuePreparationLocalSave(snapshot);
    const request = (pendingNewSessionDraftSaves.get(key) ?? preparationDraftSaveChainRef.current)
      .catch(() => undefined)
      .then(async () => {
        let saved = await localSave;
        if (
          earlySubmissionRef.current?.staged ||
          preparationRef.current.submission?.staged ||
          preparationRef.current.voiceSubmission ||
          preparationDiscardRef.current
        ) {
          return saved;
        }
        const value = snapshot.submission?.draft ?? snapshot.value;
        const base = normalizeNewSessionDraft(snapshot.sharedBase ?? emptyComposerDraft());
        if (JSON.stringify(normalizeNewSessionDraft(value)) !== JSON.stringify(base)) {
          const scope = newSessionScopeKey(snapshot.projectId, draftWorkerId);
          const payloadKey = draftPayloadKey(value);
          const supersededPayload: { release: (() => void) | null } = { release: null };
          const markInFlightSuperseded = () => {
            if (!supersededPayload.release) {
              supersededPayload.release = trackSupersededDraftPayload(api, scope, payloadKey);
            }
          };
          inFlightProjectDraftSupersedersRef.current.add(markInFlightSuperseded);
          try {
            const draft = await api.updateProjectDraft(snapshot.projectId, base, value, {
              keepalive,
            });
            snapshot.sharedDraftUpdatedAt = draft.updatedAt;
            snapshot.sharedBase = draft;
            if (projectSubmissionAcceptedRef.current) {
              if (draft.updatedAt !== sentProjectDraftUpdatedAtRef.current) {
                await performClearStaleProjectDraft(snapshot.projectId, draft, scope);
              } else if (composerDraftHasContent(draft)) {
                markSupersededDraftUpdatedAt(api, scope, draft.updatedAt);
              }
              return saved;
            }
            if (
              earlySubmissionRef.current?.staged ||
              preparationRef.current.submission?.staged ||
              preparationRef.current.voiceSubmission ||
              preparationDiscardRef.current
            ) {
              if (!projectSubmissionSentRef.current) {
                if (preparationRef.current.projectId === snapshot.projectId) {
                  preparationRef.current.sharedBase = draft;
                  preparationRef.current.sharedDraftUpdatedAt = draft.updatedAt;
                }
              } else if (draft.updatedAt !== sentProjectDraftUpdatedAtRef.current) {
                if (composerDraftHasContent(draft)) {
                  markSupersededDraftUpdatedAt(api, scope, draft.updatedAt);
                }
                staleProjectDraftRef.current = draft;
              }
              return saved;
            }
            dispatch({ type: "projectDraft", projectId: snapshot.projectId, draft });
            if (
              preparationGenerationActive(preparationGenerationRef.current) &&
              preparationRef.current.projectId === snapshot.projectId
            ) {
              const current = preparationRef.current;
              current.sharedBase = draft;
              current.sharedDraftUpdatedAt = draft.updatedAt;
              if (earlySubmissionRef.current && !earlySubmissionRef.current.staged) {
                earlySubmissionRef.current.draft = mergeProjectDraft(
                  draft,
                  value,
                  earlySubmissionRef.current.draft,
                );
                earlySubmissionRef.current.input = formatAnnotatedMessage(
                  earlySubmissionRef.current.draft.input,
                  earlySubmissionRef.current.draft.annotations,
                  language,
                );
                if (current.submission) {
                  current.submission.draft = earlySubmissionRef.current.draft;
                  current.submission.input = earlySubmissionRef.current.input;
                }
                snapshot.submission = current.submission;
              } else if (!current.submission) {
                const merged = mergeProjectDraft(draft, value, current.value);
                const changed =
                  JSON.stringify(normalizeNewSessionDraft(merged)) !==
                  JSON.stringify(normalizeNewSessionDraft(current.value));
                current.value = merged;
                if (changed) commitComposerDraft({ threadId, value: merged });
              }
            }
            if (draftWorkerId || snapshot.submission || snapshot.voiceSubmission) {
              saved = (await enqueuePreparationLocalSave(snapshot)) && saved;
            }
          } finally {
            inFlightProjectDraftSupersedersRef.current.delete(markInFlightSuperseded);
            supersededPayload.release?.();
          }
        }
        return saved;
      });
    const completion = request
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (pendingNewSessionDraftSaves.get(key) === completion)
          pendingNewSessionDraftSaves.delete(key);
      });
    preparationDraftSaveChainRef.current = completion;
    pendingNewSessionDraftSaves.set(key, completion);
    return request;
  }

  function flushPreparation(keepalive = false): Promise<void> {
    if (preparationDraftTimerRef.current !== null) {
      window.clearTimeout(preparationDraftTimerRef.current);
      preparationDraftTimerRef.current = null;
    }
    // An effect cleanup can run before the worker draft has loaded its saved creation ID.
    if (
      !preparationRef.current.active ||
      !newSessionAdmitted ||
      preparationDiscardRef.current ||
      (initialNewSessionRef.current.workerId && !newSessionHydrated)
    ) {
      return preparationDraftSaveChainRef.current;
    }
    return enqueuePreparationSave(snapshotPreparation(), keepalive).then(() => undefined);
  }

  function schedulePreparationDraftSave(): void {
    if (
      !preparationRef.current.active ||
      !newSessionHydrated ||
      !newSessionAdmitted ||
      preparationDiscardRef.current
    ) {
      return;
    }
    if (preparationDraftTimerRef.current !== null) {
      window.clearTimeout(preparationDraftTimerRef.current);
    }
    const timer = window.setTimeout(() => {
      if (preparationDraftTimerRef.current === timer) {
        preparationDraftTimerRef.current = null;
      }
      if (!preparationDiscardRef.current) {
        void enqueuePreparationSave(snapshotPreparation()).catch((caught: unknown) => {
          if (preparationAliveRef.current)
            setError(caught instanceof Error ? caught.message : t("Не удалось сохранить черновик"));
        });
      }
    }, DRAFT_SAVE_DELAY_MS);
    preparationDraftTimerRef.current = timer;
  }

  function setPendingAttachments(pending: boolean, scope = attachmentScopeRef.current): void {
    if (pending) {
      pendingAttachmentScopesRef.current.add(scope);
      return;
    }
    pendingAttachmentScopesRef.current.delete(scope);
    for (const waiter of attachmentWaitersRef.current) {
      if (waiter.scope !== null && pendingAttachmentScopesRef.current.has(waiter.scope)) {
        continue;
      }
      if (waiter.scope === null && pendingAttachmentScopesRef.current.size > 0) continue;
      attachmentWaitersRef.current.delete(waiter);
      waiter.resolve();
    }
  }

  function waitForPendingAttachments(scope: number | null = null): Promise<void> {
    if (
      scope === null
        ? pendingAttachmentScopesRef.current.size === 0
        : !pendingAttachmentScopesRef.current.has(scope)
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => attachmentWaitersRef.current.add({ scope, resolve }));
  }

  function replacePreparationDraft(value: UpdateThreadDraftRequest, updateState = true): void {
    preparationDraftTouchedRef.current = true;
    const current = preparationRef.current;
    preparationRef.current = {
      ...current,
      value,
      revision: current.revision + 1,
      ...(initialNewSessionRef.current.workerId
        ? {
            workerDraftUpdatedAt: Math.max(
              performance.timeOrigin + performance.now(),
              (current.workerDraftUpdatedAt ?? 0) + 0.001,
            ),
          }
        : {}),
    };
    const next = { threadId, value };
    if (updateState) commitComposerDraft(next);
    else composerDraftRef.current = next;
  }

  /**
   * A session started in a project is a task in progress on the project's board. Its text is read
   * from the session when a recording carries it; the session works without its card.
   */
  function joinBoard(projectId: string, createdThread: ThreadSummary, description: string) {
    if (
      !application.supportsKanban ||
      preparationRef.current.workerId ||
      Boolean(createdThread.workerSession)
    ) {
      return;
    }
    void api
      .createKanbanCard(projectId, {
        description,
        clientCreationId: `session:${createdThread.id}`,
        threadId: createdThread.id,
      })
      .catch(() => undefined);
  }

  async function ensureCreatedThread(
    activeProject: Project,
    generation: number,
  ): Promise<ThreadSummary> {
    assertPreparationGeneration(generation);
    await preparationHydrationRef.current;
    assertPreparationGeneration(generation);
    const prepared = preparationRef.current.thread;
    if (prepared) return prepared;
    if (!creationPromiseRef.current) {
      const request = (async () => {
        assertPreparationGeneration(generation);
        const existingThreadId = preparationRef.current.threadId;
        let thread = existingThreadId
          ? state.snapshot?.threads.find((candidate) => candidate.id === existingThreadId)
          : undefined;
        if (!thread) {
          if (existingThreadId) {
            const existing = await api.readThread(existingThreadId, { fresh: true });
            thread = existing.summary;
            if (application.supportsSteering || preparationRef.current.workerId) {
              savedDraftUpdatedAtRef.current.set(
                existingThreadId,
                existing.draft?.updatedAt ?? null,
              );
              savedDraftValueRef.current.set(existingThreadId, existing.draft ?? null);
            }
          } else {
            if (!(await enqueuePreparationSave(snapshotPreparation()))) {
              throw new Error(t("Не удалось сохранить черновик на устройстве"));
            }
            assertPreparationGeneration(generation);
            const submittedDraft =
              earlySubmissionRef.current?.draft ?? preparationRef.current.voiceSubmission?.draft;
            const { workerId } = preparationRef.current;
            const created = await api.createProjectThread(
              activeProject.id,
              preparationRef.current.clientCreationId,
              submittedDraft && (workerId || submittedDraft.files?.some((file) => file.path))
                ? structuredClone({
                    ...submittedDraft,
                    ...(workerId && submittedDraft.files
                      ? { files: submittedDraft.files.filter((file) => file.path) }
                      : {}),
                  })
                : undefined,
              ...(workerId ? ([workerId] as const) : ([] as const)),
            );
            assertPreparationGeneration(generation);
            thread = created.thread;
            if (application.supportsSteering || workerId) {
              savedDraftUpdatedAtRef.current.set(thread.id, created.draft?.updatedAt ?? null);
              savedDraftValueRef.current.set(thread.id, created.draft ?? null);
            }
            const transferredFiles = created.draft
              ? mergeComposerFiles(
                  created.draft.files ?? [],
                  workerId ? (submittedDraft?.files ?? []).filter((file) => !file.path) : [],
                )
              : undefined;
            const voice = preparationRef.current.voiceSubmission;
            if (voice) {
              voice.draftUpdatedAt = created.draft?.updatedAt ?? null;
              if (transferredFiles) {
                voice.draft.files = transferredFiles;
                preparationRef.current.value.files = transferredFiles;
              }
            }
            if (transferredFiles && earlySubmissionRef.current) {
              earlySubmissionRef.current.draft.files = transferredFiles;
              if (preparationRef.current.submission)
                preparationRef.current.submission.draft.files = transferredFiles;
            }
          }
          assertPreparationGeneration(generation);
        }
        preparationRef.current = {
          ...preparationRef.current,
          phase: "transferring",
          threadId: thread.id,
          thread,
          ...(preparationRef.current.workerId
            ? { threadDraftUpdatedAt: savedDraftUpdatedAtRef.current.get(thread.id) ?? null }
            : {}),
        };
        await enqueuePreparationSave(snapshotPreparation());
        assertPreparationGeneration(generation);
        return thread;
      })();
      creationPromiseRef.current = request;
      void request.catch(() => {
        if (creationPromiseRef.current === request) creationPromiseRef.current = null;
      });
    }
    const thread = await creationPromiseRef.current;
    assertPreparationGeneration(generation);
    return thread;
  }

  async function applyPendingSettings(
    thread: ThreadSummary,
    generation: number,
  ): Promise<ThreadSummary> {
    assertPreparationGeneration(generation);
    if (settingsApplyPromiseRef.current) {
      await settingsApplyPromiseRef.current;
      assertPreparationGeneration(generation);
      return applyPendingSettings(preparationRef.current.thread ?? thread, generation);
    }
    if (appliedSettingsRevisionRef.current === pendingSettingsRevisionRef.current) {
      return preparationRef.current.thread ?? thread;
    }
    const request = (async () => {
      let configured = preparationRef.current.thread ?? thread;
      while (appliedSettingsRevisionRef.current !== pendingSettingsRevisionRef.current) {
        assertPreparationGeneration(generation);
        const revision = pendingSettingsRevisionRef.current;
        const patch = settingsPatchBetween(
          configured.settings,
          pendingSettingsRef.current,
          pendingSettingsTouchedRef.current,
        );
        if (Object.keys(patch).length > 0) {
          configured = await api.updateThreadSettings(thread.id, patch);
          assertPreparationGeneration(generation);
          preparationRef.current = { ...preparationRef.current, thread: configured };
        }
        appliedSettingsRevisionRef.current = revision;
      }
      return configured;
    })();
    settingsApplyPromiseRef.current = request;
    try {
      return await request;
    } finally {
      if (settingsApplyPromiseRef.current === request) {
        settingsApplyPromiseRef.current = null;
      }
    }
  }

  function activateCreatedThread(
    thread: ThreadSummary,
    draft: ThreadDraft | null,
    generation: number,
  ): boolean {
    if (!preparationGenerationActive(generation)) return false;
    const targetThreadId = thread.id;
    preparationDiscardRef.current = true;
    preparationRef.current = {
      ...preparationRef.current,
      active: false,
      threadId: targetThreadId,
      thread,
    };
    activeThreadIdRef.current = targetThreadId;
    createdInWorkspaceRef.current = targetThreadId;
    skipInitialCreatedDetailRef.current = state.network === "connected" ? targetThreadId : null;
    draftTouchedThreadsRef.current.add(targetThreadId);
    hydratedDraftSourcesRef.current.set(targetThreadId, draft);
    const value = composerDraftRef.current.value;
    const next = { threadId: targetThreadId, value };
    commitComposerDraft(next);
    setCreatedThreadId(targetThreadId);
    if (!preparationAliveRef.current || preparationGenerationRef.current !== generation) {
      return false;
    }
    dispatch({ type: "thread", thread });
    const instanceId = state.snapshot?.instanceId;
    if (instanceId) {
      dispatch({
        type: "detail",
        detail: {
          version: { instanceId, sequence: state.snapshot?.sequence ?? 0 },
          summary: thread,
          turns: [],
          queuedMessages: [],
          olderTurnsCursor: null,
          draft,
        },
      });
    }
    if (!preparationAliveRef.current || preparationGenerationRef.current !== generation) {
      return false;
    }
    navigate(`/threads/${encodeURIComponent(targetThreadId)}`, {
      replace: true,
      state: {
        ...(typeof location.state === "object" && location.state ? location.state : {}),
        focusComposer: true,
        newSessionWorkspaceId: initialNewSessionRef.current.workspaceId,
      },
    });
    return true;
  }

  function currentComposerDraft(
    targetThreadId = activeThreadIdRef.current,
  ): UpdateThreadDraftRequest {
    return composerDraftRef.current.threadId === targetThreadId
      ? composerDraftRef.current.value
      : emptyComposerDraft();
  }

  function commitComposerDraft(next: ComposerDraftState): void {
    composerDraftRef.current = next;
    setComposerDraftState(next);
    setComposerInputSyncRevision((revision) => revision + 1);
  }

  function clearStaleServerDraft(targetThreadId: string, expectedUpdatedAt: number): Promise<void> {
    markSupersededDraftUpdatedAt(api, threadDraftScopeKey(targetThreadId), expectedUpdatedAt);
    if (
      pendingDraftsRef.current.has(targetThreadId) ||
      (activeThreadSendsRef.current.get(targetThreadId) ?? 0) > 0 ||
      (activeThreadIdRef.current === targetThreadId &&
        composerDraftHasContent(currentComposerDraft(targetThreadId)))
    ) {
      return Promise.resolve();
    }
    const clearKey = `${targetThreadId}:${expectedUpdatedAt}`;
    if (inFlightStaleServerClearsRef.current.has(clearKey)) return Promise.resolve();
    inFlightStaleServerClearsRef.current.add(clearKey);
    return api
      .updateThreadDraft(targetThreadId, emptyComposerDraft(), { expectedUpdatedAt })
      .then((cleared) => {
        if (
          !pendingDraftsRef.current.has(targetThreadId) &&
          (activeThreadIdRef.current !== targetThreadId ||
            !composerDraftHasContent(currentComposerDraft(targetThreadId)))
        ) {
          savedDraftUpdatedAtRef.current.set(targetThreadId, cleared?.updatedAt ?? null);
          savedDraftValueRef.current.set(targetThreadId, cleared ?? null);
          dispatch({ type: "draft", threadId: targetThreadId, draft: cleared });
        }
      })
      .catch(() => undefined)
      .finally(() => {
        inFlightStaleServerClearsRef.current.delete(clearKey);
      });
  }

  function isVoiceDeliveryBlockingDraftSave(targetThreadId: string): boolean {
    return (
      activeVoiceUploadThreadsRef.current.has(targetThreadId) ||
      pendingVoiceRecordingThreadIdsRef.current.has(targetThreadId)
    );
  }

  function persistPendingDraft(targetThreadId: string, keepalive = false): Promise<void> {
    if (
      !pendingDraftsRef.current.has(targetThreadId) ||
      isVoiceDeliveryBlockingDraftSave(targetThreadId)
    ) {
      return draftSaveChainRef.current;
    }
    const request = draftSaveChainRef.current
      .catch(() => undefined)
      .then(async () => {
        const pending = pendingDraftsRef.current.get(targetThreadId);
        if (!pending || isVoiceDeliveryBlockingDraftSave(targetThreadId)) return;
        const sendGenAtStart = draftSendGenerationRef.current.get(targetThreadId) ?? 0;
        const threadScope = threadDraftScopeKey(targetThreadId);
        const payloadKey = draftPayloadKey(pending.value);
        const supersededPayload: { release: (() => void) | null } = { release: null };
        const markInFlightSuperseded = () => {
          if (!supersededPayload.release) {
            supersededPayload.release = trackSupersededDraftPayload(api, threadScope, payloadKey);
          }
        };
        let threadSuperseders = inFlightThreadDraftSupersedersRef.current.get(targetThreadId);
        if (!threadSuperseders) {
          threadSuperseders = new Set();
          inFlightThreadDraftSupersedersRef.current.set(targetThreadId, threadSuperseders);
        }
        threadSuperseders.add(markInFlightSuperseded);
        try {
          await saveLocalDraft(api.settings, targetThreadId, pending.value, pending.localUpdatedAt);
          if (pendingDraftsRef.current.get(targetThreadId)?.revision !== pending.revision) {
            const currentSendGen = draftSendGenerationRef.current.get(targetThreadId) ?? 0;
            if (
              currentSendGen !== sendGenAtStart &&
              !pendingDraftsRef.current.has(targetThreadId)
            ) {
              await deleteLocalDraft(api.settings, targetThreadId).catch(() => undefined);
            }
            return;
          }
          if (isVoiceDeliveryBlockingDraftSave(targetThreadId)) return;
          const saved = await api.updateThreadDraft(targetThreadId, pending.value, { keepalive });
          const currentSendGen = draftSendGenerationRef.current.get(targetThreadId) ?? 0;
          if (currentSendGen !== sendGenAtStart) {
            // A send superseded this in-flight draft save. Never restore sent text into the
            // composer; mark its updatedAt stale and clear it once the send is accepted and no
            // newer local draft exists.
            if (saved && composerDraftHasContent(saved)) {
              markSupersededDraftUpdatedAt(api, threadScope, saved.updatedAt);
              const activeSends = activeThreadSendsRef.current.get(targetThreadId) ?? 0;
              const acceptedGen = lastAcceptedSendGenerationRef.current.get(targetThreadId) ?? 0;
              if (activeSends > 0) {
                const previous = staleServerDraftUpdatedAtRef.current.get(targetThreadId);
                staleServerDraftUpdatedAtRef.current.set(
                  targetThreadId,
                  previous === undefined ? saved.updatedAt : Math.max(previous, saved.updatedAt),
                );
              } else if (acceptedGen >= currentSendGen) {
                await clearStaleServerDraft(targetThreadId, saved.updatedAt);
              }
            }
            return;
          }
          // Always record the server's latest draft updatedAt before checking whether a newer
          // unsent edit superseded pending.revision locally, so a fast Send passes the real
          // server updatedAt to POST /queue.
          savedDraftUpdatedAtRef.current.set(targetThreadId, saved?.updatedAt ?? null);
          savedDraftValueRef.current.set(targetThreadId, saved ?? null);
          if (pendingDraftsRef.current.get(targetThreadId)?.revision !== pending.revision) return;
          pendingDraftsRef.current.delete(targetThreadId);
          await confirmLocalDraft(api.settings, targetThreadId, saved, pending.localUpdatedAt);
          dispatch({ type: "draft", threadId: targetThreadId, draft: saved });
          if (legacyAnnotationThreadsRef.current.delete(targetThreadId)) {
            try {
              savePendingAnnotations(targetThreadId, []);
            } catch {
              // The server copy is authoritative once it has been accepted.
            }
          }
        } catch {
          if (
            pendingDraftsRef.current.has(targetThreadId) &&
            !draftTimerRef.current &&
            !isVoiceDeliveryBlockingDraftSave(targetThreadId)
          ) {
            const timer = window.setTimeout(() => {
              if (draftTimerRef.current?.timer === timer) draftTimerRef.current = null;
              if (!isVoiceDeliveryBlockingDraftSave(targetThreadId)) {
                void persistPendingDraft(targetThreadId);
              }
            }, 5_000);
            draftTimerRef.current = { threadId: targetThreadId, timer };
          }
        } finally {
          threadSuperseders.delete(markInFlightSuperseded);
          if (threadSuperseders.size === 0) {
            inFlightThreadDraftSupersedersRef.current.delete(targetThreadId);
          }
          supersededPayload.release?.();
        }
      });
    draftSaveChainRef.current = request;
    return request;
  }

  function scheduleDraftSave(
    targetThreadId: string,
    value: UpdateThreadDraftRequest,
    immediate: boolean,
  ): void {
    const revision = ++draftRevisionRef.current;
    const localUpdatedAt = Date.now();
    staleServerDraftUpdatedAtRef.current.delete(targetThreadId);
    pendingDraftsRef.current.set(targetThreadId, { revision, value, localUpdatedAt });
    if (draftTimerRef.current) {
      window.clearTimeout(draftTimerRef.current.timer);
      draftTimerRef.current = null;
    }
    if (immediate) {
      void persistPendingDraft(targetThreadId);
      return;
    }
    const timer = window.setTimeout(() => {
      if (draftTimerRef.current?.timer === timer) draftTimerRef.current = null;
      void persistPendingDraft(targetThreadId);
    }, 500);
    draftTimerRef.current = { threadId: targetThreadId, timer };
  }

  function replaceComposerDraft(
    value: UpdateThreadDraftRequest,
    persistence: "debounced" | "immediate" | false,
    updateState = true,
  ): void {
    if (preparationRef.current.active) {
      replacePreparationDraft(value, updateState);
      if (!updateState) schedulePreparationDraftSave();
      return;
    }
    const targetThreadId = activeThreadIdRef.current;
    const next = { threadId: targetThreadId, value };
    if (updateState) commitComposerDraft(next);
    else composerDraftRef.current = next;
    if (!persistence) return;
    draftTouchedThreadsRef.current.add(targetThreadId);
    scheduleDraftSave(targetThreadId, value, persistence === "immediate");
  }

  function setInput(value: string, pastes?: PastedText): void {
    composerEditRevisionRef.current += 1;
    const current = currentComposerDraft();
    const next = pastes ?? rebasePastedText(current.input, value, current);
    replaceComposerDraft(
      { ...current, input: value, inlinePastes: next.inlinePastes, pasteBlocks: next.pasteBlocks },
      "debounced",
      false,
    );
  }

  function setImages(value: ComposerImage[], sourceScope = attachmentScopeRef.current): void {
    if (preparationRef.current.active && earlySubmitRef.current) {
      const submission = earlySubmissionRef.current;
      if (submission && sourceScope === submission.attachmentScope) {
        submission.draft = {
          ...submission.draft,
          images: mergeComposerImages(submission.draft.images, value),
        };
        setPendingOptimisticMessage((message) =>
          message
            ? { ...message, images: submission.draft.images.map((image) => image.url) }
            : message,
        );
        return;
      }
    }
    composerEditRevisionRef.current += 1;
    replaceComposerDraft({ ...currentComposerDraft(), images: value }, "immediate");
  }

  function setFiles(value: ThreadFileAttachment[], sourceScope = attachmentScopeRef.current): void {
    if (preparationRef.current.active && earlySubmitRef.current) {
      const submission = earlySubmissionRef.current;
      if (submission && sourceScope === submission.attachmentScope) {
        submission.draft = {
          ...submission.draft,
          files: mergeComposerFiles(submission.draft.files ?? [], value),
        };
        setPendingOptimisticMessage((message) =>
          message
            ? {
                ...message,
                files: submission.draft.files ?? [],
              }
            : message,
        );
        return;
      }
    }
    composerEditRevisionRef.current += 1;
    replaceComposerDraft({ ...currentComposerDraft(), files: value }, "immediate");
  }

  async function uploadFiles(selected: readonly File[]): Promise<ThreadFileAttachment[]> {
    const targetThreadId = preparationRef.current.threadId || activeThreadIdRef.current;
    if (preparationRef.current.active && !preparationRef.current.threadId) {
      const preparation = preparationRef.current;
      if (initialNewSessionRef.current.workerId) {
        const files = selected.map((file) => ({
          file,
          attachment: {
            id: createClientMessageId(),
            name: file.name,
            path: "",
            size: file.size,
            mediaType: file.type || "application/octet-stream",
          },
        }));
        preparation.attachments = [...(preparation.attachments ?? []), ...files];
        return files.map(({ attachment }) => attachment);
      }
      const uploaded: ThreadFileAttachment[] = [];
      for (const file of selected)
        uploaded.push(await api.uploadProjectAttachment(preparationRef.current.projectId, file));
      return uploaded;
    }
    if (!targetThreadId) throw new Error(t("Не удалось создать сессию"));
    const uploaded: ThreadFileAttachment[] = [];
    try {
      for (const file of selected) uploaded.push(await api.uploadAttachment(targetThreadId, file));
      return uploaded;
    } catch (error) {
      await Promise.all(
        uploaded.map((file) =>
          api.deleteAttachment(targetThreadId, file.id).catch(() => undefined),
        ),
      );
      throw error;
    }
  }

  async function deleteFile(file: ThreadFileAttachment): Promise<void> {
    if (preparationRef.current.attachments?.some(({ attachment }) => attachment.id === file.id)) {
      preparationRef.current.attachments = preparationRef.current.attachments.filter(
        ({ attachment }) => attachment.id !== file.id,
      );
      return;
    }
    if (preparationRef.current.active && !preparationRef.current.threadId) return;
    const targetThreadId = preparationRef.current.threadId || activeThreadIdRef.current;
    if (targetThreadId) await api.deleteAttachment(targetThreadId, file.id);
  }

  async function uploadPreparationFiles(targetThreadId: string, generation: number): Promise<void> {
    for (const pending of [...(preparationRef.current.attachments ?? [])]) {
      const used = [
        ...(preparationRef.current.value.files ?? []),
        ...(earlySubmissionRef.current?.draft.files ?? []),
      ].some((file) => file.id === pending.attachment.id);
      if (!used) continue;
      const uploaded = await api.uploadAttachment(
        targetThreadId,
        new File([pending.file], pending.attachment.name, { type: pending.attachment.mediaType }),
      );
      assertPreparationGeneration(generation);
      const replace = (draft: UpdateThreadDraftRequest): UpdateThreadDraftRequest => ({
        ...draft,
        ...(draft.files
          ? {
              files: draft.files.map((file) =>
                file.id === pending.attachment.id ? uploaded : file,
              ),
            }
          : {}),
      });
      preparationRef.current.value = replace(preparationRef.current.value);
      if (earlySubmissionRef.current) {
        earlySubmissionRef.current.draft = replace(earlySubmissionRef.current.draft);
      }
      if (preparationRef.current.submission) {
        preparationRef.current.submission.draft = replace(preparationRef.current.submission.draft);
      }
      commitComposerDraft({
        ...composerDraftRef.current,
        value: replace(composerDraftRef.current.value),
      });
      preparationRef.current.attachments = preparationRef.current.attachments?.filter(
        ({ attachment }) => attachment.id !== pending.attachment.id,
      );
      if (!(await enqueuePreparationSave(snapshotPreparation()))) {
        throw new Error(t("Не удалось сохранить черновик на устройстве"));
      }
      assertPreparationGeneration(generation);
    }
  }

  function setGoalMode(value: boolean): void {
    const current = currentComposerDraft();
    if (current.goalMode === value) return;
    composerEditRevisionRef.current += 1;
    replaceComposerDraft({ ...current, goalMode: value }, "immediate");
  }

  function flushDraft(targetThreadId = threadId, keepalive = false): Promise<void> {
    if (draftTimerRef.current?.threadId === targetThreadId) {
      window.clearTimeout(draftTimerRef.current.timer);
      draftTimerRef.current = null;
    }
    return persistPendingDraft(targetThreadId, keepalive);
  }

  function flushComposerDraft(
    targetThreadId = activeThreadIdRef.current,
    keepalive = false,
  ): Promise<void> {
    const current = preparationRef.current;
    if (!current.active) return flushDraft(targetThreadId, keepalive);
    const { workerDraftUpdatedAt } = current;
    const draftWorkerId = initialNewSessionRef.current.workerId;
    // Reload can terminate the document before the queued IndexedDB write completes.
    if (
      keepalive &&
      draftWorkerId &&
      !current.threadId &&
      !current.submission &&
      !current.voiceSubmission &&
      !preparationDiscardRef.current &&
      workerDraftUpdatedAt !== undefined &&
      workerDraftUpdatedAt > savedWorkerDraftUpdatedAtRef.current
    ) {
      checkpointWorkerDraftText(api.settings, current.projectId, draftWorkerId, {
        clientCreationId: current.clientCreationId,
        updatedAt: workerDraftUpdatedAt,
        input: current.value.input,
        ...pastedText(current.value),
      });
    }
    return flushPreparation(keepalive);
  }
  flushComposerDraftRef.current = flushComposerDraft;

  function beginPreparingVoice(recording: ComposerRecording): Promise<void> {
    if (preparationVoiceOperationRef.current) return preparationVoiceOperationRef.current;
    const activeProject = newSessionProject;
    if (!activeProject || !preparationRef.current.active) return Promise.resolve();
    const generation = preparationGenerationRef.current;
    const current = preparationRef.current;
    const submission = (current.voiceSubmission ??= {
      recording,
      draft: structuredClone(currentComposerDraft()),
    });
    delete submission.deliveryError;
    setError(null);
    setVoiceUploads((uploads) => ({ ...uploads, "": { mode: "send", startedAt: Date.now() } }));
    const operation = (async () => {
      try {
        // Own the audio on disk before creating a session or making an upload request.
        if (!(await enqueuePreparationSave(snapshotPreparation()))) {
          throw new Error(t("Не удалось надежно сохранить запись на устройстве"));
        }
        assertPreparationGeneration(generation);
        await waitForPendingAttachments();
        assertPreparationGeneration(generation);
        submission.draft = structuredClone(preparationRef.current.value);
        let thread = await ensureCreatedThread(activeProject, generation);
        joinBoard(activeProject.id, thread, "");
        thread = await applyPendingSettings(thread, generation);
        await uploadPreparationFiles(thread.id, generation);
        assertPreparationGeneration(generation);
        submission.draft = structuredClone(preparationRef.current.value);
        if (!(await enqueuePreparationSave(snapshotPreparation()))) {
          throw new Error(t("Не удалось надежно сохранить запись на устройстве"));
        }
        assertPreparationGeneration(generation);
        localVoiceJobIdsRef.current.add(submission.recording.id);
        await queueVoiceRecording({
          id: submission.recording.id,
          threadId: thread.id,
          newSessionProjectId: activeProject.id,
          audio: submission.recording.audio,
          durationMs: submission.recording.durationMs,
          mode: "send",
          selectionStart: submission.recording.selection.start,
          selectionEnd: submission.recording.selection.end,
          draftUpdatedAt: submission.draftUpdatedAt ?? null,
          draft: submission.draft,
        });
        // The server owns the recording now; cleanup must never retry an accepted upload.
        const projectDraftBase = preparationRef.current.sharedBase;
        if (preparationGenerationActive(generation)) {
          activateCreatedThread(
            thread,
            { ...submission.draft, updatedAt: submission.draftUpdatedAt ?? Date.now() },
            generation,
          );
        }
        delete current.voiceSubmission;
        delete preparationRef.current.voiceSubmission;
        await deletePreparationPersistence(activeProject.id);
        if (projectDraftBase) {
          const voiceWorkerId = initialNewSessionRef.current.workerId;
          void enqueueClearStaleProjectDraft(
            activeProject.id,
            projectDraftBase,
            newSessionDraftSaveKey(api.settings, activeProject.id, voiceWorkerId),
            newSessionScopeKey(activeProject.id, voiceWorkerId),
          );
        }
      } catch (caught) {
        if (caught === PREPARATION_SUPERSEDED) return;
        submission.deliveryError = {
          message:
            caught instanceof Error ? caught.message : t("Не удалось отправить запись на сервер"),
          retryable: isRetryableApiError(caught),
        };
        await enqueuePreparationSave(snapshotPreparation()).catch(() => undefined);
        if (preparationGenerationActive(generation)) setError(submission.deliveryError.message);
        throw caught;
      } finally {
        if (preparationAliveRef.current) {
          setVoiceUploads((uploads) => {
            const next = { ...uploads };
            delete next[""];
            return next;
          });
        }
      }
    })();
    preparationVoiceOperationRef.current = operation;
    trackPreparationOperation(operation);
    void operation
      .finally(() => {
        if (preparationVoiceOperationRef.current === operation)
          preparationVoiceOperationRef.current = null;
      })
      .catch(() => undefined);
    return operation;
  }

  async function beginTranscription(
    targetThreadId: string,
    recording: ComposerRecording,
    context?: VoiceRecordingContext,
  ): Promise<void> {
    if (
      !transcriptionProvider ||
      activeVoiceJob ||
      voiceUploads[targetThreadId] ||
      activeVoiceUploadThreadsRef.current.has(targetThreadId)
    ) {
      return;
    }
    const uploadMode =
      context?.mode ??
      resolveVoiceTranscriptionMode(currentTurnIdRef.current, summary?.state === "running");
    if (
      uploadMode !== "draft" &&
      (
        state.snapshot?.threads.find((thread) => thread.id === targetThreadId) ??
        state.details[targetThreadId]?.summary
      )?.canAcceptDirectInput === false
    ) {
      throw new Error(t("Codex временно не принимает сообщения"));
    }
    const dismissUserInput =
      uploadMode !== "draft" ? userInputToDismiss(targetThreadId) : undefined;
    const voiceDismissedAttentionIds =
      application.supportsSteering &&
      uploadMode !== "draft" &&
      !hasBlockingApprovalAttention(state.snapshot?.attention, targetThreadId)
        ? blockingUserInputAttentionIds(state.snapshot?.attention, targetThreadId)
        : [];
    const uploadId = recording.id;
    if (draftTimerRef.current?.threadId === targetThreadId) {
      window.clearTimeout(draftTimerRef.current.timer);
      draftTimerRef.current = null;
    }
    activeVoiceUploadThreadsRef.current.add(targetThreadId);
    if (voiceDismissedAttentionIds.length > 0) {
      updateVoiceAttentionDismissals((current) => ({
        ...current,
        [targetThreadId]: {
          uploadId,
          jobId: null,
          previousVoiceRemovalJobId:
            latestStateRef.current.voiceRemovals?.[targetThreadId]?.jobId ?? null,
          attentionIds: voiceDismissedAttentionIds,
          uploading: true,
          awaitingJob: false,
        },
      }));
    }
    setVoiceUploads((current) => ({
      ...current,
      [targetThreadId]: { mode: uploadMode, startedAt: Date.now(), dismissUserInput },
    }));
    localVoiceJobIdsRef.current.add(uploadId);
    let pendingRevisionAtStart: number | undefined;
    try {
      await draftSaveChainRef.current.catch(() => undefined);
      const rawDraft =
        composerDraftRef.current.threadId === targetThreadId
          ? composerDraftRef.current.value
          : (context?.draft ?? emptyComposerDraft());
      const draft = structuredClone(rawDraft);
      pendingRevisionAtStart = pendingDraftsRef.current.get(targetThreadId)?.revision;
      const hasKnownServerDraft = savedDraftUpdatedAtRef.current.has(targetThreadId);
      const expectedDraftUpdatedAt = hasKnownServerDraft
        ? savedDraftUpdatedAtRef.current.get(targetThreadId)!
        : (latestStateRef.current.details[targetThreadId]?.draft?.updatedAt ??
          context?.draftUpdatedAt ??
          null);
      const confirmedServerDraft = savedDraftValueRef.current.has(targetThreadId)
        ? savedDraftValueRef.current.get(targetThreadId)
        : latestStateRef.current.details[targetThreadId]?.draft;
      const draftAlreadySavedOnServer =
        !pendingDraftsRef.current.has(targetThreadId) &&
        hasKnownServerDraft &&
        confirmedServerDraft !== undefined &&
        sameDraftContent(draft, confirmedServerDraft);
      await queueVoiceRecording({
        id: uploadId,
        threadId: targetThreadId,
        audio: recording.audio,
        durationMs: recording.durationMs,
        mode: uploadMode,
        ...(dismissUserInput ? { dismissUserInput } : {}),
        selectionStart: recording.selection.start,
        selectionEnd: recording.selection.end,
        draftUpdatedAt: expectedDraftUpdatedAt,
        ...(draftAlreadySavedOnServer ? { serverDraftUpdatedAt: expectedDraftUpdatedAt } : {}),
        draft,
      });
      if (
        pendingRevisionAtStart !== undefined &&
        pendingDraftsRef.current.get(targetThreadId)?.revision === pendingRevisionAtStart
      ) {
        pendingDraftsRef.current.delete(targetThreadId);
      }
      if (voiceDismissedAttentionIds.length > 0) {
        updateVoiceAttentionDismissals((current) => {
          const existing = current[targetThreadId];
          if (!existing || existing.uploadId !== uploadId) return current;
          return {
            ...current,
            [targetThreadId]: { ...existing, uploading: false, awaitingJob: true },
          };
        });
      }
    } catch (error) {
      if (
        pendingRevisionAtStart !== undefined &&
        pendingDraftsRef.current.get(targetThreadId)?.revision === pendingRevisionAtStart &&
        isVoiceRecordingPersisted?.(uploadId)
      ) {
        pendingDraftsRef.current.delete(targetThreadId);
      }
      localVoiceJobIdsRef.current.delete(uploadId);
      if (voiceDismissedAttentionIds.length > 0) {
        updateVoiceAttentionDismissals((current) => {
          if (current[targetThreadId]?.uploadId !== uploadId) return current;
          const next = { ...current };
          delete next[targetThreadId];
          return next;
        });
      }
      throw error;
    } finally {
      activeVoiceUploadThreadsRef.current.delete(targetThreadId);
      setVoiceUploads((current) => {
        const next = { ...current };
        delete next[targetThreadId];
        return next;
      });
    }
  }

  async function cancelVoiceTranscription(): Promise<void> {
    const targetThreadId = threadId;
    const targetJob = voiceJob;
    if (
      !targetThreadId ||
      !targetJob ||
      voiceCancellationPendingThreads[targetThreadId] ||
      voiceRetryPendingThreads[targetThreadId]
    ) {
      return;
    }
    setVoiceCancellationPendingThreads((current) => ({ ...current, [targetThreadId]: true }));
    if (targetJob.status === "failed") {
      setVoiceTranscriptionActionErrors((current) => {
        if (!(targetThreadId in current)) return current;
        const next = { ...current };
        delete next[targetThreadId];
        return next;
      });
    } else if (activeThreadIdRef.current === targetThreadId) {
      setError(null);
    }
    try {
      await api.cancelVoiceTranscription(targetThreadId);
      updateVoiceAttentionDismissals((current) => {
        if (!current[targetThreadId]) return current;
        const next = { ...current };
        delete next[targetThreadId];
        return next;
      });
    } catch (caught) {
      const rawMessage =
        caught instanceof Error && caught.message.trim()
          ? caught.message.trim()
          : "Не удалось отменить обработку записи";
      if (targetJob.status === "failed") {
        setVoiceTranscriptionActionErrors((current) => ({
          ...current,
          [targetThreadId]: { jobId: targetJob.id, message: rawMessage },
        }));
      } else if (activeThreadIdRef.current === targetThreadId) {
        setError(localizeKnownServerText(language, rawMessage) ?? rawMessage);
      }
    } finally {
      setVoiceCancellationPendingThreads((current) => {
        if (!(targetThreadId in current)) return current;
        const next = { ...current };
        delete next[targetThreadId];
        return next;
      });
    }
  }

  async function retryVoiceTranscription(): Promise<void> {
    const targetThreadId = threadId;
    const targetJob = voiceJob;
    if (
      !targetThreadId ||
      !targetJob ||
      targetJob.status !== "failed" ||
      voiceRetryPendingThreads[targetThreadId] ||
      voiceCancellationPendingThreads[targetThreadId]
    ) {
      return;
    }
    setVoiceRetryPendingThreads((current) => ({ ...current, [targetThreadId]: true }));
    setVoiceTranscriptionActionErrors((current) => {
      if (!(targetThreadId in current)) return current;
      const next = { ...current };
      delete next[targetThreadId];
      return next;
    });
    try {
      await api.retryVoiceTranscription(targetThreadId, targetJob.id);
    } catch (caught) {
      const rawMessage =
        caught instanceof Error && caught.message.trim()
          ? caught.message.trim()
          : "Не удалось повторить обработку записи";
      setVoiceTranscriptionActionErrors((current) => ({
        ...current,
        [targetThreadId]: { jobId: targetJob.id, message: rawMessage },
      }));
    } finally {
      setVoiceRetryPendingThreads((current) => {
        if (!(targetThreadId in current)) return current;
        const next = { ...current };
        delete next[targetThreadId];
        return next;
      });
    }
  }

  useLayoutEffect(() => {
    if (!preparationRef.current.active) return;
    const workspaceId =
      typeof (location.state as { newSessionWorkspaceId?: unknown } | null)
        ?.newSessionWorkspaceId === "string"
        ? (
            location.state as {
              newSessionWorkspaceId: string;
            }
          ).newSessionWorkspaceId
        : `direct:${location.search}`;
    if (location.pathname !== "/new" || workspaceId !== initialNewSessionRef.current.workspaceId) {
      invalidatePreparation();
    }
  }, [location.pathname, location.search, location.state]);

  useEffect(() => {
    if (!preparationRef.current.active) return;
    if (!newSessionProject) {
      setNewSessionHydrated(true);
      return;
    }
    const workerId = initialNewSessionRef.current.workerId;
    if (workerId && newSessionHydrated) return;
    let active = true;
    const generation = preparationGenerationRef.current;
    const projectId = newSessionProject.id;
    const scope = newSessionScopeKey(projectId, workerId);
    const saveKey = newSessionDraftSaveKey(api.settings, projectId, workerId);
    const admitted = initialNewSessionRef.current.admitted;

    const filterStaleRemoteDraft = (fetched: ThreadDraft | null): ThreadDraft | null => {
      if (fetched && isStaleDraft(api, scope, fetched)) {
        void enqueueClearStaleProjectDraft(projectId, fetched, saveKey, scope);
        return null;
      }
      return fetched;
    };

    const readRemoteProjectDraft = async (): Promise<ThreadDraft | null> => {
      while (true) {
        const previousRemoteSave = pendingNewSessionDraftSaves.get(saveKey);
        if (!previousRemoteSave) break;
        await previousRemoteSave.catch(() => undefined);
      }
      return filterStaleRemoteDraft((await api.readProjectDraft(projectId)) ?? null);
    };

    const hydration = (async () => {
      const submission = pendingNewSessionSubmissions.get(api)?.get(scope);
      if (
        submission !== preparationOperationRef.current &&
        submission !== preparationVoiceOperationRef.current
      ) {
        await submission?.catch(() => undefined);
      }
      if (!active || !preparationGenerationActive(generation)) return;

      if (preparationRef.current.sharedBase !== undefined) {
        if (!workerId) {
          void readRemoteProjectDraft()
            .then((remote) => {
              if (!active || !preparationGenerationActive(generation)) return;
              acceptProjectDraft(remote);
            })
            .catch(() => undefined);
        }
        return;
      }

      const previousLocalSave = pendingNewSessionLocalSaves.get(saveKey);
      if (previousLocalSave) await previousLocalSave.catch(() => undefined);
      if (!active || !preparationGenerationActive(generation)) return;

      let remote: ThreadDraft | null | undefined;
      let backgroundRemotePromise: Promise<ThreadDraft | null> | null = null;
      const remoteState: { settled: boolean; value: ThreadDraft | null } = {
        settled: false,
        value: null,
      };

      if (!workerId) {
        if (admitted) {
          const previousRemoteSave = pendingNewSessionDraftSaves.get(saveKey);
          const rawRemote = previousRemoteSave
            ? readRemoteProjectDraft()
            : Promise.resolve(api.readProjectDraft(projectId));
          backgroundRemotePromise = rawRemote.then((value) => {
            const normalized = filterStaleRemoteDraft(value ?? null);
            remoteState.settled = true;
            remoteState.value = normalized;
            return normalized;
          });
          void backgroundRemotePromise.catch(() => undefined);
        } else {
          remote = await readRemoteProjectDraft();
          if (!active || !preparationGenerationActive(generation)) return;
        }
      }

      const local = await loadNewSessionDraft(api.settings, projectId, workerId);
      const stored =
        local && (local.submission || local.voiceSubmission || (workerId && !local.threadId))
          ? local
          : null;
      if (!active || !preparationGenerationActive(generation)) return;
      if (!workerId && !stored && !remote && !admitted) {
        setNewSessionRejected(true);
        setNewSessionHydrated(true);
        return;
      }

      if (admitted && !workerId) {
        remote = remoteState.settled ? remoteState.value : null;
      }

      const current = preparationRef.current;
      const value =
        stored && !preparationDraftTouchedRef.current
          ? normalizeNewSessionDraft(stored.value)
          : normalizeNewSessionDraft(remote ?? emptyComposerDraft());
      const settings =
        stored?.settings && pendingSettingsTouchedRef.current.size === 0
          ? clientSessionSettings(stored.settings)
          : current.settings;
      if (stored?.settings && pendingSettingsTouchedRef.current.size === 0) {
        for (const key of [
          "collaborationMode",
          "model",
          "openRouterEndpoint",
          "reasoningEffort",
          "serviceTier",
          "personality",
        ] as const) {
          if (pendingSettingsRef.current[key] !== settings[key]) {
            pendingSettingsTouchedRef.current.add(key);
          }
        }
        // A recovered preparation keeps Fast off even if the global default changed.
        if (!application.supportsSteering) pendingSettingsTouchedRef.current.add("serviceTier");
        pendingSettingsRef.current = settings;
        pendingSettingsRevisionRef.current += 1;
        setPendingSettings(settings);
      }
      const storedThreadId =
        stored?.submission || stored?.voiceSubmission ? (stored.threadId ?? null) : null;
      if (storedThreadId && stored?.threadDraftUpdatedAt !== undefined) {
        savedDraftUpdatedAtRef.current.set(storedThreadId, stored.threadDraftUpdatedAt);
        savedDraftValueRef.current.delete(storedThreadId);
      }
      const hasPendingSubmission = Boolean(stored?.submission || stored?.voiceSubmission);
      const recoveredWorkerId =
        workerId ??
        (hasPendingSubmission
          ? (stored?.selectedWorkerId ?? stored?.thread?.workerSession?.workerId)
          : undefined);
      const recoveredSession =
        !workerId && hasPendingSubmission
          ? (stored?.selectedWorkerSession ??
            stored?.thread?.workerSession ??
            (recoveredWorkerId
              ? { workerId: recoveredWorkerId, name: recoveredWorkerId }
              : undefined))
          : undefined;
      if (recoveredSession) setRecoveredWorkerSession(recoveredSession);
      preparationRef.current = {
        ...current,
        projectId,
        workerId: current.workerId ?? recoveredWorkerId,
        workerSession: current.workerSession ?? recoveredSession,
        workerDraftUpdatedAt: workerId
          ? (stored?.updatedAt ?? performance.timeOrigin + performance.now())
          : undefined,
        clientCreationId:
          stored?.threadId && !stored.submission && !stored.voiceSubmission
            ? current.clientCreationId
            : (stored?.clientCreationId ?? current.clientCreationId),
        value,
        settings,
        sharedBase: workerId ? undefined : (remote ?? null),
        sharedDraftUpdatedAt: stored?.sharedDraftUpdatedAt ?? remote?.updatedAt,
        phase: storedThreadId ? "transferring" : "creating",
        threadId: storedThreadId,
        thread: stored?.thread?.id === storedThreadId ? stored.thread : null,
        threadDraftUpdatedAt: stored?.threadDraftUpdatedAt,
        revision: Math.max(current.revision, stored?.revision ?? 0),
        submission: current.submission ?? stored?.submission,
        voiceSubmission: current.voiceSubmission ?? stored?.voiceSubmission,
        attachments: [...(stored?.attachments ?? []), ...(current.attachments ?? [])],
      };
      if (!preparationDraftTouchedRef.current) {
        const next = { threadId, value };
        commitComposerDraft(next);
        preparationDraftTouchedRef.current =
          (stored?.revision ?? 0) > 0 || composerDraftHasContent(value);
      }
      if (stored?.submission?.staged) {
        setPendingOptimisticMessage({
          id: stored.submission.id,
          threadId: storedThreadId ?? "",
          text: stored.submission.input,
          ...pastedText(trimPastedMessage(stored.submission.draft.input, stored.submission.draft)),
          images: stored.submission.draft.images.map((image) => image.url),
          files: stored.submission.draft.files ?? [],
          createdAt: stored.updatedAt,
          destination: "queue",
          turnId: null,
          deliveryError: stored.submission.deliveryError,
        });
      }
      setNewSessionAdmitted(true);
      await enqueuePreparationLocalSave(snapshotPreparation());
      if (active && preparationGenerationActive(generation)) setNewSessionHydrated(true);

      if (backgroundRemotePromise && !remoteState.settled) {
        void backgroundRemotePromise
          .then((lateRemote) => {
            if (!active || !preparationGenerationActive(generation)) return;
            const latest = preparationRef.current;
            if (!latest.active || latest.submission || latest.voiceSubmission) return;
            if (isStaleDraft(api, scope, lateRemote)) return;
            if (lateRemote && (latest.sharedBase?.updatedAt ?? -1) >= lateRemote.updatedAt) return;
            if (!preparationDraftTouchedRef.current) {
              acceptProjectDraft(lateRemote);
            } else if (lateRemote) {
              latest.sharedBase = lateRemote;
              latest.sharedDraftUpdatedAt = lateRemote.updatedAt;
            }
          })
          .catch(() => undefined);
      }
    })();
    preparationHydrationRef.current = hydration;
    void hydration.catch((caught: unknown) => {
      if (active && preparationGenerationActive(generation))
        setError(caught instanceof Error ? caught.message : t("Не удалось загрузить черновик"));
    });
    return () => {
      active = false;
    };
  }, [api.settings, newSessionProject?.id, foregroundEpoch, streamRecoveryEpoch, preparationRetry]);

  useEffect(() => {
    if (
      !preparationRef.current.active ||
      initialNewSessionRef.current.workerId ||
      !newSessionProject?.id ||
      typeof api.workerCatalogue !== "function"
    ) {
      setProjectWorkers([]);
      return;
    }
    const projectId = newSessionProject.id;
    let active = true;
    void api.workerCatalogue([projectId]).then(
      (catalogue) => {
        if (!active) return;
        const group = catalogue.projects.find((entry) => entry.projectId === projectId);
        const workers = (group?.workers ?? []).filter(
          (worker) => worker.id !== WORKER_ARCHITECT_ID,
        );
        setProjectWorkers(workers);
      },
      () => {
        if (active) setProjectWorkers([]);
      },
    );
    return () => {
      active = false;
    };
  }, [api, newSessionProject?.id]);

  const showNewSessionWorkerPicker =
    preparationRef.current.active &&
    !initialNewSessionRef.current.workerId &&
    projectWorkers.length > 0 &&
    pendingOptimisticMessage === null &&
    !autoVoiceProgress &&
    !preparingVoiceSubmission &&
    !preparationRef.current.submission &&
    !preparationRef.current.threadId &&
    !createdThreadId &&
    !busy;

  const isCompactWorkerPickerViewport = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 820px)").matches;

  const syncWorkerPickerFades = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const maxScroll = Math.max(0, node.scrollWidth - node.clientWidth);
    const overflowing = maxScroll > 1;
    node.dataset.overflow = overflowing ? "true" : "false";
    if (!overflowing) {
      node.style.setProperty("--worker-picker-fade-left", "0px");
      node.style.setProperty("--worker-picker-fade-right", "0px");
      return;
    }
    const scrollLeft = Math.max(0, Math.min(maxScroll, node.scrollLeft));
    const compact = isCompactWorkerPickerViewport();
    const overflowFade = Math.min(compact ? 24 : 32, node.clientWidth / 2);
    // Dissolve only the outer shadow tail inside padding-inline so first/last chips stay 100% opaque
    // without a hard vertical shadow clip at the container edge.
    const shadowTailFade = compact ? 12 : 16;
    node.style.setProperty(
      "--worker-picker-fade-left",
      `${Math.max(shadowTailFade, Math.min(overflowFade, scrollLeft))}px`,
    );
    node.style.setProperty(
      "--worker-picker-fade-right",
      `${Math.max(shadowTailFade, Math.min(overflowFade, maxScroll - scrollLeft))}px`,
    );
  }, []);

  useLayoutEffect(() => {
    if (!workerPickerEl) return;
    const updateFades = () => syncWorkerPickerFades(workerPickerEl);
    updateFades();
    const handleWheel = (event: WheelEvent) => {
      const maxScroll = Math.max(0, workerPickerEl.scrollWidth - workerPickerEl.clientWidth);
      if (maxScroll <= 1) return;
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const delta =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? event.deltaY * 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? event.deltaY * workerPickerEl.clientWidth
            : event.deltaY;
      if (delta === 0) return;
      event.preventDefault();
      workerPickerEl.scrollLeft = Math.max(
        0,
        Math.min(maxScroll, workerPickerEl.scrollLeft + delta),
      );
      updateFades();
    };
    workerPickerEl.addEventListener("wheel", handleWheel, { passive: false });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateFades);
    observer?.observe(workerPickerEl);
    for (const child of workerPickerEl.children) observer?.observe(child);
    return () => {
      workerPickerEl.removeEventListener("wheel", handleWheel);
      observer?.disconnect();
      if (workerPickerRevealFrameRef.current !== null) {
        window.cancelAnimationFrame(workerPickerRevealFrameRef.current);
        workerPickerRevealFrameRef.current = null;
      }
    };
  }, [workerPickerEl, projectWorkers, syncWorkerPickerFades]);

  useEffect(() => {
    const voice = preparationRef.current.voiceSubmission;
    if (
      preparationRef.current.active &&
      newSessionHydrated &&
      newSessionAdmitted &&
      transcriptionProvider &&
      state.network === "connected" &&
      voice &&
      voice.deliveryError?.retryable !== false &&
      !preparationVoiceOperationRef.current
    ) {
      void beginPreparingVoice(voice.recording).catch(() => undefined);
    }
    // Resume a persisted upload on open/reconnect, or after an explicit retry.
  }, [
    newSessionHydrated,
    newSessionAdmitted,
    transcriptionProvider,
    state.network,
    foregroundEpoch,
    streamRecoveryEpoch,
    preparationRetry,
  ]);

  function acceptProjectDraft(remote: ThreadDraft | null): void {
    const current = preparationRef.current;
    if (
      !current.active ||
      current.submission ||
      current.voiceSubmission ||
      current.sharedBase === undefined
    )
      return;
    const scope = newSessionScopeKey(current.projectId, initialNewSessionRef.current.workerId);
    if (isStaleDraft(api, scope, remote)) return;
    if (remote && (current.sharedBase?.updatedAt ?? -1) >= remote.updatedAt) return;
    const value = mergeProjectDraft(
      remote ?? emptyComposerDraft(),
      current.sharedBase ?? emptyComposerDraft(),
      current.value,
    );
    const changed =
      JSON.stringify(normalizeNewSessionDraft(value)) !==
      JSON.stringify(normalizeNewSessionDraft(current.value));
    current.sharedBase = remote;
    current.sharedDraftUpdatedAt = remote?.updatedAt;
    current.value = value;
    if (changed) commitComposerDraft({ threadId, value });
  }

  useEffect(() => {
    const remote = state.projectDrafts?.[newSessionProject?.id ?? ""];
    if (newSessionHydrated && remote) acceptProjectDraft(remote);
  }, [state.projectDrafts, newSessionProject?.id, newSessionHydrated]);

  useEffect(() => {
    schedulePreparationDraftSave();
  }, [composerDraftState, newSessionAdmitted, newSessionHydrated]);

  useEffect(() => {
    if (
      !preparationRef.current.active ||
      !newSessionHydrated ||
      !newSessionAdmitted ||
      !newSessionProject ||
      preparationClaimedForSubmitRef.current ||
      preparationSendRetryRef.current !== null ||
      preparationOperationRef.current ||
      !preparationRef.current.submission
    ) {
      return;
    }
    if (preparationRef.current.submission?.deliveryError?.retryable === false) return;
    setError(null);
    const generation = preparationGenerationRef.current;
    void submitPreparingSession(newSessionProject, preparationRef.current.submission.intent)
      .catch(async (caught: unknown) => {
        if (caught === PREPARATION_SUPERSEDED) return;
        if (
          caught instanceof ApiClientError &&
          caught.status === 404 &&
          preparationRef.current.threadId &&
          preparationGenerationActive(generation)
        ) {
          preparationRef.current = {
            ...preparationRef.current,
            phase: "creating",
            threadId: null,
            thread: null,
          };
          creationPromiseRef.current = null;
        }
        await flushPreparation();
        if (preparationAliveRef.current && preparationGenerationRef.current === generation) {
          setError(
            caught instanceof Error
              ? (localizeKnownServerText(language, caught.message) ?? caught.message)
              : t("Не удалось создать сессию"),
          );
        }
        throw caught;
      })
      .catch(() => undefined);
  }, [newSessionAdmitted, newSessionHydrated, newSessionProject, preparationRetry]);

  useEffect(() => {
    preparationAliveRef.current = true;
    return () => {
      if (!preparationDiscardRef.current && preparationRef.current.active) {
        void flushComposerDraftEvent().catch(() => undefined);
      }
      invalidatePreparation();
      if (!preparationOperationRef.current && preparationSendRetryRef.current !== null)
        window.clearTimeout(preparationSendRetryRef.current);
      if (preparationDiscardRef.current && preparationDraftTimerRef.current !== null) {
        window.clearTimeout(preparationDraftTimerRef.current);
      }
    };
  }, [flushComposerDraftEvent]);

  useEffect(() => {
    const startedAt = activeVoiceJob
      ? activeVoiceJob.status === "queued"
        ? activeVoiceJob.createdAt
        : (activeVoiceJob.startedAt ?? activeVoiceJob.createdAt)
      : voiceUpload?.startedAt;
    if (startedAt === undefined) {
      setTranscriptionElapsedSeconds(0);
      return;
    }
    const updateElapsed = () =>
      setTranscriptionElapsedSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1_000)));
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 250);
    return () => window.clearInterval(timer);
  }, [activeVoiceJob, voiceUpload]);

  useEffect(() => {
    if (!voiceRemoval || handledVoiceRemovalsRef.current.has(voiceRemoval.jobId)) {
      return;
    }
    handledVoiceRemovalsRef.current.add(voiceRemoval.jobId);
    localVoiceJobIdsRef.current.delete(voiceRemoval.jobId);
    if (voiceRemoval.outcome === "cancelled") return;
    if (voiceRemoval.outcome === "send") {
      pendingDraftsRef.current.delete(threadId);
      savedDraftUpdatedAtRef.current.set(threadId, null);
      savedDraftValueRef.current.set(threadId, null);
      draftTouchedThreadsRef.current.delete(threadId);
      hydratedDraftSourcesRef.current.delete(threadId);
      replaceComposerDraft(emptyComposerDraft(), false);
      dispatch({ type: "draft", threadId, draft: null });
      clearLegacyAnnotations();
      void deleteLocalDraft(api.settings, threadId)
        .catch(() => undefined)
        .then(() => refreshDetail(threadId, { force: true }))
        .catch(() => undefined);
      return;
    }
    draftTouchedThreadsRef.current.delete(threadId);
    hydratedDraftSourcesRef.current.delete(threadId);
    void refreshDetail(threadId, { force: true }).catch(() => undefined);
  }, [api.settings, refreshDetail, threadId, voiceRemoval]);

  useEffect(() => {
    if (managesAttentionDismissals) return;
    if (steeringAttentionDismissals.length) {
      const next = reconcileSteeringAttentionDismissals(steeringAttentionDismissals, state);
      if (next !== steeringAttentionDismissals) {
        updateSteeringAttentionDismissals(() => next);
      }
    }
    if (Object.keys(voiceAttentionDismissals).length) {
      const next = reconcileVoiceAttentionDismissals(
        voiceAttentionDismissals,
        state,
        pendingVoiceRecordingErrors,
      );
      if (next !== voiceAttentionDismissals) {
        updateVoiceAttentionDismissals(() => next);
      }
    }
  }, [
    detail?.queuedMessages,
    detail?.turns,
    detail?.version?.sequence,
    managesAttentionDismissals,
    optimisticTurnMessages,
    pendingVoiceRecordingErrors,
    state,
    state.details,
    state.optimisticMessages,
    state.snapshot?.attention,
    state.snapshot?.voiceTranscriptions,
    state.snapshotEpoch,
    state.voiceRemovals,
    steeringAttentionDismissals,
    updateSteeringAttentionDismissals,
    updateVoiceAttentionDismissals,
    voiceAttentionDismissals,
  ]);

  useEffect(() => {
    if (!threadId || navigationOpen) return;
    void acknowledgePendingThread(threadId);
    return () => {
      void releaseActiveThread(threadId);
    };
  }, [navigationOpen, threadId]);

  useEffect(() => {
    if (goal) setGoalMode(false);
  }, [goal]);

  useEffect(() => {
    if (createdInWorkspaceRef.current !== threadId) {
      draftTouchedThreadsRef.current.delete(threadId);
      hydratedDraftSourcesRef.current.delete(threadId);
      savedDraftUpdatedAtRef.current.delete(threadId);
      savedDraftValueRef.current.delete(threadId);
      observedDetailDraftRef.current.delete(threadId);
    }
    return () => {
      if (threadId) void flushComposerDraftEvent(threadId);
    };
  }, [flushComposerDraftEvent, threadId]);

  useEffect(() => {
    if (isSubagent || !threadId || preparationRef.current.active) return;
    const rawDetailDraft = detail?.draft ?? null;
    const threadScope = threadDraftScopeKey(threadId);
    const detailDraftIsStale = isStaleDraft(api, threadScope, rawDetailDraft);
    if (detailDraftIsStale && rawDetailDraft) {
      void clearStaleServerDraft(threadId, rawDetailDraft.updatedAt);
    }
    const detailDraft = detailDraftIsStale ? null : rawDetailDraft;
    if (draftTouchedThreadsRef.current.has(threadId)) {
      if (detail && !detailDraftIsStale) {
        const previousObserved = observedDetailDraftRef.current.get(threadId);
        if (previousObserved !== detailDraft) {
          observedDetailDraftRef.current.set(threadId, detailDraft);
          const currentSavedUpdatedAt = savedDraftUpdatedAtRef.current.get(threadId);
          const nextUpdatedAt = detailDraft?.updatedAt ?? null;
          if (
            !savedDraftUpdatedAtRef.current.has(threadId) ||
            (nextUpdatedAt !== null &&
              (currentSavedUpdatedAt === null ||
                currentSavedUpdatedAt === undefined ||
                nextUpdatedAt >= currentSavedUpdatedAt)) ||
            (nextUpdatedAt === null && !pendingDraftsRef.current.has(threadId))
          ) {
            savedDraftUpdatedAtRef.current.set(threadId, nextUpdatedAt);
            savedDraftValueRef.current.set(threadId, detailDraft);
          }
        }
      }
      return;
    }
    const localAnnotations = loadPendingAnnotations(threadId);
    const serverSource = detailDraft
      ? {
          input: detailDraft.input,
          ...pastedText(detailDraft),
          images: detailDraft.images,
          files: detailDraft.files ?? [],
          goalMode: detailDraft.goalMode,
          annotations: detailDraft.annotations,
        }
      : emptyComposerDraft();
    const mergeLegacyAnnotations = (source: UpdateThreadDraftRequest) => {
      const knownIds = new Set(source.annotations.map((annotation) => annotation.id));
      return {
        ...source,
        annotations: [
          ...source.annotations,
          ...localAnnotations.filter((annotation) => !knownIds.has(annotation.id)),
        ].sort((a, b) => a.createdAt - b.createdAt),
      };
    };
    if (detail) {
      observedDetailDraftRef.current.set(threadId, detailDraft);
      savedDraftUpdatedAtRef.current.set(threadId, detailDraft?.updatedAt ?? null);
      savedDraftValueRef.current.set(threadId, detailDraft);
    }
    if (detail && hydratedDraftSourcesRef.current.get(threadId) !== detailDraft) {
      hydratedDraftSourcesRef.current.set(threadId, detailDraft);
      replaceComposerDraft(
        mergeLegacyAnnotations(serverSource),
        localAnnotations.length ? "immediate" : false,
      );
      if (localAnnotations.length) legacyAnnotationThreadsRef.current.add(threadId);
    }
    let active = true;
    void loadLocalDraft(api.settings, threadId).then((localDraft) => {
      if (!active || draftTouchedThreadsRef.current.has(threadId)) return;
      if (localDraft && isStaleDraftPayload(api, threadScope, localDraft.value)) {
        void deleteLocalDraft(api.settings, threadId).catch(() => undefined);
        return;
      }
      if (
        localDraft &&
        !composerDraftHasContent(localDraft.value) &&
        (!detailDraft || !composerDraftHasContent(detailDraft)) &&
        localAnnotations.length === 0
      ) {
        void deleteLocalDraft(api.settings, threadId).catch(() => undefined);
        return;
      }
      if (!localDraft || localDraft.updatedAt <= (detailDraft?.updatedAt ?? 0)) return;
      replaceComposerDraft(mergeLegacyAnnotations(localDraft.value), "immediate");
    });
    return () => {
      active = false;
    };
  }, [api, api.settings, detail, isSubagent, threadId]);

  useEffect(() => {
    const flushBeforePageExit = () => {
      void flushComposerDraftEvent(undefined, true).catch(() => undefined);
    };
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") flushBeforePageExit();
    };
    const stopReloadPreparation = onBeforeAppReload(async () => {
      const revision = composerEditRevisionRef.current;
      await flushComposerDraftEvent();
      await draftSaveChainRef.current;
      await Promise.all([
        ...pendingNewSessionLocalSaves.values(),
        ...pendingNewSessionDraftSaves.values(),
      ]);
      if (pendingDraftsRef.current.size || composerEditRevisionRef.current !== revision)
        throw new Error("Composer draft is not saved");
    });
    window.addEventListener("pagehide", flushBeforePageExit);
    document.addEventListener("visibilitychange", flushWhenHidden);
    return () => {
      stopReloadPreparation();
      window.removeEventListener("pagehide", flushBeforePageExit);
      document.removeEventListener("visibilitychange", flushWhenHidden);
    };
  }, [flushComposerDraftEvent]);

  useEffect(() => {
    if (!supportsGoal || !threadId || isSubagent || createdInWorkspaceRef.current === threadId) {
      return;
    }
    const request = api.readGoal?.(threadId);
    if (!request) return;
    void request
      .then((value) => dispatch({ type: "goal", threadId, goal: value }))
      .catch(() => undefined);
  }, [api, dispatch, isSubagent, supportsGoal, threadId]);

  useEffect(() => {
    const notice = (location.state as { notice?: unknown } | null)?.notice;
    if (typeof notice !== "string" || locationNoticeHandled.current === notice) return;
    locationNoticeHandled.current = notice;
    setError(notice);
  }, [location.state]);

  const loadGitChanges = useCallback(async () => {
    const requestId = ++gitChangesRequest.current;
    setGitChangesState({ threadId, value: null });
    try {
      const value: GitChangesSummary = await api.readGitChanges(threadId);
      if (gitChangesRequest.current === requestId) setGitChangesState({ threadId, value });
    } catch {
      if (gitChangesRequest.current === requestId) {
        setGitChangesState({ threadId, value: "error" });
      }
    }
  }, [api, threadId]);

  useEffect(() => {
    if (!application.capabilities.gitChanges || !inspectorOpen || !threadId) return;
    void loadGitChanges();
    return () => {
      gitChangesRequest.current += 1;
    };
  }, [gitChangesRefreshKey, inspectorOpen, loadGitChanges, threadId]);

  useEffect(() => {
    if (!threadId || createdInWorkspaceRef.current === threadId) return;
    void hydrateCachedDetail(threadId);
  }, [hydrateCachedDetail, threadId]);

  useEffect(() => {
    setThreadMissing(false);
    setDetailLoadError(null);
    if (!threadId || !appActive || state.network !== "connected" || !state.snapshot?.instanceId) {
      return;
    }
    if (skipInitialCreatedDetailRef.current === threadId) {
      skipInitialCreatedDetailRef.current = null;
      return;
    }
    let cancelled = false;
    let retryTimer: number | undefined;
    let attempt = 0;
    const retry = () => {
      const delay =
        DETAIL_RETRY_DELAYS_MS[Math.min(attempt, DETAIL_RETRY_DELAYS_MS.length - 1)] ?? 30_000;
      attempt += 1;
      retryTimer = window.setTimeout(load, delay);
    };
    const load = () => {
      void refreshDetail(threadId, { force: true })
        .then((loaded) => {
          if (cancelled) return;
          setDetailLoadError(loaded?.historyError?.message ?? null);
          if (loaded?.historyError?.retryable) retry();
        })
        .catch((caught: unknown) => {
          if (cancelled) return;
          setDetailLoadError(
            caught instanceof Error ? caught.message : t("Не удалось загрузить историю сессии"),
          );
          if (caught instanceof ApiClientError && caught.status === 404) {
            setThreadMissing(true);
            return;
          }
          if (!isRetryableApiError(caught)) return;
          retry();
        });
    };
    load();
    return () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [
    appActive,
    foregroundEpoch,
    refreshDetail,
    state.network,
    state.snapshot?.instanceId,
    streamRecoveryEpoch,
    threadId,
    detailRetry,
  ]);

  useEffect(() => {
    if (!threadId || !summary?.unseen || !appActive || state.network !== "connected") return;
    const key = `${threadId}:${summary.updatedAt}`;
    if (viewedThreadVersionRef.current === key) return;
    viewedThreadVersionRef.current = key;
    void api.markViewed(threadId, { observedUpdatedAt: summary.updatedAt }).catch(() => {
      if (viewedThreadVersionRef.current === key) viewedThreadVersionRef.current = null;
    });
  }, [api, appActive, state.network, summary?.unseen, summary?.updatedAt, threadId]);

  useEffect(() => {
    const latestTurn = detail?.turns.at(-1);
    if (
      !threadId ||
      !summary ||
      summary.currentTurnId ||
      summary.state !== "needsAttention" ||
      summary.settings.collaborationMode !== "plan" ||
      !latestTurn ||
      latestTurn.status === "inProgress" ||
      latestTurn.itemsLoaded !== false
    ) {
      return;
    }
    void loadTurnItems(threadId, latestTurn.id).catch(() => undefined);
  }, [detail?.turns, loadTurnItems, summary, threadId]);

  function cancelTailCorrection() {
    if (tailCorrectionFrame.current === null) return;
    window.cancelAnimationFrame(tailCorrectionFrame.current);
    tailCorrectionFrame.current = null;
  }

  function clearSmoothTailSettleTimer() {
    if (smoothTailSettleTimer.current === null) return;
    window.clearTimeout(smoothTailSettleTimer.current);
    smoothTailSettleTimer.current = null;
  }

  function clearSmoothTailScroll() {
    smoothTailScroll.current = false;
    clearSmoothTailSettleTimer();
  }

  function clearManualScrollIntent() {
    const intent = manualScrollIntent.current;
    if (!intent) return;
    if (intent.timer !== null) window.clearTimeout(intent.timer);
    intent.cleanupPointerListeners?.();
    manualScrollIntent.current = null;
  }

  function pauseTailFollowing() {
    if (searchTarget) return;
    cancelTailCorrection();
    clearSmoothTailScroll();
    clearManualScrollIntent();
    if (!followsTail.current) return;
    followsTail.current = false;
    setShowScrollToBottom(true);
  }

  function armManualScrollIntent(kind: "scrollbar" | "tab" | "gesture") {
    if (searchTarget) return;
    const node = scrollRef.current;
    if (!node || !isScrollableVertically(node)) return;
    if (!followsTail.current) return;
    if (kind === "gesture") {
      cancelTailCorrection();
      clearSmoothTailScroll();
      if (!isAtTail(node)) {
        followsTail.current = false;
        setShowScrollToBottom(true);
        clearManualScrollIntent();
        return;
      }
    } else if (!smoothTailScroll.current) {
      cancelTailCorrection();
    }
    clearManualScrollIntent();
    const expireIntent = () => {
      const current = manualScrollIntent.current;
      if (!current) return;
      if (current.timer !== null) window.clearTimeout(current.timer);
      current.cleanupPointerListeners?.();
      manualScrollIntent.current = null;
      const scroller = scrollRef.current;
      if (followsTail.current && !smoothTailScroll.current && scroller && !isAtTail(scroller)) {
        scrollToEnd(scroller, "auto");
      }
    };
    if (kind === "scrollbar") {
      const handlePointerEnd = () => {
        const current = manualScrollIntent.current;
        if (!current || current.kind !== "scrollbar") return;
        current.pointerActive = false;
        current.cleanupPointerListeners?.();
        current.cleanupPointerListeners = null;
        if (current.timer !== null) window.clearTimeout(current.timer);
        current.timer = window.setTimeout(expireIntent, SCROLLBAR_RELEASE_GRACE_MS);
      };
      const handlePointerMove = (event: PointerEvent) => {
        // Native scrollbars often swallow pointerup/pointercancel; if the primary
        // button is no longer held on subsequent movement, release the intent.
        if (typeof event.buttons === "number" && (event.buttons & 1) === 0) {
          expireIntent();
        }
      };
      window.addEventListener("pointerup", handlePointerEnd, { once: true });
      window.addEventListener("pointercancel", handlePointerEnd, { once: true });
      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("blur", expireIntent, { once: true });
      manualScrollIntent.current = {
        kind: "scrollbar",
        pointerActive: true,
        referenceScrollTop: node.scrollTop,
        timer: window.setTimeout(expireIntent, SCROLLBAR_IDLE_FALLBACK_MS),
        cleanupPointerListeners: () => {
          window.removeEventListener("pointerup", handlePointerEnd);
          window.removeEventListener("pointercancel", handlePointerEnd);
          window.removeEventListener("pointermove", handlePointerMove);
          window.removeEventListener("blur", expireIntent);
        },
      };
      return;
    }
    const timeoutMs = kind === "tab" ? TAB_SCROLL_INTENT_MS : MANUAL_SCROLL_INTENT_MS;
    manualScrollIntent.current = {
      kind,
      pointerActive: false,
      referenceScrollTop: node.scrollTop,
      timer: window.setTimeout(expireIntent, timeoutMs),
      cleanupPointerListeners: null,
    };
  }

  function clearAnchorScrollGuard() {
    if (anchorScrollGuardTimerRef.current !== null) {
      window.clearTimeout(anchorScrollGuardTimerRef.current);
      anchorScrollGuardTimerRef.current = null;
    }
    anchorScrollGuardRef.current = false;
  }

  function handleManualScrollDown(node: HTMLDivElement) {
    if (searchTarget) return;
    clearAnchorScrollGuard();
    const hadIntent = manualScrollIntent.current !== null;
    clearManualScrollIntent();
    if (!followsTail.current && isAtTail(node)) {
      cancelTailCorrection();
      clearSmoothTailScroll();
      followsTail.current = true;
      setShowScrollToBottom(false);
    } else if (
      hadIntent &&
      followsTail.current &&
      !smoothTailScroll.current &&
      scrollRef.current === node &&
      !isAtTail(node)
    ) {
      scrollToEnd(node, "auto");
    }
  }

  function scheduleSmoothTailSettle(node: HTMLDivElement) {
    clearSmoothTailSettleTimer();
    smoothTailSettleTimer.current = window.setTimeout(() => {
      smoothTailSettleTimer.current = null;
      if (!smoothTailScroll.current) return;
      smoothTailScroll.current = false;
      if (!followsTail.current || scrollRef.current !== node) return;
      if (!isAtTail(node)) {
        scrollToEnd(node, "auto");
      }
      setShowScrollToBottom(false);
    }, SMOOTH_TAIL_SETTLE_MS);
  }

  function followTailToEnd(node: HTMLDivElement | null) {
    if (!node || searchTarget || !followsTail.current) return;
    if (manualScrollIntent.current) return;
    if (smoothTailScroll.current) {
      clearSmoothTailScroll();
      setShowScrollToBottom(false);
    }
    cancelTailCorrection();
    scrollToEnd(node, "auto");
  }

  function scrollToBottomFromButton() {
    const node = scrollRef.current;
    clearAnchorScrollGuard();
    cancelTailCorrection();
    clearManualScrollIntent();
    clearSmoothTailScroll();
    followsTail.current = true;
    if (!node || isAtTail(node)) {
      setShowScrollToBottom(false);
      scrollToEnd(node, "auto");
      return;
    }
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setShowScrollToBottom(false);
      scrollToEnd(node, "auto");
      return;
    }
    smoothTailScroll.current = true;
    setShowScrollToBottom(true);
    scrollToEnd(node, "smooth");
    scheduleSmoothTailSettle(node);
  }

  function syncWorkerReplyScroll() {
    const node = scrollRef.current;
    if (searchTarget || !node) return;
    // Opening a report is a reading action. Keep the header in view when the
    // report extends beyond the transcript's current scroll position.
    if (!isAtTail(node)) {
      pauseTailFollowing();
    } else if (!followsTail.current) {
      cancelTailCorrection();
      clearSmoothTailScroll();
      clearManualScrollIntent();
      followsTail.current = true;
      setShowScrollToBottom(false);
    }
  }

  const hasConversationView = !(
    (initialNewSessionRef.current.active &&
      (newSessionRejected || (newSessionHydrated && !newSessionProject))) ||
    (preparationRef.current.active && (!newSessionHydrated || !newSessionAdmitted)) ||
    (!summary && !preparationRef.current.active && !preparationRef.current.thread)
  );

  useLayoutEffect(() => {
    clearSmoothTailScroll();
    clearManualScrollIntent();
    return () => {
      cancelTailCorrection();
      clearSmoothTailScroll();
      clearManualScrollIntent();
    };
  }, [hasConversationView, searchTarget, threadId]);

  const handleComposerLayoutChange = useCallback(() => {
    followTailToEnd(scrollRef.current);
  }, [searchTarget]);

  useEffect(() => {
    if (!hasConversationView || searchTarget) return;
    const node = scrollRef.current;
    if (!node) return;
    const handleScrollEnd = () => {
      if (!smoothTailScroll.current) return;
      clearSmoothTailScroll();
      if (!followsTail.current || scrollRef.current !== node) return;
      if (!isAtTail(node)) {
        scrollToEnd(node, "auto");
      }
      setShowScrollToBottom(false);
    };
    node.addEventListener("scrollend", handleScrollEnd);
    return () => node.removeEventListener("scrollend", handleScrollEnd);
  }, [hasConversationView, searchTarget, threadId]);

  const taskAnchor = useMemo(() => {
    if (!hasConversationView || searchTarget || !detail?.turns.length) return null;
    const renderedTurns = detail.turns.slice(turnsStart);
    if (!renderedTurns.length) return null;
    const currentTurnId = summary?.currentTurnId ?? null;
    const activeTurn = currentTurnId
      ? renderedTurns.find((turn) => turn.id === currentTurnId)
      : undefined;
    const findLastUserMessage = (turn: TurnView) => {
      const deliveries = handoffTimeline?.deliveries.get(turn.id);
      for (let index = turn.items.length - 1; index >= 0; index -= 1) {
        const item = turn.items[index]!;
        if (
          item.type === "userMessage" &&
          hasVisibleActivity(item) &&
          !deliveries?.has(item) &&
          !isAutoContinuationUserMessage(item)
        ) {
          return item;
        }
      }
      return null;
    };
    let userMessage = activeTurn ? findLastUserMessage(activeTurn) : null;
    if (!userMessage) {
      for (let index = renderedTurns.length - 1; index >= 0; index -= 1) {
        const candidate = findLastUserMessage(renderedTurns[index]!);
        if (candidate) {
          userMessage = candidate;
          break;
        }
      }
    }
    if (!userMessage) return null;
    const text = taskAnchorText(userMessage, t);
    if (!text) return null;
    const isActive = Boolean(currentTurnId);
    const hasBlockingUserInput = Boolean(
      currentTurnId &&
      attention.some(
        (request) =>
          request.turnId === currentTurnId &&
          (request.kind !== "userInput" || request.isBlocking !== false),
      ),
    );
    const waitingForCapacity = Boolean(
      !currentTurnId &&
      summary?.capacityRetry?.reason !== "account" &&
      summary?.capacityRetry?.nextAttemptAt !== undefined,
    );
    const waiting =
      hasBlockingUserInput ||
      waitingForCapacity ||
      (!isActive && summary?.state === "needsAttention");
    let statusText: string | null = null;
    if (waiting) {
      statusText = waitingForCapacity
        ? t("Возникла ошибка перегрузки модели. Продолжаем попытки…")
        : t("Ждёт вашего ответа");
    } else if (isActive) {
      const explanation =
        activeTurn?.progress?.explanation?.trim() || activeProgress?.explanation?.trim();
      if (explanation) {
        statusText = explanation;
      } else {
        const latestThought = activeTurn
          ? [...activeTurn.items]
              .reverse()
              .find(
                (item): item is ThoughtGroupItem =>
                  (item.type === "reasoning" ||
                    (item.type === "agentMessage" &&
                      item.phase === "commentary" &&
                      !item.questions?.length)) &&
                  Boolean(item.text.trim()),
              )
          : undefined;
        statusText = latestThought
          ? plainPreviewText(latestThoughtBlock(latestThought.text)) ||
            plainPreviewText(latestThought.text) ||
            null
          : null;
      }
      statusText ||= t("Codex работает");
    }
    return {
      messageId: userMessage.id,
      text,
      active: isActive,
      waiting,
      statusText,
      startedAt: activeTurn?.startedAt ?? activeProgress?.startedAt ?? null,
    };
  }, [
    activeProgress?.explanation,
    activeProgress?.startedAt,
    attention,
    detail?.turns,
    handoffTimeline,
    hasConversationView,
    searchTarget,
    summary?.capacityRetry?.nextAttemptAt,
    summary?.capacityRetry?.reason,
    summary?.currentTurnId,
    summary?.state,
    t,
    turnsStart,
  ]);
  const taskAnchorTargetId = taskAnchor?.messageId ?? null;
  const syncTaskAnchorBounds = useCallback(() => {
    const pane = conversationPaneRef.current;
    if (!pane) return;
    const applyProperty = (name: string, nextValue: string | null) => {
      const currentValue = pane.style.getPropertyValue(name);
      if (nextValue === null) {
        if (currentValue) pane.style.removeProperty(name);
      } else if (currentValue !== nextValue) {
        pane.style.setProperty(name, nextValue);
      }
    };
    const clearBounds = () => {
      applyProperty("--task-anchor-title-width", null);
      applyProperty("--task-anchor-max-width", null);
    };
    const header = pane.querySelector<HTMLElement>(".workspace-header");
    const title = header?.querySelector<HTMLElement>(".workspace-title");
    if (!header || !title) {
      clearBounds();
      return;
    }
    const headerRect = header.getBoundingClientRect();
    const titleRect = title.getBoundingClientRect();
    if (headerRect.width <= 0 || titleRect.width <= 0) {
      clearBounds();
      return;
    }
    const actions = header.querySelector<HTMLElement>(".workspace-actions");
    const actionsRect = actions?.getBoundingClientRect();
    const actionsWidth = actionsRect && actionsRect.width > 0 ? actionsRect.width : 0;
    const headerStyle = window.getComputedStyle(header);
    const parsedGap = Number.parseFloat(headerStyle.columnGap || headerStyle.gap || "");
    const gap = Number.isFinite(parsedGap) && parsedGap > 0 ? parsedGap : 16;
    const availableWidth = Math.floor(
      actionsWidth > 0 ? headerRect.width - actionsWidth - gap : headerRect.width,
    );
    if (availableWidth <= 0) {
      clearBounds();
      return;
    }
    const titleWidth = Math.round(titleRect.width);
    const minReadableWidth = Math.min(TASK_ANCHOR_MIN_READABLE_WIDTH, availableWidth);
    const maxWidth = Math.min(availableWidth, Math.max(titleWidth, minReadableWidth));
    applyProperty("--task-anchor-title-width", `${titleWidth}px`);
    applyProperty("--task-anchor-max-width", `${maxWidth}px`);
  }, []);
  const updateTaskAnchorVisibility = useCallback(() => {
    if (!hasConversationView || searchTarget || !taskAnchorTargetId) {
      setShowTaskAnchor(false);
      return;
    }
    const scroller = scrollRef.current;
    if (!scroller) {
      setShowTaskAnchor(false);
      return;
    }
    const target = [...scroller.querySelectorAll<HTMLElement>("article[data-message-id]")].find(
      (candidate) => candidate.dataset.messageId === taskAnchorTargetId,
    );
    if (!target) {
      setShowTaskAnchor(false);
      return;
    }
    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const hasGeometry = targetRect.height > 0 || targetRect.top !== 0 || targetRect.bottom !== 0;
    if (!hasGeometry) {
      setShowTaskAnchor(false);
      return;
    }
    const header = scroller.parentElement?.querySelector<HTMLElement>(".workspace-header");
    const headerRect = header?.getBoundingClientRect();
    const visibleTop =
      headerRect && headerRect.height > 0
        ? Math.max(scrollerRect.top, headerRect.bottom)
        : scrollerRect.top;
    const nextVisible = targetRect.bottom <= visibleTop + 1;
    setShowTaskAnchor((previous) => (previous === nextVisible ? previous : nextVisible));
  }, [hasConversationView, searchTarget, taskAnchorTargetId]);
  const updateTaskAnchorVisibilityRef = useRef(updateTaskAnchorVisibility);
  updateTaskAnchorVisibilityRef.current = updateTaskAnchorVisibility;

  useLayoutEffect(() => {
    updateTaskAnchorVisibility();
  }, [detail?.turns, threadId, turnsStart, updateTaskAnchorVisibility]);

  useLayoutEffect(() => {
    syncTaskAnchorBounds();
    const pane = conversationPaneRef.current;
    if (!pane || typeof ResizeObserver === "undefined") return;
    const header = pane.querySelector<HTMLElement>(".workspace-header");
    if (!header) return;
    const title = header.querySelector<HTMLElement>(".workspace-title");
    const actions = header.querySelector<HTMLElement>(".workspace-actions");
    const observer = new ResizeObserver(() => {
      syncTaskAnchorBounds();
    });
    observer.observe(header);
    if (title) observer.observe(title);
    if (actions) observer.observe(actions);
    return () => observer.disconnect();
  }, [
    hasConversationView,
    project?.displayName,
    searchTarget,
    summary?.scheduledRun?.scheduleName,
    summary?.title,
    summary?.workerSession?.name,
    syncTaskAnchorBounds,
    threadId,
  ]);

  useEffect(() => {
    if (!hasConversationView || searchTarget) return;
    const handleResize = () => {
      syncTaskAnchorBounds();
      updateTaskAnchorVisibilityRef.current();
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [hasConversationView, searchTarget, syncTaskAnchorBounds]);

  useEffect(() => {
    setShowTaskAnchor(false);
    setHighlightedMessageId(null);
    clearAnchorScrollGuard();
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    return () => {
      clearAnchorScrollGuard();
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, [threadId]);

  function jumpToTaskAnchor() {
    const messageId = taskAnchor?.messageId;
    const node = scrollRef.current;
    if (!messageId || !node) return;
    const target = [...node.querySelectorAll<HTMLElement>("article[data-message-id]")].find(
      (candidate) => candidate.dataset.messageId === messageId,
    );
    if (!target) return;
    pauseTailFollowing();
    clearAnchorScrollGuard();
    anchorScrollGuardRef.current = true;
    anchorScrollGuardTimerRef.current = window.setTimeout(() => {
      anchorScrollGuardTimerRef.current = null;
      anchorScrollGuardRef.current = false;
    }, 400);
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const scrollerRect = node.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const computedPaddingTop = Number.parseFloat(
      window.getComputedStyle(node).scrollPaddingTop || "0",
    );
    const header = node.parentElement?.querySelector<HTMLElement>(".workspace-header");
    const headerRect = header?.getBoundingClientRect();
    const fallbackPadding =
      headerRect && headerRect.height > 0
        ? Math.max(0, headerRect.bottom - scrollerRect.top + 8)
        : 0;
    const topOffset =
      Number.isFinite(computedPaddingTop) && computedPaddingTop > 0
        ? computedPaddingTop
        : fallbackPadding;
    const nextTop = Math.max(0, node.scrollTop + (targetRect.top - scrollerRect.top) - topOffset);
    if (typeof node.scrollTo === "function") {
      node.scrollTo({ top: nextTop, behavior: reducedMotion ? "auto" : "smooth" });
    } else {
      node.scrollTop = nextTop;
    }
    target.focus({ preventScroll: true });
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    setHighlightedMessageId(messageId);
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedMessageId((current) => (current === messageId ? null : current));
    }, 1_200);
  }

  useEffect(() => {
    const scroller = scrollRef.current;
    const timeline = scroller?.querySelector(".timeline");
    if (
      !hasConversationView ||
      !scroller ||
      !timeline ||
      searchTarget ||
      typeof ResizeObserver === "undefined"
    ) {
      return;
    }
    // Images can finish loading without a new thread event, and viewport/keyboard
    // resizes can shrink `.conversation-scroll` (including read-only subagent views
    // without a Composer). Keep following the tail in those cases; native scroll
    // anchoring preserves the reader above it.
    const observer = new ResizeObserver(() => {
      followTailToEnd(scrollRef.current);
      updateTaskAnchorVisibilityRef.current();
    });
    observer.observe(timeline);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [detail?.summary.id, hasConversationView, searchTarget, threadId]);

  useLayoutEffect(() => {
    if (searchTarget || !hasConversationView) return;
    const node = scrollRef.current;
    if (!node) return;
    if (initialScrollThread.current === threadId) return;
    initialScrollThread.current = threadId;
    cancelTailCorrection();
    clearSmoothTailScroll();
    clearManualScrollIntent();
    followsTail.current = true;
    setShowScrollToBottom(false);
    if (
      !detail &&
      !pendingOptimisticMessage &&
      !threadOptimisticMessages?.length &&
      !attention.length
    ) {
      return;
    }
    scrollToEnd(node, "auto");
  }, [
    attention.length,
    detail,
    hasConversationView,
    pendingOptimisticMessage,
    searchTarget,
    threadId,
    threadOptimisticMessages?.length,
  ]);

  useLayoutEffect(() => {
    const anchor = olderScrollAnchor.current;
    const node = scrollRef.current;
    if (searchTarget) {
      olderScrollAnchor.current = null;
      return;
    }
    if (!anchor || anchor.threadId !== threadId || !node) return;
    node.scrollTop = anchor.scrollTop + (node.scrollHeight - anchor.scrollHeight);
    olderScrollAnchor.current = null;
  }, [detail, searchTarget, threadId, turnsStart]);

  // A saved draft replaces `detail` without changing the history. The cards it adds float over
  // the text, so it must not pull the view down to the end that now lies below them.
  const hasDetail = Boolean(detail);
  useLayoutEffect(() => {
    if (searchTarget || !hasConversationView) return;
    if (initialScrollThread.current !== threadId || !followsTail.current) return;
    followTailToEnd(scrollRef.current);
  }, [
    attention,
    autoVoiceProgressKey,
    detail?.historyError,
    detail?.queuedMessages,
    detail?.summary,
    detail?.turns,
    detailLoadError,
    handoffTimeline,
    hasConversationView,
    hasDetail,
    hasFinishableDescendants,
    pendingOptimisticMessage,
    searchTarget,
    summary?.currentTurnId,
    summary?.state,
    summary?.unread,
    threadId,
    threadOptimisticMessages,
    workerFollowUpMessages,
  ]);

  useLayoutEffect(() => {
    if (searchTarget) return;
    const messageId = scrollTargetMessageId.current;
    const node = scrollRef.current;
    if (!messageId || !node) return;
    const target = [...node.querySelectorAll<HTMLElement>("[data-message-id]")].find(
      (candidate) => candidate.dataset.messageId === messageId,
    );
    if (!target) return;
    cancelTailCorrection();
    clearSmoothTailScroll();
    clearManualScrollIntent();
    followsTail.current = true;
    setShowScrollToBottom(false);
    scrollToEnd(node, "auto");
    scrollTargetMessageId.current = null;
  }, [detail, searchTarget, threadId, threadOptimisticMessages]);

  const loadOlder = useCallback(async () => {
    const cursor = detail?.olderTurnsCursor;
    const node = scrollRef.current;
    if (searchTarget || !node || loadingOlder) return;
    if (turnsStart > 0) {
      olderScrollAnchor.current = {
        threadId,
        scrollHeight: node.scrollHeight,
        scrollTop: node.scrollTop,
      };
      setRenderedTurnsStart({
        threadId,
        firstTurnId: detail!.turns[Math.max(0, turnsStart - RENDERED_TURNS_PAGE)]!.id,
      });
      return;
    }
    if (isSubagent || !cursor) return;
    olderScrollAnchor.current = {
      threadId,
      scrollHeight: node.scrollHeight,
      scrollTop: node.scrollTop,
    };
    setRenderedTurnsStart({ threadId, firstTurnId: null });
    setLoadingOlder(true);
    setOlderError(false);
    try {
      await loadOlderDetail(threadId, cursor);
    } catch {
      olderScrollAnchor.current = null;
      setOlderError(true);
    } finally {
      setLoadingOlder(false);
    }
  }, [detail, isSubagent, loadOlderDetail, loadingOlder, searchTarget, threadId, turnsStart]);

  const loadSessionArtifacts = useCallback(async () => {
    if (!supportsArtifacts) return;
    const run = ++artifactRequestRun.current;
    setArtifactLoadState("loading");
    try {
      const response = await api.readThreadArtifacts(threadId);
      if (artifactRequestRun.current === run && activeThreadIdRef.current === threadId) {
        setArtifactShelf({ threadId, response });
        setArtifactLoadState("idle");
      }
    } catch {
      if (artifactRequestRun.current === run && activeThreadIdRef.current === threadId) {
        setArtifactLoadState("error");
      }
    }
  }, [api, supportsArtifacts, threadId]);

  useEffect(() => {
    if (
      !supportsArtifacts ||
      !inspectorOpen ||
      inspectorTab !== "artifacts" ||
      artifactResponse ||
      artifactLoadState !== "idle"
    ) {
      return;
    }
    void loadSessionArtifacts();
  }, [
    artifactLoadState,
    artifactResponse,
    inspectorOpen,
    inspectorTab,
    loadSessionArtifacts,
    supportsArtifacts,
  ]);

  const previousArtifactTurn = useRef<{
    threadId: string;
    state: ThreadState | undefined;
    turnId: string | null;
  } | null>(null);
  useEffect(() => {
    const previous = previousArtifactTurn.current;
    const current = {
      threadId,
      state: summary?.state,
      turnId: summary?.currentTurnId ?? null,
    };
    previousArtifactTurn.current = current;
    const turnCompleted =
      previous !== null &&
      previous.threadId === threadId &&
      previous.turnId !== null &&
      (previous.state === "queued" ||
        previous.state === "running" ||
        previous.state === "needsAttention") &&
      (current.turnId === null ||
        current.state === "completed" ||
        current.state === "failed" ||
        current.state === "interrupted");
    if (inspectorOpen && inspectorTab === "artifacts" && turnCompleted) {
      void loadSessionArtifacts();
    }
  }, [
    inspectorOpen,
    inspectorTab,
    loadSessionArtifacts,
    summary?.currentTurnId,
    summary?.state,
    threadId,
  ]);

  function persistAnnotations(next: PendingAnnotation[]): boolean {
    composerEditRevisionRef.current += 1;
    replaceComposerDraft(
      { ...currentComposerDraft(), annotations: next, ...(next.length ? { goalMode: false } : {}) },
      "immediate",
    );
    return true;
  }

  function createAnnotation(draft: AnnotationDraft): boolean {
    return persistAnnotations([
      ...annotations,
      {
        ...draft,
        id: createClientMessageId(),
        createdAt: Date.now(),
      },
    ]);
  }

  function updateAnnotation(annotationId: string, comment: string): boolean {
    const next = annotations.map((annotation) =>
      annotation.id === annotationId ? { ...annotation, comment: comment.trim() } : annotation,
    );
    return persistAnnotations(next);
  }

  function deleteAnnotation(annotationId: string): boolean {
    return persistAnnotations(annotations.filter((annotation) => annotation.id !== annotationId));
  }

  function openAnnotation(annotationId: string) {
    if (busy) return;
    const marker = Array.from(
      scrollRef.current?.querySelectorAll<HTMLButtonElement>(
        ".annotation-marker[data-annotation-id]",
      ) ?? [],
    ).find((candidate) => candidate.dataset.annotationId === annotationId);
    if (!marker) {
      setError(t("Исходная цитата не найдена в загруженной истории."));
      return;
    }
    const editors = scrollRef.current?.querySelectorAll<HTMLFormElement>(".annotation-editor");
    if (editors?.length) {
      // Keyboard activation does not trigger the editor's outside-pointer save.
      for (const editor of editors) {
        flushSync(() => editor.requestSubmit());
        if (editor.isConnected) return;
      }
    }
    setError(null);
    armManualScrollIntent("gesture");
    marker.scrollIntoView({ block: "center", behavior: "instant" });
    if (scrollRef.current && !isAtTail(scrollRef.current)) {
      pauseTailFollowing();
    }
    marker.click();
  }

  function clearLegacyAnnotations(targetThreadId = threadId) {
    try {
      savePendingAnnotations(targetThreadId, []);
    } catch {
      // The sent server draft is already authoritative.
    }
    legacyAnnotationThreadsRef.current.delete(targetThreadId);
  }

  function persistDraftAfterAcceptedSend(
    targetThreadId: string,
    value: UpdateThreadDraftRequest,
  ): void {
    draftTouchedThreadsRef.current.add(targetThreadId);
    scheduleDraftSave(targetThreadId, value, true);
  }

  async function cleanupAcceptedDraft(
    targetThreadId: string,
    clearedEditRevision: number,
    sentDraftUpdatedAt?: number | null,
  ): Promise<void> {
    const hasPendingLocalDraft = () =>
      pendingDraftsRef.current.has(targetThreadId) ||
      (activeThreadIdRef.current === targetThreadId &&
        (composerEditRevisionRef.current !== clearedEditRevision ||
          composerDraftHasContent(currentComposerDraft(targetThreadId))));
    const pendingDraftValue = () =>
      structuredClone(
        pendingDraftsRef.current.get(targetThreadId)?.value ?? currentComposerDraft(targetThreadId),
      );
    if (hasPendingLocalDraft()) {
      staleServerDraftUpdatedAtRef.current.delete(targetThreadId);
      persistDraftAfterAcceptedSend(targetThreadId, pendingDraftValue());
      return;
    }
    try {
      await deleteLocalDraft(api.settings, targetThreadId);
    } catch {
      // Delivery is authoritative; local cleanup is best-effort.
    }
    if (hasPendingLocalDraft()) {
      staleServerDraftUpdatedAtRef.current.delete(targetThreadId);
      persistDraftAfterAcceptedSend(targetThreadId, pendingDraftValue());
      return;
    }
    pendingDraftsRef.current.delete(targetThreadId);
    savedDraftUpdatedAtRef.current.set(targetThreadId, null);
    savedDraftValueRef.current.set(targetThreadId, null);
    dispatch({ type: "draft", threadId: targetThreadId, draft: null });
    clearLegacyAnnotations(targetThreadId);
    const staleUpdatedAt = staleServerDraftUpdatedAtRef.current.get(targetThreadId);
    if (staleUpdatedAt !== undefined) {
      staleServerDraftUpdatedAtRef.current.delete(targetThreadId);
      markSupersededDraftUpdatedAt(api, threadDraftScopeKey(targetThreadId), staleUpdatedAt);
      if (staleUpdatedAt !== sentDraftUpdatedAt) {
        void clearStaleServerDraft(targetThreadId, staleUpdatedAt);
      }
    }
  }

  async function preserveAcceptedDraft(
    targetThreadId: string,
    value: UpdateThreadDraftRequest,
    expectedEditRevision = composerEditRevisionRef.current,
  ): Promise<boolean> {
    let savedLocally = false;
    try {
      savedLocally =
        (await saveLocalDraft(api.settings, targetThreadId, value, Date.now())) !== null;
    } catch {
      // The debounced server persistence below will keep retrying.
    }
    if (composerEditRevisionRef.current !== expectedEditRevision) {
      persistDraftAfterAcceptedSend(
        targetThreadId,
        structuredClone(composerDraftRef.current.value),
      );
      return savedLocally;
    }
    persistDraftAfterAcceptedSend(targetThreadId, value);
    return savedLocally;
  }

  async function deletePreparationPersistence(projectId: string): Promise<void> {
    try {
      await preparationLocalSaveChainRef.current.catch(() => undefined);
      await deleteNewSessionDraft(api.settings, projectId, initialNewSessionRef.current.workerId);
    } catch {
      // The created thread and its local draft are already authoritative.
    }
  }

  function claimSubmittedMessage(
    identity: SubmittedMessageIdentity,
    messageId: string,
  ): string | null {
    const key = submittedMessageFingerprint(identity);
    if (activeMessageFingerprintsRef.current.has(key) || messageClaimsRef.current.has(key)) {
      setError(t("Это сообщение уже отправлено"));
      return null;
    }
    messageClaimsRef.current.add(key);
    if (identity.goal) submittedGoalMessageIdsRef.current.add(messageId);
    return key;
  }

  function moveSubmittedMessageClaim(
    currentKey: string,
    identity: SubmittedMessageIdentity,
  ): string {
    const nextKey = submittedMessageFingerprint(identity);
    if (nextKey === currentKey) return currentKey;
    messageClaimsRef.current.delete(currentKey);
    messageClaimsRef.current.add(nextKey);
    return nextKey;
  }

  function releaseSubmittedMessageClaim(key: string, messageId?: string): void {
    messageClaimsRef.current.delete(key);
    if (messageId) submittedGoalMessageIdsRef.current.delete(messageId);
  }

  async function submit(intent: ComposerSubmitIntent) {
    if (inputUnavailable) return;
    if (preparationRef.current.active && newSessionProject) {
      await submitPreparingSession(newSessionProject, intent);
      return;
    }
    const targetThreadId = activeThreadIdRef.current;
    if (!targetThreadId) {
      setError(t("Не удалось отправить сообщение"));
      return;
    }
    const submittedDraft = structuredClone(currentComposerDraft(targetThreadId));
    const submittedInput = formatAnnotatedMessage(
      submittedDraft.input,
      submittedDraft.annotations,
      language,
    );
    if (
      (!submittedInput.trim() &&
        !submittedDraft.images.length &&
        !submittedDraft.files?.length &&
        !submittedDraft.pasteBlocks?.length) ||
      (submittedDraft.goalMode && !submittedDraft.input.trim())
    ) {
      return;
    }
    const submittedEditRevision = composerEditRevisionRef.current;
    const clientMessageId = createClientMessageId();
    const dismissUserInput = userInputToDismiss(targetThreadId);
    const blockingUserInputIds = application.supportsSteering
      ? blockingUserInputAttentionIds(state.snapshot?.attention, targetThreadId)
      : [];
    const hasBlockingApproval =
      application.supportsSteering &&
      hasBlockingApprovalAttention(state.snapshot?.attention, targetThreadId);
    const steering =
      application.supportsSteering &&
      (intent === "immediate" || (blockingUserInputIds.length > 0 && !hasBlockingApproval));
    const steerDismissedAttentionIds = steering ? blockingUserInputIds : [];
    const steerTurnId = steering ? currentTurnIdRef.current : null;
    const submittedIdentity: SubmittedMessageIdentity = {
      text: submittedInput,
      ...pastedText(trimPastedMessage(submittedDraft.input, submittedDraft)),
      images: submittedDraft.images.map((image) => image.url),
      files: submittedDraft.files ?? [],
      goal: submittedDraft.goalMode,
    };
    const messageClaimKey = claimSubmittedMessage(submittedIdentity, clientMessageId);
    if (!messageClaimKey) return;
    const optimisticMessage: GoalAwareOptimisticMessage = {
      id: clientMessageId,
      threadId: targetThreadId,
      text: submittedInput.trim(),
      ...pastedText(trimPastedMessage(submittedDraft.input, submittedDraft)),
      images: [...submittedIdentity.images],
      files: submittedDraft.files ?? [],
      goal: submittedIdentity.goal,
      createdAt: Date.now(),
      destination: steering ? "turn" : "queue",
      turnId: steerTurnId,
      ...(dismissUserInput ? { dismissUserInput } : {}),
      ...(steerDismissedAttentionIds.length
        ? { dismissedAttentionIds: steerDismissedAttentionIds }
        : {}),
    };
    let deliveryCommitted = false;
    let clearedEditRevision = submittedEditRevision;
    const commitDelivery = () => {
      if (deliveryCommitted) return;
      deliveryCommitted = true;
      dispatch({ type: "optimistic.add", message: optimisticMessage });
      if (steerDismissedAttentionIds.length > 0) {
        updateSteeringAttentionDismissals((current) => [
          ...current.filter((entry) => entry.messageId !== clientMessageId),
          {
            threadId: targetThreadId,
            messageId: clientMessageId,
            attentionIds: steerDismissedAttentionIds,
            status: "inFlight",
            tracksOptimistic: true,
          },
        ]);
      }
      if (activeThreadIdRef.current === targetThreadId) {
        draftTouchedThreadsRef.current.add(targetThreadId);
        const remaining =
          composerEditRevisionRef.current === submittedEditRevision
            ? emptyComposerDraft()
            : subtractSubmittedDraft(currentComposerDraft(targetThreadId), submittedDraft);
        if (composerDraftHasContent(remaining)) {
          replaceComposerDraft(remaining, "debounced");
        } else {
          if (draftTimerRef.current?.threadId === targetThreadId) {
            window.clearTimeout(draftTimerRef.current.timer);
            draftTimerRef.current = null;
          }
          pendingDraftsRef.current.delete(targetThreadId);
          replaceComposerDraft(emptyComposerDraft(), false);
        }
        clearedEditRevision = composerEditRevisionRef.current;
      }
      setBusy(false);
    };
    setBusy(true);
    setError(null);
    scrollTargetMessageId.current = clientMessageId;
    if (draftTimerRef.current?.threadId === targetThreadId) {
      window.clearTimeout(draftTimerRef.current.timer);
      draftTimerRef.current = null;
    }
    pendingDraftsRef.current.delete(targetThreadId);
    const sendGen = (draftSendGenerationRef.current.get(targetThreadId) ?? 0) + 1;
    draftSendGenerationRef.current.set(targetThreadId, sendGen);
    for (const supersede of inFlightThreadDraftSupersedersRef.current.get(targetThreadId) ?? []) {
      supersede();
    }
    activeThreadSendsRef.current.set(
      targetThreadId,
      (activeThreadSendsRef.current.get(targetThreadId) ?? 0) + 1,
    );
    const sentDraftUpdatedAt = savedDraftUpdatedAtRef.current.get(targetThreadId) ?? null;
    let sendAccepted = false;
    try {
      const delivery = await sendReliable(
        targetThreadId,
        {
          input: submittedInput,
          ...(application.supportsSteering
            ? {
                deliveryMode: steering ? "steer" : "queue",
                draftUpdatedAt: sentDraftUpdatedAt,
              }
            : {}),
          ...pastedText(trimPastedMessage(submittedDraft.input, submittedDraft)),
          ...(submittedDraft.images.length
            ? { images: submittedDraft.images.map((image) => image.url) }
            : {}),
          ...(submittedDraft.files?.length ? { files: submittedDraft.files } : {}),
          ...(submittedDraft.goalMode ? { goal: true } : {}),
          clientMessageId,
          ...(dismissUserInput ? { dismissUserInput } : {}),
        },
        commitDelivery,
        { draft: submittedDraft },
      );
      commitDelivery();
      if (steerDismissedAttentionIds.length > 0) {
        const latestState = latestStateRef.current;
        updateSteeringAttentionDismissals((current) =>
          current.map((entry) =>
            entry.messageId === clientMessageId
              ? {
                  ...entry,
                  status: delivery,
                  ...(delivery === "delivered"
                    ? {
                        deliveredAtSnapshotEpoch: latestState.snapshotEpoch,
                        deliveredAtDetailSequence:
                          latestState.details[targetThreadId]?.version?.sequence ?? null,
                      }
                    : {}),
                }
              : entry,
          ),
        );
      }
      sendAccepted = true;
      if (sentDraftUpdatedAt !== null) {
        markSupersededDraftUpdatedAt(api, threadDraftScopeKey(targetThreadId), sentDraftUpdatedAt);
      }
      lastAcceptedSendGenerationRef.current.set(
        targetThreadId,
        Math.max(lastAcceptedSendGenerationRef.current.get(targetThreadId) ?? 0, sendGen),
      );
      releaseSubmittedMessageClaim(messageClaimKey);
      if (intent === "immediate" && !steering && delivery === "delivered") {
        try {
          await api.sendQueuedNow(targetThreadId, clientMessageId);
        } catch {
          setError(t("Не удалось отправить сразу — сообщение осталось в очереди"));
        }
      }
    } catch (caught) {
      releaseSubmittedMessageClaim(messageClaimKey, clientMessageId);
      if (steerDismissedAttentionIds.length > 0) {
        updateSteeringAttentionDismissals((current) =>
          current.filter((entry) => entry.messageId !== clientMessageId),
        );
      }
      if (deliveryCommitted) {
        dispatch({
          type: "optimistic.remove",
          threadId: targetThreadId,
          messageId: clientMessageId,
        });
      }
      if (activeThreadIdRef.current === targetThreadId) {
        const current = structuredClone(currentComposerDraft(targetThreadId));
        const restore = !deliveryCommitted
          ? current
          : composerDraftHasContent(current)
            ? mergeComposerDrafts(submittedDraft, current)
            : submittedDraft;
        replaceComposerDraft(restore, "immediate");
      }
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось отправить сообщение"),
      );
      setBusy(false);
      return;
    } finally {
      const remaining = Math.max(0, (activeThreadSendsRef.current.get(targetThreadId) ?? 1) - 1);
      if (remaining === 0) activeThreadSendsRef.current.delete(targetThreadId);
      else activeThreadSendsRef.current.set(targetThreadId, remaining);
      if (!sendAccepted) staleServerDraftUpdatedAtRef.current.delete(targetThreadId);
    }
    try {
      await cleanupAcceptedDraft(targetThreadId, clearedEditRevision, sentDraftUpdatedAt);
    } finally {
      setBusy(false);
    }
  }

  async function stopTask(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.interrupt(threadId, workspaceSummary.currentTurnId ?? undefined);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось остановить задачу"),
      );
    } finally {
      setBusy(false);
    }
  }

  function submitPreparingSession(
    activeProject: Project,
    intent: ComposerSubmitIntent,
  ): Promise<void> {
    if (preparationOperationRef.current) return preparationOperationRef.current;
    const operation = performPreparingSessionSubmission(activeProject, intent);
    preparationOperationRef.current = operation;
    trackPreparationOperation(operation);
    void operation
      .finally(() => {
        if (preparationOperationRef.current === operation) preparationOperationRef.current = null;
      })
      .catch(() => undefined);
    return operation;
  }

  async function performPreparingSessionSubmission(
    activeProject: Project,
    intent: ComposerSubmitIntent,
  ): Promise<void> {
    const generation = preparationGenerationRef.current;
    assertPreparationGeneration(generation);
    if (preparationClaimedForSubmitRef.current) {
      setError(t("Это сообщение уже отправлено"));
      return;
    }
    const recoveredSubmission = preparationRef.current.submission;
    const submittedDraft = structuredClone(
      recoveredSubmission?.draft ?? preparationRef.current.value,
    );
    const submittedInput =
      recoveredSubmission?.input ??
      formatAnnotatedMessage(submittedDraft.input, submittedDraft.annotations, language);
    if (
      (!submittedInput.trim() &&
        !submittedDraft.images.length &&
        !submittedDraft.files?.length &&
        !submittedDraft.pasteBlocks?.length &&
        !pendingAttachmentScopesRef.current.has(attachmentScopeRef.current)) ||
      (submittedDraft.goalMode && !submittedDraft.input.trim())
    ) {
      return;
    }
    const clientMessageId = recoveredSubmission?.id ?? createClientMessageId();
    let messageClaimKey = claimSubmittedMessage(
      {
        text: submittedInput,
        ...pastedText(trimPastedMessage(submittedDraft.input, submittedDraft)),
        images: submittedDraft.images.map((image) => image.url),
        files: submittedDraft.files ?? [],
        goal: submittedDraft.goalMode,
      },
      clientMessageId,
    );
    if (!messageClaimKey) return;
    if (preparationSendRetryRef.current !== null) {
      window.clearTimeout(preparationSendRetryRef.current);
      preparationSendRetryRef.current = null;
    }
    if (preparationDraftTimerRef.current !== null) {
      window.clearTimeout(preparationDraftTimerRef.current);
      preparationDraftTimerRef.current = null;
    }
    earlySubmitRef.current = true;
    preparationClaimedForSubmitRef.current = true;
    projectSubmissionSentRef.current = false;
    projectSubmissionAcceptedRef.current = false;
    sentProjectDraftUpdatedAtRef.current = undefined;
    staleProjectDraftRef.current = null;
    for (const supersede of inFlightProjectDraftSupersedersRef.current) supersede();
    setBusy(true);
    setError(null);
    const submittedAttachmentScope = attachmentScopeRef.current;
    attachmentScopeRef.current += 1;
    setAttachmentScope(attachmentScopeRef.current);
    const hasPendingAttachments = pendingAttachmentScopesRef.current.has(submittedAttachmentScope);
    earlySubmissionRef.current = {
      id: clientMessageId,
      intent,
      input: submittedInput,
      attachmentScope: submittedAttachmentScope,
      claimedRevision: preparationRef.current.revision,
      originalDraft: structuredClone(submittedDraft),
      draft: submittedDraft,
      editRevision:
        recoveredSubmission &&
        JSON.stringify(submittedDraft) !== JSON.stringify(preparationRef.current.value)
          ? -1
          : composerEditRevisionRef.current,
      staged: recoveredSubmission?.staged || !hasPendingAttachments,
      composerCleared: recoveredSubmission?.staged === true,
    };
    preparationRef.current.submission = {
      id: clientMessageId,
      intent,
      input: submittedInput,
      draft: submittedDraft,
      ...(recoveredSubmission?.staged ? { staged: true } : {}),
    };
    // Persist the submission locally right away without awaiting network PUT /projects/:id/draft.
    const initialLocalSave = enqueuePreparationLocalSave(snapshotPreparation());

    let activatedThreadId: string | null = null;
    let accepted = false;
    let deliveryCommitted = false;
    let stagedInPreparation = recoveredSubmission?.staged === true;
    try {
      const submission = earlySubmissionRef.current;
      let completeDraft: UpdateThreadDraftRequest;
      let completeInput: string;
      let staged: boolean;
      if (hasPendingAttachments) {
        await initialLocalSave;
        await waitForPendingAttachments(submittedAttachmentScope);
        assertPreparationGeneration(generation);
        completeDraft = structuredClone(submission?.draft ?? submittedDraft);
        completeInput = submission?.input ?? submittedInput;
        preparationRef.current.submission = {
          id: clientMessageId,
          intent,
          input: completeInput,
          draft: completeDraft,
        };
        if (submission) submission.staged = true;
        staged = await enqueuePreparationLocalSave(snapshotPreparation());
      } else {
        staged = await initialLocalSave;
        assertPreparationGeneration(generation);
        completeDraft = structuredClone(submission?.draft ?? submittedDraft);
        completeInput = submission?.input ?? submittedInput;
        preparationRef.current.submission = {
          id: clientMessageId,
          intent,
          input: completeInput,
          draft: completeDraft,
        };
      }
      assertPreparationGeneration(generation);
      if (staged) {
        stagedInPreparation = true;
        preparationRef.current.submission.staged = true;
        setPendingOptimisticMessage({
          id: clientMessageId,
          threadId: preparationRef.current.threadId ?? "",
          text: completeInput,
          ...pastedText(trimPastedMessage(completeDraft.input, completeDraft)),
          images: completeDraft.images.map((image) => image.url),
          files: completeDraft.files ?? [],
          createdAt: Date.now(),
          destination: "queue",
          turnId: null,
        });
        if (submission && !submission.composerCleared) {
          const remaining =
            composerEditRevisionRef.current === submission.editRevision
              ? emptyComposerDraft()
              : subtractSubmittedDraft(
                  preparationRef.current.value,
                  submission.originalDraft,
                  completeDraft,
                );
          submission.composerCleared = true;
          submission.editRevision = composerEditRevisionRef.current;
          if (composerDraftHasContent(remaining)) {
            replacePreparationDraft(remaining);
            schedulePreparationDraftSave();
          } else {
            preparationRef.current.value = remaining;
            submission.claimedRevision = preparationRef.current.revision;
            commitComposerDraft({ threadId, value: remaining });
          }
        }
      } else if (submission) submission.staged = stagedInPreparation;
      let thread = await ensureCreatedThread(activeProject, generation);
      assertPreparationGeneration(generation);
      joinBoard(activeProject.id, thread, completeInput);
      thread = await applyPendingSettings(thread, generation);
      assertPreparationGeneration(generation);
      preparationRef.current = { ...preparationRef.current, thread };
      await uploadPreparationFiles(thread.id, generation);
      completeDraft = structuredClone(earlySubmissionRef.current?.draft ?? completeDraft);
      const completeIdentity: SubmittedMessageIdentity = {
        text: completeInput,
        ...pastedText(trimPastedMessage(completeDraft.input, completeDraft)),
        images: completeDraft.images.map((image) => image.url),
        files: completeDraft.files ?? [],
        goal: completeDraft.goalMode,
      };
      messageClaimKey = moveSubmittedMessageClaim(messageClaimKey, completeIdentity);
      const optimisticMessage: GoalAwareOptimisticMessage = {
        id: clientMessageId,
        threadId: thread.id,
        text: completeInput.trim(),
        ...pastedText(trimPastedMessage(completeDraft.input, completeDraft)),
        images: [...completeIdentity.images],
        files: completeDraft.files ?? [],
        goal: completeIdentity.goal,
        createdAt: Date.now(),
        destination: "queue",
        turnId: null,
      };
      assertPreparationGeneration(generation);
      const commitDelivery = () => {
        if (deliveryCommitted) return;
        deliveryCommitted = true;
        if (!preparationGenerationActive(generation)) return;
        // The URL handoff is safe only once either the outbox or the server owns the message.
        activatedThreadId = thread.id;
        dispatch({ type: "optimistic.add", message: optimisticMessage });
        if (!activateCreatedThread(thread, null, generation)) return;
        setPendingOptimisticMessage(null);
        setBusy(false);
        const claimed = earlySubmissionRef.current;
        if (claimed && !claimed.composerCleared) {
          const remaining =
            composerEditRevisionRef.current === claimed.editRevision &&
            preparationRef.current.revision === claimed.claimedRevision
              ? emptyComposerDraft()
              : subtractSubmittedDraft(
                  composerDraftRef.current.value,
                  claimed.originalDraft,
                  completeDraft,
                );
          claimed.composerCleared = true;
          claimed.editRevision = composerEditRevisionRef.current;
          if (composerDraftHasContent(remaining)) {
            replaceComposerDraft(remaining, "debounced");
          } else {
            claimed.claimedRevision = preparationRef.current.revision;
            replaceComposerDraft(emptyComposerDraft(), false);
          }
        }
      };
      // Include edits made while creation/settings were pending in the atomic
      // preparation -> outbox transfer, before the URL changes to the real thread.
      await flushPreparation();
      assertPreparationGeneration(generation);
      const projectDraftUpdatedAt = preparationRef.current.sharedDraftUpdatedAt;
      projectSubmissionSentRef.current = true;
      sentProjectDraftUpdatedAtRef.current = projectDraftUpdatedAt;
      const delivery = await sendReliable(
        thread.id,
        {
          input: completeInput,
          ...(application.supportsSteering
            ? { draftUpdatedAt: savedDraftUpdatedAtRef.current.get(thread.id) ?? null }
            : {}),
          ...pastedText(trimPastedMessage(completeDraft.input, completeDraft)),
          ...(completeDraft.images.length
            ? { images: completeDraft.images.map((image) => image.url) }
            : {}),
          ...(completeDraft.files?.length ? { files: completeDraft.files } : {}),
          ...(completeDraft.goalMode ? { goal: true } : {}),
          clientMessageId,
          ...(projectDraftUpdatedAt !== undefined
            ? {
                projectDraft: {
                  projectId: activeProject.id,
                  updatedAt: projectDraftUpdatedAt,
                },
              }
            : {}),
        },
        commitDelivery,
        {
          draft: completeDraft,
          projectId: activeProject.id,
          ...(initialNewSessionRef.current.workerId
            ? { workerId: initialNewSessionRef.current.workerId }
            : {}),
        },
      );
      commitDelivery();
      accepted = true;
      projectSubmissionAcceptedRef.current = true;
      const draftWorkerId = initialNewSessionRef.current.workerId;
      const projectScope = newSessionScopeKey(activeProject.id, draftWorkerId);
      const projectSaveKey = newSessionDraftSaveKey(api.settings, activeProject.id, draftWorkerId);
      if (projectDraftUpdatedAt !== undefined) {
        markSupersededDraftUpdatedAt(api, projectScope, projectDraftUpdatedAt);
      }
      const staleProjectDraft = takeStaleProjectDraft();
      if (staleProjectDraft && staleProjectDraft.updatedAt !== projectDraftUpdatedAt) {
        void enqueueClearStaleProjectDraft(
          activeProject.id,
          staleProjectDraft,
          projectSaveKey,
          projectScope,
        );
      }
      preparationSendAttemptsRef.current = 0;
      delete preparationRef.current.submission;
      releaseSubmittedMessageClaim(messageClaimKey);
      if (preparationGenerationRef.current !== generation) return;
      if (intent === "immediate" && delivery === "delivered") {
        try {
          await api.sendQueuedNow(thread.id, clientMessageId);
        } catch {
          setError(t("Не удалось отправить сразу — сообщение осталось в очереди"));
        }
      }
      await waitForPendingAttachments();
      const remainingDraft = structuredClone(composerDraftRef.current.value);
      const remainingEditRevision = composerEditRevisionRef.current;
      const hasNewerDraft = composerDraftHasContent(remainingDraft);
      earlySubmissionRef.current = null;
      earlySubmitRef.current = false;
      let newerDraftStored = true;
      if (hasNewerDraft) {
        newerDraftStored = await preserveAcceptedDraft(
          thread.id,
          remainingDraft,
          remainingEditRevision,
        );
      } else {
        await cleanupAcceptedDraft(thread.id, remainingEditRevision);
      }
      if (!hasNewerDraft || newerDraftStored) {
        await deletePreparationPersistence(activeProject.id);
      }
    } catch (caught) {
      if (accepted) return;
      projectSubmissionSentRef.current = false;
      sentProjectDraftUpdatedAtRef.current = undefined;
      staleProjectDraftRef.current = null;
      releaseSubmittedMessageClaim(messageClaimKey, clientMessageId);
      if (caught === PREPARATION_SUPERSEDED) return;
      await waitForPendingAttachments();
      const targetThreadId = activatedThreadId ?? preparationRef.current.threadId;
      if (activatedThreadId && deliveryCommitted) {
        dispatch({
          type: "optimistic.remove",
          threadId: activatedThreadId,
          messageId: clientMessageId,
        });
      }
      if (!stagedInPreparation) setPendingOptimisticMessage(null);
      const submission = earlySubmissionRef.current;
      const submitted = submission?.draft ?? submittedDraft;
      const current = structuredClone(composerDraftRef.current.value);
      const restore = !deliveryCommitted
        ? current
        : composerDraftHasContent(current)
          ? mergeComposerDrafts(submitted, current)
          : submitted;
      const retryable = isRetryableApiError(caught);
      if (!retryable && !stagedInPreparation) delete preparationRef.current.submission;
      else if (submission) {
        preparationRef.current.submission = {
          id: clientMessageId,
          intent,
          input: submittedInput,
          draft: structuredClone(submission.draft),
          staged: stagedInPreparation,
          deliveryError: {
            message: retryable
              ? caught instanceof ApiClientError && caught.code === "connection_failed"
                ? t("Нет связи — повторим отправку")
                : t("Сервер временно недоступен — повторим отправку")
              : caught instanceof Error
                ? caught.message
                : t("Не удалось отправить сообщение"),
            retryable,
          },
        };
      }
      if (stagedInPreparation)
        setPendingOptimisticMessage((message) =>
          message
            ? {
                ...message,
                deliveryError: preparationRef.current.submission?.deliveryError,
              }
            : null,
        );
      earlySubmissionRef.current = null;
      earlySubmitRef.current = false;
      if (!activatedThreadId) preparationClaimedForSubmitRef.current = false;
      if (activatedThreadId) {
        const restored = { threadId: activatedThreadId, value: restore };
        commitComposerDraft(restored);
        draftTouchedThreadsRef.current.add(activatedThreadId);
        const savedLocally = await preserveAcceptedDraft(activatedThreadId, restore);
        if (savedLocally) await deletePreparationPersistence(activeProject.id);
      } else {
        replacePreparationDraft(restore);
        await flushPreparation();
        if (retryable && preparationGenerationActive(generation)) {
          const attempt = preparationSendAttemptsRef.current++;
          const delay = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
          await new Promise<void>((resolve) => {
            preparationSendRetryRef.current = window.setTimeout(() => {
              preparationSendRetryRef.current = null;
              resolve();
            }, delay);
          });
          if (preparationGenerationActive(generation)) {
            await performPreparingSessionSubmission(activeProject, intent);
            return;
          }
        }
      }
      if (!targetThreadId) creationPromiseRef.current = null;
      setError(
        caught instanceof Error
          ? (localizeKnownServerText(language, caught.message) ?? caught.message)
          : t("Не удалось отправить сообщение"),
      );
    } finally {
      if (preparationAliveRef.current && preparationGenerationRef.current === generation) {
        setBusy(false);
      }
    }
  }

  async function implementPlan(targetMode: "default" | "goal" | "team") {
    const goalMode = targetMode === "goal";
    const implementationMessage =
      targetMode === "team"
        ? t("Да, реализуй этот план в режиме оркестратора")
        : goalMode
          ? t("Да, реализуй этот план в режиме цели")
          : t("Да, реализуй этот план");
    if (planAcceptanceInFlightRef.current) {
      setError(t("Это сообщение уже отправлено"));
      return;
    }
    if (planAcceptanceDisabled || planDismissalInFlightRef.current) return;
    const clientMessageId = createClientMessageId();
    const messageClaimKey = claimSubmittedMessage(
      { text: implementationMessage, images: [], files: [], goal: goalMode },
      clientMessageId,
    );
    if (!messageClaimKey) return;
    planAcceptanceInFlightRef.current = true;
    setBusy(true);
    setError(null);
    setTeamUpgradeRequired(false);
    try {
      scrollTargetMessageId.current = clientMessageId;
      await sendReliable(
        threadId,
        {
          input: implementationMessage,
          clientMessageId,
          planImplementationMode: targetMode,
          ...(goalMode ? { goal: true } : {}),
        },
        () => {
          dispatch({
            type: "optimistic.add",
            message: {
              id: clientMessageId,
              threadId,
              text: implementationMessage,
              images: [],
              ...(goalMode ? { goal: true } : {}),
              createdAt: Date.now(),
              destination: "queue",
              turnId: null,
            },
          });
        },
      );
      releaseSubmittedMessageClaim(messageClaimKey);
    } catch (caught) {
      releaseSubmittedMessageClaim(messageClaimKey, clientMessageId);
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : targetMode === "team"
            ? t("Не удалось начать реализацию плана в режиме оркестратора")
            : goalMode
              ? t("Не удалось начать реализацию плана в режиме цели")
              : t("Не удалось начать реализацию плана"),
      );
    } finally {
      planAcceptanceInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function dismissPlan() {
    if (
      planDismissalDisabled ||
      !latestPlan ||
      planDismissalInFlightRef.current ||
      planAcceptanceInFlightRef.current
    )
      return;
    planDismissalInFlightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const thread = await api.dismissPlan(threadId, {
        turnId: latestPlan.turn.id,
        observedUpdatedAt: summary!.updatedAt,
      });
      dispatch({ type: "thread", thread });
    } catch (caught) {
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось отказаться от плана"),
      );
    } finally {
      planDismissalInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function sendQueuedNow(messageId: string): Promise<boolean> {
    if (inputUnavailable || settingsBusy) return false;
    const targetThreadId = threadId;
    const queuedDismissedAttentionIds =
      application.supportsSteering &&
      !hasBlockingApprovalAttention(state.snapshot?.attention, targetThreadId)
        ? blockingUserInputAttentionIds(state.snapshot?.attention, targetThreadId)
        : [];
    setQueueAction({ messageId, kind: "send" });
    setError(null);
    if (queuedDismissedAttentionIds.length > 0) {
      updateSteeringAttentionDismissals((current) => [
        ...current.filter((entry) => entry.messageId !== messageId),
        {
          threadId: targetThreadId,
          messageId,
          attentionIds: queuedDismissedAttentionIds,
          status: "inFlight",
          tracksOptimistic: false,
        },
      ]);
    }
    try {
      const editRevision = composerEditRevisionRef.current;
      const message = queuedMessages.find((item) => item.id === messageId);
      const retryUnconfirmed = message?.status === "dispatching" && Boolean(message.deliveryError);
      const result = await (retryUnconfirmed
        ? api.sendQueuedNow(targetThreadId, messageId, true)
        : api.sendQueuedNow(targetThreadId, messageId));
      if (queuedDismissedAttentionIds.length > 0) {
        const latestState = latestStateRef.current;
        updateSteeringAttentionDismissals((current) =>
          current.map((entry) =>
            entry.messageId === messageId
              ? {
                  ...entry,
                  status: "delivered",
                  deliveredAtSnapshotEpoch: latestState.snapshotEpoch,
                  deliveredAtDetailSequence:
                    latestState.details[targetThreadId]?.version?.sequence ?? null,
                }
              : entry,
          ),
        );
      }
      if (result?.thread && result.thread.id !== targetThreadId) {
        dispatch({ type: "thread", thread: result.thread });
        if (preparationAliveRef.current && activeThreadIdRef.current === targetThreadId) {
          const currentDraft = currentComposerDraft();
          if (
            composerEditRevisionRef.current !== editRevision ||
            (pendingDraftsRef.current.has(targetThreadId) && composerDraftHasContent(currentDraft))
          ) {
            persistDraftAfterAcceptedSend(result.thread.id, structuredClone(currentDraft));
          }
          navigate(`/threads/${encodeURIComponent(result.thread.id)}`, {
            state: { focusComposer: true },
          });
        }
      }
      return true;
    } catch (caught) {
      if (queuedDismissedAttentionIds.length > 0) {
        updateSteeringAttentionDismissals((current) =>
          current.filter((entry) => entry.messageId !== messageId),
        );
      }
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось отправить сообщение"),
      );
      return false;
    } finally {
      setQueueAction(null);
    }
  }

  async function updateQueued(
    messageId: string,
    value: string,
    pastes?: PastedText,
  ): Promise<boolean> {
    setQueueAction({ messageId, kind: "update" });
    setError(null);
    try {
      await api.updateQueued(threadId, messageId, { input: value, ...pastes });
      return true;
    } catch (caught) {
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось изменить сообщение в очереди"),
      );
      return false;
    } finally {
      setQueueAction(null);
    }
  }

  async function deleteQueued(messageId: string): Promise<boolean> {
    setQueueAction({ messageId, kind: "delete" });
    setError(null);
    try {
      await api.deleteQueued(threadId, messageId);
      await forgetReliableMessage(threadId, messageId);
      return true;
    } catch (caught) {
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось удалить сообщение из очереди"),
      );
      return false;
    } finally {
      setQueueAction(null);
    }
  }

  async function finishThread() {
    setFinishing(true);
    setError(null);
    try {
      await api.markRead(threadId, { observedUpdatedAt: summary!.updatedAt });
    } catch (caught) {
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось закончить сессию"),
      );
    } finally {
      setFinishing(false);
    }
  }

  async function forceRefreshSession() {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    try {
      await forceRefreshDetail(threadId);
      if (application.capabilities.gitChanges && inspectorOpen) await loadGitChanges();
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.status === 404) {
        setThreadMissing(true);
      } else {
        setError(
          caught instanceof Error
            ? localizeKnownServerText(language, caught.message)
            : t("Не удалось обновить сессию"),
        );
      }
    } finally {
      setRefreshing(false);
    }
  }

  async function toggleBrowserAccess() {
    if (
      browserUpdating ||
      !summary ||
      summary.currentTurnId ||
      summary.state === "running" ||
      summary.state === "queued" ||
      summary.state === "needsAttention"
    ) {
      return;
    }
    setBrowserUpdating(true);
    setError(null);
    try {
      const thread = await api.updateThread(threadId, {
        browserEnabled: summary.browserStatus === "disabled",
      });
      dispatch({ type: "thread", thread });
    } catch (caught) {
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось изменить доступ браузера"),
      );
    } finally {
      setBrowserUpdating(false);
    }
  }

  async function togglePin(menu: HTMLDetailsElement | null) {
    if (pinUpdating || !summary) return;
    setPinUpdating(true);
    setError(null);
    try {
      const thread = await api.updateThread(threadId, { pinned: !summary.pinned });
      dispatch({ type: "thread", thread });
      menu?.removeAttribute("open");
    } catch (caught) {
      setError(
        caught instanceof Error
          ? (localizeKnownServerText(language, caught.message) ?? caught.message)
          : t("Не удалось изменить закрепление сессии"),
      );
    } finally {
      setPinUpdating(false);
    }
  }
  const toggleArchive = () => void api.archive(threadId, !summary!.archived);

  async function compactContext() {
    if (compactRequested) return;
    setCompactRequested(true);
    setError(null);
    try {
      await api.compact(threadId);
    } catch (caught) {
      setCompactRequested(false);
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось сжать контекст"),
      );
    }
  }

  async function updateSettings(patch: UpdateThreadSettingsRequest) {
    patch = clientSessionSettingsPatch(patch);
    if (Object.keys(patch).length === 0) return;
    const preparing = preparationRef.current.active;
    const currentSettings = preparing ? pendingSettingsRef.current : workspaceSummary.settings;
    patch = resolveEndpointOnModelChange(
      patch,
      currentSettings.model,
      currentSettings.openRouterEndpoint,
      state.snapshot?.taskDefaults?.openRouterEndpoint,
    );
    if (preparing) {
      const next = applySessionSettingsPatch(pendingSettingsRef.current, patch);
      for (const key of [
        "collaborationMode",
        "model",
        "openRouterEndpoint",
        "reasoningEffort",
        "serviceTier",
        "personality",
      ] as const) {
        if (patch[key] !== undefined) pendingSettingsTouchedRef.current.add(key);
      }
      pendingSettingsRef.current = next;
      pendingSettingsRevisionRef.current += 1;
      preparationRef.current = { ...preparationRef.current, settings: next };
      setPendingSettings(next);
      if (initialNewSessionRef.current.workerId) schedulePreparationDraftSave();
      return;
    }
    setSettingsBusy(true);
    setError(null);
    setTeamUpgradeRequired(false);
    try {
      const thread = await api.updateThreadSettings(threadId, patch);
      dispatch({ type: "thread", thread });
      if (patch.collaborationMode !== undefined && patch.collaborationMode !== "default") {
        setGoalMode(false);
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "";
      if (patch.collaborationMode === "team" && message.includes("managed Team tools")) {
        setTeamUpgradeRequired(true);
      }
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось изменить настройки"),
      );
    } finally {
      setSettingsBusy(false);
    }
  }

  async function createManagedTeamSession() {
    if (!project) return;
    setSettingsBusy(true);
    setError(null);
    try {
      const created = await api.createProjectThread(project.id, `team-upgrade:${threadId}`);
      dispatch({ type: "thread", thread: created.thread });
      const configured = await api.updateThreadSettings(created.thread.id, {
        collaborationMode: "team",
      });
      dispatch({ type: "thread", thread: configured });
      setTeamUpgradeRequired(false);
      navigate(`/threads/${encodeURIComponent(configured.id)}`, {
        state: { focusComposer: true },
      });
    } catch (caught) {
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось создать Team-сессию"),
      );
    } finally {
      setSettingsBusy(false);
    }
  }

  async function updateGoal(patch: UpdateThreadGoalRequest) {
    setGoalBusy(true);
    setError(null);
    try {
      const updated = await api.updateGoal(threadId, patch);
      dispatch({ type: "goal", threadId, goal: updated });
    } catch (caught) {
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось изменить цель"),
      );
    } finally {
      setGoalBusy(false);
    }
  }

  async function clearGoal() {
    setGoalBusy(true);
    setError(null);
    try {
      await api.clearGoal(threadId);
      dispatch({ type: "goal", threadId, goal: null });
    } catch (caught) {
      setError(
        caught instanceof Error
          ? localizeKnownServerText(language, caught.message)
          : t("Не удалось очистить цель"),
      );
    } finally {
      setGoalBusy(false);
    }
  }

  useLayoutEffect(() => {
    annotationActionsRef.current = {
      create: createAnnotation,
      update: updateAnnotation,
      delete: deleteAnnotation,
    };
  });

  if (
    initialNewSessionRef.current.active &&
    (newSessionRejected || (newSessionHydrated && !newSessionProject))
  ) {
    return <Navigate to="/" replace />;
  }
  if (preparationRef.current.active && !newSessionHydrated)
    return (
      <div className="center-state" role="status">
        {error ? (
          <>
            <p>{error}</p>
            <button
              type="button"
              onClick={() => {
                setError(null);
                setPreparationRetry((value) => value + 1);
              }}
            >
              {t("Повторить")}
            </button>
          </>
        ) : (
          <p className="working-text">{t("Загрузка…")}</p>
        )}
      </div>
    );
  if (preparationRef.current.active && !newSessionAdmitted) return null;
  if (!summary && !preparationRef.current.active && !preparationRef.current.thread)
    return (
      <div className="center-state">
        {threadMissing || detailLoadError ? (
          <>
            <h2>
              {threadMissing ? t("Задача не найдена") : t("Не удалось загрузить историю сессии")}
            </h2>
            <button type="button" onClick={() => setDetailRetry((value) => value + 1)}>
              {t("Повторить загрузку истории")}
            </button>
          </>
        ) : (
          <>
            <div className="spinner" />
            <p className="working-text">{t("Получаем состояние Codex…")}</p>
          </>
        )}
        {optimisticMessages.map((message) => (
          <article className="message userMessage" key={message.id}>
            <PasteBlocks blocks={message.pasteBlocks} />
            <PastedMarkdown text={message.text} inlinePastes={message.inlinePastes} />
            {message.deliveryError && (
              <p role="status">
                {localizeKnownServerText(language, message.deliveryError.message)}
              </p>
            )}
            <MessageImages images={message.images} />
            <MessageFiles files={message.files ?? []} />
            <button
              type="button"
              onClick={() => void copyText(copyPastedMessage(message.text, message))}
            >
              {t("Скопировать сообщение")}
            </button>
          </article>
        ))}
        {input && <textarea aria-label={t("Сообщение для Codex")} value={input} readOnly />}
        <MessageImages images={images.map((image) => image.url)} />
        <MessageFiles files={files} />
      </div>
    );

  // The board opens on this session's card when the session belongs to a task.
  const boardPath =
    project && application.supportsKanban
      ? `/projects/${encodeURIComponent(project.id)}/kanban${
          summary ? `?thread=${encodeURIComponent(threadId)}` : ""
        }`
      : null;
  function togglePickedWorker(worker: WorkerProfile): void {
    if (!preparationRef.current.active || initialNewSessionRef.current.workerId) return;
    if (
      pendingOptimisticMessage !== null ||
      preparingVoiceSubmission ||
      preparationRef.current.submission ||
      preparationRef.current.threadId ||
      createdThreadId
    ) {
      return;
    }
    const nextWorker = pickedWorker?.id === worker.id ? null : worker;
    const baseSettings = clientSessionSettings(
      initialSessionSettings(
        state.snapshot?.defaultReasoningEffort,
        state.snapshot?.models ?? [],
        state.snapshot?.taskDefaults,
      ),
    );
    const nextSettings = mergePendingWorkerSettings(
      baseSettings,
      pendingSettingsRef.current,
      nextWorker?.settings[application.provider],
      pendingSettingsTouchedRef.current,
    );
    pendingSettingsRef.current = nextSettings;
    preparationRef.current = {
      ...preparationRef.current,
      workerId: nextWorker?.id,
      workerSession: nextWorker
        ? {
            workerId: nextWorker.id,
            name: nextWorker.name,
            projectKey: nextWorker.projectKey,
          }
        : undefined,
      settings: nextSettings,
    };
    setPickedWorker(nextWorker);
    setPendingSettings(nextSettings);
  }

  function preserveWorkerChipFocus(event: ReactMouseEvent<HTMLButtonElement>): void {
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement && active.closest(".composer-box")) {
      event.preventDefault();
    }
  }

  function revealWorkerChip(button: HTMLButtonElement, immediate = false): void {
    const container = workerPickerEl;
    if (!container) return;
    const applyScroll = () => {
      const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
      if (maxScroll <= 1) return;
      const containerRect = container.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      if (containerRect.width <= 0 || buttonRect.width <= 0) return;
      const compact = isCompactWorkerPickerViewport();
      const fadeSize = Math.min(compact ? 24 : 32, container.clientWidth / 2);
      // Safe inset clears both the edge fade and the focus-visible outline.
      const safeInset = fadeSize + 10;
      const currentLeft = container.scrollLeft;
      const itemLeft = currentLeft + (buttonRect.left - containerRect.left);
      const itemRight = itemLeft + buttonRect.width;
      const visibleLeft = currentLeft + (currentLeft > 1 ? safeInset : 0);
      const visibleRight =
        currentLeft + container.clientWidth - (maxScroll - currentLeft > 1 ? safeInset : 0);

      let target = currentLeft;
      if (itemLeft < visibleLeft) {
        target = Math.max(0, itemLeft - safeInset);
      } else if (itemRight > visibleRight) {
        target = Math.min(maxScroll, itemRight - container.clientWidth + safeInset);
      }
      if (Math.abs(target - currentLeft) < 0.5) return;
      const reduceMotion =
        immediate ||
        (typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches);
      if (reduceMotion || typeof container.scrollTo !== "function") {
        container.scrollLeft = target;
        syncWorkerPickerFades(container);
      } else {
        container.scrollTo({ left: target, behavior: "smooth" });
      }
    };
    applyScroll();
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      if (workerPickerRevealFrameRef.current !== null) {
        window.cancelAnimationFrame(workerPickerRevealFrameRef.current);
      }
      workerPickerRevealFrameRef.current = window.requestAnimationFrame(() => {
        workerPickerRevealFrameRef.current = null;
        applyScroll();
      });
    }
  }

  const workspaceSummary =
    summary ??
    preparationRef.current.thread ??
    pendingThreadSummary(newSessionProject!, pendingSettings);
  const preparingWorkerId = preparationRef.current.active
    ? (pickedWorker?.id ?? recoveredWorkerSession?.workerId ?? preparationRef.current.workerId)
    : undefined;
  const workerSession =
    workspaceSummary.workerSession ??
    (preparingWorkerId
      ? pickedWorker && pickedWorker.id === preparingWorkerId
        ? {
            workerId: pickedWorker.id,
            name: pickedWorker.name,
            projectKey: pickedWorker.projectKey,
          }
        : recoveredWorkerSession && recoveredWorkerSession.workerId === preparingWorkerId
          ? recoveredWorkerSession
          : (initialNewSessionRef.current.worker ?? {
              workerId: preparingWorkerId,
              name: preparingWorkerId,
            })
      : undefined);
  const architectSession = workerSession?.workerId === WORKER_ARCHITECT_ID;
  const workerName = architectSession ? t("Архитектор") : workerSession?.name;
  const scheduledRun = workspaceSummary.scheduledRun;
  const waitingForUserInput = Boolean(
    workspaceSummary.currentTurnId &&
    attention.some(
      (request) =>
        request.turnId === workspaceSummary.currentTurnId &&
        request.kind === "userInput" &&
        request.isBlocking !== false,
    ),
  );
  const emptyCreatedWorkspace =
    createdInWorkspaceRef.current === threadId &&
    (detail?.turns.length ?? 0) === 0 &&
    (detail?.queuedMessages.length ?? 0) === 0 &&
    optimisticMessages.length === 0;
  const showEmptySessionHero =
    pendingOptimisticMessage === null &&
    !autoVoiceProgress &&
    (preparationRef.current.active || emptyCreatedWorkspace);
  const showNewSessionChrome = preparationRef.current.active || showEmptySessionHero;
  const latestPlanHasAnnotations = Boolean(
    latestPlan && annotations.some((annotation) => annotation.messageId === latestPlan.item.id),
  );
  const planActionsDisabled =
    busy ||
    settingsBusy ||
    !latestPlan?.ready ||
    Boolean(workspaceSummary.currentTurnId) ||
    workspaceSummary.state === "running" ||
    attention.length > 0 ||
    optimisticMessages.length > 0 ||
    workspaceSummary.queuedMessageCount > 0 ||
    (detail?.queuedMessages.some((message) => message.deliveryMode !== "steer") ?? false);
  const planAcceptanceDisabled = planActionsDisabled || latestPlanHasAnnotations;
  const planDismissalDisabled = planActionsDisabled || !workspaceSummary.awaitingPlanResponse;
  const planNotice = attention.length
    ? attention.every((request) => request.kind === "userInput")
      ? t("Сначала ответьте на вопросы агента")
      : t("Сначала обработайте запросы, требующие внимания")
    : latestPlan && !workspaceSummary.currentTurnId && latestPlan.turn.status !== "inProgress"
      ? latestPlan.needsUpdate
        ? t("План ещё не обновлён после уточнений")
        : !latestPlan.ready
          ? t("План не завершён")
          : null
      : null;
  const planAcceptanceTitle = latestPlanHasAnnotations
    ? t("Сначала отправьте или удалите аннотации к плану")
    : (planNotice ?? undefined);
  const browserSwitchLocked =
    Boolean(workspaceSummary.currentTurnId) ||
    workspaceSummary.state === "running" ||
    workspaceSummary.state === "queued" ||
    workspaceSummary.state === "needsAttention";
  const browserEnabled = workspaceSummary.browserStatus !== "disabled";
  const browserSwitchLabel = browserEnabled ? t("Выключить браузер") : t("Включить браузер");
  const browserSwitchTitle = browserSwitchLocked
    ? t("Дождитесь завершения текущего хода, чтобы изменить доступ браузера")
    : browserUpdating
      ? t("Изменяем доступ браузера…")
      : browserSwitchLabel;
  const canUseBackgroundVoice = !preparationRef.current.active;
  const backgroundVoiceMode = resolveVoiceTranscriptionMode(
    currentTurnIdRef.current,
    workspaceSummary.state === "running",
  );
  const capturedBackgroundVoiceContext: VoiceRecordingContext | null = canUseBackgroundVoice
    ? {
        draft: currentComposerDraft(),
        draftUpdatedAt: savedDraftUpdatedAtRef.current.has(threadId)
          ? savedDraftUpdatedAtRef.current.get(threadId)!
          : (state.details[threadId]?.draft?.updatedAt ?? null),
        mode: backgroundVoiceMode,
      }
    : null;
  const pendingVoiceRecordingError = pendingVoiceRecordingErrors[threadId] ?? null;
  const pendingVoiceRetryStatus = pendingVoiceRecordingRetrying[threadId] ?? null;
  const isAutoRetryingVoiceRecording =
    canUseBackgroundVoice &&
    hasPendingVoiceRecording &&
    pendingVoiceRetryStatus !== null &&
    !voiceRecoveryError &&
    !pendingVoiceRecordingError;
  const hasManualRecoverableVoiceRecording =
    canUseBackgroundVoice && hasPendingVoiceRecording && !isAutoRetryingVoiceRecording;

  async function retryRecoveredVoiceRecording(): Promise<void> {
    const targetThreadId = threadId;
    if (
      !canUseBackgroundVoice ||
      !targetThreadId ||
      voiceRecoveryPendingThreads[targetThreadId] ||
      voiceDiscardPendingThreads[targetThreadId]
    ) {
      return;
    }
    const retryMode = backgroundVoiceMode;
    const voiceDismissedAttentionIds =
      application.supportsSteering &&
      retryMode !== "draft" &&
      !hasBlockingApprovalAttention(state.snapshot?.attention, targetThreadId)
        ? blockingUserInputAttentionIds(state.snapshot?.attention, targetThreadId)
        : [];
    const retryUploadId = `retry:${Date.now()}`;
    if (draftTimerRef.current?.threadId === targetThreadId) {
      window.clearTimeout(draftTimerRef.current.timer);
      draftTimerRef.current = null;
    }
    activeVoiceUploadThreadsRef.current.add(targetThreadId);
    if (voiceDismissedAttentionIds.length > 0) {
      updateVoiceAttentionDismissals((current) => ({
        ...current,
        [targetThreadId]: {
          uploadId: retryUploadId,
          jobId: null,
          previousVoiceRemovalJobId:
            latestStateRef.current.voiceRemovals?.[targetThreadId]?.jobId ?? null,
          previousPendingError: pendingVoiceRecordingErrors[targetThreadId] ?? null,
          attentionIds: voiceDismissedAttentionIds,
          uploading: true,
          awaitingJob: false,
        },
      }));
    }
    setVoiceRecoveryPendingThreads((current) => ({ ...current, [targetThreadId]: true }));
    if (activeThreadIdRef.current === targetThreadId) setError(null);
    setVoiceRecoveryErrors((current) => {
      if (!(targetThreadId in current)) return current;
      const next = { ...current };
      delete next[targetThreadId];
      return next;
    });
    try {
      await draftSaveChainRef.current.catch(() => undefined);
      const draft = structuredClone(currentComposerDraft(targetThreadId));
      const draftUpdatedAt = savedDraftUpdatedAtRef.current.has(targetThreadId)
        ? savedDraftUpdatedAtRef.current.get(targetThreadId)!
        : (latestStateRef.current.details[targetThreadId]?.draft?.updatedAt ?? null);
      await retryPendingVoiceRecording({
        threadId: targetThreadId,
        mode: retryMode,
        draft,
        draftUpdatedAt,
      });
      if (voiceDismissedAttentionIds.length > 0) {
        updateVoiceAttentionDismissals((current) => {
          const existing = current[targetThreadId];
          if (!existing || existing.uploadId !== retryUploadId) return current;
          return {
            ...current,
            [targetThreadId]: {
              ...existing,
              uploading: false,
              awaitingJob: true,
              previousPendingError: null,
            },
          };
        });
      }
    } catch (caught) {
      if (voiceDismissedAttentionIds.length > 0) {
        updateVoiceAttentionDismissals((current) => {
          if (current[targetThreadId]?.uploadId !== retryUploadId) return current;
          const next = { ...current };
          delete next[targetThreadId];
          return next;
        });
      }
      if (!isRetryableVoiceRecoveryError(caught)) {
        const message =
          caught instanceof Error && caught.message.trim()
            ? caught.message
            : "Не удалось отправить запись на сервер";
        setVoiceRecoveryErrors((current) => ({ ...current, [targetThreadId]: message }));
      }
    } finally {
      activeVoiceUploadThreadsRef.current.delete(targetThreadId);
      setVoiceRecoveryPendingThreads((current) => {
        if (!(targetThreadId in current)) return current;
        const next = { ...current };
        delete next[targetThreadId];
        return next;
      });
    }
  }

  async function discardRecoveredVoiceRecording(): Promise<void> {
    const targetThreadId = threadId;
    if (
      !canUseBackgroundVoice ||
      !targetThreadId ||
      voiceRecoveryPendingThreads[targetThreadId] ||
      voiceDiscardPendingThreads[targetThreadId]
    ) {
      return;
    }
    setVoiceDiscardPendingThreads((current) => ({ ...current, [targetThreadId]: true }));
    if (activeThreadIdRef.current === targetThreadId) setError(null);
    setVoiceRecoveryErrors((current) => {
      if (!(targetThreadId in current)) return current;
      const next = { ...current };
      delete next[targetThreadId];
      return next;
    });
    try {
      await discardPendingVoiceRecording(targetThreadId);
      updateVoiceAttentionDismissals((current) => {
        if (!current[targetThreadId]) return current;
        const next = { ...current };
        delete next[targetThreadId];
        return next;
      });
    } catch (caught) {
      const message =
        caught instanceof Error && caught.message.trim()
          ? caught.message
          : "Не удалось удалить сохранённую запись";
      setVoiceRecoveryErrors((current) => ({ ...current, [targetThreadId]: message }));
    } finally {
      setVoiceDiscardPendingThreads((current) => {
        if (!(targetThreadId in current)) return current;
        const next = { ...current };
        delete next[targetThreadId];
        return next;
      });
    }
  }

  function renderWorkerReply(text: string) {
    return (
      <MarkdownContent
        text={text}
        cwd={workspaceSummary.cwd}
        onDownload={downloadFile}
        onOpenArtifact={openLinkedArtifact}
        onLoadImage={loadLocalImage}
      />
    );
  }

  return (
    <div className="thread-workspace">
      <div className="conversation-pane" ref={conversationPaneRef}>
        <WorkspaceHeader
          focusTitle={(location.state as { focusThreadTitle?: boolean } | null)?.focusThreadTitle}
          title={
            showNewSessionChrome
              ? t("Новая задача")
              : (localizeKnownServerText(language, workspaceSummary.title) ??
                workspaceSummary.title)
          }
          subtitle={
            <span className="workspace-subtitle-row">
              {workerSession && (
                <span className="workspace-worker">
                  <span className="sr-only">{t("Сессия работника")}</span>
                  {workerSession.workerId ? (
                    <WorkerAvatar
                      id={workerSession.workerId}
                      projectKey={architectSession ? null : workerSession.projectKey}
                    />
                  ) : (
                    <WorkerIcon />
                  )}
                  <span className="workspace-worker-name" title={workerName}>
                    {workerName}
                  </span>
                </span>
              )}
              {scheduledRun && (
                <Link
                  className="workspace-schedule-link"
                  to={`/schedules?task=${encodeURIComponent(scheduledRun.scheduleId)}`}
                  title={t("Задача по расписанию: {{name}}", { name: scheduledRun.scheduleName })}
                  aria-label={t("Задача по расписанию: {{name}}", {
                    name: scheduledRun.scheduleName,
                  })}
                >
                  <ScheduleIcon />
                  <span className="workspace-schedule-name">{scheduledRun.scheduleName}</span>
                </Link>
              )}
              <span className="workspace-context">
                {project?.displayName ?? workspaceSummary.cwd}
              </span>
              {forkedFromId && (
                <>
                  <span aria-hidden="true" className="workspace-meta-separator">
                    ·
                  </span>
                  {forkParentSummary ? (
                    <Link
                      className="fork-parent-link"
                      to={`/threads/${encodeURIComponent(forkedFromId)}`}
                    >
                      <GitBranchIcon />
                      <span>
                        {t("Ответвление от {{title}}", {
                          title:
                            localizeKnownServerText(language, forkParentSummary.title) ??
                            forkParentSummary.title,
                        })}
                      </span>
                    </Link>
                  ) : (
                    <span className="fork-parent-unavailable">
                      <GitBranchIcon />
                      <span>{t("Ответвление · Родитель недоступен")}</span>
                    </span>
                  )}
                </>
              )}
            </span>
          }
          onOpenNavigation={onOpenNavigation}
          onToggleInspector={() => {
            setArtifactViewer(null);
            setInspectorOpen((value) => !value);
          }}
          actions={
            showNewSessionChrome ? undefined : (
              <>
                {forkChildren.length + pendingForkOperations.length > 0 && (
                  <details
                    className="thread-action-menu fork-children-menu"
                    data-dismiss-on-outside-click
                    ref={forkChildrenMenuRef}
                    onKeyDown={(event) => {
                      if (event.key !== "Escape" || !event.currentTarget.open) return;
                      event.preventDefault();
                      event.stopPropagation();
                      event.currentTarget.open = false;
                      event.currentTarget.querySelector("summary")?.focus();
                    }}
                  >
                    <summary
                      aria-label={t("Показать ответвления: {{count}}", {
                        count: forkChildren.length + pendingForkOperations.length,
                      })}
                      className="icon-button fork-children-trigger"
                    >
                      <GitBranchIcon />
                      <span aria-hidden="true">
                        {forkChildren.length + pendingForkOperations.length}
                      </span>
                    </summary>
                    <div className="fork-children-popover">
                      <strong>{t("Ответвления")}</strong>
                      <div className="fork-children-list">
                        {pendingForkOperations.map((operation) => {
                          const title =
                            operation.title.trim() ||
                            t("Ответвление от {{title}}", {
                              title:
                                localizeKnownServerText(language, workspaceSummary.title) ??
                                workspaceSummary.title,
                            });
                          const status =
                            operation.status === "preparing"
                              ? t("Готовим ветку")
                              : operation.status === "reconciling"
                                ? t("Сверяем контекст")
                                : t("Создание остановлено");
                          return (
                            <Link
                              className={`fork-child-link fork-operation-child ${operation.status}`}
                              key={operation.id}
                              onClick={() => forkChildrenMenuRef.current?.removeAttribute("open")}
                              state={{ forkOperation: operation, focusComposer: true }}
                              to={`/fork-operations/${encodeURIComponent(operation.id)}`}
                            >
                              {operation.status === "failed" ? (
                                <span className="fork-operation-failed" aria-hidden="true">
                                  !
                                </span>
                              ) : (
                                <span className="spinner small" aria-hidden="true" />
                              )}
                              <span className="fork-operation-child-copy">
                                <span className="fork-child-title">{title}</span>
                                <small
                                  className={
                                    operation.status === "failed" ? undefined : "working-text"
                                  }
                                >
                                  {status}
                                </small>
                              </span>
                            </Link>
                          );
                        })}
                        {forkChildren.map((child) => {
                          const childTitle =
                            localizeKnownServerText(language, child.title) ?? child.title;
                          const stateLabel = forkChildStateLabel(child.state, t);
                          return (
                            <Link
                              className={`fork-child-link${child.archived ? " archived" : ""}`}
                              key={child.id}
                              onClick={() => forkChildrenMenuRef.current?.removeAttribute("open")}
                              state={{ focusComposer: true }}
                              to={`/threads/${encodeURIComponent(child.id)}`}
                            >
                              <span
                                aria-label={t("Состояние: {{state}}", { state: stateLabel })}
                                className={threadStatusClasses(child)}
                                role="img"
                                title={stateLabel}
                              />
                              <span className="fork-child-title">{childTitle}</span>
                              {child.archived && (
                                <span className="fork-child-archived">{t("Архив")}</span>
                              )}
                            </Link>
                          );
                        })}
                      </div>
                    </div>
                  </details>
                )}
                {boardPath && !isSubagent && (
                  <button
                    aria-label={t("Доска задач")}
                    className="icon-button"
                    onClick={() => navigate(boardPath)}
                    type="button"
                  >
                    <KanbanIcon />
                  </button>
                )}
                {application.capabilities.browserIntegration &&
                  !isSubagent &&
                  !workspaceSummary.archived && (
                    <button
                      aria-busy={browserUpdating || undefined}
                      aria-label={browserSwitchLabel}
                      aria-pressed={browserEnabled}
                      className={`icon-button browser-session-status browser-session-status-${workspaceSummary.browserStatus}`}
                      disabled={browserUpdating || browserSwitchLocked}
                      onClick={() => void toggleBrowserAccess()}
                      title={browserSwitchTitle}
                      type="button"
                    >
                      <BrowserIcon />
                    </button>
                  )}
                {!isSubagent && (
                  <details className="thread-action-menu" data-dismiss-on-outside-click>
                    <summary className="icon-button" aria-label={t("Действия с задачей")}>
                      <MoreIcon />
                    </summary>
                    <div className="action-menu-popover">
                      <SessionReferenceCopy key={threadId} api={api} threadId={threadId} />
                      {boardPath && (
                        <button
                          onClick={(event) => {
                            event.currentTarget.closest("details")?.removeAttribute("open");
                            navigate(boardPath);
                          }}
                        >
                          <KanbanIcon /> {t("Доска задач")}
                        </button>
                      )}
                      <button
                        onClick={(event) => void togglePin(event.currentTarget.closest("details"))}
                        disabled={pinUpdating}
                        aria-busy={pinUpdating}
                        aria-pressed={workspaceSummary.pinned}
                      >
                        <PinIcon /> {workspaceSummary.pinned ? t("Открепить") : t("Закрепить")}
                      </button>
                      <button onClick={() => setRenaming(true)}>
                        <PencilIcon /> {t("Переименовать")}
                      </button>
                      <button onClick={toggleArchive}>
                        <ArchiveIcon />{" "}
                        {workspaceSummary.archived ? t("Вернуть из архива") : t("Архивировать")}
                      </button>
                    </div>
                  </details>
                )}
                <button
                  className={`icon-button session-refresh${refreshing ? " refreshing" : ""}`}
                  aria-label={
                    refreshing
                      ? t("Обновляем состояние сессии")
                      : t("Принудительно обновить сессию")
                  }
                  disabled={refreshing}
                  onClick={() => void forceRefreshSession()}
                >
                  <RefreshIcon />
                </button>
              </>
            )
          }
        />
        {!showNewSessionChrome && !showEmptySessionHero && showTaskAnchor && taskAnchor && (
          <TaskAnchor
            text={taskAnchor.text}
            active={taskAnchor.active}
            waiting={taskAnchor.waiting}
            statusText={taskAnchor.statusText}
            startedAt={taskAnchor.startedAt}
            onJump={jumpToTaskAnchor}
          />
        )}
        <div
          className="conversation-scroll"
          ref={scrollRef}
          onWheel={(event) => {
            if (event.ctrlKey || event.metaKey) return;
            if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
            if (event.deltaY < 0) {
              if (!canNestedElementScrollUp(event.target, event.currentTarget)) {
                armManualScrollIntent("gesture");
              }
            } else if (event.deltaY > 0) {
              handleManualScrollDown(event.currentTarget);
            }
          }}
          onPointerDown={(event) => {
            // Only interactions on the vertical scrollbar itself should arm manual
            // scrolling; clicks in the empty margins beside `.timeline` must not.
            if (isScrollbarPointerDown(event.currentTarget, event)) {
              armManualScrollIntent("scrollbar");
            }
          }}
          onKeyDown={(event) => {
            const target = event.target as HTMLElement;
            if (event.defaultPrevented || event.altKey) return;
            if (event.key === "Tab" && !event.ctrlKey && !event.metaKey) {
              armManualScrollIntent("tab");
              return;
            }
            if (target.closest("input, textarea, select, [contenteditable=true]")) return;
            if (
              ["ArrowUp", "PageUp", "Home"].includes(event.key) ||
              (event.key === " " && event.shiftKey)
            ) {
              if (!canNestedElementScrollUp(target, event.currentTarget)) {
                armManualScrollIntent("gesture");
              }
              return;
            }
            if (
              ["ArrowDown", "PageDown", "End"].includes(event.key) ||
              (event.key === " " && !event.shiftKey)
            ) {
              handleManualScrollDown(event.currentTarget);
            }
          }}
          onFocusCapture={(event) => {
            // Keyboard focus can enter the history from outside the scroller
            // (for example Shift+Tab from the composer). Respect its reveal.
            const node = event.currentTarget;
            if (event.target !== node && !isAtTail(node)) {
              pauseTailFollowing();
            }
          }}
          onBlur={(event) => {
            if (
              manualScrollIntent.current?.kind === "tab" &&
              (!event.relatedTarget ||
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget))
            ) {
              clearManualScrollIntent();
              const node = event.currentTarget;
              if (
                followsTail.current &&
                !smoothTailScroll.current &&
                scrollRef.current === node &&
                !isAtTail(node)
              ) {
                scrollToEnd(node, "auto");
              }
            }
          }}
          onTouchStart={(event) => {
            const touch = event.touches[0];
            scrollTouchState.current = touch
              ? {
                  anchorX: touch.clientX,
                  anchorY: touch.clientY,
                  lastX: touch.clientX,
                  lastY: touch.clientY,
                  direction: 0,
                  target: event.target,
                }
              : null;
          }}
          onTouchMove={(event) => {
            const touchState = scrollTouchState.current;
            const touch = event.touches[0];
            if (!touchState || !touch) return;
            const stepY = touch.clientY - touchState.lastY;
            const stepDirection: -1 | 0 | 1 = stepY > 0 ? 1 : stepY < 0 ? -1 : 0;
            // Move the gesture anchor on vertical reversal within a single touch so
            // pull-then-scroll-up and scroll-up-then-return-to-bottom both register.
            if (
              stepDirection !== 0 &&
              touchState.direction !== 0 &&
              stepDirection !== touchState.direction
            ) {
              touchState.anchorX = touchState.lastX;
              touchState.anchorY = touchState.lastY;
            }
            if (stepDirection !== 0) {
              touchState.direction = stepDirection;
            }
            touchState.lastX = touch.clientX;
            touchState.lastY = touch.clientY;
            const deltaX = touch.clientX - touchState.anchorX;
            const deltaY = touch.clientY - touchState.anchorY;
            if (deltaY > SCROLL_GESTURE_THRESHOLD_PX && deltaY > Math.abs(deltaX)) {
              if (!canNestedElementScrollUp(touchState.target, event.currentTarget)) {
                armManualScrollIntent("gesture");
              }
            } else if (deltaY < -SCROLL_GESTURE_THRESHOLD_PX && -deltaY > Math.abs(deltaX)) {
              handleManualScrollDown(event.currentTarget);
            }
          }}
          onTouchEnd={() => {
            scrollTouchState.current = null;
          }}
          onTouchCancel={() => {
            scrollTouchState.current = null;
          }}
          onScroll={(event) => {
            if (searchTarget) return;
            const node = event.currentTarget;
            updateTaskAnchorVisibility();
            if (isAtTail(node) && !anchorScrollGuardRef.current) {
              // Keep an armed manual-scroll intent alive across a queued scroll event
              // still at the old bottom so the real upward movement right after pauses.
              if (manualScrollIntent.current) {
                manualScrollIntent.current.referenceScrollTop = Math.max(
                  manualScrollIntent.current.referenceScrollTop,
                  node.scrollTop,
                );
              }
              cancelTailCorrection();
              clearSmoothTailScroll();
              followsTail.current = true;
              setShowScrollToBottom(false);
            } else if (followsTail.current && manualScrollIntent.current) {
              if (node.scrollTop < manualScrollIntent.current.referenceScrollTop - 0.5) {
                clearManualScrollIntent();
                cancelTailCorrection();
                clearSmoothTailScroll();
                followsTail.current = false;
                setShowScrollToBottom(true);
                if (node.scrollTop < 160) void loadOlder();
              } else {
                manualScrollIntent.current.referenceScrollTop = Math.max(
                  manualScrollIntent.current.referenceScrollTop,
                  node.scrollTop,
                );
                if (smoothTailScroll.current) {
                  scheduleSmoothTailSettle(node);
                }
              }
            } else if (followsTail.current) {
              if (smoothTailScroll.current) {
                scheduleSmoothTailSettle(node);
              } else if (tailCorrectionFrame.current === null) {
                // History/layout updates can move the viewport after our layout
                // effects. Only a user gesture should turn off tail following.
                tailCorrectionFrame.current = window.requestAnimationFrame(() => {
                  tailCorrectionFrame.current = null;
                  if (
                    followsTail.current &&
                    scrollRef.current === node &&
                    !manualScrollIntent.current &&
                    !smoothTailScroll.current &&
                    !isAtTail(node)
                  ) {
                    scrollToEnd(node, "auto");
                  }
                });
              }
            } else {
              setShowScrollToBottom(true);
              if (node.scrollTop < 160) void loadOlder();
            }
          }}
        >
          <section className="timeline" aria-live="polite">
            {searchTarget ? (
              <SearchHistoryView
                target={searchTarget}
                cwd={summary?.cwd}
                onReturn={() => {
                  initialScrollThread.current = null;
                  olderScrollAnchor.current = null;
                  scrollTargetMessageId.current = null;
                  navigate(location.pathname, { replace: true, state: null });
                }}
              />
            ) : (
              <>
                {forkOperationsFromSnapshot(state.snapshot).some(
                  (operation) =>
                    operation.status === "ready" &&
                    operation.mode === "compressed" &&
                    operation.targetThreadId === threadId,
                ) && (
                  <div className="compressed-origin-notice" role="note">
                    <GitBranchIcon />
                    <span>{t("Контекст перенесён в сжатом виде из исходной ветки.")}</span>
                  </div>
                )}
                {showEmptySessionHero ? (
                  <div className="new-session-empty">
                    <span className="new-session-glyph">
                      <NewTaskIcon />
                    </span>
                    <h2>{t("Что поручим Codex?")}</h2>
                    <p>{t("Введите сообщение или добавьте контекст.")}</p>
                  </div>
                ) : pendingOptimisticMessage ? (
                  <div className="turn optimistic-turn">
                    <Activity
                      item={optimisticActivity(pendingOptimisticMessage)}
                      cwd={project?.path ?? workspaceSummary.cwd}
                      onDownload={async () => undefined}
                      onOpenArtifact={openLinkedArtifact}
                    />
                    <div className="outgoing-delivery-status" role="status">
                      {pendingOptimisticMessage.deliveryError ? (
                        pendingOptimisticMessage.deliveryError.retryable ? (
                          localizeKnownServerText(
                            language,
                            pendingOptimisticMessage.deliveryError.message,
                          )
                        ) : (
                          t("Не отправлено")
                        )
                      ) : (
                        <span className="working-text">{t("Отправляется…")}</span>
                      )}
                      {pendingOptimisticMessage.deliveryError?.retryable === false && (
                        <button
                          type="button"
                          onClick={() => {
                            if (preparationRef.current.submission)
                              delete preparationRef.current.submission.deliveryError;
                            setPreparationRetry((value) => value + 1);
                          }}
                        >
                          {t("Повторить отправку")}
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <>
                    {(detailLoadError || detail?.historyError) && (
                      <div className="center-state compact" role="status">
                        <p>
                          {localizeKnownServerText(
                            language,
                            detailLoadError ?? detail?.historyError?.message ?? null,
                          )}
                        </p>
                        <button type="button" onClick={() => setDetailRetry((value) => value + 1)}>
                          {t("Повторить загрузку истории")}
                        </button>
                      </div>
                    )}
                    {loadingOlder && (
                      <div className="history-loader" aria-label={t("Загружаем старые сообщения")}>
                        <span className="spinner small" />
                      </div>
                    )}
                    {olderError && (
                      <button
                        className="history-retry"
                        type="button"
                        onClick={() => void loadOlder()}
                      >
                        {t("Повторить загрузку старых сообщений")}
                      </button>
                    )}
                    {!detail &&
                      !detailLoadError &&
                      optimisticTurnMessages.length === 0 &&
                      createdInWorkspaceRef.current !== threadId && (
                        <div className="center-state compact">
                          <div className="spinner" />
                        </div>
                      )}
                    {!!handoffTimeline?.withoutTurn.length && (
                      <div className="turn">
                        {handoffTimeline.withoutTurn.map((event) => (
                          <div className="worker-handoff-entry" key={event.id}>
                            <WorkerHandoff
                              event={event}
                              projectKey={workerProjectKey}
                              renderReply={renderWorkerReply}
                              onReplyLayoutChange={syncWorkerReplyScroll}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                    {detail?.turns.slice(turnsStart).map((turn) => {
                      const display = groupedTurnActivities.get(turn.id)!;
                      const entries = handoffTimeline
                        ? mergeWorkerHandoffs(
                            display.entries,
                            handoffTimeline.byTurn.get(turn.id),
                            handoffTimeline.deliveries.get(turn.id),
                          )
                        : display.entries;
                      const technicalItems = technicalTurnActivities.get(turn.id)!;
                      const forkTarget = completedTurnForkActions.get(turn.id);
                      const turnOptimisticMessages = optimisticTurnMessages.filter(
                        (message) =>
                          message.turnId === turn.id ||
                          (!message.turnId && workspaceSummary.currentTurnId === turn.id),
                      );
                      const active = workspaceSummary.currentTurnId === turn.id;
                      const completionResponseId = active
                        ? undefined
                        : display.completionResponseId;
                      const pendingRows = turnOptimisticMessages.length ? 1 : 0;
                      // A message sent into a running turn stays below what the agent already
                      // produced, and an optimistic clarification below a plan in the turn.
                      const pendingAtEnd =
                        (active && entries.length > 0) ||
                        entries.some((entry) => !Array.isArray(entry) && entry.type === "plan");
                      const leadingPendingRows = pendingAtEnd ? 0 : pendingRows;
                      const pendingMessages = turnOptimisticMessages.length > 0 && (
                        <div
                          className="turn-pending-messages"
                          style={{ gridRow: pendingAtEnd ? entries.length + 1 : 1 }}
                        >
                          {turnOptimisticMessages.map((message) => (
                            <Activity
                              item={optimisticActivity(message)}
                              footerStatus={
                                message.deliveryError && (
                                  <span className="outgoing-delivery-status" role="status">
                                    {localizeKnownServerText(
                                      language,
                                      message.deliveryError.message,
                                    ) ?? message.deliveryError.message}
                                  </span>
                                )
                              }
                              cwd={workspaceSummary.cwd}
                              onDownload={downloadFile}
                              onOpenArtifact={openLinkedArtifact}
                              key={message.id}
                            />
                          ))}
                        </div>
                      );
                      return (
                        <TurnActivityDisclosure
                          turn={turn}
                          active={active}
                          waitingForUserInput={active && waitingForUserInput}
                          capacityRetryAt={
                            !workspaceSummary.currentTurnId &&
                            workspaceSummary.capacityRetry?.reason !== "account" &&
                            workspaceSummary.capacityRetry?.failedTurnId === turn.id
                              ? workspaceSummary.capacityRetry.nextAttemptAt
                              : undefined
                          }
                          items={technicalItems}
                          loaded={turn.itemsLoaded !== false}
                          interactive={!isSubagent}
                          workerJournal={workerJournal}
                          statusInFooter={Boolean(completionResponseId)}
                          onLoad={loadTurnJournal}
                          cwd={workspaceSummary.cwd}
                          onDownload={downloadFile}
                          onLoadImage={loadLocalImage}
                          onOpenArtifact={openLinkedArtifact}
                          key={turn.id}
                        >
                          {(activityStatus, journal) => (
                            <div className="turn" data-turn-id={turn.id}>
                              {!pendingAtEnd && pendingMessages}
                              {entries.map((entry, index) => {
                                const isLatestPlan =
                                  !Array.isArray(entry) &&
                                  turn.id === latestPlan?.turn.id &&
                                  entry.id === latestPlan.item.id;
                                return Array.isArray(entry) ? (
                                  <div
                                    className={responsePieceClass(entries, index)}
                                    style={{ gridRow: index + leadingPendingRows + 1 }}
                                    key={entry.map((item) => item.id).join(":")}
                                  >
                                    {entry[0] && isNativeSubagentLaunch(entry[0]) ? (
                                      <NativeSubagentLaunchCard
                                        items={entry.filter(isNativeSubagentLaunch)}
                                        threads={state.snapshot?.threads}
                                        models={state.snapshot?.models}
                                      />
                                    ) : (
                                      <MemoizedActivityGroup
                                        items={entry}
                                        cwd={workspaceSummary.cwd}
                                        onDownload={downloadFile}
                                        onLoadImage={loadLocalImage}
                                        onOpenArtifact={openLinkedArtifact}
                                      />
                                    )}
                                  </div>
                                ) : isWorkerHandoffEvent(entry) ? (
                                  <div
                                    className="turn-entry worker-handoff-entry"
                                    style={{ gridRow: index + leadingPendingRows + 1 }}
                                    key={entry.id}
                                  >
                                    <WorkerHandoff
                                      event={entry}
                                      projectKey={workerProjectKey}
                                      renderReply={renderWorkerReply}
                                      onReplyLayoutChange={syncWorkerReplyScroll}
                                    />
                                  </div>
                                ) : isThoughtGroupEntry(entry) ? (
                                  <div
                                    className={responsePieceClass(entries, index)}
                                    style={{ gridRow: index + leadingPendingRows + 1 }}
                                    key={`thoughts:${entry.items[0]!.id}`}
                                  >
                                    <ThoughtCollapseBlock
                                      items={entry.items}
                                      live={
                                        active &&
                                        !waitingForUserInput &&
                                        index === entries.length - 1
                                      }
                                      cwd={workspaceSummary.cwd}
                                      onDownload={downloadFile}
                                      onOpenArtifact={openLinkedArtifact}
                                      onLoadImage={loadLocalImage}
                                    />
                                  </div>
                                ) : (
                                  <div
                                    className={`${responsePieceClass(entries, index)}${isLatestPlan ? " latest-plan" : ""}`}
                                    style={{ gridRow: index + leadingPendingRows + 1 }}
                                    key={
                                      "questionKey" in entry
                                        ? (entry.questionKey ?? entry.id)
                                        : entry.id
                                    }
                                  >
                                    <MemoizedActivity
                                      item={entry}
                                      threadId={threadId}
                                      turnId={turn.id}
                                      readOnly={isSubagent}
                                      highlighted={entry.id === highlightedMessageId}
                                      cwd={workspaceSummary.cwd}
                                      onDownload={downloadFile}
                                      onOpenArtifact={openLinkedArtifact}
                                      onLoadImage={loadLocalImage}
                                      forkAction={
                                        entry.id === forkTarget?.responseId
                                          ? forkTarget.action
                                          : undefined
                                      }
                                      footerStatus={
                                        entry.id === completionResponseId
                                          ? activityStatus
                                          : undefined
                                      }
                                      annotations={annotations}
                                      annotationEnabled={
                                        isLatestPlan
                                          ? !busy &&
                                            !workspaceSummary.currentTurnId &&
                                            latestPlan.ready
                                          : !isSubagent && !busy && entry.id === latestAnnotatableId
                                      }
                                      annotationBusy={busy}
                                      onCreateAnnotation={createAnnotationEvent}
                                      onUpdateAnnotation={updateAnnotationEvent}
                                      onDeleteAnnotation={deleteAnnotationEvent}
                                    />
                                    {isLatestPlan && (
                                      <>
                                        {planNotice && <p role="status">{planNotice}</p>}
                                        {planAcceptanceInFlightRef.current && (
                                          <p role="status">
                                            <span className="working-text">
                                              {t("Запускаем выполнение плана…")}
                                            </span>
                                          </p>
                                        )}
                                        <div className="implement-plan-actions">
                                          <button
                                            className="implement-plan"
                                            disabled={planAcceptanceDisabled}
                                            title={planAcceptanceTitle}
                                            type="button"
                                            onClick={() => void implementPlan("default")}
                                          >
                                            {t("Да, реализуй этот план")}
                                          </button>
                                          {supportsGoal && (
                                            <button
                                              className="implement-plan goal"
                                              disabled={planAcceptanceDisabled}
                                              title={planAcceptanceTitle}
                                              type="button"
                                              onClick={() => void implementPlan("goal")}
                                            >
                                              <TargetIcon />
                                              {t("Запустить в режиме цели")}
                                            </button>
                                          )}
                                          {supportsTeam && (
                                            <button
                                              className="implement-plan orchestrator"
                                              disabled={planAcceptanceDisabled}
                                              title={planAcceptanceTitle}
                                              type="button"
                                              onClick={() => void implementPlan("team")}
                                            >
                                              <TeamIcon />
                                              {t("Запустить в режиме оркестратора")}
                                            </button>
                                          )}
                                          {workspaceSummary.awaitingPlanResponse && (
                                            <button
                                              className="implement-plan"
                                              disabled={planDismissalDisabled}
                                              type="button"
                                              onClick={() => void dismissPlan()}
                                            >
                                              {planDismissalInFlightRef.current ? (
                                                <span className="working-text working-text-strong">
                                                  {t("Отказываемся от плана…")}
                                                </span>
                                              ) : (
                                                t("Отказаться от плана")
                                              )}
                                            </button>
                                          )}
                                        </div>
                                      </>
                                    )}
                                  </div>
                                );
                              })}
                              {pendingAtEnd && pendingMessages}
                              <div
                                className={`turn-response-tail response-piece response-end${!entries.length || isUserEntry(entries.at(-1)) ? " response-start" : ""}`}
                                style={{ gridRow: entries.length + pendingRows + 1 }}
                              >
                                <AttentionPanel
                                  requests={attention.filter(
                                    (request) =>
                                      request.turnId === turn.id &&
                                      !standaloneAttentionIds.current.has(request.id),
                                  )}
                                  hiddenRequestIds={hiddenAttentionIds}
                                  transcriptionConfig={transcriptionConfig}
                                  transcriptionProvider={transcriptionProvider}
                                  onTranscriptionTimingEstimateChange={
                                    onTranscriptionTimingEstimateChange
                                  }
                                />
                                <div className="turn-activity-disclosure">
                                  {!completionResponseId && activityStatus}
                                  {journal}
                                </div>
                              </div>
                              {responseSurfaceRows(entries).map(([start, end]) => (
                                <div
                                  className="response-surface"
                                  aria-hidden="true"
                                  style={{
                                    gridRow: `${start + leadingPendingRows + 1} / ${end + leadingPendingRows + 1}`,
                                  }}
                                  key={`surface:${start}`}
                                />
                              ))}
                            </div>
                          )}
                        </TurnActivityDisclosure>
                      );
                    })}
                    {workspaceSummary.currentTurnId &&
                      !detail?.turns.some((turn) => turn.id === workspaceSummary.currentTurnId) && (
                        <div className="turn active-turn-placeholder">
                          <TurnActivityStatus
                            progress={activeProgress}
                            active
                            waitingForUserInput={waitingForUserInput}
                          />
                        </div>
                      )}
                    {detachedOptimisticMessages(
                      optimisticTurnMessages,
                      detail?.turns ?? [],
                      workspaceSummary.currentTurnId,
                    ).map((message) => (
                      <div className="turn optimistic-turn" key={`optimistic:${message.id}`}>
                        <Activity
                          item={optimisticActivity(message)}
                          footerStatus={
                            message.deliveryError && (
                              <span className="outgoing-delivery-status" role="status">
                                {localizeKnownServerText(language, message.deliveryError.message) ??
                                  message.deliveryError.message}
                              </span>
                            )
                          }
                          cwd={workspaceSummary.cwd}
                          onDownload={downloadFile}
                          onOpenArtifact={openLinkedArtifact}
                        />
                      </div>
                    ))}
                    {!isSubagent && autoVoiceProgress && (
                      <VoiceTranscriptionBubble
                        progress={autoVoiceProgress}
                        draft={preparingVoiceSubmission?.draft ?? activeComposerDraft}
                        deliveryError={preparingVoiceSubmission?.deliveryError?.message}
                        onRetry={
                          preparingVoiceSubmission?.deliveryError
                            ? () => {
                                setPreparationRetry((value) => value + 1);
                                void beginPreparingVoice(preparingVoiceSubmission.recording).catch(
                                  () => undefined,
                                );
                              }
                            : undefined
                        }
                        cwd={workspaceSummary.cwd}
                        onDownload={downloadFile}
                        onOpenArtifact={openLinkedArtifact}
                        onLoadImage={loadLocalImage}
                      />
                    )}
                    <AttentionPanel
                      requests={attention.filter(
                        (request) =>
                          standaloneAttentionIds.current.has(request.id) ||
                          !detail?.turns.some((turn) => turn.id === request.turnId),
                      )}
                      onInteract={(id) => standaloneAttentionIds.current.add(id)}
                      hiddenRequestIds={hiddenAttentionIds}
                      transcriptionConfig={transcriptionConfig}
                      transcriptionProvider={transcriptionProvider}
                      onTranscriptionTimingEstimateChange={onTranscriptionTimingEstimateChange}
                    />
                    {!isSubagent &&
                      !activeVoiceJob &&
                      !voiceUpload &&
                      ((["completed", "failed", "interrupted"].includes(workspaceSummary.state) &&
                        workspaceSummary.unread) ||
                        (!workspaceSummary.queuedMessageCount &&
                          ["completed", "failed", "interrupted", "idle"].includes(
                            workspaceSummary.state,
                          ) &&
                          hasFinishableDescendants)) && (
                        <button
                          className="finish-thread-action"
                          disabled={finishing}
                          onClick={() => void finishThread()}
                        >
                          {finishing ? (
                            <span className="working-text">{t("Заканчиваем…")}</span>
                          ) : (
                            t("Закончить")
                          )}
                        </button>
                      )}
                  </>
                )}
                <QueuedMessages
                  messages={queuedMessages}
                  onLoadImage={loadLocalImage}
                  cwd={project?.path ?? workspaceSummary.cwd}
                  onDownload={downloadFile}
                  onOpenArtifact={openLinkedArtifact}
                  canSendNow={!inputUnavailable && !settingsBusy}
                  action={queueAction}
                  inTimeline
                  onRetry={(messageId) => retryReliableMessage(threadId, messageId)}
                  onSendNow={sendQueuedNow}
                  onUpdate={updateQueued}
                  onDelete={deleteQueued}
                />
              </>
            )}
          </section>
        </div>
        {isSubagent ? (
          <div className="subagent-readonly">
            <div className="subagent-readonly-copy">
              {t("Субагент управляется родительской сессией. Здесь доступен только просмотр.")}
            </div>
            {workspaceSummary.capacityRetry && (
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => void stopTask()}
              >
                {t("Стоп")}
              </button>
            )}
            {parentThreadId && (
              <Link to={`/threads/${encodeURIComponent(parentThreadId)}`}>
                <span>{t("Открыть родительскую сессию")}</span>
                {parentSummary && <small>{parentSummary.title}</small>}
              </Link>
            )}
          </div>
        ) : (
          <Composer
            effortDisabled={
              (application.isClaude &&
                !preparationRef.current.active &&
                (!detail || detail.turns.length > 0)) ||
              (application.isGemini && sessionIsRunning(workspaceSummary))
            }
            onLayoutChange={handleComposerLayoutChange}
            inputUnavailable={inputUnavailable}
            contextUsage={
              workspaceSummary.relation.kind === "subagent"
                ? undefined
                : workspaceSummary.contextUsage
            }
            costUsage={workspaceSummary.costUsage}
            contextCompacting={compactRequested}
            onCompactContext={() => void compactContext()}
            autoFocus={
              preparationRef.current.active ||
              (location.state as { focusComposer?: unknown } | null)?.focusComposer === true
            }
            initialSelection={
              (
                location.state as {
                  restoreComposerSelection?: { start: number; end: number } | null;
                } | null
              )?.restoreComposerSelection
            }
            sessionIdentity={
              initialNewSessionRef.current.active ? "new-session-workspace" : threadId
            }
            inputSyncRevision={composerInputSyncRevision}
            input={hideVoiceDraftInComposer ? "" : input}
            onInput={setInput}
            pastes={hideVoiceDraftInComposer ? emptyComposerDraft() : activeComposerDraft}
            onDraftFlush={onDraftFlush}
            cwd={workspaceSummary.cwd}
            skillsEpoch={state.skillsEpoch}
            images={hideVoiceDraftInComposer ? [] : images}
            onImagesChange={setImages}
            files={hideVoiceDraftInComposer ? [] : files}
            onFilesChange={setFiles}
            onUploadFiles={uploadFiles}
            onDeleteFile={deleteFile}
            attachmentScope={attachmentScope}
            onPendingAttachmentsChange={setPendingAttachments}
            onSubmit={submit}
            onSendQueuedNow={
              queuedShortcutMessage ? () => void sendQueuedNow(queuedShortcutMessage.id) : undefined
            }
            busy={busy || (preparationRef.current.active && pendingOptimisticMessage !== null)}
            running={sessionIsRunning(workspaceSummary)}
            steerOnSubmit={
              application.supportsSteering &&
              !preparationRef.current.active &&
              !hasBlockingApprovalAttention(state.snapshot?.attention, threadId) &&
              blockingUserInputAttentionIds(state.snapshot?.attention, threadId).length > 0
            }
            settings={preparationRef.current.active ? pendingSettings : workspaceSummary.settings}
            defaultOpenRouterEndpoint={state.snapshot?.taskDefaults?.openRouterEndpoint}
            onSettingsChange={(patch) => void updateSettings(patch)}
            settingsBusy={settingsBusy}
            goalMode={goalMode}
            goal={goal}
            goalBusy={goalBusy}
            onGoalModeChange={(value) => {
              if (value && annotations.length) {
                setError(t("Сначала отправьте или удалите аннотации"));
                return;
              }
              setGoalMode(value);
            }}
            onGoalUpdate={(patch) => void updateGoal(patch)}
            onGoalClear={() => void clearGoal()}
            models={state.snapshot?.models ?? []}
            onStop={
              !busy &&
              (workspaceSummary.currentTurnId ||
                workspaceSummary.capacityRetry ||
                (workspaceSummary.settings.collaborationMode === "team" &&
                  workspaceSummary.state === "running"))
                ? () => void stopTask()
                : undefined
            }
            transcriptionConfig={transcriptionConfig}
            transcriptionProvider={transcriptionProvider}
            voiceUploadPending={Boolean(voiceUpload)}
            voiceInputLocked={Boolean(
              activeVoiceJob || voiceUpload || pendingVoiceSendRemoval || preparingVoiceSubmission,
            )}
            onCancelVoiceTranscription={
              activeVoiceJob ? () => void cancelVoiceTranscription() : undefined
            }
            voiceCancellationPending={voiceCancellationPending}
            onRecordingReady={
              preparationRef.current.active
                ? beginPreparingVoice
                : capturedBackgroundVoiceContext
                  ? (recording) =>
                      beginTranscription(threadId, recording, capturedBackgroundVoiceContext)
                  : undefined
            }
            preserveRecordingOnSessionChange={canUseBackgroundVoice}
            transcriptionStatus={draftVoiceProgress}
            onRetryTranscription={
              !application.isCodex && voiceJob?.status === "failed"
                ? () => void retryVoiceTranscription()
                : undefined
            }
            voiceRetryPending={voiceRetryPending}
            onDismissTranscriptionError={() => void cancelVoiceTranscription()}
            transcriptionError={(() => {
              if (voiceJob?.status !== "failed") return null;
              const actionError =
                threadId && voiceTranscriptionActionErrors[threadId]?.jobId === voiceJob.id
                  ? voiceTranscriptionActionErrors[threadId].message
                  : null;
              const sourceError = actionError ?? (voiceJob.error?.trim() || null);
              return (
                localizeKnownServerText(language, sourceError) ??
                sourceError ??
                t("Не удалось распознать запись")
              );
            })()}
            pendingVoiceRecordingIds={canUseBackgroundVoice ? pendingVoiceRecordingIds : undefined}
            isVoiceRecordingPersisted={
              canUseBackgroundVoice ? isVoiceRecordingPersisted : undefined
            }
            pendingVoiceRecordingError={
              hasManualRecoverableVoiceRecording
                ? (voiceRecoveryError ?? pendingVoiceRecordingError)
                : null
            }
            error={error}
            annotations={annotations}
            onOpenAnnotation={openAnnotation}
            onDeleteAnnotation={deleteAnnotation}
          >
            {workspaceSummary.quotaRecovery && (
              <div className="input-availability-notice" role="status">
                <span
                  className={
                    workspaceSummary.quotaRecovery.state === "resuming"
                      ? "working-text working-text-strong"
                      : undefined
                  }
                >
                  {t(workspaceSummary.quotaRecovery.message)}
                </span>
                {workspaceSummary.quotaRecovery.state !== "failed" && (
                  <button type="button" disabled={busy} onClick={() => void stopTask()}>
                    {t("Остановить задачу")}
                  </button>
                )}
              </div>
            )}
            {inputUnavailable && (
              <div className="input-availability-notice" role="status">
                <span>
                  {t("Codex временно не принимает сообщения. Черновик и очередь сохранены.")}
                </span>
                <button
                  type="button"
                  disabled={refreshing}
                  onClick={() => void forceRefreshSession()}
                >
                  <ActionLabel
                    idle={t("Проверить снова")}
                    busy={t("Обновляем…")}
                    pending={refreshing}
                  />
                </button>
              </div>
            )}
            {isAutoRetryingVoiceRecording && !activeVoiceJob && !voiceUpload && (
              <div className="voice-delivery-status" role="status">
                <span className="spinner small" aria-hidden="true" />
                <span>
                  {pendingVoiceRetryStatus === "offline" || state.network === "offline"
                    ? t(
                        "Голосовое сообщение сохранено — отправим автоматически при восстановлении связи",
                      )
                    : t("Голосовое сообщение сохранено — отправляем в фоне")}
                </span>
              </div>
            )}
            {hasManualRecoverableVoiceRecording && (
              <div className="voice-recovery-actions">
                <button
                  className="new-session-retry"
                  type="button"
                  disabled={
                    voiceRecoveryPending ||
                    voiceDiscardPending ||
                    busy ||
                    Boolean(activeVoiceJob || voiceUpload)
                  }
                  onClick={() => void retryRecoveredVoiceRecording()}
                >
                  {voiceRecoveryPending ? (
                    <span className="working-text working-text-strong">
                      {t("Восстанавливаем сохранённую запись…")}
                    </span>
                  ) : (
                    t("Повторить сохранённую запись")
                  )}
                </button>
                <button
                  className="voice-recovery-discard danger"
                  type="button"
                  disabled={
                    voiceRecoveryPending ||
                    voiceDiscardPending ||
                    busy ||
                    Boolean(activeVoiceJob || voiceUpload)
                  }
                  onClick={() => void discardRecoveredVoiceRecording()}
                >
                  {t("Удалить запись")}
                </button>
              </div>
            )}
            {storageWarning && preparationRef.current.active && (
              <p className="new-session-storage-warning" role="status">
                {t(
                  "Локальное сохранение недоступно. Не закрывайте страницу до отправки сообщения.",
                )}
              </p>
            )}
            {error && preparationRef.current.active && (
              <button
                className="new-session-retry"
                type="button"
                disabled={busy}
                onClick={() => {
                  if (!preparationRef.current.threadId) creationPromiseRef.current = null;
                  setPreparationRetry((value) => value + 1);
                }}
              >
                {t("Повторить")}
              </button>
            )}
            {teamUpgradeRequired && project && (
              <button
                className="team-session-upgrade"
                type="button"
                disabled={settingsBusy}
                onClick={() => void createManagedTeamSession()}
              >
                {t("Создать новую Team-сессию")}
              </button>
            )}
            {showScrollToBottom && !searchTarget && (
              <button
                type="button"
                className="scroll-to-bottom"
                aria-label={t("Прокрутить к последнему сообщению")}
                onClick={scrollToBottomFromButton}
              >
                <ArrowDownIcon />
              </button>
            )}
            <SubagentActivityBar
              key={threadId}
              threads={childSubagents}
              models={state.snapshot?.models ?? []}
              turns={detail?.turns}
            />
            {showNewSessionWorkerPicker && (
              <div
                ref={setWorkerPickerEl}
                className="new-session-worker-picker"
                role="group"
                aria-label={t("Выбрать работника")}
                onScroll={(event) => syncWorkerPickerFades(event.currentTarget)}
              >
                {projectWorkers.map((worker) => {
                  const selected = pickedWorker?.id === worker.id;
                  return (
                    <button
                      key={worker.id}
                      type="button"
                      className="new-session-worker-chip"
                      aria-pressed={selected}
                      title={worker.role ? `${worker.name} — ${worker.role}` : worker.name}
                      onMouseDown={preserveWorkerChipFocus}
                      onFocus={(event) => revealWorkerChip(event.currentTarget, true)}
                      onClick={(event) => {
                        revealWorkerChip(event.currentTarget);
                        togglePickedWorker(worker);
                      }}
                    >
                      <WorkerAvatar id={worker.id} projectKey={worker.projectKey} />
                      <span className="new-session-worker-chip-name">{worker.name}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </Composer>
        )}
      </div>
      {artifactViewer && (
        <>
          <button
            type="button"
            className="artifact-viewer-backdrop"
            aria-label={t("Закрыть предпросмотр")}
            onClick={closeArtifact}
          />
          <ArtifactViewer
            artifact={artifactViewer.artifact}
            opener={artifactViewer.opener}
            onClose={closeArtifact}
            onDownload={downloadFile}
            onLoad={loadArtifact}
            returnToInspector={
              artifactViewer.returnToInspector
                ? supportsArtifacts
                  ? "artifacts"
                  : "overview"
                : undefined
            }
          />
        </>
      )}
      {showNewSessionChrome ? (
        <NewSessionInspector
          open={inspectorOpen}
          project={project}
          onClose={() => setInspectorOpen(false)}
        />
      ) : (
        <SessionInspector
          open={inspectorOpen}
          summary={workspaceSummary}
          project={project}
          gitChanges={gitChangesState?.threadId === threadId ? gitChangesState.value : null}
          activeTab={inspectorTab}
          showArtifacts={supportsArtifacts}
          artifacts={threadArtifacts}
          artifactCapability={artifactResponse?.capability ?? null}
          artifactLoadState={artifactLoadState}
          onClose={() => setInspectorOpen(false)}
          onTabChange={setInspectorTab}
          onArtifactOpen={openInspectorArtifact}
          onArtifactDownload={downloadFile}
          onArtifactRetry={() => {
            void loadSessionArtifacts();
          }}
        />
      )}
      {inspectorOpen && (
        <button
          className="inspector-backdrop"
          aria-label={t("Закрыть сведения")}
          onClick={() => setInspectorOpen(false)}
        />
      )}
      {renaming && (
        <RenameDialog
          initialValue={workspaceSummary.title}
          onClose={() => setRenaming(false)}
          onRename={async (name) => {
            await api.updateThread(threadId, { name });
            setRenaming(false);
          }}
        />
      )}
      {forkDialogTarget && summary && (
        <ForkDialog
          sourceThreadId={threadId}
          sourceTitle={localizeKnownServerText(language, summary.title) ?? summary.title}
          lastTurnId={forkDialogTarget.lastTurnId}
          agentMessageId={forkDialogTarget.agentMessageId}
          openerRef={forkDialogOpenerRef}
          onClose={() => setForkDialogTarget(null)}
          onCreated={(operation) => {
            dispatch({ type: "forkOperation", operation });
            navigate(`/fork-operations/${encodeURIComponent(operation.id)}`, {
              state: { forkOperation: operation, focusComposer: true },
            });
          }}
        />
      )}
    </div>
  );
}

function effectiveDefaultModel(models: ModelOption[]): ModelOption | undefined {
  return models.find((candidate) => candidate.isDefault) ?? models[0];
}

export function VoiceTranscriptionBubble({
  progress,
  draft,
  cwd,
  onDownload,
  onOpenArtifact,
  onLoadImage,
  deliveryError,
  onRetry,
}: {
  progress: VoiceProgress;
  draft: UpdateThreadDraftRequest;
  cwd?: string;
  onDownload?(path: string): Promise<void>;
  onOpenArtifact?(artifact: ArtifactDescriptor, opener: HTMLElement | null): void;
  onLoadImage?: LocalImageLoader;
  deliveryError?: string;
  onRetry?(): void;
}) {
  const { t } = useI18n();
  const hasContent = Boolean(
    draft.input.trim() || draft.pasteBlocks?.length || draft.images.length || draft.files?.length,
  );
  const label = deliveryError
    ? t("Не удалось отправить запись на сервер")
    : progress.status === "uploading"
      ? t("Отправляем запись")
      : progress.status === "queued"
        ? t("На сервере · ожидание")
        : progress.status === "applying"
          ? t("Готовим отправку")
          : t("Распознаём");
  const timer =
    progress.status === "transcribing"
      ? formatVoiceTranscriptionTimer(progress.elapsedSeconds, progress.estimatedTotalSeconds)
      : formatVoiceClock(progress.elapsedSeconds);
  const status = (
    <>
      <span className="voice-transcription-icon" aria-hidden="true">
        {progress.status === "uploading" || progress.status === "applying" ? (
          <span className="spinner small" />
        ) : progress.status === "queued" ? (
          <CheckIcon />
        ) : (
          <MicrophoneIcon />
        )}
      </span>
      <span className={`voice-transcription-status-label${deliveryError ? "" : " working-text"}`}>
        {label}
      </span>
      {!deliveryError && (
        <span className="voice-transcription-timer" aria-hidden="true">
          {timer}
        </span>
      )}
      {deliveryError && onRetry && (
        <button type="button" onClick={onRetry}>
          {t("Повторить отправку")}
        </button>
      )}
    </>
  );

  return (
    <article
      aria-label={label}
      aria-live="polite"
      className={`message userMessage voice-transcription-message${hasContent ? " voice-transcription-message-with-content" : ""}`}
      role="status"
    >
      <div className="message-body">
        {hasContent ? <div className="voice-transcription-status">{status}</div> : status}
        {hasContent && (
          <div className="voice-transcription-content">
            <PasteBlocks blocks={draft.pasteBlocks} />
            {draft.input.trim() && (
              <MarkdownContent
                text={draft.input}
                inlinePastes={draft.inlinePastes}
                cwd={cwd}
                onDownload={onDownload}
                onOpenArtifact={onOpenArtifact}
                onLoadImage={onLoadImage}
              />
            )}
            {draft.images.length > 0 && (
              <MessageImages images={draft.images.map((image) => image.url)} />
            )}
            {(draft.files?.length ?? 0) > 0 && (
              <MessageFiles files={draft.files ?? []} onDownload={onDownload} />
            )}
          </div>
        )}
      </div>
    </article>
  );
}

function formatVoiceClock(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function formatVoiceTranscriptionTimer(
  elapsedSeconds: number,
  estimatedTotalSeconds: number | null,
): string {
  if (estimatedTotalSeconds === null) return formatVoiceClock(elapsedSeconds);
  if (elapsedSeconds <= estimatedTotalSeconds) {
    return `≈${formatVoiceClock(Math.max(0, estimatedTotalSeconds - elapsedSeconds))}`;
  }
  return `+${formatVoiceClock(elapsedSeconds - estimatedTotalSeconds)}`;
}

function optimisticActivity(message: OptimisticMessage): ActivityItem {
  return {
    type: "userMessage",
    id: message.id,
    status: "completed",
    text: message.text,
    ...pastedText(message),
    images: message.images,
    files: (message.files ?? []).map(({ name, path }) => ({ name, path })),
    timestamp: message.createdAt,
    phase: null,
  };
}

function detachedOptimisticMessages(
  messages: OptimisticMessage[],
  turns: TurnView[],
  currentTurnId: string | null,
): OptimisticMessage[] {
  const loadedTurnIds = new Set(turns.map((turn) => turn.id));
  return messages.filter(
    (message) =>
      !(
        (message.turnId && loadedTurnIds.has(message.turnId)) ||
        (!message.turnId && currentTurnId && loadedTurnIds.has(currentTurnId))
      ),
  );
}

function mergeOptimisticQueue(
  messages: QueuedMessage[],
  optimistic: OptimisticMessage[],
): QueuedMessageView[] {
  const confirmedIds = new Set(messages.map((message) => message.id));
  return [
    ...messages.map((message) => ({ ...message, confirmed: true })),
    ...optimistic
      .filter((message) => !confirmedIds.has(message.id))
      .map((message) => ({
        id: message.id,
        threadId: message.threadId,
        text: message.text,
        ...pastedText(message),
        ...(message.images.length ? { images: message.images } : {}),
        ...(message.files?.length ? { files: message.files } : {}),
        ...(message.deliveryError ? { deliveryError: message.deliveryError } : {}),
        ...(message.dismissUserInput ? { dismissUserInput: message.dismissUserInput } : {}),
        createdAt: message.createdAt,
        status: "queued" as const,
        confirmed: false,
        serverAccepted: message.serverAccepted,
      })),
  ].sort((left, right) => left.createdAt - right.createdAt);
}

function createClientMessageId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
}

function MarkdownTable({ children }: { children?: React.ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="markdown-table-scroll" role="region" aria-label={t("Таблица")} tabIndex={0}>
      <table>{children}</table>
    </div>
  );
}

function MarkdownContent({
  text,
  inlinePastes,
  cwd,
  onDownload,
  onOpenArtifact,
  onLoadImage,
  linkInlineFiles = false,
}: {
  text: string;
  inlinePastes?: PastedText["inlinePastes"];
  cwd?: string;
  onDownload?(path: string): Promise<void>;
  onOpenArtifact?(artifact: ArtifactDescriptor, opener: HTMLElement | null): void;
  onLoadImage?: LocalImageLoader;
  linkInlineFiles?: boolean;
}) {
  const hasGallery = useMessageImageGallery() !== null;
  const remarkFileLinks = useMemo(
    () => (cwd && onOpenArtifact && linkInlineFiles ? inlineFileLinks(cwd) : undefined),
    [cwd, linkInlineFiles, onOpenArtifact],
  );
  const urlTransform = useCallback(
    (url: string, key: string) => {
      const safeUrl = defaultUrlTransform(url);
      if (safeUrl || !cwd) return safeUrl;
      if (key === "src" && onLoadImage) {
        const path = localImagePath(url, cwd, { allowExternal: true });
        return path ? markdownFileUrl({ path }) : safeUrl;
      }
      if (key !== "href") return safeUrl;
      if (onOpenArtifact || onDownload) {
        const file = localFileReference(url, cwd, { allowGeminiBrain: application.isGemini });
        if (file) return markdownFileUrl(file);
      }
      if (hasGallery && onLoadImage) {
        const path = localImagePath(url, cwd, { allowExternal: true });
        if (path) return markdownFileUrl({ path });
      }
      return safeUrl;
    },
    [cwd, hasGallery, onDownload, onLoadImage, onOpenArtifact],
  );
  const components = useMemo<MarkdownComponents>(
    () => ({
      pre: CopyableCodeBlock,
      table: MarkdownTable,
      a({ href, children, title, node }) {
        return (
          <MarkdownLink
            href={href}
            title={title}
            cwd={cwd}
            onDownload={onDownload}
            onOpenArtifact={onOpenArtifact}
            containsImage={hastContainsImage(node)}
          >
            {children}
          </MarkdownLink>
        );
      },
      img({ src, alt, title }) {
        return (
          <MarkdownImageContent
            src={src}
            alt={alt ?? ""}
            title={title}
            cwd={cwd}
            onLoadImage={onLoadImage}
          />
        );
      },
    }),
    [cwd, onDownload, onLoadImage, onOpenArtifact],
  );
  return (
    <PastedMarkdown
      text={text}
      inlinePastes={inlinePastes}
      components={components}
      remarkFileLinks={remarkFileLinks}
      urlTransform={urlTransform}
    />
  );
}

function inlineFileLinks(cwd: string) {
  return () => (tree: Root) => {
    function visit(parent: { children: RootContent[] }) {
      parent.children = parent.children.map((node): RootContent => {
        if (node.type === "inlineCode") {
          const file = localFileReference(node.value.trim(), cwd, { inlineCode: true });
          if (!file || artifactDescriptor(file.path)?.kind === "image") return node;
          return {
            type: "link",
            url: markdownFileUrl(file),
            children: [node],
          };
        }
        if (node.type !== "link" && node.type !== "linkReference" && "children" in node)
          visit(node);
        return node;
      });
    }
    visit(tree);
  };
}

function hastContainsImage(node?: { children?: readonly unknown[] }): boolean {
  return Boolean(
    node?.children?.some(
      (child) =>
        typeof child === "object" &&
        child !== null &&
        "type" in child &&
        child.type === "element" &&
        (("tagName" in child && child.tagName === "img") ||
          hastContainsImage(child as { children?: readonly unknown[] })),
    ),
  );
}

function MarkdownLink({
  href,
  children,
  title,
  cwd,
  onDownload,
  onOpenArtifact,
  containsImage,
}: {
  href?: string;
  children?: React.ReactNode;
  title?: string;
  cwd?: string;
  containsImage?: boolean;
  onDownload?(path: string): Promise<void>;
  onOpenArtifact?: LocalArtifactOpener;
}) {
  const gallery = useMessageImageGallery();
  if (containsImage) return <>{children}</>;
  if (!href) return <span title={title}>{children}</span>;
  const image = gallery?.find(href);
  if (image) {
    const pathLabel =
      image.localPath && onDownload ? fileLinkLocation(image.localPath, cwd) : undefined;
    const link = (
      <GalleryImageLink image={image} title={title} inlinePath={pathLabel}>
        {children}
      </GalleryImageLink>
    );
    if (!image.localPath || !onDownload) return link;
    return (
      <FileLinkActions
        path={image.localPath}
        location={pathLabel ?? image.localPath}
        onDownload={onDownload}
      >
        {link}
      </FileLinkActions>
    );
  }
  if (
    /^\/workers\?proposal=[a-f0-9-]{36}$/u.test(href) ||
    /^\/schedules\?(?:proposal|task)=[A-Za-z0-9_-]+$/u.test(href)
  ) {
    return <Link to={href}>{children}</Link>;
  }
  const opensSeparately = !Capacitor.isNativePlatform() && isExternalHttpLink(href);
  const file =
    cwd && !opensSeparately
      ? localFileReference(href, cwd, { allowGeminiBrain: application.isGemini })
      : null;
  return file && onOpenArtifact ? (
    <PreviewLink
      title={title}
      cwd={cwd}
      artifact={fileArtifact(file.path, file.lines)}
      onDownload={onDownload}
      onOpenArtifact={onOpenArtifact}
    >
      {children}
    </PreviewLink>
  ) : file && onDownload ? (
    <DownloadLink href={href} path={file.path} title={title} onDownload={onDownload}>
      {children}
    </DownloadLink>
  ) : (
    <a
      href={href}
      title={title}
      target={opensSeparately ? "_blank" : undefined}
      rel={opensSeparately ? "noopener noreferrer" : undefined}
    >
      {children}
    </a>
  );
}

function isExternalHttpLink(href: string | undefined): boolean {
  if (!href) return false;
  try {
    const url = new URL(href, document.baseURI);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.origin !== window.location.origin
    );
  } catch {
    return false;
  }
}

function MarkdownImageContent(props: {
  src?: string;
  alt: string;
  title?: string;
  cwd?: string;
  onLoadImage?: LocalImageLoader;
}) {
  const gallery = useMessageImageGallery();
  if (!gallery) return <MarkdownImage {...props} />;
  const image = gallery.find(props.src, true);
  return image ? (
    <GalleryImageLink image={image} title={props.title}>
      {props.alt}
    </GalleryImageLink>
  ) : (
    <span>{props.alt}</span>
  );
}

function MarkdownImage({
  src,
  alt,
  title,
  cwd,
  onLoadImage,
}: {
  src?: string;
  alt: string;
  title?: string;
  cwd?: string;
  onLoadImage?: LocalImageLoader;
}) {
  const { t } = useI18n();
  const localPath = localImagePath(src, cwd, { allowExternal: true });
  const canLoadLocal = Boolean(localPath && onLoadImage);
  const isDirectImageUrl = Boolean(src && /^(?:https?:\/\/|data:image\/|blob:)/i.test(src));
  const unsupported = !canLoadLocal && !isDirectImageUrl;
  const descriptor = localPath ? artifactDescriptor(localPath) : null;
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [state, setState] = useState<
    { status: "loading" } | { status: "failed" } | { status: "ready"; source: string }
  >({ status: "loading" });
  const [viewer, setViewer] = useState<HTMLButtonElement | null>(null);

  useEffect(() => {
    setLoaded(false);
    if (unsupported) return;
    if (!localPath || !onLoadImage) {
      setState({ status: "ready", source: src ?? "" });
      return;
    }
    let active = true;
    let source: string | null = null;
    setState({ status: "loading" });
    void onLoadImage(localPath, { bypassCache: attempt > 0 })
      .then((blob) => {
        source = URL.createObjectURL(blob);
        if (active) setState({ status: "ready", source });
        else URL.revokeObjectURL(source);
      })
      .catch(() => {
        if (active) setState({ status: "failed" });
      });
    return () => {
      active = false;
      if (source) URL.revokeObjectURL(source);
    };
  }, [attempt, localPath, onLoadImage, src, unsupported]);

  if (unsupported) {
    return <span>{alt}</span>;
  }

  if (state.status === "loading") {
    return (
      <span className="markdown-image-state" role="status">
        <span className="spinner small" />
        <span className="working-text">{t("Загружаем изображение…")}</span>
      </span>
    );
  }
  if (state.status === "failed") {
    return (
      <button
        type="button"
        className="markdown-image-state markdown-image-retry"
        onClick={() => setAttempt((value) => value + 1)}
      >
        {t("Не удалось загрузить изображение. Повторить")}
      </button>
    );
  }

  const label =
    alt ||
    descriptor?.fileName ||
    localPath?.split("/").at(-1) ||
    t("Изображение {{number}}", { number: 1 });
  return (
    <>
      <button
        type="button"
        className={`markdown-image-preview${loaded ? "" : " is-loading"}`}
        aria-label={t("Открыть изображение {{name}}", { name: label })}
        aria-busy={!loaded}
        disabled={!loaded}
        onClick={(event) => setViewer(event.currentTarget)}
      >
        {!loaded && (
          <span role="status" className="markdown-image-loading-label">
            <span className="spinner small" />
            <span className="working-text">{t("Загружаем изображение…")}</span>
          </span>
        )}
        <img
          src={state.source}
          alt={alt}
          title={title}
          onLoad={() => setLoaded(true)}
          onError={() => setState({ status: "failed" })}
        />
      </button>
      {viewer && (
        <ImageViewer
          images={[{ src: state.source, alt: label }]}
          index={0}
          opener={viewer}
          onIndexChange={() => undefined}
          onClose={() => setViewer(null)}
        />
      )}
    </>
  );
}

function fileLinkLocation(path: string, cwd?: string, lines?: ArtifactDescriptor["lines"]): string {
  const root = cwd === undefined ? undefined : `${cwd.replace(/\/+$/, "")}/`;
  const name = root && path.startsWith(root) ? path.slice(root.length) : path;
  if (!lines) return name;
  const position = lines.start === lines.end ? lines.start : `${lines.start}-${lines.end}`;
  return `${name}:${position}`;
}

function PreviewLink({
  title,
  cwd,
  artifact,
  onDownload,
  onOpenArtifact,
  children,
}: {
  title?: string;
  cwd?: string;
  artifact: ArtifactDescriptor;
  onDownload?(path: string): Promise<void>;
  onOpenArtifact(artifact: ArtifactDescriptor, opener: HTMLElement | null): void;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const location = fileLinkLocation(artifact.path, cwd, artifact.lines);
  return (
    <FileLinkActions path={artifact.path} location={location} onDownload={onDownload}>
      <InlineFileButton
        title={title ?? artifact.path}
        label={t("Открыть {{name}}", { name: location })}
        onPress={(opener) => onOpenArtifact(artifact, opener)}
      >
        {children}
      </InlineFileButton>
    </FileLinkActions>
  );
}

function FileLinkActions({
  path,
  location,
  onDownload,
  children,
}: {
  path: string;
  location: string;
  onDownload?(path: string): Promise<void>;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ within: Element | null } | null>(null);
  const busyRef = useRef(false);

  async function download(button: HTMLButtonElement) {
    if (!onDownload || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await onDownload(path);
    } catch {
      // Place the alert after the sentence so punctuation stays beside the action.
      setFailure({ within: button.closest("p, li, td, th") });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const alert = failure && (
    <span className="download-link-error" role="alert">
      {t("Не удалось скачать файл. Нажмите ещё раз.")}
    </span>
  );
  return (
    <span className="download-link-container preview-link-container">
      {children}
      {onDownload && (
        <span className="preview-link-tail">
          <button
            type="button"
            className="download-link preview-link-download"
            aria-label={t("Скачать {{name}}", { name: location })}
            title={t("Скачать")}
            aria-busy={busy}
            aria-disabled={busy || undefined}
            onClick={(event) => void download(event.currentTarget)}
          >
            {busy ? <span className="spinner small" /> : <ArrowDownIcon />}
          </button>
        </span>
      )}
      {failure?.within ? createPortal(alert, failure.within) : alert}
    </span>
  );
}

function localImageMimeType(path: string): string {
  const extension = path.split(".").at(-1)?.toLowerCase();
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  return `image/${extension || "png"}`;
}

function CopyableCodeBlock({ children }: { children?: React.ReactNode }) {
  const { t } = useI18n();
  const preRef = useRef<HTMLPreElement>(null);
  const timerRef = useRef<number | null>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  async function copy() {
    const text = (preRef.current?.textContent ?? "").replace(/\n$/, "");
    try {
      await copyText(text);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopyState("idle"), 1_800);
  }

  const label =
    copyState === "copied"
      ? t("Блок скопирован")
      : copyState === "failed"
        ? t("Не удалось скопировать блок")
        : t("Копировать блок");

  return (
    <div className="markdown-code-block" data-copy-state={copyState}>
      <pre ref={preRef}>{children}</pre>
      <button
        type="button"
        className="markdown-code-copy"
        aria-label={label}
        aria-live="polite"
        title={label}
        onClick={() => void copy()}
      >
        {copyState === "copied" ? <CheckIcon /> : <CopyIcon />}
      </button>
    </div>
  );
}

function DownloadLink({
  href,
  path,
  title,
  onDownload,
  children,
}: {
  href: string;
  path: string;
  title?: string;
  onDownload(path: string): Promise<void>;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const busyRef = useRef(false);

  async function download() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await onDownload(path);
    } catch {
      setFailed(true);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <span className="download-link-container">
      <a
        href={href}
        title={title}
        className="download-link"
        aria-busy={busy}
        aria-disabled={busy}
        onClick={(event) => {
          event.preventDefault();
          void download();
        }}
      >
        {children}
        {busy && <span className="download-link-status working-text"> — {t("скачиваем…")}</span>}
      </a>
      {failed && (
        <span className="download-link-error" role="alert">
          {t("Не удалось скачать файл. Нажмите ещё раз.")}
        </span>
      )}
    </span>
  );
}

export function SearchHistoryView({
  target,
  cwd,
  onReturn,
}: {
  target: SearchTarget;
  cwd?: string;
  onReturn(): void;
}) {
  const { api, state } = useConnection();
  const { language, t } = useI18n();
  const [turn, setTurn] = useState<TurnView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const highlight = useRef<HTMLDivElement>(null);
  const instanceId = state.snapshot?.instanceId;
  const { threadId, occurrence } = target;
  useEffect(() => {
    let active = true;
    setTurn(null);
    setError(null);
    if (target.instanceId && instanceId && target.instanceId !== instanceId) {
      setError(t("Сервер перезапущен. Повторите поиск, чтобы открыть фрагмент."));
      return;
    }
    void api
      .readSearchTurn(threadId, occurrence.turnId, occurrence.turnCursor)
      .then((response) => {
        if (!active) return;
        if (instanceId && response.instanceId !== instanceId) {
          setError(t("Сервер перезапущен. Повторите поиск, чтобы открыть фрагмент."));
        } else {
          setTurn(response.turn);
        }
      })
      .catch((caught: unknown) => {
        if (active)
          setError(
            caught instanceof Error
              ? localizeKnownServerText(language, caught.message)
              : t("Не удалось загрузить фрагмент"),
          );
      });
    return () => {
      active = false;
    };
  }, [
    api,
    instanceId,
    language,
    occurrence.turnId,
    occurrence.turnCursor,
    retry,
    t,
    target.instanceId,
    threadId,
  ]);
  useLayoutEffect(() => {
    highlight.current?.scrollIntoView?.({ block: "center" });
  }, [turn, occurrence.itemId]);
  const messages =
    turn?.items
      .filter(
        (item) =>
          item.type === "userMessage" || item.type === "agentMessage" || item.type === "plan",
      )
      .filter(hasVisibleActivity) ?? [];
  return (
    <div className="search-history-view">
      <div className="search-history-banner" role="note">
        <div>
          <strong>{t("Фрагмент из истории")}</strong>
          <p className="search-context">{target.query}</p>
        </div>
        <button type="button" onClick={onReturn}>
          {t("К текущему диалогу")}
        </button>
      </div>
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <button type="button" onClick={() => setRetry((value) => value + 1)}>
            {t("Повторить")}
          </button>
        </div>
      ) : !turn ? (
        <p role="status">
          <span className="working-text">{t("Загрузка…")}</span>
        </p>
      ) : (
        <>
          {!messages.some((item) => item.id === occurrence.itemId) && (
            <p role="status">
              {t("Найденное сообщение больше недоступно. Можно вернуться к текущему диалогу.")}
            </p>
          )}
          {messages.map((item) => (
            <div
              key={item.id}
              ref={item.id === occurrence.itemId ? highlight : undefined}
              className={item.id === occurrence.itemId ? "search-history-match" : undefined}
              data-search-item-id={item.id}
            >
              <Activity item={item} cwd={cwd} readOnly />
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function WorkerMemorySavedNotice({
  item,
}: {
  item: Extract<ActivityItem, { type: "workerMemorySaved" }>;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const changes = item.changes ?? [];

  if (!changes.length) {
    return (
      <div className="message worker-memory-notice" role="status">
        <CheckIcon aria-hidden="true" />
        <span>{t("Сохранено в память")}</span>
      </div>
    );
  }

  const metaParts: string[] = [];
  if (item.target === "notes") metaParts.push(t("Рабочие заметки"));
  else if (item.target === "user") metaParts.push(t("Предпочтения пользователя"));
  if (item.scope === "project") metaParts.push(t("проект"));
  else if (item.scope === "worker") metaParts.push(t("общая память"));
  const meta = metaParts.join(" · ");
  const showActionLabels = changes.some((change) => change.action !== "add");

  return (
    <div className="message worker-memory-notice worker-memory-notice-expandable">
      <button
        type="button"
        className="worker-memory-toggle"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((current) => !current)}
      >
        <CheckIcon className="worker-memory-check" aria-hidden="true" />
        <span>{t("Сохранено в память")}</span>
        <ChevronDownIcon className="worker-memory-chevron" aria-hidden="true" />
      </button>
      <div id={panelId} className="worker-memory-card" hidden={!expanded}>
        {expanded && (
          <>
            {meta && <p className="worker-memory-meta">{meta}</p>}
            <ul className="worker-memory-changes">
              {changes.map((change, index) => {
                const actionLabel =
                  change.action === "patch"
                    ? t("Обновлено")
                    : change.action === "remove"
                      ? t("Удалено")
                      : t("Добавлено");
                const previousText =
                  change.action === "patch" &&
                  change.previousText &&
                  change.previousText !== change.text
                    ? change.previousText
                    : null;
                return (
                  <li
                    key={`${index}:${change.action}:${change.text}`}
                    className={`worker-memory-change worker-memory-change-${change.action}`}
                  >
                    {showActionLabels && (
                      <span className="worker-memory-change-action">{actionLabel}</span>
                    )}
                    <span className="worker-memory-change-text">{change.text}</span>
                    {previousText && (
                      <span className="worker-memory-change-previous">
                        {t("Было: {{text}}", { text: previousText })}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}

export function Activity({
  item,
  threadId,
  turnId,
  readOnly = true,
  highlighted = false,
  cwd,
  onDownload,
  onOpenArtifact,
  onLoadImage,
  workerJournal = false,
  forkAction,
  footerStatus,
  annotations = [],
  annotationEnabled = false,
  annotationBusy = false,
  onCreateAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
}: {
  item: ActivityItem;
  threadId?: string;
  turnId?: string;
  readOnly?: boolean;
  highlighted?: boolean;
  cwd?: string;
  onDownload?(path: string): Promise<void>;
  onOpenArtifact?(artifact: ArtifactDescriptor, opener: HTMLElement | null): void;
  onLoadImage?: LocalImageLoader;
  workerJournal?: boolean;
  forkAction?: { disabled: boolean; onFork(opener?: HTMLElement): void };
  footerStatus?: React.ReactNode;
  annotations?: PendingAnnotation[];
  annotationEnabled?: boolean;
  annotationBusy?: boolean;
  onCreateAnnotation?(draft: AnnotationDraft): boolean;
  onUpdateAnnotation?(annotationId: string, comment: string): boolean;
  onDeleteAnnotation?(annotationId: string): boolean;
}) {
  const { language, t } = useI18n();
  if (!hasVisibleActivity(item)) return null;
  if (item.type === "userMessage" || item.type === "agentMessage") {
    const message = item.type === "userMessage" ? (workerMessagePresentation(item) ?? item) : item;
    const messageAnnotations = numberedAnnotations(annotations, item.id);
    const content = (
      <article
        className={`message ${item.type}${item.pasteBlocks?.length ? " message-with-pastes" : ""}${highlighted && item.type === "userMessage" ? " task-anchor-highlighted" : ""}`}
        data-message-id={item.type === "userMessage" ? item.id : undefined}
        tabIndex={item.type === "userMessage" ? -1 : undefined}
      >
        {item.type === "userMessage" && <PasteBlocks blocks={item.pasteBlocks} />}
        <div className="message-body">
          {message.text &&
            (item.type === "agentMessage" ? (
              <AnnotatableMarkdownContent
                text={item.text}
                messageId={item.id}
                source="agentMessage"
                cwd={cwd}
                onDownload={onDownload}
                onOpenArtifact={onOpenArtifact}
                onLoadImage={onLoadImage}
                annotations={messageAnnotations}
                enabled={annotationEnabled}
                readOnly={annotationBusy}
                onCreate={onCreateAnnotation}
                onUpdate={onUpdateAnnotation}
                onDelete={onDeleteAnnotation}
              />
            ) : (
              <MarkdownContent
                text={message.text}
                inlinePastes={message.inlinePastes}
                cwd={cwd}
                onDownload={onDownload}
                onOpenArtifact={onOpenArtifact}
                onLoadImage={onLoadImage}
              />
            ))}
          {item.type === "agentMessage" ? (
            <MessageImageGallery />
          ) : (
            item.images.length > 0 && <MessageImages images={item.images} />
          )}
          {(item.files?.length ?? 0) > 0 && (
            <MessageFiles
              files={item.files ?? []}
              cwd={cwd}
              onDownload={onDownload}
              onOpenArtifact={item.type === "agentMessage" ? onOpenArtifact : undefined}
            />
          )}
          {item.type === "agentMessage" &&
            !!item.questions?.length &&
            (threadId && turnId ? (
              <AsyncQuestionCard
                item={item}
                threadId={threadId}
                turnId={turnId}
                readOnly={readOnly}
                key={`${threadId}:${turnId}:${item.questionKey ?? item.id}`}
              />
            ) : (
              item.questions.map((question, index) => <p key={index}>{question.title}</p>)
            ))}
        </div>
        <MessageFooter
          text={item.type === "userMessage" ? copyPastedMessage(message.text, message) : item.text}
          markdown={item.type === "agentMessage"}
          timestamp={item.timestamp}
          forkAction={item.type === "agentMessage" ? forkAction : undefined}
          status={
            item.type === "agentMessage" || application.supportsSteering ? footerStatus : undefined
          }
        />
      </article>
    );
    return item.type === "agentMessage" ? (
      <MessageImageProvider
        text={item.text}
        images={item.images}
        cwd={cwd}
        onLoadImage={onLoadImage}
        onDownload={onDownload}
      >
        {content}
      </MessageImageProvider>
    ) : (
      content
    );
  }
  if (item.type === "reasoning") {
    if (application.supportsSteering) {
      return (
        <article className="message agentMessage">
          <div className="message-body">
            <MarkdownContent
              text={item.text}
              cwd={cwd}
              onDownload={onDownload}
              onOpenArtifact={onOpenArtifact}
              onLoadImage={onLoadImage}
            />
          </div>
          <MessageFooter text={item.text} timestamp={item.timestamp} markdown />
        </article>
      );
    }
    return (
      <ActivityDetails icon={<MoreIcon />} title={t("Рассуждение")} status={item.status}>
        <MarkdownContent
          text={item.text}
          cwd={cwd}
          onDownload={onDownload}
          onOpenArtifact={onOpenArtifact}
          onLoadImage={onLoadImage}
        />
      </ActivityDetails>
    );
  }
  if (item.type === "plan") {
    const messageAnnotations = numberedAnnotations(annotations, item.id);
    return (
      <MessageImageProvider
        text={item.text}
        images={item.images}
        cwd={cwd}
        onLoadImage={onLoadImage}
        onDownload={onDownload}
      >
        <article className="message plan">
          <div className="message-body">
            <div className="activity-label">{t("План")}</div>
            <AnnotatableMarkdownContent
              text={item.text}
              messageId={item.id}
              source="plan"
              cwd={cwd}
              onDownload={onDownload}
              onOpenArtifact={onOpenArtifact}
              onLoadImage={onLoadImage}
              annotations={messageAnnotations}
              enabled={annotationEnabled}
              readOnly={annotationBusy}
              onCreate={onCreateAnnotation}
              onUpdate={onUpdateAnnotation}
              onDelete={onDeleteAnnotation}
            />
            <MessageImageGallery />
          </div>
          <MessageFooter
            text={item.text}
            timestamp={item.timestamp}
            forkAction={forkAction}
            status={footerStatus}
            markdown
          />
        </article>
      </MessageImageProvider>
    );
  }
  if (item.type === "userInputResponse") {
    const text = item.entries.flatMap((entry) => [entry.question, ...entry.answers]).join("\n");
    return (
      <article className="message userMessage user-input-response">
        <div className="message-body">
          {item.entries.map((entry, index) => (
            <section key={`${index}:${entry.header}:${entry.question}`}>
              {entry.header && <div className="user-input-topic">{entry.header}</div>}
              <p className="user-input-question">{entry.question}</p>
              {entry.answers.map((answer, answerIndex) => (
                <div className="user-input-answer" key={`${answerIndex}:${answer}`}>
                  {answer.replace(/[ \t]+\(Recommended\)$/u, "")}
                </div>
              ))}
            </section>
          ))}
        </div>
        <MessageFooter text={text} timestamp={item.timestamp} />
      </article>
    );
  }
  if (item.type === "planChecklist") {
    return (
      <article className="message plan-checklist">
        <div className="activity-label">{t("Ход работы")}</div>
        {item.explanation && <p>{item.explanation}</p>}
        <ol>
          {item.steps.map((step, index) => {
            const status =
              item.status === "inProgress" || step.status === "completed" ? step.status : "pending";
            return (
              <li className={status} key={`${index}:${step.step}`}>
                <input
                  aria-label={status === "completed" ? t("Выполнено") : t("Не выполнено")}
                  checked={status === "completed"}
                  readOnly
                  tabIndex={-1}
                  type="checkbox"
                />
                <span
                  className={
                    status === "inProgress" ? "working-text working-text-strong" : undefined
                  }
                >
                  {step.step}
                </span>
              </li>
            );
          })}
        </ol>
      </article>
    );
  }
  if (item.type === "subagentLaunch") {
    if (isNativeSubagentLaunch(item)) return <NativeSubagentLaunchCard items={[item]} />;
    const label =
      item.status === "failed"
        ? t("Не удалось запустить субагента")
        : item.status === "inProgress"
          ? t("Запуск субагента")
          : t("Запущен субагент");
    return (
      <article className="message orchestration-notice">
        <div className="activity-label">
          <span className={item.status === "inProgress" ? "working-text" : undefined}>{label}</span>
        </div>
        <ul>
          <li>
            {item.threadId ? (
              <Link to={`/threads/${encodeURIComponent(item.threadId)}`}>{item.title}</Link>
            ) : (
              <strong>{item.title}</strong>
            )}
            {item.status !== "completed" && (
              <span className={item.status === "failed" ? undefined : "working-text"}>
                {item.status === "failed" ? t("Ошибка") : t("Выполняется")}
              </span>
            )}
          </li>
        </ul>
      </article>
    );
  }
  if (item.type === "workerMemorySaved") {
    return <WorkerMemorySavedNotice item={item} />;
  }
  if (item.type === "orchestrationNotice") {
    return (
      <article className="message orchestration-notice">
        <div className="activity-label">
          {item.agents.length === 1
            ? t("Получен результат субагента")
            : t("Получены результаты субагентов")}
        </div>
        <ul>
          {item.agents.map((agent) => {
            const resultStatus = agent.result?.outcome
              ? orchestrationResultOutcomeLabel(agent.result.outcome, t)
              : orchestrationOutcomeLabel(agent.outcome, t);
            const visibleChangedPaths = agent.changedPaths?.slice(
              0,
              ORCHESTRATION_CHANGED_PATH_LIMIT,
            );
            const changedPathCount = Math.max(
              visibleChangedPaths?.length ?? 0,
              agent.changedPathCount ?? agent.changedPaths?.length ?? 0,
            );
            return (
              <li className="orchestration-result" key={agent.taskId ?? agent.threadId}>
                <div className="orchestration-result-heading">
                  <Link to={`/threads/${encodeURIComponent(agent.threadId)}`}>
                    {agent.nickname ? `${agent.nickname} · ${agent.title}` : agent.title}
                  </Link>
                  <span
                    aria-label={t("Статус результата: {{status}}", { status: resultStatus })}
                    className="orchestration-result-status"
                  >
                    {resultStatus}
                  </span>
                </div>
                {(agent.result ||
                  agent.budgetReason ||
                  agent.failureReason ||
                  agent.changedPaths?.length ||
                  agent.workspaceIntegrationStatus) && (
                  <div className="orchestration-result-details">
                    {agent.result?.summary && <p>{agent.result.summary}</p>}
                    {agent.result?.checks?.length ? (
                      <ul
                        aria-label={t("Проверки результата")}
                        className="orchestration-result-checks"
                      >
                        {agent.result.checks.map((check, index) => (
                          <li key={`${index}:${check.name}`}>
                            <span>{check.name}</span>
                            <span className="orchestration-result-check-status">
                              {orchestrationCheckStatusLabel(check.outcome, t)}
                            </span>
                            {check.details && <small>{check.details}</small>}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {agent.budgetReason && (
                      <div className="orchestration-result-meta">
                        <strong>{t("Лимит")}</strong>
                        <span>
                          {agent.budgetReason === "timeout"
                            ? t("Истекло время")
                            : t("Исчерпан бюджет токенов")}
                        </span>
                      </div>
                    )}
                    {agent.failureReason && (
                      <div className="orchestration-result-meta">
                        <strong>{t("Причина")}</strong>
                        <span>{agent.failureReason}</span>
                      </div>
                    )}
                    {visibleChangedPaths?.length ? (
                      <div className="orchestration-result-meta">
                        <strong>{t("Изменения")}</strong>
                        <ul
                          aria-label={t("Изменённые файлы")}
                          className="orchestration-result-paths"
                        >
                          {visibleChangedPaths.map((path) => (
                            <li key={path}>
                              <code>{path}</code>
                            </li>
                          ))}
                        </ul>
                        {changedPathCount > visibleChangedPaths.length && (
                          <small>
                            {t("Показано {{shown}} из {{total}}", {
                              shown: visibleChangedPaths.length,
                              total: changedPathCount,
                            })}
                          </small>
                        )}
                      </div>
                    ) : null}
                    {agent.workspaceIntegrationStatus && (
                      <div className="orchestration-result-meta">
                        <strong>{t("Рабочая папка")}</strong>
                        <span>
                          {orchestrationWorkspaceIntegrationLabel(
                            agent.workspaceIntegrationStatus,
                            t,
                          )}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </article>
    );
  }
  if (item.type === "command") {
    if (workerJournal) {
      const { label, icon, file } = commandLabel(item);
      const Icon = journalCommandIcons[icon];
      const status = item.exitCode !== null && item.exitCode !== 0 ? "failed" : item.status;
      return (
        <ActivityDetails
          icon={<Icon />}
          title={t(label, file ? { file } : undefined)}
          status={status}
          journalRow
        >
          <pre>{[item.command && `$ ${item.command}`, item.output].filter(Boolean).join("\n")}</pre>
          {item.exitCode !== null && item.exitCode !== 0 && <small>exit {item.exitCode}</small>}
        </ActivityDetails>
      );
    }
    return (
      <ActivityDetails
        icon={<TerminalIcon />}
        title={item.command || t("Выполнена команда")}
        status={item.status}
        technicalTitle={Boolean(item.command)}
      >
        {item.cwd && <div className="path">{item.cwd}</div>}
        <pre>{item.output || `$ ${item.command}`}</pre>
        {item.exitCode !== null && <small>exit {item.exitCode}</small>}
      </ActivityDetails>
    );
  }
  if (item.type === "fileChange") {
    return (
      <ActivityDetails
        icon={<FileIcon />}
        title={item.path ? t("Изменён {{path}}", { path: item.path }) : t("Изменены файлы")}
        status={item.status}
      >
        <pre>{item.patch}</pre>
      </ActivityDetails>
    );
  }
  if (item.type === "tool") {
    return (
      <ActivityDetails icon={<ToolIcon />} title={item.title} status={item.status}>
        {item.detail && <p>{localizeKnownServerText(language, item.detail)}</p>}
        {Boolean(item.images?.length) && (
          <MessageImageProvider
            text=""
            images={item.images}
            toolImages
            cwd={cwd}
            onLoadImage={onLoadImage}
            onDownload={onDownload}
          >
            <MessageImageGallery />
          </MessageImageProvider>
        )}
      </ActivityDetails>
    );
  }
  if (item.type === "error" || item.type === "unsupported") {
    return (
      <article
        className={`error-banner activity-error${item.failureKind === "modelCapacity" ? " activity-capacity" : ""}`}
      >
        <strong>{item.type === "unsupported" ? t("Несовместимое событие") : t("Ошибка")}</strong>
        <p>{localizeKnownServerText(language, item.message)}</p>
      </article>
    );
  }
  return null;
}

const MemoizedActivity = memo(Activity);

const journalCommandIcons = {
  team: TeamIcon,
  worker: WorkerIcon,
  check: CheckIcon,
  branch: GitBranchIcon,
  read: FileIcon,
  search: SearchIcon,
  terminal: TerminalIcon,
};

type NumberedAnnotation = {
  annotation: PendingAnnotation;
  number: number;
};

type AnnotationPosition = {
  left: number;
  top: number;
};

type SelectionDraft = AnnotationPosition & {
  quote: string;
  startOffset: number;
  endOffset: number;
  anchorTop: number;
};

type AnnotationEditor =
  | ({ mode: "new" } & SelectionDraft)
  | ({ mode: "existing"; annotationId: string; anchorTop: number } & AnnotationPosition);

function numberedAnnotations(
  annotations: PendingAnnotation[],
  messageId: string,
): NumberedAnnotation[] {
  return annotations.flatMap((annotation, index) =>
    annotation.messageId === messageId ? [{ annotation, number: index + 1 }] : [],
  );
}

function AnnotatableMarkdownContent({
  text,
  messageId,
  source,
  cwd,
  onDownload,
  onOpenArtifact,
  onLoadImage,
  annotations,
  enabled,
  readOnly,
  onCreate,
  onUpdate,
  onDelete,
}: {
  text: string;
  messageId: string;
  source: "agentMessage" | "plan";
  cwd?: string;
  onDownload?(path: string): Promise<void>;
  onOpenArtifact?(artifact: ArtifactDescriptor, opener: HTMLElement | null): void;
  onLoadImage?: LocalImageLoader;
  annotations: NumberedAnnotation[];
  enabled: boolean;
  readOnly: boolean;
  onCreate?(draft: AnnotationDraft): boolean;
  onUpdate?(annotationId: string, comment: string): boolean;
  onDelete?(annotationId: string): boolean;
}) {
  const { t } = useI18n();
  const { message: annotationFontSize } = useTypography();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLFormElement>(null);
  const pointerTypeRef = useRef("");
  const pressedRef = useRef(false);
  const [selectionDraft, setSelectionDraft] = useState<SelectionDraft | null>(null);
  const [editor, setEditor] = useState<AnnotationEditor | null>(null);
  const [comment, setComment] = useState("");
  const [markerPositions, setMarkerPositions] = useState<Record<string, AnnotationPosition>>({});

  const saveEditor = useCallback(() => {
    if (!editor) return true;
    const value = comment.trim();
    if (!value) {
      setEditor(null);
      return true;
    }
    const saved =
      editor.mode === "new"
        ? onCreate?.({
            messageId,
            source,
            quote: editor.quote,
            startOffset: editor.startOffset,
            endOffset: editor.endOffset,
            comment: value,
          })
        : onUpdate?.(editor.annotationId, value);
    if (saved) setEditor(null);
    return Boolean(saved);
  }, [comment, editor, messageId, onCreate, onUpdate, source]);

  const readSelection = useCallback((): SelectionDraft | null => {
    if (!enabled || editor) return null;
    const content = contentRef.current;
    const surface = surfaceRef.current;
    const selection = window.getSelection();
    if (!content || !surface || !selection || selection.rangeCount !== 1 || selection.isCollapsed) {
      return null;
    }
    // A drag back past the first line, or a triple click on the last paragraph, leaves the
    // selection running over the edge of the message: annotate the part inside it.
    const range = content.contains(selection.anchorNode)
      ? rangeWithin(content, selection.getRangeAt(0))
      : selection.getRangeAt(0);
    const quote = range.toString();
    const offsets = quote.trim() ? rangeOffsets(content, range) : null;
    if (!offsets) return null;
    const rect = safeRangeRect(range, content);
    const surfaceRect = surface.getBoundingClientRect();
    return {
      quote,
      ...offsets,
      left: clampPopoverLeft(rect.left + rect.width / 2 - surfaceRect.left, surface.clientWidth),
      top: rect.bottom - surfaceRect.top + 8,
      anchorTop: rect.top - surfaceRect.top,
    };
  }, [editor, enabled]);

  const openNewEditor = useCallback((draft: SelectionDraft) => {
    setComment("");
    setSelectionDraft(null);
    setEditor({ mode: "new", ...draft });
  }, []);

  const captureSelection = useCallback(() => {
    const draft = readSelection();
    if (draft) openNewEditor(draft);
  }, [openNewEditor, readSelection]);

  const positionMarkers = useCallback(() => {
    const content = contentRef.current;
    const surface = surfaceRef.current;
    if (!content || !surface) return;
    const surfaceRect = surface.getBoundingClientRect();
    const next: Record<string, AnnotationPosition> = {};
    const occupied: AnnotationPosition[] = [];
    for (const { annotation } of annotations) {
      const range = resolveAnnotationRange(content, annotation);
      if (!range) continue;
      const rect = safeRangeRect(range, content);
      const position = {
        left: Math.max(0, Math.min(rect.right - surfaceRect.left + 4, surface.clientWidth - 22)),
        top: Math.max(0, rect.bottom - surfaceRect.top - 20),
      };
      while (
        occupied.some(
          (candidate) =>
            Math.abs(candidate.left - position.left) < 22 &&
            Math.abs(candidate.top - position.top) < 22,
        )
      ) {
        position.left += 22;
      }
      occupied.push(position);
      next[annotation.id] = position;
    }
    setMarkerPositions(next);
  }, [annotations]);

  useLayoutEffect(() => {
    positionMarkers();
  }, [positionMarkers, text]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(positionMarkers);
    observer?.observe(content);
    window.addEventListener("resize", positionMarkers);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", positionMarkers);
    };
  }, [positionMarkers]);

  useEffect(() => {
    if (
      readOnly ||
      (editor?.mode === "existing" &&
        !annotations.some(({ annotation }) => annotation.id === editor.annotationId))
    ) {
      setEditor(null);
    }
  }, [annotations, editor, readOnly]);

  useEffect(() => {
    if (!enabled) setSelectionDraft(null);
  }, [enabled]);

  useEffect(() => {
    if (!enabled || editor) return;
    let timer: number | null = null;
    // The system selection handles send no pointer events, so a touch selection is only
    // visible through selectionchange. It offers an action instead of opening the editor
    // at once, which would take the selection away while the handles are still moved.
    const selectionChanged = () => {
      if (pointerTypeRef.current !== "touch") return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => setSelectionDraft(readSelection()), 80);
    };
    document.addEventListener("selectionchange", selectionChanged);
    return () => {
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("selectionchange", selectionChanged);
    };
  }, [editor, enabled, readSelection]);

  useEffect(() => {
    if (!enabled) return;
    // A drag that selects text can be released anywhere: backwards it runs past the first
    // letter, out of the message, and the release goes to whatever lies under the pointer.
    const released = (event: PointerEvent) => {
      const pressed = pressedRef.current;
      pressedRef.current = false;
      const inside = event.target instanceof Node && contentRef.current?.contains(event.target);
      if (event.pointerType !== "touch" && (pressed || inside)) {
        window.setTimeout(captureSelection, 0);
      }
    };
    document.addEventListener("pointerup", released);
    return () => document.removeEventListener("pointerup", released);
  }, [captureSelection, enabled]);

  const positionEditor = useCallback(() => {
    const form = editorRef.current;
    const surface = surfaceRef.current;
    if (!editor || !form || !surface) return;
    const viewport = window.visualViewport;
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportWidth = viewport?.width ?? window.innerWidth;
    const viewportHeight = viewport?.height ?? window.innerHeight;
    const scrollBounds = surface.closest(".conversation-scroll")?.getBoundingClientRect();
    // The header, the composer and its scroll button float over the history, and the keyboard
    // lifts the composer over the place the editor opened at: stay in the clear between them.
    const pane = surface.closest(".conversation-pane");
    const headerBottom = Math.max(
      pane?.querySelector(".workspace-header")?.getBoundingClientRect().bottom ?? viewportTop,
      pane?.querySelector(".task-anchor")?.getBoundingClientRect().bottom ?? viewportTop,
    );
    const composerTop = Math.min(
      ...Array.from(
        pane?.querySelectorAll(".composer, .scroll-to-bottom") ?? [],
        (element) => element.getBoundingClientRect().top,
      ),
    );
    const left = Math.max(viewportLeft, scrollBounds?.left ?? viewportLeft) + 16;
    const right =
      Math.min(viewportLeft + viewportWidth, scrollBounds?.right ?? viewportLeft + viewportWidth) -
      16;
    const top =
      Math.max(viewportTop, scrollBounds?.top ?? viewportTop, headerBottom ?? viewportTop) + 16;
    const bottom =
      Math.min(
        viewportTop + viewportHeight,
        scrollBounds?.bottom ?? viewportTop + viewportHeight,
        composerTop,
      ) - 16;
    form.style.maxWidth = `${Math.max(0, right - left)}px`;
    const field = form.querySelector("textarea");
    if (field) field.style.maxHeight = `${Math.max(56, Math.min(176, bottom - top - 24))}px`;
    const bounds = surface.getBoundingClientRect();
    const formBounds = form.getBoundingClientRect();
    const center = bounds.left + editor.left;
    form.style.left = `${Math.max(left + formBounds.width / 2, Math.min(center, right - formBounds.width / 2)) - bounds.left}px`;
    const below = bounds.top + editor.top;
    const above = bounds.top + editor.anchorTop - formBounds.height - 8;
    const preferred = below + formBounds.height <= bottom ? below : above;
    form.style.top = `${Math.max(top, Math.min(preferred, bottom - formBounds.height)) - bounds.top}px`;
  }, [editor]);

  const resizeEditor = useCallback(() => {
    const field = editorRef.current?.querySelector("textarea");
    if (!field) return;
    positionEditor();
    const scrollTop = field.scrollTop;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
    field.scrollTop = scrollTop;
    positionEditor();
  }, [positionEditor]);

  useLayoutEffect(() => {
    resizeEditor();
  }, [comment, resizeEditor, annotationFontSize]);

  useLayoutEffect(() => {
    const field = editorRef.current?.querySelector("textarea");
    if (!editor || !field) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
    field.scrollTop = field.scrollHeight;
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    const viewport = window.visualViewport;
    window.addEventListener("resize", resizeEditor);
    document.addEventListener("scroll", positionEditor, true);
    viewport?.addEventListener("resize", resizeEditor);
    viewport?.addEventListener("scroll", positionEditor);
    return () => {
      window.removeEventListener("resize", resizeEditor);
      document.removeEventListener("scroll", positionEditor, true);
      viewport?.removeEventListener("resize", resizeEditor);
      viewport?.removeEventListener("scroll", positionEditor);
    };
  }, [editor, positionEditor, resizeEditor]);

  useEffect(() => {
    const content = contentRef.current;
    const highlights = typeof CSS !== "undefined" ? CSS.highlights : undefined;
    if (!content || !highlights || typeof Highlight === "undefined") return;

    const savedRanges = annotations.flatMap(({ annotation }) => {
      const range = resolveAnnotationRange(content, annotation);
      return range ? [range] : [];
    });
    const activeAnnotation =
      editor?.mode === "existing"
        ? annotations.find(({ annotation }) => annotation.id === editor.annotationId)?.annotation
        : editor;
    const activeRange = activeAnnotation ? resolveAnnotationRange(content, activeAnnotation) : null;
    const groups = [
      { name: "annotation-quote", priority: 0, ranges: savedRanges },
      {
        name: editor?.mode === "new" ? "annotation-selection" : "annotation-active",
        priority: editor?.mode === "new" ? 2 : 1,
        ranges: activeRange ? [activeRange] : [],
      },
    ];
    const ownedHighlights = groups.flatMap(({ name, priority, ranges }) => {
      if (!ranges.length) return [];
      // The registry belongs to the document; other messages share these highlights.
      const highlight = highlights.get(name) ?? new Highlight();
      highlight.priority = priority;
      for (const range of ranges) highlight.add(range);
      highlights.set(name, highlight);
      return [{ name, highlight, ranges }];
    });
    return () => {
      for (const { name, highlight, ranges } of ownedHighlights) {
        for (const range of ranges) highlight.delete(range);
        if (!highlight.size && highlights.get(name) === highlight) highlights.delete(name);
      }
    };
  }, [annotations, editor, text]);

  useEffect(() => {
    if (!editor) return;
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && editorRef.current?.contains(event.target)) return;
      if (!saveEditor()) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [editor, saveEditor]);

  function openExistingEditor(item: NumberedAnnotation) {
    const position = markerPositions[item.annotation.id] ?? { left: 0, top: 0 };
    setComment(item.annotation.comment);
    setEditor({
      mode: "existing",
      annotationId: item.annotation.id,
      left: position.left,
      top: position.top + 28,
      anchorTop: position.top,
    });
  }

  const editedAnnotation =
    editor?.mode === "existing"
      ? annotations.find(({ annotation }) => annotation.id === editor.annotationId)
      : null;

  return (
    <div className="annotation-surface" ref={surfaceRef}>
      <div
        className="message-markdown"
        ref={contentRef}
        onPointerDown={(event) => {
          pointerTypeRef.current = event.pointerType;
          pressedRef.current = enabled && event.pointerType !== "touch";
        }}
        onKeyUp={captureSelection}
      >
        <MarkdownContent
          text={text}
          cwd={cwd}
          onDownload={onDownload}
          onOpenArtifact={onOpenArtifact}
          onLoadImage={onLoadImage}
          linkInlineFiles={source === "agentMessage"}
        />
      </div>
      {annotations.map((item) => {
        const position = markerPositions[item.annotation.id];
        return position ? (
          <button
            type="button"
            className="annotation-marker"
            data-annotation-id={item.annotation.id}
            style={{ left: position.left, top: position.top }}
            aria-label={t("Аннотация {{number}}", { number: item.number })}
            disabled={readOnly}
            onClick={() => openExistingEditor(item)}
            key={item.annotation.id}
          >
            {item.number}
          </button>
        ) : null;
      })}
      {selectionDraft && !editor && (
        <div
          className="selection-actions"
          style={{
            left: selectionDraft.left,
            top: selectionDraft.top + SELECTION_HANDLE_CLEARANCE,
          }}
          onPointerDown={(event) => event.preventDefault()}
        >
          <button
            type="button"
            onClick={() => {
              openNewEditor(selectionDraft);
              window.getSelection()?.removeAllRanges();
            }}
          >
            {t("Аннотация")}
          </button>
        </div>
      )}
      {editor && (
        <form
          ref={editorRef}
          className="annotation-editor"
          style={{ left: editor.left, top: editor.top }}
          onSubmit={(event) => {
            event.preventDefault();
            saveEditor();
          }}
        >
          <textarea
            aria-label={t("Комментарий к выделенному тексту")}
            placeholder={t("Комментарий")}
            rows={2}
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                saveEditor();
              } else if (event.key === "Escape") {
                setEditor(null);
              }
            }}
            onCopy={(event) => {
              const field = event.currentTarget;
              if (editor.mode !== "new" || field.selectionStart !== field.selectionEnd) return;
              event.clipboardData.setData("text/plain", editor.quote);
              event.preventDefault();
            }}
          />
          <div className="annotation-editor-actions">
            <button
              className="annotation-editor-delete"
              type="button"
              aria-label={t("Удалить аннотацию")}
              title={t("Удалить аннотацию")}
              onClick={() => {
                if (!editedAnnotation || onDelete?.(editedAnnotation.annotation.id)) {
                  setEditor(null);
                }
              }}
            >
              <TrashIcon />
            </button>
            <button
              className="annotation-editor-save"
              type="submit"
              aria-label={t("Сохранить аннотацию")}
              title={t("Сохранить аннотацию")}
              disabled={!comment.trim()}
            >
              <SendIcon />
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function safeRangeRect(range: Range, fallback: HTMLElement): DOMRect {
  return typeof range.getBoundingClientRect === "function"
    ? range.getBoundingClientRect()
    : fallback.getBoundingClientRect();
}

function clampPopoverLeft(left: number, width: number): number {
  if (width <= 0) return Math.max(0, left);
  return Math.max(76, Math.min(left, width - 76));
}

// The system selection handles hang about this far below the selected text and
// would cover the corners of the annotation action.
const SELECTION_HANDLE_CLEARANCE = 20;

function ActivityGroup({
  items,
  cwd,
  onDownload,
  onLoadImage,
  onOpenArtifact,
}: {
  items: ActivityItem[];
  cwd: string;
  onDownload(path: string): Promise<void>;
  onLoadImage?: LocalImageLoader;
  onOpenArtifact?(artifact: ArtifactDescriptor, opener: HTMLElement | null): void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const inProgress = items.some((item) => item.status === "inProgress");
  const labels: string[] = [];
  if (items.some((item) => item.type === "command" && item.kind === "read")) {
    labels.push(t("Прочитаны файлы"));
  }
  if (items.some((item) => item.type === "command" && item.kind === "search")) {
    labels.push(t("Выполнен поиск"));
  }
  if (items.some((item) => item.type === "command" && item.kind === "command")) {
    labels.push(t("Выполнены команды"));
  }
  if (items.some((item) => item.type === "fileChange")) labels.push(t("Отредактированы файлы"));
  if (items.some((item) => item.type === "tool")) labels.push(t("Использованы инструменты"));
  return (
    <details className="activity-group" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span className="activity-group-icon">
          <ToolIcon />
        </span>
        <span className={inProgress ? "working-text" : undefined}>
          {labels.join(" · ") || t("Выполнены действия")}
        </span>
        {inProgress && <span className="spinner small" />}
      </summary>
      {open && (
        <div className="activity-group-content">
          {items.map((item) => (
            <MemoizedActivity
              item={item}
              cwd={cwd}
              onDownload={onDownload}
              onLoadImage={onLoadImage}
              onOpenArtifact={onOpenArtifact}
              key={item.id}
            />
          ))}
        </div>
      )}
    </details>
  );
}

const MemoizedActivityGroup = memo(ActivityGroup);

function TurnActivityDisclosure({
  turn,
  active,
  waitingForUserInput,
  capacityRetryAt,
  items,
  loaded,
  interactive,
  workerJournal,
  statusInFooter,
  onLoad,
  cwd,
  onDownload,
  onLoadImage,
  onOpenArtifact,
  children,
}: {
  children(status: React.ReactNode, journal: React.ReactNode): React.ReactNode;
  turn: TurnView;
  active: boolean;
  waitingForUserInput: boolean;
  capacityRetryAt?: number;
  items: ActivityItem[];
  loaded: boolean;
  interactive: boolean;
  workerJournal: boolean;
  statusInFooter: boolean;
  onLoad(turnId: string): Promise<void>;
  cwd: string;
  onDownload(path: string): Promise<void>;
  onLoadImage?: LocalImageLoader;
  onOpenArtifact?(artifact: ArtifactDescriptor, opener: HTMLElement | null): void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const loadAttempted = useRef(false);
  const journalId = useId();
  const visibleItems = items.filter(hasVisibleActivity);

  const load = useCallback(() => {
    if (loading || loaded || loadAttempted.current) return;
    loadAttempted.current = true;
    setLoading(true);
    setError(false);
    void onLoad(turn.id)
      .catch(() => {
        loadAttempted.current = false;
        setError(true);
      })
      .finally(() => setLoading(false));
  }, [loaded, loading, onLoad, turn.id]);

  const canOpen = interactive && (!loaded || visibleItems.length > 0);
  const status = useMemo(
    () => (
      <TurnActivityStatus
        turn={turn}
        active={active}
        waitingForUserInput={waitingForUserInput}
        capacityRetryAt={capacityRetryAt}
        loading={loading}
        workerJournal={workerJournal}
        statusInFooter={statusInFooter}
        disclosure={
          canOpen
            ? {
                open,
                journalId,
                onToggle: () => {
                  setOpen(!open);
                  if (!open) load();
                },
              }
            : undefined
        }
      />
    ),
    [
      turn,
      active,
      waitingForUserInput,
      capacityRetryAt,
      loading,
      canOpen,
      open,
      journalId,
      load,
      workerJournal,
      statusInFooter,
    ],
  );
  if (!active && turn.status === "inProgress" && !turn.backgroundCommand) {
    return children(null, null);
  }
  const journal = canOpen ? (
    <div
      className={`turn-activity-journal${workerJournal ? " worker-activity-journal" : ""}`}
      id={journalId}
      hidden={!open}
    >
      {open && (
        <>
          {error && (
            <button type="button" className="history-retry" onClick={load}>
              {t("Повторить загрузку технических деталей")}
            </button>
          )}
          {loaded &&
            visibleItems.map((item) => (
              <MemoizedActivity
                item={item}
                cwd={cwd}
                onDownload={onDownload}
                onLoadImage={onLoadImage}
                onOpenArtifact={onOpenArtifact}
                workerJournal={workerJournal}
                key={item.id}
              />
            ))}
        </>
      )}
    </div>
  ) : null;
  return children(status, journal);
}

export function QueuedMessages({
  messages,
  action,
  canSendNow = true,
  onSendNow,
  onUpdate,
  onDelete,
  inTimeline = false,
  onRetry,
  cwd,
  onDownload,
  onOpenArtifact,
  onLoadImage,
}: {
  onLoadImage?: LocalImageLoader;
  cwd?: string;
  onDownload?(path: string): Promise<void>;
  onOpenArtifact?(artifact: ArtifactDescriptor, opener: HTMLElement | null): void;
  messages: QueuedMessageView[];
  action: QueueAction | null;
  canSendNow?: boolean;
  onSendNow(messageId: string): Promise<boolean>;
  onUpdate(messageId: string, value: string, pastes?: PastedText): Promise<boolean>;
  onDelete(messageId: string): Promise<boolean>;
  inTimeline?: boolean;
  onRetry?(messageId: string): Promise<void>;
}) {
  const { language, t } = useI18n();
  const { message: messageFontSize } = useTypography();
  const [editor, setEditor] = useState<({ messageId: string; value: string } & PastedText) | null>(
    null,
  );
  const editorFieldRef = useRef<HTMLTextAreaElement>(null);
  const nativeFieldSizing = useMemo(
    () => typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"),
    [],
  );
  const resizeEditor = useCallback(() => {
    const field = editorFieldRef.current;
    if (!field || nativeFieldSizing) return;
    const scrollTop = field.scrollTop;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
    field.scrollTop = scrollTop;
  }, [nativeFieldSizing]);

  useLayoutEffect(() => {
    resizeEditor();
  }, [editor, resizeEditor, messageFontSize]);

  const editorMessageId = editor?.messageId;
  useEffect(() => {
    const field = editorFieldRef.current;
    if (!editorMessageId || !field || nativeFieldSizing) return;
    let width = field.getBoundingClientRect().width;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            const nextWidth = field.getBoundingClientRect().width;
            if (nextWidth === width) return;
            width = nextWidth;
            resizeEditor();
          });
    observer?.observe(field);
    window.addEventListener("resize", resizeEditor);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", resizeEditor);
    };
  }, [editorMessageId, nativeFieldSizing, resizeEditor]);

  useEffect(() => {
    if (
      editor &&
      !messages.some(
        (message) =>
          message.id === editor.messageId &&
          !message.readOnly &&
          message.confirmed &&
          message.status === "queued",
      )
    ) {
      setEditor(null);
    }
  }, [editor, messages]);

  if (!messages.length) return null;
  return (
    <section
      className={inTimeline ? "outgoing-messages" : "queued-messages"}
      aria-label={t("Очередь сообщений")}
    >
      {!inTimeline && (
        <header className="queued-messages-header">
          <span>{t("Очередь сообщений")}</span>
          <span className="queued-messages-count">
            <span aria-hidden="true">·</span>
            {messages.length}
          </span>
        </header>
      )}
      <div className="queued-messages-list">
        {messages.map((message, index) => {
          const worker = workerMessagePresentation(message);
          const visibleMessage = worker ?? message;
          const prefix = worker?.prefix ?? "";
          const readOnly = Boolean(message.readOnly);
          const startingWorker = worker?.prefix === null;
          const editing = !readOnly && editor?.messageId === message.id;
          const busy = action?.messageId === message.id;
          const actionsDisabled =
            action !== null || !message.confirmed || message.status === "dispatching";
          const retryUnconfirmed =
            message.confirmed && message.status === "dispatching" && Boolean(message.deliveryError);
          const editValue = editing ? editor.value : "";
          const canSave =
            Boolean(
              editValue.trim() ||
              message.images?.length ||
              message.files?.length ||
              editor?.pasteBlocks?.length,
            ) &&
            (editValue.trim() !== visibleMessage.text ||
              JSON.stringify(pastedText(editor ?? {})) !==
                JSON.stringify(pastedText(visibleMessage)));
          const idleStatus = t("В очереди");
          const status = message.deliveryError
            ? localizeKnownServerText(language, message.deliveryError.message)
            : !message.confirmed
              ? t("Добавляется…")
              : action?.messageId === message.id && action.kind === "delete"
                ? t("Удаляем…")
                : action?.messageId === message.id && action.kind === "update"
                  ? t("Сохраняем…")
                  : message.status === "dispatching" ||
                      (action?.messageId === message.id && action.kind === "send")
                    ? t("Отправляется…")
                    : idleStatus;
          const statusWorking = !message.deliveryError && status !== idleStatus;
          return (
            <article
              className={`queued-message message userMessage${message.pasteBlocks?.length ? " message-with-pastes" : ""}${editing ? " queued-message-editing" : ""}`}
              data-message-id={message.id}
              key={message.id}
            >
              {!inTimeline && (
                <span className="queued-message-order" aria-hidden="true">
                  {String(index + 1).padStart(2, "0")}
                </span>
              )}
              {!editing && <PasteBlocks blocks={message.pasteBlocks} />}
              <div className="queued-message-content message-body">
                {editing ? (
                  <div className="queued-message-editor">
                    <PasteMessageEditor
                      identity={message.id}
                      ref={editorFieldRef}
                      autoFocus
                      aria-label={t("Текст сообщения в очереди")}
                      rows={1}
                      value={{ input: editValue, ...pastedText(editor ?? {}) }}
                      disabled={busy}
                      onValueChange={(next) =>
                        setEditor({ messageId: message.id, value: next.input, ...pastedText(next) })
                      }
                    />
                    <div className="queued-message-editor-actions">
                      <button type="button" disabled={busy} onClick={() => setEditor(null)}>
                        {t("Отмена")}
                      </button>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy || !canSave}
                        onClick={() => {
                          void onUpdate(
                            message.id,
                            prefix + editValue,
                            message.inlinePastes?.length ||
                              message.pasteBlocks?.length ||
                              editor?.inlinePastes?.length ||
                              editor?.pasteBlocks?.length
                              ? {
                                  inlinePastes: prefix
                                    ? replacePasteRanges(editor?.inlinePastes, 0, 0, prefix.length)
                                    : (editor?.inlinePastes ?? []),
                                  pasteBlocks: editor?.pasteBlocks ?? [],
                                }
                              : undefined,
                          ).then((saved) => {
                            if (saved) setEditor(null);
                          });
                        }}
                      >
                        <ActionLabel idle={t("Сохранить")} busy={t("Сохраняем…")} pending={busy} />
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    {(visibleMessage.text || startingWorker) && (
                      <div className="queued-message-text">
                        <MarkdownContent
                          text={startingWorker ? t("Запуск работника") : visibleMessage.text}
                          inlinePastes={visibleMessage.inlinePastes}
                          onLoadImage={onLoadImage}
                          cwd={cwd}
                          onDownload={onDownload}
                          onOpenArtifact={onOpenArtifact}
                        />
                      </div>
                    )}
                    {(message.images?.length ?? 0) > 0 && (
                      <MessageImages images={message.images ?? []} />
                    )}
                    {(message.files?.length ?? 0) > 0 && (
                      <MessageFiles files={message.files ?? []} onDownload={onDownload} />
                    )}
                  </>
                )}
              </div>
              <footer className="message-footer queued-message-footer">
                <div className="queued-message-heading">
                  {inTimeline && (
                    <span
                      className={`outgoing-delivery-status${message.confirmed || message.serverAccepted || message.deliveryError ? "" : " working-text"}`}
                      role="status"
                    >
                      {message.confirmed || message.serverAccepted
                        ? t("В очереди")
                        : message.deliveryError
                          ? t("Сохранено на устройстве")
                          : t("Отправляется…")}
                    </span>
                  )}
                  {(!inTimeline ||
                    message.deliveryError ||
                    busy ||
                    message.status === "dispatching") && (
                    <span
                      className={`queued-message-status${statusWorking ? " working-text" : ""}`}
                      title={status ?? undefined}
                    >
                      {status}
                    </span>
                  )}
                </div>
                {!readOnly && (
                  <div className="queued-message-actions">
                    {(message.deliveryError || !message.confirmed) &&
                      (visibleMessage.text || visibleMessage.pasteBlocks?.length) && (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={t("Скопировать сообщение")}
                          title={t("Скопировать сообщение")}
                          onClick={() =>
                            void copyText(copyPastedMessage(visibleMessage.text, visibleMessage))
                          }
                        >
                          <CopyIcon />
                        </button>
                      )}
                    {onRetry &&
                      !message.confirmed &&
                      !message.serverAccepted &&
                      message.deliveryError && (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={t("Повторить отправку")}
                          disabled={!canSendNow}
                          onClick={() => void onRetry(message.id)}
                        >
                          <RefreshIcon />
                        </button>
                      )}
                    <span className="queued-action-slot">
                      {!editing && !startingWorker && (
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={t("Изменить сообщение в очереди")}
                          title={t("Изменить сообщение в очереди")}
                          disabled={actionsDisabled}
                          onClick={() =>
                            setEditor({
                              messageId: message.id,
                              value: visibleMessage.text,
                              ...pastedText(visibleMessage),
                            })
                          }
                        >
                          <PencilIcon />
                        </button>
                      )}
                    </span>
                    <button
                      type="button"
                      className="icon-button danger"
                      aria-label={t("Удалить сообщение из очереди")}
                      title={t("Удалить сообщение из очереди")}
                      disabled={actionsDisabled}
                      onClick={() => void onDelete(message.id)}
                    >
                      <TrashIcon />
                    </button>
                    <span className="queued-action-slot">
                      {canSendNow && (
                        <button
                          type="button"
                          className="icon-button queued-message-send"
                          aria-label={t(
                            retryUnconfirmed ? "Повторить отправку" : "Отправить сейчас",
                          )}
                          title={t(retryUnconfirmed ? "Повторить отправку" : "Отправить сейчас")}
                          disabled={retryUnconfirmed ? action !== null : actionsDisabled}
                          onClick={() => void onSendNow(message.id)}
                        >
                          {retryUnconfirmed ? <RefreshIcon /> : <SendIcon />}
                        </button>
                      )}
                    </span>
                  </div>
                )}
              </footer>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function MessageImages({ images }: { images: string[] }) {
  const { t } = useI18n();
  const [viewer, setViewer] = useState<{ index: number; opener: HTMLButtonElement } | null>(null);
  const viewerImages = images.map((src, index) => ({
    src,
    alt: t("Изображение {{number}}", { number: index + 1 }),
  }));

  useEffect(() => {
    if (viewer && viewer.index >= images.length) setViewer(null);
  }, [images.length, viewer]);

  return (
    <>
      <div className="message-images">
        {viewerImages.map((image, index) => (
          <button
            type="button"
            className="message-image-preview"
            aria-label={t("Открыть изображение {{number}}", { number: index + 1 })}
            key={`${index}:${image.src.slice(-24)}`}
            onClick={(event) => setViewer({ index, opener: event.currentTarget })}
          >
            <img src={image.src} alt={image.alt} />
          </button>
        ))}
      </div>
      {viewer && (
        <ImageViewer
          images={viewerImages}
          index={viewer.index}
          opener={viewer.opener}
          onIndexChange={(index) => setViewer({ ...viewer, index })}
          onClose={() => setViewer(null)}
        />
      )}
    </>
  );
}

function MessageFiles({
  files,
  cwd,
  onDownload,
  onOpenArtifact,
}: {
  files: ReadonlyArray<{ name: string; path: string }>;
  cwd?: string;
  onDownload?(path: string): Promise<void>;
  onOpenArtifact?: LocalArtifactOpener;
}) {
  const { t } = useI18n();
  return (
    <div className="message-files" aria-label={t("Файлы")}>
      {files.map((file, index) => {
        if (onOpenArtifact) {
          return (
            <PreviewLink
              key={`${index}:${file.path}`}
              cwd={cwd}
              artifact={{ ...fileArtifact(file.path), fileName: file.name }}
              onDownload={onDownload}
              onOpenArtifact={onOpenArtifact}
            >
              {file.name}
            </PreviewLink>
          );
        }
        const content = (
          <>
            <FileIcon />
            <span>{file.name}</span>
          </>
        );
        return onDownload ? (
          <button
            type="button"
            className="message-file"
            key={`${index}:${file.path}`}
            title={t("Скачать файл {{name}}", { name: file.name })}
            onClick={() => void onDownload(file.path)}
          >
            {content}
          </button>
        ) : (
          <span className="message-file" key={`${index}:${file.path}`} title={file.name}>
            {content}
          </span>
        );
      })}
    </div>
  );
}

function MessageFooter({
  text,
  timestamp,
  forkAction,
  markdown = false,
  status,
}: {
  text: string;
  timestamp: number | null;
  forkAction?: { disabled: boolean; onFork(opener?: HTMLElement): void };
  markdown?: boolean;
  status?: React.ReactNode;
}) {
  const { language, t } = useI18n();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);
  const canCopy = Boolean(text.trim());

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  async function copy() {
    try {
      await (markdown ? copyMarkdown(text) : copyText(text));
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopyState("idle"), 1_800);
  }

  return (
    <footer className={`message-footer${status ? " message-footer-with-status" : ""}`}>
      {copyState === "copied" && (
        <span className="message-footer-feedback" role="status">
          {t("Скопировано")}
        </span>
      )}
      {copyState === "failed" && (
        <span className="message-footer-feedback" role="alert">
          {t("Не удалось скопировать")}
        </span>
      )}
      <span className="message-footer-actions">
        {timestamp !== null && (
          <time dateTime={new Date(timestamp).toISOString()}>
            {formatMessageTime(timestamp, language)}
          </time>
        )}
        {canCopy && (
          <button type="button" aria-label={t("Копировать сообщение")} onClick={() => void copy()}>
            <CopyIcon />
          </button>
        )}
        {forkAction && (
          <button
            type="button"
            aria-busy={forkAction.disabled}
            aria-label={t("Создать ответвление отсюда")}
            disabled={forkAction.disabled}
            title={t("Создать ответвление отсюда")}
            onClick={(event) => forkAction.onFork(event.currentTarget)}
          >
            <GitBranchIcon />
          </button>
        )}
      </span>
      {status}
    </footer>
  );
}

function TurnActivityStatus({
  turn,
  progress = turn?.progress,
  active = turn?.status === "inProgress",
  waitingForUserInput = false,
  capacityRetryAt,
  loading = false,
  disclosure,
  workerJournal = false,
  statusInFooter = false,
}: {
  turn?: TurnView;
  progress?: TurnProgress;
  active?: boolean;
  waitingForUserInput?: boolean;
  capacityRetryAt?: number;
  loading?: boolean;
  disclosure?: { open: boolean; journalId: string; onToggle(): void };
  workerJournal?: boolean;
  statusInFooter?: boolean;
}) {
  const { language, t } = useI18n();
  const isActive = active;
  const command = turn?.backgroundCommand;
  const commandWaiting = command?.state === "waiting";
  const capacityFailure =
    turn?.failureKind === "modelCapacity" ||
    turn?.items.some((item) => item.type === "error" && item.failureKind === "modelCapacity");
  const isWaiting = (isActive && waitingForUserInput) || capacityRetryAt !== undefined;
  const retryRemaining = useCountdown(capacityRetryAt);
  const showSpinner = !command && !isWaiting && (isActive || loading);
  const working = isActive && !command && !isWaiting && !capacityFailure;
  const startedAt = turn?.startedAt ?? progress?.startedAt ?? null;
  const elapsedFrom = command?.startedAt ?? startedAt;
  const showElapsed = command ? commandWaiting : isActive && !isWaiting && startedAt !== null;
  const elapsed = useElapsed(elapsedFrom ?? 0, showElapsed, language);
  const duration = turn
    ? (turn.durationMs ??
      (startedAt === null || turn.completedAt === null
        ? null
        : Math.max(0, turn.completedAt - startedAt)))
    : null;
  const commandStatus = command ? backgroundCommandStatus(command, t) : null;
  const label =
    commandStatus?.label ??
    (capacityRetryAt !== undefined
      ? retryRemaining > 0
        ? t(
            "Возникла ошибка перегрузки модели. Продолжаем попытки — следующая через {{duration}}",
            {
              duration: formatDuration(retryRemaining, language),
            },
          )
        : t("Возникла ошибка перегрузки модели. Продолжаем попытки…")
      : isWaiting
        ? t("Ждёт вашего ответа")
        : capacityFailure
          ? isActive
            ? t("Возникла ошибка перегрузки модели. Продолжаем попытки…")
            : t("Перегрузка модели")
          : isActive
            ? progress?.explanation?.trim() || t("Codex работает")
            : turn
              ? turnOutcomeLabel(turn.status, duration, language, t)
              : t("Codex работает"));
  const state =
    commandStatus?.state ??
    (isWaiting || capacityFailure
      ? "waiting"
      : showSpinner
        ? "active"
        : (turn?.status ?? "active"));
  const elapsedTime = showElapsed && (
    <span className="turn-activity-duration" aria-live="off">
      {elapsed}
    </span>
  );
  const content = (
    <>
      {(commandStatus
        ? state !== "completed"
        : isWaiting || showSpinner || turn?.status !== "completed") && (
        <span className={`turn-activity-state turn-activity-state-${state}`} aria-hidden="true">
          {state === "waiting" ? (
            <ClockIcon />
          ) : showSpinner ? (
            <span className="spinner small" />
          ) : state === "failed" ? (
            <XIcon />
          ) : (
            <StopIcon />
          )}
        </span>
      )}
      <span
        className={`turn-activity-phase${working ? " working-text" : ""}`}
        role={command || isActive || isWaiting ? "status" : undefined}
      >
        {label}
      </span>
      {command && elapsedTime}
    </>
  );
  const showWorkerStatus = Boolean(command) || turn?.status !== "completed" || statusInFooter;
  return (
    <div
      className={`turn-activity-row${disclosure ? "" : " turn-activity-static"}${command ? " turn-activity-row-background" : ""}`}
    >
      {disclosure && workerJournal ? (
        <>
          {showWorkerStatus && (
            <span className="turn-activity-copy worker-journal-status">{content}</span>
          )}
          <button
            type="button"
            className="turn-activity-copy turn-activity-toggle worker-journal-toggle"
            aria-expanded={disclosure.open}
            aria-controls={disclosure.journalId}
            aria-busy={loading || undefined}
            title={showWorkerStatus ? undefined : label}
            onClick={disclosure.onToggle}
          >
            <TerminalIcon />
            {t("Журнал действий")}
            <ChevronDownIcon className="activity-chevron" />
          </button>
        </>
      ) : disclosure ? (
        <button
          type="button"
          className="turn-activity-copy turn-activity-toggle"
          aria-label={command ? `${label} — ${t("Технические детали")}` : t("Технические детали")}
          aria-expanded={disclosure.open}
          aria-controls={disclosure.journalId}
          aria-busy={loading || undefined}
          onClick={disclosure.onToggle}
        >
          {content}
        </button>
      ) : (
        <span className="turn-activity-copy">{content}</span>
      )}
      {!command && elapsedTime}
    </div>
  );
}

const backgroundCommandReasonLabels = {
  stopped: "Ожидание фоновой команды остановлено",
  archived: "Ожидание фоновой команды прервано при архивировании",
  restart: "Ожидание фоновой команды прервано перезапуском",
  disconnected: "Соединение потеряно во время ожидания фоновой команды",
  expired: "Истекло время ожидания фоновой команды",
  invalidMarker: "Получен некорректный результат фоновой команды",
  deliveryFailed: "Не удалось передать результат фоновой команды в сессию",
  storageFailed: "Не удалось сохранить состояние фоновой команды",
} as const satisfies Record<
  NonNullable<NonNullable<TurnView["backgroundCommand"]>["reason"]>,
  string
>;

function backgroundCommandStatus(
  command: NonNullable<TurnView["backgroundCommand"]>,
  t: Translate,
): { state: "waiting" | "completed" | "interrupted" | "failed"; label: string } {
  switch (command.state) {
    case "waiting":
      return { state: "waiting", label: t("Ожидание фоновой команды") };
    case "exited":
      if (command.exitCode === 0) {
        return { state: "completed", label: t("Фоновая команда завершилась (код 0)") };
      }
      return {
        state: "failed",
        label:
          command.exitCode === undefined
            ? t("Код завершения фоновой команды неизвестен")
            : t("Ошибка фоновой команды (код {{code}})", { code: command.exitCode }),
      };
    case "cancelled":
      return {
        state: "interrupted",
        label: t(
          command.reason && command.reason !== "stopped"
            ? backgroundCommandReasonLabels[command.reason]
            : "Ожидание фоновой команды отменено",
        ),
      };
    case "failed":
      return {
        state: "failed",
        label: t(
          command.reason
            ? backgroundCommandReasonLabels[command.reason]
            : "Ошибка ожидания фоновой команды",
        ),
      };
  }
}

function turnOutcomeLabel(
  status: TurnView["status"],
  duration: number | null,
  language: UiLanguage,
  t: Translate,
): string {
  if (status === "completed") {
    return duration === null
      ? t("Готово")
      : t("Готово за {{duration}}", { duration: formatDuration(duration, language) });
  }
  if (status === "failed") {
    return duration === null
      ? t("Ошибка")
      : t("Ошибка через {{duration}}", { duration: formatDuration(duration, language) });
  }
  return duration === null
    ? t("Прервано")
    : t("Прервано через {{duration}}", { duration: formatDuration(duration, language) });
}

export function formatMessageTime(timestamp: number, language: UiLanguage = "ru"): string {
  const value = new Date(timestamp);
  const today = new Date();
  const locale = language === "ru" ? "ru-RU" : "en-US";
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(value);
  if (value.toDateString() === today.toDateString()) return time;
  return `${new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric" }).format(value)}, ${time}`;
}

function useCountdown(deadline?: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (deadline === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [deadline]);
  return deadline === undefined ? 0 : Math.max(0, deadline - now);
}

function useElapsed(startedAt: number, active = true, language: UiLanguage = "ru"): string {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active, startedAt]);
  return formatDuration(Math.max(0, now - startedAt), language);
}

function formatDuration(durationMs: number, language: UiLanguage = "ru"): string {
  const seconds = Math.max(0, Math.floor(durationMs / 1_000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (language === "en") {
    if (hours) return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
    return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
  }
  if (hours) return `${hours}ч ${minutes % 60}м ${seconds % 60}с`;
  return minutes ? `${minutes}м ${seconds % 60}с` : `${seconds}с`;
}

function isUserEntry(entry: TurnEntry | undefined): boolean {
  return Boolean(
    entry &&
    !Array.isArray(entry) &&
    (entry.type === "userMessage" || entry.type === "userInputResponse"),
  );
}

// Style adjacent pieces as one surface without reparenting live messages or forms.
// Their keys and DOM nodes survive streaming, question updates and user steering.
function responsePieceClass(entries: TurnEntry[], index: number): string {
  if (isUserEntry(entries[index])) return "turn-entry user-entry";
  const start = index === 0 || isUserEntry(entries[index - 1]);
  const end = isUserEntry(entries[index + 1]);
  return `turn-entry response-piece${start ? " response-start" : ""}${end ? " response-end" : ""}`;
}

function responseSurfaceRows(entries: TurnEntry[]): Array<[number, number]> {
  const rows: Array<[number, number]> = [];
  let start: number | null = null;
  // The final row contains the stable question forms and activity disclosure.
  for (let index = 0; index <= entries.length; index++) {
    if (isUserEntry(entries[index])) {
      if (start !== null) rows.push([start, index]);
      start = null;
    } else {
      start ??= index;
    }
  }
  if (start !== null) rows.push([start, entries.length + 1]);
  return rows;
}

function isThoughtHeadingBlock(block: string): boolean {
  if (block.includes("\n")) return false;
  const trimmed = block.trim();
  if (!trimmed || trimmed.length > 120) return false;
  return (
    /^#{1,6}\s+\S/.test(trimmed) ||
    /^\*\*[^*\n]+\*\*:?$/.test(trimmed) ||
    /^__[^_\n]+__:?$/.test(trimmed)
  );
}

export function latestThoughtBlock(text: string): string {
  const lines = text.split(/\r?\n/);
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;

  const flush = () => {
    while (current.length > 0 && current[0]!.trim() === "") current.shift();
    while (current.length > 0 && current[current.length - 1]!.trim() === "") current.pop();
    if (current.length > 0) {
      blocks.push(current.join("\n"));
    }
    current = [];
  };

  for (const line of lines) {
    if (fenceChar === null) {
      if (line.trim() === "") {
        flush();
        continue;
      }
      const openFence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (openFence) {
        fenceChar = openFence[1]![0] as "`" | "~";
        fenceLength = openFence[1]!.length;
      }
      current.push(line);
    } else {
      current.push(line);
      const closeFence = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (closeFence && closeFence[1]![0] === fenceChar && closeFence[1]!.length >= fenceLength) {
        fenceChar = null;
        fenceLength = 0;
      }
    }
  }
  flush();

  if (!blocks.length) return "";
  const last = blocks[blocks.length - 1]!;
  if (blocks.length >= 2) {
    const previous = blocks[blocks.length - 2]!;
    if (isThoughtHeadingBlock(previous) && !isThoughtHeadingBlock(last)) {
      return `${previous}\n\n${last}`;
    }
  }
  return last;
}

function plainPreviewText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|[^\p{L}\p{N}_])__([^_]+)__(?=$|[^\p{L}\p{N}_])/gu, "$1$2")
    .replace(/(^|[^\p{L}\p{N}_])_([^_]+)_(?=$|[^\p{L}\p{N}_])/gu, "$1$2")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

const TASK_ANCHOR_MIN_READABLE_WIDTH = 300;
const AUTO_CONTINUATION_MESSAGE_PREFIX =
  "Продолжи последнюю незавершённую задачу из сохранённой истории.";

function isAutoContinuationUserMessage(item: { text: string }): boolean {
  return item.text.trimStart().startsWith(AUTO_CONTINUATION_MESSAGE_PREFIX);
}

function taskAnchorText(item: ThoughtGroupItem, t: Translate): string {
  const presented = workerMessagePresentation(item);
  const raw = presented ? presented.text : item.text;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned) return cleaned;
  if (item.pasteBlocks?.length) {
    const paste = item.pasteBlocks[0]!.text.replace(/\s+/g, " ").trim();
    if (paste) return paste;
  }
  if (item.files?.length) return item.files[0]!.name;
  if (item.images.length) return t("Изображений: {{count}}", { count: item.images.length });
  return "";
}

function thoughtStepsLabel(count: number, language: UiLanguage, t: Translate): string {
  const plural = new Intl.PluralRules(language).select(count);
  return t(
    plural === "one" ? "{{count}} шаг" : plural === "few" ? "{{count}} шага" : "{{count}} шагов",
    { count },
  );
}

function TaskAnchor({
  text,
  active,
  waiting,
  statusText,
  startedAt,
  onJump,
}: {
  text: string;
  active: boolean;
  waiting: boolean;
  statusText: string | null;
  startedAt: number | null;
  onJump(): void;
}) {
  const { language, t } = useI18n();
  const showTimer = active && !waiting && startedAt !== null;
  const elapsed = useElapsed(startedAt ?? 0, showTimer, language);
  const showStatus = active || waiting;

  return (
    <button
      type="button"
      className={`task-anchor${showStatus ? " task-anchor-with-status" : " task-anchor-compact"}`}
      title={t("Перейти к сообщению задачи")}
      onClick={onJump}
    >
      <span className="sr-only">{t("Перейти к сообщению задачи")}: </span>
      <span className="task-anchor-body">
        <span className="task-anchor-title">{text}</span>
        {showStatus && (
          <span className="task-anchor-status">
            <span
              className={`task-anchor-status-icon${waiting ? " waiting" : ""}`}
              aria-hidden="true"
            >
              {waiting ? <ClockIcon /> : <span className="spinner small" />}
            </span>
            <span className="task-anchor-status-text">{statusText || t("Codex работает")}</span>
            {showTimer && (
              <>
                <span className="task-anchor-sep" aria-hidden="true">
                  ·
                </span>
                <span className="task-anchor-timer" aria-live="off">
                  {elapsed}
                </span>
              </>
            )}
          </span>
        )}
      </span>
      <span className="task-anchor-arrow" aria-hidden="true">
        <ArrowUpIcon />
      </span>
    </button>
  );
}

function ThoughtCollapseBlock({
  items,
  live,
  cwd,
  onDownload,
  onOpenArtifact,
  onLoadImage,
}: {
  items: ThoughtGroupItem[];
  live: boolean;
  cwd?: string;
  onDownload?(path: string): Promise<void>;
  onOpenArtifact?(artifact: ArtifactDescriptor, opener: HTMLElement | null): void;
  onLoadImage?: LocalImageLoader;
}) {
  const { language, t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const count = items.length;
  const latest = items[count - 1];
  if (!latest) return null;
  const compact = !live && !expanded;
  const liveBlockText = latestThoughtBlock(latest.text);
  const latestPreview = plainPreviewText(liveBlockText) || plainPreviewText(latest.text);
  const stepsLabel = thoughtStepsLabel(count, language, t);
  const hasCompactPreview = compact && latestPreview.length > 0;

  return (
    <article
      className={`message thought-collapse${live ? " thought-collapse-live" : ""}${compact ? " thought-collapse-compact" : ""}${expanded ? " thought-collapse-expanded" : ""}`}
    >
      <button
        type="button"
        className="thought-collapse-toggle"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => setExpanded((value) => !value)}
      >
        <span className="sr-only">{t("Ход мыслей")}: </span>{" "}
        <span className="thought-collapse-header-main">
          {live ? (
            <>
              <span className="thought-dots-shuffle" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              <span className="thought-collapse-meta">
                {expanded ? stepsLabel : t("Шаг {{count}}", { count })}
              </span>
            </>
          ) : hasCompactPreview ? (
            <span className="thought-collapse-summary-preview">{latestPreview}</span>
          ) : (
            <span className="thought-collapse-steps-label">{stepsLabel}</span>
          )}
        </span>
        {hasCompactPreview && (
          <>
            {" "}
            <span className="sr-only">—</span>{" "}
            <span className="thought-collapse-meta">{stepsLabel}</span>
          </>
        )}
        <ChevronDownIcon className="thought-collapse-chevron" />
      </button>
      {live && !expanded && (
        <div className="thought-collapse-live-body" id={bodyId}>
          <div className="thought-collapse-live-clamp">
            <MarkdownContent
              text={liveBlockText || latest.text}
              cwd={cwd}
              onDownload={onDownload}
              onOpenArtifact={onOpenArtifact}
              onLoadImage={onLoadImage}
            />
          </div>
        </div>
      )}
      {!live && !expanded && <div id={bodyId} hidden />}
      {expanded && (
        <div className="thought-collapse-body" id={bodyId}>
          <ol className="thought-collapse-steps">
            {items.map((step, index) => {
              const isCurrent = live && index === count - 1;
              return (
                <li className="thought-collapse-step" key={step.id}>
                  <div
                    className={`thought-collapse-step-label${isCurrent ? " thought-collapse-step-current" : ""}`}
                  >
                    <span>{t("Шаг {{count}}", { count: index + 1 })}</span>
                    {isCurrent && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{t("сейчас")}</span>
                      </>
                    )}
                  </div>
                  <div className="thought-collapse-step-content">
                    <MarkdownContent
                      text={step.text}
                      cwd={cwd}
                      onDownload={onDownload}
                      onOpenArtifact={onOpenArtifact}
                      onLoadImage={onLoadImage}
                    />
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </article>
  );
}

const LIVE_TRAILING_SIGNIFICANT_TYPES = new Set<ActivityItem["type"]>([
  "agentMessage",
  "reasoning",
  "tool",
  "command",
  "fileChange",
  "plan",
  "subagentLaunch",
]);

function hasVisibleResponseContent(item: ActivityItem): boolean {
  if ("text" in item) {
    return Boolean(
      item.text.trim() || item.images.length || (item.files?.length ?? 0) || item.questions?.length,
    );
  }
  return true;
}

function findProtectedAnswerId(
  rawItems: ActivityItem[],
  displayed: ActivityItem[],
  turnStatus: ThreadDetail["turns"][number]["status"],
  supportsSteering: boolean,
): string | null {
  if (turnStatus === "completed") {
    const lastCompletedResponse = [...displayed]
      .reverse()
      .find(
        (item) =>
          (item.type === "agentMessage" || item.type === "plan") &&
          item.status === "completed" &&
          hasVisibleResponseContent(item),
      );
    return lastCompletedResponse?.type === "agentMessage" ? lastCompletedResponse.id : null;
  }
  if (!supportsSteering) return null;
  for (let index = rawItems.length - 1; index >= 0; index -= 1) {
    const item = rawItems[index]!;
    if (!LIVE_TRAILING_SIGNIFICANT_TYPES.has(item.type)) continue;
    if (!hasVisibleResponseContent(item)) continue;
    return item.type === "agentMessage" ? item.id : null;
  }
  return null;
}

function isCollapsibleThought(
  item: ActivityItem,
  protectedAnswerId: string | null,
): item is ThoughtGroupItem {
  if (item.type === "reasoning") return true;
  if (
    item.type === "agentMessage" &&
    item.phase === "commentary" &&
    !item.questions?.length &&
    !item.images.length &&
    !(item.files?.length ?? 0) &&
    item.id !== protectedAnswerId
  ) {
    return true;
  }
  return false;
}

function groupActivities(
  items: ActivityItem[],
  options?: { collapseThoughts?: boolean; protectedAnswerId?: string | null },
): Array<ActivityItem | ActivityItem[] | ThoughtGroupEntry> {
  const collapseThoughts = options?.collapseThoughts !== false;
  const protectedAnswerId = options?.protectedAnswerId ?? null;
  const result: Array<ActivityItem | ActivityItem[] | ThoughtGroupEntry> = [];
  const questionOccurrences = new Map<string, number>();
  let group: ActivityItem[] = [];
  let thoughts: ThoughtGroupItem[] = [];
  const flushGroup = () => {
    if (group.length) result.push(group);
    group = [];
  };
  const flushThoughts = () => {
    if (thoughts.length) {
      result.push({
        type: "thoughtGroup",
        id: `thoughts:${thoughts[0]!.id}`,
        timestamp: thoughts[0]!.timestamp ?? null,
        items: thoughts,
      });
    }
    thoughts = [];
  };
  for (const item of activitiesForDisplay(items)) {
    if (!hasVisibleActivity(item)) continue;
    if (collapseThoughts && isCollapsibleThought(item, protectedAnswerId)) {
      flushGroup();
      thoughts.push(item);
      continue;
    }
    flushThoughts();
    const nativeLaunch = isNativeSubagentLaunch(item);
    if (
      nativeLaunch ||
      (["command", "fileChange", "tool"].includes(item.type) && isTechnicalActivity(item))
    ) {
      if (group.length && isNativeSubagentLaunch(group[0]!) !== nativeLaunch) flushGroup();
      group.push(item);
    } else {
      flushGroup();
      if (item.type === "agentMessage" && item.questionKey) {
        // Repeated identical question sets are independent, while live/history
        // ID aliases must keep the same form state and reply identity.
        const occurrence = questionOccurrences.get(item.questionKey) ?? 0;
        questionOccurrences.set(item.questionKey, occurrence + 1);
        result.push(
          occurrence ? { ...item, questionKey: `${item.questionKey}:${occurrence}` } : item,
        );
      } else {
        result.push(item);
      }
    }
  }
  flushGroup();
  flushThoughts();
  return result;
}

function isTechnicalActivity(item: ActivityItem): boolean {
  if (item.type === "reasoning" && application.supportsSteering) return false;
  return ["reasoning", "command", "fileChange", "tool"].includes(item.type);
}

function activitiesForThreadDisplay(items: ActivityItem[], isSubagent: boolean): ActivityItem[] {
  if (!isSubagent) return items;
  return items.filter(
    (item) =>
      item.type === "userMessage" ||
      item.type === "agentMessage" ||
      item.type === "workerMemorySaved" ||
      isNativeSubagentLaunch(item),
  );
}

function activitiesForDisplay(items: ActivityItem[]): ActivityItem[] {
  const finalAnswerIndex = items.findIndex(
    (item) => item.type === "agentMessage" && item.phase === "final_answer",
  );
  if (finalAnswerIndex < 0) return items;
  const trailingItems = items.slice(finalAnswerIndex + 1);
  const trailingChecklists = trailingItems.filter((item) => item.type === "planChecklist");
  if (!trailingChecklists.length) return items;
  return [
    ...items.slice(0, finalAnswerIndex),
    ...trailingChecklists,
    items[finalAnswerIndex]!,
    ...trailingItems.filter((item) => item.type !== "planChecklist"),
  ];
}

function reconcileVisibleThreadSummary(
  snapshotSummary: ThreadSummary | undefined,
  detail: ThreadDetail | undefined,
  snapshotInstanceId: string | undefined,
  snapshotSequence: number | undefined,
): ThreadSummary | undefined {
  if (!snapshotSummary) return detail?.summary;
  if (!detail) return snapshotSummary;
  const detailVersion = detail.version;
  if (
    detailVersion &&
    detailVersion.instanceId === snapshotInstanceId &&
    snapshotSequence !== undefined &&
    detailVersion.sequence >= snapshotSequence
  ) {
    return detail.summary;
  }
  if (snapshotSummary.currentTurnId) return snapshotSummary;
  if (detail.summary.currentTurnId && detail.summary.updatedAt >= snapshotSummary.updatedAt) {
    return detail.summary;
  }
  return snapshotSummary.updatedAt >= detail.summary.updatedAt ? snapshotSummary : detail.summary;
}

function hasVisibleActivity(item: ActivityItem): boolean {
  if (item.type === "userMessage" && isQuestionReplyDelivery(item)) return false;
  if ("text" in item) {
    const text =
      item.type === "userMessage"
        ? (workerMessagePresentation(item)?.text ?? item.text)
        : item.text;
    return Boolean(
      text.trim() ||
      item.pasteBlocks?.length ||
      item.images.length ||
      (item.files?.length ?? 0) ||
      item.questions?.length,
    );
  }
  return true;
}

function isQuestionReplyDelivery(message: {
  id: string;
  replyToAsyncQuestion?: unknown;
  replyToUserInput?: unknown;
}): boolean {
  return Boolean(
    message.replyToAsyncQuestion ||
    message.replyToUserInput ||
    QUESTION_REPLY_MESSAGE_ID_PREFIXES.some((prefix) => message.id.startsWith(prefix)),
  );
}

function findForkResponseId(turn: TurnView): string | null {
  if (turn.status !== "completed") return null;
  return (
    [...turn.items]
      .reverse()
      .find(
        (item) =>
          (item.type === "agentMessage" || item.type === "plan") &&
          item.status === "completed" &&
          Boolean(item.text.trim()),
      )?.id ?? null
  );
}

function orchestrationOutcomeLabel(
  outcome: "completed" | "failed" | "interrupted",
  t: Translate,
): string {
  if (outcome === "failed") return t("Ошибка");
  if (outcome === "interrupted") return t("Прервана");
  return t("Завершена");
}

function orchestrationResultOutcomeLabel(outcome: string, t: Translate): string {
  switch (outcome) {
    case "success":
      return t("Успешно");
    case "partial":
      return t("Частично");
    case "failed":
      return t("Ошибка");
    case "blocked":
      return t("Заблокировано");
    default:
      return outcome;
  }
}

function orchestrationCheckStatusLabel(status: string, t: Translate): string {
  switch (status) {
    case "passed":
      return t("Пройдена");
    case "failed":
      return t("Ошибка");
    case "notRun":
      return t("Не запускалась");
    default:
      return status;
  }
}

function orchestrationWorkspaceIntegrationLabel(status: string, t: Translate): string {
  switch (status) {
    case "integrated":
      return t("Изменения интегрированы");
    case "ready":
      return t("Изолированная рабочая папка готова");
    case "creating":
    case "integrating":
      return t("Интегрируем изменения");
    case "conflicted":
      return t("Конфликт интеграции");
    case "discarding":
    case "discarded":
      return t("Интеграция не требуется");
    case "recoveryRequired":
      return t("Интеграция требует восстановления");
    default:
      return status;
  }
}

function findLatestPlan(turns: TurnView[] = []) {
  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = turns[turnIndex]!;
    for (let itemIndex = turn.items.length - 1; itemIndex >= 0; itemIndex -= 1) {
      const item = turn.items[itemIndex]!;
      if (item.type !== "plan" || !item.text.trim()) continue;
      const needsUpdate =
        turnIndex !== turns.length - 1 ||
        turn.items
          .slice(itemIndex + 1)
          .some((later) => later.type === "userMessage" || later.type === "userInputResponse");
      return {
        item,
        turn,
        needsUpdate,
        ready: !needsUpdate && turn.status === "completed" && item.status === "completed",
      };
    }
  }
  return null;
}

function findLatestAnnotatable(
  detail: ThreadDetail | undefined,
  currentTurnId: string | null,
): string | null {
  if (!detail || currentTurnId) return null;
  for (const turn of [...detail.turns].reverse()) {
    if (turn.status === "inProgress") continue;
    for (const item of [...turn.items].reverse()) {
      if (
        (item.type === "agentMessage" || item.type === "plan") &&
        item.status === "completed" &&
        Boolean(item.text.trim())
      ) {
        return item.id;
      }
    }
  }
  return null;
}

function tailFollowThresholdPx(): number {
  if (typeof window === "undefined") return TAIL_FOLLOW_THRESHOLD_PX;
  const dpr = window.devicePixelRatio;
  if (!Number.isFinite(dpr) || dpr <= 0) return TAIL_FOLLOW_THRESHOLD_PX;
  if (dpr >= 1 && Math.abs(dpr - Math.round(dpr)) < 0.001) {
    return TAIL_FOLLOW_THRESHOLD_PX;
  }
  return Math.min(4, Math.max(TAIL_FOLLOW_THRESHOLD_PX, 2 + 1 / dpr));
}

function distanceFromTailPx(node: HTMLElement): number {
  return Math.max(0, node.scrollHeight - node.scrollTop - node.clientHeight);
}

function isScrollableVertically(node: HTMLElement): boolean {
  return node.scrollHeight - node.clientHeight > tailFollowThresholdPx();
}

function isAtTail(node: HTMLElement): boolean {
  return distanceFromTailPx(node) <= tailFollowThresholdPx();
}

function isScrollbarPointerDown(
  node: HTMLDivElement,
  event: ReactPointerEvent<HTMLDivElement>,
): boolean {
  if (event.target !== event.currentTarget || event.pointerType === "touch") return false;
  if (event.button !== undefined && event.button !== 0) return false;
  if (!isScrollableVertically(node)) return false;
  const rect = node.getBoundingClientRect();
  if ((rect.width === 0 && rect.height === 0) || (event.clientX === 0 && event.clientY === 0)) {
    return true;
  }
  const rtl = window.getComputedStyle(node).direction === "rtl";
  const scrollbarWidth = node.offsetWidth - node.clientWidth;
  if (scrollbarWidth > 0) {
    return rtl
      ? event.clientX < rect.left + node.clientLeft
      : event.clientX >= rect.left + node.clientLeft + node.clientWidth;
  }
  return rtl
    ? event.clientX <= rect.left + OVERLAY_SCROLLBAR_EDGE_PX
    : event.clientX >= rect.right - OVERLAY_SCROLLBAR_EDGE_PX;
}

function canNestedElementScrollUp(target: EventTarget | null, boundary: HTMLElement): boolean {
  if (!(target instanceof Node)) return false;
  let current: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement;
  while (current && current !== boundary) {
    const maxScroll = current.scrollHeight - current.clientHeight;
    if (maxScroll > 1) {
      const style = window.getComputedStyle(current);
      if (
        style.overflowY === "auto" ||
        style.overflowY === "scroll" ||
        style.overflowY === "overlay"
      ) {
        const overscrollY =
          style.overscrollBehaviorY || style.overscrollBehavior?.trim().split(/\s+/).at(-1) || "";
        if (overscrollY === "contain" || overscrollY === "none") return true;
        if (current.scrollTop > 0) return true;
      }
    }
    current = current.parentElement;
  }
  return false;
}

function scrollToEnd(node: HTMLDivElement | null, behavior: ScrollBehavior = "auto") {
  if (!node) return;
  if (typeof node.scrollTo === "function") {
    node.scrollTo({ top: node.scrollHeight, behavior });
  } else {
    node.scrollTop = node.scrollHeight;
  }
}

function ActivityDetails({
  icon,
  title,
  status,
  technicalTitle = false,
  journalRow = false,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  status: string;
  technicalTitle?: boolean;
  journalRow?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details
      className={`activity-card${journalRow ? " activity-command-row" : ""}`}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className="activity-icon" aria-hidden="true">
          {icon}
        </span>
        <span className={`activity-title${technicalTitle ? " technical" : ""}`}>{title}</span>
        {(!journalRow || status !== "completed") && (
          <span className={`activity-status activity-status-${status}`}>
            {status === "completed" ? (
              <>
                <CheckIcon aria-hidden="true" />
                <span className="sr-only">{statusLabel(status, t)}</span>
              </>
            ) : (
              statusLabel(status, t)
            )}
          </span>
        )}
        <ChevronDownIcon className="activity-chevron" aria-hidden="true" />
      </summary>
      {open && <div className="activity-content">{children}</div>}
    </details>
  );
}

function RenameDialog({
  initialValue,
  onClose,
  onRename,
}: {
  initialValue: string;
  onClose(): void;
  onRename(value: string): Promise<void>;
}) {
  const { language, t } = useI18n();
  const [value, setValue] = useState(initialValue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <Dialog
      titleId="rename-dialog-title"
      className="compact chat-dialog"
      closeOnBackdrop
      closeOnEscape
      initialFocusRef={inputRef}
      onClose={onClose}
    >
      <form
        className="dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!value.trim()) return;
          setBusy(true);
          setError(null);
          void onRename(value.trim())
            .catch((caught: Error) => setError(localizeKnownServerText(language, caught.message)))
            .finally(() => setBusy(false));
        }}
      >
        <div className="dialog-header">
          <div className="dialog-heading">
            <span className="dialog-eyebrow">{t("Задача")}</span>
            <h2 id="rename-dialog-title">{t("Переименовать")}</h2>
          </div>
          <button type="button" className="icon-button" aria-label={t("Закрыть")} onClick={onClose}>
            <XIcon />
          </button>
        </div>
        <label>
          {t("Название")}
          <input
            ref={inputRef}
            autoFocus
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        </label>
        {error && (
          <div className="dialog-notice danger" role="alert">
            {error}
          </div>
        )}
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            {t("Отмена")}
          </button>
          <button className="primary" disabled={busy || !value.trim()}>
            <ActionLabel idle={t("Сохранить")} busy={t("Сохраняем…")} pending={busy} />
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function statusLabel(status: string, t: Translate): string {
  return status === "inProgress"
    ? t("выполняется")
    : status === "failed"
      ? t("ошибка")
      : t("готово");
}
