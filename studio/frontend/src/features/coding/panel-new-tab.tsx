// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import {
  NEW_TAB_ACTIONS,
  NEW_TAB_BAR,
  NEW_TAB_CONTENT,
  NEW_TAB_INPUT,
  NEW_TAB_RESULTS,
  NewTabSearchIcon,
  NewTabToggle,
  PanelSuggestion,
  nextSuggestion,
} from "@/features/browser/new-tab-controls";
import { useT } from "@/i18n";
import { useSettingsDialogStore } from "@/features/settings/stores/settings-dialog-store";
import { ChevronDownStandardIcon, ChevronUpStandardIcon } from "@/lib/chevron-icons";
import { FilterHorizontalCircleIcon } from "@/lib/hugeicons-derived";
import {
  grantLocalOrigin,
  useNativeBrowser,
} from "@/features/browser/native-support";
import { isLoopbackUrl } from "@/features/browser/address";
import { useBrowserStore } from "@/features/browser/store";
import { createOpenTilesStore } from "@/features/browser/open-tiles-store";
import {
  type LauncherTile,
  TileLaunchers,
} from "@/features/browser/surface-tab";
import {
  BotIcon,
  CheckListIcon,
  FileEmpty02Icon,
  FolderLibraryIcon,
  Layers01Icon,
  PlusMinusSquare01Icon,
  InternetIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import {
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { panelActivity } from "./activity-model";
import { typedAddress } from "./browser-address";
import { childDescription } from "./child-types";
import type { PanelHost, PanelTarget, RecentTab } from "./panel-controller";
import { useCodingPanelPrefs } from "./panel-prefs";
import { projectFilesApi } from "./project-files-api";
import { useCodingRunSettings } from "./run-settings-state";

const panelIcons = {
  runSettings: FilterHorizontalCircleIcon,
  plan: CheckListIcon,
  activity: Layers01Icon,
  files: FolderLibraryIcon,
  changes: PlusMinusSquare01Icon,
  agents: BotIcon,
  browser: InternetIcon,
};

type TileId = keyof typeof panelIcons;

export function tabIcon(kind: RecentTab["tab"]["kind"]) {
  if (kind === "file") return panelIcons.files;
  if (kind === "agent") return panelIcons.agents;
  return panelIcons[kind];
}

const TILE_ORDER: readonly TileId[] = [
  "runSettings",
  "files",
  "changes",
  "agents",
  "browser",
  "plan",
  "activity",
];

/** On the grid even before the chat has anything for them, greyed with why. */
const ALWAYS_SHOWN: readonly TileId[] = ["files", "changes", "agents"];

/** Its own order and pins: Code's views aren't Chat's. */
const useCodingOpenTiles = createOpenTilesStore<TileId>(
  "unsloth_coding_panel_open_tiles_v2",
  TILE_ORDER,
);

/** Every view the panel can open, greyed with a reason while the chat has nothing for it. */
export function useCodingTiles(host: PanelHost): LauncherTile<TileId>[] {
  const t = useT();
  const setSettingsOpen = useCodingRunSettings((state) => state.hosts ? state.setOpen : null);
  const run = host.run;
  const state = useSyncExternalStore(
    run?.subscribe ?? (() => () => {}),
    run?.getSnapshot ?? (() => null),
  );
  const { hasPlan, hasActivity } = panelActivity(state, host.children?.getSnapshot().attempts);
  const opener = (target: PanelTarget, available: boolean) =>
    available ? () => host.panel.open(target) : null;
  const tile = (
    id: TileId,
    label: string,
    open: (() => void) | null,
    detail: string,
    empty = detail,
    shortcut?: LauncherTile["shortcut"],
  ): LauncherTile<TileId> => ({
    id,
    icon: panelIcons[id],
    running: id === "activity" ? host.activityRunning : id === "agents" && host.agentsRunning,
    label,
    open,
    hint: open ? detail : empty,
    shortcut,
  });
  const tiles = [
    tile(
      "runSettings",
      t("browser.surfaces.runSettings"),
      setSettingsOpen && (() => {
        const panel = useBrowserStore.getState();
        if (panel.fullView) panel.closePanel();
        setSettingsOpen(true);
      }),
      t("browser.surfaces.runSettingsDescription"),
    ),
    tile(
      "plan",
      "Plan",
      opener({ kind: "plan" }, hasPlan),
      "The current plan",
      "No plan in this chat yet",
      "openSidePanelPlan",
    ),
    tile(
      "activity",
      "Activity",
      opener({ kind: "activity" }, Boolean(run) && hasActivity),
      "Tool calls, subagents and progress",
      "Nothing has run in this chat yet",
      "openSidePanelActivity",
    ),
    tile(
      "files",
      "Files",
      opener({ kind: "file" }, Boolean(host.files)),
      "Browse and read",
      "Open a project folder to browse its files",
      "openSidePanelFiles",
    ),
    tile(
      "changes",
      "Changes",
      opener({ kind: "changes" }, Boolean(host.git)),
      "Review and commit",
      "Git review isn't available for this project",
      "openSidePanelChanges",
    ),
    tile(
      "agents",
      "Agents",
      opener({ kind: "agents" }, !host.agentsHint),
      "Subagents and runs",
      host.agentsHint ?? undefined,
    ),
    tile(
      "browser",
      "Browser",
      opener({ kind: "browser" }, true),
      "Pages, dev servers",
      "",
    ),
  ];
  return TILE_ORDER.flatMap((id) => tiles.filter((item) => item.id === id));
}

const RECENT_PAGE = 4;

function recentDetail({ tab }: RecentTab): string | null {
  if (tab.kind === "file")
    return tab.path?.split("/").slice(0, -1).join("/") || null;
  if (tab.kind === "agent") return "Subagent";
  return null;
}

const SECTION_LABEL = "text-ui-14 text-muted-foreground";

function GoToField({ host, tabId }: { host: PanelHost; tabId: string }) {
  const input = useRef<HTMLInputElement>(null);
  const focusSequence = useBrowserStore((state) => state.focusAddressSequence);
  useEffect(() => {
    if (focusSequence && useBrowserStore.getState().activeTabId === tabId)
      input.current?.focus({ preventScroll: true });
  }, [focusSequence, tabId]);
  const [query, setQuery] = useState("");
  const [focused, setFocused] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const listId = useId();
  const [results, setResults] = useState<{ root: string; query: string; files: string[] }>();
  const root = host.files?.root ?? null;
  // An old response must never be selectable while the new query is pending.
  const files = results?.root === root && results?.query === query ? results.files : [];
  useEffect(() => {
    setResults(undefined);
    if (!root || !query.trim()) return;
    const abort = new AbortController();
    projectFilesApi
      .search(root, query.trim(), false, abort.signal)
      .then((page) => {
        if (abort.signal.aborted) return;
        setResults({
          root,
          query,
          files: page.entries
            .filter((entry) => entry.kind === "file")
            .slice(0, 6)
            .map((entry) => entry.path),
        });
      })
      .catch(() => {});
    return () => abort.abort();
  }, [root, query]);
  const needle = query.trim().toLowerCase();
  const agents = needle
    ? (host.children?.getSnapshot().attempts ?? [])
        .filter((child) =>
          `${child.presentation?.agent ?? ""} ${childDescription(child)}`
            .toLowerCase()
            .includes(needle),
        )
        .slice(0, 4)
    : [];
  function choose(target: PanelTarget) {
    if (target.kind !== "browser" || !target.url)
      return host.panel.open(target);
    const url = target.url;
    const go = () => useBrowserStore.getState().navigate(tabId, { url });
    // Only a typed local address grants access. Links in a transcript never do.
    if (useNativeBrowser.getState().enabled && isLoopbackUrl(url))
      void grantLocalOrigin(tabId, url).then(go, go);
    else go();
  }
  const typed = typedAddress(query);
  const page = typed && {
    key: "url",
    label: typed.url,
    icon: panelIcons.browser,
    target: { kind: "browser", url: typed.url } as const,
  };
  const matches: {
    key: string;
    label: string;
    icon: IconSvgElement;
    target: PanelTarget;
  }[] = [
    ...(page && typed.sure ? [page] : []),
    ...agents.map((child) => ({
      key: `agent:${child.handle}:${child.attempt}`,
      label: childDescription(child),
      icon: panelIcons.agents,
      target: {
        kind: "agent",
        child: { handle: child.handle, attempt: child.attempt },
      } as const,
    })),
    ...files.map((path) => ({
      key: `file:${path}`,
      label: path,
      icon: FileEmpty02Icon,
      target: { kind: "file", path } as const,
    })),
    ...(page && !typed.sure ? [page] : []),
  ];
  const open = focused && matches.length > 0;
  const index = matches.findIndex((match) => match.key === picked);
  return (
    <div className="relative w-full">
      <div className={NEW_TAB_BAR}>
        <NewTabSearchIcon />
        <input
          ref={input}
          aria-label="Open in panel"
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && index >= 0 ? `${listId}-${index}` : undefined}
          placeholder={
            host.files
              ? "Search files or enter a URL"
              : "Search agents or enter a URL"
          }
          value={query}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            setPicked(null);
          }}
          onChange={(event) => {
            setQuery(event.target.value);
            setPicked(null);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            const key = event.key;
            if (key === "Escape") {
              setQuery("");
              event.currentTarget.blur();
            } else if (open && (key === "ArrowDown" || key === "ArrowUp")) {
              event.preventDefault();
              setPicked(matches[nextSuggestion(index, key, matches.length)]?.key ?? null);
            } else if (open && key === "Enter") {
              event.preventDefault();
              choose(matches[Math.max(0, index)].target);
            }
          }}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className={NEW_TAB_INPUT}
        />
      </div>
      {open && (
        <div className={NEW_TAB_RESULTS}>
          <div id={listId} role="listbox" aria-label="Matches" className="flex flex-col gap-px">
            {matches.map(({ key, label, icon, target }, at) => (
              <PanelSuggestion
                key={key}
                id={`${listId}-${at}`}
                selected={at === index}
                onPick={() => setPicked(key)}
                onRun={() => choose(target)}
              >
                <HugeiconsIcon
                  icon={icon}
                  className="size-3.5 shrink-0 text-muted-foreground"
                  strokeWidth={1.75}
                  aria-hidden={true}
                />
                <span className="min-w-0 truncate pb-px" title={label}>{label}</span>
              </PanelSuggestion>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Recents({ host }: { host: PanelHost }) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(host.recent.length / RECENT_PAGE);
  const shownPage = Math.min(page, Math.max(pages - 1, 0));
  const shown = host.recent.slice(
    shownPage * RECENT_PAGE,
    (shownPage + 1) * RECENT_PAGE,
  );
  const pager =
    "grid size-8 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
  return (
    <section className="flex flex-col gap-2.5" aria-label="Recent">
      <div className="flex h-8 items-center justify-between ps-1">
        <h2 className={SECTION_LABEL}>Recents</h2>
        {pages > 1 && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label="Newer"
              className={pager}
              disabled={shownPage === 0}
              onClick={() => setPage(shownPage - 1)}
            >
              <HugeiconsIcon icon={ChevronUpStandardIcon} className="size-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              aria-label="Older"
              className={pager}
              disabled={shownPage >= pages - 1}
              onClick={() => setPage(shownPage + 1)}
            >
              <HugeiconsIcon icon={ChevronDownStandardIcon} className="size-4" strokeWidth={1.75} />
            </button>
          </div>
        )}
      </div>
      <div className="flex flex-col gap-1">
        {shown.map((item) => {
          const detail = recentDetail(item);
          return (
            <button
              key={item.id}
              type="button"
              title={detail ?? item.title}
              className="flex min-w-0 cursor-pointer items-center gap-4 rounded-md px-3 py-3 text-start transition-colors hover:bg-[color-mix(in_oklab,var(--foreground)_calc(4%*var(--contrast-wash-gain,1)),transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => host.panel.open(item.tab)}
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_oklab,var(--foreground)_calc(6%*var(--contrast-wash-gain,1)),transparent)] text-muted-foreground">
                <HugeiconsIcon
                  icon={tabIcon(item.tab.kind)}
                  className="size-5"
                  strokeWidth={1.75}
                  aria-hidden={true}
                />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui-15 text-foreground">
                  {item.title}
                </span>
                {detail && (
                  <span className="block truncate text-ui-13 text-muted-foreground">
                    {detail}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

export function CodingNewTab({
  host,
  tabId,
}: { host: PanelHost; tabId: string }): ReactNode {
  const t = useT();
  const openAgents = useCodingPanelPrefs((prefs) => prefs.openAgentsOnStart);
  const setOpenAgents = useCodingPanelPrefs(
    (prefs) => prefs.setOpenAgentsOnStart,
  );
  const tiles = useCodingTiles(host);
  return (
    <div
      className="@container/browser min-h-0 flex-1 overflow-y-auto"
      data-testid="coding-panel-new-tab"
    >
      <div className={`${NEW_TAB_CONTENT} pt-8`}>
        <div className={NEW_TAB_ACTIONS}>
          <GoToField host={host} tabId={tabId} />
          <TileLaunchers
            title={t("browser.surfaces.open")}
            tiles={tiles.map((tile) => ({ ...tile, run: tile.open }))}
            tabId={tabId}
            store={useCodingOpenTiles}
            keepShown={ALWAYS_SHOWN}
          />
        </div>
        {host.recent.length > 0 && <Recents host={host} />}
        {host.agentsHint ? (
          <div className="flex flex-col items-start gap-2 text-sm text-muted-foreground">
            <p>{host.agentsHint}</p>
            <button
              type="button"
              className="cursor-pointer font-medium text-foreground underline-offset-4 hover:underline"
              onClick={() => useSettingsDialogStore.getState().openDialog("coding-models")}
            >
              {t("settings.codingAgent.profile.open")}
            </button>
          </div>
        ) : (
          <NewTabToggle
            icon={BotIcon}
            title={t("settings.codingAgent.profile.autoOpen")}
            description={t("settings.codingAgent.profile.autoOpenHint")}
            checked={openAgents}
            onCheckedChange={setOpenAgents}
          />
        )}
      </div>
    </div>
  );
}
