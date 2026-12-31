// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { useId, useMemo, useRef, useState } from "react";
import { AtSign, BookOpen, FileText, ImagePlus, Library, Plus } from "lucide-react";
import { LibraryAttachmentPicker } from "@/components/assistant-ui/library-attachment-picker";
import { getAuthSessionEpoch } from "@/features/auth";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuShortcut, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PromptStorageDialog } from "@/features/chat/prompt-storage/prompt-storage-dialog";
import { savedPromptInsertion } from "@/features/chat/prompt-storage/insert-prompt";
import { isTextAttachmentName } from "@/features/chat/text-attachment-accept";
import { LibraryAttachmentTargetContext, type LibraryItem } from "@/features/library";
import { libraryFileName, libraryFileType } from "@/features/library/file-name";
import {
  COMPOSER_INPUT_SELECTOR, isSurfaceInForeground, useShortcut, useShortcutLabel,
} from "@/features/settings";
import { type CodingInputDraft, IMAGE_LIMITS, IMAGE_TYPES, MAX_IMAGE_BYTES } from "./input";

type View = "menu" | "prompts" | "library";

export function ComposerActions({
  draft, disabled, canMention, input, mention, commitText,
}: {
  draft: CodingInputDraft;
  disabled: boolean;
  canMention: boolean;
  input: React.RefObject<HTMLTextAreaElement | null>;
  mention: () => void;
  commitText: (text: string, cursor: number) => void;
}) {
  const target = useId();
  const [active, setActive] = useState<{ draft: CodingInputDraft; view: View } | null>(null);
  if (active && (active.draft !== draft || disabled)) setActive(null);
  const open = (view: View) => setActive({ draft, view });
  const menu = active?.view === "menu";
  const restore = useRef(false);
  const files = useRef<HTMLInputElement>(null);
  const images = useRef<HTMLInputElement>(null);
  const picker = useRef<{ draft: CodingInputDraft; session: number } | null>(null);
  const chooseFiles = (control: HTMLInputElement | null) => {
    picker.current = { draft, session: getAuthSessionEpoch() };
    control?.click();
  };
  const attachPicked = (control: HTMLInputElement, imagesOnly: boolean) => {
    const selected = Array.from(control.files ?? []);
    control.value = "";
    const origin = picker.current;
    picker.current = null;
    if (disabled || (origin && (origin.draft !== draft || origin.session !== getAuthSessionEpoch()))) return;
    void draft.attach(selected, { imagesOnly });
  };
  const toggleMenu = (show: boolean) => {
    if (show && !disabled) open("menu");
    else setActive((old) => old?.view === "menu" ? null : old);
  };
  const shortcut = useShortcutLabel("openComposerMenu");
  const fileShortcut = useShortcutLabel("attachFiles");
  const enabled = !disabled && (!active || menu);
  const foreground = () => isSurfaceInForeground(COMPOSER_INPUT_SELECTOR);
  useShortcut("attachFiles", () => chooseFiles(files.current), { enabled: enabled && !menu, claims: foreground });
  useShortcut("openComposerMenu", () => {
    restore.current = menu;
    toggleMenu(!menu);
  }, { enabled, claims: () => menu || foreground() });

  const destination = useMemo(() => ({
    maxBytes: (item: LibraryItem) => {
      if (item.textOnly) return;
      const name = libraryFileName(item);
      const type = libraryFileType(name, item.contentType);
      if (IMAGE_TYPES.includes(type)) return MAX_IMAGE_BYTES;
      if (/^(audio|video)\//.test(type) && !isTextAttachmentName(name))
        throw new Error(`${name}: Code accepts documents, text, code and images. Attach a transcript instead.`);
    },
    add: async (file: File) => {
      const errors = await draft.attach([file]);
      if (errors.length) throw new Error(errors.join(" "));
    },
  }), [draft]);
  const close = () => setActive(null);
  const focusPrompt = (event: Event) => {
    if (disabled) return;
    event.preventDefault();
    input.current?.focus({ preventScroll: true });
  };
  const insert = (text: string) => {
    const node = input.current;
    if (!node || disabled) return;
    const { selectionStart: start, selectionEnd: end, value } = node;
    const addition = savedPromptInsertion(value, start, end, text);
    const next = value.slice(0, start) + addition + value.slice(end);
    draft.syncText(next, { start, end });
    commitText(next, start + addition.length);
  };

  return (
    <>
      <DropdownMenu modal={false} open={menu} onOpenChange={toggleMenu}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Add context"
            title={shortcut ? `Add context (${shortcut})` : "Add context"}
            className="unsloth-composer-plus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            disabled={disabled}
          >
            <Plus className="size-5" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        {/* An exiting menu can take focus back from mention search. */}
        {menu && <DropdownMenuContent
          side="top" align="start" className="w-64"
          onEscapeKeyDown={() => { restore.current = true; }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (restore.current) input.current?.focus({ preventScroll: true });
            restore.current = false;
          }}
        >
          <DropdownMenuItem onSelect={() => { restore.current = true; chooseFiles(images.current); }} title={IMAGE_LIMITS}>
            <ImagePlus /> Attach images
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={() => { restore.current = true; chooseFiles(files.current); }}
            title="Attach text, code, documents or images. The prompt and file text must fit in 64 KiB."
          >
            <FileText /> Attach files <DropdownMenuShortcut>{fileShortcut}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => open("library")}>
            <Library /> Add from Library
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => open("prompts")}>
            <BookOpen /> Saved prompts
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!canMention} onSelect={mention}>
            <AtSign /> {canMention ? "Mention files, skills or agents" : "Mentions need an open chat"}
          </DropdownMenuItem>
        </DropdownMenuContent>}
      </DropdownMenu>
      <input
        ref={images}
        type="file"
        hidden
        multiple
        accept={IMAGE_TYPES.join(",")}
        disabled={disabled}
        aria-label="Image files"
        onChange={(event) => attachPicked(event.currentTarget, true)}
      />
      <input
        ref={files}
        type="file"
        hidden
        multiple
        disabled={disabled}
        aria-label="Attach files"
        onChange={(event) => attachPicked(event.currentTarget, false)}
      />
      <PromptStorageDialog
        open={active?.view === "prompts"}
        onOpenChange={(show) => { if (!show) close(); }}
        onCloseAutoFocus={focusPrompt}
        onUse={insert}
        showPins={false}
      />
      {active?.view === "library" && (
        <LibraryAttachmentTargetContext.Provider value={target}>
          <LibraryAttachmentPicker onClose={close} destination={destination} onCloseAutoFocus={focusPrompt} />
        </LibraryAttachmentTargetContext.Provider>
      )}
    </>
  );
}
