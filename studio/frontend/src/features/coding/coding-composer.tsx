// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { COMPOSER_SURFACE, useSurfaceRef } from "@/lib/surface-registry";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { useNativeFileDrop } from "@/features/native-intents";
import { ComposerPrimitive, useComposerRuntime } from "@assistant-ui/react";
import { flushResourcesSync } from "@assistant-ui/tap";
import {
  ArrowUp,
  Bot,
  Command,
  FileText,
  Folder,
  LoaderCircle,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { ComposerFeedbackHost } from "./coding-layout-context";
import { InlineFeedback } from "./inline-feedback";
import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import {
  discoverCodingFiles,
  discoverCodingSkills,
  discoverCodingSubagents,
} from "./api";
import {
  START_COMMANDS,
  offeredCommands,
  parseCodingCommand,
} from "./command-types";
import {
  type CodingFile,
  type CodingInputDraft,
  type CodingSkill,
  type CodingSubagent,
  type DraftImage,
  type FollowUpDelivery,
  IMAGE_LIMITS,
  IMAGE_TYPES,
  PROMPT_LIMIT,
  promptTooLong,
} from "./input";
import { InlineMention } from "./inline-mention";
import { type CompletionItem, CompletionList, mentionOptionId } from "./mention-list";
import {
  type CommandOption,
  type MentionOption,
  commandItems,
  commandQuery,
  mentionCategories,
  type MentionCategory,
  mentionGroups,
  mentionItems,
  mentionQuery,
  mentionStatus,
  stepMention,
} from "./mention-menu";
import { useComposerPillFit } from "@/hooks/use-composer-pill-fit";
import { composerMinHeight, useComposerMaxRows } from "@/hooks/use-composer-rows";
import { useUiSpaceScale } from "@/hooks/use-ui-space-scale";
import { markComposerScrollEdges } from "@/lib/composer-scroll-fade";
import { FollowUpMenu, PendingFollowUps } from "./follow-ups";
import { FOLLOW_UP_DELIVERIES, useFollowUpDelivery } from "./use-follow-up-delivery";
import { ComposerDecisionHost, decisionOwnsInput } from "./composer-decisions";
import type { GoalDraftValues } from "./goal";
import { GoalDraftChips, LandingGoalDraft, openGoalDraft } from "./goal-draft";
import { composerToolbarChips } from "./composer-toolbar";
import { ComposerActions } from "./composer-actions";
import { submitCodingDraft } from "./run-runtime";
import {
  type CodingRun,
  type CodingRunState,
  codingStopTarget,
} from "./run-session";
import { composerDecision, composerPlaceholder } from "./workspace-model";

const LIST_ID = "coding-mention-options";

function SendArrow() {
  return (
    <ArrowUp
      className="unsloth-send-icon aui-composer-send-icon size-[calc(21px*var(--ui-space-scale,1))] stroke-2"
      aria-hidden="true"
    />
  );
}

const megabytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
    : `${Math.max(1, Math.round(bytes / 1024))} KiB`;
interface Catalog {
  skills: CodingSkill[];
  subagents: CodingSubagent[];
  skillStatus: string | null;
  subagentStatus: string | null;
}
const failure = (reason: unknown, what: string) =>
  `${reason instanceof Error ? reason.message : `${what} discovery failed.`} Retry.`;
type Menu = {
  kind: "mention" | "command";
  fromActions?: boolean;
  start: number;
  end: number;
  query: string;
};
const parent = (path: string) => {
  const cut = path.replace(/\/+$/, "").lastIndexOf("/");
  return cut > 0 ? path.slice(0, cut) : "";
};
const leaf = (path: string) =>
  path.replace(/\/+$/, "").split("/").pop() || path;

function mentionItem(option: MentionOption): CompletionItem {
  const { choice } = option;
  if (choice.kind === "file")
    return {
      id: option.id,
      kind: "file",
      path: choice.file.path,
      fileKind: choice.file.kind,
      icon: choice.file.kind === "directory" ? Folder : FileText,
      label: leaf(choice.file.path),
      detail: parent(choice.file.path),
      disabled: option.disabled,
    };
  return {
    id: option.id,
    kind: choice.kind,
    icon: choice.kind === "skill" ? Sparkles : Bot,
    label: option.label,
    detail: option.description,
    disabled: option.disabled,
  };
}
const commandItem = (option: CommandOption): CompletionItem => ({
  id: option.id,
  kind: "command",
  icon: Command,
  label: option.label,
  detail: option.description,
  disabled: null,
});

export function CodingComposer({
  conversationId,
  run,
  state,
  draft,
  canEdit,
  sendBlocked,
  inputRef,
  modelPicker,
  onStart,
  starting = false,
  autoSend = false,
  pendingFirstSend = autoSend,
  autoSendTarget,
  onAutoSent,
  onStartGoal,
  carriedGoal = null,
  onGoalCarried,
  footer,
  questionFocus = false,
  onQuestionFocusRelease,
}: {
  conversationId: string | null;
  run: CodingRun | null;
  state: CodingRunState | null;
  draft: CodingInputDraft;
  /** Typing is allowed whenever an owner exists; Send has its own gate. */
  canEdit: boolean;
  sendBlocked: string | null;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  modelPicker?: React.ReactNode;
  /** New conversation: Send creates the conversation first. */
  onStart?: () => void;
  starting?: boolean;
  /** Send the carried new-conversation draft once this owner accepts it. */
  autoSend?: boolean;
  pendingFirstSend?: boolean;
  autoSendTarget?: { provider?: string; model?: string } | null;
  onAutoSent?: () => void;
  /** New conversation: Start goal creates the conversation, which starts the goal. */
  onStartGoal?: (goal: GoalDraftValues) => void;
  /** The goal written on the landing, for the chat just created from it. */
  carriedGoal?: { values: GoalDraftValues; start: boolean } | null;
  onGoalCarried?: () => void;
  footer?: React.ReactNode;
  /** A newly asked native question may take focus (following latest activity). */
  questionFocus?: boolean;
  /** Answer controls holding focus went away; place focus deliberately. */
  onQuestionFocusRelease?: (questionId: string) => void;
}) {
  const composer = useComposerRuntime();
  const { pillRowRef, pillCompact } = useComposerPillFit(false);
  const input = inputRef;
  const composerSurfaceRef = useSurfaceRef(COMPOSER_SURFACE, input);
  const mirror = useRef<HTMLDivElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const model = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  const [catalog, setCatalog] = useState<Catalog>({
    skills: [],
    subagents: [],
    skillStatus: null,
    subagentStatus: null,
  });
  const [found, setFound] = useState<{
    query: string;
    files: CodingFile[];
    truncated?: boolean;
    error: string | null;
  } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [category, setCategory] = useState<MentionCategory>("all");
  const [menu, setMenu] = useState<Menu | null>(null);
  // Escape/selection close synchronously; a late selection event must not reopen.
  const menuOpen = useRef(false);
  // Escape suppresses further typing in the same token. A completed
  // command no longer owns that position in the prompt.
  const dismissed = useRef<Pick<Menu, "kind" | "start"> | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [feedbackHost, setFeedbackHost] = useState<HTMLDivElement | null>(null);
  const [mentionError, setMentionError] = useState<string | null>(null);
  const [preview, setPreview] = useState<DraftImage | null>(null);
  const connected = state?.connection === "connected";
  const landing = Boolean(onStart);
  const scale = useUiSpaceScale();
  const minHeight = composerMinHeight(scale, landing, landing);
  const maxRows = useComposerMaxRows(24 * scale);
  const [editorHeight, setEditorHeight] = useState(0);
  // The landing's goal draft; the chat it starts opens it as its own.
  const [landingGoal, setLandingGoal] = useState(false);
  const composing = useRef(false);
  // The shipped primitive suppresses composer updates during IME input. Keep
  // its controlled DOM value locally until compositionend commits it natively.
  const [compositionText, setCompositionText] = useState<string | null>(null);
  const pendingEdit = useRef<{
    text: string;
    start: number;
    end: number;
    type: string;
  } | null>(null);
  useEffect(() => {
    const node = input.current;
    if (!node) return;
    // Capture only: publishing here would render the old controlled value before
    // assistant-ui's React onChange has accepted the browser edit.
    const before = (event: InputEvent) => {
      if (!event.isComposing && node.selectionStart === node.selectionEnd &&
          (event.inputType === "deleteContentBackward" || event.inputType === "deleteContentForward")) {
        const caret = node.selectionStart;
        const backward = event.inputType === "deleteContentBackward";
        const mention = draft.getSnapshot().mentions.find((m) =>
          backward ? m.end === caret : m.start === caret,
        );
        if (mention) node.setSelectionRange(mention.start, mention.end);
      }
      pendingEdit.current = {
        text: node.value,
        start: node.selectionStart,
        end: node.selectionEnd,
        type: event.inputType,
      };
    };
    node.addEventListener("beforeinput", before);
    return () => {
      node.removeEventListener("beforeinput", before);
      pendingEdit.current = null;
    };
  }, [draft, input]);
  // The draft can outlive a composer (a conversation created from the landing
  // takes the landing's draft over). A new, empty composer shows its text; a
  // composer that already has text is never overwritten.
  useEffect(() => {
    const { text } = draft.getSnapshot();
    if (text && !composer.getState().text) composer.setText(text);
    return draft.subscribe((insertedText) => {
      if (insertedText !== undefined) {
        composer.setText(insertedText);
        input.current?.focus();
      }
    });
  }, [composer, draft, input]);
  // The first message typed before the conversation existed is sent exactly
  // once, through the ordinary Send path, when this owner can accept it.
  const autoSent = useRef(false);
  const tooLong = promptTooLong(model.text);
  useEffect(() => {
    if (!autoSend || autoSent.current || !connected) return;
    // A native model change can arrive between rendering the new chat and
    // this effect. Check the owner again before handing the draft to Send.
    const route = run?.getSnapshot().native?.configuration;
    if (autoSendTarget && !route) return;
    if (autoSendTarget &&
      (route?.provider !== autoSendTarget.provider || route?.model !== autoSendTarget.model)) {
      // A replacement may be chosen while the first send waits. Keep the
      // draft editable and require an explicit Send on the new route.
      autoSent.current = true;
      onAutoSent?.();
      return;
    }
    if (tooLong) {
      autoSent.current = true;
      onAutoSent?.();
      return;
    }
    if (sendBlocked || model.reading.length) return;
    autoSent.current = true;
    onAutoSent?.();
    if (composer.getState().text.trim()) composer.send();
  }, [
    autoSend,
    autoSendTarget,
    run,
    state?.native?.configuration,
    connected,
    sendBlocked,
    model.reading.length,
    tooLong,
    composer,
    onAutoSent,
  ]);
  useEffect(() => {
    if (!conversationId || !connected) return;
    const abort = new AbortController();
    void Promise.allSettled([
      discoverCodingSkills(conversationId, abort.signal),
      discoverCodingSubagents(conversationId, abort.signal),
    ]).then(([skills, subagents]) => {
      if (abort.signal.aborted) return;
      setCatalog((prior) => ({
        ...prior,
        skills: skills.status === "fulfilled" ? skills.value.skills : [],
        subagents:
          subagents.status === "fulfilled" ? subagents.value.subagents : [],
        skillStatus:
          skills.status === "rejected" ? failure(skills.reason, "Skill") : null,
        subagentStatus:
          subagents.status === "rejected"
            ? failure(subagents.reason, "Subagent")
            : null,
      }));
    });
    return () => abort.abort();
  }, [conversationId, connected, refresh]);
  // A quoted reference is being typed as `@"path…`; search the path itself.
  const fileQuery =
    menu?.kind === "mention" ? menu.query.replace(/^"/, "") : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh is the Retry trigger.
  useEffect(() => {
    if (!conversationId || !connected || fileQuery === null) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void discoverCodingFiles(conversationId, fileQuery, abort.signal)
        .then((result) => {
          if (abort.signal.aborted) return;
          setFound({ query: fileQuery, files: result.files, truncated: result.truncated, error: null });
        })
        .catch((reason: unknown) => {
          if (abort.signal.aborted) return;
          setFound({
            query: fileQuery,
            files: [],
            error: failure(reason, "File"),
          });
        });
    }, 80);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [conversationId, connected, fileQuery, refresh]);
  const mode = state?.native?.configuration.mode;
  const busy = Boolean(state?.native?.active_request || state?.stopping);
  // A new chat has no registry yet; it offers what it can start with.
  const commands = landing
    ? [...START_COMMANDS]
    : offeredCommands(state?.commands ?? null, mode);
  // Only the result for the current query may be selected.
  const fileCatalog = {
    ...catalog,
    files: found && found.query === fileQuery ? found.files : [],
    fileStatus:
      found?.query === fileQuery && found
        ? found.error
        : fileQuery === null
          ? null
          : "Searching…",
  };
  const groups =
    menu?.kind === "mention"
      ? mentionGroups(fileCatalog, menu.query, mode)
      : [];
  const filteredGroups = category === "all" ? groups : groups.filter((group) => group.kind === category);
  const mentions = !menu?.query && category === "all"
    ? mentionCategories.flatMap((kind) => groups.find((group) => group.kind === kind)?.options.slice(0, 4) ?? [])
    : mentionItems(filteredGroups, menu?.query ?? "");
  const switchCategory = (next: MentionCategory) => {
    setCategory(next);
    setHighlightedId(null);
  };
  const commandOptions =
    menu?.kind === "command" ? commandItems(commands, menu.query, busy) : [];
  const items: CompletionItem[] =
    menu?.kind === "mention"
      ? mentions.map(mentionItem)
      : commandOptions.map(commandItem);
  const status =
    menu?.kind === "mention"
      ? mentionStatus(filteredGroups, menu.query)
      : state?.discoveringCommands && !state.commands
        ? "Loading commands…"
        : (state?.commandError ?? "No matching commands");
  const highlighted = items.findIndex((item) => item.id === highlightedId && !item.disabled);
  const active = highlighted >= 0 ? highlighted : stepMention(items, null, 1);
  const setActive = (index: number | null) => setHighlightedId(index === null ? null : items[index]?.id ?? null);
  const current = active !== null ? items[active] : undefined;
  const close = (dismiss = false) => {
    menuOpen.current = false;
    dismissed.current = dismiss && !menu?.fromActions ? menu : null;
    setMenu(null);
    setCategory("all");
    setActive(null);
  };
  const focus = () => requestAnimationFrame(() => input.current?.focus());
  // A goal draft has no accepted answer row. Its prompt is already mounted
  // when the draft releases focus, unless the user has left this composer.
  const resumePrompt = () => {
    if (document.activeElement === document.body)
      input.current?.focus({ preventScroll: true });
  };
  // The shipped setText reaches the DOM on a later macrotask, which queued
  // keystrokes overtake under load; React's commit then restores their stale
  // caret. Commit text and caret before the next input event is handled.
  const commitText = (text: string, cursor: number) => {
    flushSync(() => {
      flushResourcesSync(() => composer.setText(text));
    });
    const node = input.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(cursor, cursor);
  };
  const selectMention = (option: MentionOption) => {
    const node = input.current;
    const text = node?.value ?? composer.getState().text;
    draft.syncText(text);
    // The live token at the caret, not a possibly older rendered menu range.
    const live = node && !menu?.fromActions ? mentionQuery(text, node.selectionStart) : null;
    const start = live?.start ?? menu?.start ?? text.length;
    const end = live?.end ?? menu?.end ?? start;
    try {
      const next = draft.selectMention(option.choice, start, end);
      setMentionError(null);
      close();
      commitText(next.text, next.cursor);
    } catch (reason) {
      close(true);
      setMentionError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const selectCommand = (option: CommandOption) => {
    const node = input.current;
    const text = node?.value ?? composer.getState().text;
    const live = node ? commandQuery(text, node.selectionStart) : null;
    const start = live?.start ?? menu?.start ?? 0;
    const end = live?.end ?? menu?.end ?? text.length;
    if (option.name === "goal" && (run || (landing && onStartGoal))) {
      // A goal is written in its own draft, not as command text.
      const rest = `${text.slice(0, start)}${text.slice(end).replace(/^\s+/, "")}`;
      draft.syncText(text);
      draft.syncText(rest, { start, end });
      close();
      commitText(rest, start);
      if (run) openGoalDraft(run, restoreObjective);
      else setLandingGoal(true);
      return;
    }
    const token = `/${option.name} `;
    const next = `${text.slice(0, start)}${token}${text.slice(end).replace(/^\s+/, "")}`;
    draft.syncText(text);
    draft.syncText(next, { start, end });
    close();
    commitText(next, start + token.length);
  };
  /** A new goal left unstarted keeps its objective as prompt text. */
  function restoreObjective(objective: string) {
    const prompt = input.current?.value ?? "";
    const next = prompt.trim() ? `${prompt}\n${objective}` : objective;
    draft.syncText(next);
    commitText(next, next.length);
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: opened once, as the chat arrives.
  useEffect(() => {
    if (!run || !carriedGoal) return;
    onGoalCarried?.();
    const target = autoSendTarget?.provider && autoSendTarget.model
      ? { provider: autoSendTarget.provider, model: autoSendTarget.model }
      : undefined;
    openGoalDraft(run, restoreObjective, carriedGoal, target);
  }, [run, carriedGoal]);
  const select = (index: number) => {
    if (menu?.kind === "mention" && mentions[index])
      selectMention(mentions[index]);
    else if (menu?.kind === "command" && commandOptions[index])
      selectCommand(commandOptions[index]);
  };
  function mentionKey(event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) {
    if (menu?.kind !== "mention" || event.nativeEvent.isComposing) return false;
    switch (event.key) {
      case "Tab": {
        const next = mentionCategories.indexOf(category) + (event.shiftKey ? -1 : 1);
        switchCategory(mentionCategories[(next + mentionCategories.length) % mentionCategories.length]);
        break;
      }
      case "ArrowUp":
      case "ArrowDown":
        setActive(stepMention(items, active, event.key === "ArrowDown" ? 1 : -1));
        break;
      case "Enter":
        if (event.shiftKey && event.currentTarget === input.current) return false;
        if (current && !current.disabled) select(active ?? 0);
        break;
      case "Escape":
        close(true);
        input.current?.focus();
        break;
      default:
        return false;
    }
    event.preventDefault();
    return true;
  }
  const openAt = (next: Menu) => {
    menuOpen.current = true;
    setMenu(next);
    if (next.kind === "command" && run && !state?.commands)
      void run.discoverCommands();
    setHighlightedId(null);
  };
  const changed = (node: HTMLTextAreaElement, syncText = true) => {
    // Selection notifications can observe the previous DOM value while the
    // native composer applies setText. They must never undo a selected mention.
    if (syncText) {
      const text = node.value;
      const previous = pendingEdit.current;
      pendingEdit.current = null;
      // React batches this notification with ComposerPrimitive.Input's own
      // onChange. Never publish from a native input listener ahead of it, or
      // setText here: that can restore old text or move the browser's caret.
      if (previous && previous.text === draft.getSnapshot().text) {
        let { start, end } = previous;
        const delta = text.length - previous.text.length;
        let known =
          previous.type.startsWith("insert") ||
          previous.type.startsWith("delete");
        if (start === end && previous.type.startsWith("delete")) {
          if (previous.type.endsWith("Backward")) start += delta;
          else if (previous.type.endsWith("Forward")) end -= delta;
          else known = false;
        }
        draft.syncText(text, known ? { start, end } : undefined);
      } else {
        draft.syncText(text);
      }
    } else if (node.value !== draft.getSnapshot().text) return;
    // Mentions need the session catalog. Commands like /plan also work on the first prompt.
    const mention = conversationId
      ? mentionQuery(node.value, node.selectionStart)
      : null;
    const command =
      run || landing ? commandQuery(node.value, node.selectionStart) : null;
    const query: Menu | null = mention
      ? { kind: "mention", ...mention }
      : command
        ? { kind: "command", ...command }
        : null;
    if (!query) {
      dismissed.current = null;
      if (menuOpen.current) close();
    } else if (
      dismissed.current?.kind !== query.kind ||
      dismissed.current.start !== query.start
    ) {
      dismissed.current = null;
      if (
        !menuOpen.current ||
        menu?.kind !== query.kind ||
        menu.query !== query.query ||
        menu.start !== query.start
      )
        openAt(query);
    }
  };
  const followUp = (delivery: FollowUpDelivery) => {
    const text = input.current?.value ?? composer.getState().text;
    if (!run || !text.trim() || blocked) return;
    void submitCodingDraft(run, text, draft, delivery);
    commitText("", 0);
  };
  const followUps = useFollowUpDelivery();
  const attach = (selected: File[]) => {
    void draft.attach(selected);
  };
  // Web drops and the desktop app's native drops land in the same draft.
  const {
    ref: dropRef,
    dragging,
    dragHandlers,
  } = useNativeFileDrop({
    onFiles: attach,
    accept: ".png,.jpg,.jpeg,.webp,.gif",
    disabled: !canEdit,
  });
  const blocked = sendBlocked ?? (model.reading.length
    ? "Wait for attached files to finish reading."
    : tooLong ? PROMPT_LIMIT : null);
  // A decision that answers through the input takes its slot and Send's; the
  // ordinary prompt and its draft stay mounted underneath.
  const decision = state ? composerDecision(state) : null;
  const ownsInput = decisionOwnsInput(decision) || (landing && landingGoal);
  const actionsDisabled = !canEdit || ownsInput || starting || pendingFirstSend;
  useLayoutEffect(() => {
    if (menu && actionsDisabled) close();
  });
  useLayoutEffect(() => {
    // A hidden prompt can stay focused until paint. Release it before the
    // incoming decision checks for free focus, leaving other controls alone.
    const prompt = input.current;
    if (ownsInput && prompt && prompt.ownerDocument.activeElement === prompt)
      prompt.blur();
  }, [input, ownsInput]);
  const [inputSlot, setInputSlot] = useState<HTMLElement | null>(null);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  return (
    <ComposerPrimitive.Root
      className="aui-composer-root unsloth-composer-shell relative flex w-full min-w-0 flex-col peer-data-[expanded=true]/goal:[--coding-approval-reserve:33.5rem]"
      aria-label="Code composer"
      onSubmit={(event) => {
        // An open question never submits the prompt form (Enter or a button).
        if (blocked || landing || ownsInput) event.preventDefault();
      }}
    >
      {menu && (
        <CompletionList
          id={LIST_ID}
          label={menu.kind === "mention" ? "Mentions" : "Commands"}
          filter={menu.kind === "mention" ? {
            value: category,
            search: (query) => {
              setMenu({ ...menu, query });
              setHighlightedId(null);
            },
            onSearchKey: mentionKey,
            leaveSearch: (next) => {
              if (next !== input.current) close();
            },
            select: switchCategory,
            tabs: mentionCategories.map((kind) => ({
              kind,
              count: kind === "all"
                ? groups.reduce((sum, group) => sum + group.options.length, 0)
                : groups.find((group) => group.kind === kind)?.options.length ?? 0,
              more: (kind === "all" || kind === "file") && found?.query === fileQuery && Boolean(found?.truncated),
            })),
          } : undefined}
          items={items}
          query={menu.query.replace(/^"/, "")}
          active={active}
          status={status}
          onSelect={select}
          onActive={setActive}
          onRetry={() =>
            menu.kind === "mention"
              ? setRefresh((value) => value + 1)
              : void run?.discoverCommands()
          }
        />
      )}
      {state && run && <PendingFollowUps state={state} run={run} />}
      <div ref={setFeedbackHost} className="empty:hidden" />
      {run && state?.permissionNotice && (
        <InlineFeedback message={state.permissionNotice} dismiss={() => run.setPermissionNotice(null)} />
      )}
      {tooLong && <p role="alert" className="text-sm text-destructive">{PROMPT_LIMIT}</p>}
      {model.attachmentErrors.length > 0 && (
        <InlineFeedback
          message={model.attachmentErrors.join("\n")}
          dismiss={draft.dismissAttachmentErrors}
        />
      )}
      {mentionError && (
        <InlineFeedback message={mentionError} dismiss={() => setMentionError(null)} />
      )}
      <div
        ref={dropRef}
        className={`unsloth-composer-surface min-w-0 ${dragging ? "ring-2 ring-primary/60" : ""}`}
        data-testid="coding-composer-surface"
        data-decision={decision?.kind}
        {...dragHandlers}
      >
        {state && run && decision && (
          <ComposerDecisionHost
            decision={decision}
            state={state}
            run={run}
            slots={{ input: inputSlot, action: actionSlot }}
            focusOnArrival={questionFocus}
            onReleaseFocus={
              decision.kind === "goal_draft"
                ? resumePrompt
                : onQuestionFocusRelease ?? (() => focus())
            }
          />
        )}
        {landing && landingGoal && onStartGoal && (
          <LandingGoalDraft
            draftKey={draft}
            starting={starting}
            blocked={sendBlocked}
            onLeave={(restore) => {
              setLandingGoal(false);
              if (restore !== null) restoreObjective(restore);
            }}
            onStart={onStartGoal}
            slots={{ input: inputSlot, action: actionSlot }}
            onReleaseFocus={resumePrompt}
          />
        )}
        {(model.images.length > 0 ||
          model.reading.length > 0) && (
          <div className="mx-1 mb-1 flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
            {model.images.length > 0 && (
              <ul aria-label="Attached images" className="contents">
                {model.images.map((image) => (
                  <li
                    key={image.id}
                    className="flex min-w-0 max-w-full items-center gap-1 rounded-xl bg-muted/70 p-1 pr-1.5 dark:bg-accent"
                  >
                    <button
                      type="button"
                      className="flex min-w-0 items-center gap-2 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={`Inspect ${image.filename}`}
                      onClick={() => setPreview(image)}
                    >
                      <img
                        src={`data:${image.mime_type};base64,${image.data}`}
                        alt=""
                        className="size-8 shrink-0 rounded-lg object-cover"
                      />
                      <span className="min-w-0">
                        <span className="block max-w-36 truncate text-xs">
                          {image.filename}
                        </span>
                        <span className="block text-ui-11 text-muted-foreground">
                          {megabytes(image.bytes)}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="shrink-0 rounded-full p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                      aria-label={`Remove ${image.filename}`}
                      disabled={!canEdit}
                      onClick={() => {
                        draft.removeImage(image.id);
                        focus();
                      }}
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {model.reading.map((item) => (
              <output
                key={item.id}
                className="flex items-center gap-2 rounded-xl bg-muted/70 px-2.5 py-2 text-xs dark:bg-accent"
              >
                <LoaderCircle
                  className="size-3.5 animate-spin"
                  aria-hidden="true"
                />
                Reading {item.filename}
              </output>
            ))}
          </div>
        )}
        <div
          className="unsloth-composer-line"
          data-expanded="true"
        >
          <div ref={setInputSlot} className="contents" />
          <div
            className="unsloth-composer-editor coding-prompt-editor"
            data-new-chat={landing || undefined}
            style={{
              "--composer-editor-height": `${model.text || compositionText ? Math.max(minHeight, editorHeight) : minHeight}px`,
            } as React.CSSProperties}
            // The answer takes the input slot; the prompt and its draft stay mounted.
            hidden={ownsInput}
            data-decorated={(compositionText === null && model.mentions.length > 0) || undefined}>
            {compositionText === null && model.mentions.length > 0 && (
              <div
                ref={(layer) => {
                  mirror.current = layer;
                  if (layer && input.current) layer.scrollTop = input.current.scrollTop;
                }}
                className="unsloth-composer-input coding-mention-mirror"
                data-testid="coding-inline-mentions"
                aria-hidden="true"
              >
                {model.mentions.map((mention, index) => (
                  <Fragment key={mention.start}>
                    {model.text.slice(index ? model.mentions[index - 1].end : 0, mention.start)}
                    <InlineMention
                      mention={mention}
                      ineligible={mention.kind === "subagent" && mode === "plan" &&
                        catalog.subagents.some((a) => a.name === mention.name && !a.plan_eligible)}
                    />
                  </Fragment>
                ))}
                {model.text.slice(model.mentions[model.mentions.length - 1].end)}
                {"\u200b"}
              </div>
            )}
            <ComposerPrimitive.Input
              ref={composerSurfaceRef}
              className="aui-composer-input unsloth-composer-input disabled:cursor-not-allowed"
              aria-label="Code prompt"
              role={menu ? "combobox" : undefined}
              aria-autocomplete={menu ? "list" : undefined}
              aria-haspopup={menu ? "listbox" : undefined}
              aria-describedby="coding-send-explanation coding-image-support"
              aria-controls={menu ? LIST_ID : undefined}
              aria-expanded={menu ? true : undefined}
              aria-activedescendant={
                menu && current ? mentionOptionId(LIST_ID, active ?? 0) : undefined
              }
              placeholder={composerPlaceholder(state, decision)}
              submitMode={landing ? "none" : "enter"}
              disabled={!canEdit}
              minRows={1}
              maxRows={maxRows}
              onHeightChange={(height) => {
                setEditorHeight(height);
                if (input.current) markComposerScrollEdges(input.current);
              }}
              onInputCapture={(event) => markComposerScrollEdges(event.currentTarget)}
              onFocusCapture={(event) => markComposerScrollEdges(event.currentTarget)}
              addAttachmentOnPaste={false}
              cancelOnEscape={false}
              unstable_focusOnThreadSwitched={false}
              unstable_focusOnRunStart={false}
              unstable_focusOnScrollToBottom={false}
              {...(compositionText === null ? {} : { value: compositionText })}
              onScroll={(event) => {
                markComposerScrollEdges(event.currentTarget);
                if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
              }}
              onChange={(event) => {
                if (
                  composing.current ||
                  (event.nativeEvent as InputEvent).isComposing
                ) {
                  setCompositionText(event.currentTarget.value);
                } else {
                  changed(event.currentTarget);
                }
              }}
              onCompositionStart={(event) => {
                composing.current = true;
                setCompositionText(event.currentTarget.value);
              }}
              onCompositionEnd={(event) => {
                composing.current = false;
                setCompositionText(null);
                changed(event.currentTarget);
              }}
              onBlur={(event) => {
                if (menuOpen.current && event.relatedTarget?.id !== LIST_ID + "-search") close();
              }}
              onSelect={(event) => {
                if (menuOpen.current) changed(event.currentTarget, false);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (menuOpen.current) {
                  if (mentionKey(event)) return;
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    setActive(
                      stepMention(
                        items,
                        active,
                        event.key === "ArrowDown" ? 1 : -1,
                      ),
                    );
                    return;
                  }
                  // An incomplete catalog cannot tell a full command from a prefix.
                  // Enter preserves that intent; Tab still completes explicitly.
                  const command =
                    menu?.kind === "command"
                      ? parseCodingCommand(event.currentTarget.value)
                      : null;
                  // A bare /goal opens the goal draft, as picking it from the menu does.
                  const goalDraft =
                    (run || (landing && onStartGoal)) && command?.name === "goal" && !command.tail.trim();
                  const typed =
                    event.key === "Enter" &&
                    command !== null &&
                    command.name.length > 0 &&
                    !goalDraft &&
                    (!(landing || state?.commands) ||
                      commands.some(
                        ({ name, aliases }) =>
                          name === command.name || aliases.includes(command.name),
                      ));
                  if (
                    ((event.key === "Enter" && !event.shiftKey) ||
                      event.key === "Tab") &&
                    current &&
                    !current.disabled &&
                    !typed
                  ) {
                    event.preventDefault();
                    select(active ?? 0);
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    close(true);
                    return;
                  }
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  if (blocked) event.preventDefault();
                  else if (busy) {
                    event.preventDefault();
                    followUp(
                      event.metaKey || event.ctrlKey
                        ? followUps.opposite
                        : followUps.delivery,
                    );
                  } else if (landing) {
                    event.preventDefault();
                    if (!starting && model.text.trim()) onStart?.();
                  }
                }
              }}
              onPaste={(event) => {
                const selected = Array.from(event.clipboardData.files);
                if (selected.length) {
                  event.preventDefault();
                  if (canEdit) attach(selected);
                }
              }}
            />
          </div>
          <div className="unsloth-composer-left" ref={pillRowRef} data-pill-compact={pillCompact}>
            <div className={decision?.kind === "goal_draft" || landingGoal ? "hidden" : "contents"}>
              <ComposerActions
                draft={draft}
                disabled={actionsDisabled}
                canMention={Boolean(conversationId && connected)}
                input={input}
                attach={() => files.current?.click()}
                commitText={commitText}
                mention={() => {
                  const node = input.current;
                  if (!node) return;
                  setCategory("all");
                  flushSync(() => openAt({
                    kind: "mention", fromActions: true, query: "", start: node.selectionStart, end: node.selectionEnd,
                  }));
                  document.getElementById(LIST_ID + "-search")?.focus();
                }}
              />
            </div>
            {busy && (
              <FollowUpMenu
                delivery={followUps.delivery}
                shortcut={followUps.shortcut}
                onChoose={(delivery) => {
                  followUps.choose(delivery);
                  focus();
                }}
              />
            )}
            {run &&
              state &&
              composerToolbarChips.map(({ id, Chip }) => (
                <Chip key={id} state={state} run={run} />
              ))}
            {landing && landingGoal && <GoalDraftChips draftKey={draft} />}
          </div>
          <div className="aui-composer-action-wrapper flex min-w-0 shrink items-center gap-1.5">
            <ComposerFeedbackHost.Provider value={feedbackHost}>
              {modelPicker}
            </ComposerFeedbackHost.Provider>
            {busy ? (
              <>
                <Button
                  type="button"
                  size="icon"
                  aria-label={
                    state?.stopping
                      ? "Stopping…"
                      : state?.retryStop
                        ? "Retry Stop for same request"
                        : "Stop"
                  }
                  title={state?.stopping ? "Stopping" : "Stop"}
                  disabled={!codingStopTarget(state)}
                  variant="primary"
                  className="aui-composer-cancel ml-1.5 size-9 shrink-0 rounded-full"
                  onClick={() => void run?.stop()}
                >
                  {state?.stopping ? (
                    <LoaderCircle
                      className="size-4 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Square
                      className="size-3.5 fill-current"
                      aria-hidden="true"
                    />
                  )}
                </Button>
                {!ownsInput && model.text.trim() && (
                  <Button
                    type="button"
                    size="icon"
                    aria-label={FOLLOW_UP_DELIVERIES[followUps.delivery].action}
                    title={blocked ?? followUps.hint}
                    disabled={Boolean(blocked)}
                    aria-describedby="coding-send-explanation"
                    data-follow-up={followUps.delivery}
                    variant="primary"
                    className="aui-composer-send size-9 shrink-0 rounded-full"
                    onClick={() => followUp(followUps.delivery)}
                  >
                    <SendArrow />
                  </Button>
                )}
              </>
            ) : ownsInput ? null : landing ? (
              <Button
                type="button"
                size="icon"
                aria-label="Send"
                title={blocked ?? "Send (Enter)"}
                disabled={Boolean(blocked) || starting || !model.text.trim()}
                aria-describedby="coding-send-explanation"
                variant="primary"
                className="aui-composer-send ml-1.5 size-9 shrink-0 rounded-full"
                onClick={() => onStart?.()}
              >
                {starting ? (
                  <LoaderCircle
                    className="size-4 animate-spin"
                    aria-label="Starting conversation"
                  />
                ) : (
                  <SendArrow />
                )}
              </Button>
            ) : (
              <ComposerPrimitive.Send asChild={true}>
                <Button
                  type="submit"
                  size="icon"
                  aria-label="Send"
                  title={blocked ?? "Send (Enter)"}
                  // Omit otherwise: assistant-ui's own empty/running gate applies.
                  {...(blocked ? { disabled: true } : {})}
                  aria-describedby="coding-send-explanation"
                  variant="primary"
                  className="aui-composer-send ml-1.5 size-9 shrink-0 rounded-full"
                >
                  <SendArrow />
                </Button>
              </ComposerPrimitive.Send>
            )}
            <span ref={setActionSlot} className="contents" />
          </div>
        </div>
        <input
          ref={files}
          type="file"
          accept={IMAGE_TYPES.join(",")}
          multiple={true}
          className="sr-only"
          tabIndex={-1}
          aria-label="Image files"
          disabled={!canEdit}
          onChange={(event) => {
            const selected = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (selected.length) attach(selected);
          }}
        />
        <p id="coding-image-support" className="sr-only">
          {IMAGE_LIMITS}. The model must support images.
        </p>
        <p id="coding-send-explanation" className="sr-only">
          {blocked ??
            (busy
              ? `${followUps.hint}. Stop ends the running work.`
              : conversationId
                ? "Enter sends. Type / for commands and @ to mention files, skills or agents. Leaving this chat doesn't stop its work."
                : "Enter starts a new conversation.")}
        </p>
      </div>
      {footer}
      <Dialog
        open={Boolean(preview)}
        onOpenChange={(open) => {
          if (!open) {
            setPreview(null);
            focus();
          }
        }}
      >
        <DialogContent>
          <DialogTitle className="break-all pr-5">
            {preview?.filename}
          </DialogTitle>
          <DialogDescription>Attachment preview</DialogDescription>
          {preview && (
            <img
              src={`data:${preview.mime_type};base64,${preview.data}`}
              alt={preview.filename}
              className="max-h-[60dvh] w-full object-contain"
            />
          )}
        </DialogContent>
      </Dialog>
    </ComposerPrimitive.Root>
  );
}
