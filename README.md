# dsh-onebot

> **[English](README.en.md) | 中文**

给 DeepSeek Harness 加上 QQ 通道的 OneBot 11 插件。A OneBot 11 plugin that adds a QQ channel to dsh.

本插件把 dsh 变成一个 QQ 机器人（**OneBot 11 协议**，兼容 NapCat / Lagrange / LLOneBot / go-cqhttp；
0.9.12 起新增兼容 [SnowLuma](https://github.com/SnowLuma/SnowLuma) 协议端——forward 模式对接其 `wsServers`（Bearer 头或 `?access_token=`，零改动兼容），reverse 模式服务端同时接受 Bearer 头与 `?access_token=` query 鉴权），
与 [dsh-vision](https://github.com/dsh-external/dsh-vision) 同款的外部插件形态：**零 Python、纯 TS、
原生 Cordis 插件**，挂载进 dsh 宿主进程，不改任何核心代码。

```
用户(QQ) ←→ NapCat ←→ dsh-onebot 插件 ←→ dsh Agent（每个会话一个）
                        ├─ 反向 WS 服务器 / 正向 WS 客户端（自动重连）
                        ├─ 入站：CQ 解析、图片下载、语音转写(STT)、引用/合并转发展开
                        └─ 出站：单条/t2i 卡片发送、Markdown 剥离、[[qq_forward]]、图片/语音/视频/文件工具
```

## 架构

![dsh-onebot QQ 通道架构](docs/dsh-onebot-architecture.png)

> 可交互版本（暗/亮主题切换 + 引导视图）：[docs/dsh-onebot-architecture.html](docs/dsh-onebot-architecture.html)；矢量版：[docs/dsh-onebot-architecture.svg](docs/dsh-onebot-architecture.svg)。

## 功能

| 类别 | 能力 |
|---|---|
| 连接 | 反向 WS（NapCat ws-reverse 拨入，默认端口 8643）或正向 WS（拨出，默认 ws://127.0.0.1:3001）；断线自动重连（2s→60s 退避） |
| 入站 | 私聊/群聊、段数组优先解析（CQ 字符串回退）、CQ 反转义、@/回复触发检测（fail-closed；回复仅认机器人自己的消息；引用归属与当前聊天不一致时拒绝展开/唤醒，0.13.0 起）、图片四路解析（url/base64/file/hash）、大图自动压缩（长边 ≤`inboundImageMaxPx`，GIF 不压）、文件段双通道接收（CDN 直链 get_private_file_url + get_file base64/url 回退）、表情 id→emoji/卡片/戳一戳段类型、引用消息自动取原文（get_msg）、合并转发自动展开（get_forward_msg）、群聊 @ 表情回执（`reactionOnMention`：被显式 @ 后回合启动时给该消息贴表情回执，仅 NapCat/SnowLuma）、JSON 卡片提取 B 站 BV 号（渲染文本缺 BV 时补 `BV=…`）与 `markdown` 消息段按文本解析进上下文（0.13.0 起） |
| 语音 | ffmpeg 转 16kHz WAV + whisper 转写（openai-whisper / whisper.cpp / 自定义命令；或 `dsh` 引擎交给宿主 speechToText 服务，见 `sttEngine`）；**非阻塞**：语音消息先以 [语音] 占位进入回合（不阻塞回复），转写完成后以「（语音转写：…）」补递（默认超时 60s）；转写失败/超时保留 [语音] 占位 |
| 文字图 | t2i 卡片渲染器（@napi-rs/canvas）：标题/粗斜体/删除线/引用/列表/代码块/表格/行内 code 胶囊/彩色 emoji/中文标点禁则；与 Hermes 原版同款数值（800px/26px/禁则集合/右缘 790） |
| 出站 | 正文 ≤ `textImageThreshold`（默认 150）字符单条发送、**超过阈值渲染 t2i 文字图卡片**（AstrBot 风格：标题/引用/列表/表格/代码块/彩色 emoji；渲染失败、PNG 超 `outboundImageMaxBytes` 或 `<=0` 禁用卡片时回退单条纯文本）、Markdown 剥离为 QQ 纯文本、[[qq_forward]] 合并转发（群/私聊）、**实时中间消息**（interimMessages：每条中间文本立即发出、实时可见；各自在 `interimRecallMs`（默认 90s）后自动单独撤回；回合结束时先把整轮中间消息渲染成一张 **t2i 小结卡**、立即撤回仍在屏幕上的原文、再发送最终回复——不用回合末合并转发，避免长回合「原文超 2 分钟撤不回+转发卡重复」；`interimRecall: false` 时降级为只发不撤（无小结卡、不撤回））、**宿主「计划书/提问卡」自动中继**（模型调用 exit_plan_mode 时把计划全文发到 QQ；**ask_user_question QQ 桥接**（0.9.11）：问题渲染成 QQ 选项卡、群友回复选项/`答:`/`跳过` 即回传答案，等待期内即时结算，300s 未答转 pending 后仍可回答，见「群聊权限分档与 ask_user_question 桥接」）、正在输入提示（set_input_status，仅私聊） |
| 命令 | 斜杠命令（默认仅管理员；`/help` 群友可见成员视图）：`/new` 开新会话、`/stop` 停止生成、`/steer <补充内容>` 向运行中的任务补充指令（无运行任务时回用法提示；详见下方命令表与 `newMessagePolicy` 配置）、`/model` 查看或切换当前会话模型（`--default` 修改部署默认；无参输出两级序号列表，回复序号选 provider → 再回复序号选模型）、`/workspace` 查看或切换工作区（无参编号列表，回复序号即选）、`/preset` 查看或切换 agent 预设（无参编号列表，回复序号即选）、`/session` 查看可切回历史会话并按序号切回（`/new`、`/workspace`、`/preset` 切换下来的旧会话进列表，可来回切，历史上下文恢复）、`/status` 会话全景、`/doctor [export [参考号]|test]`（别名 `/healthcheck`）运行体检（export [参考号] 导出脱敏诊断包 qq-diagnostics-*.zip，文件名含触发参考号；`test` 一键自测收发链路）、`/retry` 重跑上一条、`/id` 会话标识、`/ver` 版本、`/ocr` 识别最近图片、`/mode` 切换出站模式（跨重启持久化）、`/plan` 计划模式、`/permission` 切换宿主权限预设（QQ 别名 `w`=工作区可写+需审批、`f`=全权+免审批；完整预设名照传，未知名由宿主报错并回显可用列表；无参查看当前与可用列表，序号按 available 顺序）、`/goal` 目标记录（跨重启持久化）、`/silent [分钟]` 临时免打扰（0.9.11 起，默认 30 分钟，再次 `/silent` 提前解除，见命令表）、`/help` 帮助（0.9.11 起群友可见成员视图，仅列群友可用的命令）；未知斜杠命令默认拦截并提示相近命令（`unknownCommand: passthrough` 改为透传给模型） |
| 工具 | `qq_send_image`（≤9 张，路径或 URL）、`qq_send_voice`、`qq_send_video`、`qq_send_file`、`qq_send_segments`（1–9 段纯文本分段气泡，每段 ≤500 字，见下文「分段发送」）、`qq_send_forward`（节点可自写 `{ name, content }`，也可 `{ id }` 转发一条已有消息，两种可混排）、`qq_napcat_api`（白名单可配置，缺省 15 个 action；取凭据/密钥、发原始包、让协议端退出或重启是写死的禁区，见配置项 `napcatApiAllow`）、`qq_group_history`（文件编辑工具 `code_safe_edit` 等已拆至独立插件 dsh-safe-edit，见下文「安全编辑」） |
| 权限 | 管理员白名单（`ONEBOT_ALLOWED_USERS`）、dm/group 策略（open/allowlist/disabled）、群聊 @提及 gating、**群聊权限分档**（0.9.11：每条群消息前缀标注发言人档位·管理员/·成员；成员档位回合默认禁用全部 `qq_*` 工具，`permissions.memberTools: send/all` 可放开（0.10.1 加 send 中间档）、受限用户 [受限用户:仅问答] 软限制、出站敏感内容审计 |
| 会话 | 每个 QQ 会话一个持久 Agent（session id 稳定派生），重启后自动 resume（`startupResumeEnabled` 可关：关闭后每次重启都开全新会话）；按 `agentPreset`/`agentPresetGroup`/`workspacePath` 挂载到 preset 与工作区；每轮结束 flush 落盘 |
| 运维 | 热加载：profile 层 patch 的 **config 覆盖**与 **insert 新增/删除**均热生效——插件 fiber 秒级原地重启（宿主进程不重启；代价：QQ 桥一次秒级重连、在途回合中断）；touch/内容未变不触发任何动作；bundle 自带 patch、仓库模板、部署副本的 patch 文件与根配置 `cordis.yml` 的改动**不**热生效；临时媒体 TTL 过期清理 |
| 提示词 | 自动注入 QQ 平台说明（纯文本输出、图片/语音标注 `[图片]`/`[语音]` 占位、工具与命令指引、`ask_user_question` QQ 桥接、禁宿主 Web 审批卡 `exit_plan_mode`）；按**每个 QQ 会话 agent 自身作用域**注入，Web 会话不可见 |

## 兼容性

| 项 | 要求 |
|---|---|
| dsh | ≥ 0.1.5-rc.1（`engines.dsh`：0.1.5/0.1.6/0.1.7 全线 + 0.2.0 线 ≥0.2.0-rc.1 + 0.3.0 线 ≥0.3.0-alpha.1 + 0.4.0 线 ≥0.4.0-alpha.1；@deepseek-ai/* peer 依赖同范围，JsonValue 由 dsh-util-values 提供） |
| Node.js | ≥ 22 |
| OneBot 11 实现 | NapCat / Lagrange / LLOneBot / go-cqhttp / SnowLuma（reverse 或 forward WebSocket） |
| 表情回执 | 仅 NapCat/SnowLuma（set_msg_emoji_like）；其他实现静默跳过，不影响回复 |
| 可选依赖 | 语音转写需 ffmpeg + whisper CLI；t2i 文字图在 Linux 需 Noto CJK 字体 |

最后验证：2026-12-24（0.14.0 适配批次：适配 DSH 0.4.0-alpha.1——DSH_ROOT=/vol2/@appdata/Harness/server/0.4.0-alpha.1/node_modules ./scripts/build.sh 通过、npx tsc --noEmit 0 错误、npx vitest run 全绿（196 文件 3603 passed + 15 skipped，含 .agents/worktrees 副本）；含工作区环境 API 适配（defaultEnvironmentId + environments.mainDirectory，兼容旧宿主 path）与客户端 Remote 关联键 `remote:onebotSettings` 迁移；engines.dsh/peer 追加 0.4.0 线分支；M0 安全语义保持：reverse 空 token 拒绝启动、默认仅监听 127.0.0.1 为 BREAKING 变更，见下方配置表说明）。

## 安装

**前置**：dsh（≥0.1.5-rc.1）在 PATH 上；NapCat 或其他 OneBot 11 实现已运行。

### npm 安装（发布通道，与下方源码安装二选一，勿混装）

```sh
dsh plugin --profile web add dsh-onebot-qq
```

（或用 Web 界面的 Plugins 页安装。）随后：

1. 在 profile 目录 `<DSH_HOME>/profiles/web/` 的 `pnpm-workspace.yaml` 中写入两行
   （实测 pnpm 12 不读项目级 `.npmrc`，见 `docs/npm-e2e-report.md` D1）：

   ```yaml
   autoInstallPeers: false
   hoist: false
   ```

   ——防止 pnpm 自动拉入 registry 上陈旧的 `@deepseek-ai/*` 独立副本。npm/pnpm 版本差异：
   此配置仅 pnpm 12 用户必须（pnpm 12 已不读 `.npmrc`）；npm 用户无此问题——实测 npm 默认
   peer 自动安装拉入的 registry 现版本满足 peer 范围（`docs/npm-e2e-report.md` §1 #2）。
   运行期 peer 统一由宿主解析层完成：插件 import 的 `@deepseek-ai/*`
   只要声明在该包 peerDependencies 里，就会被宿主拦截并重定向到宿主安装树的同一实例，
   无需任何 npm override。
2. 把包内 `cordis.patch.yml` 模板的两行 insert 合并进 profile 层
   `<DSH_HOME>/profiles/web/cordis.patch.yml`：主条目 `name: 'dsh-onebot-qq'`，
   host-plane 行 `name: 'dsh-onebot-qq/settings-remote'`；config 覆盖须挂
   patch 顶层同 id 行（详见模板头注释）。
3. **不要**在 profile 的 package.json 手写任何 `@deepseek-ai/*` 依赖——手写副本会
   覆盖宿主安装树成为拦截目标，造成版本错位双包。
4. 若安装被兼容门拒绝（dsh 版本不在 peer 范围内），按官方口径用
   `dsh plugin allow-version ... --accept-risk` 显式豁免。

### 方式二：git clone 源码安装

```sh
git clone <repo> ~/dsh-plugins/dsh-onebot
cd ~/dsh-plugins/dsh-onebot
npm install --include=dev
./scripts/build.sh          # 链接宿主 @deepseek-ai 包 + tsc 编译 src/ → lib/
```

> **部署副本必须带完整 node_modules 链接集**（`scripts/link-host.sh` 产物）：`files` 只打包 `lib/`，
> 但运行时 peer 依赖 `@deepseek-ai/*` 是链接到宿主安装的——只复制 `lib/` 会挂载失败（插件入口会
> 显式报「peer 依赖解析失败」错误）。宿主无 `dsh` 在 PATH 上（如 fnOS 应用形态）时用逃生门：
> `DSH_ROOT=<宿主node_modules路径> ./scripts/build.sh`。

**fnOS 应用形态宿主构建**：fnOS 应用中心安装的 dsh 没有 `dsh` CLI 在 PATH 上，`build.sh` 的自动定位
（PATH 二进制 → npx store）会失败并显式报 `cannot locate the dsh install`。此时用 `DSH_ROOT` 显式指定
宿主 node_modules 根（该目录下须有 `@deepseek-ai/`，否则报错退出而非静默回退）：

```sh
DSH_ROOT=<fnOS 应用数据目录>/node_modules ./scripts/build.sh
```

构建完成后把部署副本（`lib/` + 完整 node_modules 链接集）放到目标位置再挂载；运行副本缺链接集同样会挂载失败（见上方说明）。

挂载到 ~/.dsh/config.yaml（没有就新建）：

```yaml
- insert:
    - id: dsh-onebot
      name: '$HOME/dsh-plugins/dsh-onebot/lib/index.js'
      config:
        mode: reverse        # reverse = NapCat 拨入；forward = 插件拨出
        port: 8643
        # accessToken: '与NapCat一致的token'   # 必配：reverse 模式留空将拒绝启动（M0 安全加固）
        # botQQ: ''          # 留空自动从 meta 事件学习
        adminUsers: ['你的QQ号']   # 必配：至少一个管理员，否则私聊/斜杠命令不可用
```

> ⚠️ **首次配置必须设置至少一个管理员**（`adminUsers` 或环境变量 `ONEBOT_ALLOWED_USERS`）：
> `dmPolicy: open`（默认）只允许管理员私聊，斜杠命令也仅管理员可用；不设置则无人能对话。
> 开发调试可临时 `allowAllUsers: true`（或 `ONEBOT_ALLOW_ALL_USERS=true`）放行所有用户。

重启 dsh（`dsh web` 或你的启动方式），日志出现 `[dsh-onebot] mounted` 即挂载成功。

**NapCat 侧（必须配置，两种模式二选一）**：

- **reverse 模式（NapCat 拨入 dsh，推荐）**：NapCat 网络设置里新增「**WebSocket 客户端**」，
  「上报地址」填 dsh 的 WS 地址 `ws://<dsh 所在机器 IP>:<port>/ws`（如 `ws://192.168.1.100:8643/ws`），
  「token」填插件 `accessToken` 相同的值；dsh 与 NapCat 不同机时不能用 `127.0.0.1`。
- **forward 模式（dsh 拨出到 NapCat）**：NapCat 网络设置里启用「**WebSocket 服务端**」（默认监听
  `0.0.0.0:3001`），插件 `url` 配置为 `ws://<NapCat 所在机器 IP>:3001`（同机可用
  `ws://127.0.0.1:3001`），token 两边一致。

两侧 token 必须一致；消息上报格式建议选「**数组**」（插件段数组优先解析，CQ 字符串仅回退）。
配置完成后重启 dsh，日志出现 `[dsh-onebot] mounted` 且 NapCat 显示连接成功即就绪。

**部署位置要求**：NapCat 必须部署在 dsh **可达的局域网**内（同一网段/能互通），
WS 连接、图片下载、文件解析都依赖这条网络通路；NapCat 与 dsh 不在同一台机器时，
需要在 NapCat 侧**开启「文件转 URL」开关**，`get_file` 才会返回可下载的 http(s) url
（否则返回容器内路径，本插件无法访问）。

## 配置

完整配置项见 [src/index.ts](src/index.ts) 的 `Config` schema（schemastery 校验，均有默认值）。常用：

| 键 | 默认 | 说明 |
|---|---|---|
| `mode` | `reverse` | `reverse`/`forward` |
| `host` / `port` | `127.0.0.1` / `8643` | reverse 监听；跨机部署（NapCat 从其他机器拨入）需显式改为 `0.0.0.0` |
| `url` | `ws://127.0.0.1:3001` | forward 目标 |
| `reconnectMaxAttempts` | `100` | 自动重连放弃上限：连续失败达到该次数后停止重连，日志输出上限值与恢复指引；`0` = 无限重连（退避封顶 60s） |
| `accessToken` | 空 | OneBot token；**reverse 模式必填**，留空插件拒绝启动（fail-closed）；forward 可为空 |
| `botQQ` | 空 | 机器人 QQ（空=自动学习） |
| `ignoreSelf` | `true` | 忽略机器人自己发出的消息（防自循环） |
| `requireMention` | `true` | 群聊需 @ 或回复机器人的消息才响应；仅靠引用触发时通过 `get_msg.sender.user_id` 确认原作者，回复他人、作者未知或查询失败均不触发（fail-closed）。显式 @机器人不受引用查询结果影响 |
| `reactionOnMention` | `false` | 群聊 @ 表情回执：群聊被显式 @ 后，回合启动时给该消息贴表情回执作为已收到回执；仅 NapCat/SnowLuma 支持（set_msg_emoji_like），其他实现静默跳过；默认关闭 |
| `reactionEmoji` | `178` | 回执表情 ID，默认 178（微笑）；仅 `reactionOnMention` 开启时生效 |
| `rateLimitPerMinute` | `30` | 每会话每分钟普通消息上限（60s 滑动窗口）：超限跳过处理并限流提示（每窗口至多一条），命令不受限；`0` = 禁用 |
| `dedupWindowSeconds` | `300` | 入站消息去重窗口（秒，W2-②）：同一会话内相同 message_id 在该窗口内重投（断线重连重放等）只处理第一条，后续静默跳过并记 debug；仅对会触发回复处理的消息事件生效（notice/meta 类不经过此闸）；`0` = 禁用去重 |
| `actionRatePerMinute` | `20` | 主动写操作每分钟全桥合计上限（W2-③）：约束 qq_send_image/voice/video/file/segments 与 qq_send_forward 等工具发起的主动发送（回合内的被动回复/interim/通知不受此闸，由 rateLimitPerMinute 与离线队列上限约束）；超限拒发并记 warn 与审计；`0` = 禁用分钟限额 |
| `actionRatePerDay` | `500` | 主动写操作每日（本地自然日）全桥合计上限（W2-③）：口径同 `actionRatePerMinute`；超限拒发并记 warn 与审计，次日自动恢复；`0` = 禁用日限额 |
| `actionAuditEnabled` | `true` | 主动写审计（W2-③）：每次主动写（成功/失败）与拒发事件追加写一行 JSON 到 `mediaDir/qq-actions.log`（含 ts/chatId/action/ok/reason）；写失败仅 warn 不影响发送 |
| `traceEnabled` | `false` | 链路追踪（W1）：为每条入站消息生成 traceId 并贯穿入站→模型回合→出站，决策事件（含限流/去重/白名单/@ 门控/闸门拒发与每个静默丢弃分支的中文 reason）逐行 JSON 落盘 `mediaDir/qq-trace.jsonl`（4MiB 改名轮转，保留 `qq-trace.1/2.jsonl`；同一原因 5 分钟限频；异步队列写不阻塞管线）；默认关闭——关闭时不生成 traceId、不落盘、决策行为与 0.6.0 完全一致 |
| `traceLevel` | `debug` | 追踪事件级别（W1）：`debug` 记录全部决策事件；`warn` 仅记录 ok:false（被拒/失败/丢弃）事件 |
| `logLevel` | `info` | 控制台日志级别门槛（debug < info < warn < error）：低于该级别的日志不输出。`debug` 全部输出（含「session 事件早退」等调试行）；`info` 常规信息（启动、连接建立、meta 事件等，默认）；`warn` 仅警告与错误；`error` 仅错误 |
| `recordInbound` | `false` | 入站录制（W1）：把收到的每条入站事件（含被门控跳过的，附当时决策 reason）按可回放形状逐行 JSON 追加写 `mediaDir/qq-inbox.jsonl`（2MiB 改名轮转，保留 `qq-inbox.1/2.jsonl`；注入的帧不会被二次录制，杜绝「注入→录制→回放→注入」自激）；纯旁路：写失败仅 warn 限频，绝不影响回复管线 |
| `inboxRedact` | `false` | 录制脱敏（W1）：落盘前把帧中 6 位以上的数字串（QQ 号/群号等）脱敏为前 3 位+`****`（数字型 id 字段一并处理），便于把录制文件发给别人离线回放（`npm run replay`） |
| `injectEnabled` | `false` | 事件注入通道（W1，**仅调试用**）：开启后按 `injectIntervalMs` 轮询 `mediaDir/qq-inject.jsonl`，把新行（每行一个 OneBot 消息事件 JSON）喂进**真实入站管线**（trace 事件标 `stage=inject`）；启动时已存在的历史行跳过并记一条说明。信任边界：注入是调试通道，默认全关，勿在生产开启 |
| `injectDryRun` | `true` | 注入干跑（W1，**强烈建议保持 `true`**）：注入回合触发的全部出站写操作（发消息/撤回等，**含异步模型回合的最终回复**——拦截点在出站动作层）被拦截计数、原文进 trace 事件、绝不真发 QQ；真实消息到达同一会话立即解除拦截（不连坐真人）；`false` = 注入内容会真实发送，仅限隔离环境实验 |
| `injectIntervalMs` | `2000` | 注入队列轮询间隔（毫秒，W1；最小 500） |
| `unknownCommand` | `intercept` | 未知斜杠命令处置：`intercept`（默认）拦截并提示相近命令（前缀匹配优先，编辑距离 ≤2 兜底且仅输入长度 ≥4 时启用，至多 3 个候选；无候选提示发 `/help` 或去掉开头 `/` 重发）；`passthrough` 维持旧行为透传给模型。非 `/纯单词` 开头的文本（如路径 `/tmp/x`）不受影响 |
| `newMessagePolicy` | `queue` | 任务运行中收到新普通消息的处理策略（P1）：`queue`（默认）=排队——消息在当前任务结束后按序处理为后续回合，等待期间每运行回合至多回复一次排队提示；`steer`=插话——运行中收到的新普通纯文字消息作为补充指令加入当前任务（模型在下一步读取）并回复提交提示。例外：图片/文件/语音/带引用或合并转发消息与 `[受限用户:仅问答]` 群成员消息两种模式下都按排队处理（软限制不放宽、媒体管线不被绕过）；自动插话资格由 `autoSteerPolicy` 控制；`/steer` 命令两种模式下均可用；无运行中任务时行为与该配置无关（与 0.8.1 一致）。设置页 behavior 组可改，热重启生效 |
| `autoSteerPolicy` | `admin` | steer 模式下自动插话的发送者资格（T9，用户裁决 2026-10-12）：`admin`（默认）=仅管理员可自动插话；`all`=所有非受限发送者均可。不具备资格的消息按排队处理（入队+排队提示）；`/steer` 命令始终仅管理员、不受本项影响；`queue` 模式行为完全不变。设置页 behavior 组可改，热重启生效 |
| `bystanderEnabled` | `false` | 群聊旁观（0.10.1 起，默认关）：开启后未被 @ 的群消息进入每群独立的旁听缓冲，命中触发条件（提到唤醒词/话题词/明显提问/群内持续活跃且缓冲就绪）时开一次「回顾回合」——把最近旁听内容作为一次性参考交给模型，机器人可像群友一样简短插话，也可输出 `[[不回]]` 保持沉默。沉默不发、不写 `/retry` 基底、不计入上下文尾巴、不触发标题同步。设置页旁观组可改，热重启生效 |
| `bystanderCapacity` | `50` | 每群旁听缓冲条数上限（0.10.1）：超出淘汰最旧；仅 `bystanderEnabled` 开启时生效 |
| `bystanderTopics` | `[]` | 旁观话题词表（0.10.1）：消息文本包含任一词（子串匹配、大小写不敏感）即触发回顾回合 |
| `bystanderCooldownMinutes` | `45` | 每群两次回顾回合的最小间隔分钟数（0.10.1）：防刷屏；忙碌回合触发会被跳过且不消耗冷却 |
| `bystanderDailyLimit` | `20` | 每群每日回顾回合上限（0.10.1，按本地日期重置）：防刷屏 |
| `notices.steerAccepted` | `true` | steer 模式下补充指令受理后的自动回执（布尔或字符串；开关 0.9.10 起，自定义文案 0.9.13 起）：`false` 或空串 `""` = 不发，插话照常受理；`true` 或缺省 = 默认文案；非空字符串 = 自定义文案。`/steer` 命令的确认回复：`false` 时仍发默认文案，非空字符串时同样改用自定义文案，空串时不发 |
| `notices.queue` | `true` | 消息排队提示，每个运行回合至多一条（布尔或字符串；开关 0.9.10 起，自定义文案 0.9.13 起）：`false` 或空串 `""` = 不发，新消息照常排队；`true` 或缺省 = 默认文案；非空字符串 = 自定义文案 |
| `notices.answerAccepted` | `true` | 问题回答回执（布尔或字符串，0.9.13 起）：`false` 或空串 `""` = 不发，回答照常提交；`true` 或缺省 = 默认文案「✔ 已提交回答」；非空字符串 = 自定义文案 |
| `notices.deferredTimeout` | `true` | 等待模型回复超时提示，阈值见 `deferredTimeoutMs`（布尔或字符串，0.9.13 起）：`false` 或空串 `""` = 不发，回合照常继续并登记超时补发；`true` 或缺省 = 默认文案；非空字符串 = 自定义文案（整句替换，默认文案里的等待秒数不再出现） |
| `notices.rateLimited` | `true` | 消息太频繁的频控提示，每分钟至多一条（布尔或字符串，0.9.13 起）：`false` 或空串 `""` = 不发，超限消息照常丢弃；`true` 或缺省 = 默认文案；非空字符串 = 自定义文案 |
| `segments.enabled` | `true` | `qq_send_segments` 分段发送工具开关（0.9.10 起）：`false` = 工具下线（模型不可见，无法调用）；`true` = 工具可用（默认，与 0.9.10 之前行为一致） |
| `segments.intervalMs` | `0` | 分段消息相邻两段的发送间隔（毫秒，0.9.10 起）：逐条发送之间的间隔营造打字呼吸感；范围 0–3000，超界按边界截断；`qq_send_segments` 工具的 `intervalMs` 参数可按次临时覆盖（同样截断到 0–3000）；`0` = 不等待 |
| `deferredTimeoutMs` | `600000` | 等待模型回复超时阈值（毫秒，T3/P2 超时补发）：回合超过该时长没有任何模型输出时，向聊天回复一条超时提醒并把回合登记进补发注册表（继续运行、不放弃）；回合完成后向原聊天补发最终文字（带「（超时补发）」前缀，走既有出站分段/t2i 规则），只补最终文字与终态通知——不重放审批/提问卡/文件工具调用/图片；发送明确失败最多尝试 3 次（退避 2s/10s），发送结果不确定（动作超时/非网关错误，消息可能已到达）时保留记录并停止自动重试防重复；注册表逐行 JSONL 落盘 `mediaDir/deferred-delivery.jsonl`（原子写、逐行损坏降级、缺失=全新），插件重启后自动恢复未完结条目的跟踪；`/stop` 只终止当前聊天提交的回合并显式终止该聊天的补发跟踪（其他聊天不受影响）；正常完成（未超时）零注册表写入、零补发。设置页 behavior 组可改，热重启生效；`0`=关闭 |
| `dmPolicy` | `open` | 私聊策略：`open`(仅管理员)/`allowlist`(白名单)/`disabled` |
| `groupPolicy` | `open` | 群聊策略：`open`(所有人)/`allowlist`/`disabled` |
| `restrictedMemberPrefix` | `true` | 群聊非管理员消息注入 `[受限用户:仅问答]` 前缀（软限制） |
| `adminUsers` | `[]` | 管理员 QQ；也可用 `ONEBOT_ALLOWED_USERS` 环境变量。**必须至少设置一个**，否则私聊（dmPolicy=open）与斜杠命令无人可用 |
| `allowFrom` / `groupAllowFrom` | `[]` | 白名单用户/群 |
| `interimMessages` | `true` | 工具调用之间的中间文本是否立即发送；`false` 只发最终回复 |
| `interimRecall` | `true` | 中间消息撤回与回合末小结卡开关；`false` = 只发不撤（降级：无小结卡、不撤回，中间消息留在屏幕上） |
| `sendErrorNotice` | `true` | 一轮运行出错时向用户发送 ⚠️ 错误提示 |
| `sensitivePatterns` | `[]` | 出站敏感内容审计正则（内置 `rm -rf`/关机/删库/密钥 等模式；留空用内置默认） |
| `sttEnabled` | `true` | 语音转写（需 ffmpeg + whisper CLI） |
| `sttEngine` | `auto` | STT 引擎：`auto`(自动探测 whisper-cli/whisper/mlx_whisper)/`openai`/`whisper-cpp`/`custom`/`dsh`。`dsh` = DSH 原生转写：语音照常经 ffmpeg/SILK 解码成 16kHz 单声道 WAV 后，交给宿主 speechToText 服务转写（复用宿主按需启动/空闲回收的 SenseVoice provider），不再拉起外挂转写进程。**前置条件**：宿主启用实验性语音转写插件与 SenseVoice provider；首次冷启动需下载模型，下载耗时可能超过 `sttTimeoutMs` 而降级为 [语音]，宿主准备完成后后续消息正常转写。providerId/language 不在此配置，沿用宿主默认选择 |
| `sttModel` | `small` | whisper 模型 |
| `sttCommand` | 空 | `custom` 引擎的程序名/路径 |
| `sttArgs` | `[]` | `custom` 引擎参数模板，`{file}` 与 `{out}` 会被替换 |
| `sttTimeoutMs` | `60000` | 语音转写超时（毫秒；v0.4.0 起默认 60s，此前 300s）：超时保留 [语音] 占位；`<=0` 回落内置 60s |
| `textImageThreshold` | `150` | t2i 卡片阈值：正文长度 ≤ 该值单条发送；> 该值渲染为文字图卡片。渲染失败、PNG 超 `outboundImageMaxBytes` 或 `<=0` 禁用卡片时回退单条纯文本 |
| `cardFooter` | `dsh` | 卡片页脚品牌（"Powered by <brand>"） |
| `fontFiles` / `fontFamilies` | `[]` | t2i 字体文件/家族覆盖（Linux 部署必看：需安装 Noto CJK） |
| `monoFamilies` | `[]` | t2i 渲染器代码文本（代码块/行内 code）优先使用的等宽字体家族名（0.9.10 起）：优先于 `fontFamilies` 与平台默认，中文正文不受影响。Windows 部署常用 `["Cascadia Code", "Consolas"]` |
| `mediaDir` | `<dsh-home>/media/onebot` | 入站媒体/映射文件目录 |
| `tempTtlHours` | `6` | 入站临时媒体文件保留时长（小时），到期自动清理 |
| `inboundImageMaxPx` | `2048` | 入站图片长边上限（px）：超过则等比压缩后交给视觉模型（透明 PNG 保留、GIF 不压）；`<=0` 禁用（旧名 `imageMaxSize` deprecated，本版兼容读取） |
| `outboundImageMaxBytes` | `8388608` | 出站图片大小上限（字节）：t2i 小结卡等出站图片超限时自动回退纯文本（旧名 `maxImageBytes` deprecated，本版兼容读取） |
| `maxVoiceBytes` | `15728640` | 出站语音大小上限（字节） |
| `maxFileBytes` | `20971520` | 出站视频/文件大小上限（字节） |
| `inboundFileMaxBytes` | `20971520` | QQ 入站文件大小上限（字节）：超限文件拒收并提示（旧名 `maxInboundFileBytes` deprecated，本版兼容读取） |
| `allowPrivateHosts` | `false` | 下载媒体 URL 时允许私网/环回地址（仅跳过私网检查，协议白名单与限长仍生效）；仅本机反代等可信场景开启，公网部署保持 `false` |
| `fileRefRoots` | `[]` | 允许复制的 `file://` 源根目录；空数组默认拒绝所有入站 `file://` ref。路径按 `realpath` 校验，必须落在这些根目录内，被拒时打一条 warn 日志。只影响以 `file://` 形式返回图片、语音、视频的 OneBot 实现；文件段走 `get_file` 等接口，http(s) URL、base64 和不带 `file://` 前缀的本地路径也都不走这项检查，配置它对这些情况没有作用 |
| `allowCidrs` | `[]` | 可选 CIDR 白名单（如 `100.64.0.0/10`、`fd7a:115c:a1e0::/48`）：只放行这些私网段，其他私网仍拒绝；空数组保持原行为；格式错误启动即报错 |
| `napcatApiAllow` | 原先写死的 15 个动作 | `qq_napcat_api` 放行的 OneBot 动作名。缺省就是以前写死的那份（`get_group_member_list`、`get_group_member_info`、`get_stranger_info`、`get_forward_msg`、`get_record`、`get_file`、`upload_group_file`、`upload_private_file`、`get_group_root_files`、`get_group_files_by_folder`、`get_group_file_url`、`get_private_file_url`、`ocr_image`、`get_ai_characters`、`send_group_ai_record`），缺省时工具说明和行为与以前完全一样。写 `*` 表示禁区以外全部放行。**禁区写死在代码里、配置打不开**：取登录凭据和密钥（`get_cookies`、`get_credentials`、`get_clientkey`、`get_csrf_token`、`request_decrypt_key`）、发原始协议包（`send_packet`）、让协议端退出或重启（`bot_exit`、`set_restart`）、`.handle_quick_operation`；比较前去掉前导点和下划线、统一大小写、去掉 `nc_` 前缀和 `_async` / `_rate_limited` 后缀，所以 `.send_packet`、`nc_get_cookies` 这类别名同样拦下。改了缺省值以后，模型可以用 `action: "list"` 查看当前放行规则（不调用协议端） |
| `napcatApiFileRoots` | `[]` | `qq_napcat_api` 参数里本机文件的放行目录。配置后，参数（递归看数组、嵌套对象和 CQ 码）里像本机文件的值——绝对路径、`file://` 地址、`./` `../` 开头的相对路径——必须按 `realpath` 落在这些目录内且文件存在，网络共享（`\\server\share`）、设备路径（`\\?\`、`\\.\`）、NTFS 备用数据流（`C:\a.txt:流`）一律拒绝；`http(s)://`、`base64://` 和消息正文不受影响。空数组（缺省）= 不检查，与以前一致。**建议配上**：`upload_group_file`、`set_qq_avatar`、`set_group_portrait` 等动作会让协议端按模型给的路径读本机文件，放开白名单（尤其 `*`）而不配它时启动会打一条警告。只在协议端与插件同机时有意义 |
| `agentPreset` | 空 | 会话挂载的 agent preset（留空=默认） |
| `agentPresetGroup` | 空 | 群聊会话的 agent preset id（粗档，0.9.11 起）：设置后群聊会话优先使用它，私聊仍用 `agentPreset`；留空=群私同源。`/preset` 的 per-chat 覆盖仍最优先 |
| `permissions.memberTools` | `none` | 成员档位（非管理员）的工具权限（0.9.11 起；0.10.1 加 send 档）：`none`（默认）= 成员回合禁用全部 `qq_*` 工具（插件硬拦截，无需模型自觉）；`send` = 仅放行发往当前会话的内容类工具 `qq_send_text` / `qq_send_segments` / `qq_send_image`（成员回合也能分条、发图；发图可读会话工作区图库）；`all` = 不限。缺省配置 fail-closed 为 `none`；无 QQ 会话映射的调用方（Web 等其他通道）不受此档位约束 |
| `workspacePath` | 空 | 会话挂载的工作区（留空=宿主进程 cwd；未配置时插件启动会 warn 一次建议显式配置——宿主未提供可编程查询的默认工作区）。`/workspace` 的 per-chat 覆盖已持久化进映射文件，重启不丢 |
| `chatIdleEvictDays` | `7` | 会话空闲淘汰天数：chat 超过该天数无任何活动时，在下一条入站消息处理前清理其内存态 agent（会话先 flush 落盘、映射保留，同一 chat 之后再发消息可 resume 恢复原会话）；`0` = 禁用 |
| `startupResumeEnabled` | `true` | 启动恢复会话（#61 建议 2）：插件启动时按映射文件（chat-sessions.json）恢复各 chat 的上次会话（默认开，与既有行为一致）。设为 `false` 后每次重启都开全新会话——启动不 resume、不 retire 旧会话、也不把映射条目留作重试载体，每个 chat 的首条消息走新建路径（映射随之更新为新会话 id），旧会话日志文件保留不动。设置页「会话」组可改，重启插件后生效 |
| `promptStyle` | `tag` | 消息格式：`tag`（缺省，和以前一样）给模型的每条消息包在 `<user_message …>` 标记里，群消息前面是 `[HH:MM 昵称(QQ)·档位]` 前缀；`plain` 改成自然语言——一行顶格的抬头（如「19:36 昵称（QQ 10001）私聊你，这条编号 123：」「19:36 昵称（QQ 10001，成员）在群里@了你，这条编号 456：」，受限用户在括号里写「，只回答问题」），下面原话每行前面空两个全角空格，引用写「引用了 某人 的话：」、合并转发写「一段合并转发（编号 …）：」；系统提示词、旁听回顾、`/steer` 跟着换写法，出站清洗两种格式的复读都认。图片 / 表情 / 语音占位不变。两种格式下派发钩子的 options 都带结构化的 `message`（发送者、编号、时间、档位、是否 @、是否受限、正文）。设置页「会话」组可改，重启插件后生效；会话历史里已有的消息保持原来的写法 |

> ⚠️ **BREAKING（M0 安全加固）**：reverse 模式下 `accessToken` 留空会拒绝启动（fail-closed）；`host` 默认从 `0.0.0.0` 改为 `127.0.0.1`（仅本机监听），跨机部署需显式配置 `host: 0.0.0.0`。

环境变量：`ONEBOT_ALLOWED_USERS`（逗号分隔管理员）、`ONEBOT_ALLOW_ALL_USERS=true`（开发用）。

### 引用唤醒的查询成本与诊断

开启 `requireMention` 时，通过群策略与去重检查、机器人身份已知且没有显式 @ 的有效引用消息，每条都会发起一次 `get_msg` 来确认原作者，群友之间互相引用也一样。校验通过后，引用展开复用该响应，不再重复查询。查询发生在入站消息限流之前，因此 `rateLimitPerMinute` 不限制这些查询；当前不使用跨消息缓存，如高流量群出现瓶颈再考虑缓存优化。

引用 ID 只接受可精确表示的十进制整数（支持负数），无效 ID 不发起查询。开启 trace 后，`mention` 阶段会区分无效 ID、查询失败或空响应、作者缺失、作者非机器人与普通未提及，便于排查拒绝原因。显式 @、私聊及关闭提及门控时，无效引用仅跳过展开，不阻断当前消息。

## 录制 · 回放 · 注入 · 体检（W1）

| 能力 | 开关（默认） | 用法 |
|---|---|---|
| 入站录制 | `recordInbound`（**false**）+ `inboxRedact`（false） | 开启后每条入站事件逐行 JSON 追加写 `mediaDir/qq-inbox.jsonl`（含被门控跳过的事件与当时决策 reason；2MiB 改名轮转）；纯旁路，写失败仅 warn 限频 |
| 离线回放 | 无需开关 | `npm run build` 后 `npm run replay -- <inbox.jsonl> [--media-dir <dir>] [--limit <n>] [--require-mention] [--bot-qq <qq>] [--admin <qq>] [--out report.json]`：读录制文件喂**真实入站管线**（强制 dry-run：不启 WebSocket、出站写全部拦截计数），输出每条消息的 traceId+决策链汇总；不依赖宿主运行。回放门控取自命令行参数（默认全放行），需复现线上门控请传相同策略 |
| 事件注入 | `injectEnabled`（**false**）+ `injectDryRun`（**true**）+ `injectIntervalMs`（2000，最小 500） | **仅调试用**：往 `mediaDir/qq-inject.jsonl` 追加一行 OneBot 消息事件 JSON（可直接复制 `qq-inbox.jsonl` 的行），桥按间隔轮询喂进真实管线；dry-run 下该回合全部出站写（含异步模型回复）被拦截计数、原文进 trace（`stage=inject`），绝不真发 QQ。启动时已存在的历史行跳过并记一条说明 |
| 体检+诊断包 | 无需开关 | QQ 里发 `/doctor`（仅管理员，等价别名 `/healthcheck`）：连接态/重试与自愈/去重与写闸门计数/trace·inbox·audit 文件大小/最近 5 条 ok:false 事件/最近故障参考号；`/doctor export [参考号]` 打包 trace+inbox+actions log+脱敏配置快照为 `mediaDir/qq-diagnostics-<ts>[-<参考号>].zip`（参考号省略时自动用最近一次故障的参考号；token/accessToken 强制脱敏，含最终字节扫描 fail-closed） |
| 诊断参考号 | 无需开关 | 连接/桥类故障发 `QQ-CONN-<时间戳><随机>`、消息类故障发 `MF-<时间戳><随机>` 参考号（仅故障事件生成，正常流量零发号；参考号本身不含任何用户消息内容）。同一参考号贯穿四处：⚠️ 错误提示尾部、宿主日志「故障参考号 …」行、trace 事件 `data.ref`、`/doctor` 报告「最近故障参考号」节；诊断包导出文件名含触发参考号 |

## 设置页

dsh Web GUI 的设置页提供本插件的可视化配置（host-plane Remote `onebotSettings`，写入 profile 层
`cordis.patch.yml` 中 `dsh-onebot` 条目的 config 覆盖行——与手改 patch、宿主原生设置页是同一个持久层）。
面板为宿主原生风格（0.10.0 起客户端直接复用宿主 UI 原语与 `--dsw-*` 设计 token，明暗主题跟随宿主）：

![设置页 · 连接](docs/settings-ui-connection.jpg)

![设置页 · 行为](docs/settings-ui-behavior.jpg)

### 七组 80 键（另含 5 条通知文案）

面板按七个页签分组：

| 组 | 覆盖 |
|---|---|
| 连接 | 连接模式（反向/正向 WS 及对应地址端口）、`accessToken`（脱敏）、机器人 QQ 号——纯通道配置（0.10.0 重排） |
| 权限 | 私聊/群聊策略与白名单、管理员、成员工具权限档、唤醒词、@ 唤醒细则、表情呈现、戳一戳、受限前缀、敏感词正则、NapCat API 放行动作与本机文件目录 |
| 行为 | 中间消息与自动撤回、错误通知、未知命令、频率上限、新消息排队/插话、连发合并、会话标题同步、忽略自己发的消息、首页侧边栏入口 |
| 旁观 | 群聊旁观开关、旁听缓冲条数、回顾间隔与每日上限、话题词表（0.10.1，默认关） |
| 会话 | 新会话问候、首条按 User 注入、记忆文件、智能体预设、私聊/群聊默认工作区路径、强制会话 ID、私聊/群聊提示词文件、消息格式 |
| 媒体 | 语音转写（引擎/命令/模型）、长文转图片卡片、卡片字体、出入站媒体大小上限、内网地址放行、GIF 分帧 |
| 诊断 | 主动写审计、决策追踪、入站录制与脱敏、事件注入与 dry-run、日志级别 |

另有 5 条 `notices.*` 回执文案（插话/排队/回答/超时补发/限流）随「行为」组展示，支持自定义文案。

`accessToken` 在设置页做密码型输入，快照返回侧脱敏（不回显明文）；写入侧仍在 patch 文件明文落盘。

### 与 patch config 的优先级

**schema 默认值 ← bundle/底层 patch（继承层） ← profile 覆盖行（设置页写这里）**；同一层内后写的 patch
条目胜出。设置页键与手改 patch 是同一层的同一行，不存在两套优先级。面板键之外的键
（`chatIdleEvictDays` 等低频键）不设 UI，仍在同一行 config 手改 patch。

### 生效方式

每次保存（设置页或手改同一覆盖行）= 插件 fiber 秒级原地重启生效，宿主进程与 Web GUI 不重启；
代价：QQ 桥一次秒级重连、在途回合中断、频控窗口与中间消息缓冲清零（会话映射/历史不受影响）。
与当前覆盖行全等的保存是 no-op，不触发重启；写入导致插件激活失败时 patch 文件自动回滚、旧配置继续运行。

## 会话工作区（workspace）选择

每个 QQ 会话创建时按以下优先级确定工作目录（写入 session meta，**创建时冻结**，不随配置变化）：

1. 该会话的 `/workspace` 覆盖（per-chat 记录，跨 `/new` 保留）
2. 配置 `workspacePath`
3. 宿主进程 cwd（`process.cwd()`）

`/workspace <目录>` 切换（realpath + 目录校验）：记录覆盖后会 retire 当前 agent，
下一条消息以新目录重建会话，旧会话保留在磁盘。`/workspace` 无参数输出编号列表
（当前目录标「← 当前」），回复 `/workspace <序号>` 即可切换；`/workspace list` 列出全部 workspace 记录。

`/workspace` 的 per-chat 覆盖已持久化进映射文件（chat-sessions.json，加法格式、兼容旧文件）：
重启、会话恢复失败均不丢失，对 `/new` 同样保持——只要该 chat 用的是非默认目录，
重启后 `/workspace` 与新会话都会继续使用原目录。

会话自动挂载到 GUI 工作区：仅当会话 cwd 等于配置的 `workspacePath`（未配置时为宿主 cwd）
才自动创建 workspace；沿用旧 cwd 的遗留会话只在已有 workspace 拥有该路径时挂载，不会自动新建。

## 斜杠命令速查（默认仅管理员；`/help` 群友可见成员视图）

| 命令 | 作用 |
|---|---|
| `/new` | 开启新会话（清空上下文，旧会话保留在磁盘） |
| `/stop` | 停止当前生成 |
| `/steer <补充内容>` | 向运行中的任务补充一条指令（agent 在下一步读取并回复提交提示）；两种 `newMessagePolicy` 模式下均可用；无运行中任务或参数为空时回复中文用法提示（不炸、不静默） |
| `/model [--default] <provider> <model>` | 查看或切换当前会话模型；`--default` 修改部署默认。无参输出两级序号列表：回复序号选 provider → 再回复序号选模型并切换当前会话 |
| `/workspace [路径\|序号\|list]` | 查看或切换工作区；无参输出编号列表（标「← 当前」），回复 `/workspace <序号>` 即切换；`/workspace list` 列出全部记录 |
| `/preset [id\|序号]` | 查看当前/可用预设（无参编号列表，回复序号即选），或切换 preset（重建会话，新会话 header 记录） |
| `/session [序号]` | 查看本会话可切回的历史会话（无参编号列表，每项含内容预览、建立时间与退休时间，id 截短显示；日志不可读的项显示「（内容不可读）」且不影响其余项），回复序号切回：当前会话退休进列表、目标会话恢复其历史上下文（含 per-chat 设置），支持来回切换；列表跨重启保留（switchable-sessions.json，每 chat 上限 20 条） |
| `/status` | 会话全景：chat/session/preset/model/cwd/出站模式/agent/可切回数 状态 |
| `/doctor [export [参考号]\|test]`（别名 `/healthcheck`） | 运行体检；`export [参考号]` 导出脱敏诊断包 qq-diagnostics-*.zip（文件名含触发参考号）；`/doctor test`（0.9.11 起）一键自测收发链路：推送一条标记消息验证出站，回报 连接状态/发送结果/时延 ms，失败附原因与参考号 |
| `/retry` | 重跑上一条用户消息（上一轮出错后重试） |
| `/id` | 只看 chat/session/cwd（排查用） |
| `/ver` | 插件版本 + git commit |
| `/ocr` | 识别本会话最近一张入站图片（NapCat ocr_image） |
| `/mode [interim\|instant]` | 切换本会话出站模式（per-chat 覆盖，跨重启持久化） |
| `/plan [off\|内容]` | 宿主计划模式（`/plan` 进入；`/plan off` 直接退出，无 Web 审批卡；`/plan <内容>` 进入并处理该内容） |
| `/permission [w\|f\|预设名\|序号]` | 切换宿主权限 preset（沙箱模式+审批策略，切换立即生效）：`w`/`ws`/`write`/`工作区`→workspace-write（工作区内可写+需审批）、`f`/`full`/`danger`/`全权`→danger-full-access（全盘读写+免审批）；完整预设名照原样转发（未知名由宿主报错并回显可用列表）；无参渲染中文权限菜单（当前权限+可用预设编号列表+用法行，未知预设名标「部署自定义」；宿主回文格式变化时回退转发原文+快捷提示），纯数字序号按 available 顺序（现场解析，不落快照） |
| `/goal [目标\|clear]` | 记录/更新本会话目标（每轮自动附带提醒，跨重启持久化） |
| `/silent [分钟]` | 临时免打扰（0.9.11 起，仅管理员）：`/silent <分钟>` 静音 1–1440 分钟（默认 30），期间普通消息被忽略、斜杠命令仍可用；再次 `/silent`（无参）提前解除。窗口持久化到 ChatSettings（chat-sessions.json），跨 `/new` 与插件重启存活——静音是 chat 属性而非 session 状态 |
| `/help` | 分组命令卡片（▍会话/输出/查询/操作/其他），每条带参数用法；报错提示均附用法或下一步动作。0.9.11 起群友也可调用：非管理员收到成员视图（仅列群友可用的命令 + 「其余命令需管理员」尾行；当前仅 `/help` 本身），管理员仍收完整视图 |

`/preset` 切换为进程内 per-chat 覆盖（跨 `/new` 保留）：下一条消息重建会话并以新 preset
写入 header，重启后 resume 按记录恢复；`/mode`、`/goal` 的 per-chat 状态已持久化进映射文件（v0.4.0 起，跨重启
保留），`/workspace` 的覆盖同样持久化；`/plan` 仍为进程内覆盖，重启回退到默认。
`/session` 的可切回列表按 chat 持久化在媒体目录的 switchable-sessions.json（读写纪律与 retired-sessions.json
一致：文件缺失=全新、损坏保留内存、原子写；每 chat 上限 20 条、去重、最新在前）。列表每项渲染一条内容预览
（该会话事件日志第一条真实用户输入：kind 'user' 或本插件署名的 QQ 消息优先，缺失时回退任何 user/message；
提取全部 text 块拼接、剥去 QQ 入站的 <user_message> 包裹与拼接在边界外的可信前缀（[受限用户:仅问答] / [HH:MM 昵称(QQ)]，包裹不完整或空正文则原样回退）后换行折叠、按码点截断 ≤40 字，emoji 不拆半；找不到用户输入显示「（无对话内容）」）、
建立时间（会话 header 的 createdAt，取不到则省略）、退休时间与截短 id（前 8+…+后 8 字符，保留两侧便于辨认）。
预览经 sessionPersistence 的 read handle 冷读日志前 24 个事件取得（不开写所有权，读完即 close）；单会话日志
缺失/损坏/读取失败只降级该项为「（内容不可读）」，其余项与切回功能不受影响。切换成功后目标会话解除退休
标记，重启 resume 与空闲淘汰后的再激活都走常规路径找回它；切回目标 resume 失败时该 id 立即硬退休并移出列表，
chat 回退到下一条消息新建会话，不会卡死。损坏（碰撞/恢复失败）退休的会话绝不进列表、不可切回。
序号选择基于命令输出列表的快照，5 分钟内有效（过期提示重新查看）；纯数字参数仅在有对应有效列表时
按序号解释，否则维持原参数语义。例外：`/permission` 的纯数字序号不落快照，每次现场取宿主 available 列表解释（1/2），越界或不可解析时回退用法提示。未知斜杠命令默认拦截并提示相近命令，配置 `unknownCommand: passthrough`
可改为透传给模型。

## 安全编辑（code_safe_edit）

受守卫的宿主文件编辑由**独立插件 dsh-safe-edit** 提供（`~/dsh-plugins/dsh-safe-edit/`，2026-08-18 从本插件拆出，对所有通道全局注册）。三个工具：
思路借鉴 [irmia_devkit_open](https://github.com/irmia2026/irmia_devkit_open) 的 safe_edit（AGPL-3.0，独立 TypeScript 清洁实现）。工具与边界见 dsh-safe-edit 仓库/说明：

- `code_safe_edit`：read → 路径白名单 → **自动备份** → 匹配（精确 → 剥行号前缀 → 空白对齐/Aider 式）→ 替换 → 语法检查（js/cjs/mjs 走 `node --check`）→ **失败自动回滚**
- `code_safe_rollback` / `code_list_backups`
- 边界随会话 sandbox 策略：`danger-full-access` 无限制、`workspace-write` 限会话工作区、`read-only` 拒绝；无策略服务回落 `safeEditRoot`（默认 `/Users/mario/workspace`）
- 模型可优先使用此工具（`code-safe-edit` skill 全渠道引导；QQ 平台提示词引导内置 read/edit 惯例，不绑定具体工具名）

## 分段发送（qq_send_segments）

`qq_send_segments` 工具让模型向当前 QQ 会话按顺序发送多条**独立的纯文本气泡**（每段一条单独消息），用于明确需要分条呈现的内容（如分步骤说明、清单）：

- 参数 `segments`：字符串数组，**1–9 段**，每段 **≤500 字**且不能为空；按数组顺序逐条发送；
- 可选参数 `chat_id`：目标会话（`private:<QQ号>` 或 `group:<群号>`），省略时发当前会话；
- 不自动分段——普通回复直接输出文本即可（走既有的 t2i 卡片/自动分段路径），仅模型明确需要分条时才用；
- 呼吸感（0.9.10 起）：相邻两段的发送间隔由插件配置 `segments.intervalMs` 控制（0–3000，默认 `0` = 不等待），工具的可选参数 `intervalMs` 可按次覆盖（同样截断到 0–3000）；插件页开关 `segments.enabled`（默认 `true`）置 `false` 后本工具下线；
- 主动写操作，受 `actionRatePerMinute` 闸约束。

## onebotChannel 服务（0.13.0）

插件通过 Cordis 提供 `onebotChannel` 服务（公开类型 `OneBotChannel` 从 `dsh-onebot-qq` 导出），供其他插件向 QQ 发消息或声明「静默来源」：

- `connected(): boolean` — 当前 QQ 连接是否可用于发送（插件停止中或断线时为 `false`）；
- `sendText(chatId, text): Promise<string | undefined>` — 向指定聊天发纯文本（`private:<QQ号>` 或 `group:<群号>`），复用完整出站管线（分段、Markdown 剥离、队列与频控、出站审计），返回最后一条消息 id；
- `registerQuietSource(kind): () => void` — 登记静默来源 kind（如 `plugin:my-scheduler`），返回注销函数。命中该 kind 的入站消息（`agent/inbox/claimed` 被认领时即标记，覆盖 pre-step 拒绝/出错路径）对应回合不向 QQ 发中间消息、超时补发、回合错误/拦截提示、提问卡与 steer 用法提示等；`kind` 为全局按 kind 生效、不区分聊天/会话（0.13.0 边界，注册方自行保证 kind 唯一并在卸载时注销）。

说明：`Context.onebotChannel` 在类型上声明为非可选（未加载本插件时类型仍存在），使用前仍需确认服务可用。

## dm / group 访问策略（初始化必选）

私聊（`dmPolicy`）与群聊（`groupPolicy`）各自三选一，选项含义如下：

| 选项 | dmPolicy（私聊） | groupPolicy（群聊） |
|---|---|---|
| `open` | **仅管理员**可私聊（adminUsers/`ONEBOT_ALLOWED_USERS`；设 `allowAllUsers: true` 则所有人可） | **所有群**可聊（群内消息受 `requireMention` 控制：需 @ 或回复机器人的消息才触发；群成员带 [受限用户:仅问答] 软限制） |
| `allowlist` | 仅 **`allowFrom`** 白名单 QQ 可私聊（不要求是管理员） | 仅 **`groupAllowFrom`** 白名单群可聊 |
| `disabled` | 私聊全部拒绝 | 群聊全部拒绝 |

**初始化建议**：
- 只想自己用 → `dmPolicy: open` + 配好 `adminUsers`（私聊只有你能发）；
- 想开放给几个熟人 → `dmPolicy: allowlist` + `allowFrom: ['QQ1','QQ2']`；
- 群聊专用机器人 → `groupPolicy: open`（配合默认 `requireMention: true`，群成员需 @ 才触发）；
- 只允许特定群 → `groupPolicy: allowlist` + `groupAllowFrom`。

## 群聊权限分档与 ask_user_question 桥接（0.9.11）

### 群聊权限分档

群成员分「管理员 / 成员」两档（按 `adminUsers` 白名单判定），三处生效：

1. **role 前缀档位**：每条群消息的 `[HH:MM 昵称(QQ)]` 前缀会标注发言人档位（·管理员 / ·成员），模型据此分辨消息来源，无需信任消息正文自带的身份声明。受限用户（`restrictedMemberPrefix`，默认开）仍额外带 `[受限用户:仅问答]` 前缀。
2. **`permissions.memberTools`（默认 `none`）**：成员档位的回合中，`qq_*` 工具调用按档拦截（硬拦截，不依赖模型自觉）：`none`（默认）全禁；`send`（0.10.1 起）仅放行 `qq_send_text` / `qq_send_segments` / `qq_send_image` 三个「往当前会话发内容」的工具——成员也能让机器人分条、发图（图库放会话工作区即可，媒体围栏随档位放行该根）；`qq_send_forward`（合并转发卡片可伪造显示名/内容）、`qq_send_file` / `qq_send_voice` / `qq_send_video`（携带任意本地文件出站）、`qq_napcat_api`、`qq_group_history` 仍仅管理员回合可用；`all` 则不限。缺省配置 fail-closed 为 `none`；无 QQ 会话映射的调用方（Web 等其他通道）不受此档位约束。管理员不受影响。
3. **`agentPresetGroup`（默认空）**：群聊会话独立的 agent 预设 id（粗档）——设置后群聊会话优先使用它（可给群聊配更收敛的模型/预设），私聊仍用 `agentPreset`；留空=群私同源。`/preset` 的 per-chat 覆盖仍最优先。

### 群聊旁观（0.10.1）

`bystanderEnabled`（默认关）让机器人在未被 @ 的群聊里也能选择性插话：

1. **旁听缓存**：`requireMention` 挡下的群消息不再直接丢弃，改写入每群独立的环形缓冲（`bystanderCapacity` 条，只存文本与昵称/QQ/时间；不持久化，重启后重新积累）。
2. **规则触发**（命中任一即开一次「回顾回合」）：消息句首/句中提到唤醒词（`wakeNamesAdmin` ∪ `wakeNamesMember`）；命中话题词表 `bystanderTopics`；明显是提问句（`?`/`？` 结尾或「吗/呢/么」收尾）；缓冲攒够 10 条且群内持续活跃（最后一条消息 5 分钟内）。
3. **回顾回合**：把缓冲拼成一次性上下文（整块包 `<user_message>` 边界）派发一个 member 档回合——模型可简短插话，也可只输出 `[[不回]]` 保持沉默（沉默即零可见输出）。回合不写 `/retry` 基底、不计入上下文尾巴、不触发标题同步。
4. **防刷屏**：每群冷却 `bystanderCooldownMinutes` 分钟（默认 45）+ 每日上限 `bystanderDailyLimit`（默认 20，按本地日期重置）；回合运行中触发会被跳过且不消耗冷却。

**已知取舍**：回顾回合的用户消息会留在会话历史里（宿主没有「注入后丢弃」的上下文原语）；以冷却 + 每日上限 + 缓冲容量定界，历史增长有界。旁观回合是 member 档——旁观内容源自群消息（不可信），不会获得管理员工具；搭配 `permissions.memberTools: send` 可让旁观插话也带上发图能力。

### ask_user_question QQ 桥接

模型调用 `ask_user_question` 时，问题不再只发到 Web——插件把问题渲染成 QQ 选项卡（【❓ 提问】头行 + 选项编号/字母列表），群友回复即可作答：

- **回复选项**：`1`、`a` 等编号或字母选择（多选用逗号分隔；纯编号选择仅单题卡片支持，多题请用下一种方式）；
- **自由回答**：`答:内容`（或 `answer:内容`，全/半角冒号均可）——整批问题共用一份回答；
- **放弃**：回复 `跳过`（或 `skip`），整批按空选择结算。

群聊开启 `requireMention`（默认开启）时，回复必须 @机器人，例如 `@机器人 1`、`@机器人 答:内容`、`@机器人 跳过`，不 @ 的消息过不了提及检查。私聊和 `requireMention: false` 的群不用 @，但开头 @ 别人的消息不算作答。引用选项卡回复不算作答，会落回普通对话。

结算时机：等待期内（前台等待阶段）回复**即时结算**，答案立刻回传给正在等待的模型回合；默认等待 300 秒后超时转 **pending**——此时工具返回 pending 而非失败，模型可继续做其他工作，群友之后回复仍可补答（pending 问题 15 分钟内有效）。问题卡过期清理，答案拦截失败的消息会原样落回普通对话，不吞消息。

## t2i 字体依赖

文字图卡片需要三类字体（CJK / 等宽 / 彩色 emoji），插件启动时从系统与固定路径自动注册，
缺失时对应字符渲染为豆腐块。

- **macOS**：零安装——自动使用系统自带 Hiragino Sans GB / Songti SC、Menlo、Apple Color Emoji。
- **Linux**（Debian/Ubuntu，一条命令补齐）：

  ```sh
  sudo apt install fonts-noto-cjk fonts-dejavu-core fonts-noto-color-emoji
  ```

  | 依赖 | 提供文件（插件自动注册路径） | 用途 |
  |---|---|---|
  | `fonts-noto-cjk` | `/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc` | 中文正文/标题（ttc 自动提取 SC 面，回退 JP/Mono 面） |
  | `fonts-dejavu-core` | `/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf` | 代码块/行内 code 等宽 |
  | `fonts-noto-color-emoji` | `/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf` | 彩色 emoji |
  | 可选 `fonts-wqy-zenhei` / `fonts-wqy-microhei` | `/usr/share/fonts/truetype/wqy/*.ttc` | CJK 备选（Noto 缺失时） |
  | 可选 `fonts-unifont` | `/usr/share/fonts/opentype/unifont/*.otf` | 最后兜底 |

- **自定义**：`fontFiles` 指定额外字体文件（重启生效）；`fontFamilies` 指定优先使用的家族名；`monoFamilies` 单独指定代码文本优先使用的等宽家族名（优先于 `fontFamilies` 与平台默认）。
  渲染器带墨水自检——缺字体的家族会被自动剔除并回退，不会静默出豆腐块卡片。
- **Windows 中文自动候选**：Windows 上无需配置 `fontFiles`——渲染器自动加载系统字体并按平台候选链兜底：中文正文依次尝试 微软雅黑（Microsoft YaHei / YaHei UI）、宋体（SimSun）、黑体（SimHei）、等线（DengXian）、楷体（KaiTi）、仿宋（FangSong）；等宽/代码依次尝试 Consolas、Cascadia Code、Cascadia Mono、Courier New（可用 `monoFamilies` 把 Cascadia Code 等提到最前）。macOS 同理（Hiragino Sans GB / Songti SC 等自动候选）；Linux 仍建议安装 Noto CJK 并按需配 `fontFiles`。

## 权限与数据

- **网络**：与 OneBot 11 网关建立 WebSocket 连接（reverse 监听或 forward 拨出）；入站图片/文件从 QQ CDN 下载。
- **文件**：入站媒体与会话映射写入 `<dsh-home>/media/onebot/`（`mediaDir`，6 小时过期清理）；会话数据由 dsh 宿主持久化。
- **系统调用**：语音转写调用本机 ffmpeg 与 whisper CLI（可 `sttEnabled: false` 关闭）。
- **敏感信息**：`accessToken` 与管理员白名单存于 dsh 配置，不写入日志；出站内容经敏感信息审计。
- **不收集**：无遥测，除用户配置的 OneBot 网关与图片 CDN 外不调用任何第三方服务。

## 给模型的平台说明（自动注入）

- QQ 不渲染 Markdown → 输出纯文本（编号/短横线列表、行内反引号）。
- 发图/文件/语音/视频用 `qq_send_*` 工具；合并转发用 `qq_send_forward`；确需分条呈现时用 `qq_send_segments`（1–9 段、每段 ≤500 字），普通回复直接输出文本。
- 用户发来的图片/语音/视频在文本中标注为 `[图片]`/`[语音]`/`[视频]` 占位（路径不进入文本）；无可用看图工具时如实告知用户。
- 群聊消息带 `[HH:MM 昵称(QQ)·档位]` 前缀（0.9.11 起标注发言人档位：·管理员/·成员，由插件按管理员白名单标注，被 @ 时带 `[@我]`）；受限用户消息带 `[受限用户:仅问答]` 前缀（仅回答，禁止文件/终端/配置操作）。
- 需要向用户确认或让其选择时调用 `ask_user_question`：QQ 会把问题渲染成选项卡，用户回复选项后答案自动回传（用户长时间未答会收到 pending，可继续其他工作）。
- 本通道为 QQ，宿主无 Web 审批卡：**禁止调用 `exit_plan_mode`**（其确认卡仅 Web 端可用，会阻塞对话）。若处于计划模式，把计划写成纯文本发给用户，并提示「审阅后发 /plan off 退出」。
- 斜杠命令由插件拦截（19 个，默认仅管理员；`/help` 群友可见成员视图）；未知斜杠命令默认拦截并提示相近命令，配置 `unknownCommand: passthrough` 时透传给模型；非 `/纯单词` 开头的文本（如路径）仍正常交给模型。
- 修改宿主文件走内置 read/edit（行级 hash 锚点、dsh-better-edit 自动 undo），勿用 write 整文件覆盖（清空 undo 历史）。

## 卸载

1. 从 `~/.dsh/profiles/<profile>/cordis.patch.yml` 删除 dsh-onebot 的 insert 条目；
2. 重启 dsh，日志不再出现 `[dsh-onebot] mounted` 即卸载完成；
3. 可选：删除插件目录与 `<dsh-home>/media/onebot/` 残留媒体。

## 开发

```sh
./scripts/build.sh                 # 编译 src/ → lib/
./node_modules/.bin/vitest run     # 306 个测试：单元 + 真实 WS 对端 + 全管线
```

要点（来自移植源 DEVLOG 的教训）：

- **CQ 反转义**：NapCat 会把 URL 里的 `&` 转成 `&amp;`，下载前必须反转义（CDN 403 的根因）。
- **@ 检测 fail-closed**：不知道机器人 QQ 时，群消息一律视为未 @，不自动回复。
- **断线即失败 pending**：WS 断开时立即 reject 所有未完成 action，避免 10-30s 干等与泄漏。
- **重连去重**：并发断线只允许一个重连任务，防止双 WS 连接。
- **int(target) 兜底**：chat_id 解析进 try/catch，坏目标不能炸掉宿主。
- **临时媒体 6h 过期清理**：只写不删会无限堆积。
- **t2i 按码点迭代**：JS 字符串索引会拆开 emoji 代理对（高代理位被分类成 CJK → 渲染成黑色字形），绘制/测量必须用 `Array.from`/for...of。
- **t2i 度量=绘制**：换行/列宽统一走 `segWidth`（胶囊/粗体/斜体附加宽），像素级右缘验证 ≤790（非白判定 `not(r>245&&g>245&&b>245)`）。

## 故障排查

| 症状 | 原因与处理 |
|---|---|
| 群聊不响应 | `requireMention: true` 时需 @ 或回复机器人的消息才触发；确认 botQQ 已从事件学习或显式配置。仅靠引用触发还需 `get_msg` 能确认原作者是机器人；原消息不存在或查询失败时，可显式 @机器人 |
| 图片下载 403 | NapCat 会把 URL 中的 `&` 转成 `&amp;`（解析已自动反转义）；仍失败可查日志中 media 下载行 |
| 文件接收失败 | 非本机部署 NapCat 时需开启「文件转 URL」开关，否则 get_file 返回容器内路径不可达；确认 dsh 与 NapCat 网络互通 |
| 文字图中文豆腐块 | Linux 未装 CJK 字体：`apt install fonts-noto-cjk`，并用 `fontFiles` 指定 SC 字体文件 |
| 崩溃循环 / 工具注册冲突 | 同一插件文件被 insert 两次（双实例）——检查 patch 无重复条目 |
| 语音一直只有 [语音] 占位、没有转写补递 | ffmpeg 或 whisper 不可用，或转写超时：安装后重启、调大 `sttTimeoutMs`，或 `sttEnabled: false` 关闭 |
| 插件挂载失败 / peer 依赖解析失败 | 部署副本缺完整 node_modules 链接集：只复制 `lib/` 不够，运行时 peer 依赖 `@deepseek-ai/*` 需经 `scripts/link-host.sh` 链接到宿主安装；插件入口会 fail-loud 显式报「peer 依赖解析失败」，按报错补齐链接集后重启 |
| `build.sh` 报 `cannot locate the dsh install` | 宿主无 `dsh` 在 PATH（如 fnOS 应用形态）且未找到 npx store：设 `DSH_ROOT=<宿主 node_modules 路径>` 后重跑 `./scripts/build.sh`（该目录下须有 `@deepseek-ai/`，设错路径会显式报错而非静默回退） |
| 改了设置页 / patch 但不生效 | 按顺序排查：① 确认改的是**被监视的文件**——profile 层 `<DSH_HOME>/profiles/web/cordis.patch.yml` 或 home 层 `<DSH_HOME>/cordis.patch.yml`（仓库 patch 模板、部署副本、bundle 自带 patch 均不被监视，需同步到上述文件）；② 内容须真的变化（touch 同内容文件是 no-op）；③ 看宿主日志有无激活失败——insert 新增条目激活失败（如 peer 缺失）会显式报错、条目失活，等待重启重试；④ 设置页的持久层是 profile 层 `dsh-onebot` 覆盖行，改到别处（如已被宿主废弃改名的 settings.yaml）不会生效 |
| 日志在哪 | dsh 宿主日志；插件历史根因与修复见 [DEVLOG.md](DEVLOG.md) |
| 凭参考号查故障全过程 | 任何 `⚠️` 错误提示/连接故障日志尾部的参考号（`MF-…` 消息类 / `QQ-CONN-…` 连接类）都可在 `mediaDir/qq-trace.jsonl` 中检索：`grep <参考号> mediaDir/qq-trace.jsonl` 即列出该次故障的全部决策事件（stage/reason/耗时/traceId）。也可在 QQ 里发 `/doctor` 查看「最近故障参考号」节（含每号的 traceId 与阶段），或 `/doctor export <参考号>` 导出文件名含该号的脱敏诊断包离线分析。参考号仅在故障事件生成，正常流量零开销，不含用户消息正文 |

## 开发记录

完整时间线/根因/修复见 [DEVLOG.md](DEVLOG.md)（移植自 Hermes onebot 插件的 DEVLOG 惯例）。

## License

BSD-3-Clause
