// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type { PermissionMode } from "../chat/stores/chat-runtime-store";
import type {
  ChildAttempt,
  ChildDetail,
  ChildIdentity,
  ChildPresentation,
} from "./child-types.ts";
import type {
  CommandCatalog,
  CommandOutcome,
  CommandReceipt,
  SessionUsage,
} from "./command-types.ts";
import type { ToolOutputProfile } from "./file-changes.ts";
import type { ExpectedRoute } from "./pending-submission.ts";
import type { CodingInput, FollowUpDelivery } from "./input.ts";
import type {
  CodingConfiguration,
  CodingConfigurationChange,
} from "./model-selection.ts";
import type {
  CodingMode,
  NativePlan,
  PlanActionResult,
  PlanDecision,
} from "./plan-types.ts";
import type { CodingConversation } from "./types.ts";

export type RequestStatus =
  | "queued"
  | "running"
  | "completed"
  | "cancelled"
  | "failed"
  | "interrupted";
export interface NativeRequest {
  id: string;
  status: RequestStatus;
  pending_follow_up?: { delivery: FollowUpDelivery; preview: string } | null;
  submission_key: string | null;
}
export type GoalAction = "start" | "edit" | "pause" | "resume" | "clear";
export interface NativeGoal {
  id: string;
  revision: number;
  objective: string;
  /** The user's criteria; `evidence` is the latest review's line once one is met. */
  done_when: { text: string; evidence: string | null }[];
  phase: "active" | "paused" | "blocked" | "complete" | "cleared";
  cause: string;
  /** While the agent paused or blocked the goal, what it needs from the user. */
  reason: string | null;
  review_gap: string | null;
  rounds: number;
  max_rounds: number | null;
  started_at: string;
  display_clipped?: boolean;
  completion: {
    checklist: { requirement: string; evidence: string }[];
    limitations: string | null;
    completed_at: string;
    omitted_checklist_entries?: number;
  } | null;
  /** A way forward the agent can take itself once the user accepts it. */
  alternative: string | null;
  accepted_alternatives: string[];
}
export interface GoalControls {
  revision: string;
  actions: { action: GoalAction; admitted: boolean; reason: string | null }[];
}
export type GoalGuidance =
  | { kind: "accept_alternative" }
  | { kind: "text"; text: string };
export interface GoalChange {
  revision: string;
  action: GoalAction;
  objective?: string;
  done_when?: string[];
  max_rounds?: number;
  guidance?: GoalGuidance;
}
export interface NativeGoalEvent {
  kind:
    | "started"
    | "edited"
    | "paused"
    | "resumed"
    | "cleared"
    | "blocked"
    | "criteria_met"
    | "round_limit"
    | "verified"
    | "alternative_accepted";
  /** Indexes into `goal.done_when` this change's review found met first. */
  newly_met: number[];
  /** The goal as this change left it. */
  goal: NativeGoal;
}
export interface NativeQuestion {
  id: string;
  prompt: string;
  allow_multiple: boolean;
  options: { label: string; description: string }[];
}
/** Studio's reading of a pending terminal command, added by the Studio backend. */
export interface CommandPolicy {
  /** Null when Studio cannot tell. */
  effect: "read_only" | "runs_tests" | "writes" | "deletes" | null;
  outside_project: boolean | null;
  /** The command prefix "Always allow" would add; null when it is not offered. */
  always_allow: string | null;
}
export interface ToolApprovalDetails {
  tool: string;
  cwd: string;
  /** A shell launch's folder as the person reads it, `~` for the host's home; added by the Studio backend. */
  where?: string;
  reason: string;
  input: unknown;
  /** Present for a terminal command. */
  policy?: CommandPolicy;
}
/** Who waits on a request: the main agent, or exactly one attempt of a subagent. */
export type UserRequestSource =
  | { kind: "main" }
  | { kind: "child"; handle: string; attempt: number };
export interface NativeUserRequest {
  /** Present only for a pending tool decision confirmed by the Mimir host. */
  approval?: ToolApprovalDetails;
  id: string;
  questions: NativeQuestion[];
  source: UserRequestSource;
}
/** The model's current `update_status` list, as it reported it. */
export interface NativeTodoList {
  items: {
    step: string;
    active_form: string;
    status: "pending" | "in_progress" | "completed" | "cancelled" | "failed";
    /** 1-based positions in `items`; only pending items have blockers. */
    blocked_by: number[];
  }[];
  next_step: string | null;
  clipped: boolean;
}
/** A conversation this Mimir process has open, as the backend's summary stream
 * passes it on: only what the chat list reads, wait kinds it does not know left out. */
export interface ConversationSummary {
  conversation_id: string;
  /** RFC 3339 time of the newest saved entry, or null. */
  updated_at: string | null;
  /** A request runs or waits in the queue. */
  running: boolean;
  /** What needs the person: `approval` and `question` carry `request_id`.
   * `goal_paused` is a goal the harness paused for the person, never one they paused. */
  waiting: {
    kind:
      | "approval"
      | "question"
      | "plan_review"
      | "goal_blocked"
      | "goal_paused";
    source: UserRequestSource;
    request_id: string | null;
  }[];
  todos: { in_progress: string | null } | null;
  /** Queued and running attempts only. */
  children: {
    handle: string;
    attempt: number;
    label: string | null;
    profile: string | null;
    activity: string | null;
  }[];
}
/** A background command the model started, with the local address its output names. */
export interface BackgroundTerminalEntry {
  launch_id: string;
  /** The agent that started it. */
  agent?: UserRequestSource;
  command: string;
  status: "running" | "completed" | "failed" | "terminated";
  /** Grows while it runs. */
  duration_ms: number | null;
  url: string | null;
}
export interface NativeAnswer {
  question_id: string;
  selected_options: string[];
  freeform_text: string | null;
}
export interface AnswerTarget {
  subscription: string;
  user_request_id: string;
}
export interface PermissionChange {
  terminal?: PermissionMode;
  edits?: "ask" | "allow";
  allow_edits_until_goal_ends?: boolean;
}
/** Every field is null when the Studio terminal plugin is unavailable. */
export interface PermissionsReply {
  conversation_id: string;
  terminal: PermissionMode | null;
  edits: "ask" | "allow" | null;
  allow_edits_until_goal_ends: boolean | null;
  /** Sent once, when the plugin could not read or save this chat's permissions. */
  notice?: string;
}
export interface NativeState {
  /** `updated_at`: RFC 3339 time of the newest saved entry, or null. */
  info: CodingConversation & { updated_at?: string | null };
  /** Authoritative choice for the next request, even while another is running. */
  configuration: CodingConfiguration;
  /** Native inventory/resolution failure, never a health certification. */
  selection_unavailable?: string | null;
  history_actions?: boolean;
  /** Native preparation/cleanup, not inferred from picker or token traffic. */
  execution_preparation?: {
    request_id: string;
    configuration: CodingConfiguration;
    phase: "loading" | "busy" | "failed" | "cleanup_pending";
    error_code: string | null;
    message: string | null;
    retryable: boolean;
  } | null;
  running_configuration: CodingConfiguration | null;
  active_request: string | null;
  requests: NativeRequest[];
  plan: NativePlan | null;
  action_disabled_reason: string | null;
  goal?: NativeGoal | null;
  goal_controls?: GoalControls;
  /** Every request waiting on the person, oldest first. */
  user_requests: NativeUserRequest[];
  /** Null until the model publishes a list. */
  todos?: NativeTodoList | null;
  usage?: SessionUsage | null;
  compression?: {
    status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
    request_id?: string;
    phase?: string | null;
    before_tokens?: number;
    after_tokens?: number;
    error?: string | null;
  } | null;
}
export interface JournalCut {
  journal: "root" | { child: string };
  leaf: string | null;
}
export type EntryAnchor = "latest" | { before: string } | { after: string };
export interface CodingRow {
  id: string;
  /** `reasoning` is the provider's public reasoning text, never private analysis. */
  kind:
    | "user"
    | "assistant"
    | "reasoning"
    | "tool"
    | "notice"
    | "plan"
    | "child"
    | "content_ref"
    | "goal";
  content_ref?: ContentReference;
  content?: {
    status: "loading" | "error";
    error: string | null;
    retry: () => void;
  };
  child?: ChildAttempt;
  text?: string;
  entry_id?: string | null;
  /** View-local identity of the prompt this saved row replaced. For disclosure state only. */
  provisionalPromptId?: string;
  /** When its journal entry was saved; null while live, absent on fragments and placeholders. */
  at?: string | null;
  request_id?: string | null;
  clipped?: boolean;
  historical?: boolean;
  plan?: NativePlan;
  goal_event?: NativeGoalEvent;
  answer?: {
    request_id: string;
    user_request_id: string;
    answers: NativeAnswer[];
    /** What was asked, paired with `answers` by position; null for answers saved before the harness kept them. */
    questions?: NativeQuestion[] | null;
  };
  image_count?: number;
  images_separate?: boolean;
  response_output_tokens?: number;
  tool?: {
    invocation_id: string | null;
    call_id: string;
    request_id: string | null;
    name: string;
    title: string;
    /** The call's bounded `command` input, which native shell titles omit. */
    argument?: string | null;
    status: string;
    output: string;
    clipped: boolean;
    quiet: boolean;
    row_group: { key: string; label: string; item: string } | null;
    semantic_content?: unknown;
    /** Native `ToolDisplayKind` (snake_case); presentation never guesses it from names. */
    display_kind?: string | null;
    /** Target locations in the native tool presentation, when reported. */
    location_count?: number;
    subagent?: ChildPresentation | null;
    output_profile?: ToolOutputProfile | null;
    historical?: boolean;
    /** The file a running write or edit writes, relative to the working directory; null otherwise. */
    target_path?: string | null;
    /** Null while running or saved, and on results saved before the harness recorded it. */
    outcome?: ToolOutcome | null;
  };
}
/** How a finished call ended. `reason`: what the person typed with a denial, or why it was refused. */
export interface ToolOutcome {
  kind: "completed" | "failed" | "denied" | "refused" | "cancelled";
  reason: string | null;
}
export interface ContentReference {
  cut: JournalCut;
  entry_id: string;
}

export interface EntryPage {
  cut: JournalCut;
  rows: CodingRow[];
  older: boolean;
  newer: boolean;
  first_id: string | null;
  last_id: string | null;
}
export interface ProjectOverlap {
  cwd: string;
  conversations: { id: string }[];
}
export interface RunApi {
  setMode(
    id: string,
    mode: CodingMode,
  ): Promise<{ conversation_id: string; mode: CodingMode }>;
  decidePlan(
    id: string,
    plan: NativePlan,
    decision: PlanDecision,
    expectedRoute?: ExpectedRoute,
  ): Promise<PlanActionResult>;
  changeGoal?(
    id: string,
    change: GoalChange,
    expectedRoute?: ExpectedRoute,
  ): Promise<{
    conversation_id: string;
    request_id: string | null;
  }>;
  answer(
    id: string,
    target: AnswerTarget,
    answers: NativeAnswer[],
  ): Promise<AnswerTarget & { conversation_id: string; accepted: boolean }>;
  permissions?(
    id: string,
    change?: PermissionChange,
  ): Promise<PermissionsReply>;
  branch?(
    id: string,
    action: "fork" | "rewind",
    entryId: string,
    leaf: string,
  ): Promise<{ conversation_id: string; editor_text: string | null }>;
  commands?(id: string): Promise<CommandCatalog>;
  command?(
    id: string,
    name: string,
    tail: string,
    operationId: string,
  ): Promise<CommandOutcome>;
  commandReceipt?(id: string, operationId: string): Promise<CommandReceipt>;
  configure(
    id: string,
    change: CodingConfigurationChange,
  ): Promise<CodingConfiguration>;
  checkOverlap(id: string): Promise<ProjectOverlap>;
  readChild(
    id: string,
    handle: string,
    attempt: number,
    signal?: AbortSignal,
  ): Promise<ChildDetail>;
  /** The person's message to exactly one attempt; refused once it can't act. */
  messageChild?(id: string, child: ChildIdentity, text: string): Promise<void>;
  stopChild?(id: string, child: ChildIdentity): Promise<void>;
  terminals?(id: string): Promise<{ terminals: BackgroundTerminalEntry[] }>;
  /** Resolves once its processes are gone. */
  stopTerminal?(id: string, launchId: string): Promise<void>;
  submit(
    id: string,
    submissionKey: string,
    text: string,
    extras?: Omit<CodingInput, "text">,
    overlapConfirmed?: boolean,
    expectedRoute?: ExpectedRoute,
  ): Promise<{
    conversation_id: string;
    request_id: string;
    submission_key: string;
  }>;
  withdraw?(id: string, requestId: string): Promise<{ withdrawn: boolean }>;
  cancel(
    id: string,
    requestId: string,
  ): Promise<{
    conversation_id: string;
    request_id: string;
    cancel_requested: boolean;
  }>;
  readPublicEntry(
    id: string,
    reference: ContentReference,
    signal?: AbortSignal,
  ): Promise<CodingRow[]>;
  readEntries(
    id: string,
    cut: JournalCut,
    anchor: EntryAnchor,
    signal?: AbortSignal,
  ): Promise<EntryPage>;
  watch(
    id: string,
    signal: AbortSignal,
    connected: () => void,
    onView: (view: unknown) => Promise<void>,
  ): Promise<void>;
}
