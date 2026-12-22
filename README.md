# Antigravity2Zcode — 把官方 Antigravity CLI 接进 ZCode 的插件

把官方 Google Antigravity CLI（`agy`）接进 ZCode，三种方式，同一个插件。插件和技能的标识符是 `antigravity2zcode`（ZCode 要求小写），在插件市场里显示为 **Antigravity2Zcode**。

| 方式 | 入口 | 效果 |
| --- | --- | --- |
| **模型选择器** | 桥接进程（`bridge.mjs`） | Antigravity 的模型出现在 ZCode 的模型选择器里，带思考强度滑块，选中后由 Antigravity 的 agent 直接回答。 |
| **MCP 工具** | `server.mjs` | `agy_run` / `agy_models` / `agy_usage` / `agy_register` 四个工具，让 ZCode 自己的 agent 把一项任务派给 Antigravity。 |
| **子 agent** | 插件 `agents/` 目录 | 用 Agent 工具临时启动一个指定 Antigravity 模型的子 agent，agy 干完活把结果作为报告交给主 agent。 |

## 它是什么，不是什么

三种方式做的是同一件事：**ZCode 当界面，agy 当 agent**。每个请求跑一轮无头的、未修改的 `agy`，它用自己的工具干活，把回答交回来。这是 Antigravity 服务条款 §6 明确允许的用法（*wrapping it with a third-party UI*、*calling it as a tool or subagent from another harness*、*using the Antigravity CLI in headless mode*）。

它刻意**不做**的事，正是 §6 禁止的"裸模型代理"：

- 桥接不把 ZCode 的系统提示词和工具定义转发给 agy，也不把 agy 的输出翻译成 ZCode 的工具调用。agy 始终是执行任务的那一方。
- 不读取、存储或刷新 OAuth token；不直接调用任何 Google 端点。
- 不做多账号池、轮换或按账号代理；不改动 agy 的 settings、遥测、自动更新或凭据槽。

使用仍受 Antigravity 服务条款约束，每一轮都消耗所登录账号的配额。

## 安装

要求：本机装有 Node.js（≥ 18，在 PATH 上）和官方 Antigravity CLI（`agy`），并且 `agy` 处于登录状态（见下"关于登录"）。

1. ZCode 里打开 **插件市场 → 添加 → 添加插件市场**，粘贴市场根目录（含 `marketplace.json` 的那个目录）。
2. 在 **个人** 下找到本插件，点 **安装**。之后在 **设置 → 插件** 里管理。
3. 新建任务。工具立刻可用；模型选择器需要注册一次，见下。

### 关于登录

每一轮的鉴权和配额都走本机的官方 `agy`：按服务条款 §6 的要求，插件不读取、不保存 OAuth token，也不直连 Google 接口，所以**本机必须装好 `agy` 并保持登录**——插件本身没有账号设置，登录状态由 `agy` 自己管理。

- **首次登录**：在终端运行一次 `agy`，完成 Google 登录；之后 `agy models` 能列出模型即为生效。
- **登录失效时**：插件的后台调用带着 `CI=1`、`BROWSER=none`，`agy` 不会弹浏览器阻塞，而是直接返回"请先登录"一类的错误（工具的报错正文里带这个提示和 `Hint:`）。在终端再运行一次 `agy` 重新登录即可——**不用重装插件，也不用重新 `/agy-register`**，注册表里的条目指向的是本地端口，与登录无关。
- **换电脑**：新机器装好 Node.js 和 Antigravity CLI、登录一次，再按上面步骤安装插件；如果模型有更新，重跑一次 `/agy-register` 刷新即可。

## 用法一：模型选择器

安装后在对话里输入：

```
/agy-register
```

它调用 `agy_register` 工具，把 Antigravity 的模型注册成 ZCode 的供应商 **Antigravity (agy CLI)**。每个模型的上下文窗口和思考档位都是当场向 agy 本身读取的（走它的 ACP 接口，不消耗配额），写进 ZCode 的模型注册表前先备份、原子写入、再回读校验。只预览不写入：`/agy-register --preview`；移除：`/agy-register --remove`。

目前 agy 报告的模型（2026-12-13 核对，agy 1.5.30，共 8 个基础模型 / 20 个 slug，无 GPT 模型；始终经 ACP 动态读取，新模型上线后重跑 `/agy-register` 即可）：

| 模型 | 上下文窗口 | 思考强度 |
| --- | --- | --- |
| Gemini 4 Neon | 1,048,576 | low / medium / high / xhigh |
| Gemini 4 Hydrogen | 1,048,576 | low / medium / high / xhigh |
| Gemini 4 Carbon | 1,048,576 | low / medium / high |
| Claude Opus 5.5 | 1,000,000 | low / medium / high |
| Claude Sonnet 5.5 | 1,000,000 | low / medium / high |
| Orchestrator（Neon / Carbon / Argon） | 1,048,576 | 无，档位由它内部管理 |

- **思考强度滑块是可用的。** 你选的档位会变成 agy 的 `--effort`。默认停在列表最高档（Neon / Hydrogen 是 xhigh，其余是 high）；嫌慢就往低拖。`max` 所有模型都不支持，所以没有列出。
- **上下文窗口按 agy 报告的数值填写**（官方文档写 Neon"最高 512K"，与 agy 自己报告的不一致，这里以 agy 为准）。桥接每一轮只转交**最近约 15 万字符**的对话记录，更早的轮次会被省略并注明。
- **慢，而且波动很大。** 每轮都要启动完整的 agy 运行时；实测一个只读小任务从 14 秒到 110 秒不等。等待期间有保活。
- **工作目录。** 桥接从 ZCode 的系统提示词以及逐轮消息里的 `<system-reminder>` 读出会话的工作目录（以最新声明为准），agy 在那里干活。
- **默认只读。** `plan` 模式下 agy 能读文件、搜索，但不能改文件、不能跑命令。要让它改文件，把插件设置 `bridgeMode` 改成 `accept-edits`；`yolo` 还需要 `allowYolo=1`。修改插件设置需重启桥接或重启 ZCode 生效。**Windows 10 上 `auto` 不可用**（agy 沙箱需要 Win11 24H2+，Win10 会退回确认模式并在无头下自动拒命令）。
- **附件。** 图片和 PDF 会存成文件，把路径告诉 agy，由它自己打开；视频、音频没有通路，会以文字说明代替。
- **回答末尾有一行工具摘要**，例如 `agy: read_file(src/app.ts) · run_command(npm test) [denied]`。若无头工具被自动拒绝导致整轮空输出，桥接也会把 agy stderr 附在正文里（流式与非流式均生效）。
- **会话标题**由首条消息直接生成，不消耗 agy 调用。

需要知道的限制：

- 这种会话里，**ZCode 自己的工具、MCP、项目记忆和 `AGENTS.md` 都不会被执行或自动转发**——干活的是 agy 和它的工具，且底层没有服务端会话（每轮新起 `agy -p` 并重发最近 15 万字符历史，旧工具结果每条截断至 600 字符）。需要 ZCode 工具链的长任务，建议主会话保留 ZCode 模型，用 `agy_run` 或 `agy-*` 子 agent 委派独立分析/评审。
- agy 的工具调用在界面里没有卡片，只有上面那一行摘要。
- 设置页的"测试模型"可能提示失败：它要求几秒内响应，而 agy 冷启动就不止这个时间。直接在对话里用即可。

## 用法二：MCP 工具

| 工具 | 做什么 | 对应的 agy 命令 |
| --- | --- | --- |
| `agy_run` | 跑一项任务，返回最终回答 | `agy -p <prompt> --output-format stream-json …` |
| `agy_models` | 列出所登录账号可用的模型 | `agy models` |
| `agy_usage` | 显示剩余配额 | `agy -p /usage` |
| `agy_register` | 注册（或移除）模型选择器里的 Antigravity 模型 | `agy acp`（只读目录，不跑任务） |

`agy_run` 的参数：

| 参数 | 说明 |
| --- | --- |
| `prompt` | 必填。任务描述。指向文件路径，不要粘贴大段内容。 |
| `cwd` | agy 的工作目录。省略时用会话的项目目录。 |
| `mode` | `plan`（默认，只读）/ `accept-edits` / `auto` / `yolo`（需 `allowYolo=1`）。 |
| `model` | `agy_models` 里的 slug，省略用账号默认。 |
| `effort` | `low` / `medium` / `high` / `xhigh` / `max`；slug 自带档位后缀时不要传。 |
| `add_dirs` | `cwd` 之外允许读取的目录。 |
| `conversation_id` | 续接上一次调用的会话。 |
| `timeout_minutes` | 单次上限，默认 15，最大 60。 |

失败时返回 `isError: true`，正文是 agy 自己的错误文本加一行 `Hint:`。

**无头权限模型与排查要点（实证）**：

- `plan` 模式下，**未放行的 shell 命令**和**越出 `cwd` 且未在 `add_dirs`/`settings.json` 放行的 `read_file`** 都会落入 `ask` 并被无头模式自动拒绝——结果不是只拒那一条，而是**整轮直接空输出**（`status` 仍是 `SUCCESS`，唯一线索在 stderr 的 `no output produced … auto-denied`；`agy_run` 与桥接都会附带该 stderr）。`cwd` 内的文件 `read_file` 隐式可读。
- 放行/拒绝规则由用户自己在 `~/.gemini/antigravity-cli/settings.json` 配置（本插件不修改此文件），优先级 **`deny > ask > allow`**：
  - 命中 `deny` 是**可恢复的拒绝**（agy 收到提示后继续干活），因此把危险命令/外部程序（锚定在命令位置以免误拒代码搜索关键字）放进 `deny` 比留空更稳。
  - Windows（CLI ≥1.5.8）上 `command(regex:…)` 按整行 RE2 匹配（不支持前瞻/否定）；参数空白用 `[ \t]` 勿用 `\s`（换行是语句分隔符）；验证须用整行匹配（如 Python `re.fullmatch`）加负例校验，改完再用 `agy -p --mode plan` 实跑同形命令确认。
  - 常见正则踩坑：`findstr /C:"…"`（冒号紧跟引号无空白）、`Select-String … | ForEach-Object { "$($_.Path)…" }`（管道脚本块）、多行 `Select-String -Path @(\n "a",\n "b"\n)`。
  - `PreToolUse` 钩子（`~/.gemini/config/hooks.json`）的放行决定在无头模式下不被采纳，不要依赖钩子。
- **定位被拦的命令或文件路径**：运行 `npm run diagnose`（即 `node --no-warnings scripts/diagnose-denied.mjs`），只读扫描 `~/.gemini/antigravity-cli/log/cli-*.log` 与会话数据库，同时支持定位 `run_command` 与 `read_file` 被拦详情。
- **给无头 agy 的任务 prompt 建议附带运行环境约束**：优先使用自带文件工具；shell 命令一律单行最简形式（不要 `@()` 多行数组、反引号续行、变量或复杂管道）；被拦就标「未证实」不要换写法重试。
- **配额池与模型习惯**：Gemini 系共享 5 小时滚动配额池，Claude 系是独立池，遇 429（带 `Resets in Xm`）可先 `agy_usage` 查看并切另一模型族；`claude-sonnet-5-5` 在 `plan` 模式偶发读完文件只回一行开场白就结束，用 `conversation_id` 续跑一句「把最终答案完整输出」即可拿全文。深度分析建议按需调高 `timeout_minutes`（如 20–40，上限 60）。

`agy_register` 的参数：`apply`（为 true 才写入，否则只预览）、`remove`（改为移除）。它编辑的是 `~/.zcode/v2/provider_config.json`——这个文件里有你所有模型的 API Key，所以只动 `agy-bridge` 自己的条目，写前备份到同目录的 `.bak-<时间>`，写后回读确认其他条目原样未动。

## 用法三：子 agent（Agent 工具）

插件的 `agents/` 目录给每个 Antigravity 模型注册了一个 ZCode 子 agent 类型。主 agent 用 Agent 工具按类型临时启动，任务完成后子 agent 的最终报告自动回到主 agent；追问用 SendMessage 续同一个子 agent。

| 子 agent 类型 | 模型 | 思考档 |
| --- | --- | --- |
| `agy-gemini-4-neon` | Gemini 4 Neon | xhigh |
| `agy-gemini-4-hydrogen` | Gemini 4 Hydrogen | xhigh |
| `agy-gemini-4-carbon` | Gemini 4 Carbon | high |
| `agy-claude-opus-5-5` | Claude Opus 5.5 | high |
| `agy-claude-sonnet-5-5` | Claude Sonnet 5.5 | high |
| `agy-gemini-pro-orchestrator-neon` | Orchestrator (Neon) | 由它内部管理 |
| `agy-gemini-pro-orchestrator` | Orchestrator (Carbon) | 由它内部管理 |
| `agy-gemini-pro-orchestrator-argon` | Orchestrator (Argon) | 由它内部管理 |

使用前提与约定：

- 先 `/agy-register` 把模型注册进 ZCode；没注册时子 agent 的模型不可用。
- 任务 prompt 必须**自包含**，并且把**无头运行环境约束**直接写进任务 prompt：子 agent 看不到主 agent 的对话历史，桥接也不会把 ZCode 的系统提示、工具定义或 `agents/*.md` 正文转发给 agy。一次派一个明确任务，写清期望的输出形式。
- agy 在自己的进程里用自己的工具干活；`plan`/`accept-edits` 等权限由插件设置 `bridgeMode` 决定（默认只读）。子 agent 不会执行 ZCode 的工具；回答末尾同样带 `agy:` 工具摘要，无头自动拒导致空输出时也会带出 agy stderr。
- 工作目录 = 会话的工作目录。每轮都会重新启动 agy，子 agent 的多轮对话靠重发历史，超长历史按桥接的 15 万字符预算裁剪（见用法一）。
- 模型固定在该类型的 `agents/*.md` 里。要换模型/档位：把文件复制到 `~/.zcode/agents/` 改 `model:` / `thoughtLevel:`（用户目录优先），或直接加自己的定义；新增/修改后重启 ZCode 或新开会话生效。
- 在动态工作流中，`agy-bridge` 模型不调用 ZCode 工具（如 `submit_result`），因此不适合作为结构化循环审查员（typed ask critic）；三个 Orchestrator 模型在注册表里只有 `enabled` 思考档位。
- 需要**按次指定任意模型**、显式传 `add_dirs` 或用服务端 `conversation_id` 续接时，仍用 `agy_run`；子 agent 类型只是把常用的组合固定下来。

## 设置

插件的三个设置（ZCode 在启动 MCP 服务器时把它们放进环境变量）：

| 设置 | 对应的环境变量 | 默认 | 说明 |
| --- | --- | --- | --- |
| `agyPath` | `AGY_MCP_BIN` | 空 | agy 可执行文件的路径。留空则自动查找：先 PATH，再 Windows 的 `%LOCALAPPDATA%\agy\bin\agy.exe`。 |
| `bridgeMode` | `AGY_BRIDGE_MODE` | `plan` | 模型选择器会话里 agy 的权限模式。 |
| `allowYolo` | `AGY_MCP_ALLOW_YOLO` | `0` | 设为 `1` 才允许 `yolo`：agy 无需确认即可执行任意 shell 命令。 |

其余可调项只能通过环境变量设置：

| 变量 | 用于 | 默认 | 说明 |
| --- | --- | --- | --- |
| `AGY_MCP_BOOTSTRAP_BRIDGE` | MCP | 开 | 设为 `0` 则 MCP 服务端不拉起桥接。 |
| `AGY_MCP_MAX_CONCURRENT` | MCP | `2` | 同时进行的 `agy_run` 数。 |
| `AGY_MCP_DEFAULT_TIMEOUT_MINUTES` | MCP | `15` | `timeout_minutes` 的默认值。 |
| `AGY_MCP_MAX_OUTPUT_CHARS` | MCP | `60000` | 回答正文的截断长度。 |
| `AGY_MCP_ALLOWED_ROOTS` | MCP | 不限制 | `cwd` / `add_dirs` 允许落在哪些目录下，多个用 `path.delimiter` 分隔（Windows `;`）。 |
| `AGY_MCP_DEBUG` | 两者 | 关 | 设为 `1` 把调试日志打到 stderr。 |
| `AGY_BRIDGE_PORT` | 桥接 | `18765` | 监听端口，只绑 127.0.0.1。改了要重新运行 `/agy-register`。 |
| `AGY_BRIDGE_TURN_MINUTES` | 桥接 | `10` | 单轮上限，到时返回已产生的部分回答。 |
| `AGY_BRIDGE_TRANSCRIPT_CHARS` | 桥接 | `150000` | 每轮转交的对话记录上限，`0` 为不限制。 |
| `AGY_BRIDGE_MAX_CONCURRENT` | 桥接 | `2` | 同时进行的轮数，超出返回 529。 |
| `AGY_BRIDGE_CWD` | 桥接 | 用户主目录 | 系统提示词里找不到工作目录时的兜底。 |
| `AGY_BRIDGE_API_KEY` | 桥接 | 不校验 | 设置后要求请求带匹配的 `x-api-key`。 |
| `AGY_BRIDGE_TOOL_TRAILER` | 桥接 | 开 | 设为 `0` 去掉回答末尾的工具摘要。 |
| `AGY_BRIDGE_DATA_DIR` | 桥接 | 见"诊断" | 日志和临时文件的位置。 |
| `AGY_CATALOG_SETTLE_MS` | MCP | `4000` | 向 agy 读取目录时，切换模型后等它报告上下文窗口多久；机器慢可以调大。 |

`CI=1`、`BROWSER=none` 会传给 agy（已设置则不覆盖）：登录失效时 agy 可能弹浏览器并阻塞约一分钟，这两个变量让它直接失败并返回"请先登录"。

## 文件

```
antigravity2zcode/
├─ .zcode-plugin/plugin.json  # 清单：MCP 服务器、设置项、技能与命令的位置
├─ server.mjs                 # 入口：MCP stdio 服务端（ZCode 启动的就是它）
├─ bridge.mjs                 # 入口：Anthropic 协议端点（模型选择器用）
├─ agents/                    # 子 agent：每个 agy 模型一个 .md（Agent 工具的类型来源）
├─ lib/
│  ├─ agy-core.mjs            #   运行 agy、解析它的输出、给错误分类、查找可执行文件
│  ├─ agy-launcher.mjs        #   代为运行 agy，并在服务端消失时结束它
│  ├─ agy-catalog.mjs         #   向 agy 询问模型、窗口和档位（ACP，不消耗配额）
│  ├─ bridge.mjs              #   端点本身
│  ├─ register.mjs            #   读写 ZCode 的模型注册表（备份、原子写入、回读校验）
│  └─ supervisor.mjs          #   确保桥接在监听，并替换别的安装留下的旧桥接
├─ skills/antigravity2zcode/SKILL.md  # 什么时候把任务派给 agy、怎么写 prompt
├─ commands/agy-register.md   # /agy-register
├─ scripts/
│  ├─ register-zcode-provider.mjs  # 命令行里手动注册（与 agy_register 同一套逻辑）
│  └─ diagnose-denied.mjs          # 只读排查无头模式下被自动拒绝的命令与 read_file 路径
├─ package.json               # 只有 scripts，没有依赖
└─ test/                      # 假 agy 的用例（含子 agent 定义与诊断脚本测试），另有两个真实调用的冒烟脚本
```

## 工作原理

**桥接**实现 Anthropic Messages 协议的 `POST /v1/messages`（流式和非流式）。收到请求后：从系统提示词及逐轮 `<system-reminder>` 里读出工作目录 → 把 `messages` 整理成对话记录（宿主注入的提示、工具调用和结果只做简短转述，思考块丢弃）→ 交给 `agy -p` → 把 agy 的文字增量映射成 Anthropic 的流式事件。超长内容落盘成文件让 agy 自己读。ZCode 中途放弃（停止按钮、超时）时 agy 的整棵进程树会被结束，不会继续消耗配额。

**启动器**。两个入口都不直接启动 agy，而是经过 `lib/agy-launcher.mjs`，并一直持有它的 stdin。服务端无论怎样退出——包括被 ZCode 在重载时直接杀掉——操作系统都会关闭这根管道，启动器读到结束就把 agy 一并结束。否则一个跑到一半的 agy 会成为孤儿，继续消耗配额。

**守护**。ZCode 每开一个会话都会启动插件的 MCP 服务端，它确认桥接在监听（没有就作为独立进程拉起，每 30 秒复查一次），所以模型选择器里的模型在任何打开的会话里都可用。桥接比会话活得久，因此插件更新或重装之后，监听的可能还是上一版安装目录或旧版本号留下的桥接。服务端发现这种桥接（`/health` 报告它从哪个 `bridge.mjs` 以及哪个版本启动）会在它空闲时请它退出、换成自己的；正在跑任务时不打断，次数有上限，两份安装不会来回抢端口。

## 诊断

- ZCode 启动的桥接把日志写在插件数据目录：`~/.zcode/cli/plugins/data/antigravity2zcode@<市场名>/bridge/`（`bridge.log` 每个请求一行；`last-request.json` 记录最近一次请求的结构，不含密钥）。手动启动时在 `%TEMP%\agy-bridge\`。桥接启动那一行会打印确切位置。
- MCP 服务端的 stderr 以 `[agy-mcp]` 开头；`AGY_MCP_DEBUG=1` 时有调试日志。
- 无头调用空回复排查：`npm run diagnose`（`node --no-warnings scripts/diagnose-denied.mjs [--limit N] [--conversation <id> --step <n>]`），只读提取最近被自动拒的 `run_command` 与 `read_file` 详情（读取会话 `.db` 需 Node ≥ 22.13 / 23.4）。
- 进程辨别：本插件派生的 `agy` 均由 `agy-launcher.mjs` 托管，取消/超时/退出时自动整树结束。Windows 任务管理器里看到多个 `Antigravity.exe` / `antigravity-tools.exe` 是 Antigravity 桌面 IDE 本体（Electron 多进程常态），不是本插件残留，切勿误杀。
- 生效时机：`SKILL.md` 下次加载技能/新会话生效；`server.mjs` 与 `agents/*.md` 需新开会话或重启 ZCode；插件设置（`bridgeMode`/`allowYolo`/`agyPath`）变更需重启桥接或重启 ZCode；原地升级插件版本后，旧版本桥接会在空闲时被自动替换。

## 测试

```bash
npm test         # 假 agy，用例覆盖协议、取消、超时、进程树结束、启动器、注册表读写、旧桥接替换、子 agent 定义等
npm run smoke    # 真实调用 agy（只读），各消耗一次很小的调用
```

## 卸载

1. `/agy-register --remove`：从模型注册表里移除供应商 "Antigravity (agy CLI)" 及其模型规则。
2. **设置 → 插件**里卸载本插件。
3. 正在监听的桥接是独立进程，会话关闭后它仍在；不需要时直接结束它（命令行里带 `bridge.mjs` 的 node 进程）。

## 命令行

```bash
node bridge.mjs                              # 没有 ZCode 会话时也让模型选择器可用（默认 127.0.0.1:18765）
node scripts/register-zcode-provider.mjs     # 预览将要写入的内容
node scripts/register-zcode-provider.mjs --apply [--remove]
node --no-warnings scripts/diagnose-denied.mjs [--limit 5]   # 只读排查最近被无头自动拒的命令/文件读取
node lib/agy-catalog.mjs                     # 只看 agy 报告的模型、窗口和档位
```
