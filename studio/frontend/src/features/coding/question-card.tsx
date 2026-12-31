// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { COMPOSER_SURFACE, useSurfaceRef } from "@/lib/surface-registry";
import { Button } from "@/components/ui/button";
import {
  ArrowRight,
  ArrowUp,
  LoaderCircle,
  MessageCircleQuestionMark,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { DecisionProps, DecisionView } from "./composer-decisions";
import {
  type OpenQuestionForm,
  followsAnswer,
  hasAnswer,
  pickOption,
  questionLive,
  questionStatus,
  requestPager,
} from "./question-flow";
import type { CodingRun } from "./run-session";
import type { NativeAnswer, NativeQuestion } from "./run-types";
import {
  type NumberedOption,
  NumberedOptionCard,
  type OptionPager,
  Pager,
} from "./ui";

// A pointer or digit pick on a single-choice page moves on after this beat, so
// the selection is seen before the next question replaces it.
const AUTO_ADVANCE_MS = 180;
/** Marks the controls that answer the question inside the composer shell. */
const CONTROL = "data-question-control";

interface QuestionWizard {
  form: OpenQuestionForm;
  ids: { heading: string; status: string; answer: string };
  index: number;
  count: number;
  question: NativeQuestion;
  answer: NativeAnswer;
  last: boolean;
  editable: boolean;
  canAdvance: boolean;
  status: string;
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  statusRef: React.RefObject<HTMLOutputElement | null>;
  back: () => void;
  advance: () => void;
  pick: (label: string, auto: boolean) => void;
  /** Enter on an option: a single choice is taken and moves on; several move on once any is picked. */
  confirm: (label: string) => void;
  type: (text: string) => void;
  /** Keyboard routing for the composer shell; ignores everything but answer controls. */
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

/**
 * One native question asked inside the composer shell, one page at a time.
 * Its draft lives in the run (reconnects and paging keep it); the ordinary
 * prompt draft is never touched. Answers go out only by an explicit Next/Submit.
 */
export function useQuestionWizard({
  form,
  run,
  live,
  focus,
  onReleaseFocus,
}: {
  form: OpenQuestionForm | null;
  run: CodingRun | null;
  /** The current live view holds answer authority for this exact question. */
  live: boolean;
  /** Take focus on arrival (only while following latest activity). */
  focus: boolean;
  /** Controls holding focus went away; hand focus on deliberately. */
  onReleaseFocus: (questionId: string) => void;
}): QuestionWizard | null {
  const prefix = useId();
  const identity = form?.target.user_request_id ?? null;
  // Paging belongs to one exact question, across reconnects (new subscriptions).
  const [paging, setPaging] = useState({ identity, page: 0 });
  const page = paging.identity === identity ? paging.page : 0;
  const questions = form?.question.questions ?? [];
  const index = Math.min(page, Math.max(0, questions.length - 1));
  const question = questions[index];
  const answer = form?.answers.find(
    (item) => item.question_id === question?.id,
  );
  const last = index >= questions.length - 1;
  const editable = Boolean(
    form && live && ["waiting", "error"].includes(form.status),
  );
  const canAdvance = editable && hasAnswer(answer);
  const questionId = form?.target.user_request_id ?? null;

  const headingRef = useRef<HTMLHeadingElement>(null);
  const statusRef = useRef<HTMLOutputElement>(null);
  const heldFocus = useRef(false);
  const focusOnArrival = useRef(focus);
  focusOnArrival.current = focus;
  const releaseFocus = useRef(onReleaseFocus);
  releaseFocus.current = onReleaseFocus;
  const advanceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelAdvance = () => {
    if (advanceTimer.current !== null) clearTimeout(advanceTimer.current);
    advanceTimer.current = null;
  };

  useEffect(() => {
    if (!questionId) return;
    heldFocus.current = false;
    const owned = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest(`[${CONTROL}]`));
    const interaction = (event: Event) => {
      // Clicking non-focusable text can blur to body with no relatedTarget;
      // that deliberate outside interaction is not focus lost to disabled controls.
      if (event.type === "focusin" && event.target === document.body) return;
      heldFocus.current = owned(event.target);
    };
    const leaveWindow = () => {
      heldFocus.current = false;
    };
    document.addEventListener("pointerdown", interaction, true);
    document.addEventListener("focusin", interaction, true);
    window.addEventListener("blur", leaveWindow);
    const active = document.activeElement;
    if (
      focusOnArrival.current &&
      (!active || active === document.body ||
        (run && followsAnswer(run.getSnapshot(), active.getAttribute("data-native-answer"))))
    ) {
      headingRef.current?.focus({ preventScroll: true });
      heldFocus.current = true;
    }
    return () => {
      document.removeEventListener("pointerdown", interaction, true);
      document.removeEventListener("focusin", interaction, true);
      window.removeEventListener("blur", leaveWindow);
      if (advanceTimer.current !== null) clearTimeout(advanceTimer.current);
      advanceTimer.current = null;
      // The controls are gone. Restore only focus that belonged to them;
      // never steal it from another input.
      if (heldFocus.current && document.activeElement === document.body)
        releaseFocus.current(questionId);
    };
  }, [questionId, run]);

  useLayoutEffect(() => {
    if (
      questionId &&
      !editable &&
      heldFocus.current &&
      (document.activeElement === document.body ||
        document.activeElement?.closest(`[${CONTROL}]`))
    )
      statusRef.current?.focus();
  }, [editable, questionId]);

  // Paging keeps keyboard focus with the question being asked.
  const paged = useRef(index);
  useLayoutEffect(() => {
    if (paged.current === index) return;
    paged.current = index;
    if (heldFocus.current) headingRef.current?.focus({ preventScroll: true });
  }, [index]);

  if (!form || !run || !question || !answer) return null;

  const change = (next: NativeAnswer) =>
    run.editAnswer(
      form.target,
      form.answers.map((item) =>
        item.question_id === next.question_id ? next : item,
      ),
    );
  const go = (next: number) => {
    cancelAdvance();
    setPaging({
      identity,
      page: Math.max(0, Math.min(questions.length - 1, next)),
    });
  };
  const advance = () => {
    cancelAdvance();
    if (!canAdvance) return;
    if (last) void run.answer(form.target);
    else go(index + 1);
  };
  const pick = (label: string, auto: boolean) => {
    if (!editable) return;
    change(pickOption(question, answer, label));
    // Single choice with nothing typed: a deliberate pick moves on. The last
    // page waits for Submit; an answer is never sent without asking.
    if (
      auto &&
      !last &&
      !question.allow_multiple &&
      !answer.freeform_text?.trim()
    ) {
      cancelAdvance();
      advanceTimer.current = setTimeout(() => {
        advanceTimer.current = null;
        setPaging({ identity, page: index + 1 });
      }, AUTO_ADVANCE_MS);
    }
  };
  const back = () => go(index - 1);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target;
    if (
      event.nativeEvent.isComposing ||
      !(target instanceof HTMLElement) ||
      !target.closest(`[${CONTROL}]`)
    )
      return;
    // Buttons act on their own Enter/Space; none of them submits a form.
    if (target instanceof HTMLButtonElement) return;
    // Digits, and Enter on an empty answer, reach the option card first.
    const typed =
      target instanceof HTMLTextAreaElement && target.value.length > 0;
    const modified = event.altKey || event.ctrlKey || event.metaKey;
    if (event.key === "Enter" && !event.shiftKey && !modified) {
      // Never an implicit submission of the composer's own form.
      event.preventDefault();
      if (editable) advance();
      return;
    }
    if (event.key === "Escape" && index > 0 && !typed) {
      event.preventDefault();
      back();
    }
  };
  return {
    form,
    ids: {
      heading: `${prefix}-heading`,
      status: `${prefix}-status`,
      answer: `${prefix}-answer`,
    },
    index,
    count: questions.length,
    question,
    answer,
    last,
    editable,
    canAdvance,
    status: questionStatus(form, live),
    headingRef,
    statusRef,
    back,
    advance,
    pick,
    confirm: (label) => {
      if (!editable) return;
      cancelAdvance();
      if (question.allow_multiple) {
        if (hasAnswer(answer)) advance();
        else change(pickOption(question, answer, label));
        return;
      }
      change(pickOption(question, answer, label));
      if (last) void run.answer(form.target);
      else go(index + 1);
    },
    type: (text) => {
      cancelAdvance();
      change({ ...answer, freeform_text: text || null });
    },
    onKeyDown,
  };
}

/** The top of the composer shell while a question is open: prompt and choices. */
export function QuestionPrompt({
  wizard,
  requests = null,
}: {
  wizard: QuestionWizard;
  /** Pages through the pending requests. */
  requests?: OptionPager | null;
}) {
  const { form, question, answer, index, count, ids } = wizard;
  const questions: OptionPager | null =
    count > 1
      ? {
          index,
          total: count,
          noun: "question",
          onPrevious: index > 0 ? wizard.back : null,
          onNext: !wizard.last && wizard.canAdvance ? wizard.advance : null,
        }
      : null;
  // With requests paged in the corner, the question pages sit beside the title.
  const titlePager = requests && questions;
  const multiple = question.allow_multiple && question.options.length > 0;
  const options: NumberedOption[] = question.options.map((option) => ({
    id: option.label,
    label: option.label,
    detail: option.description || null,
    checked: answer.selected_options.includes(option.label),
  }));
  return (
    <section
      {...{ [CONTROL]: "" }}
      aria-labelledby={ids.heading}
      aria-describedby={ids.status}
      data-testid="coding-question-card"
      data-question-id={form.target.user_request_id}
      data-subscription={form.target.subscription}
      data-question-page={index + 1}
      className="min-w-0"
    >
      <NumberedOptionCard
        key={index}
        headingRef={wizard.headingRef}
        headingId={ids.heading}
        icon={<MessageCircleQuestionMark strokeWidth={1.75} />}
        title={question.prompt}
        subtitle={
          titlePager || multiple ? (
            <span className="flex items-center">
              {multiple && "Select any that apply"}
              {titlePager && <Pager {...titlePager} label="Question" />}
            </span>
          ) : null
        }
        pager={requests ?? questions}
        label={question.prompt}
        options={options}
        defaultSelected={Math.max(
          0,
          options.findIndex((option) => option.checked),
        )}
        disabled={!wizard.editable}
        onChoose={(option, via) =>
          via === "enter"
            ? wizard.confirm(option.id)
            : wizard.pick(option.id, true)
        }
      >
        {form.error && (
          <p
            role="alert"
            className="mx-1.5 break-words text-ui-12 text-destructive"
          >
            {form.error}
          </p>
        )}
        <output
          ref={wizard.statusRef}
          id={ids.status}
          tabIndex={-1}
          aria-live="polite"
          data-testid="coding-answer-status"
          className={
            wizard.status
              ? "mx-1.5 block rounded text-ui-12 text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              : "sr-only"
          }
        >
          {wizard.status || "Waiting for your answer"}
        </output>
      </NumberedOptionCard>
    </section>
  );
}

/** The composer's own input slot, answering the open question. */
export function QuestionAnswerInput({ wizard }: { wizard: QuestionWizard }) {
  const { question, answer } = wizard;
  const composerSurfaceRef = useSurfaceRef<HTMLTextAreaElement>(COMPOSER_SURFACE);
  const label = question.options.length
    ? "Additional or custom answer"
    : "Your answer";
  return (
    <div className="coding-prompt-editor">
      <textarea
        ref={composerSurfaceRef}
        {...{ [CONTROL]: "" }}
        id={wizard.ids.answer}
        aria-label={`${question.prompt} — ${label}`}
        aria-describedby={wizard.ids.status}
        placeholder={
          question.options.length
            ? answer.selected_options.length
              ? "Add details, or press Enter to use your choice"
              : "Pick an option, or type your own answer"
            : "Type your answer"
        }
        rows={1}
        disabled={!wizard.editable}
        className="aui-composer-input unsloth-composer-input max-h-60 [field-sizing:content] disabled:cursor-not-allowed"
        value={answer.freeform_text ?? ""}
        onChange={(event) => wizard.type(event.target.value)}
      />
    </div>
  );
}

/** Next / Submit answer, where Send sits. */
export function QuestionAnswerButton({ wizard }: { wizard: QuestionWizard }) {
  const submitting = wizard.form.status === "submitting";
  const label = wizard.last
    ? submitting
      ? "Submitting answer…"
      : "Submit answer"
    : "Next question";
  return (
    <Button
      {...{ [CONTROL]: "" }}
      type="button"
      size="icon"
      aria-label={label}
      title={wizard.last ? "Submit answer (Enter)" : "Next question (Enter)"}
      aria-describedby={wizard.ids.status}
      disabled={!wizard.canAdvance}
      data-testid={
        wizard.last ? "coding-submit-answer" : "coding-question-next"
      }
      className="aui-composer-send ml-1 size-8 shrink-0 rounded-full"
      onClick={wizard.advance}
    >
      {submitting ? (
        <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
      ) : wizard.last ? (
        <ArrowUp className="size-4" aria-hidden="true" />
      ) : (
        <ArrowRight className="size-4" aria-hidden="true" />
      )}
    </Button>
  );
}

/** The open question in the composer: choices at the top of the shell, the
 * answer in the input slot and Next / Submit where Send sits. */
function QuestionDecision({
  decision,
  state,
  run,
  slots,
  focusOnArrival,
  onReleaseFocus,
}: DecisionProps<"question">) {
  const wizard = useQuestionWizard({
    form: decision.form,
    run,
    live: questionLive(state, decision.form),
    focus: focusOnArrival,
    onReleaseFocus,
  });
  if (!wizard) return null;
  return (
    <div className="contents" onKeyDown={wizard.onKeyDown}>
      <QuestionPrompt
        wizard={wizard}
        requests={requestPager(decision.queue, run.showRequest)}
      />
      {slots.input &&
        createPortal(<QuestionAnswerInput wizard={wizard} />, slots.input)}
      {slots.action &&
        createPortal(<QuestionAnswerButton wizard={wizard} />, slots.action)}
    </div>
  );
}

export const questionDecision: DecisionView<"question"> = {
  Component: QuestionDecision,
  ownsInput: true,
};
