// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useAppShellReadySignal } from "@/components/app-readiness";
import { useCodingAccess } from "@/features/auth/coding-access";
import { lazyRouteComponent } from "@tanstack/react-router";
import { Suspense, useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import type { CodingRuntimeStatus } from "./runtime-maintenance";
import { codingMaintenance as maintenance } from "./shared-session";

const CodingPage = lazyRouteComponent(() => import("./coding-page"), "CodingPage");

function checkingSetup(status: CodingRuntimeStatus | null) {
  return status?.setup?.state === "checking" ||
    (status && !status.setup && ["restarting", "stopping", "stopped"].includes(status.state));
}

/** Only an explicit visit checks setup. Keep history and deep links dormant until ready. */
export function CodingEntry() {
  const ready = useCodingAccess((s) => s.ready);
  const { status, statusError, reading } = useSyncExternalStore(
    maintenance.subscribe,
    maintenance.getSnapshot,
  );
  const signalReady = useAppShellReadySignal();
  useLayoutEffect(() => {
    // Discard cached setup on entry, but share a check already in flight.
    if (maintenance.getSnapshot().status) maintenance.invalidate();
    const unsubscribe = maintenance.subscribe(() => {
      const current = maintenance.getSnapshot().status;
      // Opening a conversation invalidates the cached status while it refreshes.
      const access = useCodingAccess.getState();
      if (!current || !access.enabled) return;
      // Maintenance may briefly omit setup or recheck the replacement.
      // Keep an admitted workspace mounted without granting new access.
      if (checkingSetup(current)) return;
      const available = current.setup?.state === "ready";
      if (available !== access.ready) useCodingAccess.setState({ ready: available });
    });
    void maintenance.refresh();
    return () => {
      unsubscribe();
      useCodingAccess.setState({ ready: false });
    };
  }, []);
  const checking = checkingSetup(status);
  useEffect(() => {
    if (!ready && !checking) return;
    return maintenance.poll({ ready });
  }, [ready, checking]);

  const pending = !status && !statusError;
  useEffect(() => {
    if (!ready && !pending) signalReady();
  }, [pending, ready, signalReady]);
  if (ready) return <Suspense fallback={null}><CodingPage /></Suspense>;
  if (pending) return null;
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted-foreground">
      <p role="status" className="max-w-md text-pretty">
        {status?.setup?.message ||
          (checking ? "Checking Code setup…" : "Couldn't verify Code setup. Check your Unsloth Studio installation.")}
      </p>
      {!checking && (
        <button
          type="button"
          className="cursor-pointer text-foreground underline-offset-4 hover:underline disabled:opacity-50"
          disabled={reading}
          onClick={() => void maintenance.refresh()}
        >
          Check again
        </button>
      )}
    </div>
  );
}
