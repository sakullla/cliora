//! Thin stdio MCP helper for Agent Team coordination.
//!
//! Invoked early before Tauri starts:
//! `cliora --cliora-internal-team-mcp-v1`
//!
//! Reads per-session `CLIORA_TEAM_SOCKET` and `CLIORA_TEAM_TOKEN` from the
//! process environment (or optional `--socket` / `--token` flags), never opens
//! SQLite or `CredentialStore`, and forwards every tool call to the running
//! per-user Team IPC broker. When the broker is absent or the token is revoked,
//! every tool fails closed with a structured JSON error.

use std::sync::Arc;

use rmcp::handler::server::router::tool::ToolRouter;
use rmcp::handler::server::wrapper::{Json, Parameters};
use rmcp::schemars::JsonSchema;
use rmcp::{tool, tool_handler, tool_router, ServerHandler, ServiceExt};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::team::dag::VerificationGate;
use crate::team::ipc::{self, TeamIpcOperation};
use crate::team::store::{CreateTeamTaskInput, LeadTaskPatch};
use crate::team::{ENV_TEAM_SOCKET, ENV_TEAM_TOKEN};

pub const MCP_ARGUMENT: &str = "--cliora-internal-team-mcp-v1";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpLaunchArgs {
    pub socket: Option<String>,
    pub token: String,
}

pub fn parse(args: &[String]) -> Result<McpLaunchArgs, String> {
    let mut socket: Option<String> = std::env::var(ENV_TEAM_SOCKET)
        .ok()
        .filter(|s| !s.trim().is_empty());
    let mut token: Option<String> = std::env::var(ENV_TEAM_TOKEN)
        .ok()
        .filter(|s| !s.trim().is_empty());

    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--socket" => {
                socket = Some(
                    rest.next()
                        .cloned()
                        .ok_or_else(|| "--socket 缺少取值".to_owned())?,
                );
            }
            "--token" => {
                token = Some(
                    rest.next()
                        .cloned()
                        .ok_or_else(|| "--token 缺少取值".to_owned())?,
                );
            }
            other => return Err(format!("未知参数：{other}")),
        }
    }

    let token = token.ok_or_else(|| format!("缺少 {ENV_TEAM_TOKEN} 或 --token"))?;
    Ok(McpLaunchArgs { socket, token })
}

/// Early entry point called from `main.rs` before Tauri starts.
/// Returns `false` for normal application launch.
pub fn helper_entry() -> bool {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) != Some(MCP_ARGUMENT) {
        return false;
    }
    let code = match parse(&args[1..]) {
        Ok(parsed) => serve_stdio(parsed),
        Err(message) => {
            eprintln!("{message}");
            2
        }
    };
    std::process::exit(code);
}

fn serve_stdio(args: McpLaunchArgs) -> i32 {
    // Each member owns a tiny stdio forwarder. Do not allocate a worker
    // per CPU for every member. Blocking stdio and IPC use Tokio's pool.
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(_) => {
            eprintln!("无法启动团队 MCP 服务");
            return 2;
        }
    };
    runtime.block_on(async move {
        let lead = std::env::var(super::ENV_TEAM_LEAD).as_deref() == Ok("1");
        let lead_only = std::env::var(super::ENV_LEAD_ONLY_PLANNING).as_deref() == Ok("1");
        let server = TeamMcp::for_role(args.socket, args.token, lead, lead_only);
        let service = match server.serve(rmcp::transport::stdio()).await {
            Ok(service) => service,
            Err(error) => {
                eprintln!("团队 MCP 服务未能完成协议协商：{error}");
                return 1;
            }
        };
        match service.waiting().await {
            Ok(_) => 0,
            Err(_) => 1,
        }
    })
}

const TEAM_STATUS_DESC: &str = "Goal, budget, unread count. Page roster, my tasks and leases via nextOffset. Do not poll.";
const LIST_READY_DESC: &str = "Page through ready task summaries using nextOffset. Lead sees all, workers see eligible tasks.";
const CREATE_TASKS_DESC: &str = "Batch DAG tasks. Use clientKey in dependsOn. Reuse requestId only for retries.";
const CLAIM_TASK_DESC: &str = "Claim a ready task atomically and return its contract and path leases.";
const COMPLETE_TASK_DESC: &str = "Report concise results, files, checks and caveats. Reviewers use reviewerDecision approve or reject.";
const SEND_MESSAGE_DESC: &str = "Send ≤8 KiB. Omit toMemberId to broadcast. Use inboxOnly for FYIs without waking anyone. Reuse requestId only for retries.";
const READ_INBOX_DESC: &str = "Read messageId or up to 8 unread messages (12 KiB). Only returned items are marked read. For history use includeRead then pass nextBeforeMessageId as beforeMessageId.";

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTaskItemArgs {
    /// Optional symbolic key so tasks in the same batch can reference each other in dependsOn.
    pub client_key: Option<String>,
    pub title: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub priority: i32,
    pub assigned_member_id: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default)]
    pub acceptance_criteria: Vec<String>,
    /// Optional JSON reviewer verification gate: {"kind":"reviewer","reviewerMemberId":"...","instructions":"..."}. Command gates can only be configured by the desktop user.
    pub verification_gate: Option<Value>,
    pub max_retries: Option<u32>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTasksArgs {
    pub request_id: Option<String>,
    pub tasks: Vec<CreateTaskItemArgs>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClaimTaskArgs {
    pub task_id: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageArgs {
    #[serde(default)]
    pub offset: u32,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompleteTaskArgs {
    pub task_id: String,
    #[serde(default)]
    pub result_summary: String,
    /// Optional reviewer decision when reviewing a verifying task: "approve" or "reject".
    pub reviewer_decision: Option<String>,
    pub reviewer_notes: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SendMessageArgs {
    #[serde(default)]
    pub inbox_only: bool,
    pub request_id: Option<String>,
    /// Omit to broadcast to the team.
    pub to_member_id: Option<String>,
    pub task_id: Option<String>,
    pub subject: Option<String>,
    pub body: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadInboxArgs {
    #[serde(default)]
    pub include_read: bool,
    pub message_id: Option<String>,
    pub before_message_id: Option<String>,
}

#[derive(Clone)]
pub struct TeamMcp {
    socket: Arc<Option<String>>,
    token: Arc<String>,
    tool_router: ToolRouter<Self>,
}

// JSON Schema 2020-12 is the default MCP dialect. The generated schema for
// Json<Value> declares only that dialect and puts no constraints on output.
// Preserve actual output contracts and any other explicit schema dialect.
fn compact_schema(tool: &mut rmcp::model::Tool) {
    const DEFAULT_DIALECT: &str = "https://json-schema.org/draft/2020-12/schema";
    if tool.input_schema.get("$schema").and_then(Value::as_str) == Some(DEFAULT_DIALECT) {
        Arc::make_mut(&mut tool.input_schema).remove("$schema");
    }
    if tool.output_schema.as_ref().is_some_and(|schema| {
        schema.len() == 1 && schema.get("$schema").and_then(Value::as_str) == Some(DEFAULT_DIALECT)
    }) {
        tool.output_schema = None;
    }
}

impl TeamMcp {
    #[cfg(test)]
    pub fn new(socket: Option<String>, token: impl Into<String>) -> Self {
        Self::for_role(socket, token, false, false)
    }

    pub(super) fn for_role(
        socket: Option<String>, token: impl Into<String>, is_lead: bool, lead_only: bool,
    ) -> Self {
        let mut tool_router = Self::tool_router();
        if !is_lead {
            tool_router.remove_route("update_task");
            if lead_only {
                tool_router.remove_route("create_tasks");
            }
        }
        for route in tool_router.map.values_mut() {
            compact_schema(&mut route.attr);
        }
        Self {
            socket: Arc::new(socket),
            token: Arc::new(token.into()),
            tool_router,
        }
    }

    pub fn tools(&self) -> Vec<rmcp::model::Tool> {
        self.tool_router.list_all()
    }

    async fn forward(&self, operation: TeamIpcOperation) -> Result<Json<Value>, String> {
        let socket = self.socket.clone();
        let token = self.token.clone();
        let attempt = tokio::task::spawn_blocking(move || {
            ipc::call(socket.as_deref(), &token, operation)
        })
        .await;
        match attempt {
            Ok(Ok(response)) if response.ok => Ok(Json(response.data.unwrap_or(Value::Null))),
            Ok(Ok(response)) => Err(failure_document(&response.code, &response.message)),
            Ok(Err(message)) => Err(failure_document(ipc::CODE_OFFLINE, &message)),
            Err(_) => Err(failure_document(ipc::CODE_PROTOCOL, "团队协调请求未完成")),
        }
    }
}

fn failure_document(code: &str, message: &str) -> String {
    serde_json::to_string(&json!({ "ok": false, "code": code, "message": message }))
        .unwrap_or_else(|_| "{\"ok\":false}".to_owned())
}

#[tool_router(router = tool_router)]
impl TeamMcp {
    #[tool(name = "team_status", description = TEAM_STATUS_DESC)]
    async fn team_status(&self, args: Parameters<PageArgs>) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::TeamStatus { offset: args.0.offset }).await
    }

    #[tool(name = "list_ready_tasks", description = LIST_READY_DESC)]
    async fn list_ready_tasks(&self, args: Parameters<PageArgs>) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::ListReadyTasks { offset: args.0.offset }).await
    }

    #[tool(name = "task_context", description = "Fetch one task's full contract, dependency IDs, worktree, result and gate feedback.")]
    async fn task_context(&self, args: Parameters<ClaimTaskArgs>) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::TaskContext { task_id: args.0.task_id }).await
    }

    #[tool(name = "create_tasks", description = CREATE_TASKS_DESC)]
    async fn create_tasks(&self, args: Parameters<CreateTasksArgs>) -> Result<Json<Value>, String> {
        let mut inputs = Vec::with_capacity(args.0.tasks.len());
        for item in args.0.tasks {
            let gate: Option<VerificationGate> = match item.verification_gate {
                Some(val) => Some(
                    serde_json::from_value(val).map_err(|e| {
                        failure_document(ipc::CODE_PROTOCOL, &format!("verificationGate 格式无效：{e}"))
                    })?,
                ),
                None => None,
            };
            inputs.push(CreateTeamTaskInput {
                client_key: item.client_key,
                title: item.title,
                goal: item.goal,
                priority: item.priority,
                assigned_member_id: item.assigned_member_id,
                depends_on: item.depends_on,
                owned_paths: item.owned_paths,
                acceptance_criteria: item.acceptance_criteria,
                verification_gate: gate,
                max_retries: item.max_retries,
            });
        }
        self.forward(TeamIpcOperation::CreateTasks { tasks: inputs, request_id: args.0.request_id })
            .await
    }

    #[tool(name = "update_task", description = "Edit an unstarted task without a command gate. Use updatedAt as expectedUpdatedAt. Empty assignedMemberId clears assignment.")]
    async fn update_task(&self, args: Parameters<LeadTaskPatch>) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::UpdateTask { patch: args.0 }).await
    }

    #[tool(name = "claim_task", description = CLAIM_TASK_DESC)]
    async fn claim_task(&self, args: Parameters<ClaimTaskArgs>) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::ClaimTask {
            task_id: args.0.task_id,
        })
        .await
    }

    #[tool(name = "complete_task", description = COMPLETE_TASK_DESC)]
    async fn complete_task(
        &self,
        args: Parameters<CompleteTaskArgs>,
    ) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::CompleteTask {
            task_id: args.0.task_id,
            result_summary: args.0.result_summary,
            reviewer_decision: args.0.reviewer_decision,
            reviewer_notes: args.0.reviewer_notes,
        })
        .await
    }

    #[tool(name = "send_message", description = SEND_MESSAGE_DESC)]
    async fn send_message(&self, args: Parameters<SendMessageArgs>) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::SendMessage {
            inbox_only: args.0.inbox_only,
            request_id: args.0.request_id,
            to_member_id: args.0.to_member_id,
            task_id: args.0.task_id,
            subject: args.0.subject,
            body: args.0.body,
        })
        .await
    }

    #[tool(name = "read_inbox", description = READ_INBOX_DESC)]
    async fn read_inbox(
        &self,
        args: Parameters<ReadInboxArgs>,
    ) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::ReadInbox {
            include_read: args.0.include_read,
            message_id: args.0.message_id,
            before_message_id: args.0.before_message_id,
        })
        .await
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for TeamMcp {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_compaction_preserves_other_dialects_and_real_output_constraints() {
        let mut tool = TeamMcp::new(None, "synthetic").tools().remove(0);
        let input = Arc::make_mut(&mut tool.input_schema);
        input.insert("$schema".into(), json!("https://json-schema.org/draft/2019-09/schema"));
        tool.output_schema = Some(Arc::new(serde_json::from_value(json!({
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object", "required": ["id"]
        })).unwrap()));
        let before = tool.clone();
        compact_schema(&mut tool);
        assert_eq!(tool, before);
    }
}
