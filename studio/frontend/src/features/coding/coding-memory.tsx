// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import "@/i18n/en/surfaces";
import { Switch } from "@/components/ui/switch";
import { ProjectMemoryModeSelect } from "@/features/chat/components/project-memory";
import { useSettingsDialogStore } from "@/features/settings/stores/settings-dialog-store";
import { useT } from "@/i18n";
import { ChevronRightStandardIcon } from "@/lib/chevron-icons";
import { toast } from "@/lib/toast";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useId, useState } from "react";
import { type CodingMemoryChange, requestCodingMemory } from "./api";
import { CodingHttpError } from "./errors";

type Memory = Awaited<ReturnType<typeof requestCodingMemory>>;
// Reopening the popover while a change is in flight must not read the old value.
const saving = new Map<string, Promise<Memory>>();

export function CodingMemory({ id }: { id: string }) {
  const t = useT();
  const noteId = useId();
  const settingsOpen = useSettingsDialogStore((state) => state.open);
  const [memory, setMemory] = useState<Memory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (settingsOpen || busy) return;
    let live = true;
    setError(null);
    void (saving.get(id) ?? requestCodingMemory(id)).then(
      (value) => { if (live) setMemory(value); },
      (reason) => {
        if (!live) return;
        setMemory(null);
        setError(
          reason instanceof CodingHttpError && reason.status === 409
            ? reason.message
            : t("context.memoryLoadFailed"),
        );
      },
    );
    return () => { live = false; };
  }, [id, settingsOpen, busy, t]);

  async function save(preference: CodingMemoryChange) {
    if (saving.has(id)) return;
    setBusy(true);
    const change = requestCodingMemory(id, preference);
    saving.set(id, change);
    try {
      setMemory(await change);
    } catch {
      toast.error(t("chatExtras.memoryMenu.changeFailed"));
    } finally {
      saving.delete(id);
      setBusy(false);
    }
  }

  const canUseMemory = memory?.enabled && memory.available && memory.projectMode !== "off";
  let note: string | undefined;
  if (error) note = error;
  else if (memory && !memory.enabled) note = t("context.memorySettingsDisabled");
  else if (memory?.projectMode === "off") note = t("context.memoryProjectDisabled");
  else if (memory && !memory.available) note = t("context.memoryUnavailable");
  const projectMode = memory?.projectMode;
  const projectId = memory?.projectId;
  return (
    <div>
      <div className="flex items-center justify-between gap-4 text-ui-13 leading-5">
        <button
          type="button"
          title={t("context.memoryManage")}
          className="flex min-w-0 items-center gap-1.5 rounded-sm text-foreground focus-visible:outline-ring"
          onClick={() =>
            useSettingsDialogStore.getState().openDialog("personalization", {
              scrollTarget: "chat-memory",
              memoryScope: { projectId: null },
            })
          }
        >
          <span className="truncate">{t("context.memoryTitle")}</span>
          <HugeiconsIcon
            icon={ChevronRightStandardIcon}
            strokeWidth={1.75}
            className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180"
          />
        </button>
        <Switch
          size="sm"
          className={memory ? undefined : "invisible"}
          aria-label={t("context.memoryTitle")}
          aria-describedby={note ? noteId : undefined}
          checked={Boolean(canUseMemory && memory?.threadEnabled)}
          disabled={busy || !canUseMemory}
          onCheckedChange={(thread_enabled) => void save({ thread_enabled })}
        />
      </div>
      {note && <p id={noteId} role="status" className="mt-1 text-xs text-muted-foreground">{note}</p>}
      {projectMode && projectId && (
        <div className="mt-3 border-t border-border/60 pt-2.5">
          <div className="flex items-center justify-between gap-3 text-ui-13 leading-5">
            <span>{t("context.memoryProjectMode")}</span>
            <ProjectMemoryModeSelect
              ariaLabel={t("context.memoryProjectMode")}
              value={projectMode}
              onChange={(project_mode) => void save({ project_mode, project_id: projectId })}
              disabled={busy}
              className="min-w-0 max-w-[65%] text-ui-13 data-[size=default]:h-8"
            />
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t("context.memoryProjectScope")}</p>
        </div>
      )}
    </div>
  );
}
