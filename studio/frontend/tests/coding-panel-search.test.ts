// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import test from "node:test";
import * as activity from "../src/features/coding/activity-model.ts";
import * as address from "../src/features/coding/browser-address.ts";
import { jsxRuntime, open, react } from "./helpers/component-view.ts";
import { loadWithStubs } from "./helpers/module-stubs.ts";

function openSearch() {
  let reject!: (reason: Error) => void;
  const pending = new Promise<never>((_, fail) => { reject = fail; });
  const shared = {
    react,
    "react/jsx-runtime": jsxRuntime,
    "@hugeicons/core-free-icons": {},
    "@hugeicons/react": {},
  };
  const controls = loadWithStubs(
    new URL("../src/features/browser/new-tab-controls.tsx", import.meta.url),
    {
      ...shared,
      "@/components/ui/switch": {},
      "@/lib/utils": { cn: (...classes: string[]) => classes.join(" ") },
    },
  );
  const { CodingNewTab } = loadWithStubs<{ CodingNewTab: Parameters<typeof open>[0] }>(
    new URL("../src/features/coding/panel-new-tab.tsx", import.meta.url),
    {
      ...shared,
      "@/lib/chevron-icons": {},
      "@/features/browser/new-tab-controls": controls,
      "@/features/settings/stores/settings-dialog-store": {
        useSettingsDialogStore: { getState: () => ({ openDialog: (tab: string) => opened.push(tab) }) },
      },
      "@/i18n": { useT: () => (key: string) => key },
      "@/lib/hugeicons-derived": {},
      "./run-settings-state": { useCodingRunSettings: () => null },
      "@/features/browser/native-support": {},
      "@/features/browser/address": {},
      "@/features/browser/store": { useBrowserStore: () => 0 },
      "@/features/browser/open-tiles-store": { createOpenTilesStore: () => ({}) },
      "@/features/browser/surface-tab": { TileLaunchers: "TileLaunchers" },
      "./activity-model": activity,
      "./browser-address": address,
      "./child-types": {},
      "./panel-prefs": { useCodingPanelPrefs: () => false },
      "./project-files-api": {
        projectFilesApi: {
          search: async (_root: string, query: string) =>
            query === "missing"
              ? pending
              : { entries: ["a.py", "abc.py"].map((path) => ({ kind: "file", path })) },
        },
      },
    },
  );
  const opened: unknown[] = [];
  const host = {
    agentsHint: null as string | null,
    files: { root: "/project" },
    recent: [],
    panel: { open: (target: unknown) => opened.push(target) },
  };
  const page = open(CodingNewTab, () => ({ host, tabId: "new" }));
  const input = () => page.find("input", { "aria-label": "Open in panel" })[0].props;
  const key = (key: string, isComposing = false) => input().onKeyDown({
    key,
    nativeEvent: { isComposing },
    currentTarget: { blur: () => input().onBlur() },
    preventDefault() {},
  });
  return { page, input, key, reject, opened, host };
}

test("Agents points to settings while disabled and opens when available", async () => {
  const { page, host, opened } = openSearch();
  const agents = () => page.find("TileLaunchers")[0].props.tiles.find(
    (tile: { id: string }) => tile.id === "agents",
  );
  host.agentsHint = "Subagents off";
  await page.settle();
  assert.equal(agents().run, null);
  assert.equal(agents().hint, host.agentsHint);
  page.find("button", { children: "settings.codingAgent.profile.open" })[0].props.onClick();
  host.agentsHint = null;
  await page.settle();
  agents().run();
  assert.deepEqual(opened, ["coding-models", { kind: "agents" }]);
  page.close();
});

test("Enter never opens the previous file while a search is pending or failed", async () => {
  const { page, input, key, reject, opened } = openSearch();
  const enter = () => key("Enter");
  await page.settle();
  input().onFocus();
  input().onChange({ target: { value: "a" } });
  await page.settle();
  enter();
  assert.deepEqual(opened, [{ kind: "file", path: "a.py" }]);
  input().onChange({ target: { value: "missing" } });
  await page.settle();
  enter();
  reject(new Error("Search offline"));
  await page.settle();
  enter();
  assert.equal(opened.length, 1);
  page.close();
});

test("Panel search follows the highlighted match, respects IME and dismisses on Escape", async () => {
  const { page, input, key, opened } = openSearch();
  await page.settle();
  input().onFocus();
  input().onChange({ target: { value: "a" } });
  await page.settle();
  assert.equal(input()["aria-expanded"], true);
  const results = page.find("div", { role: "option" });
  assert.equal(results.length, 2);
  key("ArrowDown");
  await page.settle();
  assert.equal(input()["aria-activedescendant"], results[0].props.id);
  key("ArrowDown");
  await page.settle();
  assert.equal(input()["aria-activedescendant"], results[1].props.id);
  key("Enter", true);
  assert.deepEqual(opened, []);
  key("Enter");
  assert.deepEqual(opened, [{ kind: "file", path: "abc.py" }]);
  key("ArrowUp");
  await page.settle();
  assert.equal(input()["aria-activedescendant"], results[0].props.id);
  key("Escape");
  await page.settle();
  assert.equal(input().value, "");
  assert.equal(input()["aria-expanded"], false);
  assert.equal(page.find("div", { role: "option" }).length, 0);
  page.close();
});
