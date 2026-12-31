use std::cell::RefCell;

use mimir_plugin_sdk::{
    CallContext, Capability, ToolExecution,
    exports::human_command_handler::CommandOutcome,
    has, json,
    raw::{agent_handlers, agent_types as ai, human_commands, tool_catalog},
    tool::{self, PermissionLevel, ToolDisplayKind},
};
use serde::Deserialize;
use serde_json::{Value, json as object};

use super::{Studio, Terminal};

pub const COMMAND: &str = "browser-link";

#[derive(Deserialize)]
struct BrowserTool {
    name: String,
    description: String,
    parameters: Value,
    read_only: bool,
}

impl BrowserTool {
    fn contribution(self, link: &str) -> tool_catalog::Contribution {
        let name = format!("studio_{}", self.name);
        tool_catalog::Contribution {
            callback: agent_handlers::AgentInterceptor::new(link),
            descriptor: tool_catalog::Descriptor {
                presentation: tool::presentation(
                    self.name.replace('_', " "),
                    ToolDisplayKind::Generic,
                ),
                name,
                usage: self.description.clone(),
                summary: self.description,
                input_schema: json::encode(self.parameters),
                examples: Vec::new(),
                recovery: "Use the visible browser panel and current page refs.".into(),
                permission_level: if self.read_only {
                    PermissionLevel::ReadOnly
                } else {
                    PermissionLevel::Write
                },
            },
            expected_generation: None,
            pin_predecessor: false,
        }
    }
}

#[derive(Default)]
pub struct Browser {
    _command: Option<human_commands::Registration>,
    active: RefCell<Option<(String, tool_catalog::Registration)>>,
}

impl Browser {
    pub fn new(enabled: bool) -> Self {
        let mut browser = Self::default();
        if enabled && has(Capability::ToolCatalog) {
            browser._command = human_commands::add(&human_commands::Descriptor {
                name: COMMAND.into(),
                description: "Connect the visible Code browser panel".into(),
                argument: human_commands::Argument::Optional("Browser link".into()),
                availability: human_commands::Availability::Any,
                aliases: Vec::new(),
                order: 0,
            })
            .ok();
        }
        browser
    }

    pub async fn command(
        &self,
        studio: Option<&Studio>,
        context: &CallContext,
        tail: &str,
    ) -> Result<CommandOutcome, String> {
        let (operation, link) = tail.split_once(' ').ok_or("Missing browser link.")?;
        match operation {
            "enable" => {
                let tools: Vec<BrowserTool> = request(studio, context, link, None).await?;
                let old = self.active.take();
                drop(old);
                let registration = tool_catalog::publish(
                    tools.into_iter().map(|t| t.contribution(link)).collect(),
                )?;
                self.active.replace(Some((link.to_owned(), registration)));
            }
            "disable" => {
                self.active.borrow_mut().take_if(|(id, _)| id == link);
            }
            _ => return Err("Unknown browser operation.".into()),
        }
        Ok(CommandOutcome::Display(operation.to_owned()))
    }
}

async fn request<T: serde::de::DeserializeOwned>(
    studio: Option<&Studio>,
    context: &CallContext,
    link: &str,
    action: Option<Value>,
) -> Result<T, String> {
    let conversation = context
        .snapshot()?
        .session_id
        .ok_or("Browser requires a chat.")?;
    let data = object!({"conversation_id": conversation, "link_id": link, "action": action});
    let (status, body) = studio
        .ok_or("Browser unavailable.")?
        .post("/api/coding/browser/action", data.to_string().into_bytes())
        .await?;
    if status != 200 {
        return Err("Browser disconnected or busy. Check the browser panel.".into());
    }
    serde_json::from_slice(&body).map_err(|_| "Invalid browser response.".into())
}

impl ToolExecution for Terminal {
    async fn intercept_tool_execution(
        &self,
        context: &CallContext,
        link: &str,
        input: ai::ToolExecution,
    ) -> Result<ai::ToolResult, String> {
        let name = input
            .tool_name
            .strip_prefix("studio_")
            .ok_or("Unknown browser tool.")?;
        let action = object!({"name": name, "arguments": json::decode(input.input)?});
        let result: Result<String, _> =
            request(self.studio.as_ref(), context, link, Some(action)).await;
        let text = result.unwrap_or_else(|error| format!("Error: {error}"));
        Ok(ai::ToolResult {
            is_error: text.starts_with("Error:"),
            ..tool::text(text)
        })
    }
}
