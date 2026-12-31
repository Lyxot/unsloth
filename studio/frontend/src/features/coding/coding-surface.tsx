// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type { GoalDraftValues } from "./goal";
import { useExternalProvidersStore } from "@/features/chat";
import { composerColumnInset, readViewportBox } from "@/components/assistant-ui/composer-column-inset";
import { Button } from "@/components/ui/button";
import { useUiSpaceScale } from "@/hooks/use-ui-space-scale";
import { watchComposerClearance } from "@/lib/toast-offset";
import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { ArrowDown } from "lucide-react";
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { watchAnswerFocus } from "./answer-focus";
import { codingModelApi, createCodingRunApi } from "./api";
import { createBrowserAccess } from "./browser-access";
import { CodingComposer } from "./coding-composer";
import { CommandFeedback, ComposerFooter } from "./composer-footer";
import { DockStrips } from "./dock-strips";
import { HistoryEdge } from "./history-edge";
import {
  createHistoryScroll,
  type HistoryDirection,
  type HistoryScroll,
} from "./history-scroll";
import type { CodingInputDraft } from "./input";
import { CodingModelSelector } from "./coding-model-selector";
import { ReplyMenu } from "./model-handoff-dialog";
import { type CodingConfiguration, type CodingConfigurationChange, studioConnectionBlockedReason } from "./model-selection";
import { ProjectOverlapDialog } from "./project-overlap-dialog";
import { CodingRecoveryControls } from "./recovery-controls";
import { useCodingPanel } from "./panel-controller";
import { StatusCard, useStatusCardPinned } from "./status-card";
import { codingRunAdapter } from "./run-runtime";
import {
  type CodingRun,
  type CodingRunState,
  codingCanEdit,
  codingRunCompletion,
  codingRunLabel,
  codingSendBlockedReason,
  createCodingRun,
} from "./run-session";
import type { CodingRuntimeStatus } from "./runtime-maintenance";
import { DisclosureMemory } from "./tool-report";
import {
  AnswerFocus,
  PendingUserBlock,
  TranscriptBlocks,
  WorkingLine,
} from "./transcript";
import {
  createTranscriptProjection,
  pendingUserMessage,
  transcriptWindow,
} from "./transcript-model";
import {
  type TranscriptReader,
  createTranscriptReader,
} from "./transcript-reader";
import { CodingUnsentDraft } from "./unsent-draft";
import { endedChanges, toTurnTiming } from "./workspace-model";

const notice = "text-xs text-muted-foreground";
const alert =
  "text-xs text-destructive";

function StatusNotices({
  state,
  run,
  canAct,
}: {
  state: CodingRunState;
  run: ReturnType<typeof createCodingRun> | null;
  canAct: boolean;
}) {
  const completion = codingRunCompletion(state);
  const preparation = state.native?.execution_preparation;
  return (
    <>
      {state.disconnected && (
        <output
          data-testid="coding-disconnect-banner"
          className={`${notice} flex flex-wrap items-center gap-2`}
        >
          <span className="min-w-0 flex-1">
            {state.reopenRequired
              ? "Disconnected · work may still be running. Reopen this conversation from the sidebar."
              : "Disconnected · work may still be running. Reconnecting…"}
          </span>
          {!state.reopenRequired && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 rounded-full"
              onClick={() => run?.connect()}
            >
              Reconnect
            </Button>
          )}
        </output>
      )}
      {!state.disconnected &&
        !state.reopenRequired &&
        state.configurationUncertain && (
          <div className={`${notice} flex flex-wrap items-center gap-2`}>
            <span className="min-w-0 flex-1">
              The model change wasn't confirmed.
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 rounded-full"
              onClick={() => run?.connect()}
            >
              Reconnect
            </Button>
          </div>
        )}
      {state.native?.selection_unavailable && (
        <output
          className={`${notice} block break-words`}
          data-testid="coding-selection-unavailable"
        >
          {state.native.selection_unavailable}
        </output>
      )}
      {preparation && preparation.phase !== "loading" && (
        <div
          data-testid="coding-local-preparation"
          className={`${notice} flex flex-wrap items-center gap-2 break-words`}
        >
          <p role="alert" className="min-w-0 flex-1">
            {preparation.message ?? "The local model needs attention."}
          </p>
          {preparation.retryable &&
            ["busy", "failed"].includes(preparation.phase) && (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 rounded-full"
                disabled={!canAct || Boolean(state.native?.active_request)}
                onClick={() => void run?.configure({}).catch(() => {})}
              >
                {state.configuring ? "Retrying…" : "Retry"}
              </Button>
            )}
        </div>
      )}
      {/* A refused local model already shows its reason above, with Retry. */}
      {completion?.error &&
        !(preparation && ["busy", "failed"].includes(preparation.phase)) && (
          <p role="alert" className={`${alert} break-words`}>
            {completion.error}
          </p>
        )}
      {state.error && !state.uncertainSubmission && state.error !== completion?.error && state.error !== state.planControlError && (
        <p role="alert" className={`${alert} break-words`}>
          {state.error}
        </p>
      )}
      {state.storageError && (
        <p
          role="alert"
          data-testid="coding-submission-storage-error"
          className={`${alert} break-words`}
        >
          {state.storageError}
        </p>
      )}
      {state.planControlError && (
        <p role="alert" className={`${alert} break-words`}>
          {state.planControlError}
        </p>
      )}
      <CodingRecoveryControls state={state} run={run} />
      {(state.reconcilingAction || state.retryStop) && (
        <output
          className={`${notice} block`}
          data-testid="coding-action-reconciliation"
        >
          {state.reconcilingAction
            ? "Checking whether Stop took effect…"
            : "Stop may not have taken effect. Press Stop again to retry it."}
        </output>
      )}
      {state.uncertainSubmission && !state.submitting && state.connection !== "loading" && (
        <div
          data-testid="coding-delivery-recovery"
          data-submission-key={state.uncertainSubmission.key}
          className={`${notice} flex flex-wrap items-center gap-2`}
        >
          <p role="alert" title={state.error ?? undefined}>Delivery unconfirmed.</p>
          <Button
            variant="ghost"
            size="sm"
            className="h-auto px-1 py-0 text-xs"
            data-testid="coding-retry-submission"
            disabled={
              state.connection !== "connected" ||
              state.submitting ||
              state.configuring ||
              state.configurationUncertain ||
              Boolean(
                state.stopping || state.storageError || state.reconcilingAction,
              )
            }
            onClick={() => void run?.retrySubmission()}
          >
            Retry
          </Button>
        </div>
      )}
    </>
  );
}

interface CodingLanding {
  provider?: string;
  /** Folder chip above the composer. */
  project: React.ReactNode;
  terminalPermissions?: React.ReactNode;
  /** Model chip for the first request. */
  modelPicker: (onSendBlockedChange: (reason: string | null) => void) => React.ReactNode;
  onStart: () => void;
  /** Start goal on the landing: creates the chat, which starts the goal. */
  onStartGoal: (goal: GoalDraftValues) => void;
  starting: boolean;
  blocked: string | null;
}

export function CodingSurface({
  conversationId,
  conversationGeneration,
  cwd,
  runtimeStatus,
  onRuntimeLost,
  draft,
  landing,
  autoSend = false,
  autoSendTarget,
  onAutoSent,
  carriedGoal = null,
  onGoalCarried,
  onConfigured,
  onRun,
}: {
  /** The open conversation's run, for surfaces outside this one. */
  onRun: (run: CodingRun | null) => void;
  conversationId: string | null;
  conversationGeneration?: number;
  cwd?: string | null;
  runtimeStatus: CodingRuntimeStatus | null;
  onRuntimeLost?: () => void;
  /** The session-owned composer draft of this view; it may outlive the surface. */
  draft: CodingInputDraft;
  /** No conversation yet: choose folder and model, then Send creates one. */
  landing?: CodingLanding | null;
  autoSend?: boolean;
  autoSendTarget?: CodingConfigurationChange | null;
  onAutoSent?: () => void;
  carriedGoal?: { values: GoalDraftValues; start: boolean } | null;
  onGoalCarried?: () => void;
  /** A confirmed model change, remembered for the next new conversation. */
  onConfigured?: (configuration: CodingConfiguration) => void;
}) {
  const [browser] = useState(createBrowserAccess);
  const [run] = useState(() => {
    if (
      !conversationId ||
      typeof conversationGeneration !== "number" ||
      !Number.isSafeInteger(conversationGeneration) ||
      conversationGeneration < 1
    )
      return null;
    return createCodingRun(
      conversationId,
      createCodingRunApi(conversationGeneration),
      undefined,
      {
        onRuntimeLost,
        projectTerminal: Boolean(cwd),
        disabledProviders: () => useExternalProvidersStore.getState().disabledProviders,
        waitForBrowser: browser.beforeSend,
        verifyBrowser: browser.verify,
      },
    );
  });
  useEffect(() => {
    onRun(run);
    return () => onRun(null);
  }, [run, onRun]);
  const state = useSyncExternalStore(
    run?.subscribe ?? (() => () => {}),
    run?.getSnapshot ?? (() => null),
  );
  const { refreshGit } = useCodingPanel();
  const requestId = state?.native?.active_request;
  const priorRequest = useRef(requestId);
  useEffect(() => {
    if (priorRequest.current && requestId === null) refreshGit();
    priorRequest.current = requestId;
  }, [requestId, refreshGit]);
  // The card's change counts follow the agent's writes while it works, not only at the end.
  const ended = endedChanges(state?.rows ?? []);
  const priorEnded = useRef(ended);
  useEffect(() => {
    if (ended > priorEnded.current) {
      refreshGit();
    }
    priorEnded.current = ended;
  }, [ended, refreshGit]);
  const [projection] = useState(createTranscriptProjection);
  const [disclosures] = useState(() => new Map<string, boolean>());
  const isLanding = !conversationId && Boolean(landing);
  const composerColumn = useRef<HTMLDivElement>(null);
  const uiSpaceScale = useUiSpaceScale();
  // The landing and the open conversation mount different composer columns.
  useEffect(() => {
    const column = composerColumn.current;
    return column ? watchComposerClearance(column, uiSpaceScale) : undefined;
  }, [uiSpaceScale, isLanding]);
  const statusShown = Boolean(run && state && conversationId);
  const cardPinned = useStatusCardPinned();
  const transcriptArea = useRef<HTMLDivElement>(null);
  const roomy = useWiderThan(transcriptArea, CARD_BESIDE_COLUMN, isLanding);
  // The pinned card sits beside the column when the surface is wide enough for both.
  const besideCard = statusShown && cardPinned && roomy ? "sm:pr-85" : "";
  const canEdit = isLanding ? !landing?.starting : codingCanEdit(state, run);
  const disabledProviders = useExternalProvidersStore((store) => store.disabledProviders);
  const [pickerBlocked, setPickerBlocked] = useState<string | null>(isLanding ? null : "Waiting for models.");
  const sendBlocked =
    (isLanding ? landing?.blocked : codingSendBlockedReason(state)) ??
    studioConnectionBlockedReason(
      isLanding ? landing?.provider : state?.native?.configuration.provider,
      disabledProviders,
    ) ?? pickerBlocked;
  const runtime = useExternalStoreRuntime(
    codingRunAdapter(state, run, draft, projection, canEdit),
  );
  const blocks = projection.project(state?.rows ?? [], transcriptWindow(state));
  const pendingUser = pendingUserMessage(state);
  const viewport = useRef<HTMLElement>(null);
  const dock = useRef<HTMLElement>(null);
  // The prompt follows the visible column, including the scrollbar and
  // any room reserved for a pinned run status.
  useLayoutEffect(() => {
    const scroller = viewport.current;
    const target = dock.current;
    if (!scroller || !target) return;
    const align = () => {
      const { left, right } = composerColumnInset(
        readViewportBox(scroller),
        target.getBoundingClientRect(),
      );
      target.style.setProperty("--composer-dock-inset-left", `${left}px`);
      target.style.setProperty("--composer-dock-inset-right", `${right}px`);
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [isLanding]);
  const answerFocus = useRef<string | null>(null);
  const promptInput = useRef<HTMLTextAreaElement>(null);
  const statusFocus = useRef<HTMLDivElement>(null);
  const transcriptContent = useRef<HTMLDivElement>(null);
  const reader = useRef<TranscriptReader | null>(null);
  const historyScroll = useRef<HistoryScroll | null>(null);
  const [failedEdge, setFailedEdge] = useState<HistoryDirection | null>(null);
  const [reading, setReading] = useState({ away: false, newActivity: false });
  useLayoutEffect(() => {
    if (!viewport.current || !transcriptContent.current) return;
    const controller = createTranscriptReader(
      viewport.current,
      transcriptContent.current,
      (next) => {
        run?.setReading(next.away);
        setReading((prior) =>
          prior.away === next.away && prior.newActivity === next.newActivity
            ? prior
            : next,
        );
      },
    );
    reader.current = controller;
    return () => {
      controller.dispose();
      reader.current = null;
    };
  }, [run]);
  useLayoutEffect(() => {
    if (!viewport.current || !run) return;
    let pagingFailed = false;
    const controller = createHistoryScroll(
      viewport.current,
      () => {
        const current = run.getSnapshot();
        return {
          before: current.older,
          after: current.newer || current.viewingEarlier,
          ready: current.connection === "connected",
          busy: current.loadingEarlier,
          error: pagingFailed,
        };
      },
      async (direction, released) => {
        if (direction === "after" && !run.getSnapshot().newer) {
          run.showLatest();
          // A released thumb cannot move further; wheel and keys can keep scrolling.
          if (released) reader.current?.follow();
          return;
        }
        setFailedEdge(null);
        reader.current?.pause();
        const result =
          direction === "before"
            ? await run.loadEarlier()
            : await run.loadNewer();
        pagingFailed = result === "failed";
        setFailedEdge(pagingFailed ? direction : null);
      },
      { prefetchEarlier: true },
    );
    historyScroll.current = controller;
    return () => {
      controller.dispose();
      historyScroll.current = null;
    };
  }, [run]);
  useEffect(() => {
    const releaseFocus = watchAnswerFocus(answerFocus, document, window);
    const disconnect = run?.openBrowser && conversationId
      ? browser.watch(`coding:${conversationId}`, run.openBrowser, run)
      : undefined;
    run?.connect();
    return () => {
      disconnect?.();
      releaseFocus();
      run?.detach();
    };
  }, [browser, conversationId, run]);
  useEffect(() => {
    if (!run || !runtimeStatus || conversationGeneration === undefined) return;
    // Successful create/open invalidates prior observations before this owner is
    // published. Fresh epochs are opaque: inequality, not numeric order, is loss.
    const replaced = runtimeStatus.generation !== conversationGeneration;
    // Same-generation restart preparation/uncertainty is not proof of process
    // loss. A refused attempt must leave the connected view and Stop available.
    if (
      replaced ||
      ["disconnected", "stopped", "cleanup_failed"].includes(
        runtimeStatus.state,
      )
    )
      run.requireRuntimeReopen();
  }, [runtimeStatus, conversationGeneration, run]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Restore geometry after row/question DOM replacement, not only new activity.
  useLayoutEffect(() => {
    reader.current?.activity(
      state?.activityVersion ?? 0,
      Boolean(state?.viewingEarlier),
    );
    reader.current?.restore();
  }, [
    state?.rows,
    state?.native?.user_requests,
    state?.activityVersion,
    state?.acceptedSubmission,
    state?.viewingEarlier,
  ]);
  // The live tail already shows activity; otherwise a quiet working line does.
  const tail = blocks.at(-1);
  const tailStreaming =
    (tail?.kind === "activity" && tail.live) ||
    (tail?.kind === "prose" && tail.live);
  const configuration = state?.native?.configuration ?? null;
  const modelPicker = isLanding ? (
    landing?.modelPicker(setPickerBlocked)
  ) : conversationId ? (
    <CodingModelSelector
      key={conversationId}
      onSendBlockedChange={setPickerBlocked}
      adoptResident={false}
      readCatalog={(refresh, signal) =>
        refresh
          ? codingModelApi.refresh(conversationId, signal)
          : codingModelApi.catalog(conversationId, signal)
      }
      configuration={configuration}
      preparing={
        state?.native?.execution_preparation?.phase === "loading"
          ? state.native.execution_preparation.configuration
          : null
      }
      disabled={
        state?.connection !== "connected" ||
        Boolean(
          state?.submitting ||
            state?.configurationUncertain ||
            state?.planControl ||
            state?.goalChanging ||
            state?.reconcilingGoal ||
            state?.commandBusy ||
            state?.uncertainCommand,
        )
      }
      configuring={Boolean(state?.configuring)}
      configure={async (change) => {
        if (!run) throw new Error("This conversation is not connected.");
        const accepted = await run.configure(change);
        if (accepted?.provider && accepted.model) onConfigured?.(accepted);
      }}
    />
  ) : null;
  const composer = (
    <CodingComposer
      conversationId={conversationId}
      run={run}
      state={state}
      draft={draft}
      canEdit={canEdit}
      sendBlocked={sendBlocked}
      inputRef={promptInput}
      modelPicker={modelPicker}
      onStart={isLanding ? landing?.onStart : undefined}
      starting={Boolean(landing?.starting)}
      autoSendTarget={autoSendTarget}
      autoSend={autoSend && (!cwd || Boolean(state?.terminalPermissions))}
      onAutoSent={onAutoSent}
      onStartGoal={isLanding ? landing?.onStartGoal : undefined}
      carriedGoal={carriedGoal}
      onGoalCarried={onGoalCarried}
      footer={
        <ComposerFooter
          cwd={cwd ?? null}
          picker={landing?.project}
          draftPermissions={landing?.terminalPermissions}
          conversationId={conversationId}
          state={state}
          run={run}
          commandsAvailable={runtimeStatus?.terminal_permissions === "available"}
          sandboxed={runtimeStatus?.terminal_sandbox}
        />
      }
      questionFocus={
        (reader.current?.following ?? true) && !state?.viewingEarlier
      }
      onQuestionFocusRelease={(questionId) => {
        if (document.activeElement !== document.body) return;
        // The accepted answer row may mount a render later; it takes focus then.
        answerFocus.current = questionId;
        const answer = viewport.current?.querySelector<HTMLElement>(
          `[data-native-answer="${CSS.escape(questionId)}"]`,
        );
        if (answer?.isConnected) {
          answer.focus();
          answerFocus.current = null;
        }
      }}
    />
  );
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ProjectOverlapDialog
        overlap={state?.overlapWarning?.overlap ?? null}
        disabled={Boolean(
          !state ||
            state.connection !== "connected" ||
            state.submitting ||
            state.configuring ||
            state.configurationUncertain ||
            state.stopping ||
            state.reconcilingAction ||
            state.planControl ||
            state.goalChanging ||
            state.reconcilingGoal ||
            state.commandBusy ||
            state.uncertainCommand ||
            state.storageError,
        )}
        onContinue={() => void run?.continueOverlap()}
        onCancel={() => run?.cancelOverlap()}
        onCloseFocus={() =>
          requestAnimationFrame(() => {
            const input = promptInput.current;
            if (input && !input.disabled) input.focus({ preventScroll: true });
            else statusFocus.current?.focus({ preventScroll: true });
          })
        }
      />
      <ThreadPrimitive.Root className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto [container-type:size]">
        {isLanding ? (
          <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-5 pb-2 [scrollbar-gutter:stable_both-edges] @max-[31.5rem]:px-3">
            <div className="flex w-full basis-0 grow-(--welcome-top) flex-col justify-end">
              <h1 className="pb-[calc(22px*var(--ui-space-scale,1))] text-center font-heading text-2xl font-semibold tracking-tight @min-[31.5rem]:text-3xl">
                What should we build?
              </h1>
            </div>
            <div ref={composerColumn} className="flex w-full max-w-[var(--custom-chat-shell-max-width,var(--thread-content-max-width))] shrink-0 flex-col gap-2">
              {composer}
            </div>
            <div aria-hidden className="basis-0 grow-(--welcome-bottom)" />
          </div>
        ) : (
          <>
            <div
              ref={transcriptArea}
              className={`relative flex min-h-[clamp(2.5rem,100cqh-41rem,6rem)] min-w-0 flex-1 flex-col ${besideCard}`}
            >
              {/* Reserve the line before the first usage or Git update, so the prompt stays put. */}
              {run && state && conversationId && (
                <div
                  className={besideCard
                    ? "pointer-events-none absolute top-3 right-6 z-10"
                    : "pointer-events-none relative z-10 mx-5 mt-1 flex h-8.5 shrink-0 items-start justify-end"}
                >
                  <StatusCard
                    state={state}
                    run={run}
                    roomy={roomy}
                  />
                </div>
              )}
              <section
                ref={viewport}
                className="relative min-h-0 min-w-0 flex-1 overflow-y-auto px-5 [scrollbar-gutter:stable_both-edges] focus-visible:outline-none"
                style={{ overflowAnchor: "none" }}
                data-testid="coding-transcript"
                data-coding-transcript=""
                aria-label="Code transcript"
                // biome-ignore lint/a11y/noNoninteractiveTabindex: Main reading viewport needs keyboard scrolling and jump focus.
                tabIndex={0}
                aria-busy={
                  state?.connection === "loading" || state?.loadingEarlier
                }
              >
                <div
                  ref={transcriptContent}
                  className={`mx-auto flex min-h-full w-full min-w-0 max-w-(--thread-content-max-width) flex-col gap-3 pb-6 ${statusShown && !besideCard ? "pt-2" : "pt-6"}`}
                >
                  {conversationId && !run && (
                    <p role="alert" className={`${alert} break-words text-sm`}>
                      This conversation needs to be reopened from the sidebar.
                    </p>
                  )}
                  {failedEdge === "before" && state && (
                    <HistoryEdge
                      direction="before"
                      loading={false}
                      error
                      disabled={
                        state.loadingEarlier || state.connection !== "connected"
                      }
                      onRetry={() =>
                        void historyScroll.current?.retry("before")
                      }
                    />
                  )}
                  <DisclosureMemory value={disclosures}>
                    <AnswerFocus.Provider value={answerFocus}>
                      <TranscriptBlocks
                        blocks={blocks}
                        currentPlan={state?.viewingEarlier ? null : state?.native?.plan}
                        run={run ?? null}
                        ending={state ?? null}
                        turnActions={
                          state?.native && !state.viewingEarlier ? (
                            <ReplyMenu state={state} />
                          ) : undefined
                        }
                      />
                      {pendingUser && (
                        <PendingUserBlock message={pendingUser} />
                      )}
                    </AnswerFocus.Provider>
                  </DisclosureMemory>
                  {state?.native?.active_request &&
                    !state.viewingEarlier &&
                    !state.native.user_requests.length && (
                      // Mounted for the whole request so its timer is stable.
                      <WorkingLine
                        hidden={tailStreaming}
                        startedAt={toTurnTiming(state.native.usage).startedAt}
                      />
                    )}
                  {state && (
                    <div
                      ref={statusFocus}
                      role="region"
                      aria-label="Code request status"
                      tabIndex={-1}
                      className="flex flex-col gap-1 text-xs empty:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid="coding-event-status"
                    >
                      {state.rejectedSubmission && (
                        <CodingUnsentDraft
                          input={state.rejectedSubmission}
                          draft={draft}
                          canEdit={canEdit}
                          onRestore={() => run?.clearRejectedSubmission()}
                        />
                      )}
                      <StatusNotices
                        state={state}
                        run={run}
                        canAct={!sendBlocked}
                      />
                      {run && <CommandFeedback state={state} run={run} />}
                    </div>
                  )}
                  {failedEdge === "after" && state && (
                    <HistoryEdge
                      direction="after"
                      loading={false}
                      error
                      disabled={
                        state.loadingEarlier || state.connection !== "connected"
                      }
                      onRetry={() => void historyScroll.current?.retry("after")}
                    />
                  )}
                </div>
              </section>
              {(reading.away || state?.viewingEarlier) && (
                <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
                  <Button
                    variant="outline"
                    size="icon-sm"
                    className="pointer-events-auto relative rounded-full bg-background/95 text-muted-foreground shadow-sm dark:bg-card"
                    aria-label="Jump to latest"
                    title={
                      reading.newActivity
                        ? "New activity. Jump to latest"
                        : "Jump to latest"
                    }
                    onClick={() => {
                      run?.showLatest();
                      reader.current?.jump();
                    }}
                  >
                    <ArrowDown className="size-3.5" aria-hidden="true" />
                    {reading.newActivity && (
                      <>
                        <span
                          className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-primary"
                          aria-hidden="true"
                        />
                        <output
                          className="sr-only"
                          aria-live="polite"
                          data-testid="coding-new-activity"
                        >
                          New activity
                        </output>
                      </>
                    )}
                  </Button>
                </div>
              )}
            </div>
            <section
              ref={dock}
              className="unsloth-composer-dock-inner flex min-h-0 flex-col pb-[calc(1rem*var(--ui-space-scale,1))]"
              aria-label="Prompt and request status"
            >
              <div ref={composerColumn} className="mx-auto flex min-h-0 w-full min-w-0 max-w-[var(--custom-chat-shell-max-width,var(--thread-content-max-width))] flex-col gap-2">
                {state && run && <DockStrips state={state} run={run} />}
                {composer}
                {state && (
                  <output
                    data-testid="coding-run-status"
                    aria-live="polite"
                    className="sr-only"
                  >
                    {codingRunLabel(state)}
                  </output>
                )}
              </div>
            </section>
          </>
        )}
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}

/** The 768px column, the 300px card and their gaps and margins. */
const CARD_BESIDE_COLUMN = 1132;

function useWiderThan(
  area: RefObject<HTMLElement | null>,
  width: number,
  remount: unknown,
) {
  const [wider, setWider] = useState(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the area remounts with the landing view.
  useEffect(() => {
    const node = area.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) =>
      setWider((entry?.borderBoxSize[0]?.inlineSize ?? width) >= width),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [area, width, remount]);
  return wider;
}
