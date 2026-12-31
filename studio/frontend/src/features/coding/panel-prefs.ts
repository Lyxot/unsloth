// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { DEFAULT_TURN_LIMIT, TURN_LIMITS } from "./goal";

interface CodingPanelPrefs {
  goalTurnLimit: number | null;
  setGoalTurnLimit: (limit: number | null) => void;
  /** A subagent that starts opens in the side panel. */
  openAgentsOnStart: boolean;
  setOpenAgentsOnStart: (open: boolean) => void;
}

export const useCodingPanelPrefs = create<CodingPanelPrefs>()(
  persist(
    (set) => ({
      goalTurnLimit: DEFAULT_TURN_LIMIT,
      setGoalTurnLimit: (goalTurnLimit) => set({ goalTurnLimit }),
      openAgentsOnStart: true,
      setOpenAgentsOnStart: (openAgentsOnStart) => set({ openAgentsOnStart }),
    }),
    {
      name: "unsloth_coding_panel",
      partialize: ({ openAgentsOnStart, goalTurnLimit }) => ({ openAgentsOnStart, goalTurnLimit }),
      merge: (persisted, current) => {
        const saved = persisted as Partial<CodingPanelPrefs> | undefined;
        const limit = saved?.goalTurnLimit;
        return {
          ...current,
          openAgentsOnStart: saved?.openAgentsOnStart !== false,
          goalTurnLimit: limit !== undefined && (limit === null || TURN_LIMITS.some((n) => n === limit))
            ? limit : DEFAULT_TURN_LIMIT,
        };
      },
    },
  ),
);

export const useStatusCardPrefs = create<{
  pinned: boolean;
  setPinned: (pinned: boolean) => void;
}>()(
  persist(
    (set) => ({ pinned: false, setPinned: (pinned) => set({ pinned }) }),
    {
      name: "unsloth_coding_status_card",
      partialize: (state) => ({ pinned: state.pinned }),
      merge: (persisted, current) => ({
        ...current,
        pinned:
          (persisted as { pinned?: unknown } | undefined)?.pinned === true,
      }),
    },
  ),
);
