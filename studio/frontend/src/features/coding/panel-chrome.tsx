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
import { ContextUsageBar, useChatPreferencesStore } from "@/features/chat";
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
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { activityCalls, changedPaths, panelActivity, sourceUrls } from "./activity-model";
import { codingModelApi } from "./api";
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
  const state = useRunState(run);
  const usage = toContextUsage(state?.native?.usage);
  const visible = useChatPreferencesStore((s) => s.showContextWindowUsage);
  if (!visible || !usage) return null;
  return (
    <ContextUsageBar
      used={usage.used}
      total={usage.window}
      estimated={usage.estimated}
      className="@max-[480px]:max-w-(--compact)"
      limitAdvice="none"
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
