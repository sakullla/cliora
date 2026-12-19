# CLI 管理接口维护

在 `src-tauri/src/adapters/` 和 `src/adapters/` 中按工具登记实现。工具页从注册表读取能力，安装探测和账号操作以用户选中的可执行文件为准。无安装、启动失败和上游暂不支持是三种不同状态。版本号只证明探测成功，ACP 的真实交互验收单独记录。

## 新增与更新

- 使用 `version_text` 提取 CLI 自身版本。版本范围由各端口按能力声明。非交互版本检查需要的环境覆盖留在 `version_probe_environment`。
- `append_initial_prompt` 负责把提示词放入已构造的参数列表。保持每个参数独立，禁止拼接 shell 命令。登录入口与启动参数分开，交互登录由用户明确发起。
- `AccountAdapter::show_native_logins()` 可开启只读登录页。观察器只返回脱敏状态，原生凭据与托管账号分开。只读适配器关闭 `managed_login` 和 `import_native`。所有状态探测沿用公共进程、超时、版本与目录检查。
- `CliAdapter::native_quota()` 面向当前本机 CLI 登录。只在用户点击查询，且相同安装和上下文刚刚检查为已登录时执行。返回有限的分组名称、剩余比例和重置时刻。重置时间为 Unix 毫秒，登录检查时间沿用 Unix 秒。SSH 端和旧客户端没有此能力。不得将结果写到托管账号缓存。托管账号的 `official_usage()` 与历史消费统计各自独立。
- 私密字段在 Rust 端进入私有基线。若配置与 MCP 扩展共用一个文件，统一处理环境变量和请求头，测试从打开草稿到保存再读取的完整路径。
- 在工具页打开“工具诊断”，核对实际路径、版本、依赖、配置来源和能力证据。更换主机或工具后检查旧结果已清除。验证只读账号无接管与退出按钮。用 `cargo test --manifest-path src-tauri/Cargo.toml --lib published_management_matches_runtime_ports -- --nocapture` 核对注册表。设置 `CLIORA_PRINT_CAPABILITIES=1` 可以同时导出静态声明，输出不读取用户配置。

诊断通过 `agent_launch_range`、`project_model_override_range` 与 ACP 入口版本范围核对选中的安装。版本范围与后端启动校验同步维护，过往握手证据单列。
