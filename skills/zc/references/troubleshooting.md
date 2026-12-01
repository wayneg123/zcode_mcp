# zc 排障

先跑 `zc check`,看 `binary`、`credentials`、`models`、`status` 这几行,再按下表对症处理。要看详细日志,加 `-v`(或设 `ZCODE_MCP_DEBUG=1`),stderr 会输出 `[zc]` 开头的调试信息。

| 症状 | 原因 | 处理 |
|---|---|---|
| `command not found: zc` | 没装 CLI | 运行仓库里的 `bash skill/scripts/setup.sh --no-register`。它会把 `zc` 装到 `~/.local/bin`(或 `$ZC_BIN_DIR`),这个目录要在 `PATH` 里 |
| `zcode CLI not found at ...` | 没装 ZCode 桌面版,或者装在非默认位置 | 安装桌面版,或者把 `ZCODE_BIN` 设为 App 包内 `glm/zcode.cjs` 的绝对路径 |
| `zcode 0.17+ requires Node >= 24`,或者 `app-server exited` 且日志里有 `sql_failed` | zcode 子进程需要 Node ≥ 24 | 运行 `setup.sh`(会装便携 Node 24 到 `~/.zcode-mcp/runtime/`),或者设 `ZCODE_NODE_BIN` |
| `no models available` | 桌面版从未登录 | 打开 ZCode 桌面版登录一次 |
| `provider_not_configured` / `missing an API key` | 读 zcode 4.x 凭据时,钥匙串授权被拒绝或超时 | 重试一次,并在弹窗里点"允许"。想以后都不弹,由用户设置 `ZCODE_MCP_KEYCHAIN_CACHE`(取值和代价见仓库 README 的 FAQ) |
| 启动后卡住、没有任何输出 | 钥匙串弹窗在等用户确认 | 请用户看一眼屏幕。弹窗最多等 120 秒 |
| `provider_not_found` | 桌面版换过账号或者升级过 | 重试;还不行就把 `ZCODE_PROVIDER` 设为实际的 provider id(`zc check` 里 `preferred_provider` 那一行) |
| `MODEL_TLS_VALIDATION_FAILED` | Node 自带的 CA 缺少证书链 | 确认 `~/.zcode-mcp-system-roots.pem` 存在且不为空,或者用 `NODE_EXTRA_CA_CERTS` 指向自备的证书包 |
| 连接超时 | Node 默认不走系统代理 | zc 会自动沿用 macOS 系统代理。自定义代理设 `HTTPS_PROXY` |
| `interaction denied` | 非 `yolo` 模式下的权限请求被自动拒绝 | 只读任务用 `plan`,要改代码用 `yolo` |
| `invalid session_id` / resume 失败 | id 格式不对,或者会话已被清理 | 用 `zc sessions -C <dir>` 列出的 id,或者不带 `-s` 新开会话 |
| 退出码 `143` 且任务没做完 | 调用方 shell 工具的超时先到,zc 被终止 | 调大 shell 工具的超时,或者改成后台运行(见 SKILL.md 的"时长、后台与并行") |

仍然解决不了:在仓库目录运行 `node scripts/e2e.mjs`(需要桌面版已登录)复现,再对照仓库的 `skill/references/troubleshooting.md`。
