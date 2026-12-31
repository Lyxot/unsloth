// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

export interface CodingRuntimeStatus {
  state:
    | "not_started"
    | "running"
    | "disconnected"
    | "restarting"
    | "maintenance_unconfirmed"
    | "restart_prepared"
    | "stopping"
    | "stopped"
    | "cleanup_failed";
  generation: number;
  setup?: {
    state: "ready" | "checking" | "missing" | "incompatible";
    message?: string;
  };
  /** Supplied only after checking the installed plugins. */
  terminal_permissions?: "available" | "unavailable";
  git_workspace?: boolean;
  cleanup: {
    confirmed: boolean;
    exit_code: number | null;
    forced: boolean;
    message: string;
  } | null;
}
export interface CodingRuntimeApi {
  readStatus(): Promise<CodingRuntimeStatus>;
  restart(): Promise<CodingRuntimeStatus>;
}

/** Maintenance never opens owners or submits prompts. Native admission decides safety. */
export function createRuntimeMaintenance(api: CodingRuntimeApi) {
  let state: {
    status: CodingRuntimeStatus | null;
    reading: boolean;
    restarting: boolean;
    error: string | null;
    statusError: string | null;
    restartUncertainty: boolean;
  } = {
    status: null,
    reading: false,
    restarting: false,
    error: null,
    statusError: null,
    restartUncertainty: false,
  };
  let revision = 0;
  let activeRestart: number | null = null;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<typeof state>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  const message = (reason: unknown) =>
    reason instanceof Error ? reason.message : "Unsloth couldn't reach Code.";
  async function refresh() {
    if (state.reading || (state.restarting && activeRestart === revision))
      return;
    const current = ++revision;
    update({ reading: true });
    try {
      const status = await api.readStatus();
      if (current === revision)
        update({
          status,
          restartUncertainty: status.state === "maintenance_unconfirmed",
          statusError: null,
        });
    } catch (reason) {
      if (current === revision) update({ statusError: message(reason) });
    } finally {
      if (current === revision) update({ reading: false });
    }
  }
  return {
    getSnapshot: () => state,
    poll({ ready }: { ready: boolean }) {
      // A warm start can finish just after the initial status response.
      // A first install can take minutes. Keep normal polling at three seconds.
      let delay = ready ? 3000 : 200;
      const tick = () => {
        delay = Math.min(delay * 2, 3000);
        timer = setTimeout(tick, delay);
        void refresh();
      };
      let timer = setTimeout(tick, delay);
      return () => clearTimeout(timer);
    },
    getGitGeneration() {
      const { status, restarting, restartUncertainty } = state;
      if (restarting || restartUncertainty || status?.setup?.state !== "ready")
        return null;
      return status.git_workspace && (status.state === "running" || status.state === "not_started")
        ? status.generation
        : null;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    invalidate() {
      // Epochs are opaque across backend replacements. Old cached/read/mutation
      // results must not reach a newly opened owner, irrespective of their number.
      ++revision;
      update({
        status: null,
        reading: false,
        statusError: null,
        restartUncertainty: true,
      });
    },
    async restart() {
      if (
        state.restarting ||
        state.restartUncertainty ||
        state.status?.state === "restarting" ||
        state.status?.state === "maintenance_unconfirmed" ||
        state.status?.state === "stopping"
      )
        return;
      const current = ++revision; // A pre-restart status response cannot overwrite the result.
      activeRestart = current;
      update({ restarting: true, reading: false, error: null });
      try {
        const status = await api.restart();
        // The restart response may omit setup. The status read below checks it
        // again without briefly closing a workspace that already passed setup.
        if (current === revision) {
          const setup = status.setup ?? state.status?.setup;
          update({ status: setup ? { ...status, setup } : status });
        }
      } catch (reason) {
        const refused =
          reason instanceof Error &&
          "admissionRejected" in reason &&
          reason.admissionRejected === true;
        if (current === revision)
          update({
            restartUncertainty: !refused,
            error: `${message(reason)} Unsloth didn't try the restart again. ${
              refused
                ? "If a chat is still working, stop it and wait for it to finish before you restart."
                : "Unsloth couldn't confirm the restart. Wait for Code's status to update before you try again."
            }`,
          });
      } finally {
        activeRestart = null;
        update({ restarting: false });
      }
      await refresh(); // Inspection only, never a retry of the mutation.
    },
  };
}
export type RuntimeMaintenance = ReturnType<typeof createRuntimeMaintenance>;
