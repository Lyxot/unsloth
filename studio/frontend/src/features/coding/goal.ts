// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { duration } from "./format.ts";
import type { CodingRunState } from "./run-session.ts";
import type { GoalAction, GoalChange } from "./run-types.ts";
import type { Goal, GoalStop } from "./workspace-model.ts";

export function goalActionDisabledReason(
  state: CodingRunState,
  action: GoalAction,
): string | null {
  if (state.connection !== "connected") return "Wait for the chat to connect.";
  if (state.goalChanging)
    return "Sending your goal change. You can still press Stop.";
  if (state.reconcilingGoal) return "Checking the goal's latest state.";
  if (state.planControl)
    return "Wait for the plan or mode change to finish before changing the goal.";
  if (state.stopping || state.reconcilingAction)
    return "Wait for main-session Stop and terminal cleanup to be confirmed.";
  if (state.submitting || state.uncertainSubmission)
    return "Wait for your message to send before changing the goal.";
  if (state.configuring || state.configurationUncertain)
    return "Wait for the model change to finish before changing the goal.";
  if (state.commandBusy || state.uncertainCommand || state.storageError)
    return "Wait for the command to finish before changing the goal.";
  if (state.overlapWarning)
    return "Resolve the project overlap warning before changing the goal.";
  const admission = state.native?.goal_controls?.actions.find(
    (item) => item.action === action,
  );
  return admission?.admitted
    ? null
    : (admission?.reason ?? "This chat can't run goals.");
}

/** Met and total checks, when the goal has checks. */
export function goalProgress(
  goal: Goal,
): { met: number; total: number } | null {
  if (!goal.checks.length) return null;
  return {
    met: goal.checks.filter((check) => check.status === "met").length,
    total: goal.checks.length,
  };
}

export const turns = (count: number) =>
  `${count} ${count === 1 ? "turn" : "turns"}`;

/** "turn 3", "turn 3 of 30"; nothing before the first turn. */
function turnText(goal: Goal): string | null {
  if (goal.turn < 1) return null;
  return goal.maxTurns === null
    ? `turn ${goal.turn}`
    : `turn ${goal.turn} of ${goal.maxTurns}`;
}

const pauseLabels: Record<GoalStop, string> = {
  you: "Paused",
  other: "Paused",
  interrupted: "Interrupted",
  turn_limit: "Turn limit reached",
};

/** What a paused goal is called where it is named on its own: the strip, the status card. */
export const pausedGoalLabel = (stop: GoalStop) =>
  stop === "turn_limit"
    ? "Turn limit reached"
    : stop === "interrupted"
      ? "Goal interrupted"
      : "Goal paused";

export type GoalStripIcon =
  | "running"
  | "paused"
  | "blocked"
  | "verified"
  | "ended";

/** The 40px strip above the composer. `action` is its one button, when admitted. */
export interface GoalStripModel {
  tone: "neutral" | "amber";
  icon: GoalStripIcon;
  label: string;
  body: string;
  progress: { met: number; total: number } | null;
  count: string | null;
  action: "pause" | "resume" | null;
}

export function goalStripModel(
  goal: Goal,
  actions: readonly GoalAction[],
): GoalStripModel {
  const progress = goalProgress(goal);
  const live = [
    progress && `${progress.met}/${progress.total}`,
    goal.turn > 0 ? `turn ${goal.turn}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const resume = actions.includes("resume") ? "resume" : null;
  switch (goal.status) {
    case "running":
      return {
        tone: "neutral",
        icon: "running",
        label: "Goal",
        body: goal.objective,
        progress,
        count: live || null,
        action: actions.includes("pause") ? "pause" : null,
      };
    case "paused":
      return {
        tone: "neutral",
        icon: "paused",
        label: pausedGoalLabel(goal.stop),
        body: goal.reason ?? goal.objective,
        progress,
        count: live || null,
        action: resume,
      };
    case "blocked":
      return {
        tone: "amber",
        icon: "blocked",
        label: "Goal blocked",
        body: goal.reason ?? goal.objective,
        progress: null,
        count: null,
        action: resume,
      };
    case "verified":
      return {
        tone: "neutral",
        icon: "verified",
        label: "Goal verified",
        body: goal.objective,
        progress: null,
        count: goal.turn > 0 ? turns(goal.turn) : null,
        action: null,
      };
    case "unverified":
      return {
        tone: "neutral",
        icon: "ended",
        label: "Goal ended",
        body: goal.objective,
        progress: null,
        count: null,
        action: null,
      };
  }
}

/** Hours and minutes in the user's clock, "10:52". */
export function clockTime(at: string | null | undefined): string | null {
  const time = at ? Date.parse(at) : Number.NaN;
  return Number.isNaN(time)
    ? null
    : new Date(time).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      });
}

function since(from: string, to: number): string | null {
  const start = Date.parse(from);
  return Number.isNaN(start) || to < start ? null : duration(to - start);
}

/** The card's first line: "Running · turn 3 of 30 · 4m 12s". */
export function goalStatusLine(
  goal: Goal,
  now: number,
): { label: string; tone: "ink" | "amber" | "green"; detail: string[] } {
  const turn = turnText(goal);
  const progress = goalProgress(goal);
  const checks = progress && `${progress.met} of ${progress.total} checks`;
  const detail = (...parts: (string | null)[]) =>
    parts.filter((part): part is string => part !== null);
  switch (goal.status) {
    case "running":
      return {
        label: "Running",
        tone: "ink",
        detail: detail(turn, since(goal.startedAt, now)),
      };
    case "paused":
      return {
        label: pauseLabels[goal.stop],
        tone: "ink",
        detail: detail(turn, checks),
      };
    case "blocked":
      return {
        label: "Blocked",
        tone: "amber",
        detail: detail(goal.turn > 0 ? `turn ${goal.turn}` : null, checks),
      };
    case "verified":
      return {
        label: "Verified",
        tone: "green",
        detail: detail(
          clockTime(goal.completedAt),
          goal.turn > 0 ? turns(goal.turn) : null,
          since(goal.startedAt, Date.parse(goal.completedAt)),
        ),
      };
    case "unverified":
      return {
        label: "Ended",
        tone: "ink",
        detail: ["the reviewer gave no verdict"],
      };
  }
}

/** A button on the expanded card. `accept` resumes with the agent's alternative;
 * `review` opens Changes; `new` drafts a new goal; `edit` drafts this one. */
export type GoalButton =
  | "pause"
  | "resume"
  | "accept"
  | "edit"
  | "review"
  | "new"
  | "clear";

/** The card's buttons in display order: only what is valid right now. */
export function goalButtons(
  goal: Goal,
  actions: readonly GoalAction[],
  canReview: boolean,
): GoalButton[] {
  const offered = (button: GoalButton, action: GoalAction) =>
    actions.includes(action) ? [button] : [];
  switch (goal.status) {
    case "running":
      return [
        ...offered("pause", "pause"),
        ...offered("edit", "edit"),
        ...offered("clear", "clear"),
      ];
    case "paused":
    case "blocked":
      return [
        ...offered("resume", "resume"),
        ...(goal.alternative ? offered("accept", "resume") : []),
        ...offered("edit", "edit"),
        ...offered("clear", "clear"),
      ];
    case "verified":
    case "unverified":
      return [
        ...(canReview ? (["review"] as const) : []),
        ...offered("new", "start"),
        ...offered("clear", "clear"),
      ];
  }
}

export const TURN_LIMITS = [10, 30, 50, 100] as const;
export const DEFAULT_TURN_LIMIT = 30;

export interface GoalDraftValues {
  objective: string;
  /** One check per line. */
  doneWhen: string;
  maxTurns: number | null;
}

export function draftValues(goal: Goal | null, limit: number | null = DEFAULT_TURN_LIMIT): GoalDraftValues {
  if (!goal)
    return { objective: "", doneWhen: "", maxTurns: limit };
  return {
    // A clipped objective is only its start; never send it back as the whole goal.
    objective: goal.clipped ? "" : goal.objective,
    doneWhen: goal.clipped
      ? ""
      : goal.checks.map((check) => check.text).join("\n"),
    maxTurns: goal.maxTurns,
  };
}

/** What Start or Save sends. An edit replaces every term, so an empty one clears it. */
export function goalChangeFromDraft(
  action: "start" | "edit",
  revision: string,
  values: GoalDraftValues,
): GoalChange {
  const doneWhen = values.doneWhen
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    revision,
    action,
    objective: values.objective.trim(),
    ...(doneWhen.length ? { done_when: doneWhen } : {}),
    ...(values.maxTurns === null ? {} : { max_rounds: values.maxTurns }),
  };
}

export type GoalDraftKey =
  /** Back to the ordinary composer; `restore` is text to keep as the prompt. */
  { kind: "leave"; restore: string | null } | { kind: "submit" };

/** What a key does in the draft. Leaving a new goal keeps its typed
 * objective as plain prompt text; leaving an edit drops the copy. */
export function goalDraftKey(
  key: {
    key: string;
    shift: boolean;
    /** Backspace with the caret at the start of an empty objective. */
    emptyObjectiveStart: boolean;
  },
  action: "start" | "edit",
  values: GoalDraftValues,
): GoalDraftKey | null {
  if (key.key === "Escape")
    return {
      kind: "leave",
      restore:
        action === "start" && values.objective.trim() ? values.objective : null,
    };
  if (key.key === "Backspace" && key.emptyObjectiveStart)
    return { kind: "leave", restore: null };
  if (key.key === "Enter" && !key.shift) return { kind: "submit" };
  return null;
}
