// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

use super::{
    CancellationToken, ContentBlock, JsonlSessionStore, Message, MimirError, Result, Role,
};
use crate::{SessionCompactionTrigger, fold};
use mimir_types::{MessageContent, StopReason, USER_DIRECT_SHELL_KEY};

const SEARCH_BYTES: usize = 4 * 1024 * 1024;
const MAX_ENTRIES: usize = 8192;
const CONTEXT_BYTES: usize = 160;
const MAX_MATCHES: usize = 5;

#[derive(Debug, Default)]
pub struct ConversationSearch {
    pub matches: Vec<(Role, String)>,
    pub limited: bool,
}

impl ConversationSearch {
    pub const MAX_QUERY_CHARS: usize = 128;
}

impl JsonlSessionStore {
    /// Search public prompts and replies on the active branch, newest first, including compacted turns.
    pub async fn search_conversation(
        &self,
        session_id: &str,
        query: &str,
        cancel: &CancellationToken,
    ) -> Result<ConversationSearch> {
        crate::validate_session_id(session_id)?;
        if query.trim().is_empty() || query.chars().count() > ConversationSearch::MAX_QUERY_CHARS {
            return Err(MimirError::Config("Invalid conversation query".into()));
        }
        let query = fold(query);
        let session_lock = self.session_lock(session_id);
        let _guard = tokio::select! {
            () = cancel.cancelled() => return Err(MimirError::Cancelled),
            guard = session_lock.lock() => guard,
        };
        let _read_guard = self.lock_session_query(session_id, cancel).await?;
        self.refresh_cached_from_durable(session_id).await?;
        self.ensure_cached(session_id).await?;
        let cached = self.cached.lock();
        let session = cached
            .get(session_id)
            .ok_or_else(|| MimirError::Config(format!("Session '{session_id}' is not loaded")))?;
        // Follow the journal's parent links without materializing the full branch.
        let leaf = session.resolved_entry_id(&session.active_leaf);
        let mut next = leaf.as_deref();
        let mut result = ConversationSearch::default();
        let mut remaining = SEARCH_BYTES;
        for _ in 0..MAX_ENTRIES {
            let Some(id) = next else { return Ok(result) };
            if cancel.is_cancelled() {
                return Err(MimirError::Cancelled);
            }
            let entry = session.entry(id).ok_or_else(|| {
                MimirError::Config(format!("Session branch references missing entry '{id}'"))
            })?;
            next = entry.parent_id();
            if entry
                .compaction()
                .is_some_and(|c| c.trigger == SessionCompactionTrigger::PlanHandoff)
            {
                return Ok(result);
            }
            let (role, content) = match entry.message() {
                Some(Message::User(user)) if user.details.get(USER_DIRECT_SHELL_KEY).is_none() => {
                    (Role::User, &user.content)
                }
                Some(Message::Assistant(reply)) if reply.stop_reason != Some(StopReason::Error) => {
                    (Role::Assistant, &reply.content)
                }
                _ => continue,
            };
            let found = match content {
                MessageContent::Text(text) => excerpt(text, &query, &mut remaining),
                MessageContent::Blocks(blocks) => {
                    blocks.iter().rev().find_map(|block| match block {
                        ContentBlock::Text { text, .. } => excerpt(text, &query, &mut remaining),
                        // Assistant display-only blocks can contain local command output.
                        ContentBlock::DisplayText { text } if role == Role::User => {
                            excerpt(text, &query, &mut remaining)
                        }
                        _ => None,
                    })
                }
            };
            if let Some(text) = found {
                result.matches.push((role, text));
            }
            if remaining == 0 || result.matches.len() == MAX_MATCHES {
                result.limited = true;
                return Ok(result);
            }
        }
        result.limited = next.is_some();
        Ok(result)
    }
}

fn excerpt(text: &str, query: &str, remaining: &mut usize) -> Option<String> {
    let start = text.ceil_char_boundary(text.len().saturating_sub(*remaining));
    *remaining = remaining.saturating_sub(text.len());
    let at = start + fold(&text[start..]).rfind(query)?;
    let from = text.ceil_char_boundary(at.saturating_sub(CONTEXT_BYTES).max(start));
    let to = text.floor_char_boundary((at + query.len() + CONTEXT_BYTES).min(text.len()));
    let lead = if from > 0 { "…" } else { "" };
    let tail = if to < text.len() { "…" } else { "" };
    Some(format!("{lead}{}{tail}", &text[from..to]))
}
