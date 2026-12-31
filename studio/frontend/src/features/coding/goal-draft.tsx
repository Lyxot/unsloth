// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useCodingPanelPrefs } from "./panel-prefs";
import { COMPOSER_SURFACE, useSurfaceRef } from "@/lib/surface-registry";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChevronDown, ShieldCheck, Target } from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import type { DecisionProps, DecisionView } from "./composer-decisions";
import type { ToolbarChip } from "./composer-toolbar";
import {
  type GoalDraftValues,
  TURN_LIMITS,
  draftValues,
  goalActionDisabledReason,
  goalChangeFromDraft,
  goalDraftKey,
} from "./goal";
import type { ExpectedRoute } from "./pending-submission";
import type { CodingRun, CodingRunState } from "./run-session";
import { type Goal, composerDecision } from "./workspace-model";

/** The open draft's values, shared by the input, the toolbar and Start. Keyed by
 * the chat's run, or on the landing by the landing's prompt draft. */
const drafts = new WeakMap<
  object,
  {
    values: GoalDraftValues;
    listeners: Set<() => void>;
    /** Puts text back in the ordinary prompt when a new goal is left. */
    restore: ((text: string) => void) | null;
    /** Values the next opening shows instead of an empty draft. */
    next: GoalDraftValues | null;
    /** The opening `values` were seeded for. A request that takes the composer
     * remounts the form within the same opening, which keeps what was typed. */
    opening: object | null;
    /** Start as soon as the chat can: the goal was already started on the landing. */
    startWhenReady: { expectedRoute?: ExpectedRoute } | null;
  }
>();

function draftOf(key: object) {
  let draft = drafts.get(key);
  if (!draft) {
    draft = {
      values: draftValues(null),
      listeners: new Set(),
      restore: null,
      next: null,
      opening: null,
      startWhenReady: null,
    };
    drafts.set(key, draft);
  }
  return draft;
}

/** Opens a new goal's draft from the composer, which takes back typed text on leaving.
 * A goal carried from the landing opens with its values and starts once it can. */
export function openGoalDraft(
  run: CodingRun,
  restore: (text: string) => void,
  carried: { values: GoalDraftValues; start: boolean } | null = null,
  expectedRoute?: ExpectedRoute,
) {
  const draft = draftOf(run);
  draft.restore = restore;
  draft.next = carried?.values ?? null;
  draft.startWhenReady = carried?.start ? { expectedRoute } : null;
  run.draftGoal("start");
}

function useDraft(key: object) {
  const draft = draftOf(key);
  const values = useSyncExternalStore(
    (listener) => {
      draft.listeners.add(listener);
      return () => draft.listeners.delete(listener);
    },
    () => draft.values,
  );
  const change = (patch: Partial<GoalDraftValues>) => {
    draft.values = { ...draft.values, ...patch };
    for (const listener of draft.listeners) listener();
  };
  return [values, change] as const;
}

function submit(
  run: CodingRun,
  state: CodingRunState,
  action: "start" | "edit",
  values: GoalDraftValues,
  expectedRoute?: ExpectedRoute,
) {
  const revision = state.native?.goal_controls?.revision;
  if (!revision || !values.objective.trim()) return;
  void run.changeGoal(goalChangeFromDraft(action, revision, values), expectedRoute);
}

/** Where a draft is written: a chat, or the landing before its chat exists. */
interface DraftHost {
  /** The draft's store: the chat's run or the landing's prompt draft. */
  draftKey: object;
  /** New for each time the draft is opened. */
  opening: object;
  action: "start" | "edit";
  /** The goal an edit starts from. */
  goal: Goal | null;
  /** Why Start or Save can't be used now; the draft stays open. */
  refusal: string | null;
  busy: boolean;
  notice: string | null;
  /** Back to the ordinary prompt; `restore` is text to put there. */
  leave: (restore: string | null) => void;
  submit: (values: GoalDraftValues, expectedRoute?: ExpectedRoute) => void;
}

function GoalDraft({
  decision,
  state,
  run,
  slots,
  onReleaseFocus,
}: DecisionProps<"goal_draft">) {
  const { action } = decision;
  const refusal = goalActionDisabledReason(state, action);
  const busy = state.goalChanging === action;
  return (
    <GoalDraftForm
      host={{
        draftKey: run,
        opening: decision.opening,
        action,
        goal: decision.action === "edit" ? decision.goal : null,
        refusal,
        busy,
        notice: busy
          ? null
          : (state.goalNotice ??
            (state.goalChanging || state.reconcilingGoal ? null : refusal)),
        leave: (restore) => {
          run.draftGoal(null);
          if (restore !== null) draftOf(run).restore?.(restore);
        },
        submit: (values, route) => submit(run, state, action, values, route),
      }}
      slots={slots}
      onReleaseFocus={onReleaseFocus}
    />
  );
}

/** A new goal written on the landing: Start goal creates the chat, which starts it. */
export function LandingGoalDraft({
  draftKey,
  starting,
  blocked,
  onLeave,
  onStart,
  slots,
  onReleaseFocus,
}: {
  draftKey: object;
  starting: boolean;
  blocked: string | null;
  onLeave: (restore: string | null) => void;
  onStart: (values: GoalDraftValues) => void;
  slots: DecisionProps<"goal_draft">["slots"];
  onReleaseFocus: (id: string) => void;
}) {
  // Nothing on the landing interrupts a draft, so each mount is an opening.
  const [opening] = useState({});
  return (
    <GoalDraftForm
      host={{
        draftKey,
        opening,
        action: "start",
        goal: null,
        refusal: blocked,
        busy: starting,
        notice: starting ? null : blocked,
        leave: onLeave,
        submit: onStart,
      }}
      slots={slots}
      onReleaseFocus={onReleaseFocus}
    />
  );
}

function GoalDraftForm({
  host,
  slots,
  onReleaseFocus,
}: {
  host: DraftHost;
  slots: DecisionProps<"goal_draft">["slots"];
  onReleaseFocus: (id: string) => void;
}) {
  const { action, refusal, busy, notice } = host;
  const draft = draftOf(host.draftKey);
  // Seeded as the draft opens, before the toolbar reads it in this render.
  if (draft.opening !== host.opening) {
    draft.opening = host.opening;
    draft.values = draft.next ?? draftValues(host.goal, useCodingPanelPrefs.getState().goalTurnLimit);
    draft.next = null;
  }
  const [values, change] = useDraft(host.draftKey);
  const objective = useRef<HTMLTextAreaElement>(null);
  const composerSurfaceRef = useSurfaceRef(COMPOSER_SURFACE, objective);
  const chip = useRef<HTMLSpanElement>(null);
  const [indent, setIndent] = useState(0);
  const noticeId = useId();
  // The input slot appears after the first render; the chip and field mount there.
  // biome-ignore lint/correctness/useExhaustiveDependencies: measure once the slot exists.
  useLayoutEffect(() => {
    if (chip.current) setIndent(chip.current.offsetWidth + 6);
  }, [slots.input]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: focus once the slot exists.
  useEffect(() => {
    const node = objective.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, [slots.input]);
  // Both portal slots belong to the draft. Leaving either for another control
  // cancels the handoff, even while Start or Save is in flight.
  const focused = useRef(false);
  const trackFocus = {
    onFocus: () => { focused.current = true; },
    onBlur: () => { focused.current = false; },
  };
  const release = useRef(onReleaseFocus);
  release.current = onReleaseFocus;
  useEffect(
    () => () => {
      if (focused.current) release.current("goal-draft");
    },
    [],
  );
  const leave = (restore: string | null) => {
    draft.startWhenReady = null;
    host.leave(restore);
  };
  const ready = !refusal && !busy && values.objective.trim() !== "";
  const start = useRef(host.submit);
  start.current = host.submit;
  useEffect(() => {
    if (!ready || !draft.startWhenReady) return;
    const { expectedRoute } = draft.startWhenReady;
    draft.startWhenReady = null;
    start.current(draft.values, expectedRoute);
  }, [ready, draft]);
  const label = action === "start" ? "Start goal" : "Save goal";
  const keys = (
    event: KeyboardEvent<HTMLTextAreaElement>,
    objective: boolean,
  ) => {
    if (event.nativeEvent.isComposing) return;
    const outcome = goalDraftKey(
      {
        key: event.key,
        shift: event.shiftKey,
        emptyObjectiveStart:
          objective &&
          values.objective === "" &&
          event.currentTarget.selectionStart === 0,
      },
      action,
      values,
    );
    if (!outcome) return;
    event.preventDefault();
    if (outcome.kind === "leave") leave(outcome.restore);
    else if (ready) host.submit(values);
  };
  return (
    <>
      {notice && (
        <output
          id={noticeId}
          className="mx-1.5 mb-1 block break-words font-heading text-ui-12 text-muted-foreground"
        >
          {notice}
        </output>
      )}
      {slots.input &&
        createPortal(
          <div className="coding-prompt-editor">
            <span
              ref={chip}
              aria-hidden={true}
              className="pointer-events-none absolute top-2.5 left-[calc(7px*var(--ui-space-scale,1))] z-10 inline-flex h-5 items-center gap-1 rounded-[6px] px-1.5 font-heading text-ui-12p5 font-semibold text-nav-fg coding-wash [&>svg]:size-3"
            >
              <Target strokeWidth={2} />
              goal
            </span>
            <textarea
              ref={composerSurfaceRef}
              aria-label={action === "start" ? "Goal" : "Edit goal"}
              aria-describedby={
                notice ? `${noticeId} ${noticeId}-keys` : `${noticeId}-keys`
              }
              placeholder="What should the agent keep working on?"
              rows={1}
              maxLength={65536}
              style={{ textIndent: indent }}
              className="aui-composer-input unsloth-composer-input max-h-60 [field-sizing:content]"
              value={values.objective}
              {...trackFocus}
              onChange={(event) => change({ objective: event.target.value })}
              onKeyDown={(event) => keys(event, true)}
            />
            <span id={`${noticeId}-keys`} className="sr-only">
              Enter starts the goal. Escape goes back to an ordinary message.
            </span>
            <label className="mr-1.5 mb-1 flex flex-col gap-0.5 rounded-xl px-3 py-2 coding-wash-faint">
              <span className="font-heading text-ui-12 font-medium text-muted-foreground">
                Done when
              </span>
              <textarea
                rows={1}
                placeholder="One check per line"
                className="max-h-40 resize-none bg-transparent text-ui-13p5 leading-5 text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground"
                value={values.doneWhen}
                {...trackFocus}
                onChange={(event) => change({ doneWhen: event.target.value })}
                onKeyDown={(event) => keys(event, false)}
              />
            </label>
          </div>,
          slots.input,
        )}
      {slots.action &&
        (!refusal || busy) &&
        createPortal(
          <button
            type="button"
            {...trackFocus}
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
            className="ml-1 inline-flex h-8 shrink-0 items-center gap-2 rounded-full bg-action pr-2 pl-3.5 font-heading text-ui-13 font-medium text-background transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              if (ready) host.submit(values);
              else if (!busy) objective.current?.focus();
            }}
          >
            {busy ? (action === "start" ? "Starting…" : "Saving…") : label}
            <span
              aria-hidden={true}
              className="grid h-5 place-items-center rounded-[6px] bg-background/16 px-1.25 font-sans text-ui-11"
            >
              ↵
            </span>
          </button>,
          slots.action,
        )}
    </>
  );
}

export const goalDraftDecision: DecisionView<"goal_draft"> = {
  Component: GoalDraft,
  ownsInput: true,
};

const PILL =
  "inline-flex h-7.5 shrink-0 items-center rounded-full bg-secondary px-2.75 font-heading text-ui-12p5 font-medium text-secondary-foreground";

const limitLabel = (turns: number | null) =>
  turns === null ? "No turn limit" : `${turns} turns max`;

function GoalDraftToolbar({
  state,
  run,
}: { state: CodingRunState; run: CodingRun }) {
  if (composerDecision(state)?.kind !== "goal_draft") return null;
  return <GoalDraftChips draftKey={run} />;
}

/** The reviewer always decides when a goal is done, so it is shown, not switched. */
export function GoalDraftChips({ draftKey }: { draftKey: object }) {
  const [values, change] = useDraft(draftKey);
  return (
    <>
      <span
        title="A separate review decides when the goal is done"
        className={`ml-1 gap-1.5 ${PILL}`}
      >
        <ShieldCheck
          className="size-3.25 text-coding-green-text"
          strokeWidth={2}
          aria-hidden={true}
        />
        Reviewer
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild={true}>
          <button
            type="button"
            aria-label={`Turn limit: ${limitLabel(values.maxTurns)}`}
            className={`ml-1.5 gap-1.25 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${PILL}`}
          >
            {limitLabel(values.maxTurns)}
            <ChevronDown
              className="size-2.75"
              strokeWidth={2}
              aria-hidden={true}
            />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start">
          {[...TURN_LIMITS, null].map((turns) => (
            <DropdownMenuItem
              key={turns ?? "none"}
              onSelect={() => change({ maxTurns: turns })}
            >
              {limitLabel(turns)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

export const goalDraftChip: ToolbarChip = {
  id: "goal-draft",
  Chip: GoalDraftToolbar,
};
