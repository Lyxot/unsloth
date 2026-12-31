// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

// What the Code workspace surfaces show, derived from native run state. A
// datum the harness does not supply yet is `null`, never zero or a guess.

import {
  type ChildAttempt,
  type ChildEnd,
  type ChildIdentity,
  childDescription,
  childKey,
} from "./child-types.ts";
import type { SessionUsage } from "./command-types.ts";
import type { GitChanges, GitWorkspace } from "./git-workspace-client.ts";
import { goalActionDisabledReason } from "./goal.ts";
import {
  type PlanDocument,
  type PlanRevision,
  type PlanProgress,
  type PlanStage,
  type StepStatus,
  parsePlan,
  plainTitle,
  planHistory,
  planProgress,
  stageStatuses,
} from "./plan-model.ts";
import { type NativePlan, samePlanContent } from "./plan-types.ts";
import {
  type AnsweredQuestion,
  type OpenQuestionForm,
  openForm,
} from "./question-flow.ts";
import type { CodingRunState, QuestionAnswerForm } from "./run-session.ts";
import type {
  BackgroundTerminalEntry,
  CodingRow,
  ConversationSummary,
  GoalAction,
  NativeGoal,
  NativeUserRequest,
  UserRequestSource,
} from "./run-types.ts";
import { endStatus } from "./subagent.ts";
import { type TodoSnapshot, toTodoSnapshot, todoCounts } from "./todos.ts";

/** Who raised a request: the chat's own agent or one of its subagents. */
export type RequestOrigin = "main" | { subagentId: string };

const requestOrigin = (source: UserRequestSource): RequestOrigin =>
  source.kind === "main" ? "main" : { subagentId: childKey(source) };

/** Approvals and questions name the pending request they wait on. */
export type WaitReason =
  | { kind: "approval" | "question"; from: RequestOrigin; requestId: string }
  | { kind: "plan" | "goal_blocked" | "goal_paused"; from: RequestOrigin };

/** Waiting beats running, and running beats finished-unread. */
export type ChatStatus =
  | { kind: "waiting"; reasons: [WaitReason, ...WaitReason[]] }
  | { kind: "running" }
  | { kind: "done_unread" }
  | { kind: "idle" };

export function chatStatus(facts: {
  waits: readonly WaitReason[];
  running: boolean;
  finishedUnread: boolean;
}): ChatStatus {
  const [first, ...rest] = facts.waits;
  if (first) return { kind: "waiting", reasons: [first, ...rest] };
  if (facts.running) return { kind: "running" };
  if (facts.finishedUnread) return { kind: "done_unread" };
  return { kind: "idle" };
}

// Subagents

/** `unknown`: restored from history as running, never observed live. */
export type SubagentStatus =
  | "running"
  | "waiting"
  | "done"
  | "stopped"
  | "failed"
  | "unknown";
export interface Subagent {
  /** Stable across renders; `childKey` of the identity. */
  id: string;
  identity: ChildIdentity;
  /** The agent type, for example "Explore". */
  name: string;
  task: string;
  /** The task the parent gave it, set only when another subagent of the chat shares its name. */
  label: string | null;
  status: SubagentStatus;
  /** Its latest activity line, or how it ended; null before it reports one. */
  activity: string | null;
  model: string | null;
  tokens: number | null;
  elapsedMs: number | null;
  /** The harness says its tools cannot change the workspace; false when it can or when unknown. */
  readOnly: boolean;
  /** Why it ended without completing; null while it runs, once it completed, or when unknown. */
  end: ChildEnd | null;
}

const failedChild = new Set(["failed", "deadline", "interrupted"]);
/** A profile name such as "general-purpose" reads "General purpose". */
const agentName = (profile: string) =>
  profile[0].toUpperCase() + profile.slice(1).replaceAll(/[-_]/g, " ");

export function toSubagent(child: ChildAttempt): Subagent {
  const presentation = child.presentation ?? null;
  const end = child.ended_by ?? null;
  return {
    id: childKey(child),
    identity: { handle: child.handle, attempt: child.attempt },
    name: agentName(presentation?.agent || child.profile || "Agent"),
    task: childDescription(child),
    label: null,
    status:
      child.status === "queued" || child.status === "running"
        ? child.historical
          ? "unknown"
          : "running"
        : end
          ? endStatus(end)
          : failedChild.has(child.status)
            ? "failed"
            : child.status === "stopped"
              ? "stopped"
              : "done",
    activity: child.activity || null,
    model: child.model ?? presentation?.model ?? null,
    // Zero is what Mimir reports for a run it has not measured, such as one restored after a restart.
    tokens: presentation?.tokens || null,
    elapsedMs: presentation?.elapsed_ms || null,
    readOnly: child.can_modify_workspace === false,
    end,
  };
}

/** A subagent with a pending request waits on the user, whatever its attempt reports. */
function withWaits(
  agents: Subagent[],
  waits: readonly { source: UserRequestSource }[],
): Subagent[] {
  const asking = new Set(
    waits.flatMap(({ source }) =>
      source.kind === "child" ? [childKey(source)] : [],
    ),
  );
  return agents.map((agent) =>
    asking.has(agent.id) ? { ...agent, status: "waiting" } : agent,
  );
}

/** Subagents that share a name are told apart by their tasks. Attempts of one handle are one subagent. */
function tellApart(agents: Subagent[], all: readonly Subagent[]): Subagent[] {
  const handles = new Map<string, Set<string>>();
  for (const agent of all)
    handles.set(
      agent.name,
      (handles.get(agent.name) ?? new Set()).add(agent.identity.handle),
    );
  return agents.map((agent) =>
    (handles.get(agent.name)?.size ?? 0) > 1
      ? { ...agent, label: agent.task || null }
      : agent,
  );
}

/** `all` is every attempt of the chat, for naming when `children` is only some of them. */
export const toSubagents = (
  children: readonly ChildAttempt[],
  requests: readonly NativeUserRequest[],
  all: readonly ChildAttempt[] = children,
): Subagent[] =>
  withWaits(tellApart(children.map(toSubagent), all.map(toSubagent)), requests);

// Chats that are not open, from their summaries

/** The newest saved entry's time in ms, from the wire's RFC 3339 text. */
export function toUpdatedAt(value: unknown): number | null {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : null;
}

const summaryWaitKind: Record<
  ConversationSummary["waiting"][number]["kind"],
  WaitReason["kind"]
> = {
  approval: "approval",
  question: "question",
  plan_review: "plan",
  goal_blocked: "goal_blocked",
  goal_paused: "goal_paused",
};

/** In the summary's order. */
export function summaryWaitReasons(
  waiting: ConversationSummary["waiting"],
): WaitReason[] {
  return waiting.flatMap((wait): WaitReason[] => {
    const kind = summaryWaitKind[wait.kind];
    const from = requestOrigin(wait.source);
    if (kind === "approval" || kind === "question")
      return wait.request_id
        ? [{ kind, from, requestId: wait.request_id }]
        : [];
    return [{ kind, from }];
  });
}

/** A summary carries only queued and running attempts, with no timing or tokens. */
export const summarySubagents = (summary: ConversationSummary): Subagent[] => {
  const agents = summary.children.map(
    (child): Subagent => ({
      id: childKey(child),
      identity: { handle: child.handle, attempt: child.attempt },
      name: agentName(child.profile || "Agent"),
      task: child.label ?? "",
      label: null,
      status: "running",
      activity: child.activity,
      model: null,
      tokens: null,
      elapsedMs: null,
      readOnly: false,
      end: null,
    }),
  );
  return withWaits(tellApart(agents, agents), summary.waiting);
};

// Goal

export interface GoalCheck {
  text: string;
  status: "pending" | "active" | "met";
  evidence: string | null;
}
interface GoalBase {
  id: string;
  objective: string;
  /** Only the start of a long objective or its evidence reached Studio. */
  clipped: boolean;
  /** Rounds started; the design calls them turns. */
  turn: number;
  maxTurns: number | null;
  startedAt: string;
  /** The done-when criteria, or the reviewer's checklist once verified. */
  checks: GoalCheck[];
}
/** Why a goal is paused: by the user, by a lost owner, by its turn limit, or for another reason. */
export type GoalStop = "you" | "interrupted" | "turn_limit" | "other";
export type Goal = GoalBase &
  (
    | { status: "running" }
    | {
        status: "paused";
        stop: GoalStop;
        /** What the agent needs, or the pause's detail. */
        reason: string | null;
        alternative: string | null;
      }
    | {
        status: "blocked";
        /** What the agent needs from the user. */
        reason: string | null;
        /** A way forward the agent can take once the user accepts it. */
        alternative: string | null;
      }
    | { status: "verified"; limitations: string | null; completedAt: string }
    /** Complete, but no reviewer checklist reached Studio. */
    | { status: "unverified" }
  );

/** A criterion is met once a review gave it evidence. While the goal runs,
 * the first unmet one is the one being worked on. */
function goalChecks(goal: NativeGoal, running: boolean): GoalCheck[] {
  const active = running
    ? goal.done_when.findIndex((criterion) => criterion.evidence === null)
    : -1;
  return goal.done_when.map((criterion, index) => ({
    text: criterion.text,
    evidence: criterion.evidence,
    status:
      criterion.evidence !== null
        ? "met"
        : index === active
          ? "active"
          : "pending",
  }));
}

const stops: Record<string, GoalStop> = {
  user_paused: "you",
  manual: "you",
  restart: "interrupted",
  round_limit: "turn_limit",
};

export function toGoal(goal: NativeGoal | null | undefined): Goal | null {
  if (!goal || goal.phase === "cleared") return null;
  // A restart leaves an active goal that waits for an explicit resume.
  const running = goal.phase === "active" && goal.cause !== "restart";
  const base: GoalBase = {
    id: goal.id,
    objective: goal.objective,
    clipped: goal.display_clipped === true,
    turn: goal.rounds,
    maxTurns: goal.max_rounds,
    startedAt: goal.started_at,
    checks: goalChecks(goal, running),
  };
  if (running) return { ...base, status: "running" };
  switch (goal.phase) {
    case "complete":
      if (!goal.completion) return { ...base, status: "unverified" };
      return {
        ...base,
        status: "verified",
        checks: goal.done_when.length
          ? base.checks
          : goal.completion.checklist.map((item) => ({
              text: item.requirement,
              status: "met",
              evidence: item.evidence || null,
            })),
        limitations: goal.completion.limitations,
        completedAt: goal.completion.completed_at,
      };
    case "blocked":
      return {
        ...base,
        status: "blocked",
        reason: goal.reason,
        alternative: goal.alternative,
      };
    default:
      return {
        ...base,
        status: "paused",
        stop: stops[goal.cause] ?? "other",
        reason: goal.reason,
        alternative: goal.alternative,
      };
  }
}

/** The harness paused it for the person (a turn limit, a question, a restart);
 * a goal the person paused waits on no one. */
const goalWaitsOnYou = (goal: Goal | null) =>
  goal?.status === "paused" && goal.stop !== "you";

/** Goal actions the user can take right now. Others are not shown. */
export function goalActions(state: CodingRunState): GoalAction[] {
  return (state.native?.goal_controls?.actions ?? [])
    .map((item) => item.action)
    .filter((action) => goalActionDisabledReason(state, action) === null);
}

// Plan

/** A saved plan from an earlier session is still a plan awaiting review, unless
 * it was handed to another chat to implement (`elsewhere`). */
export type PlanStatus =
  | "ready"
  | "building"
  | "done"
  | "abandoned"
  | "elsewhere";
export interface PlanStep extends PlanStage {
  /** From the task list while it is this plan's; null otherwise. */
  status: StepStatus | null;
}
export interface Plan {
  id: string;
  title: string;
  status: PlanStatus;
  /** The harness's number for the current text; null when it sends none. */
  version: number | null;
  /** Null when the plan has no Delivery Plan stages. */
  steps: PlanStep[] | null;
  document: PlanDocument;
  /** Null unless the task list is this plan's stages. */
  progress: PlanProgress | null;
  /** The loaded revisions up to the current text, oldest first, numbered back from `version`. */
  revisions: (PlanRevision & { version: number })[];
  /** What the user decided while it was planned, as far as the rows are loaded. */
  decisions: AnsweredQuestion[];
  /** When the user approved the current text; null when unknown. */
  approvedAt: string | null;
  native: NativePlan;
}

const planStatus: Record<NativePlan["status"], PlanStatus> = {
  review_pending: "ready",
  saved_stopped: "ready",
  accepted: "building",
  implementing: "building",
  completed: "done",
  abandoned: "abandoned",
};

export function toPlan(
  state: Pick<CodingRunState, "native" | "rows">,
): Plan | null {
  const plan = state.native?.plan;
  if (!plan) return null;
  const status = plan.implemented_in ? "elsewhere" : planStatus[plan.status];
  const document = parsePlan(plan.markdown);
  const statuses =
    document.stages && (status === "building" || status === "done")
      ? stageStatuses(document.stages, todoList(state))
      : null;
  const loaded = planHistory(state.rows, plan.id);
  const index = (loaded?.revisions ?? []).reduce(
    (last, revision, at) => (samePlanContent(revision.plan, plan) ? at : last),
    -1,
  );
  const version = plan.version ?? null;
  // The harness numbers only the current text; earlier loaded revisions count back from it.
  const revisions =
    loaded && version !== null && index >= 0
      ? loaded.revisions
          .slice(0, index + 1)
          .map((revision, at) => ({ ...revision, version: version - index + at }))
          .filter((revision) => revision.version >= 1)
      : [];
  return {
    id: plan.id,
    title: plainTitle(plan.name),
    status,
    version,
    steps:
      document.stages?.map((stage, index) => ({
        ...stage,
        status: statuses?.[index] ?? null,
      })) ?? null,
    document,
    progress: statuses ? planProgress(statuses) : null,
    revisions,
    decisions: loaded?.decisions ?? [],
    approvedAt: loaded?.revisions[index]?.approvedAt ?? null,
    native: plan,
  };
}

// Approval

export type ApprovalEffect = "read_only" | "runs_tests" | "writes" | "deletes";

interface ApprovalBase {
  /** The native user request id. */
  id: string;
  from: RequestOrigin;
  tool: string;
  cwd: string;
  /** `cwd` as the person reads it. */
  where: string;
  reason: string;
  /** What the command does; null when Studio cannot tell. */
  effect: ApprovalEffect | null;
  /** Whether it reaches outside the project; null when Studio cannot tell. */
  outsideProject: boolean | null;
}
/** A file edit held for approval: a replacement inside the file, or the whole new content. */
export type EditChange =
  | { kind: "replace"; before: string; after: string; everywhere: boolean }
  | { kind: "write"; content: string };
export type Approval = ApprovalBase &
  /** `alwaysAllow` is the prefix Studio would stop asking about; null when not offered. */
  (
    | { kind: "command"; command: string; alwaysAllow: string | null }
    | { kind: "edit"; path: string; change: EditChange }
    /** Any other tool, with its raw input. `null` input was too large to send. */
    | { kind: "tool"; input: unknown }
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function editChange(
  tool: string,
  input: Record<string, unknown>,
): EditChange | null {
  if (
    tool === "edit_file" &&
    typeof input.old_string === "string" &&
    typeof input.new_string === "string"
  )
    return {
      kind: "replace",
      before: input.old_string,
      after: input.new_string,
      everywhere: input.replace_all === true,
    };
  if (tool === "write_file" && typeof input.content === "string")
    return { kind: "write", content: input.content };
  return null;
}

export function toApproval(request: NativeUserRequest): Approval | null {
  const details = request.approval;
  if (!details) return null;
  const policy = details.policy;
  const base: ApprovalBase = {
    id: request.id,
    from: requestOrigin(request.source),
    tool: details.tool,
    cwd: details.cwd,
    where: details.where ?? details.cwd,
    reason: details.reason,
    effect: policy?.effect ?? null,
    outsideProject: policy?.outside_project ?? null,
  };
  const input = details.input;
  // Inspecting or stopping a retained shell session runs no command.
  if (
    details.tool === "shell" &&
    isRecord(input) &&
    typeof input.command === "string" &&
    (input.action ?? "run") === "run"
  )
    return {
      ...base,
      kind: "command",
      command: input.command,
      alwaysAllow: policy?.always_allow ?? null,
    };
  if (isRecord(input) && typeof input.path === "string") {
    const change = editChange(details.tool, input);
    if (change) return { ...base, kind: "edit", path: input.path, change };
  }
  return { ...base, kind: "tool", input };
}

/** Deletes, or reaches outside the project: amber, Deny first, never always-allowed. */
export const approvalDestructive = (approval: Approval) =>
  approval.effect === "deletes" || approval.outsideProject === true;

// Composer decision: what the composer asks the user before anything else.

/** The shown request's place among the answerable pending ones, and its neighbours. */
export interface RequestQueue {
  index: number;
  total: number;
  previous: string | null;
  next: string | null;
}

export type ComposerDecision =
  | {
      kind: "approval";
      approval: Approval;
      form: QuestionAnswerForm;
      queue: RequestQueue;
    }
  | { kind: "question"; form: OpenQuestionForm; queue: RequestQueue }
  | { kind: "plan"; plan: Plan }
  /** `opening` is new each time the draft opens; `goal` is the one an edit replaces. */
  | { kind: "goal_draft"; action: "start"; opening: object }
  | { kind: "goal_draft"; action: "edit"; opening: object; goal: Goal };

/** Pending requests own the composer even before their forms are answerable.
 * It shows the one the user paged to, else the oldest. */
export function composerDecision(
  state: CodingRunState,
): ComposerDecision | null {
  const requests = state.native?.user_requests ?? [];
  if (requests.length) {
    const open = requests.flatMap((request) => {
      const form = state.answerForms.find(
        (item) => item.target.user_request_id === request.id,
      );
      const answered = state.rows.some(
        (row) => row.answer?.user_request_id === request.id,
      );
      return form && openForm(form) && form.question.questions[0] && !answered
        ? [{ request, form }]
        : [];
    });
    if (!open.length) return null;
    const index = Math.max(
      0,
      open.findIndex(({ request }) => request.id === state.shownRequest),
    );
    const { request, form } = open[index];
    const queue: RequestQueue = {
      index,
      total: open.length,
      previous: open[index - 1]?.request.id ?? null,
      next: open[index + 1]?.request.id ?? null,
    };
    const approval = toApproval(request);
    return approval
      ? { kind: "approval", approval, form, queue }
      : { kind: "question", form, queue };
  }
  const plan = toPlan(state);
  if (plan?.status === "ready") return { kind: "plan", plan };
  const draft = state.goalDraft;
  if (draft?.action === "start")
    return { kind: "goal_draft", action: "start", opening: draft };
  const goal = toGoal(state.native?.goal);
  if (draft?.action === "edit" && goal)
    return { kind: "goal_draft", action: "edit", opening: draft, goal };
  return null;
}

/** The goal the prompt speaks to: none while a decision or a pending request owns it. */
function promptGoal(
  state: CodingRunState,
  decision: ComposerDecision | null,
): Goal | null {
  return decision || state.native?.user_requests.length
    ? null
    : toGoal(state.native?.goal);
}

/** Sending resumes a blocked goal with the text as guidance. */
export function promptResumesGoal(
  state: CodingRunState,
  decision = composerDecision(state),
): boolean {
  return (
    promptGoal(state, decision)?.status === "blocked" &&
    goalActionDisabledReason(state, "resume") === null
  );
}

/** What the prompt says typing does. */
export function composerPlaceholder(
  state: CodingRunState | null,
  decision: ComposerDecision | null,
): string {
  if (decision?.kind === "plan") return "Or say what to change…";
  if (state && promptResumesGoal(state, decision))
    return "Tell the agent how to continue; sending resumes the goal…";
  if (state && promptGoal(state, decision)?.status === "running")
    return "Steer the goal or queue a message…";
  return "Do anything…";
}

// Strips above the composer, in display order.

export type DockStrip =
  | { kind: "goal"; goal: Goal | null }
  /** Ready: shown once the card is scrolled past. Building: tracks the steps. */
  | { kind: "plan"; plan: Plan & { status: "ready" | "building" } };

export function dockStrips(state: CodingRunState): DockStrip[] {
  const strips: DockStrip[] = [];
  const goal = toGoal(state.native?.goal);
  // A goal being started shows before the harness reports it.
  if (
    goal ||
    state.goalChanging === "start" ||
    state.reconcilingGoal === "start"
  )
    strips.push({ kind: "goal", goal });
  const plan = toPlan(state);
  if (
    (plan?.status === "ready" || plan?.status === "building") &&
    !state.viewingEarlier
  )
    strips.push({ kind: "plan", plan: { ...plan, status: plan.status } });
  return strips;
}

// Git

export interface GitSummary {
  /** Branch name, a short head for a detached checkout, else null. */
  branch: string | null;
  /** Changed files against the task base, or uncommitted without one. */
  changedFiles: number | null;
  additions: number | null;
  deletions: number | null;
  /** The branch the work merges into, when the worktree recorded it. */
  baseBranch: string | null;
  /** Whether the checkout is a linked worktree rather than the main one. */
  worktree: boolean;
}

/** The changed-file listing's totals, as `changes` reports them. */
export type GitChangeTotals = Pick<
  GitChanges,
  "total" | "additions" | "deletions"
>;

export function toGitSummary(
  workspace: GitWorkspace | null,
  changes: GitChangeTotals | null,
): GitSummary | null {
  if (!workspace) return null;
  return {
    branch: workspace.branch ?? workspace.head?.slice(0, 8) ?? null,
    changedFiles: changes?.total ?? null,
    additions: changes?.additions ?? null,
    deletions: changes?.deletions ?? null,
    baseBranch: workspace.base_branch,
    worktree: workspace.linked_worktree,
  };
}

// Context usage

const HIGH_CONTEXT_PERCENT = 85;
export interface ContextUsage {
  used: number;
  window: number;
  percent: number;
  /** Includes tokens the harness estimated since the provider's last count. */
  estimated: boolean;
  high: boolean;
}

export function toContextUsage(
  usage: SessionUsage | null | undefined,
): ContextUsage | null {
  const used = usage?.prompt_tokens?.used_prompt_tokens;
  const window = usage?.context_window;
  if (typeof used !== "number" || typeof window !== "number" || window <= 0)
    return null;
  const percent = Math.min(100, Math.round((used / window) * 100));
  return {
    used,
    window,
    percent,
    estimated: Boolean(usage?.stale || !usage?.prompt_tokens?.provider_confirmed || usage.prompt_tokens.estimated_tail_tokens),
    high: percent >= HIGH_CONTEXT_PERCENT,
  };
}

// Request timing

export interface TurnTiming {
  /** When the running request started, on this browser's clock. */
  startedAt: number | null;
  /** How long the last request took, once it finished. */
  durationMs: number | null;
  /** Output speed of the last completed model response. */
  tokensPerSecond: number | null;
}

export function toTurnTiming(
  usage: SessionUsage | null | undefined,
): TurnTiming {
  const response = usage?.last_response;
  return {
    startedAt: usage?.execution?.started_at_ms ?? null,
    durationMs: usage?.execution?.duration_ms ?? null,
    tokensPerSecond: response?.duration_ms
      ? (response.output_tokens * 1000) / response.duration_ms
      : null,
  };
}

// Background commands

export interface BackgroundTerminal {
  launchId: string;
  /** The command's first line. */
  command: string;
  /** When it started, on this browser's clock. */
  startedAt: number | null;
  /** The local address its output says it serves. */
  url: string | null;
  /** The handle of the subagent that started it; null for the main agent. */
  owner: string | null;
}

/** Every agent's commands still running, newest first as the harness lists them. */
export function toBackgroundTerminals(
  entries: readonly BackgroundTerminalEntry[],
  receivedAt: number,
): BackgroundTerminal[] {
  return entries.flatMap((entry) =>
    entry.status === "running"
      ? [
          {
            launchId: entry.launch_id,
            command:
              entry.command
                .split("\n")
                .map((line) => line.trim())
                .find(Boolean) ?? entry.command,
            startedAt:
              typeof entry.duration_ms === "number"
                ? receivedAt - entry.duration_ms
                : null,
            url: typeof entry.url === "string" ? entry.url : null,
            owner: entry.agent?.kind === "child" ? entry.agent.handle : null,
          },
        ]
      : [],
  );
}

/** The files running write and edit calls are writing right now. */
export function filesBeingWritten(rows: readonly CodingRow[]): Set<string> {
  return new Set(
    rows.flatMap((row) =>
      row.tool?.status === "running" && row.tool.target_path
        ? [row.tool.target_path]
        : [],
    ),
  );
}

/** Writes, edits and commands that have ended; the checkout may have changed after each. */
export function endedChanges(rows: readonly CodingRow[]): number {
  return rows.filter(
    ({ tool }) =>
      (tool?.display_kind === "file_change" || tool?.display_kind === "shell") &&
      (tool.status === "completed" || tool.status === "failed"),
  ).length;
}

// Tasks

/** The agent's task list, from the harness's live state. */
export function todoList(
  state: Pick<CodingRunState, "native">,
): TodoSnapshot | null {
  return toTodoSnapshot(state.native?.todos);
}

// Status pill

export interface PillBranch {
  name: string;
  changedFiles: number | null;
  additions: number | null;
  deletions: number | null;
}
export interface PillTasks {
  done: number;
  total: number;
}
export type StatusPill =
  | { kind: "idle"; branch: PillBranch | null }
  | {
      kind: "working";
      branch: PillBranch | null;
      runningAgents: number;
      tasks: PillTasks | null;
    }
  | {
      kind: "waiting";
      reasons: [WaitReason, ...WaitReason[]];
      branch: PillBranch | null;
    }
  | { kind: "goal_blocked"; reason: string | null; branch: PillBranch | null }
  | {
      kind: "finished";
      /** How long the turn took. */
      elapsedMs: number | null;
      branch: PillBranch | null;
    };

// Panel tabs

export type PanelTab =
  | { kind: "new"; id: string }
  /** `path` null is the file browser before a file is open. `line` asks the
   * file view to reveal that line. */
  | { kind: "file"; path: string | null; line: number | null }
  | { kind: "changes" }
  | { kind: "agent"; child: ChildIdentity }
  | { kind: "agents" }
  | { kind: "plan" }
  | { kind: "activity" }
  | { kind: "browser" };
export type PanelTabKind = PanelTab["kind"];

/** One tab per file, agent attempt, and singleton view; New tabs are distinct. */
export function panelTabId(tab: PanelTab): string {
  switch (tab.kind) {
    case "new":
      return `new:${tab.id}`;
    case "file":
      return `file:${tab.path ?? ""}`;
    case "agent":
      return `agent:${childKey(tab.child)}`;
    default:
      return tab.kind;
  }
}

// The whole workspace

export interface WorkspaceSources {
  run: CodingRunState;
  children: readonly ChildAttempt[];
  git: GitSummary | null;
  /** The chat finished a turn the user has not looked at. */
  finishedUnread: boolean;
}
export interface CodingWorkspaceView {
  status: ChatStatus;
  pill: StatusPill;
  decision: ComposerDecision | null;
  goal: Goal | null;
  plan: Plan | null;
  subagents: Subagent[];
  todos: TodoSnapshot | null;
  git: GitSummary | null;
  context: ContextUsage | null;
  timing: TurnTiming;
}

function waitReasons(state: CodingRunState, goal: Goal | null): WaitReason[] {
  const native = state.native;
  const reasons: WaitReason[] = (native?.user_requests ?? []).map(
    (request) => ({
      kind: request.approval ? "approval" : "question",
      from: requestOrigin(request.source),
      requestId: request.id,
    }),
  );
  if (native?.plan?.status === "review_pending")
    reasons.push({ kind: "plan", from: "main" });
  if (goal?.status === "blocked")
    reasons.push({ kind: "goal_blocked", from: "main" });
  if (goalWaitsOnYou(goal)) reasons.push({ kind: "goal_paused", from: "main" });
  return reasons;
}

export function deriveWorkspace(
  sources: WorkspaceSources,
): CodingWorkspaceView {
  const { run: state, git } = sources;
  const native = state.native;
  const goal = toGoal(native?.goal);
  const subagents = toSubagents(sources.children, native?.user_requests ?? []);
  const runningAgents = subagents.filter(
    (agent) => agent.status === "running",
  ).length;
  const running =
    Boolean(native?.active_request) ||
    Boolean(native?.requests.some((request) => request.status === "queued")) ||
    runningAgents > 0;
  const status = chatStatus({
    waits: waitReasons(state, goal),
    running,
    finishedUnread: sources.finishedUnread,
  });
  const todos = todoList(state);
  const timing = toTurnTiming(native?.usage);
  const branch: PillBranch | null = git?.branch
    ? {
        name: git.branch,
        changedFiles: git.changedFiles,
        additions: git.additions,
        deletions: git.deletions,
      }
    : null;
  const completion = state.completion;
  const finished =
    completion !== null &&
    !completion.error &&
    native?.requests.at(-1)?.id === completion.request_id &&
    native?.requests.at(-1)?.status === "completed";
  let pill: StatusPill;
  if (status.kind === "waiting") {
    const blocked = status.reasons.every(
      (item) => item.kind === "goal_blocked",
    );
    pill =
      blocked && goal?.status === "blocked"
        ? { kind: "goal_blocked", reason: goal.reason, branch }
        : {
            kind: "waiting",
            reasons: status.reasons,
            branch,
          };
  } else if (status.kind === "running") {
    pill = {
      kind: "working",
      branch,
      runningAgents,
      tasks: todos?.items.length
        ? { done: todoCounts(todos).completed, total: todos.items.length }
        : null,
    };
  } else if (finished)
    pill = { kind: "finished", elapsedMs: timing.durationMs, branch };
  else pill = { kind: "idle", branch };
  return {
    status,
    pill,
    decision: composerDecision(state),
    goal,
    plan: toPlan(state),
    subagents,
    todos,
    git,
    context: toContextUsage(native?.usage),
    timing,
  };
}
