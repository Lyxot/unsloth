// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import { MarkdownPreview } from "@/components/markdown/markdown-preview";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Check,
  Info,
  LoaderCircle,
  MoreHorizontal,
  X,
} from "lucide-react";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  type ChildAttempt,
  childKey,
  sameChild,
  terminalChild,
} from "./child-types";
import type { ChildView } from "./child-view";
import { duration, tokenCount } from "./format";
import { HistoryEdge } from "./history-edge";
import { type HistoryScroll, createHistoryScroll } from "./history-scroll";
import { modelChipName, routeOrigin, useCodingTargets } from "./model-targets";
import { type PanelView, useCodingPanel } from "./panel-controller";
import type { CodingRun } from "./run-session";
import { chatName } from "./session";
import { codingSession } from "./shared-session";
import {
  agentInput,
  agentLine,
  agentTitle,
  canDirect,
  endLine,
  statusWords,
} from "./subagent";
import { useChildState, useElapsed, usePendingRequests } from "./subagent-card";
import { DisclosureMemory } from "./tool-report";
import { TranscriptBlocks } from "./transcript";
import {
  type TranscriptBlock,
  createTranscriptProjection,
} from "./transcript-model";
import {
  type TranscriptReader,
  createTranscriptReader,
} from "./transcript-reader";
import type { CodingConversation } from "./types";
import { Chip, IconButton, PillButton, StatusIcon } from "./ui";
import { type Subagent, toSubagents } from "./workspace-model";

const failed = new Set(["failed", "deadline", "interrupted"]);
const errorText = (reason: unknown) =>
  reason instanceof Error ? reason.message : "Couldn't reach this agent.";

/** The agent's inputs between runs of its own transcript blocks. */
type InputBlock = Extract<TranscriptBlock, { kind: "user" }>;
function segments(blocks: readonly TranscriptBlock[]) {
  const parts: (InputBlock | TranscriptBlock[])[] = [];
  for (const block of blocks) {
    if (block.kind === "user") parts.push(block);
    else if (Array.isArray(parts.at(-1)))
      (parts.at(-1) as TranscriptBlock[]).push(block);
    else parts.push([block]);
  }
  return parts;
}

function AgentInputView({
  block,
  first,
}: { block: InputBlock; first: boolean }) {
  const input = agentInput(block.row.text ?? "");
  const [full, setFull] = useState(false);
  const label =
    input.from === "you"
      ? "Your message"
      : input.kind === "task"
        ? "Task from parent"
        : "Message from parent";
  const showFull = input.from === "parent" && input.full !== null && full;
  return (
    <section
      aria-label={label}
      data-reading-key={block.key}
      className={`flex min-w-0 flex-col gap-2 ${first ? "" : "pt-2"}`}
    >
      <h3 className="font-heading text-ui-12 font-medium text-muted-foreground">
        {label}
      </h3>
      <div className="min-w-0 rounded-xl bg-panel-input-surface px-3.5 py-2.75 dark:bg-card">
        {showFull ? (
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words font-sans text-ui-13 leading-5 text-muted-foreground">
            {input.full}
          </pre>
        ) : (
          <MarkdownPreview
            markdown={input.text}
            className="max-h-none overflow-visible rounded-none border-0 bg-transparent p-0 text-ui-13p5 leading-ui-21 text-foreground"
          />
        )}
      </div>
      {input.from === "parent" && input.full !== null && (
        <button
          type="button"
          aria-expanded={full}
          onClick={() => setFull(!full)}
          className="self-start rounded-md font-heading text-ui-12 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {full ? "Show the task only" : "Show the whole brief"}
        </button>
      )}
    </section>
  );
}

function StatusChip({
  agent,
  status,
  connected,
}: { agent: Subagent; status: ChildAttempt["status"]; connected: boolean }) {
  const live = agent.status === "running" || agent.status === "waiting";
  const elapsed = useElapsed(agent.elapsedMs, live && connected);
  const words =
    !connected && live ? "Disconnected" : statusWords(agent, status);
  const icon =
    agent.status === "waiting" ? (
      <StatusIcon kind="waiting" />
    ) : live ? (
      <LoaderCircle className="animate-spin" strokeWidth={2.5} />
    ) : agent.status === "done" && status === "completed" ? (
      <Check strokeWidth={2.5} />
    ) : failed.has(status) || status === "stopped" ? (
      <X strokeWidth={2.5} />
    ) : undefined;
  return (
    <Chip variant="meta" icon={icon}>
      <output aria-live="polite">
        {elapsed === null ? words : `${words} · ${duration(elapsed)}`}
      </output>
    </Chip>
  );
}

function MoreActions({
  child,
  attempts,
}: { child: ChildAttempt; attempts: ChildAttempt[] }) {
  const panel = useCodingPanel();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label="More agent actions">
          <MoreHorizontal strokeWidth={2} />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="unsloth-plus-menu">
        {attempts
          .filter((item) => !sameChild(item, child))
          .map((item) => (
            <DropdownMenuItem
              key={childKey(item)}
              onSelect={() => panel.open({ kind: "agent", child: item })}
            >
              Show attempt {item.attempt}
            </DropdownMenuItem>
          ))}
        <DropdownMenuItem onSelect={() => panel.open({ kind: "agents" })}>
          All agents in this chat
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Messages exactly this attempt; the harness tells the child it came from the person. */
function AgentComposer({
  agent,
  send,
}: { agent: Subagent; send: (text: string) => Promise<void> }) {
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<"idle" | "sending" | "queued">("idle");
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!text.trim() || phase === "sending") return;
    setPhase("sending");
    setError(null);
    try {
      await send(text);
      setText("");
      setPhase("queued");
    } catch (reason) {
      setError(errorText(reason));
      setPhase("idle");
    }
  };
  return (
    <form
      className="shrink-0 px-3 pb-3.5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex h-11.5 items-center gap-2 rounded-2xl bg-panel-input-surface pr-1.75 pl-4 focus-within:ring-2 focus-within:ring-ring dark:bg-card">
        <input
          aria-label={`Message ${agent.name}`}
          placeholder={`Message ${agent.name}…`}
          value={text}
          readOnly={phase === "sending"}
          onChange={(event) => {
            setText(event.target.value);
            if (phase === "queued") setPhase("idle");
          }}
          className="min-w-0 flex-1 bg-transparent text-ui-14 text-foreground outline-none placeholder:text-muted-foreground"
        />
        <button
          type="submit"
          aria-label="Send to agent"
          disabled={!text.trim() || phase === "sending"}
          className="grid size-8 shrink-0 place-items-center rounded-full bg-accent text-foreground transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          {phase === "sending" ? (
            <LoaderCircle
              className="size-3.75 animate-spin"
              aria-hidden="true"
            />
          ) : (
            <ArrowUp className="size-3.75" strokeWidth={2} aria-hidden="true" />
          )}
        </button>
      </div>
      <p
        role={error ? "alert" : "status"}
        className={`px-1.5 pt-1.75 font-heading text-ui-11p5 ${error ? "text-coding-red-text" : "text-muted-foreground"}`}
      >
        {error ??
          (phase === "queued"
            ? `Message queued for ${agent.name}.`
            : "Goes to this agent only. The parent sees its final report.")}
      </p>
    </form>
  );
}

/** The agent's model by its catalog name, as the composer shows it; hidden until the catalog names it. */
function ModelChip({
  conversationId,
  route,
}: {
  conversationId: string | null;
  route: string;
}) {
  const origin = routeOrigin(route);
  const name = modelChipName(
    useCodingTargets(conversationId, origin, origin !== null),
    origin,
  );
  return name ? <Chip variant="meta">{name}</Chip> : null;
}

function SubagentView({
  view,
  run,
  chat,
}: {
  view: ChildView;
  run: CodingRun | null;
  chat: CodingConversation | null;
}) {
  const chatTitle = useSyncExternalStore(codingSession.subscribe, () =>
    chat ? chatName(codingSession.getSnapshot(), chat) : null,
  );
  const state = useChildState(view);
  const requests = usePendingRequests(run);
  const inspection = state?.inspection ?? null;
  const child = state?.attempts.find(
    (attempt) => inspection && sameChild(attempt, inspection),
  );
  const [projection] = useState(createTranscriptProjection);
  const [disclosures] = useState(() => new Map<string, boolean>());
  const key = inspection ? childKey(inspection) : null;
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const reader = useRef<TranscriptReader | null>(null);
  const historyScroll = useRef<HistoryScroll | null>(null);
  const replacingPage = useRef<{
    key: string;
    first: string | null;
  } | null>(null);
  const [pagingKey, setPagingKey] = useState<string | null>(null);
  const paging = Boolean(inspection?.earlier && pagingKey === key);
  const [reading, setReading] = useState({ away: false, newActivity: false });
  const [stopping, setStopping] = useState<string | null>(null);
  const [error, setError] = useState<{ key: string; text: string } | null>(
    null,
  );
  useLayoutEffect(() => {
    if (!key || !viewport.current || !content.current) return;
    const controller = createTranscriptReader(
      viewport.current,
      content.current,
      (next) => {
        setReading((prior) =>
          prior.away === next.away && prior.newActivity === next.newActivity
            ? prior
            : next,
        );
      },
    );
    reader.current = controller;
    return () => {
      controller.dispose();
      reader.current = null;
    };
  }, [key]);
  useLayoutEffect(() => {
    if (!key || !viewport.current) return;
    let active = true;
    const controller = createHistoryScroll(
      viewport.current,
      () => {
        const current = view.getSnapshot();
        return {
          before: Boolean(current.inspection?.older),
          after: false,
          ready: current.connected,
          busy: Boolean(
            current.inspection?.loading || current.inspection?.loadingEarlier,
          ),
          error: Boolean(current.inspection?.error),
        };
      },
      async () => {
        replacingPage.current = {
          key,
          first: view.getSnapshot().inspection?.first ?? null,
        };
        setPagingKey(key);
        reader.current?.pause();
        await view.loadEarlier();
        if (active && !view.getSnapshot().inspection?.error) setPagingKey(null);
      },
    );
    historyScroll.current = controller;
    return () => {
      active = false;
      replacingPage.current = null;
      controller.dispose();
      historyScroll.current = null;
    };
  }, [key, view]);
  useLayoutEffect(() => {
    if (!inspection) return;
    reader.current?.activity(0, inspection.earlier);
    const replacement = replacingPage.current;
    if (
      inspection.earlier &&
      !inspection.loadingEarlier &&
      !inspection.error &&
      replacement?.key === key &&
      replacement.first !== inspection.first
    )
      reader.current?.replaceAtEnd();
    else reader.current?.restore();
    if (!inspection.loadingEarlier) replacingPage.current = null;
  }, [
    key,
    inspection?.rows,
    inspection?.earlier,
    inspection?.first,
    inspection?.loadingEarlier,
    inspection?.error,
  ]);
  if (!state || !inspection || !child || !key) return null;
  const [agent] = toSubagents([child], requests, state.attempts);
  const outcome = inspection.outcome;
  const live = !child.historical && !terminalChild(child);
  const status = outcome?.status ?? child.status;
  const direct = canDirect(agent, state.connected) && stopping !== key;
  const attempts = state.attempts.filter(
    (item) => item.handle === child.handle,
  );
  const blocks = projection.project(inspection.rows, {
    kind: "historical",
    trimmed: live,
  });
  // The retained result usually is the agent's last reply; show it once.
  const lastReply = [...inspection.rows]
    .reverse()
    .find((row) => row.kind === "assistant")
    ?.text?.trim();
  const result =
    outcome?.result && outcome.result.trim() !== lastReply
      ? outcome.result
      : null;
  const fail = (reason: unknown) => setError({ key, text: errorText(reason) });
  const stop = async () => {
    setStopping(key);
    setError(null);
    try {
      await view.stop(child);
    } catch (reason) {
      setStopping(null);
      fail(reason);
    }
  };
  let firstInput = true;
  return (
    <section
      aria-label="Subagent"
      data-testid="coding-child-inspector"
      data-child-handle={child.handle}
      data-child-attempt={child.attempt}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-coding-panel text-foreground"
    >
      <header className="flex shrink-0 flex-col gap-3 pt-4 pr-4 pb-3.5 pl-4.5 font-heading">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-8.5 shrink-0 place-items-center rounded-[10px] bg-secondary">
            <Bot
              className="size-[calc(17px*var(--ui-space-scale,1))]"
              strokeWidth={1.75}
              aria-hidden="true"
            />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h2 className="truncate text-ui-15 font-semibold">
              {agentTitle(agent)}
            </h2>
            <p className="truncate text-ui-12 text-muted-foreground">
              {chatTitle ? `Subagent of ${chatTitle}` : "Subagent"}
            </p>
          </div>
          {stopping === key && live ? (
            <output className="flex h-7 shrink-0 items-center gap-1.5 px-1 text-ui-12p5 text-muted-foreground">
              <LoaderCircle
                className="size-3 animate-spin"
                aria-hidden="true"
              />
              Stopping…
            </output>
          ) : (
            direct && (
              <PillButton variant="secondary" onClick={() => void stop()}>
                <span
                  className="size-2 rounded-[2px] bg-current"
                  aria-hidden="true"
                />
                Stop
              </PillButton>
            )
          )}
          <MoreActions child={child} attempts={attempts} />
        </div>
        <div className="flex flex-wrap gap-1.5">
          <StatusChip
            agent={agent}
            status={status}
            connected={state.connected}
          />
          {agent.model && (
            <ModelChip conversationId={chat?.id ?? null} route={agent.model} />
          )}
          {agent.readOnly && <Chip variant="meta">Read-only</Chip>}
          {agent.tokens !== null && (
            <Chip variant="meta">{tokenCount(agent.tokens)} tokens</Chip>
          )}
        </div>
        {error?.key === key && (
          <p role="alert" className="text-ui-12 text-coding-red-text">
            {error.text}
          </p>
        )}
      </header>
      <div className="relative min-h-0 flex-1">
        <div
          ref={viewport}
          className="@container/child h-full overflow-y-auto px-4.5 pt-4 pb-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          style={{ overflowAnchor: "none" }}
          data-testid="coding-child-content"
          aria-label="Subagent transcript"
          aria-busy={inspection.loading || inspection.loadingEarlier}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Reading viewport supports keyboard scrolling and retained focus.
          tabIndex={0}
        >
          <div ref={content} className="flex min-h-full flex-col gap-3.5 @max-[1px]/child:hidden">
            {inspection.error && (
              <div className="flex items-center gap-2 text-ui-12">
                <p
                  role="alert"
                  className="min-w-0 flex-1 break-words text-coding-red-text"
                >
                  {inspection.error}
                </p>
                {!paging && state.connected && (
                  <PillButton
                    variant="secondary"
                    size="sm"
                    onClick={() => void view.open(child)}
                  >
                    Retry
                  </PillButton>
                )}
              </div>
            )}
            {paging && (
              <HistoryEdge
                direction="before"
                loading={inspection.loadingEarlier}
                error={Boolean(inspection.error)}
                disabled={inspection.loadingEarlier || !state.connected}
                onRetry={() => void historyScroll.current?.retry("before")}
              />
            )}
            <DisclosureMemory value={disclosures}>
              {segments(blocks).map((part) => {
                if (Array.isArray(part))
                  return (
                    <div
                      key={part[0].key}
                      // Reply prose reads one step smaller in the narrower panel.
                      className="flex min-w-0 flex-col gap-2 [&_.leading-7]:leading-[calc(1.375rem*var(--ui-font-scale,1))] [&_.text-\[15px\]]:text-ui-14"
                    >
                      <TranscriptBlocks blocks={part} run={null} />
                    </div>
                  );
                const first = firstInput;
                firstInput = false;
                return (
                  <AgentInputView key={part.key} block={part} first={first} />
                );
              })}
            </DisclosureMemory>
            {inspection.loading && (
              <output className="flex items-center gap-2 text-ui-12 text-muted-foreground">
                <LoaderCircle
                  className="size-3 animate-spin"
                  aria-hidden="true"
                />
                Loading
              </output>
            )}
            {inspection.cut &&
              !inspection.loading &&
              !inspection.rows.length &&
              !outcome && (
                <p className="text-ui-12 text-muted-foreground">
                  No activity yet
                </p>
              )}
            {live && !inspection.earlier && (
              <div
                className="flex h-6 items-center gap-2 font-heading text-ui-13 text-muted-foreground"
                data-testid="coding-child-working"
              >
                <span className="flex gap-0.75" aria-hidden="true">
                  {[0, 1, 2].map((dot) => (
                    <span
                      key={dot}
                      className="size-1 animate-pulse rounded-full bg-muted-foreground"
                      style={{ animationDelay: `${dot * 200}ms` }}
                    />
                  ))}
                </span>
                <span className="min-w-0 truncate">
                  {agent.activity ? agentLine(agent) : "Working…"}
                </span>
              </div>
            )}
            {agent.end &&
              !(agent.end.kind === "failure" && outcome?.error) && (
                <p
                  className="flex min-w-0 gap-2 text-xs text-muted-foreground"
                  data-testid="coding-child-end"
                >
                  <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">
                    {endLine(agent.end)}
                  </span>
                </p>
              )}
            {outcome && (result || outcome.error) && (
              <section
                aria-label="Subagent result"
                className="flex min-w-0 flex-col gap-2"
              >
                <h3 className="font-heading text-ui-12 font-medium text-muted-foreground">
                  {outcome.error ? "Error" : "Final report"}
                </h3>
                {result && (
                  <MarkdownPreview
                    markdown={result}
                    className="max-h-none overflow-visible rounded-none border-0 bg-transparent p-0 text-ui-14 leading-[calc(1.375rem*var(--ui-font-scale,1))] text-foreground"
                  />
                )}
                {outcome.error && (
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[10px] border border-coding-border bg-panel-input-surface px-3 py-2.5 font-mono text-ui-12 text-coding-red-text">
                    {outcome.error}
                  </pre>
                )}
                {(outcome.result_clipped || outcome.error_clipped) && (
                  <p role="note" className="text-ui-11 text-muted-foreground">
                    Shortened to fit here.
                  </p>
                )}
              </section>
            )}
          </div>
        </div>
        {(reading.away || inspection.earlier) && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
            <IconButton
              label="Jump to latest subagent activity"
              className="pointer-events-auto border border-coding-border bg-background shadow-sm dark:bg-card"
              onClick={() => {
                setPagingKey(null);
                void view.showLatest();
                reader.current?.jump();
              }}
            >
              <ArrowDown aria-hidden="true" />
            </IconButton>
          </div>
        )}
      </div>
      {direct && (
        <AgentComposer
          key={key}
          agent={agent}
          send={(text) => view.message(child, text)}
        />
      )}
    </section>
  );
}

export const agentPanel: PanelView<"agent"> = {
  title: (tab, host) => {
    const state = host.children?.getSnapshot();
    const child = state?.attempts.find((item) => sameChild(item, tab.child));
    if (!child || !host.children) return "Agent";
    const retried = state?.tabs.some(
      (other) =>
        other.handle === child.handle && other.attempt !== child.attempt,
    );
    const [agent] = toSubagents([child], [], state?.attempts);
    return agentTitle(agent) + (retried ? ` · Attempt ${child.attempt}` : "");
  },
  Body: ({ host }) =>
    host.children ? (
      <SubagentView
        view={host.children}
        run={host.run}
        chat={host.conversation}
      />
    ) : null,
};
