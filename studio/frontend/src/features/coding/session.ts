// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import type { PermissionMode } from "../chat/stores/chat-runtime-store";
import { parseCodingCommand } from "./command-types.ts";
import { type CodingInputDraft, createInputDraft } from "./input.ts";
import type { PermissionChange } from "./run-types.ts";
import type { GoalDraftValues } from "./goal.ts";
import { handoffBlockedReason, handoffContextError } from "./model-handoff.ts";
import { codingPlanDecisionReason, type CodingRunState } from "./run-session.ts";
import { plainTitle } from "./plan-model.ts";
import type { CodingMode, NativePlan } from "./plan-types.ts";
import { type CodingConfigurationChange, type CodingProviderChoice, findCodingModel, studioConnectionBlockedReason } from "./model-selection.ts";
import {
  type CodingSelection,
  DEFAULT_MODEL_KEY,
  MODEL_KEY,
  type Memory,
  PROJECT_KEY,
  PERMISSIONS_KEY,
  type ProjectPermissions,
  isProjectPermissions,
  browserMemory,
  isProject,
  isSelection,
  recall,
} from "./new-conversation-memory.ts";
import type {
  CodingApi,
  CodingChatMeta,
  CodingChatMetaChange,
  CodingConversation,
  CodingListedConversation,
  ReviewedPlanSource,
} from "./types.ts";

/** A navigation the page is waiting on. A pending open is superseded by any
 * newer navigation; a create runs to its native outcome and is never doubled. */
export interface PendingOpening {
  operation: "create" | "open";
  id: string | null;
}
export interface CodingSessionState {
  conversations: CodingListedConversation[];
  active: CodingConversation | null;
  openingGeneration: number;
  reopened: boolean;
  loadingConversations: boolean;
  historyError: string | null;
  /** A failed sidebar action or a worktree commit that needs attention. */
  chatError: string | null;
  pending: PendingOpening | null;
  openingError: string | null;
  openingUncertainty: {
    operation: "create" | "open";
    id: string | null;
    inspected: boolean;
  } | null;
  /** The composer draft of the current view: text, selected mentions, images.
   * A conversation created from the landing takes the landing's draft over as
   * it is when the create lands. Every other opening, and New, starts a fresh one. */
  draft: CodingInputDraft;
  /** The folder a new conversation starts in; remembered across New and reloads. */
  project: string | null;
  /** The new conversation's first model, remembered likewise. */
  selection: CodingConfigurationChange | null;
  preferredModel: CodingSelection | null;
  /** The draft choices are applied to the created chat before its first turn. */
  projectPermissions: ProjectPermissions;
  terminalMode: PermissionMode;
  askBeforeEdits: boolean;
  /** The just-created conversation sends the carried draft once it can. */
  autoSend: boolean;
  /** The route requested at creation, independent of later picker changes. */
  autoSendTarget?: CodingConfigurationChange | null;
  /** The goal written on the landing. The just-created chat opens it as its goal
   * draft and starts it once it can, unless the chat's terminal permissions failed. */
  carriedGoal: { values: GoalDraftValues; start: boolean } | null;
  /** What each chat created here asked for, its name until the harness titles it. */
  provisionalTitles: Readonly<Record<string, string>>;
}

/** A chat's name: the user's rename, else the harness's title, else what it was started with. */
export function chatName(
  state: {
    conversations: readonly CodingListedConversation[];
    provisionalTitles: CodingSessionState["provisionalTitles"];
  },
  chat: CodingConversation,
) {
  const listed = state.conversations.find((item) => item.id === chat.id);
  return (
    listed?.meta.title ||
    listed?.title ||
    chat.title ||
    state.provisionalTitles[chat.id] ||
    null
  );
}

/** The folder a chat's project group is named after; a worktree chat's is its repository's. */
export const chatProject = (chat: CodingConversation) =>
  chat.project ?? chat.cwd;

/** A first prompt as a chat name: what was asked, without a `/plan` or `/goal` command word. */
export function promptTitle(text: string): string | null {
  const command = parseCodingCommand(text);
  const asked = !command
    ? text
    : command.name === "plan"
      ? command.tail
      : command.name === "goal"
        ? command.tail.replace(/^\d+t\s+/, "")
        : "";
  return asked.trim().split("\n")[0].trim() || null;
}

const errorText = (error: unknown) =>
  error instanceof Error
    ? error.message
    : "The coding request failed. Please try again.";

/** Ephemeral presentation state backed exclusively by the native HTTP API. */
export function createCodingSession(
  api: CodingApi,
  options: {
    onOpened?: (conversation: CodingConversation) => void;
    memory?: Memory | null;
    startingMode?: () => CodingMode;
    readCatalog?: (cwd: string | null, signal: AbortSignal) => Promise<CodingProviderChoice[]>;
    disabledProviders?: () => readonly { id: string }[];
    terminalAvailable?: () => boolean;
    setInitialPermissions?: (conversation: CodingConversation, change: PermissionChange) => Promise<string | void>;
  } = {},
) {
  const memory = options.memory === undefined ? browserMemory() : options.memory;
  const remember = (key: string, value: unknown) => {
    try {
      memory?.setItem(key, JSON.stringify(value));
    } catch {
      /* The choice still applies to this page if storage is unavailable. */
    }
  };
  const modelDefaults = () => {
    const preferredModel = recall(memory, DEFAULT_MODEL_KEY, isSelection);
    return {
      preferredModel,
      selection: preferredModel ?? recall(memory, MODEL_KEY, isSelection),
    };
  };
  const permissionDefaults = () => {
    const saved = recall(memory, PERMISSIONS_KEY, isProjectPermissions);
    const terminalMode = saved?.terminalMode ?? "auto";
    const askBeforeEdits = saved?.askBeforeEdits ?? false;
    return { projectPermissions: { terminalMode, askBeforeEdits }, terminalMode, askBeforeEdits };
  };
  const initialState = (): CodingSessionState => ({
    conversations: [],
    active: null,
    openingGeneration: 0,
    reopened: false,
    loadingConversations: false,
    historyError: null,
    chatError: null,
    pending: null,
    openingError: null,
    openingUncertainty: null,
    draft: createInputDraft(),
    project: recall(memory, PROJECT_KEY, isProject),
    ...modelDefaults(),
    autoSend: false,
    carriedGoal: null,
    ...permissionDefaults(),
    provisionalTitles: {},
  });
  let state = initialState();
  function applyDefaults(projectPermissions: ProjectPermissions, change: Partial<ProjectPermissions> = {}) {
    const prior = state.projectPermissions;
    update({
      projectPermissions,
      ...(!state.active && state.pending?.operation !== "create" ? {
        terminalMode: change.terminalMode ?? (state.terminalMode === prior.terminalMode
          ? projectPermissions.terminalMode : state.terminalMode),
        askBeforeEdits: change.askBeforeEdits ?? (state.askBeforeEdits === prior.askBeforeEdits
          ? projectPermissions.askBeforeEdits : state.askBeforeEdits),
      } : {}),
    });
  }
  const listeners = new Set<() => void>();
  let historyRevision = 0;
  let navigation = 0;
  let current: { abort: AbortController; pending: PendingOpening } | null =
    null;
  const update = (patch: Partial<CodingSessionState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  // Keep the draft itself, so pending image reads finish in their own chat.
  // Never copy image bytes into the catalog, browser storage or a new chat.
  const drafts = new Map<string, CodingInputDraft>();
  const landingKey = (cwd: string | null) => `new:${cwd ?? ""}`;
  const hasInput = () => {
    const { text, images, reading } = state.draft.getSnapshot();
    return Boolean(text || images.length || reading.length);
  };
  function switchDraft(next: string) {
    const currentKey = state.active ? `chat:${state.active.id}` : landingKey(state.project);
    if (currentKey === next) return state.draft;
    if (hasInput()) drafts.set(currentKey, state.draft);
    const draft = drafts.get(next);
    drafts.delete(next);
    return draft ?? createInputDraft();
  }

  // Marks the host has not confirmed yet, per chat. They stay on top of a list
  // read meanwhile. Replies can arrive out of order, so a reply settles only
  // the fields no later change to the chat has touched.
  let changesSent = 0;
  const unconfirmed = new Map<
    string,
    {
      count: number;
      intended: Partial<CodingChatMeta>;
      latest: Partial<Record<keyof CodingChatMeta, number>>;
    }
  >();
  const withUnconfirmed = (item: CodingListedConversation) => {
    const intended = unconfirmed.get(item.id)?.intended;
    return intended ? { ...item, meta: { ...item.meta, ...intended } } : item;
  };
  const patchMeta = (
    id: string,
    patch: (meta: CodingChatMeta) => Partial<CodingChatMeta>,
  ) =>
    update({
      conversations: state.conversations.map((item) =>
        item.id === id
          ? { ...item, meta: { ...item.meta, ...patch(item.meta) } }
          : item,
      ),
    });
  const pick = (meta: CodingChatMeta, keys: (keyof CodingChatMeta)[]) =>
    Object.fromEntries(
      keys.map((key) => [key, meta[key]]),
    ) as Partial<CodingChatMeta>;

  /** Shows the change at once and undoes it if the host refuses. Only changes
   * the user asked for report a failure; looking at a chat stays silent. */
  async function changeMeta(
    id: string,
    change: CodingChatMetaChange,
    asked: boolean,
  ) {
    const { seen, ...fields } = change;
    const intended: Partial<CodingChatMeta> = {
      ...fields,
      ...(seen ? { seen_at: Date.now() } : {}),
    };
    const keys = Object.keys(intended) as (keyof CodingChatMeta)[];
    const before = state.conversations.find((item) => item.id === id)?.meta;
    const prior = unconfirmed.get(id);
    const sent = ++changesSent;
    unconfirmed.set(id, {
      count: (prior?.count ?? 0) + 1,
      intended: { ...prior?.intended, ...intended },
      latest: {
        ...prior?.latest,
        ...Object.fromEntries(keys.map((key) => [key, sent])),
      },
    });
    const own = () =>
      keys.filter((key) => unconfirmed.get(id)?.latest[key] === sent);
    patchMeta(id, () => intended);
    if (asked) update({ chatError: null });
    try {
      const saved = await api.changeChatMeta(id, change);
      patchMeta(id, () => pick(saved, own()));
    } catch (error) {
      const overlay = unconfirmed.get(id)?.intended ?? {};
      const undone = own();
      for (const key of undone) delete overlay[key];
      if (before) patchMeta(id, () => pick(before, undone));
      if (asked)
        update({
          chatError: `This chat could not be updated. ${errorText(error)}`,
        });
    } finally {
      const left = unconfirmed.get(id);
      if (left && left.count > 1) left.count--;
      else unconfirmed.delete(id);
    }
  }

  // New work starts where the open conversation is.
  function startNew(
    leavingSeen: boolean,
    project = state.active ? state.active.cwd : state.project,
  ) {
    if (!supersede()) return false;
    if (leavingSeen && state.active)
      void changeMeta(state.active.id, { seen: true }, false);
    remember(PROJECT_KEY, project);
    update({
      active: null,
      selection: state.preferredModel ?? state.selection,
      pending: null,
      openingError: null,
      reopened: false,
      openingGeneration: state.openingGeneration + 1,
      draft: switchDraft(landingKey(project)),
      autoSend: false,
      carriedGoal: null,
      ...permissionDefaults(),
      project,
    });
    return true;
  }

  /** The open chat gives way to a blank one once it is gone. */
  async function deleteChat(
    id: string,
    options: { removeWorktree: boolean; discard: boolean },
  ): Promise<"deleted" | "uncommitted_changes" | "busy"> {
    const result = await api.deleteChat(id, options);
    // Git can remove the checkout before the harness refuses to delete its history.
    if (state.active?.id === id && (result.ok || result.code === "worktree_removed"))
      startNew(false, options.removeWorktree ? state.active.project ?? null : undefined);
    if (!result.ok) {
      if (result.code === "uncommitted_changes" || result.code === "busy")
        return result.code;
      const error = new Error(result.message);
      // The chat stays but its worktree is gone, so another try deletes only the chat.
      if (result.code === "worktree_removed")
        throw Object.assign(error, { worktreeRemoved: true });
      throw error;
    }
    const head = result.unreferencedHead?.slice(0, 12);
    drafts.delete(`chat:${id}`);
    update({
      conversations: state.conversations.filter((item) => item.id !== id),
      ...(head && {
        chatError: `The removed worktree's last commit, ${head}, is on no branch. Keep it with git branch <name> ${head}.`,
      }),
    });
    return "deleted";
  }

  async function refreshConversations() {
    const revision = ++historyRevision;
    update({ loadingConversations: true, historyError: null });
    try {
      const conversations = (await api.listConversations()).map(
        withUnconfirmed,
      );
      if (revision === historyRevision)
        update({
          conversations,
          loadingConversations: false,
          ...(state.openingUncertainty
            ? {
                openingUncertainty: {
                  ...state.openingUncertainty,
                  inspected: true,
                },
              }
            : {}),
        });
    } catch (error) {
      if (revision === historyRevision)
        update({
          historyError: errorText(error),
          loadingConversations: false,
        });
    }
  }

  /** Stop waiting on a pending open; a pending create cannot be withdrawn. */
  function supersede() {
    if (current?.pending.operation === "create") return false;
    current?.abort.abort();
    current = null;
    ++navigation;
    return true;
  }

  async function open(
    operation: (signal: AbortSignal) => Promise<CodingConversation>,
    kind: "create" | "open",
    id: string | null,
    {
      terminalMode = "auto",
      askBeforeEdits = false,
      firstMessage,
      target,
      missingIsNew = false,
      title,
      goal = null,
    }: {
      terminalMode?: PermissionMode;
      askBeforeEdits?: boolean;
      firstMessage?: string;
      target?: CodingConfigurationChange | null;
      /** A missing chat leaves a blank landing instead of an error. */
      missingIsNew?: boolean;
      /** A created chat's provisional name; else the landing draft names it. */
      title?: string | null;
      /** A created chat starts this goal; the landing's prompt stays a draft. */
      goal?: GoalDraftValues | null;
    } = {},
  ): Promise<boolean> {
    // Uncertain creation is never blindly repeated. Inspect the shared catalog,
    // then deliberately reopen a saved identity; folder equality is not identity.
    if (
      (current?.pending.operation === kind && current.pending.id === id) ||
      (state.openingUncertainty &&
        (kind === "create" || !state.openingUncertainty.inspected)) ||
      !supersede()
    )
      return false;
    const revision = navigation;
    const fromLanding = kind === "create" && state.active === null;
    const pending = { operation: kind, id };
    current = { abort: new AbortController(), pending };
    update({ pending, openingError: null });
    try {
      const active = await operation(current.abort.signal);
      if (revision !== navigation) {
        // Superseded: a create still finished natively, so history shows it.
        if (kind === "create") void refreshConversations();
        return false;
      }
      let permissionError: string | null = null;
      let permissionNotice: string | null = null;
      // Recheck after creation. A membership change can hide the source
      // chat's terminal controls while an edit policy still needs carrying.
      const setTerminal = terminalMode !== "auto" && options.terminalAvailable?.() !== false;
      if (setTerminal || askBeforeEdits) {
        try {
          if (!active.cwd || !options.setInitialPermissions)
            throw new Error("Terminal permissions are unavailable.");
          permissionNotice = await options.setInitialPermissions(active, {
            ...(setTerminal ? { terminal: terminalMode } : {}),
            ...(askBeforeEdits ? { edits: "ask" } : {}),
          }) || null;
        } catch (error) {
          // Creation succeeded. Keep the draft attached to its real conversation.
          permissionError = `Your ${goal ? "goal" : "message"} is still a draft. Check terminal permissions before sending. ${errorText(error)}`;
        }
      }
      if (revision !== navigation) return false;
      current = null;
      // Synchronous lifecycle boundary: retire old runtime observations before
      // publishing this owner, including deliberate same-ID reopenings.
      options.onOpened?.(active);
      // The canonical cwd and conversation ID come from Mimir, never the browser input.
      // A deliberate same-ID reopening also needs a fresh native view after
      // disconnect/closure; identity alone is not a subscription incarnation.
      if (kind === "create") remember(PROJECT_KEY, active.cwd);
      const draft = fromLanding ? state.draft : switchDraft(`chat:${active.id}`);
      if (firstMessage) draft.syncText(firstMessage);
      const named =
        kind === "create"
          ? (title ?? (fromLanding ? promptTitle(draft.getSnapshot().text) : null))
          : null;
      const left = state.active?.id;
      if (left && left !== active.id) void changeMeta(left, { seen: true }, false);
      void changeMeta(active.id, { seen: true, unread: false }, false);
      update({
        active,
        pending: null,
        openingUncertainty: null,
        openingGeneration: state.openingGeneration + 1,
        reopened: kind === "open",
        draft,
        autoSendTarget: target,
        autoSend: kind === "create" && !goal && !permissionError && Boolean(draft.getSnapshot().text.trim()),
        carriedGoal: goal && { values: goal, start: !permissionError },
        terminalMode: "auto",
        askBeforeEdits: false,
        openingError: permissionError ?? permissionNotice,
        ...(named
          ? { provisionalTitles: { ...state.provisionalTitles, [active.id]: named } }
          : {}),
        ...(kind === "create" ? { project: active.cwd } : {}),
      });
      void refreshConversations();
      return true;
    } catch (error) {
      const superseded = revision !== navigation;
      if (!superseded) {
        current = null;
        update({ pending: null });
      }
      if (
        error instanceof Error &&
        "admissionRejected" in error &&
        error.admissionRejected === true
      ) {
        if (!superseded) {
          if (missingIsNew && "status" in error && error.status === 404)
            startNew(false);
          else update({ openingError: errorText(error) });
        }
      } else if (!superseded || kind === "create") {
        // An abandoned open's fate is irrelevant; an unconfirmed create is not.
        update({
          openingUncertainty: { operation: kind, id, inspected: false },
          openingError: `${errorText(error)} The conversation may already exist; check the sidebar before starting another.`,
        });
        await refreshConversations(); // Inspection only: never replays create/open.
      }
      // Native errors and uncertainty never replace an already-open identity/cwd.
      return false;
    }
  }

  type HandoffTarget = { provider: string; model: string };
  async function startHandoff(
    source: CodingRunState,
    target: HandoffTarget,
    transfer: { kind: "brief"; context: string } | { kind: "plan"; plan: NativePlan },
  ) {
    const active = state.active;
    const native = source.native;
    if (!active || !native || active.id !== native.info.id || state.pending) return false;
    const reject = (openingError: string) => {
      update({ openingError });
      return false;
    };
    const blocked = handoffBlockedReason(source, active.cwd !== null);
    if (blocked) return reject(blocked);
    const draft = state.draft.getSnapshot();
    if (draft.text || draft.images.length || draft.reading.length)
      return reject("Send or clear your current draft before handing off.");
    // A plan may start its fresh chat on the same model; a brief exists to change models.
    const configuration = native.configuration;
    const sameModel = target.provider === configuration.provider && target.model === configuration.model;
    if (!target.provider || !target.model || (sameModel && transfer.kind === "brief"))
      return reject("Choose a different model for the handoff.");
    const settings = sameModel
      ? { reasoning: configuration.reasoning ?? undefined, preserve_thinking: configuration.preserve_thinking ?? undefined }
      : {};

    let mode = native.configuration.mode;
    let context: string;
    let planSource: ReviewedPlanSource | undefined;
    if (transfer.kind === "plan") {
      const plan = native.plan;
      if (!plan || plan.id !== transfer.plan.id || plan.revision !== transfer.plan.revision)
        return reject("This plan has changed. Review the latest version first.");
      const reason = codingPlanDecisionReason(source, plan, "implement_fresh");
      if (reason) return reject(reason);
      if (plan.clipped || !plan.markdown.trim())
        return reject("The complete plan is unavailable for handoff.");
      if (!active.runtime_generation) return reject("Reopen this conversation before handing off its plan.");
      const { provider, model } = configuration;
      const disabled = options.disabledProviders?.();
      const unavailable = native.selection_unavailable ||
        studioConnectionBlockedReason(provider, disabled) ||
        studioConnectionBlockedReason(target.provider, disabled);
      if (unavailable) return reject(unavailable);
      if (!provider || !model) return reject("Choose a model before implementing this plan.");
      planSource = {
        conversation_id: active.id, runtime_generation: active.runtime_generation,
        plan_id: plan.id, revision: plan.revision, expected_route: { provider, model },
      };
      mode = "build";
      context = "Implement the following reviewed plan.\n\n" + plan.markdown;
    } else {
      context = transfer.context;
    }
    const contextError = handoffContextError(context);
    if (contextError) return reject(contextError);
    if (mode !== "plan" && mode !== "build")
      return reject("The current coding mode cannot be carried to another conversation.");
    const permissions = source.terminalPermissions;
    const name = transfer.kind === "plan" ? plainTitle(transfer.plan.name) : null;
    const opened = await open(
      () => api.createConversation(active.cwd, { ...target, ...settings, mode }, planSource),
      "create", null,
      {
        terminalMode: active.cwd && permissions?.kind === "ready" ? permissions.permissions.terminal : "auto",
        // The source goal's temporary exception never belongs to the new chat.
        askBeforeEdits: Boolean(active.cwd && permissions?.kind === "ready" && permissions.permissions.edits === "ask"),
        firstMessage: context,
        target,
        title: name,
      },
    );
    // A chat seeded with a plan keeps the plan's name: the harness can only title it by its seeding words.
    if (opened && name && state.active) {
      void changeMeta(state.active.id, { title: name }, false);
    }
    return opened;
  }

  function create(
    cwd: string | null,
    extra: { goal?: GoalDraftValues; title?: string | null } = {},
  ) {
    const target = state.active && state.preferredModel ? state.preferredModel : state.selection;
    return open(
      async (signal) => {
        const configuration = target && { ...target };
        // Some local templates expose thinking controls only while loaded.
        if (configuration?.provider === "studio-local" && configuration.model && options.readCatalog &&
          (configuration.reasoning || configuration.preserve_thinking !== undefined)) {
          try {
            const providers = await options.readCatalog(cwd, signal);
            signal.throwIfAborted();
            const model = findCodingModel(providers, { provider: configuration.provider, model: configuration.model })?.model;
            if (model) {
              if (configuration.reasoning && (model.reasoning === "unsupported" ||
                !model.reasoning.levels.includes(configuration.reasoning))) delete configuration.reasoning;
              if (model.preserve_thinking == null) delete configuration.preserve_thinking;
            }
          } catch (error) {
            throw Object.assign(new Error(`Could not check the local model. ${errorText(error)}`), { admissionRejected: true });
          }
        }
        return api.createConversation(cwd, options.startingMode
          ? { ...configuration, mode: options.startingMode() }
          : configuration);
      },
      "create",
      null,
      {
        target,
        ...(cwd && (!state.active && state.project === cwd
          ? { terminalMode: state.terminalMode, askBeforeEdits: state.askBeforeEdits }
          : permissionDefaults().projectPermissions)),
        ...extra,
      },
    );
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refreshConversations,
    clearAccount() {
      drafts.clear();
      current?.abort.abort();
      current = null;
      navigation++;
      historyRevision++;
      unconfirmed.clear();
      update({
        ...initialState(),
        openingGeneration: state.openingGeneration + 1,
      });
    },
    /** Start with the chosen model, with or without a project. */
    startConversation: (cwd: string | null = state.project) => create(cwd),
    /** Start a chat that starts this goal, named by its objective. */
    startGoal: (goal: GoalDraftValues) =>
      create(state.project, {
        goal,
        title: goal.objective.trim().split("\n")[0] || null,
      }),
    handoff: (source: CodingRunState, target: HandoffTarget, context: string) =>
      startHandoff(source, target, { kind: "brief", context }),
    implementPlanWithModel: (source: CodingRunState, plan: NativePlan, target: HandoffTarget) =>
      startHandoff(source, target, { kind: "plan", plan }),
    /** `linked`: the address named it, so a chat that no longer exists leaves a blank landing, with no error. */
    openConversation: (id: string, { linked = false } = {}) =>
      open((signal) => api.openConversation(id, signal), "open", id, {
        missingIsNew: linked,
      }),
    /** A blank landing at once: a pending open is abandoned, never awaited.
     * A pending create is never withdrawn (false): it opens what it created. */
    startNew: () => startNew(true),
    refreshProjectPermissions() {
      const { projectPermissions } = permissionDefaults();
      applyDefaults(projectPermissions);
    },
    saveProjectPermissions(change: Partial<ProjectPermissions>) {
      if (state.pending?.operation === "create") return false;
      const projectPermissions = { ...permissionDefaults().projectPermissions, ...change };
      if (!isProjectPermissions(projectPermissions)) return false;
      try {
        if (!memory) return false;
        memory.setItem(PERMISSIONS_KEY, JSON.stringify(projectPermissions));
      } catch {
        return false;
      }
      applyDefaults(projectPermissions, change);
      return true;
    },
    selectDraftTerminalMode(mode: PermissionMode) {
      if (state.project && !state.active && !state.pending) update({ terminalMode: mode });
    },
    selectDraftEdits(edits: "ask" | "allow") {
      if (state.project && !state.active && !state.pending) update({ askBeforeEdits: edits === "ask" });
    },
    selectProject(cwd: string | null) {
      if (state.pending?.operation === "create") return;
      remember(PROJECT_KEY, cwd);
      update({
        project: cwd,
        // Keep typed text on a fresh folder pick, but never overwrite an existing draft.
        ...(!state.active && drafts.has(landingKey(cwd))
          ? { draft: switchDraft(landingKey(cwd)) }
          : {}),
        openingError: null,
        ...(cwd === state.project ? {} : permissionDefaults()),
      });
    },
    setPreferredModel(preferredModel: CodingSelection | null) {
      remember(DEFAULT_MODEL_KEY, preferredModel);
      update({
        preferredModel,
        selection: preferredModel ?? recall(memory, MODEL_KEY, isSelection),
      });
    },
    /** A partial change keeps the rest of the remembered selection. */
    selectModel(change: CodingConfigurationChange) {
      const current = state.selection;
      const switching = change.provider && change.model &&
        (current?.provider !== change.provider || current?.model !== change.model);
      if (!switching && !current) return;
      const next = switching ? change : { ...current, ...change };
      remember(MODEL_KEY, next);
      update({ selection: next });
    },
    clearAutoSend: () => update({ autoSend: false, autoSendTarget: null }),
    clearCarriedGoal: () => update({ carriedGoal: null }),
    clearOpeningError: () => update({ openingError: null }),
    /** Rename (title null restores the native one), pin or archive a chat. */
    changeChat: (
      id: string,
      change: Pick<CodingChatMetaChange, "title" | "pinned" | "archived">,
    ) => changeMeta(id, change, true),
    /** Reading a chat also counts as having seen its latest turn. */
    markUnread: (id: string, unread: boolean) =>
      changeMeta(id, unread ? { unread } : { unread, seen: true }, true),
    deleteChat,
    reportChatError: (chatError: string) => update({ chatError }),
    clearChatError: () => update({ chatError: null }),
    /** The page is going away: the open chat was seen until now. */
    leave() {
      if (state.active) void changeMeta(state.active.id, { seen: true }, false);
    },
  };
}

export type CodingSession = ReturnType<typeof createCodingSession>;
