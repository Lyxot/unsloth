// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import {
  type ComponentType,
  createContext,
  useContext,
} from "react";
import type { ChildIdentity } from "./child-types";
import type { ChildView } from "./child-view";
import type { CommitAction } from "./commit-actions";
import type {
  GitCapabilities,
  GitChanges,
  GitWorkspace,
} from "./git-workspace-client";
import type { CodingSurface } from "./panel-address";
import type { ProjectFiles, ReadState } from "./project-files";
import type { CodingRun } from "./run-session";
import type { CodingConversation } from "./types";
import type { GitSummary, PanelTab, PanelTabKind } from "./workspace-model";

/** What a surface asks the side panel to show. */
export type PanelTarget =
  | { kind: "new" }
  | { kind: "file"; path?: string | null; line?: number | null }
  /** `commit` opens the commit box on that action. */
  | { kind: "changes"; commit?: CommitAction["id"] }
  | { kind: "agent"; child: ChildIdentity }
  | { kind: "agents" }
  | { kind: "plan" }
  | { kind: "activity" }
  | { kind: "browser"; url?: string | null; devServer?: boolean };

export interface CodingPanelController {
  /** Shows the target's tab, opening it if needed. */
  open(target: PanelTarget): void;
  /** The tab on screen; null while the panel is hidden. */
  shown: PanelTab | null;
  hasProject: boolean;
  git: GitSummary | null;
  /** The commit actions Git says would succeed now, in menu order. */
  commitActions: readonly CommitAction[];
  /** Re-read branch and change count, for example after a request ends. */
  refreshGit(): void;
}

export const CodingPanel = createContext<CodingPanelController>({
  open() {},
  shown: null,
  hasProject: false,
  git: null,
  commitActions: [],
  refreshGit() {},
});

export const useCodingPanel = () => useContext(CodingPanel);

/** A tab opened this session, for the New tab's Recent list. */
export interface RecentTab {
  id: string;
  tab: CodingSurface;
  title: string;
}

/** What every panel view can read. */
export interface PanelHost {
  conversation: CodingConversation | null;
  run: CodingRun | null;
  files: ProjectFiles | null;
  children: ChildView | null;
  agentsHint: string | null;
  activityRunning: boolean;
  agentsRunning: boolean;
  git: {
    workspace: GitWorkspace;
    /** The default comparison's listing, read again with `panel.refreshGit()`. */
    changes: ReadState<GitChanges>;
    /** Moves on each settled turn and each refresh. */
    refreshKey: number;
    /** What Git allows now; null until read or when it cannot say. */
    can: GitCapabilities | null;
    /** The commit action a surface asked the commit box to offer first. */
    commit: CommitAction["id"] | null;
  } | null;
  panel: CodingPanelController;
  recent: readonly RecentTab[];
}

export interface PanelViewProps<K extends PanelTabKind> {
  tab: Extract<PanelTab, { kind: K }>;
  host: PanelHost;
  /** On screen; a kept-mounted view is hidden otherwise. */
  active: boolean;
}

/** How one tab kind looks in the tab strip and what its body shows. */
export interface PanelView<K extends PanelTabKind> {
  title(tab: Extract<PanelTab, { kind: K }>, host: PanelHost): string;
  Body: ComponentType<PanelViewProps<K>>;
}

/** What the panel's views read, for controls outside it: the header's launcher menu and summary. */
export const CodingPanelHost = createContext<PanelHost | null>(null);
export const useCodingPanelHost = () => useContext(CodingPanelHost);
