// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { createRequestId } from "../../lib/request-id.ts";
import { createTerminalPermissions, isPermissionCommand, type TerminalPermissions } from "./terminal-permissions.ts";
import { createBackgroundTerminals } from "./background-terminals.ts";
import type { ChildAttempt, ChildIdentity } from "./child-types.ts";
import { createChildView } from "./child-view.ts";
import {
  type CodingCommand,
  type CommandOutcome,
  onBrowserClock,
  parseCodingCommand,
} from "./command-types.ts";
import { CodingOverlapError, needsReopen } from "./errors.ts";
import {
  interruptEntryContent,
  readCompleteEntryPage,
  replaceEntryContent,
  resolveEntryPage,
} from "./entry-content.ts";
import { trimEntryPage, trimSavedEntries } from "./entry-window.ts";
import { applyTextDelta, type TextDelta } from "./live-rows.ts";
import { createViewNotifications } from "./view-notifications.ts";
import { codingRowSize } from "./file-changes.ts";
import { promptResumesGoal } from "./workspace-model.ts";
import type { CodingImage, CodingInput, CodingInputDraft, CodingInputExtras, FollowUpDelivery } from "./input.ts";
import { type CodingConfigurationChange, studioConnectionBlockedReason } from "./model-selection.ts";
import { type PendingCommand, pendingCommandStore } from "./pending-command.ts";
import {
  type ExpectedRoute,
  type PendingImageStore,
  PendingImageStorageError,
  type PendingSubmission,
  type SubmissionStorage,
  imageManifest,
  pendingInput,
  pendingSubmissionStore,
} from "./pending-submission.ts";
import {
  type CodingMode,
  type NativePlan,
  type PendingPlanControl,
  type PlanDecision,
  planDisabledExplanation,
} from "./plan-types.ts";
import type {
  AnswerTarget,
  CodingRow,
  ContentReference,
  EntryAnchor,
  EntryPage,
  GoalAction,
  GoalChange,
  JournalCut,
  NativeAnswer,
  NativeState,
  NativeUserRequest,
  PermissionChange,
  ProjectOverlap,
  RunApi,
} from "./run-types.ts";

export interface QuestionAnswerForm {
  target: AnswerTarget;
  question: NativeUserRequest;
  answers: NativeAnswer[];
  status:
    | "waiting"
    | "submitting"
    | "accepted"
    | "uncertain"
    | "error"
    | "inactive";
  error: string | null;
}
export interface CodingRunState {
  connection: "loading" | "connected" | "disconnected";
  native: NativeState | null;
  rows: CodingRow[];
  older: boolean;
  viewingEarlier: boolean;
  /** More saved entries after the bounded reading window, at its captured cut. */
  newer: boolean;
  loadingEarlier: boolean;
  /** Actual public live events only, never capture/checkpoint reconstruction. */
  activityVersion: number;
  submitting: boolean;
  configuring: boolean;
  configurationUncertain: boolean;
  stopping: string | null;
  error: string | null;
  completion: {
    request_id: string;
    stop_reason: string;
    error: string | null;
  } | null;
  /** After reload, image bytes are referenced by digest and read back only for retry. */
  uncertainSubmission: PendingSubmission | null;
  rejectedSubmission?: CodingInput | null;
  acceptedSubmissionKey?: string;
  acceptedSubmission?: { requestId: string; input: PendingSubmission } | null;
  storageError: string | null;
  disconnected: boolean;
  reopenRequired: boolean;
  reconcilingAction: string | null;
  retryStop: string | null;
  continuationRequested: string | null;
  planControl: PendingPlanControl | null;
  planControlReconciling: boolean;
  planControlError: string | null;
  goalChanging: GoalAction | null;
  reconcilingGoal: GoalAction | null;
  goalNotice: string | null;
  /** The pending requests this live view may answer, oldest first. */
  answerTargets: AnswerTarget[];
  /** A goal being written in the composer, to start or to replace the current one. */
  goalDraft?: { action: "start" | "edit" } | null;
  answerForms: QuestionAnswerForm[];
  /** The pending request the composer shows; the oldest when unset or answered. */
  shownRequest: string | null;
  terminalPermissions?: TerminalPermissions;
  permissionNotice?: string | null;
  confirmFullTerminalAccess?: boolean;
  commands: CodingCommand[] | null;
  commandsClipped?: boolean;
  discoveringCommands: boolean;
  commandBusy: boolean;
  commandOutcome: CommandOutcome | null;
  commandError: string | null;
  uncertainCommand: (PendingCommand & { reconciled: boolean }) | null;
  reconcilingCommand: boolean;
  overlapWarning:
    | (CodingInput & { key: string; overlap: ProjectOverlap; route?: NativeState["configuration"] })
    | null;
}
const MAX_ROWS = 1000;
const MAX_TEXT = 2 * 1024 * 1024;
const errorText = (reason: unknown) =>
  reason instanceof Error
    ? reason.message
    : "Studio couldn't confirm that this worked.";

export function submissionBlocked(state: CodingRunState): boolean {
  return Boolean(
    state.connection !== "connected" ||
    state.submitting ||
    state.native?.user_requests.length ||
    state.configuring ||
    state.configurationUncertain ||
    state.stopping ||
    state.reconcilingAction ||
    state.planControl ||
    state.goalChanging ||
    state.reconcilingGoal ||
    state.commandBusy ||
    state.uncertainCommand ||
    state.storageError ||
    state.native?.execution_preparation?.phase === "cleanup_pending"
  );
}

/** Ephemeral Session View; the only durable browser record is pending delivery identity. */
export function createCodingRun(
  id: string,
  api: RunApi,
  makeKey: () => string = createRequestId,
  options: {
    storage?: () => SubmissionStorage;
    imageStorage?: () => PendingImageStore;
    reconnectDelay?: (attempt: number) => number;
    /** Bound on waiting for ordered native state after a mode command. */
    modeSettleDelay?: number;
    onRuntimeLost?: () => void;
    disabledProviders?: () => readonly { id: string }[];
    projectTerminal?: boolean;
    draft?: CodingInputDraft;
  } = {},
) {
  const pendingStore = pendingSubmissionStore(
    id,
    options.storage,
    options.imageStorage,
  );
  const commandStore = pendingCommandStore(id, options.storage);
  const childView = createChildView(id, api, (error) => {
    requireRuntimeReopen();
    update({ error: errorText(error) });
  });
  let state: CodingRunState = {
    connection: "loading",
    native: null,
    rows: [],
    older: false,
    viewingEarlier: false,
    newer: false,
    loadingEarlier: false,
    activityVersion: 0,
    submitting: false,
    configuring: false,
    configurationUncertain: false,
    stopping: null,
    error: null,
    completion: null,
    uncertainSubmission: null,
    storageError: null,
    disconnected: false,
    reopenRequired: false,
    reconcilingAction: null,
    retryStop: null,
    continuationRequested: null,
    planControl: null,
    planControlReconciling: false,
    planControlError: null,
    goalChanging: null,
    reconcilingGoal: null,
    goalNotice: null,
    answerTargets: [],
    answerForms: [],
    shownRequest: null,
    commands: null,
    discoveringCommands: false,
    commandBusy: false,
    commandOutcome: null,
    commandError: null,
    uncertainCommand: null,
    reconcilingCommand: false,
    overlapWarning: null,
  };
  try {
    state.uncertainSubmission = pendingStore.load();
  } catch (reason) {
    state.storageError = `Submission storage unavailable. No prompt was sent. ${errorText(reason)}`;
  }
  try {
    const pending = commandStore.load();
    if (pending) state.uncertainCommand = { ...pending, reconciled: false };
  } catch (reason) {
    state.storageError = `Command storage unavailable. Studio didn't send the command again. ${errorText(reason)}`;
  }
  let attachment = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let runtimeLost = false;
  let saved: CodingRow[] = [];
  let provisional: CodingRow[] = [];
  const sentImages = new Map<string, CodingInput>();
  let contentAbort = new AbortController();
  let liveInvocations = new Set<string>();
  let cut: JournalCut | null = null;
  let firstEntry: string | null = null;
  let latestOlder = false;
  let historyWindow: EntryPage | null = null;
  let historyTrimEdge: "start" | "end" = "start";
  // A bounded reading snapshot, retained only while away. It protects the reader
  // when the latest window evicts an entry or a reconnect captures a newer page.
  let readingWindow: EntryPage | null = null;
  // Explicit latest navigation supersedes historical UI intent, independently
  // of the native watcher/cut whose authoritative reconstruction must complete.
  let readingIntentRevision = 0;
  let position: number | null = null;
  let subscription: string | null = null;
  // Native views replay from their captured checkpoint. A same-process position
  // already observed is reconstruction, not unread activity. The transport's
  // opaque process epoch prevents suppression after native position numbering restarts.
  let observationEpoch: string | null = null;
  let observedThrough: number | null = null;
  let incarnation = 0;
  // A fresh watcher does not supersede an outstanding exact cancellation.
  // Only detach, a newer Stop attempt, or native settlement does that.
  let stopAttempt = 0;
  let posting: { key: string } | null = null;
  let unsubscribeReceipt: (() => void) | undefined;
  let answersAwaitCapture = false;
  // Configuration delivery outlives any one stream incarnation. A view opened
  // before an operation's outcome cannot reconcile that operation's uncertainty.
  let configurationEpoch = 0;
  let abort: AbortController | null = null;
  const notifications = createViewNotifications();
  const update = (patch: Partial<CodingRunState>, deferred = false) => {
    // A chat can reopen with a new run before the previous send settles.
    const wasPending = state.submitting || Boolean(state.overlapWarning);
    state = { ...state, ...patch };
    const pending = state.submitting || Boolean(state.overlapWarning);
    if (pending !== wasPending) options.draft?.trackSend(pending);
    if (patch.rejectedSubmission) options.draft?.retainUnsent(patch.rejectedSubmission);
    notifications.notify(deferred);
  };
  const terminal = createTerminalPermissions(id, api, (terminalPermissions) => {
    const notice = terminalPermissions.kind === "ready" && terminalPermissions.permissions.notice;
    update({ terminalPermissions, ...(notice && { permissionNotice: notice }) });
  });
  // Check before starting work, never before pausing, clearing or saving it.
  const checkPermissions = options.projectTerminal !== false && api.permissions
    ? terminal.verifyBeforeSend
    : null;
  const sameQuestion = (left: AnswerTarget, right: AnswerTarget) =>
    left.user_request_id === right.user_request_id;
  const sameTarget = (left: AnswerTarget, right: AnswerTarget) =>
    sameQuestion(left, right) && left.subscription === right.subscription;
  const answerable = (target: AnswerTarget) =>
    state.answerTargets.some((item) => sameTarget(item, target));
  const updateAnswer = (
    target: AnswerTarget,
    patch: Partial<QuestionAnswerForm>,
  ) =>
    update({
      answerForms: state.answerForms.map((form) =>
        sameQuestion(form.target, target) ? { ...form, ...patch } : form,
      ),
    });
  const reconcileAnswers = (freshCapture = false, deferred = false) => {
    if (state.connection !== "connected" || !subscription) return;
    const listed = state.native?.user_requests ?? [];
    const request = state.native?.active_request;
    const mainSettled =
      !request ||
      state.completion?.request_id === request ||
      state.native?.requests.some(
        (item) =>
          item.id === request &&
          ["completed", "cancelled", "failed", "interrupted"].includes(
            item.status,
          ),
      );
    // A main-agent request ends with its turn; a subagent's lasts while the view lists it.
    const pending = state.stopping
      ? []
      : listed.filter((item) => item.source.kind !== "main" || !mainSettled);
    const view = subscription;
    const pendingFor = (form: QuestionAnswerForm) =>
      pending.find((item) => item.id === form.target.user_request_id);
    let forms = state.answerForms.map((form): QuestionAnswerForm => {
      const accepted = saved.find(
        (row) => row.answer?.user_request_id === form.target.user_request_id,
      );
      if (accepted?.answer)
        return {
          ...form,
          answers: accepted.answer.answers,
          status: "accepted",
          error: null,
        };
      const question = pendingFor(form);
      if (question) {
        const target = { subscription: view, user_request_id: question.id };
        if (freshCapture && ["uncertain", "submitting"].includes(form.status))
          return {
            ...form,
            question,
            target,
            status: "error",
            error:
              "Your answer didn't arrive, and the question is still waiting. Check your answer and send it again.",
          };
        if (form.status === "inactive")
          return {
            ...form,
            question,
            target,
            status: "error",
            error:
              "This question is still waiting. Check your answer before you send it.",
          };
        return { ...form, question, target };
      }
      // Stop disables controls provisionally; it is not question cancellation.
      if (
        state.stopping &&
        !mainSettled &&
        listed.some((item) => item.id === form.target.user_request_id)
      )
        return form;
      if (form.status === "accepted") return form;
      if (["submitting", "uncertain"].includes(form.status) && !freshCapture)
        return form;
      return {
        ...form,
        status: "inactive",
        error:
          "This question has closed, and Studio couldn't confirm your answer arrived. This draft can't answer another question.",
      };
    });
    for (const question of pending)
      if (!forms.some((form) => form.target.user_request_id === question.id))
        forms.push({
          target: { subscription: view, user_request_id: question.id },
          question,
          answers: question.questions.map((item) => ({
            question_id: item.id,
            selected_options: [],
            freeform_text: null,
          })),
          status: "waiting",
          error: null,
        });
    // Bounded, ephemeral drafts, not a history store: every pending one and the last few others.
    forms = forms.filter(
      (form, index) => pendingFor(form) || index >= forms.length - 8,
    );
    update(
      {
        answerTargets: pending.map((item) => ({
          subscription: view,
          user_request_id: item.id,
        })),
        answerForms: forms,
      },
      deferred,
    );
    answersAwaitCapture = false;
  };
  const waitingForPost = "The original send is still in progress. Wait for it to finish before retrying.";
  const settlePending = (key: string) => {
    if (state.uncertainSubmission?.key !== key) return;
    const dispatched = posting?.key === key;
    if (dispatched) posting = null;
    update({
      uncertainSubmission: null,
      storageError: null,
      ...(state.error === waitingForPost ? { error: null } : {}),
      ...(dispatched ? { submitting: false } : {}),
    });
  };
  const clearPending = (key: string) => {
    try {
      pendingStore.clear(key);
      settlePending(key);
      options.draft?.settle(key);
    } catch (reason) {
      update({
        storageError: `Submission storage unavailable. Sending is disabled. ${errorText(reason)}`,
      });
    }
  };
  const returnUnsupportedImage = () => {
    const { completion } = state;
    const input = completion && sentImages.get(completion.request_id);
    if (!input) return;
    sentImages.delete(completion.request_id);
    if (completion.stop_reason === "image_unsupported")
      update({ rejectedSubmission: input, error: completion.error });
  };
  const acceptSubmission = (key: string, requestId: string) => {
    const input = state.uncertainSubmission;
    if (input?.key === key && input.images?.length)
      sentImages.set(requestId, { ...pendingInput(input), images: input.images });
    update({
      acceptedSubmissionKey: key,
      error: null,
      ...(input?.key === key
        ? { acceptedSubmission: input.delivery ? null : { requestId, input } }
        : {}),
    });
    clearPending(key);
    settleAcceptedSubmission();
    returnUnsupportedImage();
  };
  const settleAcceptedSubmission = () => {
    const accepted = state.acceptedSubmission;
    if (!accepted) return;
    const request = state.native?.requests.find(
      (item) => item.id === accepted.requestId,
    );
    if (
      state.rows.some(
        (row) => row.kind === "user" && row.request_id === accepted.requestId,
      ) ||
      state.completion?.request_id === accepted.requestId ||
      (request &&
        ["completed", "cancelled", "failed", "interrupted"].includes(
          request.status,
        ))
    )
      update({ acceptedSubmission: null });
  };
  const reconcileAction = () => {
    const request = state.reconcilingAction;
    if (!request || state.connection !== "connected") return;
    const terminal = state.native?.requests.some(
      (item) =>
        item.id === request &&
        ["completed", "cancelled", "failed", "interrupted"].includes(
          item.status,
        ),
    );
    const stillActive = state.native?.active_request === request;
    const canRetry = stillActive && !terminal;
    update({
      reconcilingAction: null,
      stopping: canRetry || (terminal && !stillActive) ? null : state.stopping,
      retryStop: canRetry ? request : null,
      error: canRetry
        ? "The run is still going, and Studio couldn't confirm your Stop arrived. Press Stop again to retry."
        : terminal && !stillActive
          ? null
          : "Studio couldn't confirm the run has stopped. Wait for it to finish stopping, or reopen the chat from the sidebar to check.",
    });
  };
  let modeAwaiting = false;
  let modeTimer: ReturnType<typeof setTimeout> | null = null;
  const clearModeWait = () => {
    if (modeTimer !== null) clearTimeout(modeTimer);
    modeTimer = null;
    modeAwaiting = false;
  };
  const settleMode = () => {
    const control = state.planControl;
    if (
      control?.kind !== "mode" ||
      !modeAwaiting ||
      state.planControlReconciling ||
      state.connection !== "connected" ||
      state.native?.configuration.mode !== control.mode
    )
      return;
    clearModeWait();
    update({ planControl: null, planControlError: null });
  };
  const reconcilePlanControl = () => {
    const control = state.planControl;
    if (
      !control ||
      !state.planControlReconciling ||
      state.connection !== "connected"
    )
      return;
    clearModeWait();
    update({
      planControl: null,
      planControlReconciling: false,
      // The mode chip shows the current mode; a plan's error stays until the next choice.
      planControlError: control.kind === "mode" ? null : state.planControlError,
    });
  };
  // Unchanged native inputs keep the same derived row objects, so presentation
  // reuses work by reference instead of re-comparing transcript content.
  const merged = new WeakMap<CodingRow, WeakMap<CodingRow, CodingRow>>();
  let liveRows = new WeakMap<CodingRow, CodingRow>();
  let liveRowsFor = liveInvocations;
  const mergeRows = (source: CodingRow[]) => {
    // Saved starts/results and live activity refer to the same native invocation.
    // Collapse only that exact identity, preserving its first chronological slot.
    const tools = new Map<string, number>();
    const rowsByIdentity: CodingRow[] = [];
    for (const row of source) {
      const invocation = row.tool?.invocation_id;
      const existing = invocation ? tools.get(invocation) : undefined;
      if (existing === undefined) {
        if (invocation) tools.set(invocation, rowsByIdentity.length);
        rowsByIdentity.push(row);
      } else {
        const prior = rowsByIdentity[existing];
        let byRow = merged.get(prior);
        if (!byRow) {
          byRow = new WeakMap();
          merged.set(prior, byRow);
        }
        let next = byRow.get(row);
        if (!next) {
          next = {
            ...row,
            id: prior.id,
            entry_id: prior.entry_id ?? row.entry_id,
            request_id: row.request_id ?? prior.request_id,
            // A saved result carries no input; keep its call's argument.
            ...(row.tool && !row.tool.argument && prior.tool?.argument
              ? { tool: { ...row.tool, argument: prior.tool.argument } }
              : {}),
          };
          byRow.set(row, next);
        }
        rowsByIdentity[existing] = next;
      }
    }
    return rowsByIdentity;
  };
  const publishRows = (deferred = false) => {
    const bounded = trimSavedEntries(
      saved,
      MAX_ROWS - provisional.length,
      MAX_TEXT -
        provisional.reduce((size, row) => size + codingRowSize(row), 0),
    );
    saved = bounded.rows;
    if (bounded.omitted) {
      latestOlder = true;
      firstEntry = saved.find((row) => row.entry_id)?.entry_id ?? firstEntry;
      if (!historyWindow && readingWindow) historyWindow = readingWindow;
    }
    if (liveRowsFor !== liveInvocations) {
      liveRows = new WeakMap();
      liveRowsFor = liveInvocations;
    }
    // A persisted invocation start is not a terminal tool result. Native's
    // captured live identities remain authoritative, including on reconnect.
    const rows = mergeRows([...saved, ...provisional]).map((row) => {
      if (
        row.tool?.status !== "saved" ||
        !row.tool.invocation_id ||
        !liveInvocations.has(row.tool.invocation_id)
      )
        return row;
      let live = liveRows.get(row);
      if (!live) {
        live = {
          ...row,
          historical: false,
          tool: { ...row.tool, status: "running", historical: false },
        };
        liveRows.set(row, live);
      }
      return live;
    });
    childView.history(historyWindow ? historyWindow.rows : rows, deferred);
    update(
      {
        rows: historyWindow ? mergeRows(historyWindow.rows) : rows,
        older: historyWindow ? historyWindow.older : latestOlder,
        viewingEarlier: historyWindow !== null,
        newer: historyWindow?.newer ?? false,
      },
      deferred,
    );
    // Follow the currently displayed reading rows until an actual eviction or
    // reconnect requires freezing them. Never revive the initial pause snapshot.
    if (readingWindow && !historyWindow && cut)
      readingWindow = readingSnapshot(cut);
  };
  const readingSnapshot = (captured: JournalCut): EntryPage => ({
    cut: captured,
    rows: state.rows.map((row) => ({ ...row, historical: true })),
    older: latestOlder,
    newer: false,
    first_id: firstEntry,
    last_id:
      [...state.rows].reverse().find((row) => row.entry_id)?.entry_id ??
      captured.leaf,
  });
  const contentCallbacks = (
    signal: AbortSignal,
  ): [
    (reference: ContentReference, rows: CodingRow[]) => void,
    (error: unknown) => void,
  ] => [
    (reference, rows) => {
      if (signal.aborted) return;
      saved = replaceEntryContent(saved, reference, rows);
      if (historyWindow)
        Object.assign(
          historyWindow,
          trimEntryPage(
            {
              ...historyWindow,
              rows: replaceEntryContent(historyWindow.rows, reference, rows),
            },
            MAX_ROWS,
            MAX_TEXT,
            historyTrimEdge,
          ),
        );
      if (readingWindow)
        Object.assign(
          readingWindow,
          trimEntryPage(
            {
              ...readingWindow,
              rows: replaceEntryContent(readingWindow.rows, reference, rows),
            },
            MAX_ROWS,
            MAX_TEXT,
            "start",
          ),
        );
      publishRows();
    },
    (error) => {
      if (signal.aborted) return;
      requireRuntimeReopen();
      update({ error: errorText(error) });
    },
  ];
  const readPage = (
    captured: JournalCut,
    anchor: EntryAnchor,
    signal: AbortSignal,
  ) => {
    const lifetime = AbortSignal.any([signal, contentAbort.signal]);
    return readCompleteEntryPage(
      api,
      id,
      captured,
      anchor,
      lifetime,
      ...contentCallbacks(lifetime),
    );
  };
  async function capture(
    root: { cut: JournalCut; live_invocations: string[] },
    signal: AbortSignal,
    retainedWindow: EntryPage | null,
    retainedIntentRevision: number,
  ) {
    const page = await readPage(root.cut, "latest", signal);
    if (signal.aborted) return;
    if (page.newer)
      throw new Error("Studio couldn't load the latest messages. Reconnect to try again.");
    saved = page.rows.map((row) => ({ ...row, historical: true }));
    provisional = [];
    liveInvocations = new Set(root.live_invocations);
    cut = root.cut;
    firstEntry = page.first_id;
    latestOlder = page.older;
    historyWindow =
      retainedIntentRevision === readingIntentRevision &&
      retainedWindow &&
      JSON.stringify(retainedWindow.cut.journal) ===
        JSON.stringify(root.cut.journal)
        ? retainedWindow
        : null;
    if (historyWindow) {
      const lifetime = AbortSignal.any([signal, contentAbort.signal]);
      historyWindow = resolveEntryPage(
        api,
        id,
        historyWindow,
        historyWindow.cut,
        lifetime,
        ...contentCallbacks(lifetime),
      );
    }
    update({ loadingEarlier: false });
    publishRows();
  }
  async function checkpoint(
    root: { cut: JournalCut; live_invocations: string[] },
    signal: AbortSignal,
  ) {
    if (!cut)
      throw new Error("Studio received an update it couldn't read. Reconnect to load the chat again.");
    if (JSON.stringify(cut.journal) !== JSON.stringify(root.cut.journal))
      return;
    if (cut.leaf !== root.cut.leaf) {
      const start = cut.leaf === null ? 0 : saved.length;
      if (cut.leaf === null) {
        const page = await readPage(root.cut, "latest", signal);
        if (signal.aborted) return;
        saved = page.rows;
        firstEntry = page.first_id;
        latestOlder = page.older;
      } else {
        let after = cut.leaf;
        const pages: EntryPage[] = [];
        const lifetime = AbortSignal.any([signal, contentAbort.signal]);
        for (let n = 0; n < 100; n++) {
          const page = await api.readEntries(id, root.cut, { after }, lifetime);
          if (signal.aborted) return;
          pages.push(page);
          if (!page.newer) break;
          if (!page.last_id || page.last_id === after || n === 99)
            throw new Error(
              "Too much happened at once to show here. Reconnect to load the chat again.",
            );
          after = page.last_id;
        }
        // Install the complete cut and retire its live rows in one turn.
        // An asynchronous content read must never publish a half-applied cut.
        const existing = new Set(saved.map((row) => row.id));
        const callbacks = contentCallbacks(lifetime);
        const resolved = pages.map((raw) =>
          resolveEntryPage(api, id, raw, root.cut, lifetime, ...callbacks),
        );
        for (const page of resolved) {
          for (const row of page.rows) {
            if (existing.has(row.id)) continue;
            saved.push(row);
            existing.add(row.id);
          }
          firstEntry ??= page.first_id;
        }
      }
      // The first save can replace the prompt and the first thought together.
      // Retain the disclosure anchor only for an unambiguous handoff in this cut.
      const prompts = provisional.filter((row) => row.kind === "user");
      const draft = prompts[0];
      if (prompts.length === 1 && draft.request_id && draft.request_id === state.native?.active_request) {
        const fresh = saved.slice(start).filter((row) => row.kind === "user");
        const prompt = fresh[0];
        if (
          fresh.length === 1 && prompt.entry_id && !prompt.clipped && !draft.clipped &&
          (!prompt.request_id || prompt.request_id === draft.request_id) &&
          prompt.text === draft.text && (prompt.image_count ?? 0) === (draft.image_count ?? 0)
        ) {
          saved[saved.indexOf(prompt, start)] = { ...prompt, provisionalPromptId: draft.id };
        }
      }
    }
    cut = root.cut;
    liveInvocations = new Set(root.live_invocations);
    provisional = provisional.filter(
      (row) =>
        row.tool?.invocation_id &&
        liveInvocations.has(row.tool.invocation_id) &&
        !saved.some(
          (item) =>
            item.tool?.invocation_id === row.tool?.invocation_id &&
            ["completed", "failed", "cancelled", "interrupted"].includes(
              item.tool?.status ?? "",
            ),
        ),
    );
    publishRows();
  }
  function applyActivity(event: Record<string, unknown>, fresh: boolean) {
    if (event.type === "text_delta") {
      const delta = event as unknown as TextDelta;
      if (delta.child) childView.textDelta(delta.child, delta);
      else {
        provisional = applyTextDelta(provisional, delta);
        publishRows(true);
      }
      if (fresh) update({ activityVersion: state.activityVersion + 1 }, true);
    } else if (event.type === "activity") {
      const rows = event.rows as CodingRow[];
      if (!Array.isArray(rows))
        throw new Error("Studio received an update it couldn't read. Reconnect to load the chat again.");
      if (event.child) childView.activity(event.child as ChildIdentity, rows);
      else {
        for (const row of rows) {
          const index = provisional.findIndex((item) => item.id === row.id);
          if (index < 0) provisional.push(row);
          else provisional[index] = row;
        }
        publishRows(true);
      }
      if (fresh && rows.length)
        update({ activityVersion: state.activityVersion + 1 }, true);
    } else if (event.type === "completed") {
      const completion = event as unknown as NonNullable<
        CodingRunState["completion"]
      >;
      const stopped = state.stopping === completion.request_id;
      update({
        completion,
        activityVersion: state.activityVersion + (fresh ? 1 : 0),
        stopping: stopped ? null : state.stopping,
        reconcilingAction: stopped ? null : state.reconcilingAction,
        retryStop:
          state.retryStop === completion.request_id ? null : state.retryStop,
        error: stopped ? null : state.error,
      });
      returnUnsupportedImage();
    } else throw new Error("Studio received an update it couldn't read. Reconnect to load the chat again.");
  }
  async function consume(
    value: unknown,
    signal: AbortSignal,
    configurationCut: number,
  ) {
    if (signal.aborted) return;
    const view = value as {
      subscription: string;
      observation_epoch?: string;
      position: number;
      event: Record<string, unknown>;
    };
    if (
      !view ||
      typeof view.subscription !== "string" ||
      (view.observation_epoch !== undefined &&
        typeof view.observation_epoch !== "string") ||
      !Number.isSafeInteger(view.position) ||
      !view.event
    )
      throw new Error(
        "Studio received an update it couldn't read. Reconnect to load the chat again.",
      );
    const event = view.event;
    const epoch = view.observation_epoch ?? null;
    if (
      position !== null &&
      (view.subscription !== subscription ||
        view.position <= position ||
        epoch !== observationEpoch)
    )
      throw new Error(
        "Studio received an update it couldn't read. Reconnect to load the chat again.",
      );
    // Reset rebuilds the transcript branch, not this runtime's observation
    // lifetime. Its already-seen delivery can be replayed after reconnect too.
    if (epoch !== observationEpoch) {
      observationEpoch = epoch;
      observedThrough = null;
    }
    const freshObservation =
      observedThrough === null || view.position > observedThrough;
    observedThrough = Math.max(observedThrough ?? view.position, view.position);
    position = view.position;
    subscription = view.subscription;
    if (event.type === "start" || event.type === "reset") {
      contentAbort.abort();
      contentAbort = new AbortController();
      answersAwaitCapture = true;
      const native = onBrowserClock(event.state as NativeState, Date.now());
      if (native.info.id !== id)
        throw new Error("Studio received another chat's updates. Reconnect to load this chat again.");
      childView.setConnected(false);
      const retainedWindow =
        event.type === "start" ? (historyWindow ?? readingWindow) : null;
      const retainedIntentRevision = readingIntentRevision;
      if (event.type === "reset") readingWindow = null;
      saved = [];
      provisional = [];
      historyWindow = null;
      cut = null;
      update({
        native,
        // A same-conversation reconnect keeps the existing projection visibly
        // busy until capture, preserving mounted expansion/focus state. A reset
        // must hide the superseded branch immediately.
        rows: event.type === "reset" ? [] : state.rows,
        connection: "loading",
        completion: null,
        // Paging controls belong to the retained projection too. Hiding them
        // during same-conversation capture removes the reader's focused node.
        older: event.type === "reset" ? false : state.older,
        newer: event.type === "reset" ? false : state.newer,
        viewingEarlier: event.type === "reset" ? false : state.viewingEarlier,
      });
      await capture(
        event.root as { cut: JournalCut; live_invocations: string[] },
        signal,
        retainedWindow,
        retainedIntentRevision,
      );
      if (signal.aborted) return;
      // Child metadata/cuts apply synchronously. Optional inspection reads are
      // cancellable and revision-guarded, never a dependency of main-session Stop.
      void childView.capture((event.children ?? []) as ChildAttempt[], saved);
      const activity = event.activity ?? [];
      if (!Array.isArray(activity))
        throw new Error("Studio received an update it couldn't read. Reconnect to load the chat again.");
      for (const item of activity)
        applyActivity(item as Record<string, unknown>, false);
      childView.setConnected(true);
      // Native active_request remains held through cleanup; journal terminal
      // status alone is insufficient, but this atomic capture can settle Stop.
      const stopped =
        state.stopping &&
        native.active_request !== state.stopping &&
        native.requests.some(
          (request) =>
            request.id === state.stopping &&
            ["completed", "cancelled", "failed", "interrupted"].includes(
              request.status,
            ),
        );
      update({
        connection: "connected",
        configurationUncertain:
          !state.configuring && configurationCut === configurationEpoch
            ? false
            : state.configurationUncertain,
        stopping: stopped ? null : state.stopping,
        retryStop:
          state.retryStop === native.active_request ? state.retryStop : null,
      });
      reconcileAction();
    } else if (event.type === "state") {
      const native = onBrowserClock(event.state as NativeState, Date.now());
      if (native.info.id !== id)
        throw new Error("Studio received another chat's updates. Reconnect to load this chat again.");
      update({
        native,
        activityVersion:
          state.activityVersion +
          // Numeric usage can be reconstructed by a fresh view; it is not new
          // public transcript activity. Keep the diagnostics, not an unread flag.
          (freshObservation &&
          JSON.stringify({ ...native, usage: undefined }) !==
            JSON.stringify({ ...state.native, usage: undefined })
            ? 1
            : 0),
        retryStop:
          state.retryStop && native.active_request === state.retryStop
            ? state.retryStop
            : null,
      });
    } else if (event.type === "child") {
      if (freshObservation)
        update({ activityVersion: state.activityVersion + 1 });
      void childView.child(event.child as ChildAttempt);
    } else if (event.type === "checkpoint") {
      if (event.child) {
        void childView.checkpoint(
          event.child as ChildIdentity,
          event.cut as JournalCut,
          event.live_invocations as string[],
        );
      } else {
        await checkpoint(
          event as unknown as { cut: JournalCut; live_invocations: string[] },
          signal,
        );
        childView.setConnected(true);
      }
    } else if (
      ["activity", "text_delta", "completed"].includes(event.type as string)
    ) {
      applyActivity(event, freshObservation);
    }
    if (signal.aborted) return;
    // Numeric/structural diagnostics travel outside public transcript activity.
    if (state.native && ("usage" in event || "compression" in event)) {
      update(
        {
          native: {
            ...state.native,
            ...("usage" in event
              ? onBrowserClock(
                  { usage: event.usage as NativeState["usage"] },
                  Date.now(),
                )
              : {}),
            ...("compression" in event
              ? { compression: event.compression as NativeState["compression"] }
              : {}),
          },
        },
        event.type === "text_delta" || event.type === "activity",
      );
    }
    const accepted =
      state.uncertainSubmission &&
      state.native?.requests.find(
        (request) => request.submission_key === state.uncertainSubmission?.key,
      );
    if (accepted && state.connection === "connected") {
      acceptSubmission(accepted.submission_key!, accepted.id);
    }
    settleAcceptedSubmission();
    if (
      (event.type === "start" ||
        event.type === "reset" ||
        (event.type === "checkpoint" && !event.child)) &&
      state.connection === "connected"
    ) {
      reconnectAttempt = 0;
      update({ disconnected: false, reopenRequired: false });
      if (state.reconcilingGoal) {
        update({ reconcilingGoal: null, goalChanging: null });
      }
      update({
        disconnected: false,
        reopenRequired: false,
        uncertainCommand: state.uncertainCommand
          ? { ...state.uncertainCommand, reconciled: true }
          : null,
      });
      reconcileAction();
      reconcilePlanControl();
      void reconcileCommand();
    }
    reconcileAnswers(
      answersAwaitCapture,
      event.type === "text_delta" || event.type === "activity",
    );
    settleMode();
  }
  function requireRuntimeReopen() {
    if (runtimeLost) return;
    runtimeLost = true;
    contentAbort.abort();
    childView.setConnected(false);
    // Retire cached/in-flight maintenance evidence before publishing owner loss.
    options.onRuntimeLost?.();
    ++incarnation;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    abort?.abort();
    abort = null;
    update({
      connection: "disconnected",
      disconnected: true,
      reopenRequired: true,
      answerTargets: [],
      loadingEarlier: false,
    }); // Retain saved rows, model identity, errors and pending delivery keys.
  }
  function connect() {
    if (runtimeLost) return; // Only a deliberately reopened owner gets a new run.
    unsubscribeReceipt ??= options.draft?.onSettled(settlePending);
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    abort?.abort();
    childView.setConnected(false);
    const current = ++incarnation;
    const configurationCut = configurationEpoch;
    const controller = new AbortController();
    abort = controller;
    position = null;
    subscription = null;
    commandDiscovery = null;
    update({
      connection: "loading",
      answerTargets: [],
      error: state.reconcilingAction ? state.error : null,
      loadingEarlier: false,
      reconcilingGoal: state.reconcilingGoal ?? state.goalChanging,
      commands: null,
      commandsClipped: false,
      discoveringCommands: false,
      reconcilingCommand: false,
    });
    void api
      .watch(
        id,
        controller.signal,
        () => {},
        (view) => consume(view, controller.signal, configurationCut),
      )
      .then(() => {
        if (!controller.signal.aborted)
          throw new Error("Studio lost the connection to this chat.");
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || current !== incarnation) return;
        controller.abort();
        if (
          reason instanceof Error &&
          "viewInvalidated" in reason &&
          reason.viewInvalidated === true
        ) {
          // Compatible reopen revoked only this view's capabilities. Keep the
          // projection/drafts and recapture read-only, without owner-loss feedback.
          connect();
          return;
        }
        const requiresReopen = needsReopen(reason);
        if (requiresReopen) requireRuntimeReopen();
        childView.setConnected(false);
        update({
          connection: "disconnected",
          answerTargets: [],
          disconnected: true,
          reopenRequired: requiresReopen,
          rows: requiresReopen
            ? state.rows
            : interruptEntryContent(state.rows, connect),
          error: errorText(reason),
        });
        // Every attempt obtains a new atomic capture. Never replay an event cursor
        // or reopen/take over the native conversation owner.
        if (requiresReopen) return;
        const delay =
          options.reconnectDelay?.(reconnectAttempt) ??
          Math.min(500 * 2 ** Math.min(reconnectAttempt, 5), 15000);
        reconnectAttempt++;
        reconnectTimer = setTimeout(connect, delay);
      });
  }
  const sameImages = async (
    existing: PendingSubmission,
    images: CodingImage[] | undefined,
  ) =>
    JSON.stringify(existing.image_manifest ?? []) ===
    JSON.stringify(await imageManifest(images ?? []));
  function routeUnavailable() {
    return state.native?.selection_unavailable ||
      studioConnectionBlockedReason(state.native?.configuration.provider, options.disabledProviders?.());
  }
  // Snapshot before permission I/O, then compare again before dispatch. The
  // native owner checks the same pair even if its latest event is still in flight.
  function launchRoute(expected?: ExpectedRoute): ExpectedRoute {
    const current = state.native?.configuration;
    if (expected && (expected.provider !== current?.provider || expected.model !== current.model))
      throw new Error("The model changed. Review the current selection before continuing.");
    const reason = routeUnavailable();
    if (reason) throw new Error(reason);
    if (!current?.provider || !current.model)
      throw new Error("Choose a model before continuing.");
    return { provider: current.provider, model: current.model };
  }
  async function submit(
    input: CodingInput,
    key: string,
    overlapConfirmed = false,
    shown = state.terminalPermissions ?? null,
    route = state.native?.configuration,
  ): Promise<boolean> {
    if (submissionBlocked(state))
      throw new Error(
        "Wait for the current step to finish before sending.",
      );
    const blockedRoute = () => {
      const current = state.native?.configuration;
      if (route?.provider !== current?.provider || route?.model !== current?.model)
        return "The model changed before sending. Your message is still a draft.";
      return routeUnavailable();
    };
    const connectionBlocked = blockedRoute();
    if (connectionBlocked || !route?.provider || !route.model) {
      update({
        error: connectionBlocked || "Choose a model before sending.",
        ...(state.uncertainSubmission ? {} : { rejectedSubmission: input }),
      });
      return false;
    }
    const expectedRoute = { provider: route.provider, model: route.model };
    // Image persistence is asynchronous: hold the send gate meanwhile, and
    // deliver only through the same view lifetime that admitted this send.
    const lifetime = { attachment, incarnation, stopAttempt };
    const retry = state.uncertainSubmission;
    update({ submitting: true });
    if (checkPermissions) {
      try {
        await checkPermissions(shown);
        if (lifetime.incarnation !== incarnation || state.connection !== "connected")
          throw new Error("The chat reconnected. Check permissions and try again.");
      } catch (reason) {
        update({
          submitting: false,
          error: `${errorText(reason)} No prompt was sent.`,
          ...(retry ? {} : { rejectedSubmission: input }),
        });
        return false;
      }
    }
    let existing: PendingSubmission | null;
    try {
      existing = pendingStore.load();
      if (
        existing &&
        (existing.key !== key ||
          existing.text !== input.text ||
          existing.delivery !== input.delivery ||
          JSON.stringify(existing.skill_mentions ?? []) !==
            JSON.stringify(input.skill_mentions ?? []) ||
          JSON.stringify(existing.subagent_mentions ?? []) !==
            JSON.stringify(input.subagent_mentions ?? []) ||
          JSON.stringify(existing.file_mentions ?? []) !==
            JSON.stringify(input.file_mentions ?? []) ||
          !(await sameImages(existing, input.images)))
      ) {
        update({
          submitting: false,
          error: "An earlier message is pending. Wait for it to finish before sending another.",
          ...(retry ? {} : { rejectedSubmission: input }),
        });
        return false;
      }
      const original = retry ?? existing;
      if (
        original &&
        (original.expected_route?.provider !== expectedRoute.provider ||
          original.expected_route.model !== expectedRoute.model)
      ) {
        update({
          submitting: false,
          error: "The original model could not be confirmed. Check the conversation and restore its model before retrying.",
        });
        return false;
      }
      await pendingStore.save({ key, ...input, expected_route: expectedRoute });
    } catch (reason) {
      // The shipped composer clears its text before onNew. Keep this known-unsent
      // draft separately from uncertain delivery and native transcript rows.
      update({
        submitting: false,
        ...(reason instanceof PendingImageStorageError
          ? {
              error: `${reason.message} Nothing was sent; your input is retained.`,
            }
          : {
              storageError: `Submission storage unavailable. No prompt was sent. ${errorText(reason)}`,
            }),
        ...(retry ? {} : { rejectedSubmission: input }),
      });
      return false;
    }
    if (retry && state.uncertainSubmission?.key !== key) {
      clearPending(key);
      update({ submitting: false });
      return false;
    }
    if (
      lifetime.attachment !== attachment ||
      lifetime.incarnation !== incarnation ||
      runtimeLost ||
      state.connection !== "connected"
    ) {
      // Known unsent: a fresh record is withdrawn; a retried uncertain one stays.
      if (!retry) clearPending(key);
      update({
        submitting: false,
        error:
          "The chat reconnected while your message was being saved. Nothing was sent; your message is kept.",
        ...(retry
          ? {}
          : { rejectedSubmission: input }),
      });
      return false;
    }
    // The ordered native route or the enabled connections can change while
    // permissions and attachments are being saved. Never redirect this draft.
    const unavailable = blockedRoute() ?? (
      lifetime.stopAttempt !== stopAttempt || submissionBlocked({ ...state, submitting: false })
        ? "The chat changed before your message could be sent."
        : null
    );
    if (unavailable) {
      if (!retry) clearPending(key);
      update({
        submitting: false,
        error: unavailable,
        ...(retry ? {} : { rejectedSubmission: input }),
      });
      return false;
    }
    const dispatch = { key };
    posting = dispatch;
    update({
      submitting: true,
      error: null,
      uncertainSubmission: { key, ...input, expected_route: expectedRoute },
      rejectedSubmission: null,
      acceptedSubmissionKey: undefined,
    });
    try {
      const { text, ...extras } = input;
      const result = await api.submit(id, key, text, extras, overlapConfirmed, expectedRoute);
      if (posting !== dispatch) return true;
      if (
        result.conversation_id !== id ||
        result.submission_key !== key ||
        !result.request_id
      )
        throw new Error(
          "Studio couldn't confirm your message arrived.",
        );
      acceptSubmission(key, result.request_id);
      // No optimistic transcript or running state: both come from the view.
      return true;
    } catch (reason) {
      if (posting !== dispatch || state.acceptedSubmissionKey === key) return true;
      if (needsReopen(reason)) {
        requireRuntimeReopen();
        update({
          error: `${errorText(reason)} Reopen the chat from the sidebar, then check whether your message arrived. Studio didn't send it again.`,
        });
      } else if (reason instanceof CodingOverlapError && lifetime.attachment === attachment) {
        clearPending(key);
        update({
          overlapWarning: { key, ...input, route, overlap: reason.overlap },
          error: null,
        });
      } else if (
        reason instanceof Error &&
        "admissionRejected" in reason &&
        reason.admissionRejected === true
      ) {
        clearPending(key);
        update({
          rejectedSubmission: input,
          error: errorText(reason),
        });
        return false;
      } else if (state.uncertainSubmission?.key === key) {
        update({
          error: errorText(reason),
        });
      }
      return false;
    } finally {
      if (posting === dispatch) {
        posting = null;
        update({ submitting: false });
      }
      if (!abort) {
        unsubscribeReceipt?.();
        unsubscribeReceipt = undefined;
      }
    }
  }
  async function planControl(
    control: PendingPlanControl,
    operation: (expectedRoute?: ExpectedRoute) => Promise<void>,
  ) {
    const disabled =
      control.kind === "mode"
        ? codingModeControlReason(state)
        : codingPlanControlReason(state);
    if (disabled) {
      update({ planControlError: disabled });
      return;
    }
    const current = attachment;
    update({
      planControl: control,
      planControlReconciling: false,
      planControlError: null,
    });
    let expectedRoute: ExpectedRoute | undefined;
    if (control.kind === "plan" && control.decision !== "save_and_stop") {
      const view = incarnation;
      try {
        expectedRoute = launchRoute();
        if (checkPermissions) {
          await checkPermissions();
          if (view !== incarnation || state.connection !== "connected")
            throw new Error("The chat reconnected. Review the current plan and try again.");
          launchRoute(expectedRoute);
        }
      } catch (reason) {
        if (state.planControl === control)
          update({ planControl: null, planControlError: errorText(reason) });
        return;
      }
    }
    try {
      await operation(expectedRoute);
    } catch (reason) {
      if (current !== attachment) return;
      update({ planControlError: errorText(reason) });
      if (needsReopen(reason)) {
        requireRuntimeReopen();
        return;
      }
    }
    // Acceptance is not authoritative state; reconstruct without replaying.
    if (current !== attachment || abort === null) return;
    update({ planControlReconciling: true });
    connect();
  }
  const readyForCommand = () =>
    state.connection === "connected" &&
    !state.submitting &&
    !state.configuring &&
    !state.configurationUncertain &&
    !state.goalChanging &&
    !state.reconcilingGoal &&
    !state.stopping &&
    !state.reconcilingAction &&
    !state.uncertainSubmission &&
    !state.planControl &&
    !state.commandBusy;
  let commandDiscovery: Promise<boolean> | null = null;
  function discoverCommands() {
    if (!api.commands || state.connection !== "connected") return Promise.resolve(false);
    if (commandDiscovery) return commandDiscovery;
    commandDiscovery = readCommands(api.commands, incarnation);
    return commandDiscovery;
  }
  async function readCommands(read: NonNullable<RunApi["commands"]>, current: number) {
    update({ discoveringCommands: true, commandError: null });
    try {
      const result = await read(id);
      if (current !== incarnation) return false;
      if (result.conversation_id !== id || !Array.isArray(result.commands))
        throw new Error(
          "Studio couldn't load the command list.",
        );
      update({
        commands: result.commands,
        commandsClipped: Boolean(result.clipped),
      });
      return true;
    } catch (reason) {
      if (current === incarnation) update({ commandError: errorText(reason) });
      return false;
    } finally {
      if (current === incarnation) {
        commandDiscovery = null;
        update({ discoveringCommands: false });
      }
    }
  }
  function verifyCommandOutcome(result: CommandOutcome, operation: string) {
    if (
      result.conversation_id !== id ||
      result.operation_id !== operation ||
      !["handled", "display", "submitted"].includes(result.outcome) ||
      (result.outcome === "submitted" && !result.request_id) ||
      (result.outcome === "display" && typeof result.text !== "string") ||
      JSON.stringify(result).length > 65536
    )
      throw new Error("Studio couldn't read the command's result.");
  }
  function settleCommand(
    operation: string,
    outcome: CommandOutcome | null,
    error: string | null,
  ) {
    try {
      commandStore.clear(operation);
      update({
        commandOutcome: outcome,
        uncertainCommand: null,
        commandError: error,
        storageError: null,
      });
    } catch (reason) {
      update({
        commandOutcome: outcome,
        storageError: `Command storage unavailable. Sending is disabled. ${errorText(reason)}`,
      });
    }
  }
  async function reconcileCommand() {
    const pending = state.uncertainCommand;
    if (
      !pending ||
      !pending.reconciled ||
      !api.commandReceipt ||
      state.connection !== "connected" ||
      state.reconcilingCommand ||
      state.commandBusy
    )
      return;
    const current = incarnation;
    update({ reconcilingCommand: true });
    try {
      const receipt = await api.commandReceipt(id, pending.operation_id);
      if (
        current !== incarnation ||
        state.uncertainCommand?.operation_id !== pending.operation_id
      )
        return;
      if (
        receipt.conversation_id !== id ||
        receipt.operation_id !== pending.operation_id
      )
        throw new Error("Studio couldn't read the command's result.");
      if (receipt.status === "completed" && receipt.result) {
        verifyCommandOutcome(receipt.result, pending.operation_id);
        settleCommand(pending.operation_id, receipt.result, null);
      } else if (receipt.status === "failed" && receipt.error) {
        settleCommand(pending.operation_id, null, receipt.error.message);
      } else if (receipt.status === "pending") {
        update({
          commandError:
            "The command is still running. Check its result before you run another.",
        });
      } else throw new Error("Studio couldn't read the command's result.");
    } catch (reason) {
      if (current === incarnation)
        update({
          commandError: `${errorText(reason)} Studio can't tell whether the command ran. Check its effects before you run it again.`,
        });
    } finally {
      if (current === incarnation) update({ reconcilingCommand: false });
    }
  }
  async function changePermissions(change: PermissionChange) {
    if (!readyForCommand() || state.uncertainCommand || state.storageError)
      throw new Error("Wait for the command to finish before changing permissions.");
    await terminal.change(change);
  }
  async function executeCommand(name: string, tail = "") {
    if (!readyForCommand() || state.uncertainCommand || state.storageError)
      throw new Error(
        "Wait for the chat to connect and the last command to finish. Studio didn't run this command.",
      );
    if (!name || !api.command) {
      update({
        commandError:
          "Commands aren't available here, or the command has no name. Nothing was sent.",
      });
      return;
    }
    if (isPermissionCommand(name) && fullAccessRequested(tail)) {
      if (state.terminalPermissions?.kind === "ready") update({ confirmFullTerminalAccess: true });
      else update({ commandError: "Open terminal permissions in the composer to enable Full access." });
      return;
    }
    const operation = makeKey();
    const pending = { name, operation_id: operation, reconciled: false };
    const lifetime = attachment;
    try {
      if (commandStore.load())
        throw new Error("Studio is still checking an earlier command. Wait for it first.");
      commandStore.save(pending); // BEFORE HTTP; identity only, no arguments.
    } catch (reason) {
      update({
        storageError: `Command storage unavailable. No command was sent. ${errorText(reason)}`,
      });
      return;
    }
    // Native admission is final. No optimistic public turn or completion.
    update({
      commandBusy: true,
      commandOutcome: null,
      commandError: null,
      uncertainCommand: pending,
    });
    try {
      const result = await api.command(id, name, tail, operation);
      if (lifetime !== attachment) return; // Detached views cannot resurrect a watcher.
      verifyCommandOutcome(result, operation);
      settleCommand(operation, result, null);
      if (isPermissionCommand(name)) await terminal.refresh();
    } catch (reason) {
      if (lifetime !== attachment) return;
      const rejected =
        reason instanceof Error &&
        "admissionRejected" in reason &&
        reason.admissionRejected === true;
      if (rejected) settleCommand(operation, null, errorText(reason));
      else {
        update({
          commandError: `${errorText(reason)} Checking whether the command ran. Studio won't run it again.`,
        });
        connect();
      }
    } finally {
      if (lifetime === attachment) {
        update({ commandBusy: false });
        void reconcileCommand();
      }
    }
  }
  async function loadHistory(
    direction: "before" | "after",
  ): Promise<"loaded" | "failed" | "ignored"> {
    const previousWindow = historyWindow;
    const anchor =
      direction === "before"
        ? (previousWindow?.first_id ?? firstEntry)
        : previousWindow?.last_id;
    if (
      !cut ||
      !anchor ||
      state.loadingEarlier ||
      state.connection !== "connected" ||
      !(direction === "before" ? state.older : state.newer)
    )
      return "ignored";
    const current = incarnation;
    const captured = previousWindow?.cut ?? cut;
    const intentRevision = readingIntentRevision;
    const label = direction === "before" ? "Earlier" : "Newer";
    update({ loadingEarlier: true, error: null });
    try {
      const page = await readPage(
        captured,
        direction === "before" ? { before: anchor } : { after: anchor },
        abort!.signal,
      );
      if (
        current !== incarnation ||
        intentRevision !== readingIntentRevision ||
        historyWindow !== previousWindow ||
        (!previousWindow && cut !== captured)
      )
        return "ignored";
      const edge = direction === "before" ? page.first_id : page.last_id;
      if (!page.rows.length || !edge || edge === anchor)
        throw new Error(
          `Studio couldn't load ${label.toLowerCase()} messages. Try again or reconnect.`,
        );
      const retained = previousWindow?.rows ?? state.rows;
      const seen = new Set<string>();
      const combined =
        direction === "before"
          ? [...page.rows, ...retained]
          : [...retained, ...page.rows];
      const combinedRows = mergeRows(
        combined.filter((row) => {
          if (seen.has(row.id)) return false;
          seen.add(row.id);
          return true;
        }),
      ).map((row) => ({ ...row, historical: true }));
      historyTrimEdge = direction === "before" ? "end" : "start";
      const { rows, omitted: trimmed } = trimSavedEntries(
        combinedRows,
        MAX_ROWS,
        MAX_TEXT,
        historyTrimEdge,
      );
      historyWindow = {
        cut: captured,
        rows,
        older:
          direction === "before"
            ? page.older
            : trimmed || Boolean(previousWindow?.older),
        newer:
          direction === "after"
            ? page.newer
            : trimmed || Boolean(previousWindow?.newer),
        first_id: rows.find((row) => row.entry_id)?.entry_id ?? page.first_id,
        last_id:
          [...rows].reverse().find((row) => row.entry_id)?.entry_id ??
          page.last_id,
      };
      publishRows();
      return "loaded";
    } catch (reason) {
      if (current === incarnation && intentRevision === readingIntentRevision) {
        if (needsReopen(reason)) requireRuntimeReopen();
        update({ error: errorText(reason) });
        return "failed";
      }
      return "ignored";
    } finally {
      // Even superseded reading intent must release this incarnation's loading
      // flag. Jump does not abort the authoritative native watcher or its reads.
      if (current === incarnation) update({ loadingEarlier: false });
    }
  }
  return {
    discoverCommands,
    refreshTerminalPermissions: terminal.refresh,
    setPermissionNotice: (permissionNotice: string | null) => update({ permissionNotice }),
    changePermissions,
    closeFullTerminalAccess: () => update({ confirmFullTerminalAccess: false }),
    executeCommand,
    reconcileCommand,
    dismissCommandOutcome: () =>
      update({ commandOutcome: null, commandError: null }),
    childView,
    backgroundTerminals: createBackgroundTerminals(id, api),
    getSnapshot: () => state,
    subscribe: notifications.subscribe,
    connect,
    requireRuntimeReopen,
    async continueInterruptedWork() {
      const request = codingInterruptedRequest(state);
      if (!request || !codingCanContinue(state)) return;
      update({ continuationRequested: request.id });
      const sent = await submit(
        {
          text: `Continue the interrupted work from request ${request.id}. Review saved history and the current project state first; do not blindly repeat commands or assume prior actions completed.`,
        },
        makeKey(),
      );
      // Uncertain delivery stays locked to its new key, not another continuation.
      if (sent === false) update({ continuationRequested: null });
    },
    editAnswer(target: AnswerTarget, answers: NativeAnswer[]) {
      const form = state.answerForms.find((item) =>
        sameTarget(item.target, target),
      );
      if (
        !answerable(target) ||
        !form ||
        !["waiting", "error"].includes(form.status)
      )
        return;
      updateAnswer(target, { answers, error: null });
    },
    showRequest(id: string) {
      update({ shownRequest: id });
    },
    async answer(target: AnswerTarget) {
      const form = state.answerForms.find((item) =>
        sameTarget(item.target, target),
      );
      if (
        !form ||
        !answerable(target) ||
        state.connection !== "connected" ||
        state.stopping ||
        !["waiting", "error"].includes(form.status)
      )
        return;
      const current = incarnation;
      updateAnswer(target, { status: "submitting", error: null });
      try {
        const result = await api.answer(id, target, form.answers);
        if (current !== incarnation) return;
        if (
          result.conversation_id !== id ||
          !sameTarget(result, target) ||
          result.accepted !== true
        )
          throw new Error(
            "Studio couldn't confirm your answer arrived.",
          );
        updateAnswer(target, { status: "accepted", error: null });
      } catch (reason) {
        if (current !== incarnation) return;
        const latest = state.answerForms.find((item) =>
          sameQuestion(item.target, target),
        );
        if (latest?.status === "accepted") {
          if (needsReopen(reason)) requireRuntimeReopen();
          return; // Public native evidence supersedes a lost ACK, not owner loss.
        }
        const rejected =
          reason instanceof Error &&
          "admissionRejected" in reason &&
          reason.admissionRejected === true;
        updateAnswer(target, {
          status: rejected ? "error" : "uncertain",
          error: rejected
            ? errorText(reason)
            : `${errorText(reason)} Checking whether your answer arrived. Studio won't send it again.`,
        });
        if (needsReopen(reason)) {
          requireRuntimeReopen();
        } else {
          // Even a rejection can race cancellation/replacement. Rebuild authority
          // before admitting a new action, retaining the exact question's draft.
          connect();
        }
      }
    },
    async configure(change: CodingConfigurationChange) {
      if (
        state.connection !== "connected" ||
        state.submitting ||
        state.configuring ||
        state.configurationUncertain ||
        state.planControl ||
        state.goalChanging ||
        state.reconcilingGoal ||
        state.commandBusy ||
        state.uncertainCommand
      )
        throw new Error(
          "Wait for the current step to finish before changing the model.",
        );
      ++configurationEpoch;
      update({ configuring: true, error: null });
      try {
        // Ordered native state, not this response, owns the next-request
        // choice; the reply only tells the caller what was accepted.
        return await api.configure(id, change);
      } catch (reason) {
        const rejected =
          reason instanceof Error &&
          "admissionRejected" in reason &&
          reason.admissionRejected === true;
        update({
          configurationUncertain: !rejected,
          error: rejected
            ? errorText(reason)
            : `${errorText(reason)} Reconnect to check the model before you change it again. Studio didn't send the change again.`,
        });
        if (needsReopen(reason)) requireRuntimeReopen();
        throw reason;
      } finally {
        ++configurationEpoch;
        update({ configuring: false });
      }
    },
    detach() {
      clearModeWait();
      if (state.overlapWarning) this.cancelOverlap();
      if (!posting) {
        unsubscribeReceipt?.();
        unsubscribeReceipt = undefined;
      }
      ++attachment;
      ++incarnation;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      abort?.abort();
      abort = null;
      update({ answerTargets: [] });
      childView.detach();
    },
    /** Mode-only: the reply is not authority. The already-ordered native view
     * settles it; one fresh capture is read only if that never confirms. */
    async setMode(mode: CodingMode) {
      const disabled = codingModeControlReason(state);
      if (disabled) {
        update({ planControlError: disabled });
        return;
      }
      const current = attachment;
      clearModeWait();
      update({
        planControl: { kind: "mode", mode },
        planControlReconciling: false,
        planControlError: null,
      });
      try {
        const result = await api.setMode(id, mode);
        if (result.conversation_id !== id || result.mode !== mode)
          throw new Error(
            "Studio couldn't confirm the mode change.",
          );
      } catch (reason) {
        if (current !== attachment) return;
        if (needsReopen(reason)) {
          // The owner is gone: keep the control blocked until deliberate reopen.
          update({ planControlError: errorText(reason) });
          requireRuntimeReopen();
          return;
        }
        if (
          reason instanceof Error &&
          "admissionRejected" in reason &&
          reason.admissionRejected === true
        ) {
          // Definite refusal before native admission: the ordered view still
          // reports the authoritative mode, so nothing needs reconstruction.
          update({ planControl: null, planControlError: errorText(reason) });
          return;
        }
        update({
          planControlError: `${errorText(reason)} Waiting for the chat to show the current mode.`,
        });
      }
      if (current !== attachment || abort === null) return;
      modeAwaiting = true;
      settleMode();
      if (state.planControl?.kind !== "mode") return;
      modeTimer = setTimeout(() => {
        modeTimer = null;
        if (current !== attachment || state.planControl?.kind !== "mode")
          return;
        modeAwaiting = false;
        update({ planControlReconciling: true });
        connect();
      }, options.modeSettleDelay ?? 5000);
    },
    async decidePlan(plan: NativePlan, decision: PlanDecision) {
      if (
        state.native?.plan?.id !== plan.id ||
        state.native.plan.revision !== plan.revision
      ) {
        update({
          planControlError:
            "This plan changed. Review the latest version before you choose.",
        });
        return;
      }
      const reason = codingPlanDecisionReason(
        state,
        state.native.plan,
        decision,
      );
      if (reason) {
        update({ planControlError: reason });
        return;
      }
      await planControl(
        { kind: "plan", plan_id: plan.id, revision: plan.revision, decision },
        async (expectedRoute) => {
          const result = await api.decidePlan(id, plan, decision, expectedRoute);
          if (
            result.conversation_id !== id ||
            result.plan_id !== plan.id ||
            result.decision !== decision
          )
            throw new Error(
              "Studio couldn't confirm your choice arrived. Check the plan's status before choosing again.",
            );
        },
      );
    },
    draftGoal(action: "start" | "edit" | null) {
      update({ goalDraft: action && { action }, goalNotice: null });
    },
    async changeGoal(change: GoalChange, reviewed?: ExpectedRoute) {
      const controls = state.native?.goal_controls;
      const admission = controls?.actions.find(
        (item) => item.action === change.action,
      );
      if (
        state.connection !== "connected" ||
        state.planControl ||
        state.goalChanging ||
        state.reconcilingGoal ||
        state.stopping ||
        state.reconcilingAction ||
        state.submitting ||
        state.uncertainSubmission ||
        state.configuring ||
        state.configurationUncertain ||
        state.commandBusy ||
        state.uncertainCommand ||
        state.storageError ||
        state.overlapWarning
      ) {
        update({
          goalNotice:
            "Wait for the current action to finish before changing the goal.",
        });
        return false;
      }
      if (
        !controls ||
        controls.revision !== change.revision ||
        !admission?.admitted ||
        !api.changeGoal
      ) {
        update({
          goalNotice:
            controls?.revision !== change.revision
              ? "The goal changed. Check it and try again."
              : (admission?.reason ?? "This chat can't run goals."),
        });
        return false;
      }
      const current = incarnation;
      update({ goalChanging: change.action, goalNotice: null });
      let expectedRoute: ExpectedRoute | undefined;
      if (change.action !== "pause" && change.action !== "clear") {
        try {
          if (change.action === "start" || change.action === "resume")
            expectedRoute = launchRoute(reviewed);
          if (checkPermissions) {
            await checkPermissions();
            if (expectedRoute) launchRoute(expectedRoute);
          }
        } catch (reason) {
          if (current === incarnation) update({ goalChanging: null, goalNotice: errorText(reason) });
          return false;
        }
        if (current !== incarnation || state.connection !== "connected") return false;
      }
      try {
        const result = await api.changeGoal(id, change, expectedRoute);
        if (current !== incarnation) return false;
        if (
          result.conversation_id !== id ||
          !(result.request_id === null || typeof result.request_id === "string")
        )
          throw new Error(
            "Studio couldn't confirm the goal change.",
          );
        update({ goalChanging: null, goalDraft: null });
        if (state.native?.goal_controls?.revision === change.revision) {
          update({ reconcilingGoal: change.action });
          connect();
        }
        return true;
      } catch (reason) {
        if (current !== incarnation) return false;
        // Reconstruct stale/busy refusals, but never retarget a lost owner or
        // automatically retry a non-idempotent goal command.
        const requiresReopen = needsReopen(reason);
        update({
          goalChanging: null,
          reconcilingGoal: change.action,
          goalNotice: requiresReopen
            ? `${errorText(reason)} Reopen the chat before changing the goal. Studio did not send it again.`
            : `${errorText(reason)} Studio did not send it again. Check the goal before trying again.`,
        });
        if (requiresReopen) requireRuntimeReopen();
        else connect();
        return false;
      }
    },
    async send(text: string, extras: CodingInputExtras = {}, delivery?: FollowUpDelivery) {
      if (!text.trim()) return false;
      const command = parseCodingCommand(text);
      if (command) return executeCommand(command.name, command.tail);
      // A blocked goal takes the user's own words as guidance when it resumes.
      const revision = state.native?.goal_controls?.revision;
      if (
        revision &&
        !delivery &&
        !extras.images?.length &&
        promptResumesGoal(state)
      ) {
        const guidance = { kind: "text" as const, text: text.trim() };
        if (!(await this.changeGoal({ revision, action: "resume", guidance })))
          throw new Error(state.goalNotice ?? "The goal could not resume.");
        return true;
      }
      const terminalBlocked = terminalSendBlockedReason(state);
      if (terminalBlocked) throw new Error(terminalBlocked);
      if (state.commandBusy || state.uncertainCommand)
        throw new Error(
          "Wait for the last command to finish before sending.",
        );
      if (state.uncertainSubmission)
        throw new Error(
          "Studio is still checking whether your last message arrived. Wait for it before sending.",
        );
      if (
        state.overlapWarning ||
        state.submitting ||
        state.configuring ||
        state.configurationUncertain ||
        state.planControl ||
        state.goalChanging ||
        state.reconcilingGoal ||
        state.stopping ||
        state.reconcilingAction ||
        state.storageError ||
        state.connection !== "connected"
      )
        throw new Error(
          "Wait for the current step to finish, or resolve the warning, before sending.",
        );
      // Freeze rich input before preflight and retain it through confirmation/retry.
      const input = structuredClone({ text, ...extras, ...(delivery ? { delivery } : {}) });
      const key = makeKey();
      const current = incarnation;
      const beforeStop = stopAttempt;
      update({ submitting: true, error: null, rejectedSubmission: null });
      const shown = state.terminalPermissions ?? null;
      const route = state.native?.configuration;
      let overlap: ProjectOverlap;
      try {
        overlap = await api.checkOverlap(id).catch((error) => {
          throw new Error(`Project overlap check failed. ${errorText(error)}`);
        });
      } catch (reason) {
        update({
          submitting: false,
          error:
            current === incarnation
              ? `${errorText(reason)} No prompt was sent.`
              : state.error,
          rejectedSubmission: input,
        });
        return false;
      }
      if (
        current !== incarnation ||
        beforeStop !== stopAttempt ||
        state.connection !== "connected" ||
        state.stopping ||
        state.reconcilingAction
      ) {
        update({
          submitting: false,
          rejectedSubmission: input,
        });
        return false; // Reconnect/detach invalidated preflight, not permission to send.
      }
      update({ submitting: false });
      if (overlap.conversations.length) {
        update({ overlapWarning: { key, ...input, route, overlap } });
        return false;
      }
      return await submit(input, key, false, shown, route);
    },
    async continueOverlap() {
      const warning = state.overlapWarning;
      if (!warning || submissionBlocked(state)) return false;
      const { key, overlap: _overlap, route, ...input } = warning;
      update({ overlapWarning: null });
      return await submit(input, key, true, undefined, route);
    },
    cancelOverlap() {
      const warning = state.overlapWarning;
      if (!warning) return;
      const { key: _key, overlap: _overlap, route: _route, ...input } = warning;
      // Only abandon this known-unadmitted draft; never cancel another request.
      update({
        overlapWarning: null,
        rejectedSubmission: input,
        error: null,
      });
    },
    async retrySubmission() {
      const pending = state.uncertainSubmission;
      if (!pending) return false;
      if (options.draft?.hasPendingSend()) {
        update({ error: waitingForPost });
        return false;
      }
      const current = incarnation;
      const beforeStop = stopAttempt;
      let images: CodingImage[] | undefined;
      try {
        // Exactly the original bytes, verified by digest, or no retry at all.
        images = await pendingStore.images(pending);
      } catch (reason) {
        update({ error: errorText(reason) });
        return false;
      }
      if (current !== incarnation || beforeStop !== stopAttempt || state.uncertainSubmission !== pending)
        return false;
      return await submit(
        { ...pendingInput(pending), ...(images ? { images } : {}) },
        pending.key,
      );
    },
    clearRejectedSubmission() {
      update({ rejectedSubmission: null });
    },
    /** Composer text already cleared by the shipped runtime, refused before any
     * delivery: keep it restorable. Not a transcript row or uncertain delivery. */
    retainUnsent(input: CodingInput, reason: unknown) {
      update({
        error: `${errorText(reason)} No prompt was sent; your input is retained.`,
        rejectedSubmission: structuredClone(input),
      });
    },
    async withdrawFollowUp(requestId: string): Promise<boolean> {
      if (!api.withdraw || state.connection !== "connected")
        throw new Error("Reconnect to withdraw a follow-up.");
      const pending = state.native?.requests.some(
        (request) => request.id === requestId && request.pending_follow_up,
      );
      if (!pending) return false;
      const current = incarnation;
      try {
        const { withdrawn } = await api.withdraw(id, requestId);
        if (typeof withdrawn !== "boolean") throw new Error("Studio couldn't confirm the follow-up was withdrawn.");
        return withdrawn;
      } catch (reason) {
        if (current === incarnation) {
          if (needsReopen(reason)) requireRuntimeReopen();
          update({ error: errorText(reason) });
        }
        throw reason;
      }
    },
    async stop() {
      const request = codingStopTarget(state);
      if (!request) return;
      const current = attachment;
      const attempt = ++stopAttempt;
      update({
        stopping: request,
        retryStop: null,
        error: null,
        answerTargets: [],
      });
      try {
        const result = await api.cancel(id, request);
        // Watcher reconstruction (including plan/mode and goal reconciliation)
        // leaves this exact Stop pending. Detach, a later attempt and settlement
        // supersede it.
        if (
          current !== attachment ||
          attempt !== stopAttempt ||
          state.stopping !== request
        )
          return;
        if (result.conversation_id !== id || result.request_id !== request)
          throw new Error(
            "Studio couldn't confirm your Stop arrived.",
          );
        if (!result.cancel_requested) {
          update({
            reconcilingAction: request,
            error:
              "Your Stop didn't reach this run. Checking the chat before anything else.",
          });
          connect();
        }
      } catch (reason) {
        if (
          current !== attachment ||
          attempt !== stopAttempt ||
          state.stopping !== request
        )
          return;
        if (needsReopen(reason)) {
          requireRuntimeReopen();
          update({
            error: `${errorText(reason)} Reopen the chat from the sidebar before you do anything else. Studio didn't send Stop again.`,
          });
          return;
        }
        update({
          reconcilingAction: request,
          error:
            errorText(reason) +
            " Checking whether the run stopped. Studio won't send Stop again.",
        });
        connect();
      }
    },
    setReading(away: boolean) {
      if (!away) {
        readingWindow = null;
        return;
      }
      if (cut && state.rows.length)
        readingWindow = historyWindow ?? readingSnapshot(cut);
    },
    showLatest() {
      ++readingIntentRevision;
      historyWindow = null;
      readingWindow = null;
      publishRows();
    },
    loadEarlier() {
      return loadHistory("before");
    },
    loadNewer() {
      return loadHistory("after");
    },
  };
}
export type CodingRun = ReturnType<typeof createCodingRun>;

/** The exact native request Stop may target now, or null: the active request
 * this opened owner last reported. Capture, recovery, a lost or delayed view and
 * navigation keep it, since native judges a stale cancel and request IDs are never
 * reused. Observed completion, a newer native state, or owner loss/a new runtime
 * incarnation retires it; requests are routed only to this opening's generation. */
export function codingStopTarget(state: CodingRunState | null): string | null {
  if (
    !state ||
    state.reopenRequired ||
    state.stopping ||
    state.reconcilingAction
  )
    return null;
  const request = state.native?.active_request ?? null;
  return request && state.completion?.request_id !== request ? request : null;
}

export function codingInterruptedRequest(state: CodingRunState | null) {
  const latest = state?.native?.requests.at(-1);
  return latest?.status === "interrupted" ? latest : null;
}

export function codingCanContinue(state: CodingRunState | null): boolean {
  const request = codingInterruptedRequest(state);
  return Boolean(
    state &&
      request &&
      !submissionBlocked(state) &&
      !state.native?.active_request &&
      !state.native?.requests.some(
        (item) => item.status === "queued" || item.status === "running",
      ) &&
      !state.overlapWarning &&
      !state.uncertainSubmission &&
      state.continuationRequested !== request.id,
  );
}

/** Why a new prompt cannot be admitted now; null when native admission may be tried.
 * One rule for the Send button, Enter, the adapter and `send` itself. */
function fullAccessRequested(tail: string) {
  try {
    const change: unknown = JSON.parse(tail);
    return typeof change === "object" && change !== null && "terminal" in change && change.terminal === "full";
  } catch {
    return false;
  }
}

function terminalSendBlockedReason(state: CodingRunState) {
  if (state.terminalPermissions?.kind === "changing") return "Updating terminal permissions.";
  if (state.terminalPermissions?.kind === "unknown") return "Check terminal permissions before sending.";
  return null;
}

export function codingSendBlockedReason(
  state: CodingRunState | null,
): string | null {
  if (!state) return "Choose a project folder first.";
  if (state.connection !== "connected")
    return "Waiting for the chat to connect.";
  if (state.storageError) return "Browser storage is unavailable.";
  if (state.uncertainSubmission)
    return "Checking whether your last message arrived.";
  if (state.submitting) return "Sending…";
  if (state.stopping || state.reconcilingAction)
    return "Waiting for Stop to finish.";
  if (state.planControl)
    return state.planControl.kind === "mode"
      ? "Waiting for the mode to change."
      : "Waiting for your plan choice to go through.";
  if (state.configuring || state.configurationUncertain)
    return "Waiting for the model change.";
  if (state.native?.selection_unavailable)
    return state.native.selection_unavailable;
  if (state.goalChanging || state.reconcilingGoal)
    return "Waiting for the goal change.";
  if (state.commandBusy || state.uncertainCommand)
    return "Waiting for the command to finish.";
  if (state.overlapWarning) return "Resolve the project overlap warning.";
  const request = state.native?.user_requests[0];
  if (request)
    return request.approval
      ? "Allow or deny the request above first."
      : "Answer the question first.";
  if (state.native?.execution_preparation?.phase === "cleanup_pending")
    return "Waiting for local model cleanup.";
  return terminalSendBlockedReason(state);
}

/** Typing is never native work; only a missing owner or failed storage stops it. */
export function codingCanEdit(
  state: CodingRunState | null,
  run: CodingRun | null,
): boolean {
  return Boolean(state && run && !state.storageError);
}

export function codingModeControlReason(
  state: CodingRunState | null,
): string | null {
  if (!state?.native) return "Open a coding conversation first.";
  if (state.connection !== "connected" || state.disconnected)
    return "Wait for the chat to connect.";
  if (state.planControl)
    return state.planControlReconciling
      ? "Checking the chat's latest state."
      : "Waiting for your last choice to go through.";
  if (state.goalChanging || state.reconcilingGoal)
    return "Wait for the goal change to finish before changing the plan or mode.";
  if (state.stopping || state.reconcilingAction)
    return "Wait for Stop to finish.";
  if (state.submitting || state.uncertainSubmission)
    return "Wait for your message to send before changing the plan or mode.";
  if (state.configuring || state.configurationUncertain)
    return "Wait for the model change to finish before changing the plan or mode.";
  if (state.commandBusy || state.uncertainCommand || state.storageError)
    return "Wait for the command to finish before changing the plan or mode.";
  if (state.overlapWarning)
    return "Resolve the project overlap warning before changing the plan or mode.";
  return null;
}

export function codingPlanControlReason(
  state: CodingRunState | null,
): string | null {
  if (state?.native?.user_requests.length)
    return "Answer the question or approval before you choose for the plan.";
  return (
    codingModeControlReason(state) ??
    planDisabledExplanation(state?.native?.action_disabled_reason)
  );
}

export function codingPlanDecisionReason(
  state: CodingRunState | null,
  plan: NativePlan,
  decision?: PlanDecision,
): string | null {
  if (state?.viewingEarlier)
    return "Jump to latest to review the current plan before choosing an action.";
  if (plan.status === "saved_stopped" && decision === "save_and_stop")
    return "This plan is already saved and stopped. Choose implementation explicitly when ready.";
  return (
    codingPlanControlReason(state) ??
    planDisabledExplanation(plan.action_disabled_reason) ??
    (!["review_pending", "saved_stopped"].includes(plan.status)
      ? "This plan isn't waiting for a decision."
      : null)
  );
}

/** Current status feedback is request-scoped; earlier failures stay in native history. */
export function codingRunCompletion(state: CodingRunState | null) {
  if (!state?.completion) return null;
  const completion = state.completion;
  const request =
    state.stopping ??
    state.native?.active_request ??
    state.native?.requests.at(-1)?.id;
  return !request || request === completion.request_id ? completion : null;
}

export function codingRunLabel(state: CodingRunState): string {
  if (state.connection === "disconnected")
    return state.stopping
      ? "Disconnected · stopping unconfirmed"
      : "Disconnected · work may still be running";
  if (state.connection === "loading") return "Loading the chat…";
  if (state.stopping) return "Stopping… waiting for terminal cleanup";
  const preparation = state.native?.execution_preparation;
  if (preparation?.phase === "cleanup_pending")
    return "Cleanup pending · local model protection retained";
  if (preparation?.phase === "loading") return "Loading Studio local model…";
  if (preparation?.phase === "busy")
    return "Studio busy · retry when it's free";
  if (preparation?.phase === "failed") return "Local model didn't load";
  if (state.native?.user_requests.length) return "Waiting for user input";
  if (state.native?.active_request) return "Running";
  if (state.native?.requests.some((request) => request.status === "queued"))
    return "Queued";
  const latest = state.native?.requests.at(-1)?.status;
  if (codingRunCompletion(state)?.error)
    return "Failed · the run ended with an error";
  if (latest === "failed") return "Failed";
  if (latest === "interrupted")
    return "Interrupted · explicit continuation required";
  if (latest === "cancelled") return "Stopped";
  return latest === "completed" ? "Completed" : "Ready";
}
