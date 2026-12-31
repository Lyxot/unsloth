// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useAppShellReadySignal } from "@/components/app-readiness";
import { useSidebar } from "@/components/ui/sidebar";
import { isTauri } from "@/lib/api-base";
import { cn } from "@/lib/utils";
import { LoaderCircle } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { readCodingCatalog } from "./api";
import { CHAT_PARAM, addressStep, firstAgreed } from "./chat-address";
import { OpenChatBridge } from "./coding-sidebar/bridge";
import { CodingWorkspace } from "./coding-workspace";
import { CodingSurface } from "./coding-surface";
import { InlineFeedback } from "./inline-feedback";
import { CodingModelSelector } from "./coding-model-selector";
import { CodingLayoutHosts } from "./coding-layout-context";
import { ProjectFolderDialog } from "./project-folder-dialog";
import { projectName } from "./project-name";
import {
  CodingContextUsage,
  CodingPanelToggle,
  CodingSummary,
} from "./panel-chrome";
import { ProjectPicker, recentProjects } from "./project-picker";
import type { CodingRun } from "./run-session";
import { chatName, chatProject } from "./session";
import { TerminalPermissionMenu } from "./terminal-permission-pill";
import { RuntimeNotice } from "./runtime-notice";
import {
  codingMaintenance as maintenance,
  codingSession as session,
  inspectFreshRuntime,
} from "./shared-session";

/** Keeps `?chat=` and the open chat in step: an address that moves opens its chat, a chat that moves is written into the address. */
function useChatInAddress(open: string | null, settling: boolean) {
  const navigate = useNavigate();
  const value = useRouterState({
    select: (router) =>
      (router.location.search as Record<string, unknown>)[CHAT_PARAM],
  });
  const address = typeof value === "string" && value ? value : null;
  const agreed = useRef(firstAgreed(address, open));
  const first = useRef(true);
  useEffect(() => {
    if (settling) return;
    const write = (id: string | null, replace: boolean) =>
      void navigate({
        to: "/code",
        search: (id ? { [CHAT_PARAM]: id } : {}) as never,
        replace,
      });
    const step = addressStep(address, open, agreed.current);
    const replace = first.current;
    first.current = false;
    if (!step) return;
    if (step.kind === "record") {
      agreed.current = step.id;
      if (step.id !== address) write(step.id, replace);
    } else if (step.kind === "new") {
      agreed.current = null;
      if (open) session.startNew();
    } else {
      agreed.current = step.id;
      void session
        .openConversation(step.id, { linked: true })
        .then((opened) => {
          if (opened) return;
          // Missing, or not openable: the address follows what is open now.
          const now = session.getSnapshot().active?.id ?? null;
          agreed.current = now;
          write(now, true);
        });
    }
  }, [address, open, settling, navigate]);
}

export function CodingPage() {
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useChatInAddress(state.active?.id ?? null, state.pending !== null);
  const runtime = useSyncExternalStore(
    maintenance.subscribe,
    maintenance.getSnapshot,
  );
  const { isMobile, pinned } = useSidebar();
  const conversationKey = `${state.active?.id ?? "unopened"}:${state.openingGeneration}`;
  const [opened, setOpened] = useState<{
    key: string;
    run: CodingRun | null;
  } | null>(null);
  const registerRun = useCallback(
    (run: CodingRun | null) => setOpened({ key: conversationKey, run }),
    [conversationKey],
  );
  const [editableDraft, setEditableDraft] = useState<typeof state.draft | null>(null);
  const [folderOpen, setFolderOpen] = useState(false);
  const [settingsPanelHost, setSettingsPanelHost] =
    useState<HTMLDivElement | null>(null);
  const [settingsTriggerHost, setSettingsTriggerHost] =
    useState<HTMLDivElement | null>(null);
  const folderInvoker = useRef<HTMLElement | null>(null);
  const projectTrigger = useRef<HTMLButtonElement | null>(null);
  const signalReady = useAppShellReadySignal();
  useLayoutEffect(() => {
    signalReady();
  }, [signalReady]);
  useEffect(() => {
    void session.refreshConversations();
    return session.leave;
  }, []);
  const creating = state.pending?.operation === "create";
  const run = opened?.key === conversationKey ? opened.run : null;
  const chooseFolder = (invoker: HTMLElement) => {
    folderInvoker.current = invoker;
    setFolderOpen(true);
  };
  const project = state.project;
  // A hidden choice must not become the next chat's command policy.
  useEffect(() => {
    if (
      !state.pending &&
      runtime.status?.terminal_permissions === "unavailable" &&
      state.terminalMode !== "auto"
    )
      session.selectDraftTerminalMode("auto");
  }, [runtime.status?.terminal_permissions, state.terminalMode, state.pending]);
  const listed =
    state.active &&
    state.conversations.find((item) => item.id === state.active?.id);
  const activeProject = state.active
    ? chatProject(listed || state.active)
    : null;
  const workspace = state.active ? state.active.cwd : project;
  const landingBlocked = state.openingUncertainty
    ? "Check the sidebar: the last conversation may already have been created."
    : null;

  return (
    <CodingLayoutHosts.Provider
      value={{
        settingsPanel: settingsPanelHost,
        settingsTrigger: settingsTriggerHost,
      }}
    >
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <CodingWorkspace
          key={JSON.stringify([workspace, conversationKey])}
          project={workspace}
          conversation={state.active}
          gitEnabled={maintenance.getGitGeneration() === state.active?.runtime_generation}
          run={run}
        >
          <OpenChatBridge conversationId={state.active?.id ?? null} run={run} />
          <div
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden pt-[var(--studio-content-top-inset,0px)]"
            data-testid="coding-shell"
          >
            <header
              className={cn(
                "@container flex h-12 shrink-0 items-center gap-1.5 pr-2 sm:pr-4",
                // Clear the shell's own sidebar controls, as the chat header does.
                isMobile
                  ? "pl-12 pt-2"
                  : pinned
                    ? "pl-4"
                    : isTauri
                      ? "pl-[var(--studio-collapsed-chat-controls-inset,0.75rem)]"
                      : "pl-[calc(1rem*var(--ui-space-scale,1)+max(0px,var(--studio-mac-traffic-light-inset,0px)-var(--sidebar-width-icon,3rem)))]",
              )}
            >
              <h2
                className="flex min-w-0 items-center gap-2 overflow-hidden font-heading text-ui-13p5"
                data-testid="coding-opened-conversation"
                title={state.active?.cwd ?? undefined}
              >
                {activeProject && (
                  <>
                    <span className="max-w-1/2 shrink-0 truncate text-muted-foreground">
                      {projectName(activeProject)}
                    </span>
                    <span aria-hidden className="shrink-0 text-muted-foreground/60">
                      /
                    </span>
                  </>
                )}
                <span className="min-w-0 truncate font-medium">
                  {state.active
                    ? chatName(state, state.active) || "Untitled chat"
                    : "New conversation"}
                </span>
              </h2>
              {state.pending && (
                <LoaderCircle
                  className="size-4 shrink-0 animate-spin text-muted-foreground"
                  aria-label={
                    creating ? "Starting conversation" : "Opening conversation"
                  }
                />
              )}
              <div className="ml-auto flex shrink-0 items-center gap-1.5 self-stretch">
                <CodingContextUsage
                  run={run}
                  draft={!state.pending && !state.autoSend && editableDraft === state.draft ? editableDraft : null}
                />
                <CodingSummary />
                <div
                  ref={setSettingsTriggerHost}
                  className="flex shrink-0 items-center"
                />
                <CodingPanelToggle />
              </div>
            </header>
            <RuntimeNotice maintenance={maintenance} runtime={runtime} />
            <main
              className="flex min-h-0 min-w-0 flex-1 flex-col"
              aria-busy={Boolean(state.pending)}
              aria-label="Code conversation"
            >
              {(state.openingUncertainty || state.openingError) && (
                <div className="mx-auto w-full max-w-3xl shrink-0 space-y-1 px-3 pt-1 text-xs sm:px-6">
                  {state.openingUncertainty && (
                    <output
                      data-testid="coding-opening-reconciliation"
                      className="block rounded-xl border border-border/60 bg-muted/40 px-3 py-2"
                    >
                      {state.openingUncertainty.inspected
                        ? "The conversation may have been created. Open it from the sidebar if it's there."
                        : "Checking whether the conversation was created…"}
                    </output>
                  )}
                  {state.openingError && (
                    <div data-testid="coding-opening-error">
                      <InlineFeedback message={state.openingError} dismiss={session.clearOpeningError} />
                    </div>
                  )}
                </div>
              )}
              <CodingSurface
                onRun={registerRun}
                onEditableDraft={setEditableDraft}
                key={`${state.active?.id ?? "unopened"}:${state.openingGeneration}`}
                conversationId={state.active?.id ?? null}
                conversationGeneration={state.active?.runtime_generation}
                cwd={state.active?.cwd ?? null}
                runtimeStatus={runtime.status}
                onRuntimeLost={inspectFreshRuntime}
                draft={state.draft}
                autoSend={state.autoSend}
                autoSendTarget={state.autoSendTarget}
                onAutoSent={session.clearAutoSend}
                carriedGoal={state.carriedGoal}
                onGoalCarried={session.clearCarriedGoal}
                onConfigured={(configuration) =>
                  session.selectModel({
                    provider: configuration.provider ?? undefined,
                    model: configuration.model ?? undefined,
                    reasoning: configuration.reasoning ?? undefined,
                    preserve_thinking:
                      configuration.preserve_thinking ?? undefined,
                  })
                }
                landing={
                  state.active
                    ? null
                    : {
                        provider: state.selection?.provider,
                        terminalPermissions: project ? (
                          <TerminalPermissionMenu
                            key={project}
                            mode={runtime.status?.terminal_permissions === "available" ? state.terminalMode : null}
                            edits={state.askBeforeEdits ? "ask" : "allow"}
                            onEditsChange={session.selectDraftEdits}
                            disabled={creating}
                            onChange={session.selectDraftTerminalMode}
                          />
                        ) : null,
                        project: (
                          <ProjectPicker
                            triggerRef={projectTrigger}
                            project={project}
                            onSelect={session.selectProject}
                            disabled={creating}
                            onBrowse={chooseFolder}
                          />
                        ),
                        modelPicker: (onSendBlockedChange) => (
                          <CodingModelSelector
                            key={`folder:${project ?? ""}`}
                            side="bottom"
                            onSendBlockedChange={onSendBlockedChange}
                            readCatalog={(_, signal) =>
                              readCodingCatalog(project, signal)
                            }
                            configuration={
                              state.selection
                                ? {
                                    provider: state.selection.provider ?? null,
                                    model: state.selection.model ?? null,
                                    reasoning:
                                      state.selection.reasoning ?? null,
                                    preserve_thinking:
                                      state.selection.preserve_thinking ?? null,
                                  }
                                : null
                            }
                            disabled={creating}
                            configuring={false}
                            configure={async (change) =>
                              session.selectModel(change)
                            }
                          />
                        ),
                        onStart: () => void session.startConversation(),
                        onStartGoal: (goal) => void session.startGoal(goal),
                        starting: creating,
                        blocked: landingBlocked,
                      }
                }
              />
            </main>
            <ProjectFolderDialog
              open={folderOpen}
              onOpenChange={setFolderOpen}
              onRestoreFocus={() =>
                (folderInvoker.current?.isConnected
                  ? folderInvoker.current
                  : projectTrigger.current
                )?.focus()
              }
              onSelect={session.selectProject}
              project={project}
              projects={recentProjects(state.conversations, project)}
            />
          </div>
        </CodingWorkspace>
        <div ref={setSettingsPanelHost} className="flex shrink-0" />
      </div>
    </CodingLayoutHosts.Provider>
  );
}
