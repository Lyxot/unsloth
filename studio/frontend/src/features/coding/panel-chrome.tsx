// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { BrowserToggleButton } from "@/features/browser/browser-toggle";
import { useBrowserStore } from "@/features/browser/store";
import { ContextMenuItem, ContextMenuShortcut } from "@/components/ui/context-menu";
import { DropdownMenuItem, DropdownMenuShortcut } from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { ContextSummary, type ContextSummaryData } from "@/components/context-summary";
import { ContextUsageBar, type RenderContextUsage } from "@/features/chat";
import { CHAT_MENU_TRIGGER } from "@/features/chat/components/chat-header-menu";
import {
  SummaryRow,
  SummarySection,
  SummarySections,
  SummaryViewAll,
  summaryGlyph,
} from "@/features/chat/components/chat-summary";
import { type LauncherTile, RunningDot } from "@/features/browser/surface-tab";
import { useShortcut, useShortcutLabel } from "@/features/settings/hooks/use-shortcut";
import { useT } from "@/i18n";
import type { ShortcutId } from "@/features/settings/lib/keyboard-shortcuts";
import {
  Activity01Icon,
  CheckListIcon,
  CodeIcon,
  Folder01Icon,
  GitBranchIcon,
  Globe02Icon,
  ListIcon,
  BotIcon,
  Brain03Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { activityCalls, changedPaths, panelActivity, sourceUrls } from "./activity-model";
import { codingModelApi } from "./api";
import { CodingMemory } from "./coding-memory";
import {
  type CodingConfiguration,
  type CodingProviderChoice,
  findCodingModel,
} from "./model-selection";
import {
  type PanelHost,
  useCodingPanelHost,
} from "./panel-controller";
import { useCodingTiles } from "./panel-new-tab";
import { projectName } from "./project-name";
import type { CodingRun, CodingRunState } from "./run-session";
import { canCompact, compactAction } from "./status-card";
import { todoCounts } from "./todos";
import { toContextUsage, todoList } from "./workspace-model";

const NO_RUN = () => () => {};
const NO_STATE = () => null;

function useRunState(run: CodingRun | null): CodingRunState | null {
  return useSyncExternalStore(run?.subscribe ?? NO_RUN, run?.getSnapshot ?? NO_STATE);
}

function TileShortcut({ id, tile }: { id: ShortcutId; tile: LauncherTile }) {
  useShortcut(id, () => tile.open?.(), { enabled: Boolean(tile.open) });
  return null;
}

export function PanelShortcuts({ host }: { host: PanelHost }) {
  useShortcut("toggleSidePanel", () => useBrowserStore.getState().togglePanel());
  const tiles = useCodingTiles(host);
  return (
    <>
      {tiles.map((tile) =>
        tile.shortcut ? <TileShortcut key={tile.id} id={tile.shortcut} tile={tile} /> : null,
      )}
    </>
  );
}

function MenuShortcut({ id, context }: { id: ShortcutId; context: boolean }) {
  const label = useShortcutLabel(id);
  const Shortcut = context ? ContextMenuShortcut : DropdownMenuShortcut;
  return label ? <Shortcut className="text-ui-11">{label}</Shortcut> : null;
}

export function LauncherItems({ host, context }: { host: PanelHost; context: boolean }) {
  const tiles = useCodingTiles(host).filter((tile) => tile.open && tile.id !== "browser");
  const Item = context ? ContextMenuItem : DropdownMenuItem;
  return (
    <>
      {tiles.map((tile) => (
        <Item key={tile.id} onSelect={() => tile.open?.()}>
          <HugeiconsIcon icon={tile.icon} strokeWidth={1.75} className="size-icon" />
          {tile.label}
          <RunningDot surface={tile.id} running={tile.running} />
          {tile.shortcut ? <MenuShortcut id={tile.shortcut} context={context} /> : null}
        </Item>
      ))}
    </>
  );
}

export function CodingPanelToggle() {
  const running = useCodingPanelHost()?.activityRunning;
  return <BrowserToggleButton overlaid workspaceRunning={running} />;
}

/** Context used of the model's window, as the chat header shows it. */
export function CodingContextUsage({ run }: { run: CodingRun | null }) {
  const t = useT();
  const state = useRunState(run);
  const usage = toContextUsage(state?.native?.usage);
  if (!state?.native || !run) return null;
  if (!usage) return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={CHAT_MENU_TRIGGER} aria-label={t("context.memoryTitle")}>
          <HugeiconsIcon icon={Brain03Icon} strokeWidth={1.75} className="size-icon" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="dropdown-surface w-80 max-w-[calc(100vw-1rem)]">
        <CodingMemory key={state.native.info.id} id={state.native.info.id} />
      </PopoverContent>
    </Popover>
  );
  return (
    <ContextUsageBar
      used={usage.used}
      total={usage.window}
      estimated={usage.estimated}
      className="@max-[480px]:max-w-(--compact)"
      cloud={(state.native?.running_configuration ?? state.native?.configuration)?.provider !== "studio-local"}
      limitAdvice="none"
      estimateDescription={state.native?.usage?.stale
        ? "From the previous request. Waiting for a fresh count."
        : "Includes an estimate of messages and tool results since the last count."}
      renderPanel={(renderUsage) => (
        <CodingContextPanel run={run} state={state} renderUsage={renderUsage} />
      )}
    />
  );
}

function localBreakdown(state: CodingRunState): ContextSummaryData | undefined {
  const native = state.native;
  if (!native || (native.running_configuration ?? native.configuration).provider !== "studio-local") return;
  const usage = toContextUsage(native.usage);
  const parts = native.usage?.prompt_tokens?.estimate;
  if (!parts || !usage || native.usage?.stale || usage.used <= 0) return;
  // Older runtimes only count messages in the snapshot after a reply.
  if (!parts.system && !parts.tools) return;
  const rows = [
    { key: "system", label: "System prompt", tokens: parts.system, color: "var(--color-violet-400)" },
    { key: "tools", label: "Tools", tokens: parts.tools, color: "var(--color-amber-400)" },
    { key: "messages", label: "Messages", tokens: parts.messages, color: "var(--color-sky-400)" },
    { key: "results", label: "Tool results", tokens: parts.results, color: "var(--color-teal-400)" },
    { key: "attachments", label: "Attachments", tokens: parts.attachments, color: "var(--color-indigo-400)" },
  ];
  const total = rows.reduce((sum, row) => sum + row.tokens, 0);
  if (!Number.isFinite(total) || total <= 0) return;
  // Weight the current count by the native estimates. Rounding cumulative totals keeps the sum exact.
  let seen = 0;
  let used = 0;
  const segments = rows.map((row) => {
    seen += row.tokens;
    const next = Math.round(usage.used * seen / total);
    const tokens = next - used;
    used = next;
    return { ...row, tokens };
  }).filter((row) => row.tokens > 0);
  return { used, capacity: usage.window, segments };
}

function CodingContextPanel({ run, state, renderUsage }: {
  run: CodingRun; state: CodingRunState; renderUsage: RenderContextUsage;
}) {
  const discover = canCompact(state) && !state.commands && !state.commandError;
  useEffect(() => {
    if (discover) void run.discoverCommands();
  }, [discover, run]);
  const compact = compactAction(run, state);
  const data = localBreakdown(state);
  const usage = state.native?.usage;
  const counts = !usage?.stale && usage?.last_call;
  const details = (
    <>
      {renderUsage()}
      {counts && (
        <div className="mt-2 grid gap-1 border-t border-border/40 pt-2.5 text-ui-13 tabular-nums">
          <div className="font-medium">Latest model call</div>
          {([
            ["Input tokens", counts.input_tokens],
            ["Output tokens", counts.output_tokens],
            ["Cache hits", counts.cache_read_tokens || undefined],
            ["Cache writes", counts.cache_write_tokens || undefined],
          ] as const).map(([label, value]) =>
            value != null && (
              <div key={label} className="flex justify-between gap-4">
                <span className="text-muted-foreground">{label}</span>{value.toLocaleString()}
              </div>
            ),
          )}
          <p className="text-ui-11 text-muted-foreground">These counts cover one model call, including any cached input.</p>
        </div>
      )}
    </>
  );
  return (
    <ContextSummary
      data={data}
      technicalDetails={data && details}
      beforeDetails={
        <>
          {data ? <p className="text-ui-11 text-muted-foreground">Estimated breakdown based on the latest context snapshot.</p> : details}
          <div className="flex items-center gap-3 border-t border-border/40 pt-3">
            <p className="grow text-ui-12 text-muted-foreground">Code compacts automatically to make room for replies.</p>
            {compact && <Button size="sm" variant="secondary" className="rounded-full" onClick={compact}>Compact</Button>}
          </div>
          {state.native && (
            <div className="border-t border-border/60 pt-2.5">
              <CodingMemory key={state.native.info.id} id={state.native.info.id} />
            </div>
          )}
        </>
      }
    />
  );
}

const PREVIEW_ROWS = 5;

/** The catalog's name for the chat's model, "Name · Quant" split in two; null until read. */
function useModelName(
  conversationId: string | null,
  configuration: CodingConfiguration | null,
): [string, string | null] | null {
  const [catalog, setCatalog] = useState<CodingProviderChoice[] | null>(null);
  useEffect(() => {
    if (!conversationId) return;
    const abort = new AbortController();
    codingModelApi
      .catalog(conversationId, abort.signal)
      .then(setCatalog)
      .catch(() => {});
    return () => abort.abort();
  }, [conversationId]);
  const found = catalog && findCodingModel(catalog, configuration);
  if (!found) return null;
  const [name, quant] = found.model.name.split(" · ");
  return [name || found.model.name, quant ?? null];
}

function SummaryBody({ host, close }: { host: PanelHost; close: () => void }) {
  const state = useRunState(host.run);
  const rows = state?.rows ?? [];
  const go = (run: () => void) => {
    close();
    run();
  };
  const outputs = changedPaths(rows);
  const sources = sourceUrls(rows);
  const todos = state ? todoList(state) : null;
  const running = activityCalls(rows).running;
  const { hasPlan, agents } = panelActivity(state, host.children?.getSnapshot().attempts);
  const activeCount = running.length + agents.length;
  const usage = toContextUsage(state?.native?.usage);
  const configuration = state?.native?.configuration ?? null;
  const [model, quant] = useModelName(host.conversation?.id ?? null, configuration) ?? [
    configuration?.model
      ? "Loading model…"
      : host.run
        ? "No model"
        : "Chosen when the chat starts",
    null,
  ];
  const git = host.panel.git;
  return (
    <SummarySections sections={{
      outputs: <SummarySection id="outputs" label="Outputs" empty={outputs.length ? null : "No outputs yet"}>
        {outputs.slice(0, PREVIEW_ROWS).map((path) => (
          <SummaryRow
            key={path}
            icon={summaryGlyph(CodeIcon)}
            label={path.split("/").pop() ?? path}
            meta={path.includes("/") ? path.split("/").slice(0, -1).join("/") : undefined}
            onClick={host.files ? () => go(() => host.panel.open({ kind: "file", path })) : undefined}
          />
        ))}
        {outputs.length > 0 && (host.git || host.files) ? (
          <SummaryViewAll
            label={`Show all (${outputs.length})`}
            onClick={() => go(() => host.panel.open(host.git ? { kind: "changes" } : { kind: "file" }))}
          />
        ) : null}
      </SummarySection>,
      sources: <SummarySection id="sources" label="Sources" empty={sources.length ? null : "No sources yet"}>
        {sources.slice(0, PREVIEW_ROWS).map((url) => {
          let host_ = url;
          try {
            host_ = new URL(url).host;
          } catch {}
          return (
            <SummaryRow
              key={url}
              icon={summaryGlyph(Globe02Icon)}
              label={url.replace(/^https?:\/\//, "")}
              meta={host_}
              onClick={() => go(() => host.panel.open({ kind: "browser", url }))}
            />
          );
        })}
      </SummarySection>,
      activity: <SummarySection
        id="activity"
        label="Activity"
        empty={hasPlan || activeCount ? null : "No activity yet"}
      >
        {hasPlan ? (
          <SummaryRow
            icon={summaryGlyph(CheckListIcon)}
            label="Plan"
            meta={todos?.items.length ? `${todoCounts(todos).completed} of ${todos.items.length} done` : state?.native?.plan?.name}
            onClick={() => go(() => host.panel.open({ kind: "plan" }))}
          />
        ) : null}
        {activeCount ? (
          <SummaryRow
            icon={summaryGlyph(Activity01Icon)}
            label={running[0]?.title ?? agents[0]?.name ?? "Running"}
            meta={activeCount > 1 ? `+${activeCount - 1}` : undefined}
            onClick={() => go(() => host.panel.open({ kind: "activity" }))}
          />
        ) : null}
      </SummarySection>,
      environment: <SummarySection id="environment" label="Environment">
        <SummaryRow icon={summaryGlyph(BotIcon)} label={model} meta={quant ?? undefined} />
        {configuration?.mode ? (
          <SummaryRow
            icon={summaryGlyph(CheckListIcon)}
            label="Mode"
            meta={configuration.mode === "plan" ? "Plan" : "Build"}
          />
        ) : null}
        {host.conversation?.cwd ? (
          <SummaryRow
            icon={summaryGlyph(Folder01Icon)}
            label={projectName(host.conversation.cwd)}
            meta={git?.branch ?? undefined}
            onClick={host.files ? () => go(() => host.panel.open({ kind: "file" })) : undefined}
          />
        ) : null}
        {git ? (
          <SummaryRow
            icon={summaryGlyph(GitBranchIcon)}
            label="Changes"
            meta={`+${git.additions} −${git.deletions}`}
            onClick={() => go(() => host.panel.open({ kind: "changes" }))}
          />
        ) : null}
        {usage ? (
          <SummaryRow
            icon={summaryGlyph(Activity01Icon)}
            label="Context"
            meta={`${usage.estimated ? "~" : ""}${usage.percent}%`}
          />
        ) : null}
      </SummarySection>,
    }} />
  );
}

/** The header's Summary: what the chat made, read and is doing, and what it runs on. */
export function CodingSummary() {
  const host = useCodingPanelHost();
  const [open, setOpen] = useState(false);
  if (!host) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild={true}>
        <button
          type="button"
          className={CHAT_MENU_TRIGGER}
          aria-label="Summary"
          title="Summary"
          data-chat-summary-trigger=""
        >
          <HugeiconsIcon icon={ListIcon} strokeWidth={1.75} className="size-icon" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        collisionPadding={{ top: 16, bottom: 16 }}
        aria-label="Summary"
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="chat-files-popover unsloth-plus-menu w-[calc(340px*var(--ui-space-scale,1))] max-w-[calc(100vw-1rem)] gap-0 overflow-y-auto overscroll-contain !px-[calc(14px*var(--ui-space-scale,1))] !py-[calc(16px*var(--ui-space-scale,1))] ring-0"
        style={{
          maxHeight:
            "min(calc(var(--radix-popover-content-available-height) - 8px), calc(640px * var(--ui-space-scale, 1)))",
        }}
      >
        <SummaryBody host={host} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}
