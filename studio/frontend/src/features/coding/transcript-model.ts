// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import type { ChildIdentity } from "./child-types.ts";
import type { CodingRunState } from "./run-session.ts";
import {
  mergePlanRecord,
  type NativePlan,
  samePlanContent,
} from "./plan-types.ts";
import { linkGoalEvents } from "./goal-events.ts";
import type {
  CodingRow,
  NativeGoal,
  NativeGoalEvent,
  ToolOutcome,
} from "./run-types.ts";
import { pendingImageCount } from "./pending-submission.ts";

/** The native window the rows belong to. Only the latest window has a live
 * tail; a frozen historical reading window never infers liveness. A trimmed
 * window ends before newer history or running work, so its last turn may be
 * unfinished. */
export type TranscriptWindow =
  /** `older`: saved history exists before these rows. */
  | { kind: "latest"; activeRequest: string | null; older: boolean }
  | { kind: "historical"; trimmed: boolean };
export const latestWindow = (
  activeRequest: string | null = null,
  older = false,
): TranscriptWindow => ({ kind: "latest", activeRequest, older });
export const transcriptWindow = (
  state: CodingRunState | null,
): TranscriptWindow =>
  state?.viewingEarlier
    ? {
        kind: "historical",
        trimmed: state.newer || Boolean(state.native?.active_request),
      }
    : latestWindow(state?.native?.active_request ?? null, state?.older);

export interface PendingUserMessage {
  key: string;
  text: string;
  imageCount: number;
}

export function pendingUserMessage(
  state: Pick<
    CodingRunState,
    "acceptedSubmission" | "uncertainSubmission" | "native" | "rows" | "viewingEarlier"
  > | null,
): PendingUserMessage | null {
  if (!state || state.viewingEarlier) return null;
  const pending = state.uncertainSubmission;
  const accepted = state.acceptedSubmission;
  const input = pending ?? accepted?.input;
  if (!input || input.delivery) return null;
  const requestId = pending
    ? state.native?.requests.find((request) => request.submission_key === pending.key)?.id
    : accepted?.requestId;
  if (requestId && state.rows.some((row) => row.kind === "user" && row.request_id === requestId))
    return null;
  return {
    key: `pending-user:${input.key}`,
    text: input.text,
    imageCount: pendingImageCount(input),
  };
}

/** Chronological presentation of immutable native rows. It never edits a row,
 * invents a count, or reads tool names: grouping follows row order and request
 * identity, labels follow native `display_kind`. */
export type ActivityItem =
  | { kind: "reasoning"; key: string; row: CodingRow; live: boolean }
  | {
      kind: "tool";
      key: string;
      row: CodingRow;
      /** The exact attempt this invocation acted on, for the inspector link. */
      child: ChildIdentity | null;
    };
export interface ActivitySummary {
  text: string;
  /** A group of one command: its header names it and opens to its output. */
  command: string | null;
  /** Writes plan mode refused, shown after the text with a lock. */
  heldBack: string | null;
  failed: number;
  running: number;
}
export type TranscriptBlock =
  /** `tag`: the message asked for a plan or started a goal. */
  | { kind: "user"; key: string; row: CodingRow; tag?: "plan" | "goal" }
  | {
      kind: "prose";
      key: string;
      row: CodingRow;
      text: string;
      turnEnd: boolean;
      replyText?: string;
      /** The streaming tail of the active request. */
      live: boolean;
    }
  | { kind: "answer"; key: string; row: CodingRow }
  | {
      kind: "plan";
      key: string;
      /** The latest lifecycle row of this plan revision. */
      row: CodingRow;
      /** One plan revision: the latest lifecycle status over the proposal's text. */
      plan: NativePlan;
      /** A later record of the same plan carries different text. */
      superseded: boolean;
    }
  | { kind: "notice"; key: string; row: CodingRow }
  | {
      kind: "goal";
      key: string;
      row: CodingRow;
      event: NativeGoalEvent;
      /** The goal as the previous goal change in view left it. */
      before: NativeGoal | null;
    }
  | { kind: "content_ref"; key: string; row: CodingRow }
  | { kind: "semantic"; key: string; row: CodingRow }
  | { kind: "child"; key: string; row: CodingRow; child: ChildIdentity }
  | {
      kind: "activity";
      key: string;
      items: ActivityItem[];
      summary: ActivitySummary;
      live: boolean;
      /** Subagent invocations only: kept out of ordinary tool folds. */
      agents: boolean;
    };

/** Native row identity. Invocation and answer identities also correlate a live
 * row with its later saved row. Live text, reasoning and user rows
 * (`{kind}:{run}:{turn}:{attempt}:{index}`, `live:{position}`) have no saved
 * correlate, so those blocks remount once at the checkpoint that saves them. */
export function readingRowKey(row: CodingRow): string {
  if (row.answer)
    return `answer:${row.answer.request_id}:${row.answer.user_request_id}`;
  if (row.tool?.invocation_id) return `invocation:${row.tool.invocation_id}`;
  return `row:${row.id}`;
}

/** The exact attempt a tool invocation acted on, or null. Agent-looking tools
 * without that identity get no inspector link. */
export function toolChild(row: CodingRow): ChildIdentity | null {
  const run = row.tool?.subagent;
  return run?.attempt && run.agent_id
    ? { handle: run.agent_id, attempt: run.attempt }
    : null;
}

/** A delegation launch (native `agent` tool) gets its own card; result and
 * message calls about an agent stay ordinary rows with their output. */
export const agentLaunch = (row: CodingRow) => row.tool?.name === "agent";

/** The chat's run state that says how a turn ended. */
export type RunEnd = Pick<
  CodingRunState,
  "native" | "completion" | "stopping"
> | null;

/** A notice row's words. The plugin writes one fixed line whenever a turn ends
 * in an error, and a person's Stop ends a turn that way too, so the request's
 * own status says which happened. */
export function noticeText(row: CodingRow, state: RunEnd): string {
  if (
    row.text !==
    "Mimir reported a runtime interruption. Awaiting terminal cleanup."
  )
    return row.text || "Activity";
  const request = row.request_id;
  const stopped = Boolean(
    request &&
      (state?.stopping === request ||
        (state?.completion?.request_id === request &&
          state.completion.stop_reason === "cancelled") ||
        state?.native?.requests.some(
          (item) => item.id === request && item.status === "cancelled",
        )),
  );
  return stopped
    ? "You stopped this turn."
    : "This turn stopped because of an error.";
}

const semantic = (row: CodingRow) =>
  row.tool?.semantic_content === "answer_markdown" ||
  row.tool?.semantic_content === "report_markdown";

type Count = { one: string; many: string };
const verbs: [string, string, Count][] = [
  ["shell", "ran", { one: "command", many: "commands" }],
  ["file_change", "edited", { one: "file", many: "files" }],
  ["file_read", "read", { one: "file", many: "files" }],
  ["image_view", "viewed", { one: "image", many: "images" }],
  ["search", "searched", { one: "time", many: "times" }],
  ["web", "used the web", { one: "time", many: "times" }],
  ["status", "updated status", { one: "time", many: "times" }],
  ["other", "called", { one: "tool", many: "tools" }],
];
/** Native display kind -> summary bucket. Unknown kinds are just tools. */
export function activityBucket(kind: string | null | undefined): string {
  switch (kind) {
    case "shell":
    case "file_change":
    case "file_read":
    case "image_view":
    case "web":
    case "status":
      return kind;
    case "file_content_search":
    case "file_path_search":
      return "search";
    default:
      return "other";
  }
}

/** Split a native label once for both the transcript and Activity. */
export function toolLabel(tool: NonNullable<CodingRow["tool"]>, summary?: string) {
  const title = tool.title || tool.name || "Tool";
  const colon = title.indexOf(": ");
  const split = colon > 0 && colon <= 40;
  const verb = split ? title.slice(0, colon) : title;
  const subject = tool.argument || (split ? title.slice(colon + 2) : "");
  if (
    tool.display_kind === "file_read" && (tool.location_count ?? 0) > 1 &&
    summary === `${verb} ${subject}`
  ) return { verb: "File contents", subject: "" };
  return {
    verb: tool.argument && tool.display_kind === "shell" ? "Run" : verb,
    subject: subject.replace(/\s+/g, " ").trim(),
  };
}

/** How a finished call ended. `held_back`: plan mode refused a write, which the
 * harness reports as `failed`, so only its own words tell it apart. */
export type ToolEnd = {
  kind: ToolOutcome["kind"] | "held_back";
  reason: string | null;
};
/** Null while running or saved without a result. A result saved before the
 * harness recorded outcomes ended as its status says. */
export function toolEnd(tool: NonNullable<CodingRow["tool"]>): ToolEnd | null {
  const outcome = tool.outcome;
  if (!outcome)
    return tool.status === "completed" || tool.status === "failed"
      ? { kind: tool.status, reason: null }
      : null;
  if (
    outcome.kind === "failed" &&
    tool.output.startsWith("Plan mode is read-only")
  )
    return { kind: "held_back", reason: null };
  return outcome;
}
/** A call that never ran, as its row says it: a short label and the sentence it opens to. */
export function declinedWords({ kind, reason }: ToolEnd) {
  if (kind === "denied")
    return {
      label: "You denied this",
      sentence: reason ? `You denied this and said: ${reason}` : "You denied this.",
    };
  if (kind === "refused")
    return {
      label: "Refused",
      sentence: reason ? `Refused without asking: ${reason}` : "Refused without asking.",
    };
  return null;
}
const plural = (n: number, count: Count) =>
  `${n} ${n === 1 ? count.one : count.many}`;

export function summarizeActivity(
  items: readonly ActivityItem[],
): ActivitySummary {
  let thinking = false;
  let failed = 0;
  let running = 0;
  let held = 0;
  let denied = 0;
  let refused = 0;
  let stopped = 0;
  const buckets = new Map<string, number>();
  const edited = new Set<string>();
  for (const item of items) {
    if (item.kind === "reasoning") {
      if (item.live) {
        thinking = true;
        running++;
      }
      continue;
    }
    const tool = item.row.tool;
    if (!tool) continue;
    const end = toolEnd(tool)?.kind;
    if (end === "held_back") {
      held++;
      continue;
    }
    // A declined call never ran, so it counts only as declined.
    if (end === "denied") denied++;
    if (end === "refused") refused++;
    if (end === "denied" || end === "refused") continue;
    if (end === "failed") failed++;
    if (end === "cancelled") stopped++;
    if (tool.status === "running") running++;
    const bucket = activityBucket(tool.display_kind);
    if (bucket === "file_change") {
      // Distinct reported paths; a call without a typed profile counts once.
      const files = tool.output_profile?.files ?? [];
      if (files.length)
        for (const file of files) edited.add(`path:${file.path}`);
      else edited.add(`call:${item.key}`);
      continue;
    }
    // A read can target several files. A search across several paths is still one search.
    const count = bucket === "file_read" ? tool.location_count ?? 1 : 1;
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + count);
  }
  if (edited.size) buckets.set("file_change", edited.size);
  const capital = (text: string) => text[0].toUpperCase() + text.slice(1);
  // Thinking has its own disclosure. Count the work done, never the number
  // of fragments the provider happened to stream.
  const tools: string[] = [];
  for (const [bucket, verb, count] of verbs) {
    const n = buckets.get(bucket);
    if (!n) continue;
    tools.push(
      bucket === "status" && n === 1 ? verb : `${verb} ${plural(n, count)}`,
    );
  }
  const heldText = held
    ? `${plural(held, { one: "write", many: "writes" })} held back, plan mode is read-only`
    : null;
  const only = items.length === 1 ? items[0] : null;
  const shell = only?.kind === "tool" ? only.row.tool : null;
  if (shell?.display_kind === "shell" && shell.argument && !held)
    return {
      text: denied ? "You denied" : refused ? "Refused" : stopped ? "Stopped" : running ? "Running" : "Ran",
      command: shell.argument.replace(/\s+/g, " ").trim(),
      heldBack: null,
      failed,
      running,
    };
  if (denied) tools.push(`${denied} denied`);
  if (refused) tools.push(`${refused} refused`);
  if (stopped) tools.push(`${stopped} stopped`);
  if (failed) tools.push(`${failed} failed`);
  const reasoningOnly = items.length > 0 && items.every((item) => item.kind === "reasoning");
  return {
    text: reasoningOnly
      ? (thinking ? "Thinking" : "Thought process")
      : tools.length ? capital(tools.join(" · ")) : heldText ? "" : "Activity",
    command: null,
    heldBack: heldText,
    failed,
    running,
  };
}

const sameItems = (a: readonly ActivityItem[], b: readonly ActivityItem[]) =>
  a.length === b.length &&
  a.every(
    (item, index) =>
      item.key === b[index].key &&
      item.row === b[index].row &&
      (item.kind !== "reasoning" ||
        item.live === (b[index] as typeof item).live),
  );
function reusable(prior: TranscriptBlock | undefined, next: TranscriptBlock) {
  if (!prior || prior.kind !== next.kind || prior.key !== next.key)
    return false;
  if (next.kind === "activity")
    return (
      prior.kind === "activity" &&
      prior.live === next.live &&
      sameItems(prior.items, next.items)
    );
  if (prior.kind === "activity") return false;
  if (next.kind === "goal" && prior.kind === "goal" && prior.before !== next.before) return false;
  if (next.kind === "plan")
    return (
      prior.kind === "plan" &&
      prior.row === next.row &&
      prior.plan === next.plan &&
      prior.superseded === next.superseded
    );
  if (next.kind === "user")
    return prior.kind === "user" && prior.row === next.row && prior.tag === next.tag;
  return (
    prior.row === next.row &&
    (next.kind !== "prose" ||
      (prior.kind === "prose" &&
        prior.text === next.text &&
        prior.replyText === next.replyText &&
        prior.turnEnd === next.turnEnd &&
        prior.live === next.live))
  );
}

export function isReplyReasoning(
  block: TranscriptBlock | undefined,
  reply: TranscriptBlock | undefined,
): boolean {
  return block?.kind === "activity" && !block.live && reply?.kind === "prose" &&
    !!reply.row.entry_id && block.items.every(
      (item) => item.kind === "reasoning" && item.row.entry_id === reply.row.entry_id,
    );
}

/** Project rows into blocks. Only the tail of `activeRequest` is live. */
export function projectTranscript(
  rows: readonly CodingRow[],
  window: TranscriptWindow,
  prior: ReadonlyMap<string, TranscriptBlock> = new Map(),
  continuingTail?: string,
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  const seenChildren = new Set<string>();
  // An attempt shown by its launch card needs no second card for its record.
  const launched = new Set<string>();
  const lastRow = rows.at(-1);
  const latest = window.kind === "latest";
  const tailLive =
    latest &&
    window.activeRequest !== null &&
    lastRow?.request_id === window.activeRequest;
  let group: ActivityItem[] = [];
  let groupRequest: string | null = null;
  let groupAgents = false;
  // Plan id -> index of its latest revision block; id -> revisions seen.
  const plans = new Map<string, number>();
  const revisions = new Map<string, number>();
  const flush = () => {
    if (!group.length) return;
    const items = group;
    const request = groupRequest;
    group = [];
    groupRequest = null;
    // Saving a thought replaces its provisional row ID. Keep its disclosure
    // anchored to the preceding message, while each row keeps its native key.
    const before = blocks.at(-1);
    const anchor = before?.kind === "user" && before.row.provisionalPromptId
      ? `row:${before.row.provisionalPromptId}` : before?.key;
    const key = items[0].kind === "reasoning" && before && before.kind !== "activity"
      ? `activity:after:${anchor}`
      : `activity:${items[0].key}`;
    const last = items.at(-1);
    const current = latest && window.activeRequest !== null && last?.row === lastRow &&
      (request === window.activeRequest || (request === null && key === continuingTail));
    if (current && last?.kind === "reasoning") last.live = true;
    const summary = summarizeActivity(items);
    blocks.push({
      kind: "activity",
      key,
      items,
      summary,
      live: latest && (summary.running > 0 || current),
      agents: groupAgents,
    });
  };
  const add = (item: ActivityItem, agents: boolean) => {
    const request = item.row.request_id ?? null;
    // Saved entries can omit request_id between two live invocations.
    // Only a known change of request or a different kind of work splits them.
    if (group.length && (groupAgents !== agents ||
        (groupRequest !== null && request !== null && groupRequest !== request)))
      flush();
    groupRequest ??= request;
    groupAgents = agents;
    group.push(item);
  };
  for (const row of rows) {
    if (row.kind === "reasoning") {
      if (!row.text?.trim()) continue;
      add({ kind: "reasoning", key: readingRowKey(row), row, live: false }, false);
      continue;
    }
    if (row.tool && !semantic(row)) {
      // Every invocation stays its own item with its public result, including
      // several calls on one delegated attempt. Delegations are their own cards.
      const child = toolChild(row);
      if (child && agentLaunch(row))
        launched.add(`child:${child.handle}:${child.attempt}`);
      add({ kind: "tool", key: readingRowKey(row), row, child }, agentLaunch(row) && child !== null);
      continue;
    }
    flush();
    if (row.child) {
      // Lifecycle records of one exact attempt are one slot.
      const key = `child:${row.child.handle}:${row.child.attempt}`;
      if (seenChildren.has(key) || launched.has(key)) continue;
      seenChildren.add(key);
      blocks.push({
        kind: "child",
        key,
        row,
        child: { handle: row.child.handle, attempt: row.child.attempt },
      });
    } else if (row.kind === "content_ref") {
      blocks.push({ kind: "content_ref", key: readingRowKey(row), row });
    } else if (row.tool) {
      blocks.push({ kind: "semantic", key: readingRowKey(row), row });
    } else if (row.answer) {
      blocks.push({ kind: "answer", key: readingRowKey(row), row });
    } else if (row.plan) {
      // Lifecycle records (saved, accepted, implementing, implemented) of one
      // plan revision update the block at its proposal; they add no rows.
      const known = plans.get(row.plan.id);
      const earlier = known === undefined ? undefined : blocks[known];
      if (earlier?.kind === "plan" && samePlanContent(earlier.plan, row.plan)) {
        blocks[known as number] = {
          ...earlier,
          row,
          plan: mergePlanRecord(earlier.plan, row.plan),
        };
        continue;
      }
      // Distinct text is a real revision: it reads where it was proposed.
      if (earlier?.kind === "plan") {
        blocks[known as number] = { ...earlier, superseded: true };
        revisions.set(row.plan.id, (revisions.get(row.plan.id) ?? 0) + 1);
      }
      // The provider reply and the saved proposal are adjacent records. Keep any
      // lead-in, and let the plan card render the confirmed proposal once.
      const reply = blocks.at(-1);
      if (row.plan.status === "review_pending" && !row.plan.clipped &&
          reply?.kind === "prose" && !reply.row.clipped) {
        const text = reply.text.trimEnd().replaceAll("\r\n", "\n");
        const proposal = `<proposed_plan>\n${row.plan.markdown.trim().replaceAll("\r\n", "\n")}\n</proposed_plan>`;
        if (text === proposal) blocks.pop();
        else if (text.endsWith("\n" + proposal))
          reply.text = text.slice(0, -proposal.length).trimEnd();
      }
      // The message before a plan's first record is the one that asked for it.
      for (let index = blocks.length - 1; known === undefined && index >= 0; index--) {
        const block = blocks[index];
        if (block.kind !== "user") continue;
        blocks[index] = { ...block, tag: "plan" };
        break;
      }
      // A stable slot per plan revision: later lifecycle records never remount it.
      const revision = revisions.get(row.plan.id) ?? 0;
      blocks.push({
        kind: "plan",
        key: `plan:${row.plan.id}${revision ? `:${revision}` : ""}`,
        row,
        plan: row.plan,
        superseded: false,
      });
      plans.set(row.plan.id, blocks.length - 1);
    } else if (row.goal_event) {
      blocks.push({ kind: "goal", key: readingRowKey(row), row, event: row.goal_event, before: null });
    } else if (row.kind === "user") {
      // Native-only inputs (such as delivered agent results) have no public text.
      if (!row.text?.trim() && !row.image_count && !row.clipped) continue;
      blocks.push({ kind: "user", key: readingRowKey(row), row });
    } else if (row.kind === "assistant") {
      if (!row.text?.trim() && !row.clipped) continue;
      blocks.push({
        kind: "prose",
        key: readingRowKey(row),
        row,
        text: row.text ?? "",
        turnEnd: false,
        live: tailLive && row === lastRow,
      });
    } else {
      blocks.push({ kind: "notice", key: readingRowKey(row), row });
    }
  }
  flush();
  linkGoalEvents(blocks);
  // Saved prose may have no request ID. Its prompt still identifies the
  // owning turn even when a notice or content reference follows the reply.
  const active = latest ? window.activeRequest : null;
  let promptRequest: string | null = null;
  let lastProse = -1;
  const ownerOf = (index: number) => {
    const prose = blocks[index];
    return prose?.kind === "prose"
      ? (prose.row.request_id ?? promptRequest)
      : null;
  };
  const finishTurn = (atTail: boolean) => {
    const prose = blocks[lastProse];
    if (prose?.kind !== "prose") return;
    if (atTail && window.kind === "historical" && window.trimmed) return;
    const owner = ownerOf(lastProse);
    if (active && (owner === active || (atTail && owner == null))) return;
    let replyText = prose.text;
    for (let i = lastProse - 1; prose.row.entry_id && i >= 0; i--) {
      const part = blocks[i];
      if (part.kind === "user" || part.kind === "plan") break;
      if (part.kind !== "prose") continue;
      if (part.row.entry_id !== prose.row.entry_id) break;
      replyText = `${part.text}\n\n${replyText}`;
    }
    blocks[lastProse] = { ...prose, turnEnd: true, replyText };
  };
  for (const [index, block] of blocks.entries()) {
    if (block.kind === "user") {
      finishTurn(false);
      promptRequest = block.row.request_id ?? null;
      lastProse = -1;
    } else if (block.kind === "prose") {
      const previous = blocks[lastProse];
      if (previous?.kind === "prose" && previous.row.entry_id && block.row.entry_id &&
          previous.row.entry_id !== block.row.entry_id)
        finishTurn(false);
      lastProse = index;
    } else if (block.kind === "plan") {
      // The plan answers its turn; text before it is the lead-in.
      lastProse = -1;
    } else if (
      lastProse >= 0 &&
      (block.kind === "activity" ||
        block.kind === "semantic" ||
        block.kind === "child")
    ) {
      if (isReplyReasoning(block, blocks[lastProse])) continue;
      // Work of the text's own request means the text was not its reply. A
      // later request's work (its prompt may be hidden) leaves that reply be.
      const owner = ownerOf(lastProse);
      const request =
        block.kind === "activity"
          ? block.items[0].row.request_id
          : block.row.request_id;
      if (owner == null || request == null || owner === request) lastProse = -1;
    }
  }
  finishTurn(true);
  // Malformed duplicate identities must not collapse two rows into one key.
  const used = new Map<string, number>();
  return blocks.map((original) => {
    const count = used.get(original.key) ?? 0;
    used.set(original.key, count + 1);
    const block = count
      ? { ...original, key: `${original.key}#${count}` }
      : original;
    const previous = prior.get(block.key);
    return previous && reusable(previous, block) ? previous : block;
  });
}

/** Holds the previous projection so unchanged blocks keep their identity. */
export function createTranscriptProjection() {
  let rows: readonly CodingRow[] | null = null;
  let shown: TranscriptWindow | null = null;
  let blocks: TranscriptBlock[] = [];
  let byKey = new Map<string, TranscriptBlock>();
  const same = (a: TranscriptWindow | null, b: TranscriptWindow) =>
    a?.kind === b.kind &&
    (a.kind === "historical"
      ? b.kind === "historical" && a.trimmed === b.trimmed
      : b.kind === "latest" &&
        a.activeRequest === b.activeRequest &&
        a.older === b.older);
  return {
    project(next: readonly CodingRow[], window: TranscriptWindow) {
      if (next === rows && same(shown, window)) return blocks;
      // Bridge untagged checkpoints only for the already visible live tail
      // of this request. Never reopen history or a previous turn on attach.
      const last = blocks.at(-1);
      const continuingTail = window.kind === "latest" && shown?.kind === "latest" &&
        window.activeRequest !== null && window.activeRequest === shown.activeRequest &&
        last?.kind === "activity" && last.live ? last.key : undefined;
      rows = next;
      shown = window;
      blocks = projectTranscript(next, window, byKey, continuingTail);
      byKey = new Map(blocks.map((block) => [block.key, block]));
      return blocks;
    },
  };
}
export type TranscriptProjection = ReturnType<
  typeof createTranscriptProjection
>;
