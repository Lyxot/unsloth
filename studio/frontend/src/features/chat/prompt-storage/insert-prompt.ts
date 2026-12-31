// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { insertAtCaret } from "../utils/rich-paste";

export function savedPromptInsertion(value: string, start: number, end: number, text: string) {
  const gap = (side: string, newlines: RegExp) =>
    side ? "\n".repeat(2 - Math.min(2, side.match(newlines)![0].length)) : "";
  return gap(value.slice(0, start), /\n*$/) + text + gap(value.slice(end), /^\n*/);
}

export function insertSavedPrompt(
  input: HTMLTextAreaElement | null,
  text: string,
  setText: (next: string) => void,
): void {
  if (!input?.value) {
    setText(text);
    return;
  }
  // Let the menu or dialog free focus.
  requestAnimationFrame(() => {
    const { selectionStart, selectionEnd, value } = input;
    const insert = savedPromptInsertion(value, selectionStart, selectionEnd, text);
    insertAtCaret(input, insert, (next, caret) => {
      setText(next);
      requestAnimationFrame(() => input.setSelectionRange(caret, caret));
    });
  });
}
