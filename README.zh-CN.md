<div align="center">

<img src="build/icon.png" alt="Relay" width="112">

# Relay

**一个 Claude Code 窗口，调用你拥有的每一个 Claude 账号。**

窗口负责和你对话、做规划，重活交给你的其他账号。

[![License: MIT](https://img.shields.io/badge/license-MIT-d97757?style=flat-square&labelColor=1f1e1d)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-菜单栏应用-f6f1e7?style=flat-square&logo=apple&logoColor=f6f1e7&labelColor=1f1e1d)](#安装)
[![Windows](https://img.shields.io/badge/Windows-托盘应用-f6f1e7?style=flat-square&logo=windows&logoColor=f6f1e7&labelColor=1f1e1d)](#安装)
[![Tests](https://img.shields.io/github/actions/workflow/status/OvOhao/relay/test.yml?style=flat-square&label=tests&labelColor=1f1e1d)](https://github.com/OvOhao/relay/actions/workflows/test.yml)

[安装](#安装) · [在对话里使用](#在对话里使用) · [工作原理](#工作原理) · [文档](#文档) · [常见问题](#常见问题) · [English](README.md)

</div>

<br>

<table>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/overview.png" alt="概览：领队账号的本周和 5 小时额度、两个正在运行的任务、一个等账号恢复的任务，以及最近的任务" width="100%"><br><sub><b>概览</b> · 本窗口、运行中和等待中的任务、最近完成</sub></td>
<td width="50%" align="center" valign="top" rowspan="2"><img src="docs/screenshots/accounts.png" alt="账号：领队、三个 Claude worker 和一个 Codex worker，各有额度条；其中一个 worker 有挂起的任务，并被每周限流限制为一个任务；另一个到了 5 小时上限，有任务在排队" width="100%"><br><sub><b>账号</b> · 本周 / 5 小时额度；每个 worker 可设档位、任务上限、每周限流和模型</sub></td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/tasks.png" alt="任务概览：每条工作线一张卡片，一个等你决定，两个正在运行，一个挂起到指定时间" width="100%"><br><sub><b>任务概览</b> · 哪些在运行或挂起，哪些等你决定</sub></td>
</tr>
</table>

<details>
<summary>深色模式和设置</summary>
<br>
<table>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/overview-dark.png" alt="深色模式下的概览页" width="100%"><br><sub><b>深色模式</b> · 跟随 macOS</sub></td>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/settings.png" alt="设置：领队、语言，以及接管期间允许 Claude 做什么" width="100%"><br><sub><b>设置</b> · 领队、语言、权限</sub></td>
</tr>
</table>
</details>

## 为什么需要它

一个 Claude Code 窗口只用一个账号，这个账号的额度总会用完。Relay 让你的窗口当**领队**：和你对话、做规划、检查结果。大块、能独立完成的任务交给你的其他账号，也就是 **worker**。每个 worker 在自己的登录下运行官方 Claude Code，用的是它自己的额度。OpenAI Codex 账号也可以当 worker。对话还是同一个，活分摊到了几个账号上。

## 能用它做什么

| | |
|---|---|
| **派发任务** | 说 `/relay <任务>` 或「用 relay 做这个」，空闲的 worker 接手，做完把报告交回你的窗口。 |
| **同时跑多个任务** | 多个任务可以同时运行，在同一个文件夹里也行。声明了重叠改动范围的任务会轮流执行，不会同时改同一批文件。 |
| **接着做同一件事** | 每条线索有名字，用同一个名字就会接着同一个 worker 会话做，换了账号也一样。会话太长时，它先写一份交接说明，再在新会话里继续。 |
| **串联任务** | 让一个 worker 写代码，第二个审查，第一个再修改。也可以让两个 worker 讨论方案，直到意见一致。 |
| **Claude 和 Codex 搭配** | 写代码交给 Codex 账号，把 Claude 的额度留给规划和分析；或者请另一个模型家族给出第二意见。 |
| **独立评审** | 评审者可以看不到之前的结果，也可以只能读一个文件夹里的文件。 |
| **长时间任务不用守着** | worker 启动长时间运行的工作后把任务挂起，账号随即空出来。有东西要检查时，Relay 再唤醒它。 |
| **随时接上** | Relay 为每条线索保存一份简短的文档，还有一个总览，列出仍待决定的事。 |
| **查看额度** | 每个账号的 5 小时 / 本周用量和恢复时间。 |
| **撞上限额也能继续** | 你自己的窗口任务做到一半撞上限额时，Relay 在后台换下一个就绪的账号接着跑同一个会话。 |

## 安装

需要先装好 [Claude Code](https://claude.com/claude-code)（桌面 App 或命令行 `claude` 都可以），以及 Node.js 22 以上。

```bash
git clone https://github.com/OvOhao/relay.git
cd relay
npm install
npm start
```

菜单栏里会出现 **R** 图标。想先看看效果、不碰真实账号：

```bash
npm start -- --demo
```

打包成正式应用（`Relay.app` 和 `.dmg`，Apple 芯片和 Intel 两种都有，在 `dist/` 里）：

```bash
npm run dist:mac
```

包是 ad-hoc 签名，没有经过 Apple 公证。自己构建的可以直接打开；从别处拷来的，第一次要到「系统设置 › 隐私与安全性」里点「仍要打开」，或者运行 `xattr -dr com.apple.quarantine /Applications/Relay.app`。

<details>
<summary><b>Windows</b></summary>

`npm start` 以托盘应用运行；`npm run dist` 打包安装程序和免安装版。Windows 版在 CI 里测试通过，但还没有在真实的 Windows 电脑上试过。

</details>

## 初次设置

1. 点菜单栏图标，在「账号 › 添加账号」里添加你拥有的每个 Claude 账号。每个账号走一次 Claude Code 自己的登录，并且用独立的浏览器配置，不会串号。
2. **连接**：Relay 先备份 `~/.claude/settings.json`，再加两条钩子（`StopFailure`、`SessionStart`）、一个 MCP 服务 `relay` 和一个技能 `~/.claude/skills/relay`。
3. **新开**一个 Claude Code 会话（已经开着的会话加载不到新工具）。运行 `claude mcp list`，能看到 `relay ✔ Connected` 就说明可以用了。

要添加 Codex 账号，见 [Codex worker](#codex-worker)。

## 在对话里使用

在任意一个新开的 Claude Code 会话里直接说：

```text
/relay 给 src/parser 写单元测试，完成标准是 npm test 全部通过
```

```text
relay 现在有哪些账号空闲？
```

```text
继续 auth-refactor 那条线：再处理一下会话过期的情况。
```

```text
用 relay：让 Codex 给 src/parser 加上输入校验，再让 Claude 审查。
```

```text
看一下 relay 总览：现在在跑什么，还有哪些事等我决定？
```

Claude 会替你调用工具。最常见的是这些：

| 工具 | 作用 |
|---|---|
| `relay_start` | 在后台启动任务，立即返回。窗口关掉后任务照样继续。 |
| `relay_run` | 跑一个短任务，并等它的结果。 |
| `relay_wait`、`relay_poll` | 取回结果，或查看任务进展。一次 `relay_wait` 默认等 5 分钟，最多 30 分钟。 |
| `relay_cancel`、`relay_wake` | 停止任务，或让挂起的任务现在就检查进度。 |
| `relay_status` | 账号、额度、正在运行的任务，以及下一个任务给谁。 |
| `relay_overview`、`relay_task_doc` | 你的各条线索和待决定的事，以及其中一条线索的文档。 |

结果先以摘要返回，再调用一次就能看完整报告。完成的任务完整保留 30 天，之后只留摘要。全部工具和任务选项见 [docs/tools.md](docs/tools.md)。（docs 里的文档目前只有英文。）

### 串联任务与对话

一个任务可以带一个后续任务（`then`），或最多六个（`steps`）。每个后续任务会拿到上一个任务的报告、改动的文件和检查结果，但拿不到完整的会话记录。在对话里，两个角色轮流发言，最多六轮，意见一致就提前结束。例子见 [docs/pipelines.md](docs/pipelines.md)。

### 独立评审和封闭评审

- **隔离**（isolated）的任务拿不到项目账本，也看不到其他 worker 的结果。
- **封闭**（sealed）的任务还是只读的，并且只能看到自己文件夹里的文件：没有 MCP 服务，它运行的命令也不能联网。网页搜索默认关闭，任务要求时才打开。打开后，搜索词会离开你的电脑。

细节和局限见 [docs/project-config.md](docs/project-config.md#related-request-parameters)。

### 长时间运行的工作

worker 可以启动长时间的编译或训练，确认它确实在运行，然后把任务**挂起**。它的账号空出来做别的事，之后同一个会话再回来检查。如果给了状态查询命令，Relay 不用模型就能发现运行已经结束。电脑重启后，挂起的任务仍然在。见 [docs/park-wake.md](docs/park-wake.md)。

### 多个领队

其他支持 MCP 的应用也能使用同一批 worker：Anthropic、Google、OpenAI 各可以有一个领队。领队之间可以互发消息。领队也可以设为**只评审**：它提交自己的文档请求评审，最多三轮，每轮由一个全新的、只能读文件的 Claude 评审者完成。论文评审在封闭环境里进行，可以上网搜索公开文献。见 [docs/leaders.md](docs/leaders.md) 和 [docs/review-loops.md](docs/review-loops.md)。

## 面板

点菜单栏图标打开。图标旁的数字是正在运行的任务数。

- **概览**：本窗口的账号、正在运行和最近的任务，以及每条线索的**任务概览**卡片。**派任务**可以不经过对话直接开始一个任务。
- **账号**：每个账号一张卡片，显示额度和正在做的事。在卡片上可以设置：
  - **接任务**：关闭后这个账号暂停接任务。Codex 账号还可以单独关掉**接写代码任务**。你自己窗口的账号只有打开**主账号也接任务**后才会接任务。
  - 同时**最多 N 个任务**（1 到 6）、默认**模型**和**思考强度**，以及**档位**（任务数一样时，1 档先接）。
  - **每周限流**（默认开）：本周额度所剩不多时，减少同时运行的任务。
- **设置**：worker 能做什么、领队、任务预设和定时唤醒。有些设置只能在设置文件里改：[docs/settings.md](docs/settings.md)。

任务会先分散开：每个 worker 都分到一个之后，才会有 worker 接第二个。全都在忙时，任务按优先级、再按等待时间排队，排队期间不需要任何进程。一个领队最多可以有 40 个任务在排队。完整规则见 [docs/handoff-and-priority.md](docs/handoff-and-priority.md#which-worker-gets-a-job)。

## Worker 能做什么

worker 在后台运行，没有人能点「批准」。所以它能做什么，由**设置**决定：

- **权限模式**：默认是「修改文件」。*auto* 和你自己的窗口一样，常规命令直接执行，有风险的操作会被拒绝。也可以选「完全放手」或「只读」。
- **Worker 可以直接运行的命令**：Claude Code 的权限规则，比如 `Bash(npm test)`。
- **Worker 永远不能运行的命令**：适合放只该由你或你的窗口来做的事，比如 `Bash(git push *)`。Claude worker 会被拒绝；Codex worker 运行了这类命令，Relay 只能在事后标记。
- **任务**：每个 worker 同时接几个任务（默认 3），以及同一文件夹是否一次只跑一个任务（默认关）。
- **任务预设**：针对某类工作的背景说明，让 worker 正确理解正当的任务。内置的「Security research」预设在任务指定它，或任务里出现它的关键词时套用。预设提供的是背景，不会解除任何限制。

Relay 会把这些规则写进每个 Claude worker 账号自己的 `settings.json`，并保持更新。你自己的 `~/.claude/settings.json` 不会因此改动。

**单个项目的规则**写在 `.relay/project.json` 里：给每个 worker 的指令、任何任务都不许改的路径、每个任务结束后运行的检查、每个 worker 都必须能运行的命令，以及 Claude worker 加载哪些技能、插件和 MCP 服务。违反规则的任务会列在 **Needs action** 里。见 [docs/project-config.md](docs/project-config.md)。

**两个需要知道的默认行为**：Claude worker 启动时不带 Claude Code 的 git 快照，这样更快也更省 token，它们仍然可以使用 git。另外，如果一个任务连续三分钟占用这台电脑超过一个处理器核心，Relay 会标记它，但不会停止它。

## Codex worker

OpenAI Codex CLI 的账号也能接任务。在 Relay 文件夹里，给它一个单独的文件夹，注册，然后登录：

```bash
mkdir -p ~/.relay/codex/<name>
node src/cli.js add-codex <name> ~/.relay/codex/<name> --model <id>
node src/cli.js codex-login <name>
```

也可以在账号卡片上点**重新登录**来登录。可用的模型取决于你的套餐。

- **评审**以只读方式运行：Codex 能读任务文件夹，什么都不能改。
- **写代码**必须说明能写哪里：`scope`（任务文件夹可写，范围重叠的任务轮流执行）或 `write_paths`（只有这些文件夹可写）。
- **每个任务都在 Codex 的沙箱里运行。** 除了任务文件夹，你的 home 文件夹都读不到，包括密钥和登录信息。每次运行前，Relay 不调用模型先测试沙箱，有泄漏就拒绝这个任务；运行后再检查改动了什么。
- **网络**：写代码的任务默认只能访问这台电脑本身，所以它的测试可以启动本地服务。任务可以要求联网（`network: true`），这时它运行的代码可以把它读得到的文件发到任何地方。
- **ssh 默认关闭。** 设置 `codexSsh` 会为写代码的任务打开它，同时让这些任务能读**你的 `~/.ssh` 文件夹（包括私钥），并能访问整个网络**。打开前请先读 [docs/settings.md](docs/settings.md#codexssh-file-only-default-off)。
- 所有 Codex 账号合计最多同时运行四个任务。Relay 使用它找到的最新版 Codex CLI；可以用 `codexPath` 指定另一个。

更多内容见 [docs/codex-pipeline.md](docs/codex-pipeline.md) 和 [docs/codex-accounts.md](docs/codex-accounts.md)。

## 工作原理

```mermaid
flowchart LR
  L["你的 Claude Code 窗口<br/>（领队）"] -->|"任务 · 钩子"| R
  subgraph Mac["你的 Mac · 127.0.0.1"]
    R["Relay<br/>线索 · 项目账本 · 额度"]
  end
  R --> W1["Worker A<br/>官方 Claude Code<br/>独立登录"]
  R --> W2["Worker B<br/>官方 Claude Code<br/>独立登录"]
  R --> W3["Worker C<br/>Codex CLI，沙箱内运行<br/>独立登录"]
  W1 -->|报告| R
  W2 -->|报告| R
  W3 -->|报告| R
  R -->|报告| L
```

- **领队和 worker**：你当前窗口登录的账号是领队，Relay 从会话里自动识别；其他账号都是 worker。
- **线索和账本**：worker 看不到你的对话，所以领队要写一份完整、能独立执行的任务说明。同一个线索名会接着同一个 worker 会话做；项目账本会放进下一个 worker 的提示里。
- **额度**：Claude 账号的数字读自 Claude Code 自己的 `/usage`，Codex 账号的读自 Codex CLI。
- **安全网**：`StopFailure` 钩子发现套餐限额后，Relay 用 `--resume` 在下一个就绪的账号上接着跑同一个会话，然后通知你。
- **更新对已开的对话立即生效**：每次调用工具都会运行 Relay 的最新代码，所以更新后，已经打开的对话也会直接用上。

## 隐私与安全

- 从不读取、复制或发送你的凭证。登录只通过官方 CLI 进行；在 macOS 上，每个 Claude 登录由 Claude Code 存在钥匙串里。
- 只在本机运行：面板、接口和钩子都只监听 `127.0.0.1`。不代理任何 API 流量，也不修改 Claude Code 程序。
- Relay 自己的记录（报告、线索、任务文档）存在 `~/.relay` 里，并会自动清理：[docs/settings.md](docs/settings.md#storage)。评审循环还会把评审意见存到项目的 `.relay-reviews/` 里。
- 「设置 › 移除 Relay」会撤销所有改动并恢复你的设置；已保存的登录默认保留，勾选后才会删除。
- 只使用你自己拥有的账号。每个账号的额度和条款照常适用：[Consumer Terms](https://www.anthropic.com/legal/consumer-terms)、[Usage Policy](https://www.anthropic.com/legal/aup)，Team 或 Enterprise 席位还要遵守所在组织的条款，Codex 账号还要遵守 OpenAI 的条款。

## 常见问题

<details>
<summary><b>账号刚登录完，很快又显示「需要重新登录」</b></summary>

有别的工具在删它的登录。macOS 上 Claude Code 为每个登录文件夹在钥匙串里存一条令牌；有些多账号工具（比如 `clauth` 插件）会在每次启动 Claude Code 会话时，删掉所有它认不出来的这类条目。Relay 检测到 `clauth` 已启用时会在面板上提醒。停用那个工具，然后重新登录即可。

</details>

<details>
<summary><b>还没验证过的部分</b></summary>

真实的套餐限额接管（目前只用模拟的限额事件和假的 `claude` 测过）、Apple 公证，以及在真实 Windows 电脑上的运行。

</details>

## 文档

| 页面 | 内容 |
|---|---|
| [工具和任务选项](docs/tools.md) | 每个工具和选项，以及任务如何运行 |
| [设置](docs/settings.md) | 设置文件、默认值和安全说明 |
| [项目配置](docs/project-config.md) | `.relay/project.json`：单个项目的规则 |
| [流水线与对话](docs/pipelines.md) | 串联任务的例子 |
| [Codex 写代码，Claude 做分析](docs/codex-pipeline.md) | 写代码的 Codex 任务、沙箱、token 统计 |
| [Codex 账号](docs/codex-accounts.md) | 登录、模型和思考强度 |
| [领队](docs/leaders.md) · [评审循环](docs/review-loops.md) | 多个应用共用一个 Relay；分轮评审 |
| [挂起与唤醒](docs/park-wake.md) | 长时间运行的工作 |
| [交接与优先级](docs/handoff-and-priority.md) | 长线索，以及任务分给哪个 worker |
| [开发 Relay](docs/development.md) | 一边使用一边开发 Relay |

更新内容见 [CHANGELOG.md](CHANGELOG.md)。

## 开发

```bash
npm test                            # 用假的 claude 和 codex，不消耗额度
node src/dev.js --demo              # 在浏览器里看面板
npx electron scripts/make-icon.js   # 从 build/logo.svg 和 build/mark.svg 生成图标
npx electron scripts/screenshots.js # 用 demo 数据生成上面的截图
```

`src/core`：账号、额度、任务分配、worker 及其后端（Claude、Codex）、后台任务、任务文档、评审、钩子、macOS 适配。`src/mcp.js` 是 MCP 服务，`src/server.js` 是本地接口，`ui/` 是面板，`src/main.js` 是 Electron 外壳。

## 致谢

Relay 包含 [ZhengGao-30](https://github.com/ZhengGao-30) 的代码，按 MIT 许可使用。Relay 是独立项目，与 Anthropic 和 OpenAI 均无关联。

[MIT](LICENSE)
