// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import assert from "node:assert/strict";
import test from "node:test";
import { jsxRuntime, open, react, zustandCreate } from "./helpers/component-view.ts";
import { loadWithStubs } from "./helpers/module-stubs.ts";
import * as sizing from "../src/components/panel-sizing.ts";

const { stackedPanelDefaultSize } = sizing;

test("the initial mobile split preserves edit controls without losing the dock", () => {
  for (const [height, expected] of [[568, 284], [640, 320], [740, 340], [844, 340], [980, 392]]) {
    const dock = Number.parseFloat(stackedPanelDefaultSize(height, true));
    assert.equal(Math.round((dock / 100) * height), expected);
  }
  assert.equal(stackedPanelDefaultSize(0), "40%");
  assert.equal(stackedPanelDefaultSize(600), "30%");
  assert.equal(stackedPanelDefaultSize(844), "40%");
  for (const height of [700, 740, 780, 820, 900]) {
    const dock = Number.parseFloat(stackedPanelDefaultSize(height));
    assert.ok(dock >= 30 && dock <= 40);
    assert.ok(Math.round(height * (1 - dock / 100)) >= 490);
  }
});

test("Code restores the Chat dock width and resets each orientation independently", async (t) => {
  let frame: FrameRequestCallback = () => assert.fail("Expected a scheduled resize");
  let isMobile = false;
  let web = false;
  const prefs = zustandCreate((set) => ({
    chatSide: "right",
    dockWidth: null,
    setDockWidth: (dockWidth: number | null) => set({ dockWidth }),
  }));
  const { WorkspacePane } = loadWithStubs<{ WorkspacePane: Parameters<typeof open>[0] }>(
    new URL("../src/components/workspace-pane.tsx", import.meta.url),
    {
      react: { ...react, lazy: () => "BrowserPanel" },
      "react/jsx-runtime": jsxRuntime,
      "@/components/panel-sizing": sizing,
      "@/components/ui/resizable": {
        ResizablePanelGroup: "group",
        ResizablePanel: "panel",
        ResizableHandle: "handle",
      },
      "@/components/ui/sidebar": { useSidebar: () => ({ isMobile }) },
      "@/features/browser/prefs-store": { useBrowserPrefsStore: prefs },
      "@/features/browser/store": {
        useBrowserStore: Object.assign(() => false, { subscribe: () => () => {} }),
      },
    },
  );
  const view = open(WorkspacePane, () => ({ open: true, web }));
  const frames = {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    },
    cancelAnimationFrame: () => {},
  };
  t.after(view.close);
  for (const [name, value] of Object.entries(frames)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  let size = 30;
  const changed = () => view.find("group")[0].props.onLayoutChanged();
  const reset = () => view.find("handle")[0].props.onDoubleClick();
  await view.settle();
  view.find("div", { "data-testid": "coding-workspace" })[0].props.ref.current = { clientHeight: 600 };
  view.find("panel", { id: "workspace-pane" })[0].props.panelRef.current = {
    getSize: () => ({ asPercentage: size }),
    resize: (next: string) => {
      size = Number.parseFloat(next);
      changed();
    },
  };
  changed();
  frame(0);
  assert.equal(size, 40);
  assert.equal(prefs.getState().dockWidth, null);
  size = 71.5;
  changed();
  assert.equal(prefs.getState().dockWidth, 71.5);

  isMobile = true;
  await view.settle();
  frame(0);
  assert.equal(size, 30);
  size = 50;
  changed();
  reset();
  assert.equal(size, 30);
  size = 44;
  changed();
  web = true;
  await view.settle();
  frame(0);
  assert.equal(size, 44);
  reset();
  assert.equal(size, 50);
  assert.equal(prefs.getState().dockWidth, 71.5);

  isMobile = false;
  await view.settle();
  frame(0);
  assert.equal(size, 71.5);
  reset();
  changed();
  assert.equal(size, 40);
  assert.equal(prefs.getState().dockWidth, null);
});
