// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import "@/i18n/en/surfaces";
import { Switch } from "@/components/ui/switch";
import { useSettingsDialogStore } from "@/features/settings/stores/settings-dialog-store";
import { useT } from "@/i18n";
import { ChevronRightStandardIcon } from "@/lib/chevron-icons";
import { toast } from "@/lib/toast";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState } from "react";
import { requestCodingMemory } from "./api";

type Memory = Awaited<ReturnType<typeof requestCodingMemory>>;
// Reopening the popover while a change is in flight must not read the old value.
const saving = new Map<string, Promise<Memory>>();

export function CodingMemory({ id }: { id: string }) {
  const t = useT();
  const settingsOpen = useSettingsDialogStore((state) => state.open);
  const [memory, setMemory] = useState<Memory | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (settingsOpen || busy) return;
    let live = true;
    setError(false);
    void (saving.get(id) ?? requestCodingMemory(id)).then(
      (value) => { if (live) setMemory(value); },
      () => { if (live) setError(true); },
    );
    return () => { live = false; };
  }, [id, settingsOpen, busy]);

  async function toggle(enabled: boolean) {
    setBusy(true);
    const change = requestCodingMemory(id, enabled);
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

  const note = error
    ? t("context.memoryLoadFailed")
    : memory && !memory.available
      ? t("context.memoryThreadDisabled")
      : memory && !memory.enabled
        ? t("context.memorySettingsDisabled")
        : null;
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
          checked={Boolean(!note && memory?.threadEnabled)}
          disabled={busy || !memory || Boolean(note)}
          onCheckedChange={toggle}
        />
      </div>
      {note && <p role="status" className="mt-1 text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}
