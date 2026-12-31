// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { dockPanelSize, stackedPanelDefaultSize } from "@/components/panel-sizing";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { useSidebar } from "@/components/ui/sidebar";
import { useBrowserPrefsStore } from "@/features/browser/prefs-store";
import { useBrowserStore } from "@/features/browser/store";
import {
  type ReactNode,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";

const BrowserPanel = lazy(() =>
  import("@/features/browser/browser-panel").then(({ BrowserPanel }) => ({
    default: BrowserPanel,
  })),
);

/** Dock a workspace in the same position and at the same width as Chat. */
export function WorkspacePane({
  children,
  open,
  web = false,
  testId,
}: {
  children: ReactNode;
  open: boolean;
  web?: boolean;
  testId: string;
}) {
  const { isMobile } = useSidebar();
  const full = useBrowserStore((state) => state.fullView) && open;
  const left =
    useBrowserPrefsStore((state) => state.chatSide === "right") && !isMobile;
  const panel = useRef<PanelImperativeHandle | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const invoker = useRef<HTMLElement | null>(null);
  // Capture the last external opener before the panel can move focus. A second
  // file or agent can be opened from the chat while the dock is already open.
  useLayoutEffect(() => useBrowserStore.subscribe((next, prev) => {
    if (!next.open || next.openSequence === prev.openSequence) return;
    const target = document.activeElement;
    // A portaled menu can switch attempts inside the inspector. Its temporary
    // menu item must not replace the original row that opened the inspector.
    if (prev.open && !container.current?.contains(target)) return;
    if (target instanceof HTMLElement && !target.closest("[data-coding-panel]"))
      invoker.current = target;
  }), []);
  useLayoutEffect(() => {
    if (!open && invoker.current) {
      const target =
        invoker.current !== document.body && invoker.current.isConnected
          ? invoker.current
          : container.current?.querySelector<HTMLElement>(
              '[aria-label="Code prompt"]',
            );
      if (document.activeElement === document.body)
        target?.focus({ preventScroll: true });
      invoker.current = null;
    }
  }, [open]);
  const initialized = useRef(false);
  const stackedWeb = isMobile && web;
  const stackedDefault = useRef<number | null>(null);
  const restoreSize = useCallback(() => {
    const size = isMobile
      ? stackedPanelDefaultSize(container.current?.clientHeight ?? 0, stackedWeb)
      : dockPanelSize(useBrowserPrefsStore.getState().dockWidth);
    stackedDefault.current = isMobile ? Number.parseFloat(size) : null;
    panel.current?.resize(size);
  }, [isMobile, stackedWeb]);
  const resetSize = () => {
    if (!open || full) return;
    if (!isMobile) useBrowserPrefsStore.getState().setDockWidth(null);
    restoreSize();
  };
  useEffect(() => {
    if (!open || full || !isMobile) stackedDefault.current = null;
    if (!open || full) return;
    // Wait for the group to register both panels and apply their constraints.
    // Its initial layout can otherwise replace the saved width with the minimum.
    const frame = requestAnimationFrame(() => {
      // Tab changes can adjust the initial split, but never a hand-sized pane.
      const previous = stackedDefault.current;
      if (previous === null || !panel.current || Math.abs(panel.current.getSize().asPercentage - previous) < 0.1)
        restoreSize();
      initialized.current = true;
    });
    return () => {
      initialized.current = false;
      cancelAnimationFrame(frame);
    };
  }, [open, full, isMobile, restoreSize]);
  const applySize = () => {
    if (!initialized.current || !panel.current || !open || isMobile || full)
      return;
    const size = panel.current.getSize().asPercentage;
    const { dockWidth, setDockWidth } = useBrowserPrefsStore.getState();
    // A programmatic reset also emits a layout change. Keep the preference unset.
    if (
      size >= 30 &&
      size <= (left ? 72 : 70) &&
      `${size}%` !== dockPanelSize(dockWidth)
    )
      setDockWidth(size);
  };
  return (
    <div
      ref={container}
      className="flex min-h-0 min-w-0 flex-1 overflow-hidden"
      data-testid="coding-workspace"
    >
      <ResizablePanelGroup
        onLayoutChanged={applySize}
        orientation={isMobile ? "vertical" : "horizontal"}
        className={
          left
            ? "[&>#workspace-pane]:order-1 [&>[data-slot=resizable-handle]]:order-2 [&>#workspace-main]:order-3"
            : ""
        }
      >
        <ResizablePanel
          id="workspace-main"
          inert={full}
          aria-hidden={full}
          defaultSize="100%"
          minSize={full ? "0%" : left ? "28%" : "30%"}
          maxSize={full ? "0%" : "100%"}
          className="flex min-h-0 min-w-0 flex-col overflow-hidden"
        >
          {children}
        </ResizablePanel>
        <ResizableHandle
          disableDoubleClick
          onDoubleClick={resetSize}
          disabled={!open || full}
          className={
            !open || full
              ? "hidden"
              : isMobile
                ? "h-px w-full cursor-row-resize after:left-0 after:h-2 after:w-full after:translate-x-0 after:-translate-y-1/2"
                : ""
          }
        />
        <ResizablePanel
          panelRef={panel}
          id="workspace-pane"
          defaultSize="0%"
          minSize={!open ? "0%" : full ? "100%" : "30%"}
          maxSize={!open ? "0%" : full ? "100%" : left ? "72%" : "70%"}
          className="flex min-h-0 min-w-0 flex-col overflow-hidden"
        >
          {open && (
            <div
              data-testid={testId}
              data-coding-panel=""
              className="relative h-full min-h-0 min-w-0 overflow-hidden"
              onKeyDown={(event) => {
                if (
                  event.key !== "Escape" ||
                  event.defaultPrevented ||
                  !event.currentTarget.contains(event.target as Node)
                )
                  return;
                event.stopPropagation();
                useBrowserStore.getState().closePanel();
              }}
            >
              <Suspense fallback={null}>
                <BrowserPanel />
              </Suspense>
            </div>
          )}
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}
