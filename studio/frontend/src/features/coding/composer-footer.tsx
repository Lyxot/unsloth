// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0
import { ChevronRight, GitBranch, LoaderCircle, Monitor, X } from "lucide-react";
import type { ReactNode } from "react";
import { useCodingPanel } from "./panel-controller";
import { projectName } from "./project-name";
import type { CodingRun, CodingRunState } from "./run-session";
import { TerminalPermissionPill } from "./terminal-permission-pill";

function WorkspaceBreadcrumb({ cwd, picker }: { cwd: string | null; picker?: ReactNode }) {
  const panel = useCodingPanel();
  const { hasProject, git } = panel;
  const branch = git?.branch ?? null;
  return (
    <div role="group" aria-label="Workspace" className="flex min-w-0 max-w-full items-center gap-0.5 @max-[360px]:flex-[1_1_50%]">
      {hasProject && (
        <>
          <span className="flex shrink-0 items-center gap-1.5 @max-[360px]:sr-only" title="The machine running Studio">
            <Monitor className="size-3.5" aria-hidden />
            <span className="@max-[420px]:sr-only">Studio host</span>
          </span>
          <ChevronRight className="size-3 shrink-0 opacity-60 @max-[360px]:hidden" aria-hidden />
        </>
      )}
      {picker ?? (cwd && (
        <button
          type="button"
          title={cwd}
          aria-label={`Browse files in ${cwd}`}
          aria-expanded={panel.shown?.kind === "file"}
          data-testid="coding-canonical-cwd"
          className="h-7 min-w-0 truncate rounded-md px-1 font-medium hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => panel.open({ kind: "file" })}
        >
          {projectName(cwd)}
        </button>
      ))}
      {branch && (
        <>
          <ChevronRight className="size-3 shrink-0 opacity-60" aria-hidden />
          <span className="flex h-7 min-w-0 items-center gap-1.5 px-1" title={branch}>
            <GitBranch className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate font-mono">{branch}</span>
          </span>
        </>
      )}
    </div>
  );
}

export function ComposerFooter({
  cwd,
  picker,
  draftPermissions,
  conversationId,
  state,
  run,
  commandsAvailable,
}: {
  cwd: string | null;
  picker?: ReactNode;
  /** The new chat's permissions menu, before a conversation exists. */
  draftPermissions?: ReactNode;
  conversationId: string | null;
  state: CodingRunState | null;
  run: CodingRun | null;
  commandsAvailable?: boolean;
}) {
  const compression = state?.native?.compression;
  return (
    <div className="mt-2 flex min-h-7 min-w-0 flex-wrap items-center gap-x-2 px-2 text-xs text-muted-foreground">
      {(picker || cwd) && <WorkspaceBreadcrumb cwd={cwd} picker={picker} />}
      {draftPermissions ??
        (cwd && conversationId && run && state && (
          <TerminalPermissionPill
            run={run}
            state={state}
            conversationId={conversationId}
            commandsAvailable={Boolean(commandsAvailable)}
          />
        ))}
      {compression?.status === "running" && (
        <span
          className="shrink-0 coding-shimmer"
          data-testid="coding-compression-status"
        >
          Compacting context…
        </span>
      )}
    </div>
  );
}

/** Feedback for a slash command: its transient output, or why it failed. */
export function CommandFeedback({
  state,
  run,
}: {
  state: CodingRunState;
  run: CodingRun;
}) {
  const outcome = state.commandOutcome;
  const display = outcome?.outcome === "display" ? outcome : null;
  if (state.commandBusy)
    return (
      <output className="flex items-center gap-2 px-2 text-xs text-muted-foreground">
        <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
        Running command…
      </output>
    );
  if (state.uncertainCommand)
    return (
      <div
        className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
        data-testid="coding-command-uncertainty"
      >
        <span className="min-w-0 flex-1">
          /{state.uncertainCommand.name} may or may not have run.
          {state.uncertainCommand.reconciled
            ? " It was not repeated."
            : " Checking…"}
        </span>
        {state.uncertainCommand.reconciled && (
          <button
            type="button"
            className="rounded-md px-2 py-1 font-medium hover:bg-accent disabled:opacity-50"
            disabled={
              state.connection !== "connected" || state.reconcilingCommand
            }
            onClick={() => void run.reconcileCommand()}
          >
            {state.reconcilingCommand ? "Checking…" : "Check again"}
          </button>
        )}
      </div>
    );
  if (!display && !state.commandError) return null;
  return (
    <div
      className={`relative pr-8 text-xs ${state.commandError ? "text-destructive" : "text-muted-foreground"}`}
      data-testid={state.commandError ? "coding-command-error" : "coding-command-outcome"}
      role={state.commandError ? "alert" : undefined}
    >
      {state.commandError ? (
        <p className="break-words">
          {state.commandError}
          {!state.commands && state.connection === "connected" && (
            <button
              type="button"
              className="ml-2 font-medium underline"
              onClick={() => void run.discoverCommands()}
            >
              Reload commands
            </button>
          )}
        </p>
      ) : (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-12 leading-ui-18">
          {display?.text}
          {display?.clipped && "\n…"}
        </pre>
      )}
      <button
        type="button"
        className="absolute right-1.5 top-1.5 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        aria-label="Dismiss"
        onClick={() => run.dismissCommandOutcome()}
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
