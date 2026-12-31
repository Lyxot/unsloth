# Code native execution, recovery, questions, goals, reported changes, rich inputs and concurrency

`/code` is a page of Studio's shell with the same authenticated route gate, app
sidebar and composer CSS as Chat, without importing ordinary chat execution, tool
orchestration, model loading or transcript persistence. On this route the app
sidebar's chat sections give way to the Code chat list (`coding-sidebar/`). The
sidebar and the page are siblings in the shell, so they share one session
(`shared-session.ts`) that lasts for the tab: leaving the route and coming back
keeps the opened conversation.

The address names the open chat as `/code?chat=<id>` (`chat-address.ts`, kept in
step by `useChatInAddress` in `coding-page.tsx`), the way New Chat uses `?thread=`.
Opening a chat pushes it, so Back and Forward move between chats; a reload or a pasted
link opens the chat it names, and a bare `/code` keeps whatever chat is open.
Old `/coding` links redirect with their query intact. A chat
the address names that no longer exists (404) leaves New conversation with no error.

A chat's name is one rule, `chatName` in `session.ts`, for the header, the sidebar
and the subagent view: the person's rename, else the harness's title, else what the
chat was started with. A chat created here is named at once by its first prompt's
first line, without a `/plan` or `/goal` command word (`promptTitle`); a chat seeded
with a plan is named by the plan. Mimir lists a chat with no saved prompt as
"Untitled session"; the backend passes that as no title, and the sidebar reads the
list again once such a chat saves an entry, so the harness's title replaces the
provisional one.

Mimir’s production `studio.frontend` plugin owns Session Control attachments and
saved public history. The browser keeps only an ephemeral Session View projection;
there is no second scheduler, inference loop, provider configuration or transcript
database. Studio keeps credentials for its saved model connections. Mimir can
also use providers configured on the Mimir host.

## Project folder picker

The composer folder button opens the shared Studio dialog directly. Recent projects
and Home sit beside the folder listing. Typing is debounced for 120 ms; the host
resolves an exact directory or completes the final path segment. Arrow keys move
through results, Tab opens a highlighted or unique completion, Enter opens the
highlighted folder (or confirms a valid current directory), and Ctrl/Cmd+Enter
confirms the current directory. Escape cancels and restores focus to the invoker.
Browsing alone never opens a Mimir conversation or changes the selected project.

`project-folder-browser.ts` owns the dialog's draft, debounce, abort and response
generation. Editing immediately invalidates selection. Previous rows remain visible
but inactive while loading; stale replies cannot replace the draft or enable Use.
Closing or leaving the route cancels pending lookups. This state does not live in
the conversation session.

`GET /projects/browse?complete=true` returns canonical `path`, `parent`, the
unresolved final `filter` (empty for an exact directory), and up to 200 matching
subfolders. The host filters names before applying the result limit, so typing can
find a folder beyond the original unfiltered listing. Truncation stays visible.
Hidden folders require the toggle or a dot-prefixed completion. `is_git` detects a
`.git` directory or worktree file without launching Git or reading project config.
The dialog reuses Studio surface, typography, input and button styles in every theme.

## Installed assistant-ui contract

React **0.12.28**, Core **0.1.17**, Store **0.2.9** are lockfile-pinned.
`run-runtime.ts` uses the shipped `ExternalStoreAdapter<TranscriptBlock>` converter,
`messages`, `isDisabled`, `isLoading`, `isRunning`, `onNew`, and `onCancel`.
`isDisabled` means the prompt cannot be *edited* (no confirmed owner, or failed
delivery storage); whether it can be *sent* is `codingSendBlockedReason`, one rule
for the Send button, Enter, the adapter and `run.send`. Text stays editable while
mode, model, goal or command work settles. Sending consumes that message's rich
input (mentions, images) from the draft at once, so its later acceptance by HTTP
or by ordered native state can never clear a newer draft; every refusal keeps the
consumed input in run state (restorable, or retryable when delivery is
uncertain). A send refused after the shipped composer cleared its text is
retained the same way, never lost.

The transcript is rendered from `transcript-model.ts` blocks keyed by native
presentation identity, not through `ThreadPrimitive.Messages` (which keys message
components by list index, so expansion state could move between rows on prepend or
eviction). `ComposerPrimitive` forwards text through the authenticated API. No
`setMessages`, local optimistic turns, attachment/tool-result executor, edit/reload
adapter or remote transcript store is provided. The shipped runtime's transient
upcoming-assistant placeholder carries no native block and renders nothing.
Shipped-artifact tests exercise the actual runtime, including running before the
first native reply.

## HTTP and authoritative reconstruction

All `/api/coding` routes use established Studio auth, including IDs and fetch SSE:

- Browse/catalog/list/create/open retain the #234 canonical-folder and effective,
  non-persisting trust behavior. Choosing a folder only selects it; the first Send
  creates the conversation there (`POST /conversations {cwd, configuration?}`),
  then sends the typed message once. Reopening preserves the saved native identity
  and directory.
- `GET /conversations/{id}/overlap` reads native canonical-folder overlap against
  other retained, busy owners; it never opens an owner or changes project identity.
- `POST /conversations/{id}/prompts` accepts `{submission_key,text}` plus optional
  `skill_mentions`, `subagent_mentions`, `file_mentions`, `images`,
  `overlap_confirmed`, and `expected_route`. It returns native
  conversation/submission/request identities. Confirmation defaults to false;
  the host refuses newly overlapping work before native admission with a structured
  `overlap_required` warning. Transport retries are disabled.
- `GET /conversations/{id}/skills` discovers the already-open controller's effective
  native skill metadata. It neither loads skill bodies nor creates another registry.
- `GET /conversations/{id}/files?query=…&max_results=40` returns native host search
  results `{files:[{path,kind:"file"|"directory"}],truncated}`: canonical
  project-relative paths only, never file contents.
- `POST /conversations/{id}/requests/{request_id}/cancel` targets exactly that native
  request. Acknowledgment is not terminal cleanup. It never closes the owner.
- `POST /conversations/{id}/entries` reads a native immutable root or child `cut`, with
  an exact `latest`, `before` or `after` anchor and bounded entry/byte selection.
- `GET /conversations/{id}/children/{handle}/attempts/{attempt}` reads bounded
  descriptive details and exactly that attempt’s retained outcome without claiming
  the completion owed to Mimir. A newer attempt is never returned as the requested one.
- `GET /conversations/{id}/events` consumes the native atomic start capture, then
  ordered activity, checkpoints, whole state, completion and reset items. Position
  gaps are allowed; backward positions and wrong conversation IDs are errors.

Owner calls retain the `runtime_generation` returned by create/open through
`X-Mimir-Runtime-Generation`, including model/reasoning `POST /configuration`.
A stale configuration is rejected before native stdin just like other fenced owner
mutations; status polling never retargets a tab's opening or authorizes replay.

Initial/reset history is read at the captured root cut before the view is Ready.
Checkpoint reads reconcile saved rows after the previous cut and replace provisional
activity, except exact still-live tool invocations. A reset discards the old branch;
recovery remains visible until a root checkpoint. There is no snapshot-then-subscribe
race or history polling for lifecycle state. Earlier history outside the current
bounded page is explicitly disclosed and can be requested at that same cut. The
projection retains at most 1000 displayed rows / 2 MiB of text; omitted earlier
content is disclosed. Native reads and public text/output have their own smaller,
disclosed bounds; oversized entries are typed public SDK reads, never private
saved-result decoding.

Tool activity uses exact invocation/call identities and native titles/status. Public
output is expandable and keyboard-operable; clipping is labeled. Public presentation
content is authoritative, not model-only output. Starts/results of one invocation
share a compact chronological slot; repeated invocations remain separate. Historical
reports are labeled and are not claims about the current filesystem. There are no
Apply/Revert controls or tool-selection pills. See **Transcript projection** below.

## Native mode and plan decisions (#239)

There is no Build/Plan control. The native `/plan` command enters plan mode; the
composer toolbar then shows a removable **Plan mode** chip (`plan-mode-chip.tsx`,
`coding-plan-mode`) from `state.configuration.mode` of the ordered native view. Its
× shows only while the mode can change, and sends `POST /mode {mode:"build"}`, as
does `/build`, a browser command offered only in Plan mode and only when the native
registry has none.
Nothing changes optimistically, accepts a plan or rewrites running work.

A **mode-only** command keeps the existing event stream: after a definite
acknowledgment the ordered native `state` item settles it, including one that
arrived before the reply. A definite refusal needs no reconstruction (the open view
is still authoritative). An uncertain reply waits for the same ordered evidence.
Only if no confirmation arrives within a bound (5 s) is one fresh captured view
read, without replaying the command. Stop, the event stream and the draft stay
usable throughout; Send, plan decisions, model and goal changes wait. Plan
decisions still reconstruct a fresh captured view, as below.
`POST /conversations/{id}/mode` sends only `{mode}` to native configuration.
`POST /conversations/{id}/plan-actions` sends `{plan_id,revision,decision}` to native
admission. Studio sends only `implement`; the route also accepts Mimir's
`implement_fresh` and `save_and_stop`. Native current identity, revision and busy
admission are authoritative, and an admitted decision returns to Build.

**What a plan shows, and where it comes from** (`plan-model.ts`, `toPlan` in
`workspace-model.ts`). Every value is derived from the run state; one Studio cannot
derive is null and its element is hidden.

- Steps are the Delivery Plan stages, parsed by the same rules as Mimir's plan
  parser (`###` headings or top-level numbered items under "Delivery Plan",
  titles without their "1." labels), so they are the titles implementing seeds into
  the task list. A plan without stages has no steps; its sections show instead.
  A step's file is the first inline-code path in its title, else its body (a
  folder, or a source file extension). "names n files" counts those paths.
- The version is the harness's `state.plan.version` (1 for a plan's first
  proposal, plus one per proposal that replaced it under review); none is shown
  when it is missing. The revisions are the distinct plan text among the loaded
  rows' plan records up to the current text (lifecycle records repeat their
  revision), numbered back from that version. The cause of a revision is the
  user's last message before it. "Decided along the way" is each question the
  agent asked from the message that started the plan to its latest revision, with
  the chosen options' labels and any typed text (`answeredQuestions`, pairing the
  answer row's `answers` with its `questions` by position), as far as the rows are
  loaded. An answer saved before the harness kept its questions is left out there;
  in the transcript it reads "Answered" with the answer, where an answer with its
  questions reads each question followed by what was picked or typed.
- Step progress comes only from `todoList(state)`, and only while each item's
  step is this plan's stage title, in order. Otherwise steps have no status and
  there is no progress bar.
- A plan saved by an earlier session (`saved_stopped`) reads as Ready for review
  with the same decision; Mimir still admits implementing it.

**In the transcript** (`plan-card.tsx`) the current plan is a document card: a
`Plan · status · v2` header (the version only on the current plan's card) with Open in panel, Copy and a menu (Copy plan file
path, when the plan has one), then the title, the meta line, each section, and the
numbered steps with file chips. A long plan previews to a viewport-bounded height
with a fade and opens with **Show full plan**; the whole document is always in the
DOM, and keyboard focus inside the fold opens it. The message that asked for the
plan carries a `plan` tag (the user row before the plan's first record); the
message that started a goal carries a `goal` tag instead. A write
that plan mode refused reads as "n writes held back, plan mode is read-only", with
a lock, in the activity line instead of an edit and a failure. In the same way a call
the person denied counts as "n denied" and a call a plugin refused without asking as
"n refused", never as run or failed; its row is neutral and reads "You denied this"
(with what they typed) or "Refused" (with the reason). A call a stop ended counts as
"n stopped" and its row reads "Stopped". `toolEnd` in `transcript-model.ts` reads all
of this from the call's typed `outcome`; a result saved before Mimir recorded outcomes
ended as its status says. The one exception is the held-back write: Mimir types it
`failed`, so only its result's words ("Plan mode is read-only") tell it apart. While the decision
is shown the prompt reads "Or say what to change…".

**The decision** is the numbered card in the composer (`plan-decision.tsx`):
1 **Implement** decides `implement`. 2 **Implement in a fresh chat** starts a new
Build conversation from the complete reviewed plan, on the current model (with its
reasoning settings) or the one picked under **Change model** (see Delivery and
lifetime). 3 **Keep planning** sends nothing: it puts the cursor in the prompt,
and the next message is the feedback. While the plan cannot be decided the card
shows the reason and only Keep planning.

**Above the composer** (`plan-strip.tsx`) a ready plan docks "Plan ready · title ·
n steps · Implement" once its card has scrolled up out of view; while it is
built, "Building · current step · progress · 2/4" opens the Plan tab.

**The Plan tab** (`panel-plan.tsx`) shows the title with Ready, Building, Done or
Abandoned; while building, progress and "Step 2 of 4 · v2 approved by you at 10:24"
(the first accepting record's `at`); the steps with their status, file and "in
progress"; the revisions newest first with the feedback that caused each, its time
("Your feedback · 10:20", else when the revision was proposed) and **Compare with
v1** (a line diff of the two records); and "Decided along the way". Times come only
from saved rows' `at`; a live row's is null and hides the time. Steps show no time:
the task list carries none.

One plan identity reads in one place. Mimir records each lifecycle step (saved,
accepted, implementing, implemented) as another plan entry, often under a new
native revision; `transcript-model.ts` folds every record of a plan id into the
block at its proposal (stable key `plan:{id}`), carrying the latest status over
the fullest known text (a record without text, or a clipped prefix, keeps the
proposal's). Only distinct text is a real revision: it gets its own block
(`plan:{id}:{n}`) where it was proposed, and the earlier block reads **Revised**
(`data-plan-superseded`). The native current plan renders in its latest
revision's slot, or after the transcript when that slot is outside the bounded
window or its text differs. A finished plan (Done or Abandoned) and an earlier
revision are a one-line record that opens to the full plan, without decision
controls. Controls explain busy/refused states, action failures and reconnect
uncertainty in text. After a mode/plan command, reconstruct a fresh captured view
before permitting another choice (a mode-only command settles from ordered state
instead, as above). Lost responses never trigger command replay. Late responses to
a detached surface do not reconnect it. A subsequent choice must address the
currently captured native revision; native stale validation is still required for
races after browser checks.

Stable selectors: `coding-plan-decision`, `coding-plan-fresh-model`,
`coding-current-plan`, `coding-historical-plan`, `coding-plan-content`,
`coding-plan-status`, `coding-plan-toggle`, `coding-plan-mode`,
`coding-plan-panel`, `coding-plan-revision`. Plan
cards expose `data-plan-id`, `data-plan-status` and `data-plan-view` (`preview`,
`full` or `collapsed`); panel steps expose `data-step-status`.

## Native questions in the composer (#237)

Each pending request in `state.user_requests` supplies question IDs, prompts, native option
labels/descriptions, and single/multiple selection. The open question is asked
inside the composer shell (`question-card.tsx`, `question-flow.ts`), one question
per page on the numbered option card: the prompt and its numbered options (a
picked option's number is filled; `aria-pressed` on multiple choice), with an
`n of N` pager when there are several (beside the title, as "Question n of N",
when the corner pager steps through several pending requests); the typed answer in the composer's own
input slot; Next / Submit answer where Send sits. The composer's toolbar, model
picker and Stop stay where they are. The ordinary prompt and its draft stay
mounted but hidden, so the draft is untouched by answering.

There is no nested form: every control is an explicit button, and Enter is routed
(newline with Shift) and never submits the composer form. Digits 1–9 pick an
option unless text is being typed; a pointer or digit pick on a single-choice page
moves to the next page, the last page never submits by itself. Enter on an empty
answer takes the selected option and moves on (or submits on the last page).
Escape goes back.
While simply waiting there is no visible status line (the text stays available to
assistive technology); submitting, unconfirmed and error states are shown in the
shell. A newly asked question focuses its heading only while following latest
activity and only when focus is free; reconnect does not steal focus from an
existing draft or earlier reading. When controls that held focus disappear after
acceptance, focus moves to the accepted answer row.

`POST /conversations/{id}/user-requests/{user_request_id}/answers` uses
`{subscription, answers:[{question_id,selected_options,freeform_text}]}`. Every
answer captures the exact current live view and pending request identity.
Browser guards invalidate old controls on Stop, replacement, completion of the
main agent's turn, reconnect and detach; host/native validation is the final
authority.
A command being sent is **Submitting**, never accepted. Only a matching native
acceptance or typed saved public answer evidence can confirm **Accepted**. The
transcript shows native accepted answers as a quiet one-line **Answered** record
(`coding-question-answer`, opening in place when long), including after history
restoration. An ordinary pending question adds no transcript marker: the native
tool row and the composer already say it.

A lost acknowledgement never triggers automatic replay. A fresh atomic view and
captured-cut history reconcile the exact answer. If the native question is still
waiting, the retained draft is actionable only through explicit resubmission using
the new live view. If it is gone with no available accepted evidence, its outcome
stays unconfirmed and the old draft cannot answer a replacement.
Transport loss neither cancels the question nor releases the host owner. Native
errors remain visible with their draft. Drafts for every pending request and up to
eight others are ephemeral, not saved public history; a full browser reload drops unsent drafts but never
replays an answer.

Evidence selectors: `coding-question-card` (the question section, with native
`data-question-id`, `data-subscription`, `data-question-page`),
`coding-question-next`, `coding-submit-answer`, `coding-answer-status` and
`coding-question-answer`. The question leaves the composer when its accepted native
transcript row is visible; no optimistic or duplicate answer row is added.

## Composer decisions and approvals

Approvals, the plan decision and questions render on one card at the top of the
composer shell (`ui/numbered-option-card.tsx`), from `composerDecision(state)` in
`workspace-model.ts`. Digits choose an option, Enter the selected one, Esc the
cancel option and the arrows move the selection, from anywhere in the composer
shell while the focused input is empty; once it holds text the keys type.

Native state lists every pending request (`user_requests`, oldest first), each from
the main agent or one subagent attempt. All of them wait in the status card, the
sidebar row and the Agents list; a subagent with a pending request reads as
waiting. The composer shows one at a time, the oldest unless the user paged:
"1 of n" with previous and next on the card, or a Waiting row in the status card.
Each request keeps its own draft, so a typed reason stays with the request it was
typed for. A subagent's request names the subagent with "Open agent"; the main
agent's says "Main agent". A main-agent request is answerable while its turn
runs; a subagent's while the view lists it.

A tool approval (`pending-approval.tsx`, logic in `approval.ts`) owns the composer
input. Typing there and pressing Enter (or the send button) denies the call with the
text, which reaches the model as the user's reason. The Studio backend adds
`approval.policy {effect, outside_project, always_allow}` to a pending shell call
that launches a command, whatever its other arguments: the effect tag (Read-only, Runs tests, Writes, Deletes files) shows only
when Studio can tell. A deletion or a command outside the project is amber, selects
Deny, and offers no grant; "can't be undone" shows only for a deletion or a write
outside the project. "Always allow `<prefix>`" adds the backend's prefix to the
project's allowlist (`POST /api/coding/command-allowlist`) and then allows the call.
It is offered only in the Ask terminal mode, the only mode the allowlist changes.
Inspecting or stopping a retained shell session launches nothing, so it asks as a
plain tool call with its input, no effect tag and no grant.
A file edit (`edit_file`, `write_file`, raised while "Ask before edits" is on) shows
the file, its folder, `+/−` for a single replacement and a mini diff built from the
tool input, with Open in panel. Its lines carry the file's numbers: a new file's from 1, and a
replacement's from where its text occurs in the file, read through the Files route. When that
text is not found exactly once, or the file cannot be read whole, the numbers are hidden.
For a unique match, Open in panel jumps to the replacement in the original file.
If the preview shrinks, it keeps the first change in view until the reader scrolls.
"Allow edits until the goal ends" shows only while a goal is active.

The permissions control in the composer footer, after the project and branch
(`terminal-permission-pill.tsx`, mounted by `composer-footer.tsx`), reads and changes
`GET/PUT /api/coding/conversations/{id}/permissions`
(`{terminal, edits, allow_edits_until_goal_ends}`); it names Full access first,
then "Ask before edits", else the terminal mode. The backend runs the terminal
plugin's own command by its qualified name, `studio.sandbox-terminal:permissions`
(an empty tail reads, a JSON tail changes), and
reads back the JSON it displays; without the plugin a read is all `null` and a
change is refused.

An `ask` edit preference is confirmed before sending the first prompt or a
fresh handoff. A grant that lasts until the end of one goal stays with that
goal. Before sending, the session checks the displayed permissions against the
plugin. If a different tab granted more access, the prompt stays available for
review. A one-time warning about reading or saving permissions remains beside
the composer until dismissed. Whole-file writes and replace-all requests say
what they will affect. A proposed edit opens at the first changed lines.

Stable selectors: `coding-tool-approval` (with `data-request-id`, the pending
request's id),
`coding-plan-decision`, `coding-plan-fresh-model`, `coding-question-card`.

## Concurrent conversations and overlap (#247)

Independent requests use the same supervised native process, with no browser-owned
process or Studio execution serialization cap. Native/provider admission remains
responsible for capacity, same-conversation busy state, and execution leases.

Before a new prompt POST, a read-only overlap preflight checks other retained busy
conversations in the **same canonical folder**. The accessible warning focuses
Cancel, traps keyboard focus, supports Escape cancellation, and offers explicit
Continue anyway. Cancelling retains a known-unsent in-memory draft and never sends
Stop to another owner. The prompt-side native guard closes races after preflight;
its rejection opens the same warning while clearing definitively rejected pending
delivery. Only explicit continuation supplies `overlap_confirmed: true` for this
submission; no remembered project permission or durable authority is created.
Already accepted key retries remain native deduplication and do not run a fresh
preflight or acquire new authority. Failed/superseded preflight sends nothing.

This warning is **not** a filesystem lock, sandbox, comprehensive nested-workspace
or cross-process work detector. It grants no authority over another owner and
cannot guarantee absence of file conflicts. Another process's saved conversation
is still in use; Studio never forces it open, forks it, or steals its lease.
Project changes create distinct conversations; reconnect retains native identity.

## Subagents and the child inspector

The mention picker follows Mimir's enabled profile catalog. When subagents are
disabled there are no profiles to offer. See [subagent setup](../../../../docs/coding-integration.md#enabling-subagents).

A request that starts agents shows one **Started n agents** card in its
chronological slot (`subagent-card.tsx`). Each row has the status icon, the
agent's name (its profile, for example "Explore"), its latest activity line
(`ChildDTO.activity`, else its task) or how it ended, elapsed
time, and an open-in-panel affordance that reads **Open** on hover or focus. The
whole row opens the agent in the side panel. A launch without an exact
`(handle, attempt)` is an ordinary tool row with its output, and a lifecycle
record whose launch is out of view shows its row alone. The panel's **Agents**
tab lists the chat's attempts with the same rows (`panel-agents.tsx`). Both lay
the chat's pending requests over the attempts (`usePendingRequests` and
`toSubagents`), so an agent whose approval is pending reads as waiting in the
card, the tab, the status card, the sidebar and its own view alike.

How an attempt that did not complete ended comes from `ChildDTO.ended_by`, worded by
one table in `subagent.ts`: "You stopped this agent", "Stopped by its parent agent",
"Stopped along with the chat", "Stopped when its goal paused or ended", "Failed:
<error>", "Ran out of time" and "Interrupted by a restart". The same table says
whether it counts as stopped or failed in "1 finished · 1 stopped · 1 failed" (a
restart counts as stopped). Saved `child` rows leave `ended_by` out, so the
`children` entry's value stands, and a reopened chat reads the same. An attempt with
no recorded end reads as its status says ("Failed · task" after a failure).

One naming rule holds everywhere a subagent is named. The name is its profile
formatted ("general-purpose" reads "General purpose"), never a raw id. When two or
more subagents of the chat share that name (retries of one handle are one subagent),
each carries the task its parent gave it as `label`: rows lead their second line with
it ("Fix the parser · Read: core.py"), and places with no second line (panel tabs,
whose tooltip is the full title, the subagent view's header, who asked in an approval,
the status card's waiting rows, a compact sidebar row) read `agentTitle`
("General purpose · Fix the parser").

The subagent view (`child-inspector.tsx`) has a header (name, "Subagent of
<chat>" with the chat's current name, Stop, more actions), chips for status
(Waiting on you while one of its requests is pending) with running time, model,
"Read-only" (only when the harness reports `can_modify_workspace: false`) and
tokens (each hidden while unknown), the parent's task as a
quote (the brief's Objective; "Show the whole brief" reveals the rest), the
agent's own transcript in the main transcript's groups, a working line from its
activity, how it ended (left out when its error below says so), its retained final
report or error, and a small composer. Stop and the composer show only while the
attempt is queued or running and the view is connected (`canDirect` in `subagent.ts`). Stop reads **Stopping…** and the
composer leaves until a `child` item reports the end. A sent message reads
**Message queued**: native accepted it, which is not delivery. More actions switches between
attempts of one handle and opens the Agents tab. A new agent opens in the panel
when the New tab's "Auto-open subagents" is on.

Message and Stop go to exactly one attempt:
`POST /conversations/{id}/children/{handle}/attempts/{attempt}/messages` (`{text}`,
1 byte to 64 KiB, not blank) and `.../stop`, both pinned to the opening runtime
generation. Native `message_child` / `stop_child` reply `accepted`; the routes
return 202 for it and 409 with a plain reason for `terminal`, `finalizing` and
`attempt_changed`, which changed nothing. The child reads a message as the
person's, and the parent agent is told once at its next model boundary.

`child-view.ts` consumes children from the same atomic parent start/reset and
ordered child/activity/checkpoint items. Exact `(handle, attempt)` keys isolate
continuation outcomes. History-only observations cannot make old work live.
Child journals are loaded lazily at captured cuts, with native bounded paging; an
old attempt without an exact cut never borrows the current journal. The view
retains at most 200 rows / 512 KiB of text and 512 compact attempt rows. Results
and errors are the bridge's bounded public prefix, labelled when shortened.
Inspection never consumes the completion owed to the parent, and the main
composer's Stop stays available beside the panel.

Stable selectors: `coding-agent-group`, `coding-child-row` and
`coding-child-inspector` (the `Subagent` region) carry `data-child-handle` /
`data-child-attempt`; rows also carry `data-child-status` (`running`, `waiting`,
`done`, `failed`, `unknown`). `--workload children` in the coding-route driver
exercises actual native delegation with a deterministic protocol provider.

## Skill and subagent mentions and images (#242)

`coding-composer.tsx` retains the shipped assistant-ui text field/Send ownership.
`input.ts` tracks only ephemeral draft associations, not execution or history.
`@` at a token start opens one floating combobox grouped **Skills**, **Subagents**
and **Files** (`GET /conversations/{id}/skills` and `/subagents`, discovered
independently so one failing never hides the other; Files is a debounced, aborted-on-
change host search for the typed query, listed in server order and never
re-filtered in the browser). Focus stays in the prompt
(`aria-activedescendant`); Arrow keys move over selectable options, Enter/Tab select
the active one, Escape dismisses that token, and Enter with no selectable match
falls through to ordinary Send. In Plan mode a subagent whose native
`plan_eligible` is false stays listed but disabled with that reason.

A selection inserts its exact `@name` (skill: qualified name plus native disk
`path` where supplied; subagent: native name) or native file reference and records
a typed `DraftMention` (`kind: "skill" | "subagent" | "file"`). File references use
the native TUI grammar without escapes: `@path`, or `@"path with spaces"` when the
visible path contains whitespace; directories are written `path/`. A path that
grammar cannot carry (a quote together with whitespace, `#`, control characters)
stays listed but disabled. Native identity comes only from that
selection, never from typed text. Edits shift intact ranges or invalidate
touched/extended tokens; undo and other unreported edits are inferred from the text
diff, and any token that occurs twice is dropped rather than guessed. Chips remove
exactly their identity and token. JS UTF-16 offsets become half-open native UTF-8
byte ranges at submission: `skill_mentions:[{name,path?,start,end}]`,
`subagent_mentions:[{name,start,end}]` and `file_mentions:[{path,kind,start,end}]`
(the range covers the whole visible reference, quotes included; `path` stays the
exact catalog path), at most 64 together. Selecting a subagent selects context; it
never launches work. Native loads referenced file context host-side; the browser
never reads file bodies.

Images can be selected, pasted or dropped, inspected and removed before Send.
Supported PNG/JPEG/WebP/GIF images are bounded to four, **10 MiB each, 20 MiB
total** original bytes, and 4096×4096 dimensions. Count/size feedback is given
before reading; each image is then read and validated on its own while typing
continues (only Send waits). These reads, and their refusal/failure messages,
belong to the input draft that started them (`draft.attach`), not to a composer:
Send waits on the draft's `reading`, wherever that draft is shown. Thumbnails and
the inspector use the image's own base64 `data:` URL; the only object URL is the
temporary one used to decode, revoked as soon as decoding ends. GIF is image input, not a promise to forward every
animation frame. Browser checks give immediate feedback; authenticated Studio
validates the transport shape/bytes and the plugin independently decodes and
enforces bounds. Native provider image refusal and request failures remain
explicit. Images are base64 bytes, never user-supplied host paths or remote URLs;
no upload store exists. Include text with attachments.

Every send snapshots text, exact skill/subagent/file identities and ranges and
original image bytes once under its native submission key. Uncertain delivery retries that whole
snapshot, not the current composer. A definite pre-admission rejection retains
**Restore rejected input**; neither it nor a preview creates an accepted transcript
row. Native acceptance/reconciliation clears draft associations. Cross-reload durable
recovery remains #236; this slice preserves rich input wherever #235's in-memory
uncertain-delivery capability is present.

The mention list supports search, keyboard Arrow/Enter selection from `@` input,
Escape dismissal and focus return. Attachment/mention controls wrap on narrow screens;
they are not ordinary-chat tool-selection pills.

## Delivery and lifetime

Queue holds a follow-up for the next turn. Steer delivers it at the next available
model or tool boundary. If the active run finishes first, Mimir runs the steer
as a follow-up. Both actions accept the same mentions and images as Send.
The native view lists pending messages. Withdraw removes a pending message by
request ID and leaves it running if Mimir already started it.

The reply menu’s model handoff opens a fresh conversation in the same project with the chosen
provider, model and coding mode. The first message contains exactly the text the
user reviewed. Its editable preview includes the current plan and excerpts of
the six most recent user or assistant messages. Attachments, tool output and
reasoning stay in the source. Studio restores the source project’s terminal
permission level before sending. A failure leaves the reviewed message as a
draft in the new conversation.

In the plan decision, **Implement in a fresh chat** starts a separate Build
conversation from the complete reviewed plan in the same project, on the current
model (keeping its reasoning settings) or the one chosen under Change model. Studio
checks the source runtime generation and plan revision before creating it. Once the
fresh chat exists the backend decides `save_and_stop` on the source's plan (the only
plan decision that ends the review without implementing there), so it no longer
waits on the person, and records the handoff in the source chat's meta
(`plan_handoff`). A view of the source that is already open, in another tab for
example, is sent `invalidated` and recaptures. The source's events then carry `plan.implemented_in`: its plan
card reads "Implementing in another chat" with a button that opens that chat, the
plan's status is `elsewhere`, and no decision or plan strip is offered for it. The
fresh chat is named by the plan.

Before **any** prompt HTTP send,
`pending-submission.ts` writes and verifies one conversation-scoped delivery record
in localStorage under `unsloth:coding:pending-submission:${encodeURIComponent(id)}`:
`{version:2, conversation_id:id, key, text, delivery?, skill_mentions?, subagent_mentions?,
file_mentions?}`. That is the only record schema; with images it carries an
`image_manifest` of `{mime_type,length,sha256}` and the exact bytes are written first
to IndexedDB under the same name, because megabyte images exceed localStorage quota.
Without durable IndexedDB an image send fails closed before HTTP (its input is kept
restorable; text-only prompts still send). Persistence is revalidated before HTTP:
if detach, reconnect or owner loss happened while saving, nothing is sent, a fresh
record is withdrawn and the input is kept as known-unsent. A retry after reload
reads the bytes back and sends them only if every digest matches; otherwise it
refuses and sends nothing different. It is not a transcript store. The record
is removed only after confirmed acceptance/native request identity or explicit
pre-admission rejection; read/write/readback/cleanup failures disable sending.
If storage fails before HTTP, the eagerly-cleared assistant-ui composer text is
retained separately as a **known-unsent draft**, not a transcript row or uncertain
submission. A selectable, read-only `coding-unsent-draft` field in the transcript lets the user copy it
before leaving/reopening. This draft is in-memory only because storage failed;
nothing is sent or retried automatically.

During a send, the transcript shows the outgoing message while awaiting its native row. Delivery uncertainty appears below it with Retry only after an unconfirmed response.

Reload/reopen restores pending metadata, never automatically replays the prompt,
and blocks new input. Only after a reconstructed, non-recovering native view may
**Retry same submission** send the original key, text and delivery choice. A matching native request
clears pending metadata even after frontend/plugin restart and lost acknowledgement.
An interrupted accepted request is delivery-confirmed, not continued: continuation
requires deliberate new input, never reuse of delivery recovery as a process restart.
Clear browser storage only deliberately: deleting the pending record loses the
browser's ability to identify uncertain delivery.

Stop captures the active native request, remains **Stopping…** through its matching
terminal completion/cleanup, and exposes native cleanup failure as failure. A
reconnected atomic capture may settle that request only when its native terminal
status and released active-request admission agree. Other queued or conversation
requests are never substituted. Uncertain non-prompt acknowledgements use the shared
**inspect fresh native captured view → reconcile exact target → explicitly offer an
appropriate action** pattern, demonstrated by Stop. Stop is not automatically
replayed and this is not a generic exactly-once guarantee. A still-active target can
be explicitly retried only after capture/recovery; a terminal, released target settles
without cancelling the next request. Unresolved cleanup remains unconfirmed.
Create/open transport uncertainty likewise inspects the authoritative shared catalog
without replay, preserves any previously active identity/canonical folder, and does
not infer success by matching a folder. Until catalog inspection succeeds all new
openings are blocked; afterward only deliberate saved-identity reopen is offered,
not another creation. Failed inspection remains actionable through history refresh.
Explicit pre-admission folder/lease/trust errors remain normal actionable refusals.

Transport loss automatically reconnects with 500 ms exponential backoff capped at
15 seconds. Every attempt reconstructs a new authoritative capture; no Last-Event-ID
or arbitrary last-event replay is sent. The persistent disconnect banner survives
HTTP connection, unfinished entry reads and recovering resets until capture/checkpoint
is complete. A native `invalidated` view (`reason: "reopened"`) means compatible
same-owner reopen revoked the old subscription: immediately recapture read-only,
retaining rows/drafts without an owner-loss warning. Old answer capabilities stay
unusable until a fresh capture supplies a new subscription. No open, prompt, answer,
configuration or other mutation is replayed. A native `closed` view, or `not_found` /
`closed` at view admission after idle retirement, instead requires deliberate reopen
via the existing `X-Mimir-Requires-Reopen` contract. Other missing-resource errors
are not owner-loss evidence. Native lease/folder/trust errors remain visible.
Detach aborts only watching and reconnect timers,
not accepted work or the conversation owner. Late Stop replies are gated by command attachment lifetime and exact terminal
evidence, so neither cancellation refusal nor transport failure can reconnect a
detached surface. Mode-driven view reconstruction does not retire an outstanding
Stop reply or strand its error reconciliation. No process restart or command replay
is added. Nonprogressing/oversized older pages stay visibly incomplete and actionable.
Code-specific transport messages explicitly leave delivery/work unconfirmed rather
than inferring host death or suggesting relaunch; native HTTP refusals and aborts
retain their original errors.

Stable browser evidence selectors: `coding-disconnect-banner`,
`coding-delivery-recovery` (with `data-submission-key`), `coding-retry-submission`,
`coding-delivery-recovery`, `coding-submission-storage-error`, `coding-unsent-draft`,
`coding-action-reconciliation`, and `coding-opening-reconciliation`.

## Goals

Picking `/goal` in the command menu opens the goal draft in the composer
(`goal-draft.tsx`): a `goal` chip and the objective, a "Done when" field (one check
per line), a Reviewer indicator, a turn limit menu (`30 turns max` by default, or no
limit) and `Start goal ↵`; the attach button steps aside. The reviewer is not a
switch: every goal ends with a review. Escape, or Backspace in an empty objective,
returns to the ordinary composer, keeping a new goal's typed objective as prompt
text. While a goal runs the prompt reads "Steer the goal or queue a message…"; while
it is blocked, "Tell the agent how to continue; sending resumes the goal…". A shown
decision or a pending request outranks both, and sending then does not resume the
goal (`composerPlaceholder` and `promptResumesGoal` in `workspace-model.ts`).
Edit goal and New goal open the same draft; an edit starts from the current terms
unless the harness only sent their start, and replaces all of them. A typed
`/goal <objective>` still runs the harness command.

While a goal exists, a 40px strip sits above the composer (`goal-strip.tsx`):
running (spinner, objective, check progress, `1/4 · turn 3`, Pause), paused,
interrupted or at its turn limit (Resume when the harness admits it), blocked (amber,
what the agent needs, Resume) and verified (shield, objective, `n turns`). Its
chevron opens the card under it (`goal-card.tsx`): a status line, the objective, the
checks (met with the review's evidence line, the first unmet one active while the goal
runs, the rest pending), the agent's alternative as a button when it offered one, and
only the actions the harness admits right now. There are no disabled buttons; while a
change is on its way the strip says so ("Pausing…"). Running and paused cards end with
one line: a turn ending doesn't finish the goal, only the reviewer can close it. Once
verified the card says what the review did (it read the transcript and judged each
check; it ran nothing again), lists each check with its evidence in mono and the
limitations, and offers Review changes (the Changes tab, when the chat has Git), New
goal and Clear. Typing in the composer while a goal is blocked resumes it with that
text as guidance; the alternative's button resumes by accepting it.
On short screens the checks scroll independently so the approval buttons stay in
reach. Tab from the open chevron to scroll the checks with the keyboard. Escape
closes the details and returns focus to the chevron.

`toGoal` in the workspace model reads the harness goal: `done_when` becomes the checks,
`rounds` and `max_rounds` the turn and its limit, `reason` what the agent needs, and
`alternative` the offer. Only a `complete` goal with the reviewer's completion is
verified; one without it reads "Goal ended". `goal.ts` derives what each phase shows
(`goalStripModel`, `goalStatusLine`, `goalButtons`, the draft's `goalChangeFromDraft`).
Reopening never resumes work, Pause is not Stop, and Clear does not delete history.

Goal changes arrive as transcript rows (`kind:"goal"`, `goal_event`) with empty text.
`goal-events.ts` writes each as one quiet line (started, edited by you, paused,
resumed, check met, blocked, alternative accepted, turn limit reached, verified,
cleared) with the row's `at`, the time its entry was saved; a live row has none and
shows no time. A met check in the running or paused card shows the time of the saved
change whose review met it (`checkTimes`, matched by the check's text). It marks the user's message that started a goal with a `goal`
chip: the harness runs the objective as that message, next to the `started` row.

`POST /conversations/{id}/goal` forwards `{revision, action, objective?, done_when?,
max_rounds?, guidance?}` to `change_goal`; only start and edit take the terms and only
resume takes guidance (`{kind:"accept_alternative"}` or `{kind:"text", text}`). The
harness checks admission against the revision and refuses stale ones. A refused or lost
change is never sent again; Studio reads a fresh view and shows a plain notice. Stop
stays available while a goal change is pending. The `--workload goals` browser driver
exercises this path with deterministic provider and reviewer replies.

## Native slash commands (#243)

Typing `/` as the prompt's first token opens the effective native registry
(contributed names and aliases, descriptions, availability) above the composer:
an icon, `/name` and its description per row, the chosen row filled. Tab or Enter completes `/name `; a fully typed name runs on Enter.
The design's commands (`/goal /plan /review /agents /explore /research /compact /model`,
matched by name or alias) lead in that order; the rest follow in registry order, because
the catalog does not say which plugin contributed a command. An idle-only command is not
offered while the agent works.
Unsupported/terminal-only attempts never become model prompts; prompt HTTP also
refuses slash input; native busy/admission guards remain final. There is no
Commands dialog and no diagnostics dialog.

`POST /conversations/{id}/commands` accepts `{operation_id,name,tail}`. A transient
display outcome appears in a dismissible card above the composer; it is not a
conversation message. Handled and submitted outcomes need no card: native state and
the transcript show their effect.

Before dispatch, `pending-command.ts` durably records a conversation-scoped operation
identity/name, **not arguments**. Reload/reopen retains uncertainty. A fresh atomic
view must reconstruct before the read-only command receipt lookup can resolve that
exact outcome. An incomplete/missing receipt (including runtime loss) remains unknown
and blocks another mutation; **Check again** only reads again. No command is
replayed: every run sends a fresh operation ID, and if Mimir still answers that an
ID already ran, the backend returns that run's receipt instead. Receipt storage does
not promise generic exactly-once execution.

The footer ring uses native current-session prompt/turn observations; clicking it
shows used / window / remaining tokens, labeled estimated or stale where native says
so. Unavailable metrics stay unavailable, never invented zeroes.

## Inspection-only reported file changes (#238)

`tool.output_profile` is the product plugin's bounded projection of the native
public typed profile, shared by live observations and persisted tool results.
Studio never decodes saved `details` or reads current files to reconstruct a diff.
`FileChangeReport` renders supplied file paths, optional added/removed counts and
reported hunks beneath their originating tool result. Supplied EOF-newline changes
remain distinguishable; truncated lines never assert missing EOF terminators.
Rows start collapsed; native
`details`/`summary` supports keyboard activation and visible focus, and expanded
unified diffs have a bounded, keyboard-scrollable viewport. Text prefixes, status
labels and unavailable-count text do not depend on color.

Repeated edits stay separate in chronological invocation order, even when native
activity grouping shares a key. There is no cumulative workspace patch, approval,
Apply or Revert. Reopened rows explicitly say **Historical** and **not current
filesystem state**. Binary profiles show metadata only; partial, unavailable and
truncated content remain labeled. Generic/no-profile tools retain their actual
public output without claiming no files changed. Structured effects count toward
the same ephemeral transcript memory budget; no diff database is added.

Browser defence-in-depth bounds are 64 files, 400 rendered diff lines and 16 Ki
characters per expanded diff section; plugin bounds apply first. Supplied diff
sections are keyboard-navigable in both directions. Native partial/truncated
content remains explicitly labelled; section navigation cannot recover content
that the native public profile did not supply. Expanding a report is a reading
request, not a request to follow its growth. See #253 below.

## Files and Changes in the side panel

Both tabs read Git through the `git-workspace` plugin command. The panel host
reads the checkout and the default comparison (`task` for a plugin worktree,
else `uncommitted`) once per settled turn and hands that listing to every
surface; only the other comparison is read by the Changes tab itself. A listing
is every page the plugin returns, so Files and Changes see the same complete set.

Files keeps the project viewer with the tree on its right. A changed file gets
a File/Diff toggle and a green gutter mark on the lines its diff adds; a deleted
file shows only its diff. The tree's "Changed · n" scope lists just the changed
files under their folders, with the status letter from `fileStatus`. Picking
lines (the line numbers, Shift with the arrow keys, or a text drag) offers
"Add to chat" (Cmd or Ctrl+L) and "Ask". Both append an `@path:44-46` reference to
the composer draft; Ask leaves focus in the composer. Lines picked only on the
removed side are written as removed lines. A file tab opened with a line pages
to that line and centres it. A pulsing green dot marks each file a running
`write_file` or `edit_file` call is writing (`tool.target_path` of live running
rows, `filesBeingWritten`); the harness sends no path for anything else.

Changes shows "branch into base branch", the file count and `+/−` totals, one
row per file and the unified diff of the open row, which takes the same line
picking. The commit box offers only the actions `capabilities` admits:
Commit, Commit and push, Commit and open PR, Amend last commit. The first is the
primary button (Cmd or Ctrl+Enter), the rest sit in its menu, and a flow stops at
the first refusal and shows the plugin's message. The workspace reads
`capabilities` with each Git listing and hands them to the panel and the status card,
so one `CommitMenu` (`commit-box.tsx`) serves the commit box's chevron and the
finished card's Commit. The write-from-diff button
shows only while the conversation uses a Studio local model and no request is
running; `POST /api/coding/conversations/{id}/commit-message` drafts a title
and body from a bounded diff with that model, outside the conversation, and an
`unavailable` reply hides the button until the model changes.

## Next-request model picker (#244)

Code uses Chat's composer shell, editor sizing, Send and Stop controls and model
picker. The project, worktree and permissions stay below the prompt. Slash commands
work on a new chat. Mentions use the open conversation's catalog.

The picker searches the native model catalog. Connected rows offer Model info
and Copy model ID. Model info shows limits and reasoning controls reported by
the provider. A server may produce thinking without offering a reasoning control.
Only the selected row opens Code's Run settings. A refused selection, failed load or refused unload
appears in the open picker or beside the composer when the picker is closed.
**Retry** repeats a failed load with the selected options. An unload that
would interrupt a running request has no retry action. A catalog read fails quietly in the
background and while choices are on hand; only opening a picker with no catalog
announces it, with **Retry**. Automatic adoption of a resident model and status
polling are quiet. An unavailable selection is explained by the request status
(`coding-selection-unavailable`) and disabled Studio connections by the Send gate,
so the selector does not repeat them. Only the view that started a local load
can cancel it. A completed load or eject tells Chat to refresh the loaded model
without replacing a deliberate selection. Escape closes the picker or Model info
and returns focus to the trigger.

Before a conversation exists the same picker reads `GET /catalog` — the chosen
folder's effective settings via `?cwd=`, or the host home's when no folder is chosen
— and keeps the choice (provider/model/effort identities only, never content) in
browser storage with the folder (`new-conversation-memory.ts`). It is sent once as
`configuration` when Send creates the conversation; a confirmed change in an open
conversation becomes the next default. The effort control is a discrete rail with
one stop per offered level (drag, click or arrow keys).

`GET /conversations/{id}/models` is an open conversation's inventory. Exact provider ID + provider-local model
ID select a model; labels and API-model mapping are display/search metadata, never
replacement identities. Favorites persist only identity pairs. Reasoning positions
come only from the selected model's offered native values and disappear when none
exist. Switching models sends only the identity patch and lets Mimir reset effort
to its native default; there is no per-model remembered effort.

`POST /conversations/{id}/configuration` accepts only `{provider?,model?,reasoning?}`.
Studio sends `expected_route: {provider, model}` with the prompt and keeps it
with the delivery key for retries. This is a precondition. Only configuration
selects a model. A stale tab cannot use a different model for a new prompt.
A duplicate key recovers its native receipt without running again.

Native ordered state exposes next `configuration` and separate `running_configuration`.
The Studio frontend plugin serializes admission and model selection across tabs
of the same conversation. It refuses to switch models while a message is queued
or starting. Once the running turn has its model and no other message waits,
the picker can select the next one. Steering requires the running and selected
models to match, since a steer can also become a follow-up. The guard covers
the Studio plugin. Trusted third-party controllers with direct session control
manage their own admission policy.
The browser never rewrites active work or installs a potentially stale HTTP reply
as newer view state. Definite native refusal retains the selection; an uncertain
configuration response is not retried and requires authoritative reconstruction
before further configuration or input. Stop remains available during selection.

Catalog presence is not a health/credential check. Missing selected identities
remain visible without fallback, with catalog retry or replacement. Setup,
credentials and downloads remain in their existing workflows. Live refresh and
local preparation use native execution owners, not a browser scheduler or
compatibility checker.

## Studio local serving (#246)

Downloaded Studio chat models enter the same native catalog as provider
`studio-local`, with a stable provider-local ID derived from Studio's existing
semantic inventory identity. The backend projects current downloaded rows; it
neither saves another inventory nor adds downloads/onboarding to the picker.
The native built-in OpenAI transport uses Studio's authenticated serving endpoint.
One internal workflow credential per supervised process incarnation is minted by
Studio's existing credential owner, transferred through a one-use read-only inherited
pipe, and revoked after process exit. Native consumes/closes the descriptor before
threads, plugins or tools start; environment contains only its non-secret descriptor
number, never the credential. Legacy credential-bearing bootstrap variables are
refused. The credential is never catalog or browser diagnostic data.

Native execution resolves selection under its dequeue/configuration boundary,
then admits an exact request-scoped hold through Studio's process-wide lifecycle
gates before inference. The hold spans tool work, unanswered questions and native
delegated activity, independently of browser connection or retained conversation
lifetime. An idle conversation does not acquire a hold. Existing resident models
are borrowed without changing their settings/ownership; a different workload is
busy, never force-stopped or silently evicted to satisfy coding selection.

`execution_preparation` in the ordered native state distinguishes loading, busy,
failed and cleanup-pending. Retry local selection validates the exact current
choice with empty native configuration; it does not load or automatically replay
a failed prompt. Failed work must be explicitly resent. Cleanup-pending keeps
protection and prevents unsafe successor work. HTTP timeouts/disconnects retain
exact preparation receipts until acquisition/release is reconciled, and one
request's release cannot remove another request's hold.

The supervisor derives the loopback origin from the actual ASGI listening socket,
not browser Host/proxy headers. `UNSLOTH_MIMIR_STUDIO_URL` can explicitly configure
a trusted numeric-loopback HTTP origin (for example `http://127.0.0.1:8000` or
`http://[::1]:8000`). HTTPS, DNS hostnames, malformed ports, credentials and paths
are refused before a workflow credential is created, matching the native transport.
CPU-only compositions without inference can set
`UNSLOTH_MIMIR_LOCAL_SERVING=0`; the existing CPU browser driver does so explicitly.
Local lifecycle HTTP operations require the current private workflow key and exact
incarnation, not an ordinary browser credential. Process loss/failed native drain
is not clean release: retained protections remain a visible recovery obligation.

## Transcript projection and layout (UI refresh)

`transcript-model.ts` projects immutable native rows into chronological blocks:
user bubbles, Markdown reply text (the shared pure `MarkdownPreview`), accepted
answers, plans, notices, semantic public answers/reports, subagent lifecycle rows,
and **activity groups**. Consecutive tool and `reasoning` rows of one request form
one icon-led tree; reply text, a new request or a semantic answer ends it. Every
tool invocation stays its own item with its public result, including several calls
on one delegated attempt (e.g. a launch and a refused message); launches form their
own agents card. Lifecycle records of one attempt are deduplicated. Icons and summary verbs come from native `display_kind` (`shell`, `file_read`,
`file_change`, `file_*_search`, `web`, `status`, `mcp`, …), never tool names; unknown
kinds are counted as tools. Read counts use the SDK's `location_count` for batches
and default to one per call when absent. Edited paths are counted once. A group
of exactly one command names it
("Ran `pytest -x -q`") and opens straight to its boxed output. A group opens itself only while live; a
reader's choice wins and survives remounts. Each item expands to its actual bounded
output, typed file-change diff and native identities.

`reasoning` rows show only public native summaries. One "Thought process" control
per group reveals them in order between the tools. A thinking-only group uses
its own title for the toggle. Liveness comes from the native `active_request`. Only the tail rows of
that request in the latest window are live, never an older request's completed
group. A frozen historical reading window (`viewingEarlier`) infers nothing live,
even for the still-active request; tool rows show their supplied status as is. No timestamps or
durations are synthesized.

Block and item keys are native row identities: invocation and accepted-answer
identities (which also correlate a live row with its saved row), otherwise the
native row `id` (saved rows are `{entry}` / `{entry}:{block}`), so prepending or
evicting history never moves a key, disclosure or reading anchor to other content.
**Native gap:** live text, reasoning and user rows
(`{kind}:{run}:{turn}:{attempt}:{index}`, `live:{position}`) carry no identity shared
with their saved rows, so those blocks remount once at the saving checkpoint.
Studio applies all pages of that checkpoint together, then replaces provisional
prose. Reply Copy becomes available when the turn has finished and uses Studio's
shared clipboard support, including on LAN HTTP.
`run-session.ts` reuses derived row objects by reference so unchanged blocks keep
identity and memoized components skip work.

Activity groups have a title even for one call ("Ran 1 command · read 2 files").
Only one label shimmers at a time. Rows hang off a tree. The trunk runs
under the title's chevron and each 32px row bends (6px radius) into a branch that
stops just short of its 16px icon; the last row's trunk ends in its elbow, others
continue past expanded output. Each row draws its connector as one SVG, so the
lines stay crisp at any height. Verb and argument sit on one line in the text
column — a shell call's argument is its bounded `tool.argument` command (a saved
result without input keeps its call's argument), other subjects come from the
native title, file paths are a basename chip titled with the full path. The verb
is the same for every status (a shell call is "Run" while running and after), so
completion never shifts the command; only the subject truncates, and the caret
after it is always laid out (shown on hover/focus and while open). The row expands
in the text column to the full command and its verbatim output, or a colored diff.
Failed rows are tinted; cancelled/interrupted keep their status word.

A tool call arriving in a live group reveals once: its slot grows open, its
connector draws trunk then elbow, then icon and text rise 2px into place. A row
joining a tree first grows the previous row's trunk toward it. A new group shows
the title first. Rows start 40ms later, staggered by 32ms for up to three steps. Arrival is
decided once per invocation identity, recorded in the transcript's disclosure
memory and latched on the element, so nothing replays: rows present in the
transcript's first populated frame, history pages, reopened or remounted groups,
settled groups and the live-to-saved swap (same invocation key) stay still.
Thinking rows never arrive, since their live and saved identities differ. Both
OS reduced motion and Studio's reduced-motion setting turn the reveal off. A fast tool keeps its group open until the connector finishes drawing. The reader can still collapse it immediately.
Closing a group or row (automatically when it settles, or by the reader) folds
its height away over 220–600ms and then unmounts. Reduced motion folds at once. Focus inside
moves to the control that folds it. A closed group renders no rows.

Reply Copy sits only under text that ends its own request's turn. Text followed
by that request's tool work, or by a plan (the plan answers), is not the reply,
even when the turn then stops without one; a later request whose prompt has no
public text does not take Copy from the earlier reply. A historical page trimmed
before newer history or running work never finishes its last turn.

A delegation launch (native `agent` tool) joins the request's agents card
(see Subagents above); calls about an agent stay ordinary rows with their output,
and a later lifecycle record of a launched attempt adds no second row. Inputs with no public text (delivered agent results) render nothing.
Streaming replies use `MarkdownPreview streaming`: the shared incremental parse of
only the growing tail and repaired unfinished syntax. Text never fades in: it
shows in reading order whatever its Markdown kind, and a remount replays nothing.
A **Working…** line appears after 200ms without visible streaming activity during
a request. Short handoffs between tools and replies stay quiet.

Layout: a header with the conversation title; a full-height transcript with delivery recovery and command feedback at its tail, and the
status card floating at its top right; a bottom
dock with question, approval and plan decisions, the current goal, the
composer (attach, Plan mode chip, prompt, model chip, Send/Stop) and a footer
(folder, branch, permissions, compaction). The runtime notice appears only when the Mimir
process needs attention and offers **Restart Code**. Stable selectors:
`coding-activity-group`, `coding-reasoning`, `coding-tool-row`, `coding-child-row`,
`coding-mention-list`, `coding-composer-surface`, `coding-plan-mode`,
`coding-run-status` (screen-reader only).

## Status card

`status-card.tsx` reads only the workspace model. The transcript reserves a row
for it before the first usage update. If only context is available, a single
Workspace toggle opens the details. The header already shows the token count.
The branch in the 34px pill with its
line totals opens Changes, the running-agents count opens Agents and shows them on
hover, the tasks count and the chevron pin the card open. Waiting and a blocked goal
turn the pill amber and name the request; a goal the harness paused (its turn limit,
a question for the person, a restart) waits on the person too, one they paused does
not; a finished turn shows a green check.
Pinned open (remembered per browser) it is a 300px card: branch with file count,
line totals, worktree and Review; the agent's task list (native `state.todos`, the
model's own `update_status` list: progress it reports, not verified work, shown with
the present-tense form while in progress); subagents worded as the agents card words
them (`agentLine` and `agentIcon` in `subagent.ts`; the sidebar's subagent rows show
the activity too), each opening in
the side panel; and a context footer whose ring turns amber above 85% with Compact
(the native compaction command, shown only when it can run). While the turn runs the
footer shows the last model response's output speed (`usage.last_response`, output
tokens over its streaming time), else the turn's time so far. The plugin stamps a
request's start on its own clock, so the backend adds `execution.elapsed_ms` to each
view event and the run rebases it on the browser's clock when it arrives. A finished
turn reads "Done · 9m" in the pill and "Turn finished 9m 12s" in the card, from
`usage.execution.duration_ms`. While something waits
it lists every pending request instead, and each row scrolls to and focuses the
composer, which is the only place requests are answered. After a turn it folds into
Review (opens Changes), Commit (a menu of the commit actions valid now; picking one
opens Changes with that action first and the summary focused, and with none valid
there is no Commit), goal, task and agent summaries. A verified goal
reads "Goal verified · reviewer accepted" (Mimir writes a completion only when the
review accepts) and opens the goal's card under the strip; tasks unfold in place and
agents open the Agents tab. Values the
harness does not report stay hidden. Selectors: `coding-status-pill` and
`coding-status-card` (both with `data-status`), `coding-status-agent`,
`coding-status-request`, `coding-context-usage`, `coding-background-terminal`.

Background lists the commands any agent of the chat left running (`shell` runs that
yielded), the main agent's and every subagent's the harness still holds, from
`GET /api/coding/conversations/{id}/terminals`. A subagent's row names it after the
command (`agent.handle`, named by the shared subagent rule); the design's rows have
no owner slot. Studio shows no ended commands, so it reads no `termination_reason`. The harness pushes nothing, so
`background-terminals.ts` reads the list every 2 seconds only while the card is
open and a run is active or a command still runs (`keepPolling`). A failed read
keeps the last list and is retried on the same beat. Finished
commands leave the list. While the agent works each row shows the command's first
line, then the local address its output printed (the backend reads each running
command's last 4 KiB, `core/coding_terminals.py`) with a globe that opens it in the
panel's Browser tab, else how long it has run. After a turn the rows read "still
running" with Stop (`POST .../terminals/{launch_id}/stop`, whichever agent owns it), which shows a spinner
until the harness confirms the processes are gone. A refusal stays beside that
command and leaves Stop available for another attempt.

## Navigation, landing and Stop authority (interaction refresh)

`session.ts` holds one `PendingOpening {operation:"create"|"open", id}`. Opening a
saved conversation is supersedable: a newer open or **New coding conversation**
aborts the older request (`AbortSignal`) and bumps the navigation revision, so its
late reply never replaces the newer view (a superseded open that did succeed only
refreshes the list). A pending create is not supersedable, because it may already
own a native conversation; uncertain creates still block until inspected. Saved
session buttons carry `data-conversation-id` and `aria-busy` and stay clickable
while another open is pending.

**New conversation** returns at once to the landing (`active: null`) with the open
conversation's folder — otherwise the remembered one — and the remembered model
already chosen; no folder dialog opens. While a create is pending it is disabled
and `startNew()` refuses (returns false), so the create is neither orphaned nor
repeated; it opens what it created. An uncertain create keeps its reconciliation on
the landing, which cannot create another copy. The workspace row below the composer
shows the Studio host, selected folder and current Git branch when available. The
draft picker offers local checkouts and **Open folder…**. In an open conversation
the folder opens Files; the branch is a label, and the status card opens Changes. Send (or Enter)
creates the conversation with the native canonical-folder authority, and the new
owner sends the carried draft exactly once when it can accept it. `@` and `/` open
nothing until a conversation exists. In the mention picker, Tab and Shift+Tab cycle
through All, Files, Skills and Agents. Enter inserts the highlighted result. Selected files, skills and agents appear inline
at their original text ranges. Backspace immediately after a mention, or Delete
immediately before it, removes the selected token in one edit.

The session owns the composer draft of the current view (`state.draft`: text,
selected mentions, images, images still being read and attachment errors). The
landing is read-only while its create is pending, and the conversation created from
the landing takes over that same draft object. Opening any conversation, a create started from an open conversation,
and New each start a fresh draft, so no conversation inherits a draft meant for
another; an uncertain create leaves the draft on the landing. A new composer whose
field is empty shows its draft's text; one that already has text is never
overwritten.

The landing's `/` menu offers `START_COMMANDS` (`/goal`, `/plan`), Studio's own
words because the command registry belongs to a chat that does not exist yet.
`/plan` stays command text, so Send creates the chat and sends it as the first
message. `/goal` opens the goal draft on the landing (`LandingGoalDraft`, keyed by
the landing's draft). Start goal calls `session.startGoal`, which creates the chat
named by the objective and carries the goal (`carriedGoal`) instead of sending the
prompt. The new chat's composer opens it as its own goal draft and starts it as
soon as the chat admits a start. When the chat's terminal permissions failed, or a
start is refused, the draft stays open with its values and the reason.

`codingStopTarget(state)` is the only Stop gate. It targets the exact
`active_request` this opened owner last reported, including while history is read,
native recovery runs, or the event stream is lost, delayed or being rebuilt: cancel
needs only the exact conversation, request and opening generation, never a live
view, and native answers a stale request with `cancel_requested:false`. Observed
completion or newer native state retargets it; there is no target before any
capture, while stopping or reconciling an action, or after owner loss/a new runtime
incarnation, so a successor, stale generation or another conversation is never
cancelled.

## Chat list

`coding-sidebar/` draws the saved conversations below the app sidebar's nav rows,
which stay Studio's own. `model.ts` is the whole list as data, with no React:
sections (Projects, then Chats with no folder; or Needs you, Running, Finished,
Idle; or one Chats list), project groups by `cwd`, and chat rows with their
`ChatStatus` from `workspace-model.ts`, a second line, and subagent rows. A need
bubbles up: a waiting subagent turns its chat and its project amber. The second
line shows the first match of the need, what it is doing, its branch and line
counts, and its model, as the Display options allow; compact rows have one line.
Pinned chats lead, then chats that need you when that switch is on, then last
activity or title. Last activity is the native `updated_at` (the newest saved
entry) from the list, moved forward by the open chat's `state.info` and by
summaries; a chat with none keeps the native order. Running and
waiting subagents hang under their chat on a thread under its status icon;
finished ones fold into one "n finished" row that opens the Agents view.

Studio keeps each account's marks per chat (`meta`: name, pin, archive, unread,
last seen) beside native history. The session shows a change at once and undoes
it with an error if the host refuses. Opening a chat marks it read and seen;
leaving it, by opening another, New, or leaving the page, marks it seen. A chat
is unread when marked so, or when a turn ended after it was last seen and it is
not open.

What a chat is doing (`ChatActivity`) comes from two places. The open chat reports
it into `live.ts`: `bridge.tsx`, inside the side panel's provider, derives it from
the open run and also carries the list's requests to open a subagent or the Agents
view in the panel. Every other chat the Mimir process has open reports through one
stream, `GET /api/coding/summaries` (`summaries.ts`): the backend subscribes to the
plugin's `summaries` once per process, keeps the latest summary per conversation
(`core/coding_summaries.py`, which keeps only the fields the list reads, skips wait
kinds it does not know and drops a summary it cannot read) and sends each browser a
`reset` with all of them, then each `summary` and `summary_closed`, as `view` events.
`summaryActivity` maps one to the same `ChatActivity`: its waits (approval, question,
plan review, blocked goal, a goal the harness paused, with the subagent that asks),
running, the task in progress, its running
subagents, and, once its work stops, its `updated_at` as the end of its turn, so it
reads unread when that is after the chat was last seen. The open chat's own report
wins. While the stream is down no other chat shows a status, and it reconnects with
backoff. Chats Mimir has not opened show from the list alone. Branches for other rows come from
`GET .../git-summary`, read once per chat a minute while the row is on screen and
again when its work stops. Display options and folded projects persist in
`localStorage`.

Rows keep `data-conversation-id`, `aria-current`, `aria-busy` and the cwd title.
F2 or **Rename** in the right-click menu renames a row in place (Enter saves, Esc
cancels). The menu shows only what applies: **Copy branch name** with a known
branch, **Open folder** where the host can open a file manager for this user,
and **Delete chat…**. The dialog reads "Delete this chat?" and, when the chat runs
in a task worktree, offers to remove it through the Git plugin; uncommitted work
needs a second, explicit discard. Deleting refuses while the chat works. Otherwise
the backend removes the worktree when asked, closes the chat and asks the harness
to delete its history (`delete`). The row leaves only when that succeeds; a chat
already gone counts as deleted. A chat another window or app still has open is
refused (`busy`): the dialog says "This chat is open elsewhere" with Close only.
The harness answers `busy` only to the delete itself, and Git is reached only
through the open chat, so a worktree removal asked for in the same delete has
already happened by then; nothing else changes before the harness accepts. The first header carries
**Display options** and **New conversation**; the list reads history again when
the window regains focus. Clicking the **Code** row while already on the route
also starts a new conversation, which is the way in from the icon rail.

## Long-conversation reading (#253)

`transcript-reader.ts` retains viewport geometry and focus intent only. Streaming
follows while the main transcript is already at its bottom (48px tolerance).
Reading above the bottom (including up a live thought) or expanding a report pauses
following; scrolling inside tool or diff output does not. Keyboard-operable
**Jump to latest** explicitly rejoins the latest projection and focuses the reading
region. **New activity** reports observed native state/activity/completion changes,
not an invented unread-message count. Captures/checkpoints, historical pagination
and replayed already-observed positions do not themselves mark new activity.
The authenticated bridge tags observations with an opaque native-process epoch;
one ephemeral position watermark suppresses replay without suppressing unseen
activity or low positions after an explicit runtime restart. Numeric usage-only
state reconstruction is diagnostic, not unread content. Scrolling down at the
newest edge of historical content rejoins the live projection. Releasing the
scrollbar thumb there also resumes following without moving focus; if newer saved
pages remain, the release loads the next one and keeps the paragraph instead.

Native invocation and accepted request/question identities supply stable
presentation keys without rewriting the native entry IDs. Anchors compensate for
inline expansion/collapse, saved-row replacement and history prepending. A
same-conversation reconnect retains the visibly busy projection and its mounted
controls until reconstruction completes; a native reset discards the superseded
branch rather than claiming it is still authoritative. Focus restoration does not
steal focus from the composer, picker, inspector or Settings.

Older/newer native pages are read at one immutable cut and merged into a bounded
historical window. Moving up within two screens of the top requests the next
older page without inserting a status row; a held scrollbar thumb requests it on
release, so the range never moves under the pointer. A cancelled press loads
nothing. Failed reads leave a Retry at
the affected edge. Opposite-edge eviction drops complete saved entries; readers
can scroll back to fetch them again or use **Jump to latest**. The latest projection and historical reading window
are each bounded to 1000 rows / 2,097,152 measured JavaScript text/profile code
units. While away, an ephemeral reading snapshot follows the displayed projection
until eviction/reconnect requires freezing it. It is not a history database or a
performance guarantee; native output/read bounds and their partial labels remain.

Collapsed tool output is mounted lazily. Expanded tool/diff output is independently
keyboard-scrollable; long native messages (over 4000 characters or 80 lines) have
a labelled scrollable viewport without dropping their supplied text. Diff-section
navigation preserves access to supplied content beyond the per-section bound.

Run the CPU-only rendered driver with `--workload reading`; it records desktop
1440×1000 and narrow 390×844 row geometry, scrollTop and focus assertions. Real
native tool/streaming work uses a deterministic HTTP provider; 1664-row long-history
fixtures and delayed/disconnected browser transports are separately labelled.
Neither is live-model acceptance or human implemented-UI review.

## Side panel

Coding uses Studio’s `BrowserPanel`, tab store and session history. The store
groups each conversation’s tabs under `coding:<id>`. Switching back restores
its tabs, active selection and panel layout. The workspace supplies the Plan,
Activity, Agents, Files and Changes views through `WorkspacePanelContext`.
File paths and exact agent attempts identify individual tabs. The file reader
and child inspector keep their own reading state while the panel handles
selection, reordering, closing and reopening.

The Plan tab keeps the step list, revision history and comparison between
versions. Activity can jump to a folded call group. Selecting a file or an
agent opens its own tab. On narrow screens the panel starts below the chat,
with room for the pending approval. The tab strip scrolls the selected tab
into view on resize. Desktop dock width is saved separately.

The new tab searches project files and agent tasks and accepts addresses,
including local ports such as `:5173`. Browser windows open as separate tabs.
On desktop an explicit local address or the button for a running dev server
grants access to that local origin for the tab. Web builds use Studio’s
backend fetch and cannot load local addresses.

**Settings → Browser → Let models use the browser** applies to Chat and Code.
The **Browser use** switch under Suggested on a new web tab changes the same setting.
Code connects the active conversation automatically and opens the panel when
the agent uses it. The agent can inspect pages, interact with forms and switch
between this chat’s web tabs. Chat’s site permissions and approval prompts
apply even with full terminal access. Closing a pending approval cancels it.
Leaving the chat, hiding the window or turning off browser use ends access.
Returning to the chat reconnects if browser use is still on.

## Verification

```sh
npm --prefix studio/frontend ci --no-audit --no-fund
npm --prefix studio/frontend run typecheck
(cd studio/frontend && node --experimental-strip-types --test tests/coding-*.test.ts)
npm --prefix studio/frontend run build
```

The route browser driver is `studio/tools/coding_browser_acceptance.py`. It exercises
built UI → authenticated production routes → installed plugin → native Mimir.
Deterministic provider scenarios exercise actual native tools but are not live model
acceptance. See `studio/docs/coding-integration.md` and task-local reports for the
shared acceptance mapping, observed results, browser dimensions and external blockers.
