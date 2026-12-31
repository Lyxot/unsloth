// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

use std::sync::Arc;

use mimir_agent::{TreeNavigationRequest, TreeNavigationTarget, TreeSummaryMode};
use mimir_memory::{
    PlanLifecycleStatus, PromptCommandStatus, RunLifecycleStatus, SessionLeafTarget, SessionLease,
    SessionSelection,
};
use mimir_plugin::{
    PluginStateService, StateScope,
    session_control::{BranchAction, BranchResult, SessionError},
};
use mimir_types::{Message, StopReason};

use super::SessionController;

pub(super) async fn apply(
    controller: Arc<SessionController>,
    action: BranchAction,
    leaf: String,
    entry_id: String,
) -> Result<BranchResult, SessionError> {
    let leaf = SessionLeafTarget::Entry(leaf);
    match action {
        BranchAction::Fork => {
            let _idle = controller
                .reserve_runtime_idle()
                .map_err(SessionError::Busy)?;
            let selection = select(&controller, &leaf, &entry_id, action).await?;
            fork(&controller, selection).await
        }
        BranchAction::Rewind => {
            let lease = controller.acquire_navigation()?;
            let selection = select(&controller, &leaf, &entry_id, action).await?;
            let mut completion = controller.observe_request_completion(lease.id());
            lease.spawn_navigation(TreeNavigationRequest {
                target: TreeNavigationTarget::Selection(entry_id),
                from: Some(leaf),
                summary: TreeSummaryMode::None,
            });
            match completion.outcome().await.map_err(SessionError::Failed)? {
                Ok(outcome) if outcome.stop_reason == StopReason::EndTurn => {}
                Ok(_) => return Err(SessionError::Cancelled),
                Err(error) => {
                    // Restoring an unavailable model can fail after the journal has moved.
                    if controller.configuration().unavailable.is_none()
                        || controller
                            .memory
                            .active_leaf_target(&controller.session_id)
                            .await
                            .ok()
                            != Some(selection.target_leaf)
                    {
                        return Err(SessionError::Failed(error.to_string()));
                    }
                }
            }
            Ok(BranchResult {
                session_id: controller.session_id.clone(),
                editor_text: selection.editor_text,
            })
        }
    }
}

async fn select(
    controller: &SessionController,
    leaf: &SessionLeafTarget,
    entry_id: &str,
    action: BranchAction,
) -> Result<SessionSelection, SessionError> {
    let id = &controller.session_id;
    let saved = controller
        .memory
        .load_transcript(id)
        .await
        .map_err(|error| SessionError::Failed(error.to_string()))?;
    let stale = || SessionError::NotFound("message is not on the current path".into());
    if saved.active_leaf_target() != *leaf {
        return Err(stale());
    }
    let path = saved
        .active_path_entries(leaf)
        .map_err(|error| SessionError::Failed(error.to_string()))?;
    let index = path
        .iter()
        .position(|entry| entry.id() == entry_id)
        .ok_or_else(stale)?;
    let mut selection = controller
        .memory
        .resolve_session_selection(id, entry_id)
        .await
        .map_err(|error| SessionError::Failed(error.to_string()))?;
    let unsupported = || SessionError::Invalid("unsupported branch point".into());
    match path[index].message() {
        Some(Message::User(_)) => {
            // A queued command can precede the previous turn's answer.
            let target = saved.resolved_entry_id(&selection.target_leaf);
            if path[..index]
                .iter()
                .rev()
                .take_while(|entry| Some(entry.id()) != target.as_deref())
                .any(|entry| entry.message().is_some())
            {
                return Err(unsupported());
            }
        }
        Some(message @ Message::Assistant(reply))
            if matches!(action, BranchAction::Fork)
                && reply.stop_reason != Some(StopReason::Error)
                && !message.display_text().is_empty() =>
        {
            // The answer precedes its terminal run, request and plan records.
            for entry in &path[index + 1..] {
                if entry
                    .run_lifecycle()
                    .is_some_and(|run| run.status != RunLifecycleStatus::Started)
                    || entry.prompt_command().is_some_and(|command| {
                        matches!(
                            command.status,
                            PromptCommandStatus::Completed
                                | PromptCommandStatus::Cancelled
                                | PromptCommandStatus::Errored
                        )
                    })
                    || entry.plan_lifecycle().is_some_and(|plan| {
                        matches!(
                            plan.status,
                            PlanLifecycleStatus::ReviewPending
                                | PlanLifecycleStatus::Completed
                                | PlanLifecycleStatus::Abandoned
                        )
                    })
                {
                    selection.target_leaf = SessionLeafTarget::entry(entry.id());
                } else {
                    break;
                }
            }
        }
        _ => return Err(SessionError::Invalid("not a selectable message".into())),
    }
    let cut = controller
        .memory
        .project_session(id, selection.target_leaf.clone())
        .await
        .map_err(|error| SessionError::Failed(error.to_string()))?;
    if cut.prompt_commands.iter().any(|command| {
        matches!(
            command.status,
            PromptCommandStatus::Queued | PromptCommandStatus::Started
        )
    }) {
        return Err(unsupported());
    }
    if let Some(plan) = &cut.plan_lifecycle {
        let store = crate::plan::PlanStore::for_cwd(&controller.cwd);
        let snapshot = store.artifact_snapshot(id, &plan.artifact);
        let document = crate::plan::PlanStore::load_artifact(&snapshot)
            .ok()
            .flatten()
            .ok_or_else(unsupported)?;
        if document.fingerprint() != plan.fingerprint {
            return Err(unsupported());
        }
    }
    Ok(selection)
}

async fn fork(
    controller: &SessionController,
    selection: SessionSelection,
) -> Result<BranchResult, SessionError> {
    const TERMINAL: &str = "studio.sandbox-terminal";
    let id = mimir_memory::new_session_id();
    let _lease = SessionLease::try_acquire(&controller.configuration().settings.dir, &id)
        .map_err(|error| SessionError::Failed(error.to_string()))?
        .ok_or_else(|| SessionError::Busy("fork is already in use".into()))?;
    // Store restrictions before the fork becomes discoverable. Never copy temporary grants.
    let state = PluginStateService::new(
        controller
            .runtime
            .config_store()
            .agent_dir()
            .join("plugin-state"),
        &controller.cwd,
    );
    let key = format!("permissions/{id}").into_bytes();
    let revision = state
        .put(
            TERMINAL,
            StateScope::Global,
            key.clone(),
            None,
            br#"{"terminal":"ask","edits":"ask","edit_grant":null}"#.to_vec(),
        )
        .map_err(|error| SessionError::Failed(error.to_string()))?;
    let result = crate::app::create_tree_fork(
        &controller.memory,
        &crate::plan::PlanStore::for_cwd(&controller.cwd),
        &controller.session_id,
        selection,
        id.clone(),
        &controller.command_token(),
    )
    .await;
    match result {
        Ok(fork) => Ok(BranchResult {
            session_id: fork.target_session_id,
            editor_text: fork.editor_text,
        }),
        Err(error) => {
            if matches!(controller.memory.session_info(&id).await, Ok(None)) {
                let _ = state.delete(TERMINAL, StateScope::Global, key, revision);
            }
            Err(SessionError::Failed(error.to_string()))
        }
    }
}
