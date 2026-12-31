// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { translate } from "@/i18n";
import { AlertDialog } from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useFullAccessAllowed } from "@/features/auth";
import { FullAccessConfirmContent, type PermissionMode } from "@/features/chat";
import { PERMISSION_MODE_OPTIONS, PermissionModeItemContent } from "@/features/chat/permission-mode-select";
import { Lock, Unlock } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ProjectPermissions } from "./new-conversation-memory";
import { readFolderSandbox } from "./api";
import {
  type CodingRun,
  type CodingRunState,
  codingModeControlReason,
} from "./run-session";

const TERMINAL_DETAIL: Record<PermissionMode, string> = {
  ask: "Ask before every terminal command",
  auto: "Ask only about commands that look risky",
  off: "Run commands in the project sandbox without asking",
  full: "Run commands outside the sandbox",
};

const UNSANDBOXED: Partial<Record<PermissionMode, string>> = {
  auto: "Run tests, builds and known commands, ask about the rest",
  off: "Run tests, builds and known commands, ask about the rest",
  full: "Run every command without asking",
};

const UNCONTAINED = "Ask except for pwd and ls, since this folder can't be sandboxed";

function useFolderSandbox(folder: string | null) {
  const [result, setResult] = useState<{ folder: string; sandboxed: boolean | null }>();
  useEffect(() => {
    if (!folder) return;
    const request = new AbortController();
    const finish = (sandboxed: boolean | null) => {
      if (!request.signal.aborted) setResult({ folder, sandboxed });
    };
    setResult(undefined);
    readFolderSandbox(folder, request.signal).then(finish, () => finish(null));
    return () => request.abort();
  }, [folder]);
  return result?.folder === folder ? result.sandboxed : undefined;
}

const FOOTER_ITEM =
  "flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

/** The pill names what most limits or widens the agent: Full access, then asking before edits. */
export function permissionsLabel(
  terminal: PermissionMode | null,
  edits: "ask" | "allow" | null,
  allowEditsUntilGoalEnds = false,
) {
  const option = PERMISSION_MODE_OPTIONS.find(
    ({ value }) => value === terminal,
  );
  if (terminal !== "full" && edits === "ask")
    return allowEditsUntilGoalEnds
      ? { label: "Edits allowed for this goal", Icon: Unlock }
      : { label: "Ask before edits", Icon: Lock };
  if (!terminal) return { label: "File edits", Icon: Unlock };
  return { label: option ? translate(option.labelKey) : terminal, Icon: option?.icon ?? Lock };
}

export function TerminalPermissionMenu({
  mode,
  edits = null,
  allowEditsUntilGoalEnds = false,
  sandboxed: hasSandbox = true,
  folder = null,
  disabled,
  onChange,
  onEditsChange,
  onRemember,
  onOpen,
  confirmRequested,
  onCloseRequest,
}: {
  /** A null mode leaves file approvals available without terminal commands. */
  mode: PermissionMode | null;
  /** Edit approval, when the session has one to change. */
  edits?: "ask" | "allow" | null;
  allowEditsUntilGoalEnds?: boolean;
  /** Without a sandbox, "Run automatically" asks about the same commands as "Approve for me". */
  sandboxed?: boolean;
  /** The project, which a sandbox may still be unable to hold. */
  folder?: string | null;
  disabled?: boolean;
  onChange: (mode: PermissionMode) => void;
  onEditsChange?: (edits: "ask" | "allow") => void;
  onRemember?: (permissions: ProjectPermissions) => void;
  onOpen?: () => void;
  confirmRequested?: boolean;
  onCloseRequest?: () => void;
}) {
  const fullAccessAllowed = useFullAccessAllowed() && mode !== null;
  const [confirm, setConfirm] = useState(false);
  const checked = useFolderSandbox(hasSandbox ? folder : null);
  const sandboxed = hasSandbox && checked === true;
  const uncontained = hasSandbox && checked === false;
  const labelSandbox = !hasSandbox || uncontained ? "Direct execution"
    : sandboxed ? "Project sandbox"
    : checked === null ? "Sandbox unknown" : "Checking sandbox…";
  const close = () => {
    setConfirm(false);
    onCloseRequest?.();
  };
  if ((disabled || !fullAccessAllowed) && confirm) setConfirm(false);
  useEffect(() => {
    if ((disabled || !fullAccessAllowed) && confirmRequested) onCloseRequest?.();
  }, [disabled, fullAccessAllowed, confirmRequested, onCloseRequest]);
  const { label, Icon } = permissionsLabel(mode, edits, allowEditsUntilGoalEnds);

  return (
    <>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) onOpen?.();
        }}
      >
        <DropdownMenuTrigger asChild={true}>
          <button
            type="button"
            className={FOOTER_ITEM}
            disabled={disabled}
            aria-label={`Permissions: ${label}`}
            title={`Permissions: ${label}`}
          >
            <Icon
              aria-hidden="true"
              className="size-[calc(13px*var(--ui-space-scale,1))]"
              strokeWidth={1.75}
            />
            {label}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          className="unsloth-plus-menu w-[calc(330px*var(--ui-space-scale,1))]"
        >
          {mode && (
            <>
              <DropdownMenuLabel className="flex items-center justify-between">
                Commands
                <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">
                  {mode === "full" ? "Full access" : labelSandbox}
                </span>
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={mode}
                onValueChange={(value) => {
                  const choice = value as PermissionMode;
                  // Let the menu restore focus before the confirmation takes it.
                  if (choice === "full") setTimeout(() => setConfirm(true), 0);
                  else onChange(choice);
                }}
              >
                {PERMISSION_MODE_OPTIONS.filter(
                  ({ value }) =>
                    (value !== "full" || fullAccessAllowed) &&
                    (value !== "off" || sandboxed || mode === "off"),
                ).map((option) => (
                  <DropdownMenuRadioItem
                    key={option.value}
                    value={option.value}
                    className={`items-start gap-2 py-2 ${mode === option.value ? "font-medium" : ""} ${option.value === "full" ? "menu-item-full-access" : ""}`}
                  >
                    <PermissionModeItemContent
                      option={option}
                      description={uncontained && (option.value === "auto" || option.value === "off")
                        ? UNCONTAINED
                        : hasSandbox && checked == null && (option.value === "auto" || option.value === "off")
                          ? "Command approval depends on sandbox availability"
                          : (!sandboxed && UNSANDBOXED[option.value]) || TERMINAL_DETAIL[option.value]}
                    />
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </>
          )}
          {edits && onEditsChange && (
            <>
              <DropdownMenuLabel className={mode ? "mt-2" : undefined}>File edits</DropdownMenuLabel>
              <DropdownMenuCheckboxItem
                checked={edits === "ask" && !allowEditsUntilGoalEnds}
                onCheckedChange={(checked) =>
                  onEditsChange(checked ? "ask" : "allow")
                }
                className="items-start"
              >
                <span className="flex flex-col">
                  <span>Ask before edits</span>
                  <span className="text-xs text-muted-foreground">
                    {allowEditsUntilGoalEnds && edits === "ask"
                      ? "Edits are allowed until this goal ends. Check to resume approvals now."
                      : "Approve each file change before it is written"}
                  </span>
                </span>
              </DropdownMenuCheckboxItem>
            </>
          )}
          {onRemember && mode && mode !== "full" && edits && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => onRemember({ terminalMode: mode, askBeforeEdits: edits === "ask" })}>
                Use for new project chats
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog
        open={Boolean(
          (confirm || confirmRequested) && fullAccessAllowed && !disabled,
        )}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <FullAccessConfirmContent
          terminal
          onConfirm={() => {
            close();
            if (!disabled && fullAccessAllowed) onChange("full");
          }}
          onClose={close}
        />
      </AlertDialog>
    </>
  );
}

export function TerminalPermissionPill({
  run,
  state,
  conversationId,
  commandsAvailable,
  onRemember,
  sandboxed,
  folder,
}: {
  run: CodingRun;
  state: CodingRunState;
  conversationId: string;
  commandsAvailable: boolean;
  onRemember: (permissions: ProjectPermissions) => void;
  sandboxed?: boolean;
  folder: string;
}) {
  const channel = useRef<BroadcastChannel | null>(null);
  const connected = state.connection === "connected";
  const refresh = run.refreshTerminalPermissions;
  const goal = state.native?.goal;
  useEffect(() => {
    if (connected) void refresh();
  }, [connected, refresh, goal?.id, goal?.phase]);
  useEffect(() => {
    if (!connected) return;
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    const updates =
      typeof BroadcastChannel === "function"
        ? new BroadcastChannel(`studio-terminal-permissions:${conversationId}`)
        : null;
    if (updates) updates.onmessage = onFocus;
    channel.current = updates;
    return () => {
      window.removeEventListener("focus", onFocus);
      updates?.close();
      channel.current = null;
    };
  }, [connected, conversationId, refresh]);
  const control = state.terminalPermissions;
  if (!connected) return null;
  if (!control || control.kind === "unavailable") return null;
  if (control.kind === "unknown")
    return (
      <button
        type="button"
        className={FOOTER_ITEM}
        onClick={() => void refresh()}
      >
        Check permissions
      </button>
    );
  const current =
    control.kind === "changing" ? control.previous : control.permissions;
  const change = async (
    next: Parameters<CodingRun["changePermissions"]>[0],
  ) => {
    try {
      await run.changePermissions(next);
      channel.current?.postMessage(null);
    } catch (error) {
      run.setPermissionNotice(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <TerminalPermissionMenu
      mode={commandsAvailable ? current.terminal : null}
      edits={current.edits}
      allowEditsUntilGoalEnds={current.allowEditsUntilGoalEnds}
      sandboxed={sandboxed}
      folder={folder}
      disabled={
        control.kind === "changing" || Boolean(codingModeControlReason(state))
      }
      onOpen={() => void refresh()}
      onRemember={onRemember}
      onChange={(terminal) => void change({ terminal })}
      onEditsChange={(edits) =>
        void change(current.allowEditsUntilGoalEnds
          ? { edits, allow_edits_until_goal_ends: false }
          : { edits })
      }
      confirmRequested={state.confirmFullTerminalAccess}
      onCloseRequest={run.closeFullTerminalAccess}
    />
  );
}
