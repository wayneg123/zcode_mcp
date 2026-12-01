---
name: zc
description: 用 `zc` 命令把编码任务委派给本机 zcode agent(GLM-5.x 模型)执行,包括只读分析代码库、按要求改代码并跑测试、review diff 或日志。支持后台长任务、多目录并行、会话续接和 JSON 输出。用户提到 zc、zcode、GLM,或者说"交给 zcode""让 zcode 去做""委派给本地 agent""省点 token""几个任务并行跑"时使用本 skill;要在终端、脚本、CI 或后台调用 zcode 时也用,即使用户没提 zc 这个名字。Use when delegating coding work to the local zcode agent through the zc CLI, e.g. to offload or delegate a task, run it in the background or in parallel, pipe a git diff or test log to zcode, or continue a zcode session.
---

# zc:把任务交给本机 zcode

`zc` 是 zcode-mcp 仓库自带的命令行。它在指定目录里启动本机 ZCode 桌面版的 agent,用 GLM 模型读代码、改代码、跑命令,最后打印 zcode 的答复。分工是:你拆解任务、写清要求、审查结果,zcode 进目录动手。

## 开始前

```bash
command -v zc && zc check      # 最后一行应为 status: ok。同一会话里查一次就够
zc models                      # 可用模型和推理档位;标 "← default" 的是本机默认
```

- 找不到 `zc`:它由仓库里的 `skill/scripts/setup.sh` 安装,默认装到 `~/.local/bin/zc`。请用户运行这个脚本(已有仓库时加 `--no-register` 只装 CLI),别自己手写包装脚本。
- `status` 不是 `ok`:读 `references/troubleshooting.md`。

## 标准调用

```bash
zc -C /abs/path/to/project --mode plan --json -q - <<'EOF'
<自包含的任务说明>
EOF
```

每个参数都有原因:

- `-C <绝对路径>`:zcode 在这个目录里工作,显式写出比依赖 shell 当前目录可靠。目录必须在 `ZCODE_MCP_ALLOWED_ROOTS` 之内,否则直接报错。白名单归用户管,不要自己改。
- `--mode` 每次都写:默认模式是 `yolo`,会直接改文件、跑命令。只读的任务写明 `plan`,就不会误改。
- `-` 加 quoted heredoc(`<<'EOF'`):提示词经 stdin 原样送进去,引号、`$变量`、反引号都不会被 shell 展开,多行也不用转义。正文里有单独一行 `EOF` 时,换个分隔符,比如 `<<'ZC_PROMPT'`。
- `--json -q`:stdout 只有一个 JSON 对象,stderr 不打进度,方便解析。只要答复正文时去掉 `--json`,stdout 就只剩 zcode 的回答。

JSON 字段:

| 字段 | 含义 |
|---|---|
| `ok` | 回合是否成功,与退出码一致 |
| `text` | zcode 的最终答复 |
| `session_id` | 续接用,形如 `sess_...` |
| `model` / `provider` / `reasoning` | 实际用的模型、账号和推理档位 |
| `tools` | zcode 调用过的工具名列表,如 `["Read","Read","Edit","Bash"]` |
| `tokens` | `{input, output}`,拿不到时为 `null` |
| `duration_s` / `cwd` | 耗时(秒)、实际工作目录 |
| `error` | 失败时为 `{code, message}`,成功时为 `null` |

用 `jq -r .text`(或 `python3 -c 'import json,sys; print(json.load(sys.stdin)["text"])'`)取正文。

## 选模式

| mode | 行为 | 适用 |
|---|---|---|
| `plan` | 只读:看代码、回答问题、出方案 | 熟悉陌生代码库、找改动点、review、查 bug 原因 |
| `yolo` | 直接改文件、执行命令,不经确认 | 用户希望 zcode 动手实现或修复 |
| `guarded` | 需要授权的操作会被自动拒绝,因为无头运行时没人能点确认 | 很少用。被拒绝就会失败,失败后改用 `plan` 或 `yolo` |

`yolo` 下 zcode 的子进程不受调用方客户端的权限确认和沙箱约束,比如 Claude Code 对 Bash 的确认管不到它。所以只在用户想让 zcode 改代码时用 `yolo`。用户没要求时,不要让它 commit、push、删目录,或改项目目录之外的东西。

## 选模型

| 模型 | 通常适合 |
|---|---|
| `GLM-5.4` | 难题:跨模块设计、疑难 bug、需要深推理的 review |
| `GLM-5.3` | 一般的实现任务 |
| `GLM-5.3-Flash` | 机械改动、批量重命名、样板代码、快速问答 |

`-m` 选模型,`-r low|high|max` 调推理强度。都不写时用本机默认。用户指定过模型就按用户的来。可用模型以 `zc models` 的输出为准,上表只是常见情况。

## 写好提示词

zcode 看不到你和用户的对话,也看不到你读过的文件,所以每次调用都要自包含:

1. **目标**:要做成什么,一两句说明原因。
2. **范围**:涉及哪些文件、函数、模块,哪些不要动。
3. **约定**:代码风格、要复用的现有工具、不许引入的依赖。
4. **验证**:做完跑什么命令,并要求贴出结果。
5. **回报格式**:比如"最后用不超过 10 行列出改动的文件和测试结果"。限定长度能省你的上下文。

一次只交一个能验证的闭环。大任务先用 `plan` 让 zcode 出改动清单,你来拆分,再逐个用 `yolo` 实现。

```bash
zc -C /abs/path/to/project --mode yolo -m GLM-5.3 --json -q - <<'EOF'
给 src/http/client.ts 的 request() 加重试:只对网络错误和 5xx 重试,最多 3 次,指数退避,从 200ms 起。
复用 src/util/sleep.ts 的 sleep(),不引入新依赖,不改 request() 的签名。
在 test/http/client.test.ts 补 3 个用例:5xx 后成功、4xx 不重试、超过次数后抛出原错误。
完成后运行 npm test -- test/http/client.test.ts。最后用不超过 10 行汇报改动的文件和测试结果。
EOF
```

## 处理结果

- 先看退出码或 `ok`。失败时 `error.message` 给出原因,`text` 里可能还有部分产出。
- `plan` 给的结论是 zcode 的判断,不一定对。关键结论(某个函数在哪、某个 bug 的原因)先自己抽查一两处,再告诉用户或据此动手。
- `yolo` 跑完后自己核实,不要只看它说"已完成":

  ```bash
  git -C /abs/path/to/project status --short
  git -C /abs/path/to/project diff --stat
  ```

  需要时细看 diff、自己再跑一遍测试。向用户汇报时说清 zcode 改了什么、你验证到哪一步。
- 追问或返工时用 `-s <session_id>` 续接同一个会话。zcode 保留上一轮的上下文,不必重新交代:

  ```bash
  zc -C /abs/path/to/project -s sess_xxx --mode yolo --json -q "测试里再补一个超时分支的用例"
  ```

  `-c` 续接该目录最近的一次会话。并行跑多个任务时它可能接错,所以优先用 `-s`。

## 时长、后台与并行

`-t <秒>` 是回合超时:默认 600,范围 10–3600。真实编码任务常要 1–10 分钟,而调用 shell 的工具一般也有自己的超时(Claude Code 的 Bash 默认 2 分钟,最长 10 分钟)。shell 先超时的话,zc 会被终止,zcode 的回合也跟着停,前面的工作就白做了。

- **短任务**,比如一分钟内能答完的 `plan` 问答:前台运行,把 shell 工具的超时设得比 `-t` 长。
- **长任务**,或者你想边等边做别的:放到后台,输出写进一个你记得路径的文件。Claude Code 里写到会话的 scratchpad 目录,并给 Bash 传 `run_in_background: true`,进程结束时会收到通知,不用轮询。

  ```bash
  zc -C /abs/path/to/project --mode yolo -t 1800 --json -q - > /path/to/scratchpad/zc-retry.json <<'EOF'
  ...
  EOF
  ```

  跑完再读结果:`jq '{ok, session_id, error}' /path/to/scratchpad/zc-retry.json`,然后 `jq -r .text ...`。
- **并行**:不同目录,或者互不重叠的任务,可以同时开几个后台 zc,但要注意几点:
  - 同一个会话同一时间只能跑一个回合,第二个会报 `a turn is already running`。并行时每个任务都不带 `-s`,各开一个新会话。
  - 两个 `yolo` 任务同时改同一个工作区会互相覆盖。要么保证它们改的文件不重叠,要么给每个任务一个 `git worktree`。
  - 别开太多,一般 2–4 个。它们共用同一个账号的额度和速率限制。

## 把命令输出交给 zcode

`-` 表示把 stdin 接在提示词后面:

```bash
git -C /abs/path diff | zc -C /abs/path --mode plan -q "review 下面这个 diff,只列真实的 bug 和风险,每条带文件和行号:" -
npm test 2>&1 | tail -150 | zc -C /abs/path --mode yolo -q "修复下面这些失败的测试,改完重新跑 npm test:" -
```

stdin 只有一个,用了管道就不能再用 heredoc,说明只能写在位置参数里。位置参数在双引号里仍会被 shell 展开,里面别放 `$`、反引号和双引号。说明比较复杂时,先把命令输出存成文件,再用 heredoc 写提示词并在里面给出文件路径。

磁盘上已有的文件不需要管道:在提示词里写出路径,zcode 会自己去读,你也不用先把内容读进自己的上下文。

## 退出码与常见错误

| 退出码 | 含义 |
|---|---|
| `0` | 成功 |
| `1` | 任务失败或出错,原因见 stderr 或 `error` |
| `2` | 参数用法错误,zcode 还没启动 |
| `130` / `143` | 被 SIGINT / SIGTERM 中断。zc 会先让 zcode 停下当前回合再退出 |

| 报错 | 处理 |
|---|---|
| `cwd is outside ZCODE_MCP_ALLOWED_ROOTS` | 目录不在白名单内。告诉用户,由用户决定要不要加进去 |
| `model "X" not available` | 换成 `zc models` 里列出的 id |
| `a turn is already running in sess_...` | 这个会话还有回合在跑。等它结束,或者不带 `-s` 新开一个会话 |
| `turn timed out after ...` | 调大 `-t`(shell 工具的超时也一起调大),或者把任务拆小 |
| `no previous session in ...` | 这个目录没有历史会话,去掉 `-c` |
| 启动后长时间没有任何输出 | 可能是 macOS 钥匙串弹窗在等用户点允许。请用户看一眼屏幕 |

其他问题,比如 `provider_not_configured`、`no models available`、Node 版本、TLS、代理,见 `references/troubleshooting.md`。

## MCP 还是 zc

如果客户端里有 zcode 的 MCP 工具(比如 `mcp__zcode__zcode_run`),几分钟内能完成的交互式委派也可以用它。参数有类型,不经过 shell。需要后台运行、并行、管道输入、结果写文件,或者客户端根本没有 MCP 时,用 `zc`。两者底层是同一个引擎,凭据、白名单和模型选择都相同。

## 默认值从哪来

`zc` 的默认值都来自环境变量,常见做法是在包装脚本里预设:`ZCODE_MODEL`、`ZCODE_REASONING`、`ZCODE_MCP_DEFAULT_MODE`、`ZCODE_MCP_ALLOWED_ROOTS`、`ZCODE_MCP_KEYCHAIN_CACHE`。单次调用要改什么,用命令行参数覆盖就行,不要为了一次调用去改用户的包装脚本或 shell 配置。完整参数见 `zc --help`。

## 什么时候别委派

- 一两行的改动,你自己马上就能做完。委派的启动和沟通成本反而更高。
- 任务依赖大量只存在于当前对话里、又很难写成文字的上下文。
- 用户说过要你亲自做,或者没同意让另一个 agent 改这个仓库。这种情况先问用户。
- 提示词里会出现密钥或凭据。别把 secret 写进提示词。
