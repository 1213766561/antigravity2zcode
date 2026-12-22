---
name: antigravity2zcode
description: 把任务交给本机的官方 Google Antigravity CLI（agy）去做。当用户提到 Antigravity、Antigravity2Zcode、agy、“用 Gemini 4 / Claude 5.5”、“让 Antigravity 来做 / 看看 / 审一下”，或想要另一个 agent 的第二意见时使用；也说明模型选择器里的 “Antigravity (agy CLI)” 模型、/agy-register 命令，以及用 Agent 工具把 agy 当子 agent 调用。
---

# Antigravity2Zcode — Antigravity CLI（agy）in ZCode

`agy` 是 Google 官方的 Antigravity CLI。本插件（Antigravity2Zcode）把它接进 ZCode，三种方式（模型选择器、MCP 工具、子 agent）里都是 **agy 当 agent**：它在自己的进程里用自己的工具干活，ZCode 只负责转达。

## 派任务：`agy_run`

| 场景 | 做法 |
| --- | --- |
| 用户点名 Antigravity / agy / Gemini 4 / Claude 5.5 | 调 `agy_run`，不要自己代答 |
| 用户要第二意见、独立评审 | 把问题交给 `agy_run`，把 agy 的回答转述给用户，并说明这是 agy 的结论 |
| 用户没提 Antigravity | 不用；普通的读写代码由 ZCode 自己完成 |

写 prompt 的要点：

- **始终传 `cwd`**（项目目录）。省略时 agy 在会话目录里工作。`cwd` 内的文件 `read_file` 隐式可读，不需要额外配 `read_file` 规则。
- **`cwd` 之外的路径要进 `add_dirs`**：任务涉及工作区外的目录（另一个仓库、引擎源码、日志目录、插件/技能目录、`~/.zcode` 配置等）时，把这些目录放进 `add_dirs`（有序、按需给）。否则在无头模式下 `read_file` 越出 `cwd` 同样会触发自动拒绝——不只是 `tools:` 带 `[denied]`，还会直接导致**整轮空输出**。
- **无头模式没有权限弹窗**：`agy -p` 里任何未放行的 `run_command` 或越界 `read_file` 都会落入 `ask` 并被自动拒绝，而且**整轮直接空输出**（`status` 仍是 SUCCESS，唯一线索是 stderr 里的 `no output produced … auto-denied`）。
  - 返回正文为空就是撞上了这个坑；本插件的 `agy_run` 与桥接（模型选择器/`agy-*` 子 agent）都会把空回复时的 stderr 带出来，如实转告用户，别当成 agy 拒绝回答。
  - **排查被拦的是哪条命令或哪个文件路径**：运行插件自带的只读诊断脚本 `node --no-warnings <插件目录>/scripts/diagnose-denied.mjs`（或在插件目录跑 `npm run diagnose`；支持 `--limit N`、`--conversation <id> --step <n>`），它会只读解析 `~/.gemini/antigravity-cli/log/cli-*.log` 和对应会话数据库，直接打印被拦的 `CommandLine` 或 `read_file` 路径。
  - **在 prompt 里带运行环境约束**（适用于 `agy_run` plan 模式、`agy-*` 子 agent、工作流外部模型阶段）：读文件/列目录/搜内容优先用自带文件工具（`read_file` / `list_directory` / `search_files`）；确实要用命令行时只写**单行最简形式**，不要使用 `@()` 多行数组、反引号续行、变量、括号组/脚本块或复杂管道；只用用户已放行的只读命令；被权限拦下就标「未证实」并说明，不要换写法反复尝试。
  - **用户自行配置 `settings.json` 时的关键事实**（`~/.gemini/antigravity-cli/settings.json`，本插件不替用户写这个文件）：
    - 优先级 **`deny > ask > allow`**。命中 `deny` 是**可恢复的拒绝**（agy 收到拒绝提示后接着干活，不毁整轮），而未覆盖 = `ask` = 无头自动拒 = 整轮作废。把危险命令和外部程序（锚定在命令位置，避免搜代码关键字被误伤）写进 `deny` 比留空更稳。
    - Windows 上（CLI ≥1.5.8）`command(regex:…)` 按整行 RE2 匹配（不支持前瞻/否定）。参数间空白用 `[ \t]`、**不要用 `\s`**（换行在 PowerShell 里是语句分隔符）。验证规则时用**整行匹配**（如 Python `re.fullmatch`）加负例校验，写完再用 `agy -p --mode plan` 实跑同形命令验证。不要用 `command(*)`。
    - 常见被拦形态（实证）：① `findstr /C:"…"`（冒号紧跟引号、无空白分隔）；② `Select-String … | ForEach-Object { "$($_.Path)…" }`（管道接脚本块）；③ 多行 `Select-String -Path @(\n "a",\n "b"\n)`。
    - **`PreToolUse` 钩子（`~/.gemini/config/hooks.json`）在无头模式不生效**：钩子虽被调用，但其返回的 `allow` 不被采纳，不要走钩子路线。
- **模式与系统限制**：默认 `plan` 模式只读（若只需要直接回答/分析，建议在 prompt 开头写明「直接给出结论，不要制定实施计划或写文件」）；只有用户明确要让 agy 改文件时才用 `accept-edits`；`yolo` 默认禁用。**Windows 10 上 `--mode auto` 不可用**（agy 的 Windows 沙箱需要 Win11 24H2+，Win10 上会退回默认确认模式并在无头下自动拒命令导致空输出）。
- **指向文件路径，不要粘贴大段内容**：一次一个明确的任务，写清期望的输出形式。本插件的 `agy_run` 和桥接在 prompt 超 20,000 字符时会自动落盘并通过 `--add-dir` 让 agy 读取；若由外部脚本直接调 `agy -p`，长内容也要先落盘让它 `read_file`，避免撞上 Windows 命令行 32KB 上限。
- **耗时与超时**：一般任务 1–5 分钟（冷启动约 10 秒）；大型仓库深度方案或终审常需 10–30+ 分钟，按需把 `timeout_minutes` 调高（上限 60）。结果末尾的 `conversation_id` 在追问时传回去，可以续接同一个服务端会话。
- **Claude 早停续跑**：`claude-sonnet-5-5` 在 `plan` 模式下有时读完文件只输出一行开场白（如 `"Let me read…"`）就结束本轮。已读内容仍在它的会话上下文里，用 `conversation_id`（子 agent 用 `SendMessage`）续跑一句「把最终答案完整输出」即可拿到全文，无需重读。
- **回答末尾的 `tools:` 行**是 agy 用过的工具；`[denied]` 表示被权限层拦下了。

### 配额与登录

- **配额池**：每一轮都消耗所登录 Antigravity 账号的配额。**Gemini 系**（Neon / Carbon / Hydrogen / Orchestrator）共享 5 小时滚动配额池；**Claude 系**（Opus 5.5 / Sonnet 5.5）是独立配额池。Gemini 撞 429（错误文本带 `Resets in Xm`）时可直接切 Claude 模型（或反之）；长任务或重投前先用 `agy_usage` 看剩余比例和重置时间。
- **登录失效**：`agy` 未登录或登录失效时，调用会直接报错（不会卡住等登录），正文带有“请先登录”提示和 `Hint:`。在终端运行一次 `agy` 完成 Google 登录即可重试；不需要重装插件或重新 `/agy-register`。

## 子 agent：Agent 工具（`agy-*` 类型）

用户要「让 Antigravity 用某个模型跑一个子任务 / 后台任务 / 独立评审」，并且希望结果作为子 agent 的报告回来时，用 Agent 工具，`subagent_type` 选 `agy-<模型>`（如 `agy-gemini-4-neon`、`agy-claude-sonnet-5-5`；完整清单见插件 README「用法三」）。

- **任务 prompt 必须自包含，并自带无头运行环境约束**：子 agent 看不到主对话，桥接也不会把 ZCode 的系统提示词、`AGENTS.md`、项目记忆或工具定义转发给 agy（`agents/*.md` 正文不会发给 agy）。把背景、文件路径、期望输出格式以及「优先用文件工具、命令只写单行最简形式、被拦标未证实」直接写进派发的任务 prompt。
- 模型固定在该类型的 `agents/*.md` 里；要按次指定任意模型或显式传 `add_dirs` / `conversation_id` / 自定义 `timeout_minutes`，仍用 `agy_run`。
- agy 用自己的工具和权限（插件 `bridgeMode`，默认只读）；回答末尾有 `agy:` 工具摘要，`[denied]` 表示被权限层拦下；空回复时桥接同样会带出 agy stderr。
- 追问用 `SendMessage` 续同一个子 agent；底层每轮都会新起 `agy -p` 并重发历史（默认保留最近 15 万字符、旧工具结果截断至 600 字符）。
- 子 agent 类型在插件加载时注册；新增或改过定义后要重启 ZCode 或新开会话才会出现。

## 模型选择器与选型边界

- `agy_register` 把 Antigravity 的模型注册成 ZCode 的供应商 “Antigravity (agy CLI)”，每个模型的上下文窗口和思考档位都是经 ACP 向 agy 本身动态读取的（不消耗配额）。只有用户要求“把 Antigravity 加到模型选择器”或“去掉”时才调用；`apply: true` 才写入，否则只预览。`/agy-register` 命令是同一件事的入口。
- **什么时候别把主会话切成 Antigravity 模型**：切到 Antigravity 模型后，ZCode 自己的文件工具、MCP 工具、记忆和工作流工具全不执行，且每轮都是无服务端会话的重发历史。凡是需要 ZCode 工具链/MCP/记忆的长任务，主会话保持 ZCode 模型，用 `agy_run` 或 `agy-*` 子 agent 委派独立分析/评审。
- **工作流编排注意**：`agy-bridge` 模型不执行 ZCode 工具调用（不会调 `submit_result`），不要把它配成结构化循环审查节点（typed ask critic）；三个 Orchestrator 模型在注册表里只有 `enabled` 思考档位，不要配 `high`/`max`。
- **进程说明**：插件启动的无头 `agy` 均由 `agy-launcher.mjs` 托管清理（取消/超时/退出时整树结束，不留孤儿）。任务管理器里看到多个 `Antigravity.exe` / `antigravity-tools.exe` 是桌面 IDE 本体（Electron 多进程），不是插件残留，切勿误杀。

## 边界

- **功能归属**：凡是 agy 相关的通用功能、排查脚本或经验补齐，都直接沉淀到本插件本体中（不要散落到各业务项目目录或临时目录），并保持与具体项目、本机绝对路径解耦。
- 不读取、存储或刷新 OAuth token，不直接调用 Google 端点，不做多账号池，不修改 agy 的 settings、遥测、自动更新或凭据槽。
- agy 的输出不会被翻译成 ZCode 的工具调用：工具由 agy 自己执行。
- 用法受 Antigravity 服务条款约束——把官方 harness 当作另一个 harness 的工具/子代理、以及无头 CLI，是条款 §6 明确允许的。
