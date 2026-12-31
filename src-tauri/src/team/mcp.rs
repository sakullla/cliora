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
use crate::team::store::CreateTeamTaskInput;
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
    let runtime = match tokio::runtime::Builder::new_multi_thread()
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
        let server = TeamMcp::new(args.socket, args.token);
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

const TEAM_STATUS_DESC: &str = "Inspect the current Agent Team status, members, DAG task counts, active write leases, and coordination metrics.";
const LIST_READY_DESC: &str = "List all currently ready (unblocked, unclaimed) tasks in the team DAG with their compact structured contracts (goal, ownedPaths, acceptanceCriteria, upstreamSummary).";
const CREATE_TASKS_DESC: &str = "Create one or more tasks in the team DAG with optional dependencies (dependsOn), ownedPaths, acceptanceCriteria, and optional verificationGate. Cyclic dependencies are rejected.";
const CLAIM_TASK_DESC: &str = "Atomically claim a ready task by taskId. Enforces concurrency limits and same-directory ownedPaths write-lease conflict checks.";
const COMPLETE_TASK_DESC: &str = "Submit task completion with a concise structured resultSummary (or submit a Reviewer gate decision approve/reject for a verifying task). Triggers verification gates and automatically unlocks downstream tasks on pass.";
const SEND_MESSAGE_DESC: &str = "Send a concise structured Mailbox message (max 8 KiB) to a specific team member (toMemberId) or broadcast to the team (omit toMemberId).";
const READ_INBOX_DESC: &str = "Read unread (or all) Mailbox messages addressed to this team member and mark direct messages as read.";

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
    pub tasks: Vec<CreateTaskItemArgs>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClaimTaskArgs {
    pub task_id: String,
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
}

#[derive(Clone)]
pub struct TeamMcp {
    socket: Arc<Option<String>>,
    token: Arc<String>,
    tool_router: ToolRouter<Self>,
}

impl TeamMcp {
    pub fn new(socket: Option<String>, token: impl Into<String>) -> Self {
        Self {
            socket: Arc::new(socket),
            token: Arc::new(token.into()),
            tool_router: Self::tool_router(),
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
    async fn team_status(&self) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::TeamStatus).await
    }

    #[tool(name = "list_ready_tasks", description = LIST_READY_DESC)]
    async fn list_ready_tasks(&self) -> Result<Json<Value>, String> {
        self.forward(TeamIpcOperation::ListReadyTasks).await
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
        self.forward(TeamIpcOperation::CreateTasks { tasks: inputs })
            .await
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
        })
        .await
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for TeamMcp {}
