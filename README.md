# Live Compact × Penro Loop

Google Antigravity 2.0 App、Antigravity IDE 和 `agy` CLI 的原生插件。将较长的
`run_command` 输出保存在本机，在上下文中留下诊断行、退出码和召回指针。
已有对话前缀保持不变。侧栏和全局视图共用内置的 MCP App。

[English](https://github.com/MerkyorLynn/agy-live-compact/blob/main/README.en.md) · v0.1.0 · Node.js 22+

## 安装与检查

安装前请先审查源码和命令权限。使用 Node.js 22 或更高版本，按需运行以下命令。

```sh
npx agy-live-compact install
npx agy-live-compact doctor
npx agy-live-compact stats
npx agy-live-compact uninstall
```

从源码安装时，在仓库根目录运行 `node bin/agy-live-compact.js install`。
其他子命令也可以用同样的方式运行。

默认安装到 `~/.gemini/config/plugins/agy-live-compact/`，不会修改 `config.json`。
也可以将本仓库直接克隆到工作区的 `.agents/plugins/agy-live-compact/`。
Unix 下保留 `bin/run-node.sh` 的执行权限。Windows 使用安装器生成直接调用
`node` 的配置，需要 PATH 中的 Node 和 Windows PowerShell。

所有子命令接受 `--config-dir DIR` 和 `--data-dir DIR`。数据目录请使用独立的
私有目录，放在插件之外。默认优先使用宿主的 `PLUGIN_DATA`，缺失时使用
`~/.gemini/antigravity/plugin_data/agy-live-compact`。在外部终端运行 stats 或 doctor 时，
如果宿主使用了不同目录，请传相同的 `--data-dir`。安装时指定的覆盖路径在两端生效。
重复安装会检查文件。检测到本地修改时拒绝覆盖或卸载。卸载保留数据。

**权限与隐私** 仅在可信工作区启用。PreToolUse 改写命令时显式返回
`decision: "allow"`，可能改变宿主的逐条审批行为。完整输出可能包含密钥。
应保护数据目录，避免同步或共享。仅记录命令名作为索引提示，输出和卡片未经脱敏。
精确的 32 位十六进制 ID 允许跨本机已登记会话读取，知道 ID 的调用方可能读到其他
会话的内容。会话选择器也可显式切换，不能作为访问控制。历史文本一律按数据处理。

## 查看与恢复

从侧栏 “+” 或全局入口打开 **Live Compact**，也可以调用
`live_compact_dashboard({})`。Refresh 更新遥测。点击归档或检查点查看详情。
应用专用的 `live_compact_app_inspect` 直接读取数据。只有主动点击附加按钮才会把
指针放进下一条消息。模型可向 `live_compact_context` 传入以下参数。

| 目的 | 参数 |
| --- | --- |
| 查看第 10 至 50 行 | `{"action":"read","target":"ingress:<id>#L10-L50"}` |
| 续读 | `{"action":"read","target":"ingress:<id>","offset":51,"limit":20,"charOffset":0}` |
| 查找 | `{"action":"find","query":"/error/i"}` 或普通字符串 |
| 保存锚点 | `{"action":"checkpoint","summary":"已通过测试","decisions":["保留接口"],"constraints":["仅离线"],"files":["src/a.js"],"next":["复查"]}` |
| 读取最近锚点或统计 | `{"action":"checkpoint"}` 或 `{"action":"stats"}` |

用卡片中的真实 ID 替换占位符。行号、offset 从 1 开始。长行按 nextLine 与
nextCharOffset 续读，字符位置从 0 开始。单次最多 200 行、12,000 个 UTF-16
代码单元。正则限时 250 ms，每次最多扫描 64 MiB。默认查询所选会话。
锚点可加 `archives` 字符串数组，单条最多 12,000 字节，保留最近 20 条。
检测到新的原生 CHECKPOINT 时，一次性注入最近锚点及最多 12 个归档指针。
只读取转录末尾 256 KiB，若两次调用间写入太多则可能错过事件。

## 成本和边界

缓存命中率取自最近模型步骤的缓存读取量除以输入与缓存读取之和。
450K 是压力参考线。Penro 用模型族相对成本、在线重用间隔和重读概率估计阈值，
默认约 1,100–3,200 tokens。保留卡片后至少净省 250 tokens 才归档。
每 4 字节估算 1 token，面板只累计首次替换的差额，不预测账单或后续缓存命中。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| AGY_LIVE_COMPACT_MIN_TOKENS | 1100 | 归档阈值下限 |
| AGY_LIVE_COMPACT_WARN_TOKENS | 320000 | 每次压缩周期至多提醒一次 |
| AGY_LIVE_COMPACT_USER_BADGE | 1 | 设为 0 关闭仅用户可见的归档提示 |

守护进程、简单内置命令和超长包装参数跳过。macOS 用 zsh，其他 Unix 用 sh，
均以非登录模式（`-c`）运行。包装会缓冲输出，按两个管道的到达顺序合并归档，保留原始字节及
SHA-256。二进制、超过 8 MiB、空间不足或校验失败时直接透传，仍可能受宿主截断。
每会话 256 MiB，按最近使用淘汰，失效指针无法恢复。面板显示最近 100 条归档。
不建议交互式终端或持续输出任务依赖包装器。

开发验证使用 `npm ci`、`npm run build:ui`、`npm test` 和 `npm pack --dry-run`。
安装后的插件无需 node_modules。许可证和贡献说明见 LICENSE、LICENSE-PENRO 与 NOTICE。

## 启动时延

MCP 进程可在私有数据目录建立临时命名管道，不监听网络端口。在提供所需 Bash
内建命令的 Unix 环境中，默认安装的短单行请求可复用该进程。长请求、多行输入、
显式安装路径覆盖、通道繁忙或无服务时仍启动独立 Node。等待响应超时则返回空对象。
冷启动时延包含 shell 与 Node 初始化，不能保证每次都低于 10 ms。
