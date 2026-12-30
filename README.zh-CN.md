# cc-pair

[English](README.md) | 中文

你在一个终端里把任务交给作者，另一个 agent 负责审查。Claude Code 和 Codex 可以互审，也可以让两个角色使用同一个 CLI。双方通过共享目录里的文件交换消息。

本文是英文 README 的精简版。协议、存储结构和已知限制见 [DESIGN.md](DESIGN.md)。

## 第一次审查

在 macOS 或 Linux 上安装 Node.js 22 或更高版本，登录 Claude Code 和 Codex，然后在自己的终端里进入仓库，运行：

```sh
npm install -g claude-codex-pair
pair start codex
```

确认 worktree 和分工，在 `Start? [Y/n]` 处按回车。pair 会补齐缺少的说明文件并打开 Codex。接下来直接给 Codex 布置任务，例如：

> 最后一页没填满时，总页数少算了一页。请修复这个问题，补上回归测试，用 `pair test` 运行检查，再附上测试证据请 Claude 审查。

每轮审查时，pair 都会启动 Claude，把结论直接返回给 Codex。Claude 要求修改时，Codex 会逐条核实并回复。你可以在同一个 worktree 的另一个终端用 `pair status` 查看进度，用 `pair history` 查找已结束的线程。审查通过后，由你决定何时合并。

想让 Claude 当作者，启动时用 `pair start claude`。Windows 用户请用[手动模式](#5-手动模式)。

**[cc-pair 最佳实践工作流](docs/best-practices.zh-CN.md)** 从需求讲到合并，包含可直接使用的提示词、审查流程图和多 worktree 并行开发示例。

任务交接和 `pair brief` 从 0.13.0 开始提供。各版本的变更见[更新日志](CHANGELOG.md)。

## 特性

- **两种模式**：自动模式（[§3](#3-自动模式)）和手动模式（[§5](#5-手动模式)）。
- **任意组合**：默认跨厂商互审，也支持同厂商互审，以及 `alice`、`bob` 这样的自定义参与者（[§4](#4-参与者)）。
- **代码审查**：带编号和严重程度的问题列表，结论为 `approve` 或 `changes`；超过轮数上限仍未解决的问题升级给你处理。
- **方案审查**：任何格式的计划或设计文档；之后的代码审查可以引用已批准的方案。
- **头脑风暴**：在还没有设计时先讨论思路，轮数固定，最后给出选项和待决定事项。
- **并行工作**：子代理在各自的 worktree 里各跑一套审查流程，最多同时 N 个审查。
- **测试证据**：`pair test` 记录检查结果和代码状态的指纹，审查者可以直接采信，不必重跑（[§6.4](#64-测试证据)）。
- **两轮之间的改动**：`pair diff` 显示上次审查之后改了什么，`pair status` 显示当前代码是否仍与批准时一致（[§6.5](#65-两轮之间的改动)）。
- **随时调整审查者**：`pair reviewer` 不用重启就能更换审查者的模型或 effort。
- **Worktree**：每个 worktree 一个独立通道，多组 pair 可以并行。
- **任务交接**：新对话可以通过交接说明或现有记录接手任务（[§3.5](#35-更换作者)）。
- **可恢复**：作者对话可续接；审查失败时请求留在磁盘上可重试；有历史记录和重置功能。
- **安全护栏**：审查者按说明只读，pair 不放宽任何权限，作者也不能挑选审查自己的模型（[§11](#11-安全)）。
- **小巧**：一个没有运行时依赖的 Node CLI。agent 通过 Claude skill 和 `AGENTS.md` 里的一段说明学会用法，你用自然语言吩咐即可。

## 1. 术语

- **通道（channel）**：目录 `~/.pair/<repo>-<hash>/`（设置了 `$PAIR_HOME` 时在其下）。每个 git worktree 有自己的通道。
- **参与者（participant）**：pair 一方的名字，如 `claude`、`codex`、`alice`。用哪个 CLI 运行由会话决定，与名字无关。
- **方向（lane）**：两个参与者之间的一个方向，如 `claude-to-codex/`。
- **线程（thread）**：一个方向里的一次交流，由编号消息组成：`request`，然后 `review` 和 `response` 交替。审查者批准即结束；超过 `PAIR_MAX_ROUNDS` 轮（默认 3）仍有未解决的问题，就**升级**（escalated），双方停下来问你。头脑风暴以 **completed** 结束。
- **自动会话（auto session）**：一次 `pair start`，包括交互式的作者、每轮启动的审查者，以及监管它们的进程。

## 2. 安装与设置

```sh
npm install -g claude-codex-pair     # 需要 Node 22 或更高版本，安装 `pair` 命令
```

手动模式下，两个 agent 的沙箱都必须能写当前 worktree 的通道。以下示例授权整个根目录，也可以缩小到单个通道。`pair init` 会打印带你实际路径的配置片段，默认路径下是：

```toml
# ~/.codex/config.toml
[sandbox_workspace_write]
writable_roots = ["/Users/you/.pair"]
```

```jsonc
// ~/.claude/settings.json
"sandbox": { "filesystem": { "allowWrite": ["~/.pair"] } }
```

自动模式启动新会话时由 `pair start` 授权。续接 Codex 时的限制见[作者对话](#32-作者对话)。

agent 通过 worktree 里的说明文件学会 pair：Claude Code 读 `.claude/skills/pair/SKILL.md`，Codex 读 `AGENTS.md` 里标记过的一段。`pair start` 会在缺少时写入；手动模式需要在每个 worktree 里运行一次 `pair init`。

## 3. 自动模式

自动模式支持 macOS 和 Linux。用到的 CLI 必须已安装并登录，`pair start` 必须在你自己的终端里运行（不能在 agent 会话里）。Windows 或想自己运行两个 agent 时，用[手动模式](#5-手动模式)。

```sh
pair start claude          # 交互式 Claude，自动启动 Codex 审查者
pair start codex           # 交互式 Codex，自动启动 Claude 审查者
pair start claude claude   # Claude 审 Claude（审查者名为 claude_reviewer）
```

第一个词是作者的 CLI，第二个是审查者的（默认是另一个）。

在终端里直接运行 `pair start` 可进入**引导式启动**。如果命令行、`--as` 或 `PAIR_AGENT` 已经指定了作者 CLI，pair 会跳过以下引导问题。

1. 是否续接这个 checkout 上次记录的对话（有记录时才问，回车即续接）。续接会沿用当时的 CLI、名字等设置，并显示审查者的模型和 effort：回车保留，输入 `n` 重新选择。
2. 作者和审查者的 CLI；
3. 在哪里运行：当前 checkout，或一个 `--worktree` 分支名；
4. 审查者的模型和 effort。模型菜单列出 Claude 的别名或 Codex 自带的模型列表，也可以输入任意模型 ID。

每个问题回车取默认值。命令行上已经给出的选项优先，不再提问。随后打印它选定的命令，例如 `pair: command: pair start claude --worktree feat`。

**启动摘要**：在创建 worktree、写文件或启动 agent 之前，`pair start` 先显示要做什么，等你确认：

```
pair: start auto mode in /Users/you/your-repo-feat (new worktree, branch feat); pair init runs there if its branch lacks the instructions
pair:   author claude · session 3f6c2a1e-5b7d-4c1f-9a2e-0d8b4e6f1a73 (new)
pair:   reviewer codex · model CLI default · effort CLI default
pair:   review time limit 1800s per round · reviewer launches no limit
Start? [Y/n]
```

如果有可接手的任务，pair 会先问[是否继续](#35-更换作者)。在最后的 `Start? [Y/n]` 处按回车或输入 `y`、`yes` 即可启动。其他回答、Ctrl-C 或输入结束都会取消。`-y` 跳过这两个问题，除非同时指定 `--handoff`，否则不会接手上次的任务。

之后像平常一样给作者布置任务。作者每次发出请求或回复，pair 就启动审查者跑一轮，审查结果直接返回给作者的 `pair send`。

### 3.1. 选项

| 选项 | 默认 | 含义 |
|---|---|---|
| `--as NAME`、`--reviewer NAME` | CLI 名 | 参与者名字（[§4](#4-参与者)） |
| `--worktree NAME` | 当前 worktree | 在 `../<repo>-NAME` 运行（[§7](#7-worktree)） |
| `--resume` | 新对话 | 续接这个 worktree 上次记录的作者对话 |
| `--reviewer-model MODEL` | CLI 默认 | 审查者模型 ID 或别名（Codex 区分大小写） |
| `--reviewer-effort LEVEL` | CLI 默认 | Codex：`none` `minimal` `low` `medium` `high` `xhigh` `max` `ultra`；Claude：`low` `medium` `high` `xhigh` `max` `ultracode` |
| `-- ARGS...` | 无 | 传给交互式作者的选项 |

高级选项：

| 选项 | 默认 | 含义 |
|---|---|---|
| `-y`、`--yes` | 等待回车 | 不等待直接开始 |
| `--handoff turn\|records` | 终端里询问；否则不接手 | 接手上一个作者的任务：`turn` 复用或请求交接说明，`records` 只用现有记录（[§3.5](#35-更换作者)） |
| `--reviewer-args="ARGS"` | 无 | 传给审查者的更多选项（必须用 `=` 写法） |
| `--serve-worktrees` | 关 | 同时审查子代理各自的 worktree（[§6.3](#63-并行工作)） |
| `--reviewers N` | 1（最多 8） | 同时进行的审查轮数，需配合 `--serve-worktrees` |
| `--claude PATH`、`--codex PATH` | `PATH` 上第一个 | 各 CLI 的绝对路径 |
| `--timeout SECONDS` | 1800（最多 86400） | 每轮审查的时限，不计系统睡眠时间 |
| `--max-reviews N` | 0（不限） | 本次运行允许启动审查者的次数，含重试和其他受管 worktree 的审查 |
| `--grace SECONDS` | 2（最多 30） | 终止与强制终止之间的等待 |

```sh
pair start claude --worktree feature/login --reviewer-effort high -- --model opus
pair start claude --worktree feature/login --resume
```

`--` 之后和 `--reviewer-args` 里只接受白名单内的选项，凡是会改变审查者工具、权限或沙箱的选项一律拒绝。完整列表见英文版 [§3.2](README.md#32-forwarded-arguments)。

### 3.2. 作者对话

**续接**会用原来的 CLI 重新打开同一段对话。要把任务交给另一段对话，用[任务交接](#35-更换作者)。如果还想保留审查者等设置，最简单的办法是运行 `pair start`，按提示接受上次的对话和审查者。

| 要续接 | Claude 作者 | Codex 作者 |
|---|---|---|
| 指定的对话 | `pair start claude -- --resume <id>` | `pair start codex -- resume <id>` |
| worktree 里最新的对话 | `pair start claude -- --continue` | 不支持 |
| pair 上次为这个 worktree 记录的对话 | `pair start claude --resume` | `pair start codex --resume` |

pair 为每个 worktree 记录作者对话 ID。启动时还不知道 ID 的话，作者的第一条命令 `pair brief` 或首次审查请求会报告它。作者退出时，pair 会显示已知的 ID 和重启命令。运行 `pair stop` 或在停止后运行 `pair status` 也能看到这些信息。

Claude 担任作者时，pair 会为本次启动添加 [SessionStart hook](https://code.claude.com/docs/en/hooks#sessionstart)。执行 `/clear` 或 `/resume` 后，即使没有再请求审查就退出，pair 也能记录新的对话 ID。更换审查者设置会保留这个 ID。如果 hook 被禁用或记录已经过时，可以用 Claude 退出时显示的 ID 运行 `pair start claude -- --resume <id>`。

带 CLI 的 `pair start claude --resume` 只续接对话，审查者等设置取自这次的命令行，没写的用默认值。引导式启动和上面提到的重启命令会沿用保存的设置，包括通过 `pair reviewer` 做的调整。

如果另一个应用或终端还开着同一条 Codex 对话，先在那里关闭它。`pair stop` 只停止自己管理的进程，检测到对话仍被占用时会提醒你。续接时 pair 会短暂等待，若对话仍被占用，就在启动作者前退出，保留上次的重启命令。关闭对话后重试原命令即可。如果 Codex 已显示 “This conversation is open in another app”，在另一端关闭对话后，回到 Codex 按 `R`。不要删除锁文件。

检测到 Codex 0.178.0 或更高版本时，pair 续接作者对话会省略 `--add-dir`。此时 Codex 沿用对话保存的工作区根目录。在 pair 之外开始的对话可能没有通道写权限，续接时才加上 `--serve-worktrees` 也可能导致子代理无法写入各自的通道。需要新权限时，带上所需选项启动新对话。续接时去掉 `--serve-worktrees` 也会保留原有授权，详见[安全](#11-安全)。

### 3.3. 控制与恢复

在会话所在的 worktree 里，另开一个终端：

```sh
pair status          # 各方向状态、正在进行和上一轮审查、作者对话、日志
pair status --json   # 同上，供脚本使用
pair ps -v           # 按 worktree 列出 pair 的进程
pair reviewer        # 修改审查者的模型、effort 或时限
pair stop            # 停止作者、审查者及其工具
```

- 一个 worktree 同时只能有一个启动器。
- 审查者启动失败、没给结论就退出或超时，请求都会留在磁盘上；作者会把错误显示给你，通常用 `pair wait --as <作者>` 重试一次。同样的错误再次出现时，作者会停下来请你决定。如果报错显示重试也没用（内容被拒、未登录、额度用完），作者会直接来问你，不会白白再启动一次。
- `pair status` 显示正在进行的一轮和上一轮的结果，以及审查者用了多少 token（从 CLI 自己的会话文件读取；Claude 这一轮如果压缩过上下文，则不显示）。启动前设置 `PAIR_BELL=1`，每轮结束时终端会响铃。
- 退出作者会停止它管理的所有进程。

### 3.4. 修改审查者

`pair reviewer` 不用重启就能修改审查者设置。必须在你自己的终端里运行，作者和审查者都不能运行，所以谁都不能挑选评判自己的模型。

```sh
pair reviewer --reviewer-model gpt-6.1-sol --reviewer-effort high   # 之后新开的线程
pair reviewer --reviewer-effort default                             # 恢复 CLI 默认
pair reviewer --thread current --reviewer-model gpt-6.1-sol         # 审查失败的那个线程
pair reviewer --timeout 3600                                        # 从下一轮起的每轮时限
pair reviewer --max-reviews 20                                      # 本次运行允许的启动次数，0 为不限
```

- 一个线程沿用它第一轮的设置，所以普通修改只影响新线程。
- `--thread` 只用于最后一轮失败了的线程（比如模型名写错了），改完让作者重试即可。已经结束的线程不会再审查；如果它就是这个 worktree 最近一轮审查的线程，`pair status` 会标上 `finished`。
- 设成和原来一样的值时，会显示 `unchanged`。
- 会话没在运行时，修改会保存到这个 worktree 上次对话的记录里，下次续接（直接 `pair start` 或重启命令，见 [§3.2](#32-作者对话)）就会用新设置。

### 3.5. 更换作者

要把任务从 Codex 作者换给 Claude 作者（或反过来），先停掉会话（`pair stop` 或退出作者），再在同一个 worktree 里用另一个 CLI 启动：

```sh
pair stop
pair start claude      # 任务原本是 Codex 在做
```

`pair start` 会显示上一个干过活的作者、它结束后工作区有没有变过、还开着的审查线程，然后在 `Start? [Y/n]` 之前问 `Continue this task? [Y/n/r]`：

- **Y** 优先复用同一次运行、同一段对话留下的交接说明。没有可复用的说明时，等你确认启动后，pair 让原作者用一个无头回合总结目标、决定、进度、检查、未结线程、正在进行的操作和下一步。这个回合会读取对话上下文，消耗 token。pair 会提前提示并显示生成的说明。即使回合失败，pair 也会报告 token 用量，或说明用量未知。Claude 禁用工具且不保存会话，Codex 使用临时只读分叉。回合运行时按 Ctrl-C 可跳过。失败或达到五分钟时限后直接用现有记录接手，不重试。
- **r** 只用原对话记录、工作区和线程接手，跳过生成说明的回合。
- **n** 不接手。没有终端或使用 `-y` 时默认如此。

找不到原对话记录时，提示变为 `Continue this task from pair's records? [Y/n]`。按回车会使用现有记录，不会请求交接说明。

也可以在启动时直接选择交接方式。同一个 CLI 的新对话也能接手。以下两条命令任选其一。

```sh
pair start claude --handoff records   # 只用现有记录
pair start claude --handoff turn      # 复用或请求交接说明
```

两条命令都跳过交接问题。在终端里，除非加上 `-y`，仍需确认 `Start?`。没有可交接的来源时，两者都会报 `nothing to continue`。

新作者的第一条命令 `pair brief` 会给它交接说明（如果有）、可用的对话记录路径、开着的线程及各自怎么处理，并要求它先对照工作区核实，向你说明目标、现状和下一步，再继续。自己方向（`<作者>-to-<审查者>`）上开着的线程会挡住新请求，所以它接着这个线程（`pair send response`，或用 `pair wait` 重试）；其他方向的线程只作参考。

"上一个干过活的作者"指最近一个发过审查请求或回复、或者从启动到退出期间工作区有变化的作者；启动失败或只跑了 `pair brief` 的不算。没有符合条件的运行时，优先选最近一段有记录的对话，找不到时使用当前保存的作者信息。若还显示 `later run`，说明有一段更晚的对话，但 pair 没看到它做过上述工作。按 ID 续接来源对话，或续接已经通过 `pair brief` 接过这一来源任务的对话，都不会再问。

这一回合和那个 CLI 的普通会话一样运行：你或组织为它配置的 hook、MCP 服务器等集成照常生效，hook 仍可能改动工作区文件。

## 4. 参与者

一组 pair 有两个参与者：一个写，一个审。默认名字是 `claude` 和 `codex`，互为搭档。名字由小写字母、数字和下划线组成，以字母开头，最长 32 个字符。

**自动模式**：`pair start` 后面的词选 CLI，`--as` 和 `--reviewer` 选名字。

| 命令 | 作者 | 审查者 |
|---|---|---|
| `pair start claude` | claude（Claude） | codex（Codex） |
| `pair start codex codex` | codex（Codex） | codex_reviewer（Codex） |
| `pair start claude --as alice` | alice（Claude） | codex（Codex） |
| `pair start claude claude --as alice --reviewer bob` | alice（Claude） | bob（Claude） |

**手动模式**：启动 agent 时设置名字和搭档：

```sh
PAIR_AGENT=alice PAIR_PARTNER=bob claude     # 终端 A：作者
PAIR_AGENT=bob PAIR_PARTNER=alice claude     # 终端 B："be my reviewer"
```

Codex 的命令可能在它的后台服务里运行，看不到终端的环境变量，所以要用配置传入：

```sh
codex -c 'shell_environment_policy.set.PAIR_AGENT="alice"' -c 'shell_environment_policy.set.PAIR_PARTNER="bob"'
```

也可以直接告诉 agent：“你是 bob，你的搭档是 alice”。

## 5. 手动模式

先运行 `pair init`，然后在同一个 worktree 的两个终端里分别启动 Claude Code 和 Codex。

1. 在审查者的终端里说 **“be my reviewer”**。
2. 在作者的终端里完成任务后说 **“ask codex for a review”**（或 “ask claude”，或搭档的名字）。
3. 作者逐条核对问题，修复或说明理由驳回，然后回复。
4. 线程在批准或升级时结束。

### 5.1. 唤醒 Codex

Codex 不会轮询（每次检查都要调用一次模型），而是由 pair 的 MCP 服务在有消息时唤醒。注册一次即可，`pair init` 会打印带你实际路径的命令：

```sh
codex mcp add --env 'PAIR_CODEX=/opt/homebrew/bin/codex' pair -- '/path/to/node_modules/claude-codex-pair/dist/pair.js' mcp
```

之后 Codex 会运行 `pair register` 并调用 `pair_listen` 工具来等待。说 “stop as reviewer”（或 `pair unregister`）即停止唤醒。细节见英文版 [§5.1](README.md#51-waking-codex)。Codex 的审批策略设为 `never` 时，除非这个工具已被批准，否则它会拒绝调用 `pair_listen`，pair 就叫不醒它。已注册的会话如果没有监听记录（`pair_listen` 没有运行过，或者会话关闭后 pair 已停止监听），`pair status` 会说明 pair 很可能叫不醒这个会话，`pair send` 也会警告：消息可能要等对方检查 pair 才会被看到。自动模式不需要 `pair_listen`，不受影响。

## 6. 工作流

直接用自然语言给作者布置任务。Claude Code 可以用 `/pair <请求>` 显式加载说明，Codex 会读取 `AGENTS.md`。以下流程适用于自动和手动模式。

| 任务 | 给作者的要求 | 完成条件 |
|---|---|---|
| 能复现的缺陷 | 修复、补回归测试、[附上测试证据请求审查](#64-测试证据) | 修复通过审查 |
| 需求明确的功能 | 写[方案](#61-方案审查)，通过审查后再实现 | 方案和实现分别通过审查 |
| 设计尚未确定 | 先[头脑风暴](#62-头脑风暴)，请搭档独立提出选项并分析利弊 | 讨论以 `complete` 结束，决定剩余问题后再写方案 |

例如，较大的功能可以这样交给作者：

> 上传中断后要能重试，不能产生重复文件。请先和搭档讨论方案，涉及用户可见行为的选择交给我决定。把确定的方案和验收标准写入 `docs/upload-retry.md`，审查通过后再实现。用 `pair test` 运行检查，单独发起代码审查，引用获批的方案并附上测试证据。

审查期间保持工作区不变。收到 `changes` 后，作者逐条核实，修复问题、说明驳回理由，或解释延期原因和跟踪位置。改动后重新运行相关检查，再附上新证据。没有未解决的高、中等级问题时，审查者可以批准。每个审查线程默认最多三轮，最后一轮仍为 `changes` 时升级给你处理。用 `pair history` 找到线程，再用 `pair history <id>` 阅读完整讨论。

### 6.1. 方案审查

计划、设计文档可以是任何格式（Markdown 计划、OpenSpec change、ADR）。请求里写明文档路径和所在的提交；格式自带校验工具的（如 `openspec validate`），先跑一遍并附上结果。审查者检查的是文档本身：需求是否含糊或矛盾、是否遗漏边界情况、验收标准能否测试、范围是否合适。批准只针对这一版文档。

实现时，代码审查请求用 `## Spec` 一节引用它：

```
## Spec
Thread 2026-11-06T05-19-31-945Z-da0bac (pair history da0bac).
docs/plan.md, approved at abc1234; unchanged since.
```

### 6.2. 头脑风暴

适合还没有设计时讨论思路。作者用 `pair send request --brainstorm` 发起，写明问题、约束和已决定的事；第一条消息可以先不写自己的方案，以获得独立的想法。审查者每轮给出选项、权衡和问题，结论为 `continue` 或 `complete`。共 `PAIR_MAX_ROUNDS` 轮（默认 3），最后一轮必须 `complete`，并给出考虑过的选项、推荐和待决定事项。头脑风暴不会升级。

### 6.3. 并行工作

作者可以把工作分给子代理：

- **一个改动，多个子代理**：只有作者运行 pair。子代理只交回改动和验证结果，作者整合后再请求审查整体改动。
- **多个 PR，依次审查**：作者在会话的 worktree 里逐个切换分支，审完一个再审下一个。
- **多个 PR，并行审查**：每个 PR 一个 `pair start --worktree NAME` 会话，或者用一个会话服务所有子代理的 worktree：

```sh
pair start claude --serve-worktrees --reviewers 2
```

各个 worktree 的审查共用一个先到先服务的队列，最多同时 N 个；一个 worktree 失败不影响其他。pair 不会在被服务的 worktree 里写任何文件，也不会创建、合并或删除 worktree。分开批准的几部分，合并后仍要审查整体结果。

### 6.4. 测试证据

审查者把请求里的 Validation 当作作者的说法，所以常常把同样的构建和测试再跑一遍，耗费 token。作者用 `pair test` 跑的检查，pair 会把结果和它运行时的文件状态绑定，审查者可以直接采信，不必重跑：

```sh
pair test 'npm test'          # 照常运行，然后记录结果
pair send request --as claude --evidence - <<'EOF'
…
EOF
```

`pair test` 通过系统 shell 运行命令，并以 shell 返回的退出码退出：`npm test | tail -5` 返回的是 tail 的退出码，所以检查命令不要接管道，也不要加 `|| true`。它记录命令、所在目录、退出码和时间，以及 git 能看到的文件的指纹：HEAD，加上每个改动过的或未被忽略的新文件的内容和可执行位。`pair send request` 或 `pair send response` 加上 `--evidence` 时，pair 为每个目录下的每条命令附上从当前代码状态开始的最新一次运行，最多 10 条，不算通过的运行优先；一条都没有时发送失败，什么都不会发出。不加 `--evidence` 则一切照旧。审查者的 `pair wait` 收到消息时，pair 在标题行末尾标上 `with evidence`，把这些运行显示在标题行下面，在消息正文之前结束，并再核对一次代码状态：

```
== pair: request from claude · claude-to-codex · round 1 · with evidence ==
== evidence recorded by the author's pair test · Git-visible files match the checkout now ==
- exit 0: npm test (in the worktree root, took 2m41s, at 2026-11-30T08:40:12.345Z)
== end of evidence ==
## Summary
…
== next: review it, then: pair send review --verdict approve|changes --as codex <file|-> ==
```

文件一致的检查，审查者可以采信，除非它要检查的内容依赖指纹覆盖不到的东西：被忽略的文件（构建产物、依赖）、git 看不到的改动（它规范化掉的换行符、`core.fileMode` 关闭时的权限变化、经过过滤器的文件）、工具链和沙箱。审查者会说明哪些检查是采信的、哪些是自己跑的。pair 核对的是运行开始时的文件，不是运行结果：结果由作者那边的 pair 记在通道里，而作者可以写通道。所以证据只是在互相信任的伙伴之间省掉重跑：它能发现过期的证据或代码状态不一致，但判断不了报告的结果本身是错的还是伪造的；需要确证的审查者应该自己跑。只有 pair 的标题行标明附带的那一块才算数，其他看起来像证据的内容都是消息正文里的文字。改动之前的证据、运行中改动了文件的运行、以及 pair 无法再次核对的证据，都只算作者的说法；退出码由管道或 `||` 决定的命令也一样。仓库还没有提交、有子模块、或有 assume-unchanged 或 skip-worktree 的文件时，pair 照常运行命令，但不记录。附上的命令会复制进对话记录，不要在命令里放密钥。审查者那边如果是旧版 pair，收到的消息不带证据。Windows 应该可用，但尚未测试。

### 6.5. 两轮之间的改动

`pair send request` 和 `pair send response` 会保留一份受审文件的副本，所以每一轮都能和上一轮比较，中间提交、修改提交或变基都不影响。收到回复时，`pair wait` 的最后一行会说明改了多少，并给出查看命令：

```
== next: 2 files changed since round 1 (pair diff 2026-12-28T13-21-15-775Z-3269cc); review it, then: … ==
```

```sh
pair diff                     # 正在进行的审查；没有则用最近一次批准
pair diff --stat              # 只列出文件和行数
pair diff 3269cc -- src test  # 指定线程，只看这些路径（相对于 worktree 根目录）
pair diff --full              # 输出全部，最多 4 MiB
```

diff 超过 32 KiB（约 8,000 token）时，pair 不输出内容，只列出文件（最多 200 个），避免大改动不小心占满代理的上下文。这时指定要看的路径，或加 `--full`。

| 线程状态 | `pair diff` 比较的内容 |
|---|---|
| 请求等待第一次审查 | 最近一次提交 → 发送时的文件；已提交的改动不显示 |
| 回复等待审查 | 上一轮发送的文件 → 这一轮发送的文件 |
| 等待作者回复 | 最近一次发送的文件 → 当前代码 |
| 已批准 | 最近一次发送的文件 → 当前代码，直到有更新的批准 |

批准针对的是发送时的文件，不包括之后的修改。作者收到批准时会看到当前代码是否仍然一致，之后 `pair status` 也会一直和最近一次批准比较：

```
last approval: 2026-12-28T13-21-15-775Z-3269cc · claude-to-codex · 2026-12-28T13:21:17.096Z · the checkout matches the files sent in round 2
```

提交已批准的文件后仍显示一致。之后的任何改动都算不一致，包括新工作和合并。这只是提示，pair 不会因此阻止任何操作。

副本就是执行 `git add -A` 后会提交的内容：最近一次提交，加上所有改动过的文件和未被忽略的新文件。pair 把改动文件的内容存在线程目录里，`pair diff` 会把它显示给审查者，所以含有密钥的未跟踪文件应该让 Git 忽略。pair 保留未结束线程和最近一次批准的副本，其他的（包括升级的线程）在线程结束时清空；`pair reset` 会把线程的副本一起移入备份。设置 `PAIR_NO_SNAPSHOT` 可关闭此功能。

pair 不会为此在 `.git` 里增加或修改内容（Git 可能会更新其中的文件时间），也不运行 Git 钩子、过滤器或外部 diff。遇到以下情况，消息照常发送，但不带副本，并说明原因：有子模块、有 assume-unchanged 或 skip-worktree 的文件、有嵌套仓库、改动后还没暂存的文件需要 LFS 之类的 Git 过滤器、Git 读不了工作区的某一部分或拒绝某个文件名（例如 `git~1` 目录下的文件）、要读取的文件超过 64 MiB 或副本压缩后超过 16 MiB、副本无法保存，或 Git 运行超过 30 秒。如果提示需要过滤器的文件你并没有改过，运行一次 `git status` 通常就能解决。仓库还没有提交时无从比较，pair 不作提示。

## 7. Worktree

每个 worktree 有自己的通道，不同 worktree 里的 pair 互不干扰。作者和审查者必须在同一个 worktree 里运行。

手动模式下，如果请求是从审查者没在等待、也没注册的 worktree 发出的，而审查者在这个仓库的另一个 worktree 里等着，`pair send` 会给出警告并指出那个 worktree：多半是作者在自己的 worktree 里干活，从那里发错了。`pair wait` 运行时会在通道里留标记，pair 靠它判断；`pair status` 也会显示谁在等。

自动模式下，`--worktree NAME` 在 `../<repo>-NAME` 运行（斜杠变成短横线）：

- 路径不存在时，pair 用 `git worktree add` 在分支 `NAME` 上创建它：已有本地分支就检出，只在远端有就跟踪远端，否则从 `HEAD` 新建。
- 路径已存在时，必须是这个仓库的 worktree；pair 不会切换它检出的分支。
- worktree 缺少说明文件时，pair 在那里运行 `pair init`。
- 会话结束后 worktree 保留，用 `git worktree remove` 删除。

手动模式下，在 worktree 里启动两个 agent：

```sh
git worktree add ../your-repo-feature -b feature/x
cd ../your-repo-feature
pair init
```

## 8. 命令

agent 运行 `send` 和 `wait`；你通常用 `start`、`stop`、`status`、`reviewer`、`history` 和 `upgrade`。`pair help <命令>` 查看每个命令的说明。

```
pair start [AUTHOR_CLI [REVIEWER_CLI]] [--as NAME] [--reviewer NAME] [options] [-- AUTHOR_ARGS...]
pair stop
pair brief                   # 自动模式下作者运行的第一条命令
pair reviewer [--reviewer-model MODEL|default] [--reviewer-effort LEVEL|default] [--thread current|ID]
pair reviewer [--timeout SECONDS] [--max-reviews N]
pair send <request|review|response> --as NAME [--to NAME] [--brainstorm] [--evidence] [--verdict VERDICT] <file|->
pair test <command>
pair wait --as NAME [--timeout seconds]
pair status [--json]
pair diff [thread-id] [--stat] [--full] [-- PATH...]
pair history [thread-id]
pair clean --keep N
pair reset [--as NAME] [--dry-run]
pair init | uninit [--purge] | upgrade
pair prune [PATTERN...] [--dry-run] [--yes]
pair register | unregister [--as NAME]
pair mcp
pair ps [-v]
pair help [command]
```

`pair status` 的输出示例：

```
channel: /Users/you/.pair/your-repo-12345678
worktree: /Users/you/your-repo
version: claude-codex-pair 0.13.3
cli: /Users/you/.nvm/versions/node/v22.17.0/lib/node_modules/claude-codex-pair/dist/pair.js
node: v22.17.0 (/Users/you/.nvm/versions/node/v22.17.0/bin/node)
claude-to-codex: idle
codex-to-claude: idle
instructions on disk (does not verify what running agents loaded):
  AGENTS.md (pair section): current
  .claude/skills/pair/SKILL.md: current
codex notifications: no session registered
waiting: nobody
auto mode: claude author, codex reviewer · idle · owner 41820 · pair 0.13.3
  author session: 3f6c2a1e-5b7d-4c1f-9a2e-0d8b4e6f1a73 (resumed)
  reviewer for new threads: model gpt-6.1-sol · effort high
  review time limit: 1800s per round, not counting sleep
  reviewer launches this run: 1, no limit
  last round: thread 2026-11-06T05-19-31-945Z-da0bac · verdict approve · finished 14:57:39, took 2m7s · tokens 545.1K in (85% cached), 3.8K out
  log: /Users/you/.local/state/pair/your-repo-12345678/auto.log
```

开头几行显示执行 `status` 的 CLI 和 Node 版本及路径。使用 `--json` 时，查看 `version`、`cliPath`、`nodeVersion` 和 `nodePath`。`auto mode` 一行显示启动当前会话时使用的 pair 版本，升级后仍可能是旧版。

说明文件的状态有 `current`、`stale`、`missing`、`unreadable`、`newer`（由更新的 pair 写入）。`missing` 或 `stale` 时运行 `pair init`，然后重新加载 agent。

## 9. 维护

### 9.1. 重置

`pair reset` 把整个方向移到 `<channel>/resets/<reset-id>/`，用来清理卡住的请求：

```sh
pair reset --dry-run      # 预览
pair reset                # 所有方向
pair reset --as claude    # 只重置 claude 发起的方向
```

自动会话运行时会拒绝重置（`--dry-run` 除外）。

### 9.2. 升级

在你自己的终端里运行 `pair upgrade`，因为 agent 的沙箱可能会限制联网或全局安装。pair 会查询 npm 上的最新版本，按版本号安装，在 `npm root --global` 下核对安装结果后再刷新当前 worktree 的说明文件。查询失败时，pair 会尝试安装 `@latest` 并确认安装的版本比当前版本新。之后重启 Claude Code 和 Codex。

安装验证通过或确认已是最新版后，pair 会刷新更新缓存。如果 `pair status` 仍显示旧版 CLI，在同一终端里对照 `cli`、`node` 的路径和 `which pair`、`npm root --global` 的输出。用 nvm 管理的不同 Node 版本可以各有一份全局安装。要让已有自动会话加载新版并续接原对话，先运行 `pair stop`，再运行 `pair start --resume`。

`pair start`、`pair status`（文本模式）和 `pair init` 会向 npm 公共仓库检查更新。没有新版本时，检查结果最多复用 24 小时。如果缓存显示有新版本，pair 会在提示或自动升级前重新查询。查询失败时跳过提示和自动升级。设置 `PAIR_NO_UPDATE_CHECK=1` 可关闭这些检查。

`pair start` 也会帮你升级：

- 设置 `PAIR_AUTO_UPGRADE=1` 后，发现有新版本时，pair 会从你配置的 npm 仓库安装 `@latest`，验证通过后用新版执行同一条命令。安装或验证失败时，仍用当前版本启动。
- 启动 agent 之前，刷新由旧版本 pair 写的说明文件。
- 如果这个 worktree 里正在运行的会话用的是旧代码（更旧的版本，或同一版本的另一个构建），`pair start` 会问是否停掉它，再用当前版本启动，必须输入 `y` 才会停。直接运行 `pair start` 还会提议续接那个对话。`pair status` 和 `pair ps` 会显示每个会话的 pair 版本。

### 9.3. 卸载

在每个 worktree 里运行 `pair uninit`（加 `--purge` 同时删除消息历史和自动模式的状态）。如果仓库提交了 pair 的 skill 或 `AGENTS.md` 中的 pair 段落，之后 git status 会显示这些文件有改动，uninit 也会提示。请检查 diff，只暂存你打算提交的改动；运行 `pair init` 可以恢复 pair。然后：

```sh
codex mcp remove pair
npm uninstall -g claude-codex-pair
```

并从沙箱设置里删除 `~/.pair`。

没有用 `pair uninit --purge` 就直接删掉的 worktree，会留下它的通道和自动模式状态。在任意目录运行 `pair prune`，就会删除所有已不存在的 worktree 留下的这些数据（`--dry-run` 只列出不删；可以用名字模式缩小范围，例如 `pair prune 'old-*'`）。删除前会先确认；自动会话还占用着的会保留。pair 在 worktree 里运行 `init` 或 `send` 时才会记下通道对应的 worktree，所以较早的通道可能没有记录，这些会列出名字，由你自己判断。未挂载的卷上的 worktree 看起来也像已删除，删除前请看一下列表。

## 10. 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `PAIR_HOME` | `~/.pair` | 通道根目录 |
| `PAIR_AGENT` | 无 | 你的参与者名字，即 `--as` 的默认值 |
| `PAIR_PARTNER` | 默认搭档 | 不带 `--to` 时新请求发给谁 |
| `PAIR_MAX_ROUNDS` | `3` | 升级前的审查轮数；头脑风暴的轮数 |
| `PAIR_KEEP` | `100` | 保留多少个已结束的线程；`all` 全部保留 |
| `PAIR_NO_SNAPSHOT` | 未设置 | 任意值：发送时不保留受审文件的副本（[§6.5](#65-两轮之间的改动)） |
| `PAIR_NO_UPDATE_CHECK` | 未设置 | 任意值关闭 npm 自动更新检查 |
| `PAIR_AUTO_UPGRADE` | 未设置 | 任意值：`pair start` 先安装新版本（需要 npm 版本检查） |
| `PAIR_BELL` | 未设置 | 任意值：每轮审查结束时终端响铃 |
| `PAIR_AUTO_SOCKET_DIR` | `/tmp/pair-auto-<uid>` | 自动模式 socket 所在的私有目录，路径要短 |

Codex 需要通过 `-c 'shell_environment_policy.set.NAME="value"'` 设置这些变量；`pair start` 会替它启动的 agent 设置好。

## 11. 安全

- **审查者受限**：Codex 审查者在 `workspace-write` 沙箱中运行，按说明不得修改源码；Claude 审查者以 `dontAsk` 模式运行，除用户已配置的权限外，只能读取、搜索和运行几个 pair 命令。两者都不会加载仓库自带的 agent 配置（如 `.claude/settings.json`、`.codex/config.toml`），以免某个分支借此运行钩子或 MCP 服务。
- **不放宽权限**：自动模式不会给审查者传权限绕过类选项，`--reviewer-args` 也不能改变它们的工具、权限或沙箱。
- **通道授权**：自动模式默认给每个 agent 授予所在 worktree 的通道写权限。使用 `--serve-worktrees` 时，作者获得整个通道根目录（`$PAIR_HOME`，通常是 `~/.pair`）的写权限。Codex 0.178.0 起，续接时即使去掉这个选项，也会保留原来的授权。用户设置中的全局授权同样覆盖所有仓库的通道。
- **受审文件的副本**：线程未结束时，以及对最近一次批准，通道里会保存改动文件和未跟踪文件的内容，仅当前用户可读。pair 把副本当作限制大小的普通文件读取，由 Git 在私有临时目录中校验后导入，不会把通道当作 Git 仓库使用（[§6.5](#65-两轮之间的改动)）。禁止 agent 读取某些文件的规则（如 Claude 的 `Read(**/*.key)`）管不到副本：只要作者的 `pair send` 能读到，`pair diff` 就会显示任何改动过或未跟踪的文件。含密钥的未跟踪文件应该让 Git 忽略，或者设置 `PAIR_NO_SNAPSHOT`。
- **终端输出转义**：`pair wait`、`history`、`diff`、`status` 输出到终端时，会转义 agent 写入的控制字符。
- **文件安全**：pair 只读取通道和 worktree 里的普通文件，限制大小，不跟随末端符号链接；说明文件只在 worktree 内、`.git` 之外读写。
- **进程**：pair 从不按保存的 PID 或按程序名发信号。

这些措施防的是失误和一般的提示注入，不是蓄意的 agent。完整说明和已知限制见英文版 [§11](README.md#11-security-considerations)。

## 附录：审查示例

真实运行的消息（已缩短），第 1 轮的 bug 是故意埋的：

```
== pair: review from codex · claude-to-codex · round 1 · verdict changes ==
### F1 [medium] src/paginate.js:8: Partial last pages are omitted from the page count
`totalPages(5, 2)` returns 2 ... Use `Math.ceil(count / pageSize)`.
### F2 [medium] src/paginate.js:2: Invalid pagination inputs produce unrelated items
`paginate([1, 2, 3, 4, 5], 1, -2)` returns `[1, 2, 3]` ...

== pair: review from codex · claude-to-codex · round 2 · verdict approve ==
F1 and F2 are fixed. I re-read src/paginate.js and ran 41 assertions ... All passed.
```
