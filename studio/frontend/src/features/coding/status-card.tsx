// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import { cn } from "@/lib/utils";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  GitBranch,
  ListChecks,
  LoaderCircle,
  PanelRight,
  ShieldCheck,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { approvalWording } from "./approval";
import { CommitMenu } from "./commit-box";
import { duration, shortDuration, tokenCount } from "./format";
import { pausedGoalLabel } from "./goal";
import { useCodingPanel } from "./panel-controller";
import { type CodingRun, type CodingRunState, codingModeControlReason, codingRunCompletion } from "./run-session";
import {
  BackgroundSection,
  type BackgroundView,
  StillRunningRows,
  useBackgroundTerminals,
} from "./status-background";
import { agentIcon, agentLine, agentTitle, endedAgents } from "./subagent";
import { useElapsed } from "./subagent-card";
import type { TodoItem, TodoSnapshot } from "./todos";
import { DiffCount, PillButton, StatusIcon } from "./ui";
import {
  type CodingWorkspaceView,
  type ContextUsage,
  type GitSummary,
  type PillBranch,
  type Subagent,
  type TurnTiming,
  type WaitReason,
  deriveWorkspace,
  panelTabId,
  toApproval,
} from "./workspace-model";

const useStatusCardPrefs = create<{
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

/** Whether the card is pinned open, so the transcript can make room for it. */
export const useStatusCardPinned = () =>
  useStatusCardPrefs((prefs) => prefs.pinned);

// What each pending request is, in the pill and the Waiting list.

interface RequestCopy {
  /** The pill's label, naming what the user does. */
  action: string;
  /** The Waiting row's title. */
  title: string;
  detail: string | null;
  mono: boolean;
}

function requestCopy(
  reason: WaitReason,
  view: CodingWorkspaceView,
  state: CodingRunState,
): RequestCopy {
  const request =
    "requestId" in reason
      ? state.native?.user_requests.find((item) => item.id === reason.requestId)
      : undefined;
  switch (reason.kind) {
    case "approval": {
      const approval = request ? toApproval(request) : null;
      if (!approval)
        return {
          action: "Approve a tool call",
          title: "Approve a tool call",
          detail: null,
          mono: false,
        };
      const wording = approvalWording(approval);
      const detail =
        approval.kind === "command"
          ? approval.command
          : approval.kind === "edit"
            ? approval.path
            : null;
      return {
        action: wording.action,
        title: wording.row,
        detail,
        mono: detail !== null,
      };
    }
    case "question":
      return {
        action: "Answer a question",
        title: "Answer a question",
        detail: request?.questions[0]?.prompt ?? null,
        mono: false,
      };
    case "plan":
      return {
        action: "Review the plan",
        title: "Review the plan",
        detail: view.plan?.title ?? null,
        mono: false,
      };
    case "goal_blocked":
      return {
        action: "Goal blocked",
        title: "Goal blocked",
        detail: view.goal?.status === "blocked" ? view.goal.reason : null,
        mono: false,
      };
    case "goal_paused": {
      const goal = view.goal?.status === "paused" ? view.goal : null;
      const label = pausedGoalLabel(goal?.stop ?? "other");
      return {
        action: label,
        title: label,
        detail: goal?.reason ?? null,
        mono: false,
      };
    }
  }
}

/** The composer answers every request; the card only points at it. */
function focusComposer() {
  const surface = document.querySelector<HTMLElement>(
    '[data-testid="coding-composer-surface"]',
  );
  if (!surface) return;
  surface.scrollIntoView({ block: "nearest" });
  surface
    .querySelector<HTMLElement>(
      "textarea:not(:disabled), button:not(:disabled)",
    )
    ?.focus({ preventScroll: true });
}

/** The goal strip above the composer owns the goal's card; this opens it. */
function openGoal() {
  const toggle = document.querySelector<HTMLButtonElement>(
    '[data-testid="coding-goal-toggle"]',
  );
  if (!toggle) return;
  if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
  toggle.scrollIntoView({ block: "nearest" });
  toggle.focus({ preventScroll: true });
}

// Shared bits

const FOCUS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const MONO = "font-mono text-ui-11p5";
const SURFACE =
  "pointer-events-auto border font-heading text-nav-fg shadow-(--popup-shadow)";

const BranchIcon = ({ size = 13 }: { size?: number }) => (
  <GitBranch
    style={{ width: size, height: size }}
    strokeWidth={2}
    aria-hidden={true}
    className="shrink-0"
  />
);

const Divider = () => (
  <span aria-hidden={true} className="h-3.5 w-px shrink-0 bg-coding-rule" />
);

function SectionHeader({
  label,
  trailing,
}: { label: string; trailing?: string | null }) {
  return (
    <div className="mb-0.5 flex h-5 items-center justify-between text-ui-12 font-medium text-muted-foreground">
      <h3>{label}</h3>
      {trailing && <span>{trailing}</span>}
    </div>
  );
}

function CollapseButton({ onCollapse }: { onCollapse: () => void }) {
  return (
    <button
      type="button"
      aria-label="Collapse status card"
      data-status-toggle=""
      aria-expanded={true}
      className={cn(
        "grid size-6.5 shrink-0 place-items-center rounded-full text-chat-icon-fg hover:bg-accent hover:text-foreground",
        FOCUS,
      )}
      onClick={onCollapse}
    >
      <ChevronUp className="size-3.5" strokeWidth={2} aria-hidden={true} />
    </button>
  );
}

// Collapsed pill

interface PillProps {
  compact: (() => void) | null;
  view: CodingWorkspaceView;
  state: CodingRunState;
  onExpand: () => void;
  toggleRef: (button: HTMLButtonElement | null) => void;
}

function BranchSegment({
  branch,
  counts,
}: { branch: PillBranch; counts: boolean }) {
  const panel = useCodingPanel();
  return (
    <button
      type="button"
      className={cn("flex h-full items-center gap-2.5 rounded-full", FOCUS)}
      aria-label={`Review changes on ${branch.name}`}
      onClick={() => panel.open({ kind: "changes" })}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <BranchIcon />
        <span className={cn(MONO, "max-w-48 truncate text-foreground")}>
          {branch.name}
        </span>
      </span>
      {counts &&
        (branch.changedFiles === 0 ? (
          <span className="text-muted-foreground">clean</span>
        ) : (
          <DiffCount added={branch.additions} removed={branch.deletions} />
        ))}
    </button>
  );
}

/** A running agent's time keeps counting between the harness's reports. */
function AgentElapsed({
  agent,
  compact,
}: { agent: Subagent; compact: boolean }) {
  const elapsed = useElapsed(
    agent.elapsedMs,
    agent.status === "running" || agent.status === "waiting",
  );
  return elapsed === null ? null : (
    <span
      className={cn(
        "shrink-0 text-muted-foreground",
        compact
          ? "text-ui-11p5"
          : "text-ui-12 group-hover/agent:hidden group-focus-visible/agent:hidden",
      )}
    >
      {duration(elapsed)}
    </span>
  );
}

function AgentRows({
  agents,
  compact,
}: { agents: readonly Subagent[]; compact: boolean }) {
  const panel = useCodingPanel();
  return agents.map((agent) => (
    <button
      key={agent.id}
      type="button"
      data-testid="coding-status-agent"
      aria-label={`Open ${agentTitle(agent)} in the side panel`}
      className={cn(
        "group/agent flex w-full min-w-0 items-center gap-2.25 text-left hover:bg-panel-input-surface",
        compact
          ? "h-7.5 rounded-lg px-1.5"
          : "h-8.5 rounded-[10px] px-1.5 hover:pr-1 focus-visible:pr-1",
        FOCUS,
      )}
      onClick={() => panel.open({ kind: "agent", child: agent.identity })}
    >
      <StatusIcon kind={agentIcon[agent.status]} />
      <span
        className={cn(
          "min-w-0 truncate font-semibold text-foreground",
          compact ? "text-ui-12p5" : "text-ui-13",
        )}
      >
        {agent.name}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-muted-foreground",
          compact ? "text-ui-12" : "text-ui-12p5",
        )}
      >
        {agentLine(agent)}
      </span>
      <AgentElapsed agent={agent} compact={compact} />
      {!compact && (
        <span
          aria-hidden={true}
          className="hidden size-6.5 shrink-0 place-items-center rounded-lg bg-card text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.08)] group-hover/agent:grid group-focus-visible/agent:grid"
        >
          <PanelRight className="size-3.25" strokeWidth={2} />
        </span>
      )}
    </button>
  ));
}

function AgentsSegment({
  count,
  agents,
  popover,
}: {
  count: number;
  agents: readonly Subagent[];
  popover?: boolean;
}) {
  const panel = useCodingPanel();
  return (
    <HoverCard openDelay={150} closeDelay={150} defaultOpen={popover}>
      <HoverCardTrigger asChild={true}>
        <button
          type="button"
          data-status-segment="agents"
          className={cn(
            "-mx-1 flex h-6 items-center gap-1.5 rounded-full px-2 hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground",
            FOCUS,
          )}
          aria-label={`${count} ${count === 1 ? "agent" : "agents"} running. Open agents`}
          onClick={() => panel.open({ kind: "agents" })}
        >
          <LoaderCircle
            className="size-3.25 animate-spin"
            strokeWidth={2.25}
            aria-hidden={true}
          />
          {count}
        </button>
      </HoverCardTrigger>
      <HoverCardContent
        align="end"
        sideOffset={6}
        className="w-65 rounded-xl border border-coding-border bg-card p-1.5 font-heading text-nav-fg shadow-(--tooltip-shadow) ring-0"
      >
        <AgentRows agents={agents} compact={true} />
        <p className="flex h-6.5 items-center px-1.5 text-ui-12 text-muted-foreground">
          Click to open in the side panel
        </p>
      </HoverCardContent>
    </HoverCard>
  );
}

function TasksSegment({
  tasks,
  onExpand,
}: { tasks: { done: number; total: number }; onExpand: () => void }) {
  return (
    <button
      type="button"
      className={cn("flex h-full items-center gap-1.5 rounded-full", FOCUS)}
      aria-label={`${tasks.done} of ${tasks.total} tasks done. Show tasks`}
      onClick={onExpand}
    >
      <ListChecks className="size-3.25" strokeWidth={2} aria-hidden={true} />
      {tasks.done}/{tasks.total}
    </button>
  );
}

function StatusPill({
  compact,
  view,
  state,
  onExpand,
  toggleRef,
  agentsPopover,
}: PillProps & { agentsPopover?: boolean }) {
  const { pill } = view;
  const segments: ReactElement[] = [];
  const divided = (key: string, element: ReactElement) =>
    segments.push(
      ...(segments.length ? [<Divider key={`${key}-rule`} />] : []),
      element,
    );
  switch (pill.kind) {
    case "waiting":
      segments.push(
        <button
          key="waiting"
          type="button"
          className={cn(
            "flex h-full items-center gap-1.75 rounded-full font-semibold text-coding-amber-text",
            FOCUS,
          )}
          onClick={focusComposer}
        >
          <span
            aria-hidden={true}
            className="size-2 shrink-0 rounded-full bg-coding-amber"
          />
          {requestCopy(pill.reasons[0], view, state).action}
          {pill.reasons.length > 1 && (
            <span className="font-medium">+{pill.reasons.length - 1}</span>
          )}
        </button>,
      );
      if (pill.branch)
        segments.push(
          <BranchSegment key="branch" branch={pill.branch} counts={false} />,
        );
      break;
    case "goal_blocked":
      segments.push(
        <button
          key="blocked"
          type="button"
          className={cn(
            "flex h-full min-w-0 items-center gap-2.5 rounded-full",
            FOCUS,
          )}
          onClick={focusComposer}
        >
          <span className="flex shrink-0 items-center gap-1.75 font-semibold text-coding-amber-text">
            <TriangleAlert
              className="size-3.25"
              strokeWidth={2}
              aria-hidden={true}
            />
            Goal blocked
          </span>
          {pill.reason && (
            <span className="max-w-48 truncate text-muted-foreground">
              {pill.reason}
            </span>
          )}
        </button>,
      );
      break;
    case "finished":
      segments.push(
        <button
          key="finished"
          type="button"
          className={cn(
            "flex h-full items-center gap-1.5 rounded-full font-semibold text-foreground",
            FOCUS,
          )}
          onClick={onExpand}
        >
          <Check
            className="size-3.25 text-primary"
            strokeWidth={2.75}
            aria-hidden={true}
          />
          {pill.elapsedMs === null
            ? "Done"
            : `Done · ${shortDuration(pill.elapsedMs)}`}
        </button>,
      );
      if (pill.branch)
        divided(
          "branch",
          <BranchSegment key="branch" branch={pill.branch} counts={true} />,
        );
      break;
    case "working":
      if (pill.branch)
        segments.push(
          <BranchSegment key="branch" branch={pill.branch} counts={true} />,
        );
      if (pill.runningAgents > 0)
        divided(
          "agents",
          <AgentsSegment
            key="agents"
            count={pill.runningAgents}
            agents={view.subagents.filter(
              (agent) => agent.status === "running",
            )}
            popover={agentsPopover}
          />,
        );
      if (pill.tasks)
        divided(
          "tasks",
          <TasksSegment key="tasks" tasks={pill.tasks} onExpand={onExpand} />,
        );
      break;
    case "idle":
      if (pill.branch)
        segments.push(
          <BranchSegment key="branch" branch={pill.branch} counts={true} />,
        );
      break;
  }
  if (compact) {
    divided("compact", <PillButton key="compact" variant="secondary" size="sm" onClick={compact}>Compact</PillButton>);
  }
  if (!segments.length && !view.context) return null;
  const amber = pill.kind === "waiting" || pill.kind === "goal_blocked";
  return (
    <div
      role="group"
      aria-label="Workspace status"
      data-testid="coding-status-pill"
      data-status={pill.kind}
      className={cn(
        "pointer-events-auto flex h-8.5 w-fit max-w-full items-center gap-2.5 rounded-full pr-2 pl-3 font-heading text-ui-12p5 text-nav-fg",
        amber && "bg-coding-amber-tint",
      )}
    >
      {segments}
      <button
        type="button"
        ref={toggleRef}
        aria-label="Show workspace details"
        aria-expanded={false}
        className={cn(
          "flex shrink-0 items-center justify-center gap-1.5 rounded-full text-muted-foreground hover:text-foreground",
          segments.length ? "size-5" : "h-full",
          FOCUS,
        )}
        onClick={onExpand}
      >
        {!segments.length && <span>Workspace</span>}
        <ChevronDown className="size-3.25" strokeWidth={2} aria-hidden={true} />
      </button>
    </div>
  );
}

// Expanded card sections

function BranchSection({
  git,
  onCollapse,
}: { git: GitSummary | null; onCollapse: () => void }) {
  const panel = useCodingPanel();
  const files = git?.changedFiles ?? null;
  return (
    <section
      aria-label="Branch"
      className="flex flex-col gap-2 pt-2.5 pr-2 pb-3 pl-3.5"
    >
      <div className="flex h-6.5 items-center gap-2">
        {git?.branch ? (
          <>
            <BranchIcon size={14} />
            <span className="min-w-0 flex-1 truncate font-mono text-ui-12p5 font-medium text-foreground">
              {git.branch}
            </span>
          </>
        ) : (
          <span className="min-w-0 flex-1 text-ui-12p5 font-medium text-foreground">
            Workspace
          </span>
        )}
        <CollapseButton onCollapse={onCollapse} />
      </div>
      {git && (files !== null || git.worktree) && (
        <div className="flex min-h-6.5 items-center gap-2 pr-1.5 text-ui-12p5">
          {files !== null && (
            <span className="text-muted-foreground">
              {files === 0
                ? "No changes"
                : `${files} ${files === 1 ? "file" : "files"}`}
            </span>
          )}
          <DiffCount
            added={git.additions}
            removed={git.deletions}
            className="text-ui-12"
          />
          {git.worktree && (
            <span className="text-muted-foreground">· worktree</span>
          )}
          {files !== 0 && (
            <PillButton
              variant="secondary"
              size="sm"
              className="ml-auto"
              onClick={() => panel.open({ kind: "changes" })}
            >
              Review
            </PillButton>
          )}
        </div>
      )}
    </section>
  );
}

const taskIcon: Record<TodoItem["status"], ReactNode> = {
  completed: <StatusIcon kind="done" />,
  in_progress: <StatusIcon kind="running" />,
  pending: <StatusIcon kind="idle" />,
  cancelled: (
    <span
      aria-hidden={true}
      className="grid size-4 shrink-0 place-items-center text-muted-foreground"
    >
      <X className="size-3.5" strokeWidth={2.25} />
    </span>
  ),
  failed: (
    <span
      aria-hidden={true}
      className="grid size-4 shrink-0 place-items-center text-coding-red-text"
    >
      <TriangleAlert className="size-3.25" strokeWidth={2} />
    </span>
  ),
};

const taskStatusLabel: Partial<Record<TodoItem["status"], string>> = {
  completed: "done",
  in_progress: "in progress",
  cancelled: "cancelled",
  failed: "failed",
};

function TasksSection({ todos }: { todos: TodoSnapshot }) {
  const done = todos.items.filter((item) => item.status === "completed").length;
  return (
    <section aria-label="Tasks" className="px-3.5 py-2.5">
      <SectionHeader
        label="Tasks"
        trailing={`${done} of ${todos.items.length}`}
      />
      <ul>
        {todos.items.map((item) => (
          <li key={item.number} className="flex h-6.5 items-center gap-2.25">
            {taskIcon[item.status]}
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-ui-13",
                item.status === "in_progress"
                  ? "font-medium text-foreground"
                  : item.status === "pending"
                    ? "text-nav-fg"
                    : "text-muted-foreground",
                item.status === "cancelled" && "line-through",
              )}
            >
              {item.label}
              {taskStatusLabel[item.status] && (
                <span className="sr-only">{`, ${taskStatusLabel[item.status]}`}</span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function AgentsSection({ agents }: { agents: readonly Subagent[] }) {
  const running = agents.filter((agent) => agent.status === "running").length;
  return (
    <section aria-label="Agents" className="px-2 pt-2.5 pb-2">
      <div className="px-1.5">
        <SectionHeader
          label="Agents"
          trailing={running ? `${running} running` : null}
        />
      </div>
      <AgentRows agents={agents} compact={false} />
    </section>
  );
}

function ContextRing({ percent, high }: { percent: number; high: boolean }) {
  const circumference = 2 * Math.PI * 7.5;
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 20 20"
      aria-hidden={true}
      className="shrink-0"
    >
      <circle
        cx="10"
        cy="10"
        r="7.5"
        fill="none"
        strokeWidth="2.5"
        className="stroke-coding-rule"
      />
      <circle
        cx="10"
        cy="10"
        r="7.5"
        fill="none"
        strokeWidth="2.5"
        strokeDasharray={`${(percent / 100) * circumference} ${circumference}`}
        transform="rotate(-90 10 10)"
        className={high ? "stroke-coding-amber" : "stroke-primary"}
      />
    </svg>
  );
}

export function canCompact(state: CodingRunState) {
  const native = state.native;
  if (!native || codingModeControlReason(state) || native.user_requests.length ||
      native.active_request || native.compression?.status === "running" ||
      native.action_disabled_reason === "busy" ||
      native.requests.some((row) => row.status === "queued" || row.status === "running")) return false;
  const result = state.commandOutcome;
  // HTTP admission can precede the native busy event.
  if (result?.outcome === "submitted" && state.completion?.request_id !== result.request_id &&
      native.compression?.request_id !== result.request_id &&
      !native.requests.some((row) => row.id === result.request_id)) return false;
  return true;
}

export function compactAction(run: CodingRun, state: CodingRunState) {
  const command = state.commands?.find((item) =>
    item.name === "compact" || item.aliases.includes("compact"),
  );
  return command && canCompact(state)
    ? () => void run.executeCommand(command.name).catch(() => {})
    : null;
}

/** The running turn's time so far, ticking each second. */
function TurnClock({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <>{duration(now - startedAt)}</>;
}

function ContextFooter({
  context,
  compact,
  timing,
}: {
  context: ContextUsage;
  compact: (() => void) | null;
  /** While the turn runs: its output speed, else its time so far. */
  timing: TurnTiming | null;
}) {
  return (
    <div
      data-testid="coding-context-usage"
      className="flex min-h-9.5 items-center gap-2 bg-wash-2 py-1.5 pr-2 pl-3.5 text-ui-12 text-muted-foreground dark:bg-wash-3"
    >
      <ContextRing percent={context.percent} high={context.high} />
      <span>
        Context{" "}
        <span
          className={
            context.high
              ? "font-semibold text-coding-amber-text"
              : "font-medium text-nav-fg"
          }
        >
          {context.estimated ? "~" : ""}
          {context.percent}%
        </span>
        {` · ${tokenCount(context.used)} / ${tokenCount(context.window)}`}
      </span>
      {compact ? (
        <PillButton
          variant="secondary"
          size="sm"
          className="ml-auto"
          onClick={compact}
        >
          Compact
        </PillButton>
      ) : timing?.tokensPerSecond != null ? (
        <span className="ml-auto pr-1.5 tabular-nums">
          {Math.round(timing.tokensPerSecond)} tok/s
        </span>
      ) : timing?.startedAt != null ? (
        <span className="ml-auto pr-1.5 tabular-nums">
          <TurnClock startedAt={timing.startedAt} />
        </span>
      ) : null}
    </div>
  );
}

// Waiting on you

function WaitingCard({
  view,
  state,
  run,
  reasons,
  onCollapse,
}: {
  view: CodingWorkspaceView;
  state: CodingRunState;
  run: CodingRun | null;
  reasons: readonly WaitReason[];
  onCollapse: () => void;
}) {
  const names = new Map(
    view.subagents.map((agent) => [agent.id, agentTitle(agent)]),
  );
  const shown =
    view.decision?.kind === "approval" || view.decision?.kind === "question"
      ? view.decision.form.target.user_request_id
      : null;
  const current = Math.max(
    0,
    reasons.findIndex(
      (reason) => "requestId" in reason && reason.requestId === shown,
    ),
  );
  const todos = view.todos;
  const done = todos?.items.filter(
    (item) => item.status === "completed",
  ).length;
  return (
    <>
      <section
        aria-label="Waiting on you"
        className="flex flex-col gap-2 pt-3 pr-2.5 pb-1 pl-3.5"
      >
        <div className="flex h-5.5 items-center gap-2 text-ui-12p5">
          <span
            aria-hidden={true}
            className="size-2 rounded-full bg-coding-amber"
          />
          <span className="font-semibold text-coding-amber-text">
            Waiting on you
          </span>
          <span className="ml-auto text-coding-sidebar-muted">
            {reasons.length} {reasons.length === 1 ? "request" : "requests"}
          </span>
          <CollapseButton onCollapse={onCollapse} />
        </div>
        <ul className="flex flex-col gap-0.5">
          {reasons.map((reason, index) => {
            const copy = requestCopy(reason, view, state);
            const asker =
              reason.from === "main"
                ? null
                : (names.get(reason.from.subagentId) ?? "Subagent");
            const title = asker
              ? `${asker} · ${copy.title.charAt(0).toLowerCase()}${copy.title.slice(1)}`
              : copy.title;
            return (
              <li key={"requestId" in reason ? reason.requestId : reason.kind}>
                <button
                  type="button"
                  data-testid="coding-status-request"
                  className={cn(
                    "-ml-1 flex w-[calc(100%+4px)] items-center gap-2.5 rounded-xl px-2.5 py-2 text-left",
                    index === current
                      ? "bg-coding-amber-tint-strong"
                      : "hover:bg-panel-input-surface",
                    FOCUS,
                  )}
                  onClick={() => {
                    if ("requestId" in reason)
                      run?.showRequest(reason.requestId);
                    focusComposer();
                  }}
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-ui-13 font-medium text-foreground">
                      {title}
                    </span>
                    {copy.detail && (
                      <span
                        className={cn(
                          "truncate text-muted-foreground",
                          copy.mono ? MONO : "text-ui-12",
                        )}
                      >
                        {copy.detail}
                      </span>
                    )}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 whitespace-nowrap text-ui-12",
                      index === current
                        ? "font-medium text-nav-fg"
                        : "text-muted-foreground",
                    )}
                  >
                    {index === current ? "Answer ↓" : "next"}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>
      {(view.git?.branch || todos?.items.length) && (
        <div className="flex items-center gap-2 py-2.5 pr-2 pl-3.5 text-ui-12p5">
          {view.git?.branch && (
            <>
              <BranchIcon size={14} />
              <span className="min-w-0 truncate font-mono text-ui-12 font-medium text-foreground">
                {view.git.branch}
              </span>
              <DiffCount
                added={view.git.additions}
                removed={view.git.deletions}
                className="text-ui-12"
              />
            </>
          )}
          {todos?.items.length ? (
            <span className="ml-auto flex shrink-0 items-center gap-1.5 pr-1.5 text-muted-foreground">
              <ListChecks
                className="size-3.25"
                strokeWidth={2}
                aria-hidden={true}
              />
              <span className="sr-only">Tasks done:</span>
              {done}/{todos.items.length}
            </span>
          ) : null}
        </div>
      )}
    </>
  );
}

// Turn finished

/** A summary's quieter second part, about the row's 9px gap away (a space and 6px). */
const Aside = ({ children }: { children: ReactNode }) => (
  <span className="ml-1.5 text-muted-foreground"> {children}</span>
);

function SummaryRow({
  icon,
  children,
  onClick,
  label,
}: {
  icon: ReactNode;
  children: ReactNode;
  onClick: () => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      className={cn(
        "flex h-8 w-full items-center gap-2.25 rounded-lg px-1.5 text-left text-ui-13 text-nav-fg hover:bg-panel-input-surface",
        FOCUS,
      )}
      onClick={onClick}
    >
      <span className="grid size-4 shrink-0 place-items-center">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <ChevronRight
        className="size-3.25 shrink-0 text-muted-foreground"
        strokeWidth={2}
        aria-hidden={true}
      />
    </button>
  );
}

function FinishedCard({
  view,
  elapsedMs,
  background,
  onCollapse,
}: {
  view: CodingWorkspaceView;
  elapsedMs: number | null;
  background: BackgroundView | null;
  onCollapse: () => void;
}) {
  const panel = useCodingPanel();
  const [tasksOpen, setTasksOpen] = useState(false);
  const { git, todos, goal } = view;
  const files = git?.changedFiles ?? null;
  const done =
    todos?.items.filter((item) => item.status === "completed").length ?? 0;
  const finished = view.subagents.filter(
    (agent) => agent.status === "done" || agent.status === "stopped",
  );
  const [endedLead, ...endedRest] = endedAgents(view.subagents);
  const tokens = finished.every((agent) => agent.tokens !== null)
    ? finished.reduce((sum, agent) => sum + (agent.tokens ?? 0), 0)
    : null;
  return (
    <>
      <section
        aria-label="Turn finished"
        className="flex flex-col gap-2.5 pt-3 pr-2 pb-3 pl-3.5"
      >
        <div className="flex h-5.5 items-center gap-2">
          <Check
            className="size-3.5 shrink-0 text-primary"
            strokeWidth={2.75}
            aria-hidden={true}
          />
          <span className="text-ui-13p5 font-semibold text-foreground">
            Turn finished
          </span>
          {elapsedMs !== null && (
            <span className="text-ui-12p5 text-muted-foreground">
              {duration(elapsedMs)}
            </span>
          )}
          <span className="flex-1" />
          <CollapseButton onCollapse={onCollapse} />
        </div>
        {git?.branch && (
          <div className="flex items-center gap-2 pr-1.5 text-ui-12p5">
            <BranchIcon />
            <span className="min-w-0 truncate font-mono text-ui-12">
              {git.branch}
            </span>
            <span className="flex-1" />
            <DiffCount
              added={git.additions}
              removed={git.deletions}
              className="text-ui-12"
            />
          </div>
        )}
        {git && files !== 0 && (
          <div className="flex gap-1.5 pr-1.5">
            <PillButton
              variant="primary"
              size="lg"
              className="flex-1 justify-center"
              onClick={() => panel.open({ kind: "changes" })}
            >
              {files === null
                ? "Review changes"
                : `Review ${files} ${files === 1 ? "file" : "files"}`}
            </PillButton>
            {panel.commitActions.length > 0 && (
              <CommitMenu
                actions={panel.commitActions}
                side="bottom"
                onPick={(action) =>
                  panel.open({ kind: "changes", commit: action.id })
                }
              >
                <PillButton variant="secondary" size="lg">
                  Commit
                  <ChevronDown
                    className="size-3"
                    strokeWidth={2}
                    aria-hidden={true}
                  />
                </PillButton>
              </CommitMenu>
            )}
          </div>
        )}
      </section>
      {goal?.status === "verified" ||
      todos?.items.length ||
      endedLead ||
      background?.terminals.length ? (
        <div className="flex flex-col px-2 py-1">
          {goal?.status === "verified" && (
            <SummaryRow
              icon={
                <ShieldCheck
                  className="size-3.5 text-primary"
                  strokeWidth={2}
                  aria-hidden={true}
                />
              }
              label="Goal verified, reviewer accepted. Show the goal"
              onClick={openGoal}
            >
              Goal verified
              <Aside>· reviewer accepted</Aside>
            </SummaryRow>
          )}
          {todos?.items.length ? (
            <SummaryRow
              icon={
                <ListChecks
                  className="size-3.5 text-muted-foreground"
                  strokeWidth={2}
                  aria-hidden={true}
                />
              }
              label={`${done} of ${todos.items.length} tasks. ${tasksOpen ? "Hide" : "Show"} tasks`}
              onClick={() => setTasksOpen((open) => !open)}
            >
              {done} of {todos.items.length} tasks
            </SummaryRow>
          ) : null}
          {tasksOpen && todos && (
            <div className="-mx-2">
              <TasksSection todos={todos} />
            </div>
          )}
          {endedLead ? (
            <SummaryRow
              icon={
                <Bot
                  className="size-3.5 text-muted-foreground"
                  strokeWidth={1.75}
                  aria-hidden={true}
                />
              }
              onClick={() => panel.open({ kind: "agents" })}
            >
              {endedLead.count} {endedLead.count === 1 ? "agent" : "agents"}{" "}
              {endedLead.word}
              {endedRest.map(({ count, word }) => (
                <Aside key={word}>
                  · {count} {word}
                </Aside>
              ))}
              {tokens !== null && <Aside>· {tokenCount(tokens)} tokens</Aside>}
            </SummaryRow>
          ) : null}
          {background && (
            <StillRunningRows
              background={background}
              owners={ownerNames(view)}
            />
          )}
        </div>
      ) : null}
    </>
  );
}

// The card

/** Each subagent's name by handle, for the commands it started. */
const ownerNames = (view: CodingWorkspaceView) =>
  new Map(
    view.subagents.map((agent) => [agent.identity.handle, agentTitle(agent)]),
  );

export function StatusCardView({
  view,
  state,
  run,
  pinned,
  onPinnedChange,
  agentsPopover,
  background = null,
}: {
  view: CodingWorkspaceView;
  state: CodingRunState;
  run: CodingRun | null;
  pinned: boolean;
  onPinnedChange: (pinned: boolean) => void;
  /** The chat's running background commands, read while the card is open. */
  background?: BackgroundView | null;
  /** Opens the agents popover on mount, for fixtures. */
  agentsPopover?: boolean;
}) {
  // The pill and card replace one another. Hand keyboard focus to the
  // new toggle only after the user acts here, never on a layout change.
  const focusAfterToggle = useRef(false);
  const toggle = () => {
    focusAfterToggle.current = true;
    onPinnedChange(!pinned);
  };
  const focusToggle = (button: HTMLButtonElement | null) => {
    if (!button || !focusAfterToggle.current) return;
    focusAfterToggle.current = false;
    button.focus({ preventScroll: true });
  };
  const needed = canCompact(state) &&
    (view.context?.high || codingRunCompletion(state)?.stop_reason === "context_overflow");
  const discover = needed && !state.commands;
  useEffect(() => {
    if (discover && !run?.getSnapshot().commandError) void run?.discoverCommands();
  }, [run, discover]);
  const compact = needed && run ? compactAction(run, state) : null;
  if (!pinned)
    return (
      <StatusPill
        compact={compact}
        view={view}
        state={state}
        onExpand={toggle}
        toggleRef={focusToggle}
        agentsPopover={agentsPopover}
      />
    );
  const collapse = toggle;
  const { pill } = view;
  let body: ReactNode;
  if (pill.kind === "waiting" || pill.kind === "goal_blocked")
    body = (
      <WaitingCard
        view={view}
        state={state}
        run={run}
        reasons={
          pill.kind === "waiting"
            ? pill.reasons
            : [{ kind: "goal_blocked", from: "main" }]
        }
        onCollapse={collapse}
      />
    );
  else if (pill.kind === "finished")
    body = (
      <FinishedCard
        view={view}
        elapsedMs={pill.elapsedMs}
        background={background}
        onCollapse={collapse}
      />
    );
  else
    body = (
      <>
        <BranchSection git={view.git} onCollapse={collapse} />
        {view.todos?.items.length ? <TasksSection todos={view.todos} /> : null}
        {view.subagents.length > 0 && <AgentsSection agents={view.subagents} />}
        {background && (
          <BackgroundSection
            terminals={background.terminals}
            owners={ownerNames(view)}
          />
        )}
      </>
    );
  return (
    <section
      aria-label="Workspace status"
      ref={(node) => focusToggle(node?.querySelector<HTMLButtonElement>("[data-status-toggle]") ?? null)}
      data-testid="coding-status-card"
      data-status={pill.kind}
      className={cn(
        SURFACE,
        "flex max-h-[min(90cqh,70dvh,640px)] w-75 max-w-full shrink-0 flex-col overflow-y-auto rounded-2xl border-coding-border bg-card",
      )}
    >
      {body}
      {!view.context && compact && (
        <div className="flex items-center justify-between bg-wash-2 px-3 py-2 text-ui-12">
          Context limit reached
          <PillButton variant="secondary" size="sm" onClick={compact}>Compact</PillButton>
        </div>
      )}
      {view.context &&
        (compact || (pill.kind !== "waiting" && pill.kind !== "goal_blocked")) && (
          <ContextFooter
            context={view.context}
            compact={compact}
            timing={pill.kind === "working" ? view.timing : null}
          />
        )}
    </section>
  );
}

/** The workspace's state, top-right of the transcript. */
export function StatusCard({
  state,
  run,
  roomy,
}: {
  state: CodingRunState;
  run: CodingRun;
  /** Whether the card fits beside the column; when it does not, it opens only on request, over it. */
  roomy: boolean;
}) {
  const panel = useCodingPanel();
  const children = useSyncExternalStore(
    run.childView.subscribe,
    run.childView.getSnapshot,
  );
  const pinned = useStatusCardPrefs((prefs) => prefs.pinned);
  const setPinned = useStatusCardPrefs((prefs) => prefs.setPinned);
  const [peek, setPeek] = useState(false);
  // A card over the transcript gives way when one of its actions opens the panel.
  const shown = panel.shown && panelTabId(panel.shown);
  const [shownTab, setShownTab] = useState(shown);
  if (shownTab !== shown) {
    setShownTab(shown);
    if (shown) setPeek(false);
  }
  const open = roomy ? pinned : peek;
  const background = useBackgroundTerminals(
    run,
    open,
    Boolean(state.native?.active_request),
  );
  const view = deriveWorkspace({
    run: state,
    children: children.attempts,
    git: panel.git,
    finishedUnread: false,
  });
  return (
    <StatusCardView
      view={view}
      state={state}
      run={run}
      pinned={open}
      onPinnedChange={roomy ? setPinned : setPeek}
      background={background}
    />
  );
}
