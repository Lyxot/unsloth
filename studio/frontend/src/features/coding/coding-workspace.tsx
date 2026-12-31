// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import { isLoopbackUrl } from "@/features/browser/address";
import {
  grantLocalOrigin,
  useNativeBrowser,
} from "@/features/browser/native-support";
import { WorkspacePane } from "@/components/workspace-pane";
import {
  type BrowserTab,
  currentEntry,
  isBlankTab,
  isWebStart,
  useBrowserStore,
} from "@/features/browser/store";
import { WorkspacePanelContext } from "@/features/browser/surfaces";
import { SurfaceTabGlyph } from "@/features/browser/surface-tab";
import { claimRunSettingsDock } from "@/features/chat/stores/run-settings-dock";
import {
  COMPOSER_POSITION_BOTTOM,
  useChatPreferencesStore,
} from "@/features/chat/stores/chat-preferences-store";
import { useShallow } from "zustand/react/shallow";
import { codingSurface, type CodingSurface } from "./panel-address";
import { activityCalls } from "./activity-model";
import { CodingNewTab, tabIcon } from "./panel-new-tab";
import { ProjectFileIcon } from "./project-file-icons";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { childKey, sameChild, terminalChild } from "./child-types";
import { type CommitAction, availableCommitActions } from "./commit-actions";
import {
  type GitCapabilities,
  type GitChanges,
  type GitWorkspace,
  gitWorkspace,
} from "./git-workspace-api";
import {
  CodingPanel,
  CodingPanelHost,
  type CodingPanelController,
  type PanelHost,
  type PanelTarget,
  type PanelView,
  type RecentTab,
} from "./panel-controller";
import { LauncherItems, PanelShortcuts } from "./panel-chrome";
import { useCodingPanelPrefs } from "./panel-prefs";
import { panelViews } from "./panel-views";
import { useT } from "@/i18n";
import { type ReadState, createProjectFiles } from "./project-files";
import { projectFilesApi } from "./project-files-api";
import type { CodingRun } from "./run-session";
import type { CodingConversation } from "./types";
import {
  type PanelTab,
  type PanelTabKind,
  panelTabId,
  toGitSummary,
} from "./workspace-model";

const viewOf = <K extends CodingSurface["kind"]>(
  tab: Extract<CodingSurface, { kind: K }>,
) => panelViews[tab.kind] as unknown as PanelView<K>;

function tabTarget(tab: BrowserTab): PanelTab {
  const entry = currentEntry(tab);
  if (entry.kind === "surface" && entry.surface === "workspace")
    return codingSurface(entry.key) ?? { kind: "new", id: tab.id };
  if (entry.kind === "newtab" && !isWebStart(entry))
    return { kind: "new", id: tab.id };
  return { kind: "browser" };
}

const paneTestIds: Partial<Record<PanelTabKind, string>> = {
  file: "coding-files-panel",
  changes: "coding-git-panel",
  agent: "coding-subagent-panel",
};

/** Run settings open as a card over the conversation while the panel sits beside it, as in Chat. */
function RunSettingsDockSlot({ docked }: { docked: boolean }) {
  const full = useBrowserStore((state) => state.fullView);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const dockable = docked && !full;
  useEffect(
    () => (dockable && slot ? claimRunSettingsDock(slot) : undefined),
    [dockable, slot],
  );
  return (
    <div
      ref={setSlot}
      data-run-settings-dock=""
      className="pointer-events-none absolute inset-x-3 top-[calc(var(--studio-chat-header-height,48px)+4px)] bottom-[calc(12px*var(--ui-space-scale,1))] z-40 flex justify-end empty:hidden"
    />
  );
}

export function CodingWorkspace({
  run,
  project,
  conversation,
  gitEnabled = false,
  children,
}: {
  run: CodingRun | null;
  project: string | null;
  conversation: CodingConversation | null;
  gitEnabled?: boolean;
  children: ReactNode;
}) {
  const view = run?.childView ?? null;
  const t = useT();
  const availability = useSyncExternalStore(
    run?.subscribe ?? (() => () => {}),
    () => {
      const state = run?.getSnapshot();
      if (state?.connection === "disconnected") return "error";
      return state?.connection === "connected" ? state.subagentAvailability : undefined;
    },
  );
  const childState = useSyncExternalStore(
    view?.subscribe ?? (() => () => {}),
    view?.getSnapshot ?? (() => null),
  );
  // Subscribe to the indicator, not every streamed token.
  const requestRunning = useSyncExternalStore(
    run?.subscribe ?? (() => () => {}),
    () => {
      const state = run?.getSnapshot();
      return Boolean(state?.native?.active_request || (state && activityCalls(state.rows).running.length));
    },
  );
  const liveAgents = useMemo(
    () => childState?.attempts.filter(
      (child) => !child.historical && !terminalChild(child),
    ) ?? [],
    [childState?.attempts],
  );
  const agentsRunning = liveAgents.length > 0;
  const agentsHint = !view
    ? t("settings.codingAgent.profile.noChat")
    : childState?.attempts.length || availability === "available"
      ? null
      : availability === "off"
        ? t("settings.codingAgent.profile.off")
        : availability === "error"
          ? t("settings.codingAgent.profile.unavailable")
          : t("settings.codingAgent.profile.discovering");
  const [files] = useState(() =>
    project ? createProjectFiles(project, projectFilesApi) : null,
  );
  useEffect(() => () => files?.cancelRequests(), [files]);

  const git = useMemo(
    () =>
      gitEnabled && conversation?.cwd && conversation.runtime_generation
        ? gitWorkspace(conversation)
        : null,
    [conversation, gitEnabled],
  );
  const [inspected, setWorkspace] = useState<GitWorkspace | null>(null);
  const workspace = git ? inspected : null;
  const [changes, setChanges] = useState<ReadState<GitChanges>>({
    phase: "loading",
  });
  const [can, setCan] = useState<GitCapabilities | null>(null);
  const [commit, setCommit] = useState<CommitAction["id"] | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // Writes also happen outside Git and while no file view is mounted.
  const refreshGit = useCallback(() => {
    files?.invalidate();
    setRefreshKey((key) => key + 1);
  }, [files]);
  useEffect(() => {
    if (!git) {
      setWorkspace(null);
      setCan(null);
      setCommit(null);
      setChanges((previous) => previous.phase === "loading" ? previous : { phase: "loading" });
      return;
    }
    let current = true;
    async function inspect() {
      if (!git || !(await git.available()) || !current) return;
      const info = await git.inspect();
      if (!current) return;
      setWorkspace(info);
      const next = await git.changes(info.base ? "task" : "uncommitted");
      if (!current) return;
      setChanges({ phase: "ready", value: next });
      // What can be committed follows each listing: a commit, a push or a settled turn changes it.
      const allowed = await git.capabilities().catch(() => null);
      if (current) setCan(allowed?.ok ? allowed : null);
    }
    void inspect().catch((reason) => {
      if (current)
        setChanges({
          phase: "failed",
          message:
            reason instanceof Error
              ? reason.message
              : "Couldn’t read Git changes.",
        });
    });
    return () => {
      current = false;
    };
  }, [git, refreshKey]);

  const chat = conversation
    ? `coding:${conversation.id}`
    : `coding:draft:${project ?? ""}`;
  // Chat can stay mounted under this route. Hand its panel back on leaving.
  useLayoutEffect(() => {
    const store = useBrowserStore.getState();
    const previous = store.chat;
    store.showChat(chat);
    if (!store.chats[chat] && previous !== chat) store.closePanel();
    return () => {
      const current = useBrowserStore.getState();
      if (current.chat !== chat || previous === chat) return;
      current.showChat(previous);
      if (!current.chats[previous]) current.closePanel();
    };
  }, [chat]);

  const selected = useBrowserStore((state) =>
    state.chat === chat && state.open
      ? state.tabs.find((tab) => tab.id === state.activeTabId)
      : undefined,
  );
  const surfaceKeys = useBrowserStore(
    useShallow((state) =>
      state.tabs.flatMap((tab) => {
        if (tab.chat !== chat) return [];
        const entry = currentEntry(tab);
        return entry.kind === "surface" && entry.surface === "workspace"
          ? [entry.key]
          : [];
      }),
    ),
  );
  const closed = useBrowserStore((state) => state.closed);
  const [jump, setJump] = useState<{ path: string; line: number; sequence: number } | null>(null);
  const shown = selected ? tabTarget(selected) : null;

  // The shared tab strip owns order, selection and closing. Keep only the
  // document positions and agent histories still referenced by an open tab.
  useLayoutEffect(() => {
    const targets = surfaceKeys.map(codingSurface);
    files?.retainTabs(
      targets.flatMap((tab) =>
        tab?.kind === "file" && tab.path ? [tab.path] : [],
      ),
    );
    view?.retainTabs(
      targets.flatMap((tab) => (tab?.kind === "agent" ? [tab.child] : [])),
    );
  }, [files, view, surfaceKeys]);

  const path = shown?.kind === "file" ? shown.path : null;
  const destination = jump?.path === path ? jump : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a refresh invalidates this document.
  useLayoutEffect(() => {
    if (path && files) void files.open(path, destination?.line ?? null);
  }, [files, path, destination, refreshKey]);
  const attempt = shown?.kind === "agent" ? shown.child : null;
  const available =
    attempt && childState?.attempts.find((child) => sameChild(child, attempt));
  const handle = available?.handle;
  const number = available?.attempt;
  useLayoutEffect(() => {
    if (!view || !handle || number === undefined) return;
    const child = { handle, attempt: number };
    const prior = view.getSnapshot().inspection;
    if (!prior || !sameChild(prior, child)) void view.open(child);
  }, [view, handle, number]);

  function open(target: PanelTarget) {
    const store = useBrowserStore.getState();
    if (store.chat !== chat) return;
    const active = store.tabs.find((tab) => tab.id === store.activeTabId);
    const blank =
      active && !isWebStart(currentEntry(active)) ? active.id : undefined;
    if (target.kind === "new") return store.newTab();
    if (target.kind === "browser") {
      if (!target.url) return store.openBrowser();
      const url = target.url;
      if (
        target.devServer &&
        useNativeBrowser.getState().enabled &&
        isLoopbackUrl(url)
      ) {
        store.newTab();
        const id = useBrowserStore.getState().activeTabId;
        if (!id) return;
        const show = () => {
          const tab = useBrowserStore
            .getState()
            .tabs.find((item) => item.id === id);
          if (tab && isBlankTab(tab)) store.navigate(id, { url });
        };
        void grantLocalOrigin(id, url).then(show, show);
        return;
      }
      return store.openUrl(url);
    }
    let tab: CodingSurface;
    if (target.kind === "file") {
      if (!files) return;
      const path = target.path ?? files.activeTab()?.path ?? null;
      const line = target.line;
      // Following the same link twice should reveal it again after scrolling away.
      setJump((prior) => path && line != null
        ? { path, line, sequence: (prior?.sequence ?? 0) + 1 }
        : null);
      tab = { kind: "file", path, line: target.line ?? null };
    } else {
      if (target.kind === "changes") {
        if (!workspace) return;
        setCommit(target.commit ?? null);
      }
      if (target.kind === "agent" && !view) return;
      tab = target;
    }
    store.openSurface({ surface: "workspace", key: panelTabId(tab) }, blank);
    if (tab.kind === "file" && tab.path) {
      const browser = store.tabs.find(
        (item) =>
          item.chat === chat && item.openKey === "surface:workspace:file:",
      );
      if (browser) store.closeTab(browser.id, true);
    }
  }

  const panel: CodingPanelController = {
    open,
    shown,
    hasProject: Boolean(files),
    git: toGitSummary(
      workspace,
      changes.phase === "ready" ? changes.value : null,
    ),
    commitActions: availableCommitActions(workspace ? can : null),
    refreshGit,
  };
  const recent: RecentTab[] = [];
  const host: PanelHost = {
    conversation,
    run,
    files,
    children: view,
    agentsHint,
    agentsRunning,
    activityRunning: requestRunning || agentsRunning,
    git: workspace ? { workspace, changes, refreshKey, can, commit } : null,
    panel,
    recent,
  };
  const seen = new Set(surfaceKeys);
  for (const { tab } of [...closed].reverse()) {
    if (tab.chat !== chat) continue;
    const target = tabTarget(tab);
    if (target.kind === "new" || target.kind === "browser") continue;
    if (target.kind === "changes" && !git) continue;
    if (target.kind === "agents" && agentsHint) continue;
    const id = panelTabId(target);
    if (seen.has(id)) continue;
    seen.add(id);
    recent.push({
      id,
      tab: target,
      title: tab.customTitle ?? viewOf(target).title(target, host),
    });
  }

  // A subagent that starts while this chat is open may open its own tab.
  const openAgents = useCodingPanelPrefs((prefs) => prefs.openAgentsOnStart);
  const composerPosition = useChatPreferencesStore((s) => s.newChatComposerPosition);
  const knownAgents = useRef<Set<string> | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: New attempts are the trigger.
  useEffect(() => {
    if (!childState?.connected) return;
    // Work already running when the chat opened is not newly started.
    if (!knownAgents.current) {
      knownAgents.current = new Set(childState.attempts.map(childKey));
      return;
    }
    const first = liveAgents.find(
      (child) => !knownAgents.current?.has(childKey(child)),
    );
    for (const child of childState.attempts)
      knownAgents.current.add(childKey(child));
    if (openAgents && first)
      open({
        kind: "agent",
        child: { handle: first.handle, attempt: first.attempt },
      });
  }, [childState?.attempts, childState?.connected]);

  return (
    <CodingPanel.Provider value={panel}>
      <CodingPanelHost.Provider value={host}>
        <WorkspacePanelContext.Provider
          value={{
            launch: (tabId) => <CodingNewTab host={host} tabId={tabId} />,
            menu: (context) => <LauncherItems host={host} context={context} />,
            title: (key) => {
              const tab = codingSurface(key);
              return tab ? viewOf(tab).title(tab, host) : "Workspace";
            },
            icon: (key) => {
              const tab = codingSurface(key);
              if (!tab) return null;
              if (tab.kind === "file" && tab.path) return <ProjectFileIcon path={tab.path} />;
              const running =
                tab.kind === "agent"
                  ? liveAgents.some((child) => sameChild(child, tab.child))
                  : tab.kind === "agents" ? agentsRunning : tab.kind === "activity" && host.activityRunning;
              return <SurfaceTabGlyph icon={tabIcon(tab.kind)} surface={key} running={running} />;
            },
            render: (key, active) => {
              const tab = codingSurface(key);
              if (!tab)
                return <CodingNewTab host={host} tabId={selected?.id ?? ""} />;
              // Files and agents share one selected document / inspector.
              if (!active && (tab.kind === "agent" || tab.kind === "file"))
                return null;
              if (tab.kind === "file") tab.line = destination?.line ?? null;
              if (tab.kind === "agent" && !available)
                return (
                  <p className="p-4 text-sm text-muted-foreground">
                    Waiting for agent details…
                  </p>
                );
              const { Body } = viewOf(tab);
              return (
                <Body
                  key={tab.kind === "file" ? destination?.sequence : undefined}
                  tab={tab}
                  host={host}
                  active={active}
                />
              );
            },
          }}
        >
          <PanelShortcuts host={host} />
          <WorkspacePane
            open={Boolean(shown)}
            testId={
              shown
                ? (paneTestIds[shown.kind] ?? `coding-${shown.kind}-panel`)
                : ""
            }
          >
            <div
              className="relative flex min-h-0 min-w-0 flex-1 flex-col"
              style={{
                "--thread-max-width": "var(--custom-chat-max-width, 48rem)",
                "--thread-content-max-width": "calc(var(--thread-max-width) - 1.5rem)",
                "--welcome-top": composerPosition,
                "--welcome-bottom": COMPOSER_POSITION_BOTTOM - composerPosition,
              } as React.CSSProperties}
            >
              {children}
              <RunSettingsDockSlot docked={Boolean(shown)} />
            </div>
          </WorkspacePane>
        </WorkspacePanelContext.Provider>
      </CodingPanelHost.Provider>
    </CodingPanel.Provider>
  );
}
