// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type { CodingRunState, QuestionAnswerForm } from "./run-session.ts";
import type { CodingRow, NativeAnswer, NativeQuestion } from "./run-types.ts";
import type { OptionPager } from "./ui/numbered-option-card.tsx";
import type { RequestQueue } from "./workspace-model.ts";

/** Focus left on the previous answer can follow another question in this turn. */
export function followsAnswer(
  state: Pick<CodingRunState, "native" | "rows">,
  answerId: string | null,
): boolean {
  const request = state.native?.active_request;
  return Boolean(request && answerId && state.rows.some(
    (row) => row.answer?.user_request_id === answerId && row.answer.request_id === request,
  ));
}

/** The form's exact request, under the current live view's answer authority. */
export function questionLive(
  state: Pick<CodingRunState, "answerTargets">,
  form: QuestionAnswerForm,
): boolean {
  const { target } = form;
  return state.answerTargets.some(
    (item) =>
      item.subscription === target.subscription &&
      item.user_request_id === target.user_request_id,
  );
}

export type OpenQuestionForm = QuestionAnswerForm & {
  status: "waiting" | "error" | "submitting" | "uncertain";
};

export const openForm = (
  form: QuestionAnswerForm,
): form is OpenQuestionForm =>
  form.status !== "accepted" && form.status !== "inactive";

/** "1 of 2" across the pending requests; null when only one is pending. */
export function requestPager(
  queue: RequestQueue,
  show: (id: string) => void,
): OptionPager | null {
  const { previous, next } = queue;
  return queue.total > 1
    ? {
        index: queue.index,
        total: queue.total,
        onPrevious: previous ? () => show(previous) : null,
        onNext: next ? () => show(next) : null,
      }
    : null;
}

/** Whether this page has an answer to carry: an option or typed text. */
export function hasAnswer(answer: NativeAnswer | undefined): boolean {
  return Boolean(
    answer &&
      (answer.selected_options.length > 0 || answer.freeform_text?.trim()),
  );
}

/** Pick (single) or toggle (multiple) one native option label. */
export function pickOption(
  question: NativeQuestion,
  answer: NativeAnswer,
  label: string,
): NativeAnswer {
  if (!question.allow_multiple) return { ...answer, selected_options: [label] };
  return {
    ...answer,
    selected_options: answer.selected_options.includes(label)
      ? answer.selected_options.filter((item) => item !== label)
      : [...answer.selected_options, label],
  };
}

/** The status line under an open question. Empty while simply waiting. */
export function questionStatus(form: OpenQuestionForm, live: boolean): string {
  switch (form.status) {
    case "submitting":
      return "Sending…";
    case "uncertain":
      return "Checking whether your answer arrived…";
    default:
      if (!live)
        return "Waiting for the chat to connect";
      return form.status === "error"
        ? "Answer not accepted · review the error and draft"
        : "";
  }
}

/** One answered question: what was asked, the chosen options' labels and any typed text. */
export interface AnsweredQuestion {
  prompt: string;
  choices: string[];
  text: string | null;
}

/** What an answer row answered, question by question; null when it was saved without its questions. */
export function answeredQuestions(
  answer: CodingRow["answer"],
): AnsweredQuestion[] | null {
  const questions = answer?.questions;
  if (!(answer && questions)) return null;
  return answer.answers.flatMap((given, index) => {
    const question = questions[index];
    const text = given.freeform_text?.trim() || null;
    return question && (given.selected_options.length || text)
      ? [{ prompt: question.prompt, choices: given.selected_options, text }]
      : [];
  });
}
