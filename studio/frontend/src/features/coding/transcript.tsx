// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import { focusMessageOnTouch } from "@/components/assistant-ui/use-action-bar-focus-reveal";
import { UserMessageTimestamp } from "@/components/assistant-ui/user-message-time";
import { MarkdownPreview } from "@/components/markdown/markdown-preview";
import {
  ChevronDown,
  Image as ImageIcon,
  Info,
  Lock,
  MessageCircleQuestionMark,
} from "lucide-react";
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { restoreAnswerFocus } from "./answer-focus";
import { boundedContentKeyDown } from "./bounded-content";
import { EntryContentStatus } from "./entry-content-status";
import { duration } from "./format";
import { GoalEventRow, GoalTag } from "./goal-event-row";
import { CopyText, LatestResponseTiming, ReadReply } from "./message-actions";
import { type NativePlan, samePlanContent } from "./plan-types";
import { PlanCard, PlanRequestChip } from "./plan-card";
import { replyProse as prose } from "./reply-prose";
import { answeredQuestions } from "./question-flow";
import type { CodingRun } from "./run-session";
import type { CodingRow } from "./run-types";
import { AgentsCard } from "./subagent-card";
import {
  CommandOutput,
  Fold,
  ReasoningReport,
  ToolReport,
  useArrivalBaseline,
  useArrivals,
  useDisclosure,
  useLatched,
} from "./tool-report";
import {
  type PendingUserMessage,
  type RunEnd,
  type TranscriptBlock,
  isReplyReasoning,
  noticeText,
} from "./transcript-model";

// Focus intent only, not another answer/history store. A native answer row can
// mount one render after its question controls have disappeared.
export const AnswerFocus = createContext<{ current: string | null } | null>(
  null,
);
// Read only by notices, so a run's end does not re-render every memoized block.
const RunEnding = createContext<RunEnd>(null);

function NoticeBlock({
  block,
}: {
  block: Extract<TranscriptBlock, { kind: "notice" }>;
}) {
  const text = noticeText(block.row, useContext(RunEnding));
  return (
    <div
      className="flex min-w-0 gap-2 text-xs text-muted-foreground"
      data-reading-key={block.key}
      data-native-entry={block.row.id}
    >
      <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0">
        <Bounded text={text}>
          <p className="whitespace-pre-wrap break-words">{text}</p>
        </Bounded>
        <Clipped row={block.row} />
      </div>
    </div>
  );
}

const isLong = (text: string) =>
  text.length > 4000 || text.split("\n").length > 80;
// Replies flow with the page; only pathological sizes get their own scroller.
const isHuge = (text: string) => text.length > 200_000;

/** Long user/notice text scrolls inside itself instead of flooding the page. */
function Bounded({
  text,
  long = isLong,
  children,
}: {
  text: string;
  long?: (text: string) => boolean;
  children: React.ReactNode;
}) {
  if (!long(text)) return <>{children}</>;
  return (
    <div
      className="max-h-128 overflow-auto overscroll-contain rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: Long native messages need keyboard scrolling.
      tabIndex={0}
      onKeyDown={boundedContentKeyDown}
      data-reading-control="message-content"
      aria-label="Long message"
    >
      {children}
    </div>
  );
}
const Clipped = ({ row }: { row: CodingRow }) =>
  row.clipped ? (
    <p className="mt-1 text-xs text-muted-foreground">Content clipped</p>
  ) : null;

const messageFocus = { tabIndex: -1, onClick: focusMessageOnTouch };
const revealActions = [
  "pointer-events-none opacity-0",
  "group-hover/message:pointer-events-auto group-hover/message:opacity-100",
  "group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100",
  "has-[[data-speaking]]:pointer-events-auto has-[[data-speaking]]:opacity-100",
  "has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100",
].join(" ");

function UserMessage({
  text,
  imageCount,
  readingKey,
  nativeEntry,
  createdAt,
  clipped = false,
  chip,
  actions,
}: {
  text: string;
  imageCount: number;
  readingKey: string;
  nativeEntry?: string;
  createdAt?: number;
  clipped?: boolean;
  chip?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  const hasFooter = !!actions || createdAt !== undefined;
  return (
    <div
      className="group/message flex flex-col items-end justify-end pt-4 first:pt-0"
      {...(hasFooter ? messageFocus : null)}
      data-reading-key={readingKey}
      data-native-entry={nativeEntry}
    >
      <div className="min-w-0 max-w-[85%] rounded-[18px] bg-muted px-4 py-2.5 text-ui-15 leading-6 dark:bg-accent">
        <Bounded text={text}>
          <p className="whitespace-pre-wrap break-words">
            {chip}
            {text}
          </p>
        </Bounded>
        {imageCount > 0 && (
          <p className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
            <ImageIcon className="size-3.5" aria-hidden="true" />
            {imageCount} {imageCount === 1 ? "image" : "images"}
          </p>
        )}
        {clipped && (
          <p className="mt-1 text-xs text-muted-foreground">Content clipped</p>
        )}
      </div>
      {hasFooter && (
        <div className={`mt-1 flex min-h-8 w-full min-w-0 flex-wrap items-center justify-end gap-y-1 ${revealActions}`}>
          {createdAt !== undefined && <UserMessageTimestamp createdAt={createdAt} />}
          {actions && <div className="flex shrink-0 gap-1">{actions}</div>}
        </div>
      )}
    </div>
  );
}

export const PromptEditor = createContext<{ id: string; content: React.ReactNode } | null>(null);
export const HistoryActions = createContext<((row: CodingRow) => React.ReactNode) | null>(null);

const userTags = { plan: <PlanRequestChip />, goal: <GoalTag /> };

function UserBlock({
  block,
}: { block: Extract<TranscriptBlock, { kind: "user" }> }) {
  const text = block.row.text ?? "";
  const historyActions = useContext(HistoryActions);
  const editor = useContext(PromptEditor);
  if (editor && editor.id === block.row.id) return editor.content;
  const authored = !block.row.image_count || block.row.images_separate;
  const createdAt = block.row.entry_id && block.row.at ? Date.parse(block.row.at) : Number.NaN;
  return (
    <UserMessage
      text={text}
      imageCount={block.row.image_count ?? 0}
      readingKey={block.key}
      nativeEntry={block.row.id}
      createdAt={Number.isFinite(createdAt) ? createdAt : undefined}
      clipped={block.row.clipped}
      chip={block.tag && userTags[block.tag]}
      actions={block.row.entry_id && text.trim() && authored && (
        <>
          <CopyText text={text} kind="prompt" />
          {historyActions?.(block.row)}
        </>
      )}
    />
  );
}

export function PendingUserBlock({ message }: { message: PendingUserMessage }) {
  return (
    <UserMessage
      text={message.text}
      imageCount={message.imageCount}
      readingKey={message.key}
    />
  );
}

function ProseBlock({
  block,
  actions,
  latest,
}: {
  block: Extract<TranscriptBlock, { kind: "prose" }>;
  actions?: React.ReactNode;
  latest: boolean;
}) {
  const text = block.text;
  const historyActions = useContext(HistoryActions);
  const reply = block.replyText ?? text;
  return (
    <div
      className="group/message min-w-0"
      {...(block.turnEnd ? messageFocus : null)}
      data-reading-key={block.key}
      data-native-entry={block.row.id}
      data-live={block.live || undefined}
    >
      {text.trim() && (
        <Bounded text={text} long={isHuge}>
          <MarkdownPreview
            markdown={text}
            streaming={block.live}
            className={prose}
          />
        </Bounded>
      )}
      <Clipped row={block.row} />
      {block.turnEnd && text.trim() && (
        <div className={`mt-1.5 -ml-[var(--icon-btn-inset)] flex min-h-8 min-w-0 flex-wrap items-center gap-1 ${latest ? "" : revealActions}`}>
          <CopyText text={reply} kind="reply" />
          {block.row.entry_id && <ReadReply text={reply} />}
          {historyActions?.(block.row)}
          {actions}
        </div>
      )}
    </div>
  );
}

function AnswerBlock({
  block,
}: {
  block: Extract<TranscriptBlock, { kind: "answer" }>;
}) {
  const { row } = block;
  const root = useRef<HTMLDivElement>(null);
  const questionId = row.answer?.user_request_id;
  const answerFocus = useContext(AnswerFocus);
  useLayoutEffect(() => {
    const element = root.current;
    if (questionId && answerFocus)
      restoreAnswerFocus(
        answerFocus,
        questionId,
        element,
        document.activeElement,
        document.body,
      );
    return () => {
      // A checkpoint replaces a provisional answer with its saved identity.
      // Carry only focus owned by that row across the native replacement.
      if (
        questionId &&
        answerFocus &&
        element?.contains(document.activeElement)
      )
        answerFocus.current = questionId;
    };
  }, [questionId, answerFocus]);
  // Each question with what was picked or typed; an answer saved without its questions reads alone.
  const lines = answeredQuestions(row.answer)?.map((question) => ({
    label: question.prompt,
    text: [...question.choices, question.text ?? []].flat().join(", "),
  })) ?? [{ label: "Answered", text: row.text ?? "" }];
  const text = lines.map((item) => `${item.label} ${item.text}`).join("\n");
  // A long or multi-line answer opens in place; a short one is the whole record.
  const long = lines.some(
    (item) => item.text.includes("\n") || item.label.length + item.text.length > 90,
  );
  const [open, toggle] = useDisclosure(`${block.key}:answer`, false);
  const shown = long && open;
  const content = (
    <>
      <MessageCircleQuestionMark
        aria-hidden="true"
        className="mt-px size-3.5 shrink-0 self-start text-muted-foreground"
      />
      <span className="flex min-w-0 flex-1 flex-col">
        {lines.map((item, index) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: questions are positional in one answer.
            key={index}
            className={`flex min-w-0 gap-2 ${shown ? "flex-wrap" : ""}`}
          >
            <span
              className={`font-medium text-muted-foreground ${shown ? "break-words" : "max-w-[60%] shrink-0 truncate"}`}
            >
              {item.label}
            </span>
            <span className="sr-only">: </span>
            <span
              className={`min-w-0 flex-1 text-foreground/85 ${shown ? "whitespace-pre-wrap break-words" : "truncate"}`}
            >
              {item.text}
            </span>
          </span>
        ))}
      </span>
      {row.clipped && (
        <span className="shrink-0 text-xs text-muted-foreground">
          Content clipped
        </span>
      )}
      {long && (
        <ChevronDown
          aria-hidden="true"
          className={`mt-px size-3.5 shrink-0 self-start text-muted-foreground transition-transform duration-150 ${open ? "rotate-180" : ""}`}
        />
      )}
    </>
  );
  const line =
    "flex min-h-8 w-full min-w-0 items-start gap-2 rounded-xl border border-border/70 px-3 py-1.5 text-left text-ui-13 leading-5";
  return (
    <div
      ref={root}
      className="min-w-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-reading-key={block.key}
      data-native-entry={row.id}
      data-native-answer={questionId}
      data-testid="coding-question-answer"
      tabIndex={-1}
    >
      {long ? (
        <button
          type="button"
          aria-expanded={open}
          data-reading-control={`${block.key}:answer`}
          onClick={toggle}
          title={open ? undefined : text}
          className={`${line} transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11`}
        >
          {content}
        </button>
      ) : (
        <p className={line}>{content}</p>
      )}
    </div>
  );
}

function SemanticBlock({
  block,
}: {
  block: Extract<TranscriptBlock, { kind: "semantic" }>;
}) {
  const tool = block.row.tool;
  return (
    <div className="min-w-0 space-y-1" data-reading-key={block.key}>
      {tool?.output && (
        <div
          className="max-h-80 min-w-0 overflow-auto overscroll-contain rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Public semantic output is height-bounded and keyboard scrollable.
          tabIndex={0}
          onKeyDown={boundedContentKeyDown}
          data-reading-control="semantic-output"
          aria-label={
            tool.semantic_content === "answer_markdown"
              ? "Tool answer"
              : "Tool report"
          }
        >
          <MarkdownPreview markdown={tool.output} className={prose} />
        </div>
      )}
      <ToolReport row={block.row} itemKey={block.key} rail={false} />
    </div>
  );
}

/** A slot that reveals once when its row arrives: height, then connector,
 * then content (see `.coding-arrive` in index.css). */
function Arriving({
  arrival,
  predecessor,
  className = "",
  children,
  ...rest
}: {
  arrival: number | null;
  predecessor?: boolean;
  className?: string;
  children: React.ReactNode;
} & React.HTMLAttributes<HTMLDivElement>) {
  const delay = useLatched(arrival);
  return (
    <div
      {...rest}
      className={
        `${className} ${delay === null ? "" : "coding-arrive"}`.trim() ||
        undefined
      }
      data-predecessor={delay !== null && predecessor ? "" : undefined}
      style={
        delay === null
          ? undefined
          : ({ "--arrive-delay": `${delay}ms` } as React.CSSProperties)
      }
    >
      {children}
    </div>
  );
}

/** Consecutive thinking and tool calls: one titled tree, open while it streams. */
function ActivityBlock({
  block,
  run,
}: {
  block: Extract<TranscriptBlock, { kind: "activity" }>;
  run: CodingRun | null;
}) {
  const groupElement = useRef<HTMLDivElement>(null);
  const rows = useId();
  const [revealing, setRevealing] = useState(false);
  const [open, toggle] = useDisclosure(block.key, block.live || revealing);
  const arrivals = useArrivals(
    block.items.map((item) => ({ key: item.key, tool: item.kind === "tool" })),
    block.live && !block.agents,
  );
  const tools = block.items.filter((item) => item.kind === "tool");
  const lastTool = tools.at(-1)?.key;
  const thinking = block.items.some((item) => item.kind === "reasoning" && item.live);
  const [showThinking, toggleThinking, choice] = useDisclosure(`${block.key}:thinking`, thinking);
  const thoughtId = (index: number) => `${rows}-thought-${index}`;
  // A fast tool can finish within the connector's stagger delay. Let its
  // actual reveal finish before the automatic fold. Explicit folds still win.
  useLayoutEffect(() => {
    const reveals = groupElement.current?.getAnimations({ subtree: true }).filter(
      (animation) => "animationName" in animation && animation.animationName === "coding-rail-draw",
    ) ?? [];
    setRevealing(reveals.length > 0);
    if (!reveals.length) return;
    let disposed = false;
    void Promise.allSettled(reveals.map((animation) => animation.finished)).then(() => {
      if (!disposed) setRevealing(false);
    });
    return () => { disposed = true; };
  }, [lastTool]);
  if (block.agents) return <AgentsCard block={block} run={run} />;
  const { summary } = block;
  const mixed = tools.length > 0 && tools.length < block.items.length;
  // Only one label moves. While open it belongs to the active step.
  const highlight = open && block.live && !thinking && !summary.command
    ? tools.find((item) => item.row.tool?.status === "running")
    : undefined;
  const thinkingActive = open && mixed && thinking;
  return (
    <div
      className="min-w-0"
      data-reading-key={block.key}
      ref={groupElement}
      data-testid="coding-activity-group"
      data-live={block.live || undefined}
    >
      <Arriving arrival={arrivals.group ? 0 : null} className="flex min-w-0 items-center">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={rows}
          data-reading-control={`activity:${block.key}`}
          data-row-content=""
          onClick={toggle}
          className="flex h-6.5 min-w-0 max-w-full items-center gap-1.5 rounded-md pr-2 text-left text-ui-13 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {/* Centered on the rows' trunk (12.5px). */}
          <span className="flex w-6.25 shrink-0 justify-center">
            <ChevronDown
              className={`size-3.5 transition-transform duration-150 ${open ? "" : "-rotate-90"}`}
              aria-hidden="true"
            />
          </span>
          <span
            className={`min-w-0 truncate ${block.live && !highlight && !thinkingActive ? "coding-shimmer" : ""}`}
          >
            {summary.text}
            {summary.command && (
              <>
                {" "}
                <span className="font-mono text-ui-12 text-foreground">
                  {summary.command}
                </span>
                {summary.failed > 0 && " · Failed"}
              </>
            )}
            {summary.heldBack && (
              <>
                {summary.text && " · "}
                <Lock
                  className="mr-1.5 inline size-3.25 align-[-2px]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                {summary.heldBack}
              </>
            )}
          </span>
        </button>
        {mixed && open && (
          <span className="flex shrink-0 items-center gap-2 text-ui-13 text-muted-foreground">
            <span aria-hidden="true">·</span>
            <button
              type="button"
              aria-expanded={showThinking}
              aria-controls={block.items.flatMap((item, index) =>
                item.kind === "reasoning" ? [thoughtId(index)] : [],
              ).join(" ")}
              data-reading-control={`reasoning:${block.key}`}
              onClick={toggleThinking}
              className="flex h-6.5 items-center gap-1 rounded-md transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className={thinkingActive ? "coding-shimmer" : undefined}>
                {thinking ? "Thinking" : "Thought process"}
              </span>
              <ChevronDown
                className={`size-3.5 transition-transform duration-150 ${showThinking ? "" : "-rotate-90"}`}
                aria-hidden="true"
              />
            </button>
          </span>
        )}
      </Arriving>
      <Fold open={open} id={rows} className="min-w-0">
        {() => {
          if (summary.command) return (
            <div data-reading-key={block.items[0].key}>
              <CommandOutput row={block.items[0].row} />
            </div>
          );
          // One switch for all thinking, but keep the text at its original
          // position between calls. By default only the live step is open.
          let toolIndex = 0;
          return block.items.map((item, index) => {
            if (item.kind === "reasoning") {
              const previous = block.items[index - 1];
              const slot = previous?.kind === "reasoning"
                ? item.key : `reasoning:${previous?.key ?? block.key}`;
              return (
                <div key={slot} data-reading-key={item.key}>
                  <ReasoningReport
                    id={thoughtId(index)}
                    row={item.row}
                    live={item.live}
                    open={!mixed || (choice ?? item.live)}
                    rail={mixed && tools[toolIndex] !== undefined}
                  />
                </div>
              );
            }
            const next = tools[++toolIndex];
            return (
              <Arriving
                key={item.key}
                arrival={arrivals.rows.get(item.key) ?? null}
                predecessor={toolIndex > 1}
                data-reading-key={item.key}
              >
                <ToolReport
                  row={item.row}
                  itemKey={item.key}
                  summary={summary.text}
                  highlight={item === highlight}
                  last={!next}
                  continuation={next ? (arrivals.rows.get(next.key) ?? null) : null}
                />
              </Arriving>
            );
          });
        }}
      </Fold>
    </div>
  );
}

const BlockView = memo(function BlockView({
  block,
  run,
  actions,
  latest,
}: {
  block: TranscriptBlock;
  run: CodingRun | null;
  actions?: React.ReactNode;
  latest: boolean;
}) {
  switch (block.kind) {
    case "user":
      return <UserBlock block={block} />;
    case "prose":
      return <ProseBlock block={block} actions={actions} latest={latest} />;
    case "answer":
      return <AnswerBlock block={block} />;
    case "semantic":
      return <SemanticBlock block={block} />;
    case "activity":
      return <ActivityBlock block={block} run={run} />;
    case "child":
      return <AgentsCard block={block} run={run} />;
    case "plan":
      return (
        <div className="min-w-0" data-reading-key={block.key}>
          <PlanCard
            plan={block.plan}
            version={null}
            slot={block.key}
            superseded={block.superseded}
            actions={actions}
          />
        </div>
      );
    case "content_ref":
      return (
        <div data-reading-key={block.key}>
          <EntryContentStatus row={block.row} />
        </div>
      );
    case "goal":
      return <GoalEventRow block={block} />;
    case "notice":
      return <NoticeBlock block={block} />;
  }
});

/** Blocks keyed by native presentation identity, never by list index. */
export function TranscriptBlocks({
  blocks,
  run,
  currentPlan,
  turnActions,
  pendingPrompt = false,
  ending = null,
}: {
  blocks: readonly TranscriptBlock[];
  /** The chat's run, for live subagents and their pending requests. */
  run: CodingRun | null;
  currentPlan?: NativePlan | null;
  /** Actions under the latest finished reply or plan only. */
  turnActions?: React.ReactNode;
  pendingPrompt?: boolean;
  /** How the turns shown ended, for a notice a turn leaves when it ends early. */
  ending?: RunEnd;
}) {
  // The native current plan reads in its proposal's slot. Its latest revision
  // block is that slot unless the native text differs (a revision not yet saved).
  let currentKey: string | undefined;
  let latestTurn: string | undefined;
  let latestMessage: TranscriptBlock | undefined;
  for (const block of blocks) {
    if (block.kind === "user" || block.kind === "prose" || block.kind === "plan" || block.kind === "answer") {
      latestMessage = block;
    }
    if (block.kind === "plan" && currentPlan && block.plan.id === currentPlan.id)
      currentKey =
        !block.superseded && samePlanContent(block.plan, currentPlan)
          ? block.key
          : undefined;
    if ((block.kind === "prose" && block.turnEnd) || block.kind === "plan")
      latestTurn = block.key;
  }
  useArrivalBaseline(blocks.length > 0);
  const tailPlan = currentPlan && !currentKey ? currentPlan : null;
  const latestReply =
    turnActions && !pendingPrompt && !tailPlan && !ending?.native?.active_request &&
    latestMessage?.kind === "prose" && latestMessage.turnEnd ? latestMessage : null;
  const last = blocks.at(-1);
  const tail = isReplyReasoning(last, blocks.at(-2)) ? blocks.at(-2) : last;
  const actionsAt = (key: string) => {
    if (!turnActions || key !== latestTurn || tailPlan) return undefined;
    if (pendingPrompt || tail?.kind !== "prose" || tail.key !== key || !tail.row.entry_id || !ending?.native)
      return turnActions;
    return (
      <>
        {turnActions}
        <LatestResponseTiming native={ending.native} row={tail.row} />
      </>
    );
  };
  return (
    <RunEnding.Provider value={ending}>
      {blocks.map((block) => currentPlan && block.key === currentKey ? (
        <div key={block.key} className="min-w-0" data-reading-key={block.key}>
          <PlanCard
            plan={currentPlan}
            version={currentPlan.version ?? null}
            slot={block.key}
            current
            actions={actionsAt(block.key)}
          />
        </div>
      ) : (
        <BlockView
          key={block.key}
          block={block}
          run={run}
          latest={block === latestReply}
          actions={actionsAt(block.key)}
        />
      ))}
      {tailPlan && (
        <div key={tailPlan.id} className="min-w-0">
          <PlanCard plan={tailPlan} version={tailPlan.version ?? null} current actions={turnActions} />
        </div>
      )}
    </RunEnding.Provider>
  );
}

/** The request is running; shown while nothing streams at the tail. Its time
 * counts from the request's own start, as the status card's does, and is left
 * out when that start is unknown. */
export function WorkingLine({
  hidden,
  startedAt,
}: { hidden: boolean; startedAt: number | null }) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (hidden) {
      setNow(null);
      return;
    }
    // Checkpoint and completion events can land a few frames apart. Don't
    // insert a temporary row between the last token and the settled reply.
    const reveal = setTimeout(() => setNow(Date.now()), 200);
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearTimeout(reveal);
      clearInterval(timer);
    };
  }, [hidden]);
  if (hidden || now === null) return null;
  return (
    <div
      className="flex h-6 items-center gap-2 text-ui-13 text-muted-foreground"
      data-testid="coding-working"
    >
      <span className="flex gap-[3px]" aria-hidden="true">
        {[0, 1, 2].map((dot) => (
          <span
            key={dot}
            className="size-1 animate-pulse rounded-full bg-muted-foreground"
            style={{ animationDelay: `${dot * 200}ms` }}
          />
        ))}
      </span>
      <span>Working…</span>
      {startedAt !== null && (
        <span className="text-ui-12 text-muted-foreground/80 tabular-nums">
          {duration(Math.max(0, now - startedAt))}
        </span>
      )}
    </div>
  );
}
