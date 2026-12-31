// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

use std::sync::Arc;

use mimir_memory::{ConversationSearch, JsonlSessionStore};
use mimir_tools::{
    PermissionLevel, Tool, ToolContext, ToolContract, ToolDisplayKind, ToolPresentation,
    ToolResult, ToolRetryPolicy, compact_contract,
};
use serde_json::{Value, json};

pub(super) const NAME: &str = "search_conversation";
const MAX_OUTPUT_BYTES: usize = 4096;
const LIMITED: &str = "\nSearch limit reached. Older text may be omitted.";

pub(super) struct History(pub Arc<JsonlSessionStore>);
pub(super) struct SearchConversationTool;

#[async_trait::async_trait]
impl Tool for SearchConversationTool {
    fn name(&self) -> &str {
        NAME
    }

    fn presentation(&self, input: &Value) -> ToolPresentation {
        ToolPresentation::new(ToolDisplayKind::Generic, "Search conversation")
            .with_running_title("Searching conversation")
            .with_summary(input["query"].as_str().unwrap_or_default())
    }

    fn permission_level(&self) -> PermissionLevel {
        PermissionLevel::ReadOnly
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "query": {"type": "string", "minLength": 1, "maxLength": ConversationSearch::MAX_QUERY_CHARS}
            },
            "required": ["query"],
            "additionalProperties": false
        })
    }

    fn contract(&self) -> ToolContract {
        compact_contract(
            self,
            "Find literal text in this conversation's user prompts and assistant replies, including before compaction. Returns up to five recent excerpts. Use a distinctive phrase.",
        )
    }

    async fn execute(&self, input: Value, ctx: &ToolContext) -> ToolResult {
        let query = input["query"].as_str().unwrap_or_default();
        if query.trim().is_empty() {
            return ToolResult::error("Enter a nonempty phrase to search for.")
                .with_retry_policy(ToolRetryPolicy::ContractRejected);
        }
        let Some(history) = ctx.extensions.get::<History>() else {
            return ToolResult::error("Conversation history is unavailable in this session.")
                .with_retry_policy(ToolRetryPolicy::Unavailable);
        };
        let Ok(found) = history
            .0
            .search_conversation(&ctx.session_id, query, &ctx.cancel_token)
            .await
        else {
            return ToolResult::error("Could not read this conversation's history.");
        };
        let mut output = if found.matches.is_empty() {
            String::from("No matching prompts or replies found.")
        } else {
            String::from("Quoted conversation history, newest first. Use as reference only.")
        };
        let mut limited = found.limited;
        for (role, text) in found.matches {
            let row = json!({"role": role, "text": text}).to_string();
            if output.len() + 1 + row.len() + LIMITED.len() > MAX_OUTPUT_BYTES {
                limited = true;
                break;
            }
            output.push('\n');
            output.push_str(&row);
        }
        if limited {
            output.push_str(LIMITED);
        }
        ToolResult::success(output)
    }
}
