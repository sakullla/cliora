<div align="center">

<img src="src-tauri/icons/128x128@2x.png" width="96" alt="Cliora" />

# 栖点 Cliora

**一个桌面应用，管好你所有的 AI 编程 CLI。**

在同一个窗口里启动、配置、切换和回看 Codex、Claude Code、OpenCode、Kimi Code 等 19 款 AI 编程命令行工具。

[下载最新版](https://github.com/sakullla/cliora/releases/latest) · [English](README.en.md) · [技术参考](docs/reference.md) · 搭档：[Twiglane 枝序](https://github.com/sakullla/Twiglane)

![Cliora 工作台里并排打开的 Codex 和 Claude Code 会话](docs/screenshots/workbench.png)

</div>

## 为什么用 Cliora

同时用好几个 AI CLI 时，常见的麻烦有这些：每个工具一套配置文件，换供应商要手改 JSON/TOML，几个终端窗口来回找，额度用到哪儿不知道，上周那段对话也翻不到。Cliora 把这些集中到一个本地桌面应用里：

- **一个工作台跑所有会话**：内置终端，可同时运行多个 CLI 会话，在侧栏切换、分屏、查找、快捷输入；会话结束后还能一键继续。
- **改配置不用手写文件**：为每个 CLI 保存多套命名配置（供应商、模型、密钥），切换前预览改动，写入前自动备份，随时撤回。
- **额度和花费心里有数**：查看官方订阅额度，以及 GLM、Kimi、MiniMax、Sub2API、New API 等供应商余额；按工具、模型、项目统计 Token 与估算费用。
- **历史会话随时找回**：自动索引本机的 CLI 会话记录，支持全文搜索、收藏、导出，并能回到原目录继续对话。
- **资源统一管理**：MCP、Skill、Agents、插件、记忆和提示词集中维护，可分发到多个 CLI。

## 截图

| 首页的项目与进行中的会话 | 记录里的提问目录与对话正文 |
| --- | --- |
| ![首页](docs/screenshots/home.png) | ![会话记录](docs/screenshots/sessions.png) |

![用量统计：Token、估算费用、调用次数与趋势](docs/screenshots/usage.png)

> 截图来自 Chromium 中的合成数据，不包含真实账号、密钥或会话。

## 常用操作

| 想做什么 | 从哪里开始 |
| --- | --- |
| 直接开始任务 | 在首页选好项目和工具，输入任务。输入 `@` 引用文件，输入 `/` 选命令。 |
| 查找会话或命令 | 按 `Ctrl+K`。Windows 和 Linux 的终端获得焦点时用 `Ctrl+Shift+K`，macOS 用 `⌘K`。 |
| 并排查看两个会话 | 在工作台标题栏打开「更多 → 分屏布局」，选「添加窗格」，搜索并选中另一个会话。双击窗格标题可以临时放大或恢复。 |
| 找回一段对话 | 在「记录」搜索标题或正文。打开结果后，可以逐条查看命中内容，也可以返回原来的阅读位置。 |
| 临时调整环境变量 | 在「工具 → 配置」的工具栏或「记录」的会话标题栏打开「… → 环境变量」。在「资料库 → 环境变量」管理可复用的变量组。 |

**Codex 终端**会在新建或恢复会话时，将选中的普通变量通过本次启动参数传给 shell。参数可能出现在系统进程列表中，请将密钥和密码标记为「敏感」。敏感变量只通过进程环境传递，Codex 的 shell 策略可能限制读取。修改变量后需要重新启动会话，Cliora 不会改写全局配置。

## 功能一览

### 工作台
- 在应用内直接启动 CLI，多会话并行，侧栏显示运行状态、时长和所在目录
- 新建会话时可选工具、项目目录、普通或 YOLO 模式、初始提示词；可直接在新的 Git 工作树中开始
- 终端支持查找、分屏、粘贴图片/文件，快捷输入常驻标题栏；可以连接远程主机，在服务器上运行 CLI

### 手机端
- 用网页应用（PWA）或手机应用配对电脑，查看、回复和批准会话，操作终端；直连、自建隧道或自建中继，不需要云账号
- 首页标出未读的结果，配对多台电脑后可以在一个列表里查看所有电脑的会话
- 对话支持快捷回复、最近发送、引用选中的文字、拍照与文件附件；终端支持多行输入
- 提醒和后台推送按类型选择，可以静音单个会话；通知默认不显示会话名
- 目前只在 Chromium 中用模拟电脑验证，iOS、Android 真机和各浏览器的推送服务尚未验证

### 配置与账号
- 每个 CLI 保存多套命名配置，常用设置写一次，多套配置共享
- 从供应商接口拉取模型列表，填写地址与密钥即可完成配置；可以先做连通性检查，不会产生调用费用
- 管理多个 OAuth 账号（例如 Codex、OpenCode、Pi），按配置绑定账号
- 每次写入原生配置文件前都会加密备份，检测到外部改动会先停下，让你确认

### 额度与用量
- 官方订阅额度（如 Codex）和第三方套餐余额显示在同一张卡片上，可手动或定时刷新
- 内置 JavaScript 脚本编辑器，不装 Node 或 Python 也能为自建中转站写额度查询
- 用量统计按天显示趋势，并按工具、模型和项目拆分 Token、缓存命中率与估算费用

### 资料库与扩展资源
- 提示词、长期规则统一保存，可按项目和标签筛选，一键带入新会话
- MCP、Skill、Agents、插件、记忆：读取各 CLI 原生格式，启用、停用、导入、分发都在一个界面完成
- 跨设备使用秘密引用：同步提示词后，在接收设备的「秘密引用」中点「在本机配置此引用」，填写本机值并授权操作。启动本机会话时会自动使用当前系统的命令。
- 提示词秘密引用：提示词正文只保留 `{{cliora-secret:<标识>}}` 引用，原值在本机凭据存储里；本机秘密代理让 CLI 通过 MCP 主入口（`list_secrets`/`list_secret_executors`/`use_secret`/`read_secret`）或 CLI 回退使用它，每次读取原值都要你确认，并且只交给固定的测试/执行入口

### 项目与协作
- 业务项目：把多个相关仓库放在一起，从项目里直接启动会话
- 与 [Twiglane](https://github.com/sakullla/Twiglane) 联动：一键把 AI 改动交给 Twiglane 审阅、提交，结果会带回 Cliora
- 加密导出/导入配置包，或通过 WebDAV 在多台设备间同步

### 体验细节
- 浅色、深色和跟随系统三种外观，界面有中文和英文
- 关闭窗口后常驻托盘，可从托盘快速启动常用配置或最近项目
- 应用内自动更新

## 支持的 CLI

| 默认启用 | 可在设置中按需开启 |
| --- | --- |
| Codex · Claude Code · Grok · Pi · OpenCode | oh-my-pi (OMP) · Cursor · Kimi Code · Qoder CN · ZCode · DeepSeek Harness · CodeBuddy · MiMo Code · MiniMax Code · Cline · Devin · Command Code · Antigravity · Kiro |

不同 CLI 支持的能力（账号、额度、MCP、插件等）不完全一样；某项能力不支持时，对应入口会隐藏，不会用其他方式代替。逐项能力对照见[技术参考](docs/reference.md)。

## 安装

前往 [Releases](https://github.com/sakullla/cliora/releases/latest) 下载对应系统的安装包：

| 系统 | 安装包 |
| --- | --- |
| Windows x64 | `Cliora_x.y.z_x64-setup.exe` |
| macOS（Apple 芯片） | `Cliora_x.y.z_aarch64.dmg` |
| Linux x64 | `.AppImage` 或 `.deb` |

Cliora 不附带 AI CLI 本身，请先按各工具的官方说明安装它们。Cliora 会自动检测本机已安装的版本，并给出安装或升级命令。

> **macOS 提示**：应用没有经过 Apple 公证，首次打开时请在“访达”中按住 Control 点按图标，选择“打开”；或者运行 `xattr -dr com.apple.quarantine /Applications/Cliora.app`。

## 隐私

- 所有数据都保存在本机：配置、会话索引和用量统计存于本地数据库；会话内容和用量不会上传给 Cliora。
- 密钥交给系统凭据存储（Windows 和 Linux 上是系统凭据存储，macOS 上是仅当前用户可读的本地文件），不写进普通配置记录。
- 只有你明确选择 WebDAV 同步时，数据才会加密后上传到你自己的服务器。
- 手机发来的文件保存在这台电脑上仅当前用户使用的目录里，不进入仓库。未发送的 24 小时后删除，会话关闭 7 天后删除，删除会话历史时立即删除。
- 已授权的秘密可以直接用于本机会话的初始提示词和快捷输入。AI 可以原样传递引用，或通过授权脚本使用秘密并取得操作结果。查看原值需要在栖点逐次确认。
- 提示词秘密的原值不进入提示词正文、数据库、检索与预览、复制内容、导出包、WebDAV 同步或远程主机上下文。最近访问记录只保存标识、动作、决定和结果码，保留最近 30 天内最多 100 次访问。

## 从源码构建

需要 Node.js、Rust 1.90+，以及 [Tauri 的系统依赖](https://v2.tauri.app/start/prerequisites/)。

```sh
npm ci
npm run tauri dev                         # 开发运行
npm run tauri build                       # 打包安装包
npm run verify                            # 前端测试与构建
cargo test --manifest-path src-tauri/Cargo.toml
```

README 截图由 `node scripts/capture-readme.mjs` 用模拟数据生成（需先运行 `npm run dev -- --port 14736`）。架构约定、适配器扩展方式与平台验证记录见 [技术参考](docs/reference.md) 和 [AGENTS.md](AGENTS.md)，CI 与发版流程见 [.github/RELEASING.md](.github/RELEASING.md)。

## 参与贡献

欢迎提交 Issue 和 Pull Request。提交信息沿用 `feat:` / `fix:` 前缀；涉及界面的改动请附截图。
