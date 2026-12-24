/**
 * The chat↔agent bridge: one Agent per QQ chat, inbound message pipeline
 * (policy → parse → media → STT → quote/forward expansion → followup),
 * outbound delivery driven by session events (assistant/message, turn/end),
 * typing indicator, per-chat send ordering, and chat→session mapping
 * persistence for restart resume. Ported from the Hermes OneBotAdapter
 * gateway-interaction half onto the dsh headless-runner agent pattern.
 * @module dsh-onebot/bridge
 */

import type { AgentRegistry, ModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmProviderInfo } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { realpath } from 'node:fs/promises'


import type { OneBotConnection, OneBotEvent } from './connection.js'
import type { MediaStore } from './media.js'
import type { Transcriber } from './stt.js'
import type { MediaRef } from './cq.js'
import type { ChatId, PromptStyle, UserRole } from './chat.js'
import { buildChatId, classifyUserRole, splitChatId } from './chat.js'
import type { AccessPolicyConfig } from './chat.js'
import { buildPlatformPrompt } from './prompt.js'
import { PromptLoader } from './prompt-setup.js'
import { ChatTails, buildGreetingPrompt } from './chat-tails.js'
// T7 (PR port 入站连发合并)：排队+合并独立模块（开关关闭时不实例化）。
import { InboundScheduler } from './inbound-queue.js'
import { isSilenceText } from './interim.js'
import { registerTools } from './tools.js'
import { tryHandleCommand as routeCommand, STEER_ACCEPTED_NOTICE, type CommandContext } from './commands.js'
import { resolveNoticeText, type NoticeTexts } from './notices.js'
import { relayHostCards as relayCards, type CardRelayContext, type RelayQuestionCall } from './card-relay.js'
import { ASK_USER_TIMEOUT_SECONDS, registerAskUserTool, type AskUserAnswer, type UserQuestionsPort } from './ask-tool.js'
import { holdForegroundWait, type AttachWaitPort, type ForegroundHold, type ForegroundQuestionRequest } from './ask-foreground.js'
import { parseQuestionAnswer } from './question-answer.js'
import { OutboundPipeline } from './outbound.js'
// 群聊旁观 (#58)：未通过 @ 门控的群消息进旁听缓冲，规则触发回顾回合。
import { BystanderTracker, BYSTANDER_DEFAULTS, type BystanderSettings } from './bystander.js'
import type { ForwardNodeInput, OutboundSegment, SendOptions } from './outbound.js'
import { ChatRegistry, SessionWriteHandleOwnedError } from './registry.js'
import type { ChatAgent } from './registry.js'
import { InboundPipeline, normalizeOneBot11 } from './inbound.js'
import type { InboundMessageInfo, NormalizedInbound, QuotedMessageData } from './inbound.js'
import { InterimTracker } from './interim.js'
import { DeferredDelivery } from './deferred.js'
import { DEFAULT_DEFERRED_TIMEOUT_MS } from './deferred.js'
import { describeError, errorStack } from './errors.js'
import { currentTrace, newTraceId, runWithTrace, TRACE_REASONS } from './trace.js'
import type { TraceSink, TraceScope } from './trace.js'
import { runInjectRound, currentInjectRound, isWriteAction, INTERCEPTED_MESSAGE_ID } from './inject.js'
import type { InjectChannel } from './inject.js'
import type { InboundRecorder } from './record.js'
import { healthReport, exportDiagnostics, redactSnapshot } from './health.js'
import type { HealthDeps } from './health.js'
import { FailureRefRegistry, failureRefSuffix } from './ref.js'
import type { FailureRefKind } from './ref.js'
import type { TraceStage } from './trace.js'

export interface OneBotChannel {
  connected(): boolean
  sendText(chatId: ChatId, text: string): Promise<string | undefined>
  registerQuietSource(kind: string): () => void
}

/** T2 (P1): the queue notice sent to a chat when a message arrives while its
 * task is running under the default 'queue' policy — at most ONE per running
 * turn (the flag resets at turn/end) so a burst of queued messages never
 * spams the chat. Exported for the deterministic text wait in tests. */
export const QUEUE_NOTICE_TEXT = '⏳ 当前任务运行中，新消息已排队，将在当前任务结束后依次处理。'

/** T2-B2: how long a relayed ask_user_question batch stays interceptable —
 * after this the bridge stops treating plain replies as answers (the host's
 * continued-state question may still be answered from the Web card). */
export const QUESTION_TTL_MS = 15 * 60 * 1000
/** T2-B3: the auto-receipt sent when a QQ reply settles an ask_user_question batch. */
export const ANSWER_ACCEPTED_NOTICE = '✔ 已提交回答'

/** Resolved runtime configuration for the bridge. */
export interface BridgeConfig {
  botQQ: string
  ignoreSelf: boolean
  requireMention: boolean
  /** 群聊 @ 表情回执：群聊被显式 @ 后，回合启动时给该消息贴表情回执（已收到
   *  回执）；仅 NapCat/SnowLuma 支持（set_msg_emoji_like），其他实现静默跳过。
   *  absent/false = 关闭。 */
  reactionOnMention?: boolean
  /** 回执表情 ID（set_msg_emoji_like 的 emoji_id），absent → 178（微笑）。 */
  reactionEmoji?: number
  /** Unknown slash-command handling (R1): 'intercept' (default) consumes the
   * message with a closest-match suggestion or a hint; 'passthrough' restores
   * the old fall-through to the model. */
  unknownCommand?: 'intercept' | 'passthrough'
  interimMessages: boolean
  /** Per-interim auto-recall delay (ms) from each interim's send completion
   * while the turn is still running (QQ recall window ~2 min); absent → 90s.
   * At turn/end the remaining originals are recalled immediately regardless. */
  interimRecallMs?: number
  /** M3-D2b degrade switch: false = send-only interims — no auto-recall
   * timers, no turn/end immediate recall and no summary card (the turn ends
   * with the final text only). Absent/true = the full recall behavior. */
  interimRecall?: boolean
  sendErrorNotice: boolean
  /** T8/#27: auto-receipt notice switches / custom texts — absent or `true`
   * → the default text (0.9.x behavior unchanged); `false` or `''` → not
   * sent; a non-empty string → the custom text. steerAccepted gates the
   * steer-mode auto receipt AND customizes the /steer command confirmation
   * (which stays on regardless — it is a command reply, not an auto
   * receipt); queue gates the once-per-running-turn queue notice. */
  notices?: NoticeTexts
  /** B7: per-chat per-minute sliding-window cap for normal (non-command)
   * messages; absent → 30, 0 disables. */
  rateLimitPerMinute?: number
  restrictedMemberPrefix: boolean
  sensitivePatterns: readonly string[]
  mediaDir: string
  maxImageBytes: number
  maxVoiceBytes: number
  maxFileBytes: number
  textImageThreshold: number
  cardFooter: string
  fontFiles: readonly string[]
  fontFamilies: readonly string[]
  /** T2 (P1): preferred mono family names for code text (t2i); absent → t2i platform defaults. */
  monoFamilies?: readonly string[]
  agentPreset: string
  /** 权限分档 A3: 群聊粗档 preset——设置后群聊会话优先使用该 preset id（私聊
   * 仍用 agentPreset）；absent/空串 = 现行为（群私同源 agentPreset）。 */
  agentPresetGroup?: string
  /** 权限分档 A2: 成员档位工具权限。'none'（缺省）= 成员（非管理员）回合
   * 内全部 qq_* 工具在 execute 前被硬拦截；'send' = 仅放行发往当前会话的
   * 内容类工具（qq_send_text / qq_send_segments / qq_send_image）；'all' =
   * 不限。fail-closed：字段缺失按 'none' 处理。 */
  permissions?: { memberTools?: 'none' | 'send' | 'all' }
  workspacePath: string
  /** T3 (PR port 群工作区)：群聊 chat 的会话默认工作区目录——配置后 group:
   * 前缀 chat 的会话落在群独立目录（per-chat /workspace override 仍最优先，
   * 私聊不受影响）；absent/空串 = 现行为。 */
  groupWorkspacePath?: string
  /** T3 (PR port 退休会话自动恢复)：chat 绑定会话在宿主侧已退休/不存在时，
   * 扫描宿主 sessions 目录找该 chat 可用的最新会话自动重绑；absent/false =
   * 关（默认，维持上游默认行为），开启后探测失败仍静默降级为原行为。 */
  sessionAutoRecover?: boolean
  /** #61 建议 2（启动恢复会话开关）：启动时按 chat-sessions.json mapping 恢复
   * 各 chat 的上次会话；absent/true = 默认（既有行为，零变化）。false = loadMapping
   * 完全跳过启动 resume——不 resume、不 retire、不把 mapping 条目停入
   * evictedChats 作重试载体；首条消息走既有 createChat 新建路径，mapping 经正常
   * 保存流更新为新 id，旧会话日志文件不动（「每次重启都开全新会话」的显式出口）。
   * 改动需重启插件生效。 */
  startupResumeEnabled?: boolean
  /** Max inbound file bytes fetched via QQ direct link / base64 (0 = no cap). */
  maxInboundFileBytes: number
  /** B8c: chats idle longer than this many days are evicted on the next
   * inbound message (0 disables; default 7). Evicted chats keep their
   * chat→session mapping, so a later message resumes the same session. */
  chatIdleEvictDays?: number
  /** T2 (P1): how a new ordinary message is handled while the chat's task
   * (agent turn) is running; absent → 'queue' (the default). 'queue' = the
   * message keeps the 0.8.1 dispatch path (agent.followup queues it as the
   * next turn — consumed AFTER the current turn ends, in arrival order) and
   * the chat gets at most one queue notice per running turn; 'steer' = plain
   * text (no media/quote/forward, non-restricted senders) is submitted as a
   * supplementary instruction into the running turn via the same
   * agent.steer kernel (steerMessage), with a per-message submit notice. */
  newMessagePolicy?: 'queue' | 'steer'
  /** T9-B (用户裁决 2026-10-12)：steer 模式下自动插话的发送者资格档位；
   * absent → 'admin'（缺省）。'admin' = 仅管理员可自动插话；'all' = 所有
   * 非受限发送者均可。不改变 /steer 命令（始终仅管理员）与 queue 模式行为，
   * 也不放宽受限用户软限制（受限消息任何档都排队）。 */
  autoSteerPolicy?: 'admin' | 'all'
  // ---- 群聊旁观 (#58)：五键扁平（面板契约同形），absent = 逐项回落 BYSTANDER_DEFAULTS。
  /** 旁观总开关（默认关）：开启后未通过 @ 门控的群消息进每群环形缓冲，
   * 规则触发（唤醒词/话题词/问句/机会触发）时开一次回顾回合。 */
  bystanderEnabled?: boolean
  /** 每群旁听缓冲条数上限（默认 50）。 */
  bystanderCapacity?: number
  /** 话题词表：消息文本包含任一词即触发回顾（子串匹配，大小写不敏感）。 */
  bystanderTopics?: readonly string[]
  /** 每群两次回顾回合的最小间隔分钟数（默认 45）。 */
  bystanderCooldownMinutes?: number
  /** 每群每日回顾回合上限（本地日期键计数，默认 20）。 */
  bystanderDailyLimit?: number
  /** T3 (P2)：等待模型回复超时阈值（ms）——回合超过该时长没有任何模型输出
   * 时提示超时并登记补发跟踪（deferred delivery），回合完成后向原聊天补发
   * 最终文字（「（超时补发）」前缀，走既有 outbound 管线）；absent →
   * 600000（保守 10 分钟），0 = 关闭超时补发。 */
  deferredTimeoutMs?: number
  /** T4 (PR port 提示词文件)：私聊（dm:）会话的附加设定文件路径（~/ 展开；
   * 内容进 system prompt 的「本会话附加设定」段）；absent/空 = 不注入。 */
  dmPromptFile?: string
  /** T4 (PR port 提示词文件)：群聊（group:）会话的附加设定文件路径；absent/空 = 不注入。 */
  groupPromptFile?: string
  /** T4 (PR port 记忆文件)：记忆文件开关（默认关，裁定口径）；只对私聊生效。 */
  memoryFilesEnabled?: boolean
  /** T4 (PR port 记忆文件)：记忆文件路径列表（~/ 展开；单文件 8000 字符、
   * 总量 12000 字符截断）。 */
  memoryFiles?: readonly string[]
  /** T4 (PR port 上下文尾巴)：/new 把上一会话最后几句带进新会话（默认关，
   * 裁定口径；落盘 mediaDir/chat-tails.json）。 */
  chatTailsEnabled?: boolean
  /** 入站消息给模型看的格式：absent/'tag' = <user_message> 信封 + [HH:MM …]
   * 前缀（既有行为，逐字节不变）；'plain' = 自然语言抬头 + 原话每行缩进两个
   * 全角空格（平台提示词、引用/转发展开、旁听回顾、出站复读切除跟着换）。 */
  promptStyle?: PromptStyle
  /** T7 (PR port 入站连发合并)：入站排队+连发合并开关（默认关，裁定口径）；
   * absent/false = 不排队不合并，handleInbound 走既有路径，与上游逐字节
   * 等价。开启后每会话一条串行链，同会话紧挨的消息并成一条投递（斜杠命令
   * 不合并、注入消息不排队不合并直接串行），全局积压 50 条超限丢弃并 warn。 */
  inboxQueueEnabled?: boolean
  /** T7 (PR port 入站连发合并)：合并窗口毫秒数——最后一条进来后等这么久再
   * 投递，从首条算起最多按 inboxQueueMaxWaitMs 封顶；absent → 600。仅在
   * inboxQueueEnabled 开启时生效（开关与延迟设置项同一配置组）。 */
  inboxQueueDelayMs?: number
  /** 连发合并总封顶毫秒数——从同会话首条消息算起最多等这么久就合并投递；
   * absent → 3000；0 = 不封顶（仅等合并窗口）。仅在 inboxQueueEnabled 开启时生效。 */
  inboxQueueMaxWaitMs?: number
  /** T24 (PR port 会话标题同步)：QQ 用户消息派发回合后触发宿主会话标题刷新
   * （每条消息一次，等价宿主自动标题 all-prompts 的原行为——QQ 派发的
   * source.kind 'plugin:dsh-onebot' 不触发宿主 onUserMessage，本开关补上）；
   * absent/false = 关（默认，裁定口径）。用户在宿主里钉住的标题
   * （snapshot.source.kind==='user'）永不覆盖；服务未部署或刷新失败静默
   * 降级（warn 日志），绝不冒泡进派发主流程。 */
  titleSyncEnabled?: boolean
}

/** T24 (PR port 会话标题同步)：宿主 dsh-session-title 服务的最小结构面
 * （不 import 宿主包类型——宿主包不在本插件构建/测试依赖里，同
 * userQuestions 的结构化复刻手法）。get() 读当前标题快照（undefined = 尚
 * 无标题；source.kind 'user' = 用户在宿主里手动钉住，refresh 的语义是故意
 * 解除钉住——钉住态绝不调）；refresh() 触发 provider 重新生成标题。
 * 服务未部署（宿主摘除 session-title 插件）时取不到 = 同步跳过，不崩。 */
export interface SessionTitlePort {
  get(session: Session): { source?: { kind?: string } } | undefined
  refresh(session: Session): Promise<unknown>
}

/** W1 trace/config extensions: the observability knobs ride as optional
 * members (same pattern as the W2-②③ gate keys) so the declared BridgeConfig
 * shape above stays untouched; absent = the feature is off (0.6.0 behavior). */
export interface TraceBridgeConfig {
  /** W1: decision-trace sink; absent/disabled = no traceIds, no jsonl, zero
   * behavior difference vs 0.6.0. */
  trace?: TraceSink | undefined
  /** W1/T5: inbound recorder (recordInbound); absent = recording off. */
  recorder?: InboundRecorder | undefined
  /** W1/T5: inject channel (injectEnabled, DEBUG-ONLY); absent = channel off. */
  inject?: InjectChannel | undefined
}

/** Agent-preset service (dsh-agent-presets): joins agents to a preset composition. */
export interface AgentPresetsLike {
  /** The preset id a new session gets when none is named (deployment default). */
  readonly defaultId: string
  /** Resolve one preset by id (undefined = default); throws when no root supplies it. */
  resolve(id?: string): Promise<{ id: string }>
  mount(agentCtx: unknown, id?: string): Promise<{ id: string }>
}

/** Structural slice of one logged session event the /session preview reads
 * — only the preview's fields are named, and the host's SessionEvent (whose
 * 'user/message' payload is a UserMessage) satisfies it. */
export interface SessionPreviewEvent {
  type?: string
  data?: {
    agentPreset?: string
    source?: { kind?: string }
    content?: readonly { type?: string; text?: string }[]
  }
}

/** Narrowed read handle over one stored session (dsh-session-persistence's
 * `SessionHandle` from `open(id, 'read')`): the /session preview reads the
 * immutable header plus a small event prefix and then MUST close the handle
 * (AsyncDisposable — a leaked read handle pins backend resources). */
export interface SessionReadHandleLike {
  readonly header: { createdAt?: number; agentPreset?: string }
  read(offset?: number, length?: number): Promise<{ events: readonly SessionPreviewEvent[] }>
  close(): Promise<void>
}

/** Durable session persistence (dsh-session-persistence): cold-read what a session recorded. */
export interface SessionPersistenceLike {
  /** Existence probe (dsh-session-persistence 0.1.6 `stat`): resolves the
   * stored snapshot, or undefined when the id owns no durable log. Replaces
   * the retired host `inspect` convenience. */
  stat(id: SessionId): Promise<object | undefined>
  /** Open an existing stored session for reading: 'read' never takes write
   * ownership and works while a live writer holds the session. */
  open(id: SessionId, access: 'read'): Promise<SessionReadHandleLike>
}

/** Workspace environment store (dsh-workspace 0.4.0-alpha.1+): a Workspace no
 *  longer stores its directory; its default environment's main directory is
 *  the one new Sessions start in. */
export interface WorkspaceEnvironmentStoreLike {
  mainDirectory(id: string): string
}

/** Workspace registry (dsh-workspace): durable workspace membership.
 *  0.4.0-alpha.1 removed `Workspace.path` in favor of `defaultEnvironmentId`
 *  plus `registry.environments.mainDirectory(id)`; both fields stay optional so
 *  one code path serves old and new hosts. */
export interface WorkspaceLike {
  id: string
  /** Legacy host (<0.4.0-alpha.1): the workspace's stored directory. */
  path?: string
  /** DSH >=0.4.0-alpha.1: id of the workspace's default environment. */
  defaultEnvironmentId?: string
  sessionIds: readonly string[]
  attachSession(sessionId: string): Promise<void>
}

/** Workspace registry (dsh-workspace): durable workspace membership. */
export interface WorkspaceRegistryLike {
  resolveByPath(path: string): Promise<WorkspaceLike | undefined>
  create(path: string, title?: string): Promise<WorkspaceLike>
  list(): WorkspaceLike[]
  /** DSH >=0.4.0-alpha.1 environment store (absent on older hosts). */
  environments?: WorkspaceEnvironmentStoreLike
}

/** Resolve one workspace's directory across host versions: the default
 *  environment's main directory when the host owns environments
 *  (0.4.0-alpha.1+), otherwise the legacy `path`. Undefined when neither
 *  yields a usable spelling (callers display a fallback or skip the entry). */
export function workspaceDirectory(registry: WorkspaceRegistryLike | undefined, workspace: WorkspaceLike | undefined): string | undefined {
  if (workspace === undefined || workspace === null) return undefined
  const environmentId = workspace.defaultEnvironmentId
  const environments = registry?.environments
  if (typeof environmentId === 'string' && environmentId !== '' && environments !== undefined && environments !== null && typeof environments.mainDirectory === 'function') {
    try {
      const directory = environments.mainDirectory(environmentId)
      if (typeof directory === 'string' && directory !== '') return directory
    } catch {
      // An environment record may be absent on a partially migrated registry;
      // fall through to the legacy spelling.
    }
  }
  return typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : undefined
}

/** Default model service (dsh-agent-default-model): read/save the default selection. */
export interface AgentDefaultModelLike {
  currentSelection(): ModelSelection | undefined
  saveSelection(next: ModelSelection): Promise<void>
}

/** Live model-catalog port (M2-C5b): the only llm surface the command domain
 * reads (/model). index.ts implements it over a live llm-service lookup so
 * late-registered providers stay visible; commands never touch Context. */
export interface LlmCatalogPort {
  listProviders(): LlmProviderInfo[]
  listModels(provider: string): Promise<LlmModelInfo[]>
}

/** Session-event feed port (M2-C5b): the narrowed event-bus surface the bridge
 * subscribes to, replacing the whole-plugin Context. index.ts satisfies it
 * with the host context itself (its event-bus `on` IS the implementation); the
 * BridgeDeps field keeps the historical name `ctx` because existing test
 * assemblies pass the host context directly. */
export interface SessionEventPort {
  on(type: 'session/event', handler: (session: Session, event: SessionEvent) => void): () => void
  on(type: 'session/flush', handler: (session: Session) => void): () => void
}

/** Services the bridge needs (M2-C5b: the plugin Context enters only through
 * the two explicit ports below — session events and the /model catalog). */
export interface BridgeDeps {
  ctx: SessionEventPort
  /** Resolves once the host's boot-time configuration (the loader service) is
   * fully applied; index.ts owns the 'loader' lookup and swallows its errors.
   * Absent in test assemblies = no gate (matches the previously swallowed
   * lookup). Must not reject. */
  hostReady?: (() => Promise<void>) | undefined
  /** Live model-catalog port for /model (M2-C5b); index.ts implements it over
   * the live llm service. Absent only in assemblies that never route /model. */
  llmCatalog?: LlmCatalogPort | undefined
  connection: OneBotConnection
  /** The dsh data home (default <home>/.dsh); used to enumerate agent presets. */
  dshHome?: string | undefined
  media: MediaStore
  transcriber: Transcriber
  agents: AgentRegistry
  sessions: SessionStore
  agentPresets: AgentPresetsLike | undefined
  /** Host command runtime: forwards /plan and /permission so QQ reaches the
   * native commands. dsh ≥0.1.5-rc.1: `submittedAttachments` (always pass an
   * empty array) and `signal` are both REQUIRED (the host reads `.length` /
   * `.aborted` unconditionally); the settled return is the
   * `{ commandId, result: { kind, text } }` wrapper (older hosts: flat). */
  commands?: { execute(agent: unknown, line: string, submittedAttachments: readonly unknown[], signal: AbortSignal): Promise<{ kind?: string; text?: string; result?: { kind?: string; text?: string } }> } | undefined
  /** Durable persistence for cold reads: the recorded preset at resume and
   * the /session list's per-item content previews; absent = config/default
   * fallback and preview-less list items. */
  sessionPersistence: SessionPersistenceLike | undefined
  workspaceRegistry: WorkspaceRegistryLike | undefined
  agentDefaultModel: AgentDefaultModelLike | undefined
  defaultModel: (() => ModelSelection | undefined) | undefined
  /** T2-B3: the host userQuestions service — settles intercepted QQ replies
   * against the chat's continued-state ask_user_question. Absent (test
   * assemblies / unexpected hosts) = answer interception stays disabled and
   * every reply flows into the conversation normally. */
  userQuestions?: UserQuestionsPort | undefined
  /** T24/T27: the host session-title service (dsh-session-title). Read by
   * name via a tolerant lookup in index.ts (deliberately NOT a cordis inject
   * dependency — inject is hard, a missing service would keep the whole
   * plugin from loading). Absent (title plugin removed / test assemblies) =
   * title sync is skipped — no crash, no load failure. */
  sessionTitle?: SessionTitlePort | undefined
  config: BridgeConfig & TraceBridgeConfig
  policy: AccessPolicyConfig
  /** W1/T5 health: the ALREADY-redacted plugin config snapshot (secrets
   * replaced by 已配置/未配置 — see health.redactSnapshot). Absent = the
   * /healthcheck diagnostics export renders without a config section. */
  configSnapshot?: (() => Record<string, unknown>) | undefined
  /** Log line callback (level, message). */
  log(level: 'info' | 'warn' | 'error' | 'debug', message: string): void
}

/**
 * Bridge between OneBot events and dsh agents. Create via the constructor and
 * call start() from the plugin's effect; call stop() on disposal.
 */
/** #62: rate limit and user-visible message when a session write handle is
 * held by another instance (e.g. after hot reload). */
const WRITE_HANDLE_NOTICE_COOLDOWN_MS = 5 * 60 * 1000
const WRITE_HANDLE_OWNED_NOTICE = '当前会话正被另一个实例占用，为避免丢失上下文未新建会话，请重启 DSH 宿主后再试。'

export class ChatBridge {
  private readonly deps: BridgeDeps
  /** Outbound pipeline (D1-PR2): the same-name bridge methods below delegate here. */
  private readonly outbound: OutboundPipeline
  /** The chat↔session registry (D1-PR3): chats/bySession dual index, the
   * persistence pair, per-chat settings and the create/resume assembly. */
  private readonly registry: ChatRegistry
  /** Inbound pipeline (D1-PR4): normalizeOneBot11 + the policy→media→quote→
   * dispatch path; the same-name bridge methods below delegate here. */
  private readonly inbound: InboundPipeline
  /** Interim domain (D1-PR5): the assistant/message interim routing, the
   * per-message recall timers and the turn/end settlement. */
  private readonly interim: InterimTracker
  /** T3 (P2): the deferred-delivery tracker (超时补发) — timeout timers, the
   * JSONL registry, bounded send retries and restart recovery. */
  private readonly deferred: DeferredDelivery
  /** T4 (PR port 提示词文件/记忆文件)：dm/group 提示词文件与记忆文件的
   * 读取与组装（mtime 失效缓存；记忆只喂私聊）。 */
  private readonly prompts: PromptLoader
  /** T4 (PR port 上下文尾巴)：/new 前的上一会话尾巴（防抖落盘 mediaDir/
   * chat-tails.json；默认关）。 */
  private readonly tails: ChatTails
  /** T7 (PR port 入站连发合并)：入站排队+合并调度器；开关关闭（默认）时为
   * undefined，handleInbound 保持既有路径（上游逐字节等价）。 */
  private readonly inboundQueue: InboundScheduler | undefined
  /** T4 (P3): the bounded registry of recent fault references — every minted
   * QQ-CONN-/MF- number is recorded here for the /healthcheck report and the
   * diagnostics archive file name. */
  private readonly failureRefs = new FailureRefRegistry()
  /** Live registry indexes — the inbound/outbound/interim/turn links keep
   * reading them through these same-name views. */
  private get chats(): Map<ChatId, ChatAgent> { return this.registry.chats }
  private get bySession(): Map<string, ChatId> { return this.registry.bySession }
  private sessionEventOff: (() => void) | undefined
  private sessionFlushOff: (() => void) | undefined
  /** W1: chat-level traceId association table — session events arrive on a
   * different async chain than the inbound pipeline, so dispatchFollowup
   * records the initiating traceId per chat here and onSessionEvent reads it
   * back (agent 回复事件归属发起 traceId). Last dispatch wins; entries are
   * dropped when the chat is removed. Not cleared at turn/end: the interim
   * settle loop sends the final reply AFTER turn/end, and clearing there
   * would orphan exactly that reply's outbound events. One entry per chat
   * id (bounded by the chat population), so growth is not a concern. */
  private readonly traceByChat = new Map<ChatId, string>()
  /** T3-board /silent: per-chat silence window (epoch-ms until; no entry =
   * not silenced). The Map is the hot-path READ cache (the QQ message probe
   * stays IO-free); the durable copy is ChatSettings.silentUntil (registry),
   * which rides chat-sessions.json — a restart re-arms a running window and
   * /new keeps it. Writes go through setSilentUntilImpl (memory + settings +
   * debounced save); a bare /silent clears both copies explicitly. */
  private readonly silentUntil = new Map<ChatId, number>()
  /** 群聊旁观 (#58)：每群旁听环形缓冲 + 冷却/每日上限记账。惰性判定，
   * 零定时器；缓冲不持久化（易失的「最近发生了什么」，重启后重新积累）。 */
  private readonly bystander = new BystanderTracker()
  /** W1/T5: chatId → the traceId of the chat's unsettled INJECTED round
   * (independent of the trace sink, so the dry-run guard covers the async
   * agent reply even with tracing off). Cleared by a real dispatch to the
   * chat or when the chat is removed. */
  private readonly injectRoundByChat = new Map<ChatId, string>()
  /** T2 (P1): chats that already got the QUEUE_NOTICE_TEXT for their current
   * running turn (one notice per turn; cleared at turn/end and on chat
   * removal — bounded by the chat population). */
  private readonly queueNoticeChats = new Set<ChatId>()
  private readonly quietSessions = new WeakSet<Session>()
  private readonly quietSourceKinds = new Set<string>()
  /** #62: per-chat last-sent timestamp for WRITE_HANDLE_OWNED_NOTICE. */
  private readonly writeHandleNoticeAt = new Map<ChatId, number>()
  /** T2-B2: the chat's outstanding ask_user_question batch, keyed by chat id
   * (memory only — a restart loses it and the model re-asks). Populated from
   * the card relay's onQuestionCall, consumed by interceptQuestionAnswer,
   * cleared on settle (user-question-reply event), chat removal and the TTL. */
  private readonly activeQuestion = new Map<ChatId, RelayQuestionCall & { askedAt: number }>()
  /** T3-board: live foreground answerers keyed by callId — the
   * 'user-questions/request' waterfall listener waits on these for the QQ
   * answer (instant settle: the ask tool returns instead of timing out to
   * pending). Populated by onForegroundQuestionRequest, delivered by
   * interceptQuestionAnswer, cleared on settle, chat removal, bridge stop,
   * and each listener's own deadline/host-signal race. */
  private readonly foregroundWaits = new Map<string, {
    chatId: ChatId
    questions: Array<{ id: string }>
    resolve: (answers: AskUserAnswer[] | undefined) => void
  }>()
  /** Plugin version + git commit, read once for /ver. */
  private pluginVersion: string | undefined
  private pluginCommit: string | undefined
  private stopping = false

  constructor(deps: BridgeDeps) {
    this.deps = deps
    // T4 (PR port 提示词文件/上下文尾巴)：两个新域对象（都不碰网络行为）。
    this.prompts = new PromptLoader({ log: (level, message) => deps.log(level, message) })
    this.tails = new ChatTails({ mediaDir: deps.config.mediaDir, log: (level, message) => deps.log(level, message) })
    // T7 (PR port 入站连发合并)：开关开启才构造调度器（deliver 复用既有
    // handleInboundOnce；injectDeliver 与既有 handleInbound 的注入分支同一
    // 形态——注入回合 ALS 包裹后直通本会话串行链，不排队不合并）。
    this.inboundQueue = deps.config.inboxQueueEnabled === true
      ? new InboundScheduler({
          log: (level, message) => deps.log(level, message),
          deliver: event => this.handleInboundOnce(event, false),
          injectDeliver: event =>
            runInjectRound({ traceId: newTraceId(), intercepted: 0 }, () => this.handleInboundOnce(event, true)),
          ...(deps.config.inboxQueueDelayMs !== undefined ? { mergeWindowMs: deps.config.inboxQueueDelayMs } : {}),
          ...(deps.config.inboxQueueMaxWaitMs !== undefined ? { mergeMaxWaitMs: deps.config.inboxQueueMaxWaitMs } : {}),
        })
      : undefined
    this.registry = new ChatRegistry({
      agents: deps.agents,
      sessions: deps.sessions,
      sessionPersistence: deps.sessionPersistence,
      workspaceRegistry: deps.workspaceRegistry,
      agentPresets: deps.agentPresets,
      defaultModel: deps.defaultModel,
      dshHome: deps.dshHome,
      config: deps.config,
      log: (level, message) => deps.log(level, message),
      isStopping: () => this.stopping,
      onChatRemoved: chat => {
        this.stopTyping(chat)
        // W1/T5: forget the chat's injected round (and its trace mapping).
        this.deps.config.inject?.clearChat(chat.chatId)
        this.traceByChat.delete(chat.chatId)
        this.injectRoundByChat.delete(chat.chatId)
        this.queueNoticeChats.delete(chat.chatId)
        this.activeQuestion.delete(chat.chatId)
        // T3-board: a removed chat cannot answer anymore — give up its
        // foreground waits (listeners release their claims and fall through
        // to the pending path).
        this.abandonForegroundWaits(chat.chatId)
      },
      installChannelScope: (agentCtx, chatId) => this.installChannelScope(agentCtx, chatId),
    })
    this.outbound = new OutboundPipeline({
      getChat: chatId => this.chats.get(chatId),
      connected: () => this.deps.connection.connected,
      selfId: () => this.deps.connection.selfId,
      call: (action, params, chatId) => this.guardedConnectionCall(action, params, chatId),
      isStopping: () => this.stopping,
      log: (level, message) => this.deps.log(level, message),
      config: deps.config,
      // W1: outbound decision events ride the chat's initiating traceId; a
      // write with no mapped trace (proactive tool sends) starts a fresh one.
      trace: (chatId, event) => {
        const sink = deps.config.trace
        if (sink === undefined || !sink.enabled) return
        const mapped = this.traceByChat.get(chatId)
        sink.emit({ traceId: mapped ?? newTraceId(sink.now()), chatId, ...event })
      },
    })
    this.inbound = new InboundPipeline({
      call: (action, params) => this.guardedConnectionCall(action, params),
      selfId: () => this.deps.connection.selfId,
      policy: deps.policy,
      getChat: chatId => this.chats.get(chatId),
      getSettings: chatId => this.registry.getSettings(chatId),
      sweepIdleChats: () => this.registry.sweepIdleChats(),
      media: deps.media,
      transcriber: deps.transcriber,
      tryHandleCommand: (chatId, text, userId, nickname) => this.tryHandleCommand(chatId, text, userId, nickname),
      // T3-board /silent: silence-window probe (reads the in-memory cache
      // backfilled from the persisted ChatSettings at startup; expired
      // entries are pruned from the cache lazily on read — the durable copy
      // expires naturally and is dropped at persist time).
      isSilenced: chatId => {
        const until = this.silentUntil.get(chatId)
        if (until === undefined) return false
        if (until <= Date.now()) {
          this.silentUntil.delete(chatId)
          return false
        }
        return true
      },
      buildBody: (text, media, chatId) => this.buildBody(text, media, chatId),
      expandQuote: (messageId, verifiedData) => this.expandQuote(messageId, verifiedData),
      dispatchFollowup: (chatId, text, role, nickname, options) => this.dispatchFollowup(chatId, text, role, nickname, options),
      // 群聊旁观 (#58)：mention 门 drop 点喂缓冲；seam 可选（旧测试桩缺席 = 零行为）。
      feedBystander: (chatId, entry) => this.feedBystander(chatId, entry),
      interceptBusyTurn: (chatId, text, role, nickname, plain, message) => this.interceptBusyTurn(chatId, text, role, nickname, plain, message),
      interceptQuestionAnswer: (chatId, text) => this.interceptQuestionAnswer(chatId, text),
      sendToChat: (chatId, text) => this.sendToChat(chatId, text),
      log: (level, message) => this.deps.log(level, message),
      config: deps.config,
    })
    this.interim = new InterimTracker({
      sendToChat: (chatId, text, options) => this.sendToChat(chatId, text, options),
      sendMsg: (chatId, segments, options) => this.sendMsg(chatId, segments, options),
      call: (action, params) => this.guardedConnectionCall(action, params),
      chainTail: chatId => this.outbound.chainTail(chatId),
      relayHostCards: (chatId, content) => this.relayHostCards(chatId, content),
      effectiveInterim: chatId => this.effectiveInterim(chatId),
      log: (level, message) => this.deps.log(level, message),
      config: deps.config,
    })
    this.deferred = new DeferredDelivery({
      sendToChat: (chatId, text, options) => this.sendToChat(chatId, text, options),
      isTurnRunning: chatId => this.chats.get(chatId)?.agent.status === 'running',
      takePendingText: chatId => {
        const chat = this.chats.get(chatId)
        if (chat === undefined || chat.loopPending === null) return null
        const text = chat.loopPending
        chat.loopPending = null
        return text
      },
      traceIdFor: chatId => this.traceByChat.get(chatId),
      log: (level, message) => this.deps.log(level, message),
      trace: (chatId, event) => {
        const sink = deps.config.trace
        if (sink === undefined || !sink.enabled) return
        const mapped = this.traceByChat.get(chatId)
        sink.emit({ traceId: mapped ?? newTraceId(sink.now()), chatId, ...event })
      },
      mediaDir: deps.config.mediaDir,
      timeoutMs: deps.config.deferredTimeoutMs ?? DEFAULT_DEFERRED_TIMEOUT_MS,
      // T1 (#27): notices ride through so the timeout notice can be
      // switched/customized (notices.deferredTimeout).
      notices: deps.config.notices,
      isStopping: () => this.stopping,
    })
  }

  /** Start listening: wire connection handlers and the session event feed. */
  start(): void {
    const { connection, ctx: sessionEvents } = this.deps
    // T4 (PR port 上下文尾巴)：预热落盘缓存——不预热的话第一条 push 因缓存
    // 未加载被静默丢掉，首个 /new 必空尾（贡献者版本的移植缺陷，评审修正）。
    if (this.deps.config.chatTailsEnabled === true) this.tails.preload()
    connection.selfId = this.deps.config.botQQ
    this.sessionEventOff = sessionEvents.on('session/event', (session: Session, event: SessionEvent) => {
      this.onSessionEvent(session, event)
    })
    this.sessionFlushOff = sessionEvents.on('session/flush', (session: Session) => {
      void this.onSessionFlush(session)
    })
    connection.onStatus = (connected: boolean) => {
      this.deps.log(connected ? 'info' : 'warn', 'OneBot ' + (connected ? 'connected' : 'disconnected'))
      if (connected) this.outbound.drainPendingSends()
    }
    this.registry.mappingLoaded = this.ready().then(async () => {
      await this.registry.loadRetired()
      await this.registry.loadSwitchable()
      await this.registry.loadMapping()
      // T3-board /silent: replay the persisted still-open silence windows
      // into the in-memory read cache so a restart does not lift a running
      // mute (expired windows were already dropped by loadMapping).
      for (const { chatId, until } of this.registry.silenceWindows()) this.silentUntil.set(chatId, until)
      // T3 (P2): restore deferred-delivery tracking（未完结条目在该会话的
      // 下一次 turn/end 兑现；损坏行降级跳过）。
      await this.deferred.loadPersisted()
    }).then(() => {
      if (this.stopping) return
      this.deps.log('info', 'bridge ready (' + this.registry.chats.size + ' resumed chat(s))')
    })
  }

  /** Stop everything: dispose agents, save mapping, cancel timers. */
  async stop(): Promise<void> {
    this.stopping = true
    if (this.sessionEventOff !== undefined) {
      this.sessionEventOff()
      this.sessionEventOff = undefined
    }
    if (this.sessionFlushOff !== undefined) {
      this.sessionFlushOff()
      this.sessionFlushOff = undefined
    }
    // T7 (PR port 入站连发合并)：连着发合并的定时器一并清掉，别在关闭途中
    // 再投递（开关关闭时本句为 no-op）。
    this.inboundQueue?.stop()
    await this.registry.stop()
    // T3 (P2): disarm the deferred silent-wait timers（pending 条目已落盘，
    // 重启后 loadPersisted 恢复跟踪续投）。
    this.deferred.stopAll()
    // T4 (PR port 上下文尾巴)：强制落盘最后的尾巴（清防抖定时器，别吞最后几句）。
    await this.tails.stop()
    // T3-board: release every foreground wait claim; the listeners fall
    // through (next() → NO_PROVIDER) and the host wait closes on its own
    // deadline → pending, the pre-T3 path. No claim may outlive the bridge.
    for (const wait of this.foregroundWaits.values()) wait.resolve(undefined)
    this.foregroundWaits.clear()
  }

  /** Map an agent session id back to its chat (for model tools). */
  chatForSession(sessionId: string): ChatId | undefined {
    return this.bySession.get(sessionId)
  }

  /** Whether a caller backing an agent session may perform file edits. QQ chats
   * require the currently running turn's initiator to be an admin (role frozen
   * from the dispatch queue at turn/start); non-QQ sessions (Web and other
   * channels) are trusted by default (A1 scoping). Unknown states fail closed
   * as member. */
  canEditFiles(sessionId: string): boolean {
    const chatId = this.bySession.get(sessionId)
    if (chatId === undefined) return true
    return this.chats.get(chatId)?.activeTurnRole === 'admin'
  }

  /**
   * 权限分档 A2（工具硬防线）：one tool-call's permission tier. Reuses the
   * M1-A2 turn-level role (frozen at turn/start, fail-closed member); a caller
   * with no QQ session mapping (Web/other channels) is outside the tier
   * semantics and gets 'all' (A1 scoping); admin turns always get 'all'.
   * Member turns get the configured permissions.memberTools tier, absent
   * config fails closed to 'none' (members blocked).
   */
  memberToolTier(sessionId: string | undefined): 'none' | 'send' | 'all' {
    const configured = this.deps.config.permissions?.memberTools ?? 'none'
    if (configured === 'all') return 'all'
    const chatId = sessionId !== undefined ? this.bySession.get(sessionId) : undefined
    if (sessionId === undefined || chatId === undefined) return 'all'
    return this.chats.get(chatId)?.activeTurnRole === 'admin' ? 'all' : configured
  }

  /**
   * Outbound media fence roots for one agent session's current turn (M1-A3b):
   * the plugin media dir always, plus the chat's workspace directory when the
   * turn may actually send media — admin turns always (#59: member turns with
   * permissions.memberTools 'send'/'all' get it too, so a workspace gallery is
   * reachable exactly when the send tools are). The role reuses the M1-A2
   * turn-level semantics (canEditFiles: frozen at turn/start, fail-closed
   * member); a session with no known chat stays mediaDir-only — the media gate
   * itself fails closed. Roots are realpath-normalized here; the MediaStore
   * fence re-checks containment (the double check is harmless).
   */
  async mediaSendRoots(sessionId: string | undefined): Promise<{ roots: string[]; isTurnAdmin: boolean }> {
    const isTurnAdmin = sessionId !== undefined && this.canEditFiles(sessionId)
    const chatId = sessionId !== undefined ? this.bySession.get(sessionId) : undefined
    const candidates = [this.deps.config.mediaDir]
    if (chatId !== undefined && (isTurnAdmin || this.memberToolTier(sessionId) !== 'none')) {
      candidates.push(this.effectiveCwd(chatId))
    }
    const roots: string[] = []
    for (const root of candidates) {
      try {
        roots.push(await realpath(root))
      } catch {
        roots.push(root) // missing root: kept as-is; the fence skips it (cannot contain anything)
      }
    }
    return { roots, isTurnAdmin }
  }

  /** Whether the connection is usable for sends. */
  get connected(): boolean {
    return this.deps.connection.connected
  }

  channelPort(): OneBotChannel {
    return {
      connected: () => !this.stopping && this.connected,
      sendText: (chatId, text) => this.sendSegments(chatId, [{ type: 'text', data: { text } }]),
      registerQuietSource: kind => {
        if (typeof kind !== 'string' || !kind.trim()) {
          throw new TypeError('quiet source kind must be a non-empty string')
        }
        this.quietSourceKinds.add(kind)
        return () => { this.quietSourceKinds.delete(kind) }
      },
    }
  }

  /**
   * Send plain text to a chat with the full outbound pipeline (forward
   * blocks, Markdown strip, sentence splitting).
   * @param chatId - target chat.
   * @param text - model-produced text.
   * @param options - optional reply target.
   * @returns the sent message ids.
   */
  sendToChat(chatId: ChatId, text: string, options: SendOptions = {}): Promise<string[]> {
    return this.outbound.sendToChat(chatId, text, options)
  }

  /**
   * Send raw OneBot segments (used by the media tools).
   * @param chatId - target chat.
   * @param segments - outbound segments.
   * @returns the sent message id.
   */
  sendSegments(chatId: ChatId, segments: OutboundSegment[]): Promise<string | undefined> {
    return this.outbound.sendSegments(chatId, segments)
  }

  /**
   * Wait for the loader's complete application (model selection, settings,
   * persistence) before reading the default model — the same gate the
   * headless runner uses, so the pinned selection is never a half-loaded
   * default.
   */
  private async ready(): Promise<void> {
    await this.deps.hostReady?.()
  }

  // ------------------------------------------------------------ inbound

  /**
   * Inbound OneBot message event → agent turn. All policy and media work is
   * contained: a failure here logs and drops the message, never the host.
   * W1: the whole inbound chain runs inside one trace scope (ALS), so every
   * pipeline decision point can attribute its event to this message's
   * traceId; disabled = no scope, no id, 0.6.0 behavior. W1/T5: injected
   * events (opts.injected) run inside their inject round (ALS) so the
   * dry-run guard covers the whole synchronous chain, and real events are
   * recorded by the inbound recorder when recordInbound is on (injected
   * events are never recorded — no inject→record→replay feedback loop).
   */
  async handleInbound(event: OneBotEvent, opts: { injected?: boolean } = {}): Promise<void> {
    // T7 (PR port): 连发合并开关开启时入站走排队+合并（注入直通不合并）；
    // 开关关闭（默认）走既有路径——不构造调度器，行为与上游逐字节等价。
    if (this.inboundQueue !== undefined) return this.inboundQueue.push(event, opts)
    const run = (): Promise<void> => this.handleInboundOnce(event, opts.injected === true)
    return opts.injected === true
      ? runInjectRound({ traceId: newTraceId(), intercepted: 0 }, run)
      : run()
  }

  private async handleInboundOnce(event: OneBotEvent, injected: boolean): Promise<void> {
    // Recording: skipped for injected events (they would otherwise feed the
    // injector again through replay) and skipped when no recorder exists.
    const recorder = injected ? undefined : this.deps.config.recorder
    const session = recorder?.begin(event) ?? undefined
    const trace = this.beginInboundTrace(event)
    const scope = trace !== undefined
      ? (session !== undefined ? session.wrapScope(trace) : trace)
      : session?.captureScope()
    try {
      await runWithTrace(scope, async () => {
        if (this.stopping) {
          this.deps.log('debug', '插件停止中，入站消息丢弃')
          scope?.emit('inbound', { ok: false, reason: TRACE_REASONS.inboundStopping })
          return
        }
        const inbound = normalizeOneBot11(event)
        if (inbound === null) {
          this.deps.log('debug', '非聊天消息事件，不处理（post_type=' + String(event.post_type) + '）')
          scope?.emit('normalize', { ok: false, reason: TRACE_REASONS.inboundNotChat })
          return
        }
        await this.processInbound(inbound)
      })
    } catch (error) {
      scope?.emit('dispatch', { ok: false, reason: '入站处理失败: ' + describeError(error) })
      this.deps.log('error', 'inbound handling failed: ' + describeError(error) + errorStack(error))
      if (error instanceof SessionWriteHandleOwnedError) {
        const now = Date.now()
        const lastAt = this.writeHandleNoticeAt.get(error.chatId) ?? 0
        if (now - lastAt >= WRITE_HANDLE_NOTICE_COOLDOWN_MS) {
          this.writeHandleNoticeAt.set(error.chatId, now)
          try {
            await this.sendMsg(error.chatId, [{ type: 'text', data: { text: WRITE_HANDLE_OWNED_NOTICE } }], {})
          } catch (sendError) {
            this.deps.log('warn', 'write-handle notice send failed for ' + error.chatId + ': ' + describeError(sendError))
          }
        }
      }
    } finally {
      session?.end()
    }
  }

  /** W1: mint the inbound traceId + scope and record the first (收到消息)
   * event; undefined when tracing is off (zero overhead, zero difference).
   * W1/T5: an injected event REUSES its inject round's traceId, so the whole
   * injected round (pipeline decisions + intercepted outbound calls) shares
   * one traceId in the trace stream. */
  private beginInboundTrace(event: OneBotEvent): TraceScope | undefined {
    const sink = this.deps.config.trace
    if (sink === undefined || !sink.enabled) return undefined
    const kind = event.message_type === 'group' ? 'group' : event.message_type === 'private' ? 'private' : undefined
    const chatId = kind !== undefined
      ? buildChatId(kind, String(kind === 'group' ? event.group_id ?? '' : event.user_id ?? ''))
      : ''
    const messageId = event.message_id === undefined || event.message_id === null ? undefined : String(event.message_id)
    const traceId = currentInjectRound()?.traceId ?? newTraceId(sink.now())
    const scope = sink.scope(traceId, chatId, messageId)
    sink.emit({ traceId: scope.traceId, stage: 'inbound', ok: true, chatId, messageId, data: { messageType: String(event.message_type ?? '') } })
    return scope
  }

  private async processInbound(inbound: NormalizedInbound): Promise<void> {
    await this.inbound.processInbound(inbound)
  }

  /** Feed one user message into a chat's agent (create on demand). Records
   * the base text for /retry, queues the initiator's turn role, and applies
   * per-chat /goal + /plan prefixes. options.message = the inbound pipeline's
   * structured view of the message (InboundMessageInfo; only inbound
   * dispatches carry it — /retry, bystander reviews and the greeting turn do
   * not). It is not read here: it rides the call for plugins that take over
   * dispatch (wrapping this method), so they need not parse the text. */
  private async dispatchFollowup(chatId: ChatId, text: string, role: UserRole, nickname?: string, options?: { recordTail?: boolean; bystander?: boolean; reactionMessageId?: string; message?: InboundMessageInfo }): Promise<void> {
    const final = this.prefixTurn(chatId, text)
    const fallback = this.chats.get(chatId)?.lastNickname ?? ''
    const chat = await this.ensureChat(chatId, nickname ?? fallback)
    if (nickname !== undefined && nickname !== '') chat.lastNickname = nickname
    // #58 旁观回合不是用户发言：不写 lastFollowup（/retry 基底不被旁听
    // 回顾文本顶掉）、不记尾巴、不触发标题同步；队列/interim/followup 照常。
    const isBystander = options?.bystander === true
    if (!isBystander) chat.lastFollowup = text
    chat.lastActivityAt = Date.now()
    // M3-D2a: a dispatched user turn starts a fresh interim cycle (the
    // inbound residue reset already cleared the loop fields directly).
    this.interim.onNewUserTurn(chat)
    // Queue this turn's initiator role; the host's turn/start freezes it as
    // the running turn's role (M1-A2). Push and followup happen synchronously,
    // so the role cannot interleave with another dispatch.
    chat.pendingTurnRoles.push(role)
    // T4 (PR port 上下文尾巴)：记一条用户消息进尾巴（开关开启时）。问候回合
    // 的合成首轮用 recordTail:false 不记（否则问候会顶掉真正的尾巴）。
    if (options?.recordTail !== false && options?.bystander !== true && this.deps.config.chatTailsEnabled === true) {
      this.tails.push(chatId, 'user', text)
    }
    this.deps.log('info', 'followup from ' + chatId + ': ' + final.slice(0, 120))
    // Plugin-originated user message: the session log attributes QQ inbound
    // messages to this plugin's own producer-owned source kind, keeping them
    // distinguishable from host/web UI inputs.
    chat.agent.followup(createUserMessage({
      content: [{ type: 'text', text: final }],
      source: { kind: 'plugin:dsh-onebot' },
    }))
    // W1 cross-stream join: the turn's session events arrive on a different
    // async chain, so record this dispatch's traceId per chat for
    // onSessionEvent to pick up (runs inside the inbound ALS scope — command
    // dispatches reach here through the same await chain).
    const trace = currentTrace()
    if (trace !== undefined) {
      this.traceByChat.set(chatId, trace.traceId)
      trace.emit('dispatch', { ok: true, reason: '消息已投递给模型' })
    }
    // W1/T5 inject bookkeeping: an injected dispatch registers its round for
    // this chat (the async reply stays attributable — INDEPENDENT of tracing,
    // so the dry-run guard also works with the trace sink off); a real
    // dispatch clears any leftover injected round so real users are never
    // collaterally intercepted by the dry-run guard.
    const injectedRound = currentInjectRound()
    if (injectedRound !== undefined) this.injectRoundByChat.set(chatId, injectedRound.traceId)
    else this.injectRoundByChat.delete(chatId)
    this.deps.config.inject?.noteDispatch(chatId)
    // T24 (PR port 会话标题同步)：派发回合后按开关门控触发宿主标题刷新
    // （#58 旁观回合不刷——标题不被旁听回顾文本带跑）。
    if (!isBystander) this.syncSessionTitle(chat)
    // 群聊 @ 表情回执：回合启动点（与 startTyping 同位）best-effort 贴一次
    // 表情——每条消息最多一次（调用点唯一、由 inbound 传 reactionMessageId）。
    if (options?.reactionMessageId !== undefined) this.sendReactionReceipt(chatId, options.reactionMessageId)
    this.startTyping(chat)
  }

  /** T24 (PR port 会话标题同步)：每条 QQ 用户消息派发回合后，让宿主标题
   * 服务为该会话重新生成标题（频率=每条消息，等价宿主 all-prompts 自动
   * 标题的原行为——QQ 派发的 source.kind 'plugin:dsh-onebot' 不进宿主
   * onUserMessage，QQ 会话原本永远拿不到自动标题）。门控与降级：
   * - titleSyncEnabled 关（默认）→ 不做任何事（零行为差异）；
   * - 服务按名可选读取（deps.sessionTitle 为 undefined，含宿主未部署标题
   *   插件）→ 跳过，不崩、不影响加载；
   * - 钉住态（snapshot.source.kind==='user'，用户在宿主里手动命名）→
   *   绝不 refresh——refresh 的语义就是故意解除钉住；跨进程竞态（refresh
   *   在途时用户在宿主 rename）由宿主 supersede 语义化解——rename 会中止
   *   该会话 in-flight 的标题生成，迟到的 provider 结果不提交；
   * - refresh 后台执行不 await 主流程；get/refresh 同步抛或拒绝都只
   *   warn（标题是辅助功能，失败静默降级，不冒泡进派发主流程）。 */
  private syncSessionTitle(chat: ChatAgent): void {
    if (this.deps.config.titleSyncEnabled !== true) return
    const service = this.deps.sessionTitle
    if (service === undefined) return
    const session = chat.agent.session
    try {
      const snapshot = service.get(session)
      if (snapshot?.source?.kind === 'user') return
      void service.refresh(session).catch((error: unknown) => {
        this.deps.log('warn', '会话标题刷新失败 (' + chat.sessionId + '): ' + describeError(error))
      })
    } catch (error) {
      this.deps.log('warn', '会话标题刷新失败 (' + chat.sessionId + '): ' + describeError(error))
    }
  }

  /**
   * 群聊旁观 (#58)：把一条未通过 @ 门控的群消息喂进旁听缓冲；规则触发命中
   * 且会话空闲时开一次回顾回合（角色固定 member——旁听内容源自群消息，不可信，
   * 绝不能拿 admin 档工具；与 memberTools='send' 档天然衔接）。
   * enabled=false 时本方法在入口即返回（管线挂点零行为）。
   */
  private async feedBystander(chatId: ChatId, entry: { seq: string; time: number; userId: string; nickname: string; text: string }): Promise<void> {
    const settings = this.bystanderSettings()
    if (!settings.enabled) return
    // 唤醒词走 gateConfig 的可选交叉成员（index.ts apply() spread 接线，
    // 见 InboundContext.config），BridgeConfig 类型不声明——同管线读法取值。
    const cfg = this.deps.config as BridgeConfig & TraceBridgeConfig & { wakeNamesAdmin?: string[]; wakeNamesMember?: string[] }
    const wakeNames = [...(cfg.wakeNamesAdmin ?? []), ...(cfg.wakeNamesMember ?? [])]
    const trigger = this.bystander.feed(chatId, entry, settings, { wakeNames, nowMs: Date.now() })
    if (trigger === null) return
    // 忙回合跳过：运行中的回合不接受旁观回顾（插队语义混乱；冷却不消耗，
    // 空闲后的下一条消息会自然再触发）。
    const chat = this.chats.get(chatId)
    if (chat !== undefined && chat.agent.status === 'running') {
      this.deps.log('debug', '旁观触发跳过：回合进行中 ' + chatId + ' (' + trigger + ')')
      return
    }
    const reviewText = this.bystander.buildReviewText(chatId, this.deps.config.promptStyle ?? 'tag')
    if (reviewText === null) return
    this.bystander.markDispatched(chatId, settings, Date.now())
    this.deps.log('info', '旁观回顾回合 (' + trigger + '): ' + chatId)
    await this.dispatchFollowup(chatId, reviewText, 'member', undefined, { bystander: true })
  }

  /** 旁观参数聚合：bridge 扁平键逐项回落 BYSTANDER_DEFAULTS（absent = 默认关）。 */
  private bystanderSettings(): BystanderSettings {
    return {
      enabled: this.deps.config.bystanderEnabled === true,
      capacity: this.deps.config.bystanderCapacity ?? BYSTANDER_DEFAULTS.capacity,
      topics: this.deps.config.bystanderTopics ?? BYSTANDER_DEFAULTS.topics,
      cooldownMinutes: this.deps.config.bystanderCooldownMinutes ?? BYSTANDER_DEFAULTS.cooldownMinutes,
      dailyLimit: this.deps.config.bystanderDailyLimit ?? BYSTANDER_DEFAULTS.dailyLimit,
    }
  }

  /** Prepend per-chat context directives (/goal reminder) to a turn's user
   * text. Plan mode is host-owned now (/plan forwards to the host command),
   * so the agent's own plan-mode instruction section governs planning. */
  private prefixTurn(chatId: ChatId, text: string): string {
    let out = text
    const goal = this.registry.getSettings(chatId).goal
    if (goal !== undefined && goal.trim() !== '') {
      out = '【当前目标】' + goal + '\n' + out
    }
    return out.trim()
  }

  /** Per-chat outbound-mode override (/mode), falling back to the global config. */
  private effectiveInterim(chatId: ChatId): boolean {
    return this.registry.getSettings(chatId).interimOverride ?? this.deps.config.interimMessages
  }

  /** Tool calls whose host-plane UI has no QQ equivalent; relay them to the chat. */
  private relayHostCards(chatId: ChatId, content: readonly unknown[]): void {
    relayCards(this.cardRelayCtx, chatId, content)
  }

  /** The CardRelayContext handed to the card relay (D1-PR2): the outbound
   * send path plus the bridge log — the only capabilities the relay touches.
   * T2-B2 adds onQuestionCall to record the outstanding batch. */
  private get cardRelayCtx(): CardRelayContext {
    return {
      sendToChat: (chatId, text) => this.sendToChat(chatId, text),
      log: (level, message) => this.deps.log(level, message),
      onQuestionCall: (chatId, call) => {
        this.activeQuestion.set(chatId, { ...call, askedAt: Date.now() })
      },
    }
  }

  /** T2-B2: the chat's outstanding ask_user_question batch, or undefined when
   * there is none or the TTL (QUESTION_TTL_MS) has expired (expired entries
   * are dropped lazily — no timer needed). */
  private activeQuestionFor(chatId: ChatId): RelayQuestionCall | undefined {
    const entry = this.activeQuestion.get(chatId)
    if (entry === undefined) return undefined
    if (Date.now() - entry.askedAt > QUESTION_TTL_MS) {
      this.activeQuestion.delete(chatId)
      return undefined
    }
    return entry
  }

  /**
   * T2-B3: intercept a plain QQ message that parses as a reply to the chat's
   * outstanding ask_user_question batch (选项选择 / 答:前缀 / 跳过 — see
   * question-answer.ts) and settle it through the host userQuestions service
   * (the chat's live root agent). Runs in the inbound pipeline before the
   * busy-turn seam. Any failure — no active batch, not an answer shape, no
   * userQuestions service, BAD_ANSWER / REPLY_QUEUED / returned false —
   * falls through so the message reaches the conversation normally.
   * @param chatId - the chat the reply arrived in.
   * @param text - raw parsed inbound text.
   * @returns true when the message was consumed as an answer.
   */
  private async interceptQuestionAnswer(chatId: ChatId, text: string): Promise<boolean> {
    if (this.deps.userQuestions === undefined) return false
    const entry = this.activeQuestionFor(chatId)
    if (entry === undefined) return false
    const answers = parseQuestionAnswer(text, entry.questions)
    if (answers === undefined) return false
    const chat = this.chats.get(chatId)
    if (chat === undefined) return false
    // T3-board: a live foreground wait (the ask tool's waterfall answerer)
    // settles instantly — the tool is still in its wait window and receives
    // the result instead of timing out to pending. Falls through to the
    // answer() path when no wait matches (the pending state).
    if (this.deliverForegroundAnswer(chatId, answers)) {
      this.sendAnswerNotice(chatId)
      return true
    }
    try {
      const settled = await this.deps.userQuestions.answer(chat.agent, entry.callId, { answers })
      if (settled !== true) return false
    } catch (error: unknown) {
      // BAD_ANSWER / REPLY_QUEUED / callId no longer continued → not ours to
      // consume; the message continues into the conversation.
      this.deps.log('debug', 'question answer settle failed: ' + describeError(error))
      return false
    }
    this.activeQuestion.delete(chatId)
    this.sendAnswerNotice(chatId)
    return true
  }

  /** T1 (#27): the answer-accepted auto receipt — notices.answerAccepted
   * resolves the text (false/'' = not sent, string = custom text). */
  private sendAnswerNotice(chatId: ChatId): void {
    const notice = resolveNoticeText(this.deps.config.notices?.answerAccepted, ANSWER_ACCEPTED_NOTICE)
    if (notice === null) return
    this.sendToChat(chatId, notice).catch((error: unknown) => {
      this.deps.log('debug', '回答回执发送失败: ' + describeError(error))
    })
  }

  /** T3-board: the chat whose live root agent is `agent` (identity first,
   * then the session id as a defensive fallback). */
  private chatIdForAgent(agent: unknown): ChatId | undefined {
    if (agent === undefined || agent === null) return undefined
    for (const chat of this.chats.values()) {
      if (chat.agent === agent) return chat.chatId
    }
    const sessionId = (agent as { session?: { id?: unknown } } | undefined)?.session?.id
    if (typeof sessionId === 'string') {
      const chatId = this.bySession.get(sessionId as SessionId)
      if (chatId !== undefined) return chatId
    }
    return undefined
  }

  /** T3-board: try to settle a live foreground wait with a parsed QQ answer
   * batch (instant settle). Only a wait whose question ids are exactly
   * covered by the parsed answers accepts the delivery; anything else stays
   * for the answer() (pending) path. */
  private deliverForegroundAnswer(chatId: ChatId, answers: ReadonlyArray<AskUserAnswer>): boolean {
    if (this.foregroundWaits.size === 0) return false
    const byId = new Map(answers.map(answer => [answer.id, answer]))
    for (const [callId, wait] of this.foregroundWaits) {
      if (wait.chatId !== chatId) continue
      const batch = wait.questions.map(question => byId.get(question.id))
      if (batch.some(answer => answer === undefined)) continue
      this.foregroundWaits.delete(callId)
      this.activeQuestion.delete(chatId)
      wait.resolve(batch as AskUserAnswer[])
      return true
    }
    return false
  }

  /** T3-board: resolve-and-drop every foreground wait belonging to `chatId`;
   * each listener sees undefined, releases its claim and falls through. */
  private abandonForegroundWaits(chatId: ChatId): void {
    for (const [callId, wait] of this.foregroundWaits) {
      if (wait.chatId !== chatId) continue
      this.foregroundWaits.delete(callId)
      wait.resolve(undefined)
    }
  }

  /**
   * T3-board: the per-agent 'user-questions/request' waterfall listener
   * (registered from installChannelScope). The host dispatches timed asks as
   * `{ ...request, agent, signal: wait.signal, wait: { callId, timed: true } }`
   * with the innermost noAnswerer (NO_PROVIDER) last; the Web forwarder is
   * the listener registered before us, so we only see asks the Web layer did
   * not settle. Answering = returning { answers } (vetoing next()); anything
   * else — not timed, no callId, no matching QQ chat, attach failed, deadline
   * reached, host wait closed, aborted — falls through via next() so the
   * existing 300s→pending→inbound answer() path stays intact (fail-open).
   */
  private async onForegroundQuestionRequest(request: ForegroundQuestionRequest, next: () => Promise<unknown>): Promise<unknown> {
    const callId = request.wait?.callId
    if (request.wait?.timed !== true || typeof callId !== 'string' || callId === '') return next()
    const chatId = this.chatIdForAgent(request.agent)
    if (chatId === undefined) return next()
    const session = this.chats.get(chatId)?.agent.session
    if (session !== undefined && this.quietSessions.has(session)) return next()
    const questions = (Array.isArray(request.questions) ? request.questions : [])
      .map(question => (question !== null && typeof question === 'object' ? (question as { id?: unknown }).id : undefined))
      .filter((id): id is string => typeof id === 'string')
    if (questions.length === 0) return next()
    // Without a host signal the wait cannot be bounded — never hold it.
    const signal = request.signal
    if (signal === undefined) return next()

    // Hold the host's wait stream: the claim suppresses the host deadline
    // timer while we wait for the QQ answer. No hold (attach yielded no
    // frames / port lacks attachWait / attach threw) → the host timer keeps
    // running and the signal-abort race still bounds this listener.
    const service = this.deps.userQuestions as unknown
    const attachPort = service !== undefined && typeof (service as Partial<AttachWaitPort>).attachWait === 'function'
      ? service as AttachWaitPort
      : undefined
    // T1-board: register the wait SYNCHRONOUSLY, before the attach await.
    // The previous order (await attach → Map.set) left a window where a
    // settle (deliverForegroundAnswer) or a cleanup (abandonForegroundWaits
    // / stop) could run between the two steps and miss the listener
    // entirely. holdForegroundWait never throws (it catches internally) and
    // the finally below still owns the teardown, so the early entry cannot
    // leak; a settle or abandon landing during the attach await resolves the
    // delivery early and the race below picks it up unchanged.
    const delivery = Promise.withResolvers<AskUserAnswer[] | undefined>()
    this.foregroundWaits.set(callId, { chatId, questions: questions.map(id => ({ id })), resolve: delivery.resolve })
    let timer: ReturnType<typeof setTimeout> | undefined
    let hold: ForegroundHold | undefined
    try {
      hold = attachPort === undefined ? undefined : await holdForegroundWait(attachPort, request.agent, callId, signal)
      const giveUp = new Promise<undefined>(resolve => {
        if (signal.aborted) {
          resolve(undefined)
          return
        }
        signal.addEventListener('abort', () => resolve(undefined), { once: true })
        if (hold !== undefined) {
          void hold.ended.then(() => resolve(undefined))
          timer = setTimeout(() => resolve(undefined), hold.remainingMs)
        }
      })
      const winner = await Promise.race([delivery.promise, giveUp])
      if (winner === undefined) {
        // Deadline reached / host closed the wait / aborted → release the
        // claim (the host timer re-arms and closes the wait with
        // ASK_TIMED_OUT → pending) and pass the request on; the innermost
        // noAnswerer rejects NO_PROVIDER and askTimed maps it to pending.
        return next()
      }
      return { answers: winner }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      this.foregroundWaits.delete(callId)
      hold?.release()
    }
  }

  /**
   * Slash-command router. Commands are admin-only (the Hermes member
   * slash-command block) and are matched on the first word; a leading
   * @mention glued to the command (QQ group at + text) is stripped first.
   * A path like /tmp/x is never a command (command words are
   * /[A-Za-z][A-Za-z0-9_-]* only). Unknown commands return false so the
   * message reaches the model, matching the Hermes "fall through" behavior.
   * @param chatId - the chat the command arrived in.
   * @param text - parsed inbound text.
   * @param userId - sender QQ number.
   * @param nickname - sender display name (pre-sanitized; T9-A /steer boundary).
   * @returns true when the message was consumed by a command.
   */
  private tryHandleCommand(chatId: ChatId, text: string, userId: string, nickname?: string): Promise<boolean> {
    return routeCommand(this.commandCtx, chatId, text, userId, nickname)
  }

  /**
   * The CommandContext handed to the command table (D1-PR1): exposes exactly
   * the bridge capabilities the routed commands use, resolved live per
   * invocation (the llm catalog especially must stay a live service lookup).
   */
  private get commandCtx(): CommandContext {
    const bridge = this
    return {
      sendToChat: (chatId, text) => bridge.sendToChat(chatId, text),
      log: (level, message) => bridge.deps.log(level, message),
      // T1 (#27): /steer 的命令确认文案取 notices.steerAccepted（自定义时）。
      notices: bridge.deps.config.notices,
      isAdmin: userId => classifyUserRole(userId, bridge.deps.policy.adminUsers) === 'admin',
      getChat: chatId => bridge.chats.get(chatId),
      hasChat: chatId => bridge.chats.has(chatId),
      resetChat: (chatId, options) => bridge.resetChat(chatId, options),
      dispatchFollowup: (chatId, text, role, nickname) => bridge.dispatchFollowup(chatId, text, role, nickname),
      // T3 (P2): /stop 也显式终止该聊天的超时补发跟踪（其他聊天不受影响）。
      stopDeferredTracking: chatId => bridge.deferred.cancelChat(chatId),
      // T2 (P1): /steer — the bridge-owned steer core keeps the createUserMessage
      // source write point in bridge.ts (producer-owned kind, session-v4 guard).
      steerRunningTurn: (chatId, text) => bridge.steerMessage(chatId, text),
      effectiveCwd: chatId => bridge.effectiveCwd(chatId),
      sessionIdFromMapping: chatId => bridge.sessionIdFromMapping(chatId),
      resolvePresetId: chatId => bridge.resolvePresetId(chatId),
      // T3: /workspace persists with the chat mapping (debounced). When the
      // chat is not live, noteWorkspaceOverride snapshots it into the registry
      // so the flush actually reaches the mapping file instead of being
      // dropped by the chats/evictedChats-only rewrite.
      setChatWorkspacePath: (chatId, path) => {
        bridge.registry.getSettings(chatId).workspacePath = path
        bridge.registry.noteWorkspaceOverride(chatId)
        bridge.registry.saveMappingDebounced()
      },
      presetOverride: chatId => bridge.registry.getSettings(chatId).presetOverride,
      setPresetOverride: (chatId, id) => { bridge.registry.getSettings(chatId).presetOverride = id },
      hasPresetOverride: chatId => bridge.registry.getSettings(chatId).presetOverride !== undefined,
      interimOverride: chatId => bridge.registry.getSettings(chatId).interimOverride,
      // D4b: /mode and /goal persist with the chat mapping (debounced).
      setInterimOverride: (chatId, value) => { bridge.registry.getSettings(chatId).interimOverride = value; bridge.registry.saveMappingDebounced() },
      goal: chatId => bridge.registry.getSettings(chatId).goal,
      setGoal: (chatId, value) => { bridge.registry.getSettings(chatId).goal = value; bridge.registry.saveMappingDebounced() },
      deleteGoal: chatId => { bridge.registry.getSettings(chatId).goal = undefined; bridge.registry.saveMappingDebounced() },
      lastImagePath: chatId => bridge.registry.getSettings(chatId).lastImagePath,
      // R2: pending serial-number selection snapshot (lazy TTL lives in commands).
      pendingSelection: chatId => bridge.registry.getSettings(chatId).pendingSelection,
      setPendingSelection: (chatId, value) => { bridge.registry.getSettings(chatId).pendingSelection = value },
      // /session: the per-chat switchable history and the switch itself.
      switchableSessions: chatId => bridge.registry.switchableSessions(chatId),
      // T4 (#15): the run-scoped broken-session count (the retire record) so
      // the /session list can surface quarantined history.
      brokenSessionCount: () => bridge.registry.brokenSessionCount(),
      switchSession: (chatId, targetSessionId) => bridge.registry.switchSession(chatId, targetSessionId),
      // /session list previews: cold-read each retired session's first user
      // input through the persistence port (read handle, small prefix).
      sessionPersistence: bridge.deps.sessionPersistence,
      takePendingImageRef: chatId => {
        const settings = bridge.registry.getSettings(chatId)
        const ref = settings.pendingImageRef
        if (ref !== undefined) settings.pendingImageRef = undefined
        return ref
      },
      resolveMediaRef: (ref, chatId) => bridge.resolveMediaRef(ref, chatId),
      llmCatalog: bridge.deps.llmCatalog,
      workspaceRegistry: bridge.deps.workspaceRegistry,
      agentDefaultModel: bridge.deps.agentDefaultModel,
      agentPresets: bridge.deps.agentPresets,
      commands: bridge.deps.commands,
      connection: bridge.deps.connection,
      dshHome: bridge.deps.dshHome,
      // W1/T5: the healthcheck command renders/packs through the bridge.
      healthReport: () => bridge.buildHealthReport(),
      // T4 (P3): export takes an optional trigger reference (file-name stamp).
      exportDiagnostics: triggerRef => bridge.exportDiagnosticsPackage(triggerRef),
      // T4 (P3): command-plane failures (/retry) mint an MF- reference through
      // the bridge's single entry point (registry + trace + structured log).
      reportFailure: (chatId, stage, detail) => bridge.registerMessageFailure(chatId, stage, detail),
      // T3-board /silent: read the in-memory cache; writes sync both copies
      // (cache + durable ChatSettings field, debounced save).
      silentUntil: chatId => bridge.getSilentUntil(chatId),
      setSilentUntil: (chatId, untilMs) => bridge.setSilentUntilImpl(chatId, untilMs),
      config: { interimMessages: bridge.deps.config.interimMessages, maxImageBytes: bridge.deps.config.maxImageBytes, unknownCommand: bridge.deps.config.unknownCommand, promptStyle: bridge.deps.config.promptStyle },
    }
  }

  /** T3-board /silent: the chat's silence-window end (in-memory read cache). */
  private getSilentUntil(chatId: ChatId): number | undefined {
    return this.silentUntil.get(chatId)
  }

  /** T3-board /silent: write BOTH copies of the silence window — the
   * in-memory hot-path cache and the durable ChatSettings.silentUntil (the
   * debounced mapping save; persistEntry drops already-expired values).
   * `undefined` clears. Survives /new (silence belongs to the chat, not the
   * session); a bare /silent clears both copies explicitly. */
  private setSilentUntilImpl(chatId: ChatId, untilMs: number | undefined): void {
    if (untilMs === undefined) this.silentUntil.delete(chatId)
    else this.silentUntil.set(chatId, untilMs)
    const settings = this.registry.getSettings(chatId)
    if (untilMs === undefined) {
      if (settings.silentUntil !== undefined) {
        delete settings.silentUntil
        this.registry.saveMappingDebounced()
      }
      return
    }
    settings.silentUntil = untilMs
    this.registry.saveMappingDebounced()
  }

  /** Read the chat→session mapping file (for /id and /status when no live chat). */
  private async sessionIdFromMapping(chatId: ChatId): Promise<string | undefined> {
    return this.registry.sessionIdFromMapping(chatId)
  }

  /**
   * Build the message body text: placeholders become annotated local paths
   * (images/voices/videos) and voice files are transcribed when enabled.
   */
  private buildBody(text: string, media: MediaRef[], chatId: ChatId): Promise<string> {
    return this.inbound.buildBody(text, media, chatId)
  }

  /** Resolve one media ref to a text annotation with a local path. */
  private resolveMediaRef(ref: MediaRef, chatId: ChatId): Promise<string> {
    return this.inbound.resolveMediaRef(ref, chatId)
  }

  /** T2 (P1): the single agent.steer write point — one createUserMessage with
   * the producer-owned source kind (the session-v4 guard counts the source
   * write points; this and dispatchFollowup are the only two). Shared by the 'steer' policy and /steer.
   * Returns false when the chat has no live agent or its turn is quiet. */
  private steerMessage(chatId: ChatId, text: string): boolean {
    const chat = this.chats.get(chatId)
    if (chat === undefined || this.quietSessions.has(chat.agent.session)) return false
    chat.agent.steer(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:dsh-onebot' },
    }))
    return true
  }

  /**
   * T2 (P1): the busy-turn policy seam (inbound ctx.interceptBusyTurn).
   * Called for every non-command message AFTER all gates, only when deciding
   * what to do with it while the chat's task is running:
   * - no running turn → false (caller dispatches normally; the 0.8.1 path,
   *   byte-identical — also the path for newMessagePolicy缺省 idle traffic);
   * - 'steer' policy + plain text + non-restricted sender + autoSteerPolicy
   *   eligibility ('admin' 档缺省 = 仅管理员；'all' 档不限，T9-B 用户裁决
   *   2026-10-12) → the message is submitted into the running turn via the
   *   steerMessage kernel (consumed at the nearest step boundary, NO new turn)
   *   and a submit notice goes out;
   * - otherwise (queue policy default / media-quote-forward message /
   *   restricted group member / 不具备自动插话资格) → the 0.8.1 dispatch path
   *   (agent.followup queues it as the next turn: consumed after the current
   *   turn ends, in arrival order) plus the queue notice at most once per
   *   running turn.
   * The running check reads the agent's own lifecycle state — the same
   * authoritative signal /stop uses; chat.busy (turn/start..turn/end view)
   * can lag the host driver and is deliberately NOT consulted.
   */
  private async interceptBusyTurn(chatId: ChatId, text: string, role: UserRole, nickname: string | undefined, plain: boolean, message?: InboundMessageInfo): Promise<boolean> {
    const chat = this.chats.get(chatId)
    if (chat === undefined || chat.agent.status !== 'running') return false
    if (this.quietSessions.has(chat.agent.session)) {
      await this.dispatchFollowup(chatId, text, role, nickname, message !== undefined ? { message } : undefined)
      return true
    }
    // The restricted-member soft limit ([受限用户:仅问答]) is never widened by
    // the steer policy: restricted senders' messages queue like everyone
    // else's media. The condition mirrors the RESTRICTED_PREFIX application
    // in the inbound pipeline (group + non-admin + restrictedMemberPrefix).
    const restricted = splitChatId(chatId).kind === 'group'
      && role !== 'admin' && this.deps.config.restrictedMemberPrefix
    // T9-B: auto-steer eligibility (user ruling 2026-10-12) — 'admin' (缺省)
    // = admins only; 'all' = anyone. Restricted members stay excluded under
    // both; /steer remains admin-only regardless of this knob; queue mode is
    // untouched.
    const autoSteerAllowed = (this.deps.config.autoSteerPolicy ?? 'admin') === 'all' || role === 'admin'
    if ((this.deps.config.newMessagePolicy ?? 'queue') === 'steer' && plain && !restricted && autoSteerAllowed) {
      this.steerMessage(chatId, text)
      currentTrace()?.emit('dispatch', { ok: true, reason: TRACE_REASONS.busyTurnSteered })
      // T8/#27: the auto receipt is switchable and customizable
      // (notices.steerAccepted); the steer itself always happens.
      const steerNotice = resolveNoticeText(this.deps.config.notices?.steerAccepted, STEER_ACCEPTED_NOTICE)
      if (steerNotice !== null) {
        this.sendToChat(chatId, steerNotice).catch((error: unknown) => {
          this.deps.log('debug', '插话提交提示发送失败: ' + describeError(error))
          currentTrace()?.emit('notice', { ok: false, reason: '插话提交提示发送失败: ' + describeError(error) })
        })
      }
      return true
    }
    await this.dispatchFollowup(chatId, text, role, nickname, message !== undefined ? { message } : undefined)
    currentTrace()?.emit('dispatch', { ok: true, reason: TRACE_REASONS.busyTurnQueued })
    // T8/#27: the once-per-running-turn queue notice is switchable and
    // customizable (notices.queue); the queueing itself always happens and
    // the dedup (one notice per running turn) is unchanged.
    const queueNotice = resolveNoticeText(this.deps.config.notices?.queue, QUEUE_NOTICE_TEXT)
    if (queueNotice !== null && !this.queueNoticeChats.has(chatId)) {
      this.queueNoticeChats.add(chatId)
      this.sendToChat(chatId, queueNotice).catch((error: unknown) => {
        this.deps.log('debug', '排队提示发送失败: ' + describeError(error))
        currentTrace()?.emit('notice', { ok: false, reason: '排队提示发送失败: ' + describeError(error) })
      })
    }
    return true
  }

  /** Expand a quote, forwarding a verified response without repeating get_msg. */
  private expandQuote(messageId: string, verifiedData?: QuotedMessageData): Promise<string> {
    return this.inbound.expandQuote(messageId, verifiedData)
  }

  // ------------------------------------------------------------ outbound

  /** Send one message to a chat and return its message id. */
  private async sendMsg(chatId: ChatId, segments: OutboundSegment[], options: SendOptions): Promise<string | undefined> {
    return this.outbound.sendMsg(chatId, segments, options)
  }

  /** Send qq_send_forward nodes (self-written or referenced by message id)
   * as a merged-forward message. */
  async sendForward(chatId: ChatId, nodes: ForwardNodeInput[]): Promise<void> {
    return this.outbound.sendForward(chatId, nodes)
  }

  // ------------------------------------------------------------ inject dry-run guard

  /**
   * W1/T5: the single connection-call gate every bridge pipeline
   * (inbound/outbound/interim/typing) routes through. In inject dry-run
   * mode, WRITE actions of an injected round are intercepted at this
   * outbound action layer: counted, traced with the original text, resolved
   * with the marker message id — the real OneBot connection never sees them.
   * Attribution: (a) the synchronous chain via the inject round's ALS, (b)
   * the async agent reply via the chat→round association (injectRoundByChat,
   * independent of the trace sink), (c) recalls of already-intercepted sends
   * via the marker message id (a real OneBot id is never negative).
   */
  private guardedConnectionCall(action: string, params: Record<string, unknown>, chatId?: ChatId): Promise<unknown> {
    const inject = this.deps.config.inject
    if (inject === undefined || !inject.intercepting || !isWriteAction(action)) {
      return this.deps.connection.call(action, params)
    }
    const alsRound = currentInjectRound()
    if (alsRound !== undefined) return inject.intercept(alsRound, action, params)
    if (chatId !== undefined) {
      const round = inject.activeRoundFor(chatId)
      if (round !== undefined && this.injectRoundByChat.get(chatId) === round.traceId) {
        return inject.intercept(round, action, params)
      }
    }
    if ((params as { message_id?: unknown }).message_id === INTERCEPTED_MESSAGE_ID) {
      // Recall of an intercepted send (interim path has no chatId): count it
      // on the marker rule even without a resolvable round.
      return inject.intercept(undefined, action, params)
    }
    return this.deps.connection.call(action, params)
  }

  // ------------------------------------------------------------ health (W1/T5)

  /** The health deps the /healthcheck command renders from (resolved live). */
  private healthDeps(): HealthDeps {
    const conn = this.deps.connection as unknown as {
      reverseRetryAttempts?: number
      reconnectAttempts?: number
      selfHealing?: boolean
      config?: { mode?: string; host?: string; port?: number }
    }
    const transport = conn.config ?? {}
    const recorder = this.deps.config.recorder
    const inject = this.deps.config.inject
    return {
      mediaDir: this.deps.config.mediaDir,
      connection: { connected: this.deps.connection.connected, selfId: this.deps.connection.selfId },
      transport: { mode: String(transport.mode ?? '未知'), host: String(transport.host ?? ''), port: Number(transport.port ?? 0) },
      retryState: {
        reverseRetryAttempts: conn.reverseRetryAttempts,
        reconnectAttempts: conn.reconnectAttempts,
        selfHealing: conn.selfHealing,
      },
      dedup: {
        entries: this.inbound.dedupWindowEntries,
        // The W2-② window key rides as an optional intersection member.
        windowSeconds: (this.deps.config as { dedupWindowSeconds?: number }).dedupWindowSeconds ?? 300,
      },
      writeGate: this.outbound.writeGateStats(),
      ...(recorder !== undefined
        ? { recorder: { enabled: true, redact: recorder.redact, written: recorder.getStats().written } }
        : {}),
      ...(inject !== undefined
        ? {
            inject: {
              enabled: true, dryRun: inject.intercepting,
              consumed: inject.getStats().consumed, intercepted: inject.getStats().intercepted,
              skippedHistory: inject.getStats().skippedHistory,
            },
          }
        : {}),
      // #61: pass the live trace sink into the report (absent = trace off —
      // the report renders a visible off state instead of a silent absence).
      ...(this.deps.config.trace !== undefined ? { trace: this.deps.config.trace } : {}),
      configSnapshot: this.deps.configSnapshot?.() ?? {},
      // T4 (P3): the recent fault references for the report section.
      failureRefs: () => this.failureRefs.recent(),
      log: (level, message) => this.deps.log(level, message),
    }
  }

  /** /healthcheck: render the health summary. */
  private async buildHealthReport(): Promise<string> {
    return healthReport(this.healthDeps())
  }

  /** /healthcheck export: pack the redacted diagnostics archive. T4 (P3): the
   * file name carries the trigger reference — the explicit command argument,
   * or the most recent recorded fault reference when omitted. */
  private async exportDiagnosticsPackage(triggerRef?: string): Promise<string> {
    const deps = this.healthDeps()
    return exportDiagnostics({ ...deps, triggerRef: triggerRef ?? this.failureRefs.recent(1)[0]?.ref })
  }

  // ------------------------------------------------------------ session events

  /**
   * T1 (PR port): 非插件 dispatch 的回合（后台/Web 输入，pendingTurnRoles
   * 队列为空）的回合角色判定。旧实现一律 fail-closed 为 member，管理员的
   * Web 回合也被当 member，qq_* 工具全拒；现对私聊按管理员名单判档，群聊
   * 维持 fail-closed member（群成员身份无法从宿主侧验证）。
   */
  private hostTurnRole(chatId: ChatId): UserRole {
    const ref = splitChatId(chatId)
    if (ref.kind !== 'private') return 'member'
    const admins = Array.isArray(this.deps.policy.adminUsers) ? this.deps.policy.adminUsers : []
    return admins.map(String).includes(String(ref.target)) ? 'admin' : 'member'
  }

  private onSessionEvent(session: Session, event: SessionEvent): void {
    if (this.stopping) return
    const chatId = this.bySession.get(session.id)
    if (chatId === undefined) {
      // pipeline-hooks.md #20: non-QQ sessions (web/host) ride this same bus;
      // keep the early exit visible at debug without emitting any trace.
      this.deps.log('debug', 'session 事件早退：无 chat 映射（session=' + session.id + ' type=' + String(event.type) + '）')
      return
    }
    const chat = this.chats.get(chatId)
    if (chat === undefined || chat.sessionId !== session.id) return
    const trace = this.traceForChat(chatId)
    if (event.type === 'user/message') {
      // T2-B2: a user-question-reply user message (this bridge's settled
      // answer, or a Web-side answer) means the outstanding batch is settled —
      // drop it so later plain text stops being intercepted as answers.
      const source = (event.data as { source?: { kind?: string } }).source
      if (source?.kind === 'user-question-reply') this.activeQuestion.delete(chatId)
      if (typeof source?.kind === 'string' && this.quietSourceKinds.has(source.kind)) {
        this.quietSessions.add(session)
        // The host emits turn/start before claiming the user message.
        this.deferred.clearTimer(session.id)
      }
      return
    }
    if (event.type === 'turn/start') {
      trace?.emit('agent', { ok: true, reason: '模型回合开始' })
      // B8: a new turn begins — prune the previous turn's recalled-id
      // residue (see InterimTracker.onTurnStart for the safety analysis).
      this.interim.onTurnStart(chat)
      // Freeze the running turn's initiator role from the dispatch FIFO
      // (M1-A2): turns the plugin did not dispatch (host/web input) find an
      // empty queue and fall back to the initiator-based判定（T1 PR port：
      // 私聊查管理员名单，群聊 fail-closed member）。
      chat.activeTurnRole = chat.pendingTurnRoles.shift() ?? this.hostTurnRole(chatId)
      chat.lastActivityAt = Date.now()
      chat.busy = true
      // T3 (P2): arm the deferred silent-wait window for this turn（每次模型
      // 输出重置；turn/end 解除；deferredTimeoutMs<=0 时为 no-op）。
      if (!this.quietSessions.has(session)) this.deferred.onTurnStart(chatId, session.id)
      return
    }
    if (event.type === 'assistant/message') {
      if (this.quietSessions.has(session)) return
      // T4 (PR port 上下文尾巴)：模型输出也记进尾巴（开关开启时；沉默哨兵
      // 回合模型没公开说什么，不记）。放在 deferred 判断前——超时补发跟踪的
      // 消息同样是真实模型输出，尾巴照记。
      if (this.deps.config.chatTailsEnabled === true) {
        const tailText = event.data.message.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('')
        if (tailText !== '' && !isSilenceText(tailText)) this.tails.push(chatId, 'assistant', tailText)
      }
      // T3 (P2): a deferred-registered (timed-out) turn is muted — its text
      // messages are captured for the final补发 only（不插播 interim、不转
      // 审批/提问卡：超时后只补最终文字与终态通知）。
      if (this.deferred.onAssistantMessage(chatId, session.id, event.data.message)) return
      this.interim.onAssistantMessage(chatId, chat, event.data.message)
      return
    }
    if (event.type === 'turn/end') {
      const quiet = this.quietSessions.delete(session)
      const reason = event.data.reason
      // T4 (P3): a message-turn fault mints ONE MF- reference before any
      // consumer runs — the trace event (data.ref), the structured log line,
      // the ⚠️ notice tail and the deferred terminal text all carry the same
      // number. Normal (completed/cancelled) turns mint nothing.
      const errorRef = reason.kind === 'error'
        ? this.mintFailureRef('msg', 'agent', '模型回合出错: ' + reason.error.message, { chatId })
        : undefined
      // T3 (P2): complete a deferred entry（补发异步进行）；true = the turn was
      // under deferred tracking — the terminal-state notice rides the补发
      // path, so the normal error notice below is suppressed（同一故障不双发）.
      const deferredTracked = !quiet && this.deferred.onTurnEnd(chatId, session.id, reason, errorRef)
      if (!quiet) this.interim.onTurnEnd(chatId, chat)
      if (reason.kind === 'error') {
        // T4: the ok:false agent event is emitted by mintFailureRef (with
        // data.ref) — no second event for the same decision point.
      } else {
        trace?.emit('agent', { ok: true, reason: '模型回合结束（' + reason.kind + '）' })
      }
      if (reason.kind === 'error') {
        const message = reason.error.message
        // 基线语义保持：碰撞自愈原本挂在 sendErrorNotice 分支内；deferred
        // 回合的终态走补发通道，也必须自愈，故闸为 sendErrorNotice || deferredTracked。
        if ((this.deps.config.sendErrorNotice || deferredTracked)
          && /persisted log on disk that does not match this live session|id collision/i.test(message)) {
          void this.healSessionCollision(chatId)
        }
        if (!quiet && !deferredTracked && this.deps.config.sendErrorNotice) {
          this.sendToChat(chatId, '⚠️ 运行出错：' + message + failureRefSuffix(errorRef), { queuable: true }).catch((error: unknown) => {
            // pipeline-hooks.md #21: the send failure used to be swallowed.
            this.deps.log('debug', '错误通知发送失败: ' + describeError(error))
            trace?.emit('notice', { ok: false, reason: TRACE_REASONS.noticeErrorSendFailed })
          })
        }
      }
      // #4a: a 'blocked' turn claims the user's message then discards it in
      // the pre-step rejection — without a notice the user sees pure silence
      // and reads it as the bot ignoring them. Same fault-notice discipline
      // as the error branch above: queuable send; a deferred-tracked turn
      // keeps its single terminal notice on the补发 path instead.
      if (!quiet && reason.kind === 'blocked' && !deferredTracked && this.deps.config.sendErrorNotice) {
        this.sendToChat(chatId, '⚠️ 该消息未生成回复：回合在开始处理前被系统拦截，请稍后重发。', { queuable: true }).catch((error: unknown) => {
          this.deps.log('debug', '拦截提示发送失败: ' + describeError(error))
          trace?.emit('notice', { ok: false, reason: TRACE_REASONS.noticeErrorSendFailed })
        })
      }
      if (!quiet || chat.typingTimer !== undefined) this.stopTyping(chat)
      chat.lastActivityAt = Date.now()
      chat.busy = false
      // T2 (P1): the turn that armed the queue notice is over — a later
      // running turn notifies again.
      this.queueNoticeChats.delete(chatId)
      this.deps.log('info', 'turn/end for ' + chatId + ': ' + event.data.reason.kind)
      // Durable: flush the session so a later restart can resume it.
      void this.deps.sessions.flush(chat.agent.session).catch((error: unknown) => {
        this.deps.log('warn', 'session flush failed: ' + String(error))
        trace?.emit('notice', { ok: false, reason: '会话落盘失败: ' + String(error) })
      })
      void this.saveMappingDebounced()
    }
  }

  /** W1: the trace scope for one chat's session events, resolved through the
   * chat-level association table; undefined when tracing is off or the chat
   * has no recorded dispatch (host-initiated turns stay untraced). */
  private traceForChat(chatId: ChatId): TraceScope | undefined {
    const sink = this.deps.config.trace
    if (sink === undefined || !sink.enabled) return undefined
    const traceId = this.traceByChat.get(chatId)
    return traceId !== undefined ? sink.scope(traceId, chatId) : undefined
  }

  // ------------------------------------------------------ failure references (W3/T4)

  /**
   * T4 (P3): the single fault-reference entry point. Mints one QQ-CONN-/MF-
   * number, records it in the bounded registry, emits the ok:false trace
   * event carrying `data.ref` (traceId = the chat's mapped id, or a fresh id
   * for chat-less connection faults), and writes the structured error log
   * line — every surface of the fault shares this one number. Called only on
   * fault events: normal traffic mints nothing (zero overhead).
   */
  private mintFailureRef(kind: FailureRefKind, stage: TraceStage, detail: string, opts: { chatId?: ChatId } = {}): string {
    const ref = this.failureRefs.mint(kind)
    const traceId = opts.chatId !== undefined ? this.traceByChat.get(opts.chatId) : undefined
    this.failureRefs.record({ ref, kind, ts: Date.now(), stage, detail, traceId })
    const sink = this.deps.config.trace
    if (sink !== undefined && sink.enabled) {
      sink.emit({
        traceId: traceId ?? newTraceId(sink.now()),
        chatId: opts.chatId,
        stage,
        ok: false,
        reason: detail,
        data: { ref, refKind: kind },
      })
    }
    this.deps.log('error', '故障参考号 ' + ref + ' [' + stage + ']: ' + detail)
    return ref
  }

  /** T4: connection-fault reference entry (wired from index.ts via
   * `connection.onFailure`); the returned reference is appended to the
   * transport's own log line. */
  registerConnectionFailure(stage: string, detail: string): string {
    return this.mintFailureRef('conn', 'connection', detail)
  }

  /** T4: message-fault reference entry for command-plane failures (e.g. the
   * /retry dispatch throw); the caller appends the returned reference to the
   * user-visible ⚠️ notice. */
  registerMessageFailure(chatId: ChatId, stage: TraceStage, detail: string): string {
    return this.mintFailureRef('msg', stage, detail, { chatId })
  }

  private async onSessionFlush(session: Session): Promise<void> {
    if (this.stopping) return
    const chatId = this.bySession.get(session.id)
    if (chatId === undefined) return
    // M1-E2: arbitrary session flushes debounce like turn/end — stop() still
    // forces the final saveMapping directly.
    this.saveMappingDebounced()
  }

  // ------------------------------------------------------------ registry facades

  /** Same-name delegations to the chat registry (D1-PR3): the command table's
   * ctx, the interim/turn event links and the outbound pipeline keep calling
   * the bridge exactly as before the split. */

  /** Get (or create) the agent for a chat. */
  private ensureChat(chatId: ChatId, nickname: string): Promise<ChatAgent> {
    return this.registry.ensureChat(chatId, nickname)
  }

  private effectiveCwd(chatId?: ChatId): string {
    return this.registry.effectiveCwd(chatId)
  }

  private resolvePresetId(chatId: ChatId): Promise<string | undefined> {
    return this.registry.resolvePresetId(chatId)
  }

  private saveMappingDebounced(): void {
    this.registry.saveMappingDebounced()
  }

  private healSessionCollision(chatId: ChatId): Promise<void> {
    return this.registry.healSessionCollision(chatId)
  }

  /**
   * /new: the registry disposes the agent and retires its session id so the
   * next inbound message creates a brand-new session (fresh history; the old
   * conversation stays on disk). The confirmation is sent directly through
   * the outbound pipeline since no agent is left to reply.
   */
  private async resetChat(chatId: ChatId, options?: { withTail?: boolean }): Promise<void> {
    // T4 (PR port 上下文尾巴)：只有确属用户主动 /new（withTail）且开关开启
    // 才抓尾巴——/workspace、/preset 等切档退役不带尾巴（窄化口径）。问候
    // 回合走 dispatchFollowup 的默认 source.kind 'plugin:dsh-onebot'（不冒充
    // user，评审修正②），档位降为 member（不硬编码 admin，评审修正①）。
    const withTail = options?.withTail === true && this.deps.config.chatTailsEnabled === true
    const tail = withTail ? await this.tails.read(chatId) : []
    await this.registry.resetChat(chatId)
    if (withTail) {
      this.tails.drop(chatId)
      // 评审修正：不裸 void——dispatchFollowup 内 await ensureChat（agent
      // 创建）可能抛错，此刻用户已收到「已开启新会话」确认；异常逃逸会成为
      // unhandled rejection 且问候回合静默丢失。捕获后 warn 可见，不静默也不崩。
      this.dispatchFollowup(chatId, buildGreetingPrompt(tail), 'member', undefined, { recordTail: false })
        .catch((error: unknown) => {
          this.deps.log('warn', '问候回合分发失败: ' + describeError(error))
        })
    }
    this.sendToChat(chatId, '✅ 已开启新会话，下一条消息将进入全新会话，旧对话历史保留在之前的会话中。').catch((error: unknown) => {
      this.deps.log('warn', 'reset notice send failed: ' + String(error))
    })
  }

  /**
   * Compose the QQ channel's scoped world for one agent: the QQ platform
   * prompt section and the qq_* tools. Registered on `agentCtx` (the agent's
   * own scope) instead of the plugin context, so Web/local sessions never see
   * the channel instructions or the media tools — they cannot (and should
   * not) push messages to QQ.
   */
  private installChannelScope(agentCtx: Context, chatId: ChatId): void {
    // T4 (PR port 提示词文件/记忆文件)：按 chat 类型组装附加设定（dm/group
    // 提示词文件）与记忆文本（只喂私聊），注入平台提示词段。
    const { extra, memoryText } = this.prompts.build(chatId, this.deps.config)
    agentCtx.systemPrompt.section({
      name: 'channel:dsh-onebot',
      order: 90,
      text: buildPlatformPrompt(
        this.deps.config.restrictedMemberPrefix,
        extra,
        memoryText,
        // 权限分档 A2 (#59): 成员档位工具权限档决定「·成员」段文案。
        this.deps.config.permissions?.memberTools ?? 'none',
        this.deps.config.promptStyle ?? 'tag',
      ),
    })
    registerTools(agentCtx, this, this.deps.connection, {
      maxImageBytes: this.deps.config.maxImageBytes,
      maxVoiceBytes: this.deps.config.maxVoiceBytes,
      maxFileBytes: this.deps.config.maxFileBytes,
      promptStyle: this.deps.config.promptStyle ?? 'tag',
    }, (level, message) => this.deps.log(level, message))
    // T2-B1: expose ask_user_question to QQ sessions (timed variant, 300s
    // default). The host registers the tool only for preset/Web scopes, and
    // the platform prompt previously banned the call on QQ; now QQ sessions
    // get a scoped shadow whose pending/answer loop the bridge settles (B2/B3).
    registerAskUserTool(agentCtx, {
      timeoutSeconds: ASK_USER_TIMEOUT_SECONDS,
      log: (level, message) => this.deps.log(level, message),
    })
    // T3-board: instant settle during the ask foreground wait — timed asks
    // dispatch 'user-questions/request' as a waterfall (the Web forwarder is
    // registered before us on the host root; the innermost noAnswerer last).
    // This listener answers from QQ; every non-timed / non-QQ case falls
    // through via next() (fail-open to the 300s→pending path).
    ;(agentCtx as { on: (event: string, listener: (request: unknown, next: () => Promise<unknown>) => unknown) => () => void })
      .on('user-questions/request', (request, next) => this.onForegroundQuestionRequest(request as ForegroundQuestionRequest, next))
    // B1: the host claims the inbox inside the pre-step waterfall, before it
    // appends user/message (a rejected or early-failing turn never does), so
    // mark a quiet source here to keep turn/end's notices suppressed too.
    ;(agentCtx as { on: (event: string, listener: (payload: unknown) => unknown) => () => void })
      .on('agent/inbox/claimed', payload => {
        const { agent, message } = payload as {
          agent: { session: Session }
          message: { source?: { kind?: string } }
        }
        const kind = message.source?.kind
        if (typeof kind !== 'string' || !this.quietSourceKinds.has(kind)) return
        this.quietSessions.add(agent.session)
        this.deferred.clearTimer(agent.session.id)
      })
  }

  // ------------------------------------------------------------ typing

  /**
   * 群聊 @ 表情回执：在触发回合的那条消息上贴一个表情（NapCat/SnowLuma 的
   * set_msg_emoji_like 扩展 action），补 QQ 群聊没有「正在输入」指示的空缺。
   * 门控与失败路径与 startTyping 对称：
   * - reactionOnMention 关（默认）→ 不做任何事（零行为差异）；
   * - 消息 id 非数字（理论上不会）→ 跳过；
   * - 实现不支持该 action（其他 OneBot 实现）→ 连接层报错，best-effort
   *   静默降级（debug 日志），绝不影响回复管线。
   */
  private sendReactionReceipt(chatId: ChatId, messageId: string): void {
    const config = this.deps.config
    if (config.reactionOnMention !== true) return
    const id = Number(messageId)
    if (!Number.isFinite(id)) return
    void this.guardedConnectionCall('set_msg_emoji_like', {
      message_id: id,
      emoji_id: String(config.reactionEmoji ?? 178),
    }, chatId).catch((error: unknown) => {
      this.deps.log('debug', '表情回执失败（set_msg_emoji_like 不受支持或连接不可用）: ' + describeError(error))
    })
  }

  /** Start the NapCat typing indicator (private chats only). */
  private startTyping(chat: ChatAgent): void {
    const ref = splitChatId(chat.chatId)
    if (ref.kind !== 'private') return
    this.stopTyping(chat)
    const pulse = (): void => {
      if (this.stopping) return
      void this.guardedConnectionCall('set_input_status', {
        user_id: Number(ref.target),
        event_type: 1,
      }, chat.chatId).catch(() => undefined)
    }
    pulse()
    chat.typingTimer = setInterval(pulse, 5_000).unref()
  }

  /** Stop the typing indicator. */
  private stopTyping(chat: ChatAgent): void {
    if (chat.typingTimer !== undefined) {
      clearInterval(chat.typingTimer)
      chat.typingTimer = undefined
    }
    const ref = splitChatId(chat.chatId)
    if (ref.kind !== 'private') return
    void this.guardedConnectionCall('set_input_status', {
      user_id: Number(ref.target),
      event_type: 0,
    }, chat.chatId).catch(() => undefined)
  }
}

export { OneBotNotConnectedError, OneBotActionError } from './connection.js'
