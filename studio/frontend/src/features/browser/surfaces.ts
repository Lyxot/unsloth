// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type { ShortcutId } from "@/features/settings/lib/keyboard-shortcuts";
import type { TranslationKey } from "@/i18n";
import type { IconSvgElement } from "@hugeicons/react";
import { createContext, type ReactNode, type ComponentType } from "react";
import { create } from "zustand";

export type SurfaceTarget =
  | { surface: "files" }
  | { surface: "plan" }
  | { surface: "side" }
  | { surface: "activity" }
  | { surface: "edits" }
  | { surface: "monitor" }
  | { surface: "workspace"; key: string }
  | { surface: "research"; runId: string };

export type SurfaceId = SurfaceTarget["surface"];

export type SurfaceEntry = { kind: "surface" } & SurfaceTarget;

export type SurfaceHost = {
  useHasCalls: () => boolean;
  useHasSteps: () => boolean;
  useHasEdits: () => boolean;
  useResearchRunId: () => string | undefined;
};

const NO_HOST: SurfaceHost = {
  useHasCalls: () => false,
  useHasSteps: () => false,
  useHasEdits: () => false,
  useResearchRunId: () => undefined,
};

const useSurfaceHostStore = create<{ host: SurfaceHost }>(() => ({
  host: NO_HOST,
}));

/** Set once: swapping it under a mounted view breaks hook order. */
export function setSurfaceHost(host: SurfaceHost): void {
  useSurfaceHostStore.setState({ host });
}

export function useSurfaceHost(given?: SurfaceHost): SurfaceHost {
  const current = useSurfaceHostStore((state) => state.host);
  return given ?? current;
}

export type SurfaceView = {
  icon: IconSvgElement;
  title: TranslationKey;
  description: TranslationKey;
  empty: TranslationKey;
  useTarget: (host?: SurfaceHost) => SurfaceTarget | null;
  component: ComponentType<{ entry: SurfaceEntry; active: boolean }>;
  shortcut?: ShortcutId;
};

export const SURFACE_ORDER: readonly SurfaceId[] = ["activity", "files", "edits", "side", "monitor"];

export const useSurfaceViews = create<{
  views: Partial<Record<SurfaceId, SurfaceView>>;
}>(() => ({ views: {} }));

export function registerSurface(id: SurfaceId, view: SurfaceView): void {
  useSurfaceViews.setState((state) => ({
    views: { ...state.views, [id]: view },
  }));
}

export function surfaceOpenKey(target: SurfaceTarget): string {
  if (target.surface === "workspace") return `surface:workspace:${target.key}`;
  return target.surface === "research"
    ? `surface:research:${target.runId}`
    : `surface:${target.surface}`;
}

export const usePanelRunning = create<{
  running: readonly SurfaceId[];
  beside: boolean;
}>(() => ({ running: [], beside: false }));

export const usePanelRunSettings = create<{ open: (() => void) | null }>(() => ({
  open: null,
}));

/** A route supplies its own views while the panel owns the tabs and their history. */
export const WorkspacePanelContext = createContext<{
  browserAccess?: ReactNode;
  launch: (tabId: string) => ReactNode;
  menu: (context: boolean) => ReactNode;
  title: (key: string) => string;
  icon: (key: string) => ReactNode;
  render: (key: string, active: boolean) => ReactNode;
} | null>(null);
