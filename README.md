# Live Compact × Penro Loop

<p align="center">
  <img src="docs/penro-v121-parity-matrix.png" alt="Live Compact × Penro Loop v1.2.1 跨四仓能力对齐矩阵" width="100%">
</p>

Google Antigravity 2.0 App、Antigravity IDE 和 `agy` CLI 的原生插件。将较长的
`run_command` 输出和已完成的外部 MCP 文本结果保存在本机，留下预览和召回指针。
已有对话前缀保持不变。侧栏和全局视图共用内置的 MCP App。

[English](https://github.com/MerkyorLynn/agy-live-compact/blob/main/README.en.md) · v0.3.2 · Node.js 22+

## v0.3.2

2026-12-31 · 感谢 @ercha 报告 [#6](https://github.com/MerkyorLynn/agy-live-compact/issues/6)。

- `live_compact_context` 按序列化后的 UTF-8 字节数分页。`read` 每页最多 7.5 KB（可选的 `hit` 另计），`find` 最多 8 KB，均低于桌面端约 10 KB 的 MCP 内联上限。报告中约 41.6% 的 `read` 召回曾被二次截断（“套娃”），现在可省去额外的 `read_file` 调用。
- Windows 在 `tmpdir()` 中按目录加锁，串行初始化 ACL。`editSession()` 在单次更新内复用 `checkedDirs`，修复 Node 24 并发更新会话时的偶发失败。

### Antigravity 桌面应用与 CLI（`agy`）

`agy` 不会在 10 KB 处截断 `run_command`。桌面应用会把超过约 10 KB（约 2,580 tokens）的输出写入磁盘，只在对话里保留开头。
因此，桌面端的 `savedTokens` 统计的是未写入对话的原始输出量。对这类长输出，归档后约 315 tokens 的诊断卡取代约 2,580 tokens 的内联预览，还可用正则 `find` 和 `checkpoint` 锚点回查。
若希望小于 10 KB 的命令输出尽量保留在对话中，可设置 `AGY_LIVE_COMPACT_MIN_TOKENS=2600`。该阈值按估算的 token 数生效。

## v0.3.1

Windows 上多个进程同时初始化数据目录或 `sessions` 时，权限检查遇到冲突会最多重试 5 次。
每次重试先检查已有权限，其他进程已完成授权时无需重复写入。目录被替换时立即停止。

## v0.3.0

预警和 L1 归档共用同一个窗口上限。若插件设置为 500K、宿主上限为 200K、制动余量为 12K，
两者都以 188K 为触发线。归档会计入即将返回的输出，因此可在下一次模型调用前生效。
按照 Penro Loop v1.2.1 的规则，`latest` 跨轮累计归档未命中次数。
侧栏显示 `AGY_LIVE_COMPACT_BILLING_MODE` 生效后的计费模式。

## 原生 1M 实测基准 · v0.3.2 · `Gemini Helium xhigh`（306/306 轮完赛）

Antigravity CLI（官方订阅追加只读通道）· `gemini-helium-xhigh` · **原生 1M 上下文窗口**（`override=984K`，对齐 `arXiv:2612.27532` §4.2 表 3）。Stock 原版与 `v0.3.2` 各自完整跑完 `React-8` 连续 8 阶段全栈迁移与 `LongDS-145` 单会话 4 项目 145 轮（由独立裁判 `Kimi K3.2 Flash` 同口径终判），完整数据见 [`docs/benchmark-agy-v032-helium-1m.json`](docs/benchmark-agy-v032-helium-1m.json)：

- **全集未缓存暴降 `−22.4%` + 提速 `70.3` 分钟（`−32.3%`）**：双赛道未缓存计费输入从 `4,196.6K` 降至 **`3,256.5K`（净省 `940.1K`）**，全集 KV 缓存命中率 **`98.43% (+0.51 pp)`** 双轨均超原版；端到端总耗时从 `13,049.0s` 降至 **`8,833.5s`**。
- **`React-8 SWE` 彻底消除原生压缩（`1 → 0`）+ 未缓存暴降 `−54.1%` + 提速 `94.7` 分钟（`−64.7%`）**：单轨总输入 `−3.6%`（`75.75M → 73.04M`）、未缓存 **`1,946.0K → 892.8K`**、峰值压降 **`−23.5K`**、KV 飙升至 **`98.78% (+1.35 pp)`**；`S1–S7` 全线稳定在 **`98.1%–99.5%`（均分 `98.78%`）**（`S8` 单阶出现路由回归拉低 8 阶均分至 `88.25%`，详见图表透明说明）。
- **`LongDS-145` 强势回升至 `102/145` + 原生压缩推迟 `+33` 轮**：`v0.3.2` 落地 `#6` MCP `7.5 KB` 有界回读后，`LongDS-145` 较 `v0.3.0`（`88/145`）大幅回升 **`+14 题`** 齐平原版（`105/145`，终盘 `movies 22→25` 反超原版），全程仅归档 `5` 份超长输出且 **`5/5` 100% 精准召回**，原生压缩从 **T81 推迟 `+33` 轮至 T114**。

![AGY Live Compact v0.3.2 原生 1M 论文 §4.2 基准全量实测](docs/benchmark-agy-v032-helium-1m.png)

<details>
<summary>历史版本基准归档：v0.2.2 原生 1M 双赛道全胜（100/145 &amp; 99.23%，总输入 −23.3%）、v0.2.4 275K 强压窗逆转（108/145，反超原版 +8 题）、v0.2.1 前后端 12 题（−57.7% 输入）&amp; 论文 §4.1（206/206）</summary>

### v0.2.2 · 原生 1M 实测基准 · 306/306 轮完赛（双赛道全胜）

Antigravity CLI · `gemini-4-neon-xhigh` · **原生 1M 上下文窗口**（`arXiv:2612.27532` §4.2 表 3）。原版和 v0.2.2 各自完成了 `LongDS-145` 单会话 145 轮和 `React-8` 连续 8 个阶段，合计 306 轮。`LongDS-145` 由 `GLM-5.3 Flash temp=0` 按官方 XML 规则评分，`React-8` 由 Playwright 和 Vitest 验证。

- **`LongDS-145` 准确率** 从 `97/145 (66.90%)` 提升至 `100/145 (68.97%, +2.07 pp)`，其中 `food` 从 `13/33` 提升至 `23/33`。
- **`React-8` 连续均分** 从 `98.43%` 提升至 `99.23% (+0.80 pp)`。S1–S7 均为 `99.52%`，S8 从 `95.98%` 提升至 `97.14% (+1.16 pp)`。
- **总输入直降 23.3% / 未缓存 −25.0%，端到端快 45 分钟**。总输入 `337.54M → 258.94M (-23.29%，净省 7,860 万 Token)`，未缓存计费输入 `7.47M → 5.60M (-25.04%)`，输出 `-9.30%`。KV 缓存命中率为 `97.84%`（React-8 `+0.56 pp`），原生检查点 `170 → 99 (-41.8%)`，总耗时缩短 `2,696 秒 (-12.75%)`。

![AGY Live Compact v0.2.2 原生 1M 论文 §4.2 基准全量实测](docs/benchmark-agy-v022-paper-1m.png)

### v0.2.4 · 275K 强压窗 LongDS-145 逆转实测（arXiv:2612.27532 · `gemini-4-neon-xhigh` · 三臂 435 轮完赛）

Antigravity CLI · `gemini-4-neon-xhigh` · `AGY_CLI_AUTO_COMPACT_OVERRIDE=258K` 强压窗（单会话 4 项目连续 145 轮，由独立零温裁判 `GLM-5.3 Flash temp=0` 官方 XML 终判）：

- **准确率大逆转反超原版**：**`90/145 (v0.2.2) → 108/145 (74.48%)`**，反超同窗 Stock 原版 **`100/145 (+8 题 / +5.52 pp)`**、暴涨超 `v0.2.2` **`+18 题 (+12.41 pp)`**，甚至高过原生 1M 满血 Stock (`97/145`) 与 `v0.2.2` (`100/145`)！后半程长程记忆彻底打穿：**`earthquakes 35/36 (97.2%, +16 题)`**、**`movies 28/34 (+4 vs 原版 / +12 vs v0.2.2)`**。
- **核心架构机制全面激活（真实会话账本直读）**：预压缩结构化锚点 **`0 → 15 枚（15/15 100% 在原生压缩前落盘）`**、L1 入站归档精准克制 **`77 → 22 份 (-71.4%)`**、按行精准召回 **`0 → 15 次（68.2% 命中率）`**、精准锁定 `258,000` ceiling；较 `v0.2.2` 未缓存计费输入 **`-22.6%` (`5.80M → 4.49M`)**、总输入 **`-11.8%`**、墙钟提速 **62.6 分钟**、KV 命中 **`96.30%`**（持平原版 `96.32%`）。

![AGY Live Compact v0.2.4 275K 强压窗 LongDS-145 逆转实测](docs/benchmark-agy-v024-275k-longds145.png)

### v0.2.2 论文 §4.2 双轨长程基准（原生 1M &amp; 275K 强压对照 · 612/612 完赛）

Antigravity CLI · `gemini-4-neon-xhigh`，覆盖 **原生 1M 窗口（306/306）** 与 **275K 强压对照（`override 258K`，306/306）** 双轨全量配对审计：

![AGY Live Compact v0.2.2 原生 1M 与 275K 双轨论文对齐长程基准实测对比](docs/benchmark-agy-v022-paper-1m-275k.png)

### v0.2.1 实测基准（前后端 12 题成对 24 跑）

Google Antigravity CLI `1.6.4` · `gemini-helium-high`（官方订阅通道），6 题八轮后端马拉松（276 项）+ 6 题 WebUniverse 前端（126 项），共 24 场全量审计对局：

- **成功率**：通过 **`401/402`（`99.75%`，较原版 `400/402` `+1` 项）**，后端 **`6/6 · 276/276` 100% 满分**，前端 `125/126`（`09595` 反超）。
- **Token 削减**：总输入 **`55.73M → 23.59M（-57.66%，省 3,213 万）`**；未缓存计费输入 **`3.32M → 1.71M（-48.34%`**，后端 **`-55.13%`**）；步均上下文 **`160.6K → 67.6K（-57.9%）`**，重负载后端峰值最高压降 **`-78.4%`**。
- **缓存与耗时**：KV 缓存命中率 **`92.74%`**（后端 **`93.65%`**），累计 `265` 次归档、`127` 次精准召回、`0` 次原生检查点；主机并发负载回落后 `5-restore` / `6-grid` / `06972` 单题均比原版快 **`10%–19%`**。

![AGY Live Compact v0.2.1 前后端 12 题成对实测对比](docs/benchmark-agy-v021-fe-be.png)

### v0.2.1 论文 §4.1 长程基准（206/206 完赛）

Antigravity CLI `1.6.4` · `gemini-4-neon-xhigh`（官方订阅追加只读通道），LongDS-Bench v1.1 Lite（3 域 94 轮连续分析）+ Multi-step SWE（`css-layout` 5 阶段 + `react-19` 4 阶段），共 206 场全量官方复核对局：

- **成功率全面反超**：全集 103 题 **`64/103 (62.14%) → 77/103 (74.76%, +12.62 pp / +13 题)`**——LongDS **`64/94 → 75/94 (+11.70 pp)`**（Kaggle `18 → 25/30`、Netflix `22 → 27/34`）；Multi-step SWE **`0/9 → 2/9 (+22.22 pp)`**（`css` 率先在 S2 `86/86`、S3 `25/25` 拿下双满分破零）。
- **Token 与峰值**：LongDS 94 轮总输入 **`56.03M → 49.12M (-12.34%)`**、未缓存输入 **`1.44M → 1.20M (-16.76%)`**、全集 KV 缓存命中率 **`96.74% → 96.85% (+0.11 pp)`**。

![AGY Live Compact v0.2.1 论文对齐长程基准实测对比](docs/benchmark-agy-v021-paper-swe-longds.png)

</details>

### 命令输出与恢复

JSON 和 NDJSON 预览保留原始数字、转义和重复键。搜索会列出同一行的多处匹配，
点击结果可直达命中列。`read` 可附带 `query`，在保留当前分页的同时返回命中片段。
失败或服务端身份不符的 MCP 结果保留原文。认证命令跳过包装和文件重读统计。
Windows 可复用已验证的私有目录，升级中断后可验证旧版本并恢复数据目录绑定。

命令默认继承标准输入。设置 `AGY_LIVE_COMPACT_STDIN_IGNORE=1` 可让脚本立即读到 EOF，
设置 `AGY_LIVE_COMPACT_STREAM_AFTER_MS=2000` 可在两秒后开始实时输出。
开始实时输出后不再生成归档卡片。`AGY_LIVE_COMPACT_CLOSE_GRACE_MS` 控制命令退出后
等待剩余输出的时间，默认 750 毫秒，最长 3,000 毫秒，每条管道最多再读取 256 KiB。

## 安装与检查 v0.3.2

安装前请先审查源码和命令权限。使用 Node.js 22 或更高版本，按需运行以下命令。

```sh
npx agy-live-compact install
npx agy-live-compact doctor
npx agy-live-compact stats
npx agy-live-compact preset experimental
npx agy-live-compact freeze
npx agy-live-compact unfreeze
npx agy-live-compact uninstall
```

从源码安装时，在仓库根目录运行 `node bin/agy-live-compact.js install`。
其他子命令也可以用同样的方式运行。

默认安装到 Antigravity 的用户插件目录，不会修改 `config.json`。
也可以将本仓库直接克隆到工作区的 `.agents/plugins/agy-live-compact/`。
Unix 下保留 `bin/run-node.sh` 的执行权限。Windows 使用安装器生成直接调用
`node` 的配置，需要 PATH 中的 Node 和 Windows PowerShell。

所有子命令接受 `--config-dir DIR` 和 `--data-dir DIR`。数据目录请使用独立的
私有目录，放在插件之外。默认优先使用宿主的 `PLUGIN_DATA`，缺失时使用
宿主的默认用户插件数据目录。在外部终端运行 stats 或 doctor 时，
如果宿主使用了不同目录，请传相同的 `--data-dir`。安装时指定的覆盖路径在两端生效。
再次运行 `install` 可校验并升级未修改的 v0.2.3、v0.2.4、v0.2.5 或 v0.3.0，保留原数据目录。检测到本地修改时拒绝覆盖或卸载。卸载保留数据。

**权限与隐私** 仅在可信工作区启用。PreToolUse 改写命令时显式返回
`decision: "allow"`，可能改变宿主的逐条审批行为。完整输出可能包含密钥。
应保护数据目录，避免同步或共享。仅记录命令名作为索引提示，输出和卡片未经脱敏。
精确的 32 位十六进制 ID 允许跨本机已登记会话读取，知道 ID 的调用方可能读到其他
会话的内容。会话选择器也可显式切换，不能作为访问控制。历史文本一律按数据处理。

## 会话控制

在 **Live Compact** 侧栏选择会话后，点击 **Disable** 可暂停该会话的命令包装、
自动归档、提醒和原生压缩后的自动恢复。**Enable** 恢复原有策略，保留此前的冻结设置。
停用期间仍可手动读取已有归档和检查点、搜索内容、查看统计。

面板还可以切换 Preset 或点击 Freeze / Resume。
面板直接调用应用专用的 `live_compact_app_inspect`，无需模型生成消息。
冻结会暂停新命令包装、归档和预警。已有卡片、检查点与原生压缩后的恢复仍可用。
命令行 `preset` 不带参数时默认显示活动会话的设置。可通过
`ANTIGRAVITY_CONVERSATION_ID` 指定会话。其他会话已有数据或设置时，命令行修改操作必须指定会话。

显式设置的会话预设优先。否则，每次钩子调用依次读取 `AGY_LIVE_COMPACT_PRESET`、`PENRO_PRESET` 和默认值 `latest`。

**从 v0.2.3 升级到 v0.2.4。** v0.2.3 只保存生效的预设，没有记录 `presetSource`，
因此无法区分默认的 `latest` 和用户主动选择的 `latest`。为保留用户选择，v0.2.4 将旧版已保存的预设
视为会话设置（`presetSource: "session"`），可通过侧栏、命令行或 `configure` 修改。
未保存预设的会话跟随钩子环境（`presetSource: "environment"`），直到用户显式选择预设，包括 `latest`。

`vnext` 等同于 `latest`。`paper-v1` 使用论文版折叠估计。`experimental` 根据原生压缩
间隔估算输出驻留步数，保留最近 256 个待结算归档试验，迟到的重读按剩余权重计入。
该预设每轮最多计一次历史回查反馈，安静轮次会让重用间隔逐步回归基线。

| 行为维度 | `latest`（默认 / `vnext`） | `paper-v1`（论文冻结基线） | `experimental`（可选实验） |
| --- | --- | --- | --- |
| 归档与文件重读识别 | 识别 `read_file` / `view_file` / `grep_search` 与 Shell 读取操作数，过滤报错调用与非读命令（支持 Windows 盘符/UNC 与 POSIX 转义） | 论文版有界估计器 | 同 `latest` |
| 宽泛检索（`find`） | 默认上限 20 条匹配并附带 `narrowingHint` 续读提示 | 默认返回前 20 条（无附加提示） | 同 `latest` |
| 归档回访反馈 | 跨轮累计归档未命中次数，保留制动效果 | 累计比率，安静轮次不衰减 | 每轮及每次压缩已完成的工作时，未命中计数乘以 0.9。没有回查的轮次中 `τ` 逐步回归基线 |
| 输出过期与驻留步数 | 主线复用周期 `τ` 与轮次过期 | 主线复用周期 `τ` 与轮次过期 | 按原生压缩间隔估算驻留步数，维护 256 条跨轮滑动窗口 |
| 宿主历史边界（Tier 3） | Antigravity 默认订阅 Hook 为 append-only（不改写前序 `messages[]`）；大输出入站卸载、动态 `p90` 刹车预警与原生压缩后 `<penro_directory>` 恢复全量生效 | 同左 | 同左 |

## 查看与恢复

从侧栏 “+” 或全局入口打开 **Live Compact**，也可以调用
`live_compact_dashboard({})`。Refresh 更新遥测。点击归档或检查点查看详情。
应用专用的 `live_compact_app_inspect` 直接读取数据。只有主动点击附加按钮才会把
指针放进下一条消息。模型可向 `live_compact_context` 传入以下参数。
请在调用时附上当前 `<live_compact_notice>` 或 `<penro_directory>` 中的准确 `conversationId`。
如果其他会话已有数据或设置，未指定目标的搜索、保存或读取最新锚点及会话控制都需要明确指定会话 ID。
会话闲置多久都不会自动消除歧义。
完整的 `checkpoint:<id>` 和 `ingress:<id>` 可以定位到记录所属的会话。

| 目的 | 参数 |
| --- | --- |
| 查看第 10 至 50 行 | `{"action":"read","target":"ingress:<id>#L10-L50"}` |
| 读取可逆 JSON 视图 | `{"action":"read","target":"ingress:<id>","readable":true}` |
| 配置当前会话 | `{"action":"configure","preset":"latest","frozen":false}` |
| 停用或启用当前会话 | `{"action":"disable"}` 或 `{"action":"enable"}` |
| 续读 | `{"action":"read","target":"ingress:<id>","offset":51,"limit":20,"charOffset":0}` |
| 查找 | `{"action":"find","query":"/error/i"}` 或普通字符串 |
| 保存锚点 | `{"action":"checkpoint","summary":"已通过测试","decisions":["保留接口"],"constraints":["仅离线"],"files":["src/a.js"],"next":["复查"]}` |
| 读取最近锚点或统计 | `{"action":"checkpoint"}` 或 `{"action":"stats"}` |

用卡片中的真实 ID 替换占位符。行号、offset 从 1 开始。长行按 nextLine 与
nextCharOffset 续读，字符位置从 0 开始。默认读取 120 行，显式指定范围或 limit
时最多请求 400 行。每页 JSON 上限为 7,500 字节（不含可选的 `hit`），字符位置按 UTF-16 代码单元计。
正则限时 250 ms，每次最多扫描 64 MiB。默认查询所选会话。
锚点可加 `archives` 字符串数组，单条最多 12,000 字节，保留最近 20 条。
检测到新的原生 CHECKPOINT 时，一次性注入最近锚点及最多 12 个归档指针。
每次扫描只读取一次转录末尾最多 256 KiB，文件替换后也遵守这个上限。
如果检查点前的模型用量记录已移出读取范围，插件会丢弃该次校准，改用配置的上限或模型估计值。
默认读取原文。`readable` 视图中的 `@@json-layout` 保存原始空白，`@@continued`
分段显示长行。按视图行号翻页，完整视图可用 `recoverBody` 还原。
`find` 默认返回 20 条原文匹配，最多请求 200 条，每页 JSON 最多 8,000 字节。
在 latest 和 experimental 下，达到默认的 20 条或因字节上限截页时，会附带 `narrowingHint` 提示下一页的 offset。

同一用户轮内，分页读取或多次搜索命中同一归档只计一次回查。使用完整的 ingress 指针时，
即使活跃会话切换，回查也会计入归档所属会话。显式指定其他读取会话且该会话可写时，它也会收到
本轮反馈，原始归档的重读结果只在所属会话结算。每轮最多记录
256 个不同来源，包含已保存的检查点。目录和索引浏览、查找失败、搜索无结果均不计入反馈。

## 成本和边界

宿主上限优先采用 `AGY_CLI_AUTO_COMPACT_OVERRIDE`。未设置或无效时，采用最近一次原生检查点前
最后一条有效的模型用量记录。`AGY_LIVE_COMPACT_CEILING` 可以调低这个上限。
没有经验证的宿主上限时，使用插件指定值，未指定则按模型估算。
环境变量下限为 32,000 tokens，支持十进制缩写，例如 `258K`（258,000）或 `1M`（1,000,000）。
自动校准要求检查点前最后一条模型记录有明确的模型标识，且有效用量至少为 100,000 tokens。
切换模型或后续用量超过估计值时，该估计立即失效。原生压缩后或 256 KiB 尾部扫描出现缺口时，
收到新的模型用量记录才恢复压力判断。面板显示钩子记录的会话策略。

模型名带有 `[1m]` 或 `[200k]` 等窗口后缀时，初始上限取标注值的 80%，最低为 32K。
没有后缀时按模型系列取值。

| 模型系列 | 初始上限 |
| --- | ---: |
| DeepSeek、GPT-4o | 108K |
| Claude、未知模型、空值或 `auto` | 170K |
| GPT-5、GPT-6、GPT-4.1、o3、o4 | 240K |
| Gemini 全系列 | 450K |

当最新有效用量超过初始估计的 90% 时，插件按 75% 的目标占用率上调估计值，通常最高为 450K，
1M 档最高为 800K。这个调整只适用于模型估计值。切换模型或出现原生检查点之前，
插件保留已上调的最高估计值。带 `[1m]` 后缀的模型（包括 `auto[1m]`）直接从 800K 起算。

上下文占用低于有效窗口上限的 65% 时，成功执行的定向只读命令
（`cat`、`sed`、`nl`、`head`、`tail`、`jq`、`awk`、`grep`、`rg`）
可直接保留不超过 12,000 字节的输出。混合命令和执行失败的读取仍按常规策略判断。

缓存命中率取自最近模型步骤的缓存读取量除以输入与缓存读取之和。
Penro Loop v1.2.1 根据模型费率、上下文长度、重用间隔 τ 与重读概率 offload_q
计算归档阈值，再按实际预览成本判断。在 `latest` 和 `experimental` 下，两次判断都计入回查片段与预览卡片共同驻留的缓存成本。`paper-v1` 保持原始公式。
占用低于 65% 时，`latest` 和 `experimental` 的阈值下限均包括 650 tokens 预览、1,000 tokens 目标节省量
及预计回查量（`offload_q × 1,000`，四舍五入）。在 `latest` 下，若当前上下文加上即将进入的
Shell 或外部 MCP 输出达到窗口上限减去制动余量，即使常规成本判断建议保留原文，
也可在宿主压缩前提前归档大输出。归档仍须超过大小下限，且至少净省 250 tokens。

费率依次表示输入、缓存读取和输出。`gpt-6.3-astra` 使用 `[8, 0.4, 40]`，
`gpt-` 通用费率为 `[10, 1, 50]`，缓存读取为输入的 10%。
没有精确费率或系列匹配的云模型采用 `[1, 0.05, 5]`，缓存读取占 5%。
若输入收费而缓存读取费率为零，则按模型对应比例估算，未知时采用 5%。

`auto` 根据本地服务商或端点识别 `local`，全零费率卡按 `flat` 处理。
经本地代理访问按量计费的云服务时，可设置 `metered`。若宿主仅提供模型名，
可显式选择 `local` 或 `flat`。这两种模式使用相对计算权重 `[10, 1, 25]`，
不采用云端 200K 和 272K 的价格分界。L1 仍可归档新进入的大输出，降低 KV 显存占用和首字延迟。
统计中的 `billingRegime` 显示 `local`、`flat`、`known_cloud` 或 `unlisted_cloud`。

默认预警线为有效窗口上限减去制动余量。轮内也可触发提醒，每个原生压缩周期最多一次。
归档数量提示只在新一轮开始时显示。自定义预警线最低为窗口的 72%，最高为默认预警线。
小窗口优先保证 72% 下限。最近 20 次正增长各自限幅到 12,000 tokens，
用两倍 p90 与窗口最大值中的较大者加 400，再限制到 12,000–24,000，且不超过窗口上限的 35%。
面板显示当前 p90、余量与预警线。读取文件和搜索会在调用成功后更新重用统计。

外部 MCP 工具仅在 PostToolUse 时读取同目录的 `transcript_full.jsonl`。
只接受匹配 stepIdx 的完整成功文本，跳过本插件自身、错误、混合媒体和未落盘结果，
不轮询。JSON 和 NDJSON 卡片提供结构预览，原始数据保存在 Shadow Vault。
每 4 字节估算 1 token，面板只累计首次替换的差额，不预测账单或后续缓存命中。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| AGY_LIVE_COMPACT_CEILING | 自动 | 指定窗口上限，受已验证的宿主上限约束 |
| AGY_LIVE_COMPACT_BILLING_MODE | auto | 可选 `auto`、`metered`、`local` 或 `flat` |
| AGY_LIVE_COMPACT_MIN_TOKENS | 1300 | 归档的绝对下限，接近压缩时也生效 |
| AGY_LIVE_COMPACT_WARN_TOKENS | 动态 | 每次压缩周期至多提醒一次 |
| AGY_LIVE_COMPACT_USER_BADGE | 1 | 设为 0 关闭仅用户可见的归档提示 |
| AGY_LIVE_COMPACT_SKIP_COMMANDS | 空 | 额外跳过包装的可执行文件名，用逗号、分号或空白字符分隔（如 `glab,linear`） |

为保留宿主凭证注入和插件启动脚本的校验，只要命令链或管道中任一环节调用
`gh`（含 `gh.cmd`）、`gdrive`、`gdocs`、`gsheets`、`gslides`、`gmail`、`gcalendar`、
`gcal`、`gworkspace`、`gws` 或 `agy`，`PreToolUse` 就会原样放行整条命令。
设置 `AGY_ACCOUNT` 或运行宿主插件目录下的脚本时也会跳过包装。
匹配时只看文件名，忽略大小写和 `.exe`、`.cmd`、`.bat`、`.ps1`、`.com` 后缀。
请在启动 Antigravity 前通过宿主环境变量补充命令名。钩子只检查命令文本，无法解析别名或动态拼接的命令名。

守护进程、简单命令和超长包装参数也会跳过。包装后的命令在 Windows 上使用 Windows PowerShell，
在 macOS 上使用 zsh，其他 Unix 系统使用 sh（均以非登录模式 `-c` 运行）。
包装器缓冲输出，按两个管道的到达顺序合并归档，保留原始字节及
SHA-256。二进制、超过 8 MiB、空间不足或校验失败时直接透传，仍可能受宿主截断。
每会话 256 MiB，按最近使用淘汰，失效指针无法恢复。面板显示最近 100 条归档。
不建议交互式终端或持续输出任务依赖包装器。

开发验证使用 `npm ci`、`npm run build:ui`、`npm test` 和 `npm pack --dry-run`。
安装后的插件无需 node_modules。许可证和贡献说明见 LICENSE、LICENSE-PENRO 与 NOTICE。

## 启动时延

MCP 进程可在私有数据目录建立临时命名管道，不监听网络端口。在提供所需 Bash
内建命令的 Unix 环境中，默认安装的短单行请求可复用该进程。长请求、多行输入、
显式安装路径覆盖、通道繁忙或无服务时仍启动独立 Node。每次请求都携带调用方的策略设置。
等待响应超时后，独立进程可以补发未确认的检查点提醒，不会重放工具结果。
冷启动时延包含 shell 与 Node 初始化，不能保证每次都低于 10 ms。
