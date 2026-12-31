# 桌面端与自主 Agent Team 打磨记录

本次增量以 `d2bc9bb31` 为起点，对应[桌面端需求 R1 至 R13](../requirements/2026-12-31-桌面端竞争力补齐与自主AgentTeam编排.md)。以下记录这一轮工作树的行为与验证范围。原工作流的结项报告只覆盖当时的版本。具体命令参数见[使用参考](../reference.md#desktop-agent-teams)。

## 怎样减少长期团队的开销

1. 先写明结果、验收条件和负责路径。单一交付物可只建一个任务。可独立验收的任务再并发，写入同一路径的任务声明依赖或选择独立工作树。租约是协调约束，外部程序仍然可以改文件。创建时可勾选“团队成员中仅 Lead 可新建任务”，限制成员继续拆单。默认关闭，桌面用户保留建单能力。
2. 将任务、Lead 首次规划、消息唤醒纳入同一套并发与累计额度。默认最大并发 4，单任务自动轮次 6，门禁重试 2。长期运行时可另设累计唤醒次数。事务先预留机会，投递失败回收。重启、恢复和调限均保留累计值。达到上限后先调整限制，再显式恢复。
3. 以任务 ID、目标、产物目录和检查结论交接。自动任务与 Lead 提示各以 8 KiB 为界，直接上游摘要最多 16 条、合计 4 KiB。长路径不会作为截短的可执行范围下发。成员先查 8 项一页的候选摘要，需要写入前再取完整契约。`task_context` 返回任务关联、目录、结果和诊断，命令门禁的具体参数留在桌面。
4. 知会类消息勾选“仅入箱”，或用 `inboxOnly`、`--inbox-only`。广播逐人保留未读状态，自己发给自己也不唤醒。需要行动时尽量定向发送。积压消息最多合并 8 封、4 KiB 预览，未读正文每次最多 8 封、合计 12 KiB。历史翻页使用 `nextBeforeMessageId`，也可以按消息 ID 取原文。窗口广播事件只含路由和状态字段。
5. 建任务或发消息的回复丢失时，复用同一 `requestId` 和同一份内容。请求摘要和结果 ID 随原操作一起提交。跨会话重试可读回原结果且不重复派发，复用 ID 改内容会被拒绝。Lead 改单必须提供版本，无法绕过桌面门禁、审批或独立复核。未设请求 ID 的新操作不做内容去重。
6. ACP 有会话级 MCP 能力时使用临时工具，终端和回退模式通过会话环境里的辅助程序主动拉取。静默 PTY 无法证明当前可以安全输入。连接授权不写入会话恢复数据。取消、断开和重启会清理失效的租约，复核人失联留给人工处理。

**任务契约**　成员建单的重试次数不能高于团队设置。新建与编辑沿用相同的 UTF-8 字节限制。标题最多 240 字节，目标和复核说明各 4,096 字节，验收条件最多 32 项、每项 512 字节。负责路径最多 64 条，单条 4 KiB，总计 64 KiB。输入或脱敏结果超限时拒绝整个创建批次，编辑失败保留原值。命令疑似带明文凭据会被拒绝。已存路径字段结构异常时，候选列表、详情与认领均报错，不发出新的路径租约。

**费用口径**　用量栏分别列出上下文正增量、唤醒提示字节、有报告的轮次和输入输出 Token。重复的单轮用量快照只结算一次。缺失的侧别保持未知。美元软上限使用会话累计 USD 费用的正向变化。未上报、延迟上报、其他币种、手动交互和在途轮次可能导致账单超出预期。需要可预测地限制自动调用时，同时设置累计唤醒上限。

### 低成本起步示例

以一次搜索修复为例，先由 Lead 写清验收用例，再让一名成员完成实现，指定另一名成员独立复核。让复核人通过任务 ID 取差异位置和测试结果。只有复核通过后才能开始依赖该结果的工作。若工作量很小，可以直接由桌面用户建单，省去 Lead 的首次规划。

- 可先将并发设为 2，单任务自动轮次设为 3，门禁重试设为 1，累计唤醒设为 12，启用仅 Lead 建单。这组数值仅作为试跑示例。累计限额越低，越可能在一组任务结束前需要人工恢复。
- 对照总览台的完成任务数、唤醒数、门禁重试和提示字节。如果唤醒增加而完成数停滞，先检查消息是否反复要求确认、任务是否在等待复核、是否争用同一路径。纯进展改为仅入箱，依赖关系用任务边表达。
- 评估效果时，在同一团队、相同工作量和验收标准下记录开始与结束的累计值。用自动唤醒增量和提示字节增量分别除以完成任务增量。没有新完成项时保留原始计数。对比费用还需核对模型、币种、已上报轮次与供应商账单。

## 外部资料及采用范围

| 设计问题 | 联网核对与应用 |
| --- | --- |
| 并行分工 | [OpenAI 多智能体指南](https://developers.openai.com/api/docs/guides/responses-multi-agent)、[Anthropic 多智能体系统实践](https://www.anthropic.com/research/multi-agent-research-system)和 [Claude Code 团队指南](https://code.claude.com/docs/en/agent-teams)强调独立职责、协调开销和写入冲突。落实为按结果拆单、限并发、独立复核和路径租约。 |
| 上下文 | [Anthropic 上下文工程](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents)建议保留轻量引用、按需检索原始材料。采用任务契约、产物定位和定长摘要。[OpenAI 提示缓存](https://developers.openai.com/api/docs/guides/prompt-caching)说明前缀复用条件，动态交接独立传递。供应商缓存是否命中需要实际遥测。 |
| 成本信号 | [ACP 会话上下文和费用提案](https://agentclientprotocol.com/rfds/session-usage)区分当前上下文用量与可选累计费用。`_meta.turnUsage` 作为可选扩展单独展示，不据此推断每个客户端都支持计费明细。 |
| 重试与权限 | [AWS 幂等操作指南](https://docs.aws.amazon.com/wellarchitected/latest/framework/rel04-bp04.html)支持按请求标识处理写入重试。[MCP 工具规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)强调人工控制敏感操作。客户端按角色发现工具，服务端在写事务中重新核验身份。 |
| 工具描述 | [MCP 基础规范](https://modelcontextprotocol.io/specification/2026-07-28/basic)规定默认 JSON Schema 方言为 2020-12，[工具规范](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)将输出结构声明列为可选。省去默认方言标签和没有约束的输出声明，保留必填项、未知字段限制、其他方言、实际输出约束和响应正文。 |
| 协议和网络 | 对照 [MCP 2025 传输](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)、[分页](https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/pagination)和 [2026 发现](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)处理兼容握手、响应 ID、跨页和循环游标。参考 [GitHub 条件请求](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)复用更新检查，确认写入时再核对摘要。 |
| 检索和主机 | [SQLite FTS5](https://www.sqlite.org/fts5.html) 的默认分词和三元组索引对短中文子串有局限。增加中日韩文字分字短语检索。[OpenSSH 配置手册](https://man.openbsd.org/ssh_config)用于核对首个有效值、注释与可重复的身份文件。预览会标出无法完整导入的内容。 |
| 依赖检查 | 根据 [SQLite 递归查询](https://www.sqlite.org/lang_with.html)对 `UNION` 的说明，从所有新前置任务一起向上查找，合并共享祖先。实测查询计划优先使用团队索引，导致每一步都读取同一团队的全部依赖边。按 [SQLite 优化器说明](https://www.sqlite.org/optoverview.html#disqualifying_where_clause_terms_using_unary_)在递归与下游解锁时保留团队条件，排除其低选择性索引。该写法会去除列亲和性，两侧都使用文本 ID。 |

## 本机可复现实测

macOS arm64，Rust 1.100.1，Node 26.13，未优化测试构建，合成 SQLite 数据、模拟唤醒传输。空闲调度与看板各预热一次，再单线程取 21 次，以下按中位数 / P95 展示。对照在同一构建内重现旧路径的四次完整读取，没有跑两份桌面应用或真实模型。数据量、计时、SQLite 虚拟机指令和工具描述大小分开比较。

| 场景 | 对照 | 本轮 |
| --- | --- | --- |
| 20 个已完成任务、20 封已读消息，空闲检查 | 四次完整读取 5,039 / 5,085 µs | 调度 33 / 36 µs，零唤醒 |
| 2,000 个已完成任务、2,000 封已读消息，空闲检查 | 四次完整读取 60,307 / 62,787 µs | 调度 34 / 36 µs，零唤醒 |
| 同一大型团队，序列化一次看板 | 完整详情 4,337,067 B | 首个任务页 46,826 B，查询 1,488 / 1,496 µs |
| 64 个前置分支，共享 1,000 个祖先 | 检查修改依赖是否引入循环 | 无环 29,000 步，有环 28,992 步 |
| 10,000 个就绪任务，指定同优先级游标后取 32 项 | 混合条件 128,332 步 | 按优先级分别定位，同级范围 702 步 |
| 2,000 封待投递，当前一封加队首七封 | 计算排序 40,215 步、1 次排序 | 点查 42 步加队首 192 步，零排序、零全表扫描步 |
| 8 封积压消息 | 单独构造 8 份提示共 33,552 B | 一次唤醒 4,056 B，八封全文仍可查 |
| 就绪队列 | 11 份完整契约 223,134 B | 该成员有资格查看的 10 项分两页共 4,355 B |
| 19 名成员、18 条长路径租约 | 任务完整范围仍可按 ID 取回 | 三页状态分别为 6,404、2,051、777 B，仅首页含目标与本人指令 |
| 20,000 条用量事件，单次计时 | 两份完整报表 109.56 ms | 日月预算共用一次扫描 48.43 ms，金额一致 |

前端与 Rust 都用显式栈检查任务依赖，分别通过 20,000 个节点的深链和回边测试。批量写入按任务去重依赖，复用预编译 SQL。上述结果只衡量本地工作量、传输字节或耗时，没有将其折算成真实账单节省比例。

单槽位持续调度测试中，256 个前后相依的任务反复使用同一路径，中间关闭并重开数据库。每批在任务执行中送来 8 封消息，每次发送重试一次，下一批还重试上一次建单。最终 256 个任务全部完成，2,048 封消息各读取一次，共 512 次唤醒，送入模拟传输的提示合计 367,331 B。达到累计上限后进入待人工处理状态。活跃租约、唤醒预留和未读数均为零。最后一次状态响应为 1,266 B。

真实 debug 可执行文件连接临时合成协调器。检查 31 个转发请求、授权失效、角色工具清单、消息参数、状态分页、EOF 退出及临时目录。表内为 `tools/list` 的工具数组序列化字节数，不能直接换算为模型 Token 或收费。

| MCP 协商版本 | Lead，9 个工具 | 普通成员，8 个 | 限制建单的成员，7 个 |
| --- | ---: | ---: | ---: |
| 2025-03-26、2025-11-25 | 4,487 | 3,749 | 2,496 |
| 2026-07-28 | 4,487 | 3,749 | 2,496 |

## 其他桌面功能

| 范围 | 改动与回归关注点 |
| --- | --- |
| R2、R3 工作台 | 任务编辑保留跨标签页草稿。会话元数据合并恢复 ID、按差异批写。Compare 去重目标、限制并发、保留失败项，忙碌终端不接收广播。全局与团队收件箱共享一次性决策，核对当前会话、轮次、请求和卡片。敏感请求仍需打开原会话。 |
| R4、R5 配置和诊断 | 快捷切换只读取配置选择元数据。批量连通性检查仅发送 GET，同批最多 3 路，真正发送推理请求仍需单独确认。工具扫描与环境诊断最多 4 路，过期结果不能覆盖当前选择，扫描出错可重试。 |
| R6 MCP | HTTP 探测兼容新版发现、旧版握手和 SSE。每次列表抓取限制页数、项目和字节，拒绝循环游标，清理短连接。stdio 探测沿用 rmcp 握手。桌面按需展开和搜索清单，诊断内容脱敏。 |
| R7 Skill | 同一来源的目录扫描、批量预览、确认安装分别复用归档。确认时重新获取并核对源和目标，按包返回冲突。分支引用回退可能需要额外网络请求。 |
| R8 额度 | 预算检查在启动及运行期间按分钟触发。合并推送引起的刷新，隐藏页面解除订阅，按需读取预测。来源更换清理不再适用的历史样本。 |
| R9、R10 上下文和模板 | 会话交接、知识提炼、旁路提问保留原始目的和近期结论，清理控制序列与敏感值。跨工具复制会复验源和目标。模板限制展开大小，切换工作区丢弃过期响应，保护中文输入法组合输入。 |
| R11 记录 | 中文短词、原生会话 ID 与多词组合可检索。已完成索引的零命中不再触发全文回扫。批量导出逐条脱敏写入临时文件，全部失败时不发布，已有同名文件不被覆盖。 |
| R12 主机 | SSH 导入按文件顺序应用可识别的选项。多条身份路径只映射一条并提示，条件 Include 跳过并提示。预览后配置或主机变化会阻止覆盖。普通密钥主机仅在界面需要时有限探测，密码和自定义连接需手动操作。 |

## 界面验证

Skill、MCP 与记忆页面所用的文档分栏在短时间内展开再收起时，浏览器可能合并两次尺寸通知。分隔条或列表获得焦点后再被隐藏，现在会将键盘焦点移给可见文档。若整个页面不可见或焦点已移到其他控件，则保留原来的焦点行为。

团队总览台先等待事件订阅完成，再读取第一次快照。测试人为挂起订阅，在此期间更新成员用量，随后确认初次读取包含新值。另一次拒绝注册事件时仍可读取快照。82 次用量通知包含重复与乱序数据，未触发整板读取。60 次连续普通变更合并为一次看板读取。

团队布局扫描组合中英文、浅色与深色、紧凑与标准及宽松三档密度，在 720、760、761、900、1360、1920、2560 像素宽度分别检查任务、限额、编辑器、成员、邮件和创建对话框。504 个视图组合未发现横向溢出或控件越过对话框边界。短窗口另有任务草稿、键盘焦点、跨标签页保留依赖及提交回归。六个桌面区域的图库检查覆盖 720、1360、2560 三档宽度和中英文，按场景安排明暗主题，共 346 张截图，零失败。

### 普通会话长期使用对照

分别对 `d2bc9bb31` 和本轮构建执行 `scripts/measure-memory.mjs`。Chromium 合成 IPC，8 个终端、6 条对话、60 轮、2,048 KiB 负载，切换页面后空闲 40 秒，最后关闭所有会话。未开启团队。该对照在最后的表单字节限制、深链检查和分栏焦点修补前采集，每个版本一次，不能据此判定切换速度或内存占用有稳定改善。

| 指标 | 起点 | 本轮 |
| --- | ---: | ---: |
| 空闲时 JS 堆 | 45.1 MB | 44.7 MB |
| 关闭后 JS 堆 | 25.6 MB | 25.5 MB |
| 关闭后与各自预热基线相比的 JS 堆增量 | 2.3 MB | 2.3 MB |
| 关闭后相对基线的节点、监听器、观察器及 WebGL 上下文增量 | 均为 0 | 均为 0 |
| 关闭后渲染进程占用相对基线的增量 | 69 MB | 69 MB |

## 迁移和验证边界

数据库升级至 **48**。升级前请完全退出 Cliora 并备份应用数据，旧版本不能直接打开新库。回退需恢复升级前的备份。迁移为历史广播回填收件人，为任务保留执行目录，并创建本地请求回执、预留和用量字段。团队数据不进入同步队列。仅重建派生的全文索引，保留原记录。回填每批最多 64 项，按 8 MiB 预算取数，单条超限时单独处理。旧批次不能覆盖更新过的会话。索引完成前仍可搜索尚未回填的记录。

浏览器检查基于 Chromium 合成 IPC。数据库、进程回收和本机辅助程序另有 Rust 测试或本机执行记录。macOS 仅 debug 主程序链接时禁用 compact unwind，使用 DWARF，避免未优化大二进制的链接偏移限制。其他平台和 release 链接选项不变。本轮没有调用真实付费模型、读取私人登录配置、连接真实 SSH 主机或执行真机跨 CLI 验收。Windows、Linux、原生 WebView、系统窗口行为和供应商账单仍需分别验收。

## 测试记录

- Rust 工作区库测试通过 481 项，默认忽略 7 项。Clippy 工作区全目标检查通过。两个本地 SSH 模拟用例曾在并发构建期间超时，原超时值下单独复测和最终全量均通过。
- 团队专项包含计时与持续调度，共 86 项通过，与工作区用例有重叠。另跑了预算计算计时、真实辅助进程访问回环额度服务、合成 npm 本地安装这三项。npm 测试的 URL 安装策略仅作用于安装回环样本的子进程。
- Node 单元测试通过 423 项、跳过 3 项，分别依赖 Windows 或相邻 Twiglane 工作树。TypeScript 和 Vite 构建通过，Vite 仍提示有大于 500 kB 的产物。
- `npm run verify` 本轮启动时收集的 790 项 Playwright 回归全部通过。随后追加的订阅延迟及失败用例单独通过。禁用共享页面后，团队和分栏专项 27 项全部通过，包含新增用例。另将事件订阅、用量突发和缩放焦点 3 项各重复 5 次，15 次均通过。各轮存在重叠。
- 布局矩阵 12 组共 504 个组合通过。此次本地预览位于 `docs/verification/agent-team-layout-2026-12-31/index.html`，仅作忽略跟踪的本机产物。已逐一解码 144 张截图并检查尺寸、原图链接、切换选项及刷新后恢复选择。常规图库覆盖六个桌面区域，采集于最后一轮表单与事件时序修补前。

## 复现命令

在仓库根目录执行。两个计时测试和 256 轮持续调度测试默认跳过，下列专项命令会覆盖它们。计时请避开其他编译或截图负载。把截图写到独立的临时目录可以保留仓库现有图库。

```sh
npm run test:unit:all
cargo clippy --manifest-path src-tauri/Cargo.toml --workspace --all-targets
PLAYWRIGHT_WORKERS=4 npm run verify
PLAYWRIGHT_SHARED_PAGE=0 npx playwright test team-coordination t6-workbench-team document-workspace --workers 2
npx playwright test team-coordination document-workspace --grep 'first board snapshot|usage bursts|narrowing hands' --repeat-each=5 --workers=2
cargo test --manifest-path src-tauri/Cargo.toml -p cliora --lib team -- --include-ignored --nocapture --test-threads=1
cargo test --manifest-path src-tauri/Cargo.toml -p cliora --lib history::report::tests::measure_budget_scan -- --ignored --nocapture --test-threads=1
cargo build --manifest-path src-tauri/Cargo.toml -p cliora --bin cliora
cargo test --manifest-path src-tauri/Cargo.toml -p cliora --lib -- --ignored actual_helper_runs_multisite npm_optional_dependencies_and_postinstall --test-threads=1
target_dir=$(cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1 --no-deps | python3 -c 'import sys,json; print(json.load(sys.stdin)["target_directory"])')
node scripts/verify-team-helpers.mjs "$target_dir/debug/cliora"
node scripts/measure-memory.mjs --dist dist --out "$(mktemp -d)/memory.json"
CLIORA_TEAM_LAYOUT_SCAN="$(mktemp -d)" npx playwright test team-coordination --grep "team layout scan" --workers 3
CLIORA_PRODUCT_CAPTURE_OUT="$(mktemp -d)" CLIORA_CAPTURE_JOBS=2 node scripts/verify-ui-captures.mjs --skip-build --only workbench,records,memory,tools,configuration,settings --locale all --theme all --size 720,1360,2560
```
