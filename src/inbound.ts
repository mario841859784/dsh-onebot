/**
 * Inbound pipeline (M2-D1-PR4): the OneBot-11 → agent-turn path. Two pieces:
 * `normalizeOneBot11`, the pure protocol-adaptation seam that reduces one
 * raw message event to a neutral NormalizedInbound (null = not processable),
 * and `InboundPipeline`, which runs the normalized message through the
 * policy gate → mention gate → command router → media resolution →
 * quote/forward expansion → rate limit → turn dispatch. Extracted verbatim
 * from bridge.ts — gate order, prefix assembly, media annotation and
 * rate-limit behavior are identical; the bridge keeps same-name facade
 * methods so the onFrame call site, the command table and the M2-T0
 * pipeline-order overrides keep working unchanged.
 * @module dsh-onebot/inbound
 */
import { writeFile } from 'node:fs/promises'

import type { OneBotEvent } from './connection.js'
import type { MediaStore } from './media.js'
import { extForInboundName } from './media.js'
import type { Transcriber } from './stt.js'
import { transcriptLabel } from './stt.js'
import type { OneBotSegment, MediaRef } from './cq.js'
import { cqUnescape, detectExplicitMention, detectMention, detectWakeName, parseMessage, segmentText, stripLeadingBotMention } from './cq.js'
import { gifFramesNote } from './gif-sheet.js'
import type { AccessPolicyConfig, ChatId, UserRole } from './chat.js'
import {
  buildChatId, buildDirectMessagePrefix, buildGroupMessagePrefix, buildPlainDirectHeader, buildPlainGroupHeader,
  classifyUserRole, dmAllowed, groupAllowed, RESTRICTED_PREFIX, sanitizeNickname, splitChatId, wrapPlainMessage,
  wrapUserMessage,
} from './chat.js'
import type { ChatKind, PromptStyle } from './chat.js'
import type { BridgeConfig } from './bridge.js'
import { resolveNoticeText } from './notices.js'
import type { ChatSettings } from './registry.js'
import { describeError } from './errors.js'
import { currentTrace, TRACE_REASONS } from './trace.js'

/**
 * The neutral shape normalizeOneBot11 extracts from one OneBot 11 message
 * event: exactly the fields the inbound pipeline consumes, with the event
 * shape quirks (message_type/user_id/group_id, segment-array-first parsing
 * with the CQ-string fallback, the raw sender-controlled nickname) resolved
 * at the boundary. `null` = not a processable chat message event.
 */
export interface NormalizedInbound {
  /** 'private' | 'group' — the OneBot message_type gate. */
  kind: 'private' | 'group'
  /** Sender QQ id, stringified ('' is gated out). */
  userId: string
  /** Group id for group messages; '' for private chats. */
  groupId: string
  /** The bridge chat id (private:<userId> | group:<groupId>). */
  chatId: ChatId
  /** Segment array when the event carried one (segment arrays win over CQ). */
  segments: OneBotSegment[] | undefined
  /** raw_message, falling back to the stringified message field. */
  raw: string
  /** Parsed plain text with media placeholders. */
  text: string
  /** Media refs parsed out of the message. */
  media: MediaRef[]
  /** OneBot message_id of the quoted (reply) message, if any. */
  replyId?: string
  /** OneBot forward id embedded in the message, if any. */
  forwardId?: string
  /** W2-②: the event's own message_id, stringified. Absent when the
   * implementation didn't send one — the pipeline's message_id dedup window
   * is skipped for those (nothing to key on). */
  messageId?: string
  /** Raw sender-controlled nickname (card ?? nickname ?? userId) — NOT yet
   * sanitized; the pipeline's M3-D5 identity whitelist sanitizes it before it
   * reaches the prefix, the boundary attribute or lastNickname. */
  nickname: string
  /** T1 (PR port): OneBot event.time（Unix 秒）。上游 v1 把它丢了，导致
   * 时间戳前缀永远取处理时刻——拉取旧消息时全错；0 = 事件未带时间。 */
  time: number
}

/** The get_msg fields needed to verify a reply author and expand its text. */
export interface QuotedMessageData {
  message?: unknown
  raw_message?: string
  message_type?: string
  group_id?: string | number
  user_id?: string | number
  peer_id?: string | number
  sender?: { user_id?: string | number; nickname?: string }
}

/**
 * Reduce one raw OneBot 11 event to the neutral inbound shape, or null when
 * the event is not a processable chat message (notice/recall, meta, unknown
 * message_type, or a missing sender id). Pure: no I/O, no state — the
 * connection's self_id learning stays in the transport layer and the
 * ignoreSelf comparison stays in the pipeline (both are runtime state).
 */
export function normalizeOneBot11(event: OneBotEvent): NormalizedInbound | null {
  const messageType = event.message_type
  if (messageType !== 'private' && messageType !== 'group') return null
  const userId = String(event.user_id ?? '')
  if (userId === '') return null
  const kind = messageType === 'private' ? 'private' : 'group'
  const groupId = kind === 'group' ? String(event.group_id ?? '') : ''
  const chatId = buildChatId(kind, kind === 'private' ? userId : groupId)
  const segments = Array.isArray(event.message) ? event.message as OneBotSegment[] : undefined
  const raw = typeof event.raw_message === 'string' ? event.raw_message : String(event.message ?? '')
  const messageId = event.message_id === undefined || event.message_id === null
    ? undefined
    : String(event.message_id)
  const parsed = parseMessage(segments, raw)
  const sender = event.sender ?? {}
  const nickname = typeof sender.card === 'string' && sender.card !== ''
    ? sender.card
    : typeof sender.nickname === 'string' && sender.nickname !== ''
      ? sender.nickname
      : userId
  return {
    kind,
    userId,
    groupId,
    chatId,
    segments,
    raw,
    text: parsed.text,
    media: parsed.media,
    replyId: parsed.replyId,
    forwardId: parsed.forwardId,
    messageId,
    nickname,
    // T1 (PR port): 保留事件时间（Unix 秒）供时间戳前缀使用；无效值归 0，
    // 前缀侧退回当前时间。
    time: Number(event.time) || 0,
  }
}

/** Narrow view of a live chat the inbound pipeline may touch — the
 * structural subset of the bridge's ChatAgent the pipeline reads/writes:
 * the unmerged-loop residue reset on each new user message, and the B7
 * sliding-window rate-limit fields. */
export interface InboundChat {
  loopBuffer: Array<{ id: string; text: string; sentAt: number }>
  loopPending: string | null
  dispatchTimes: number[]
  rateLimitNoticeAt: number | undefined
}

/**
 * 一条入站消息的结构化信息，随派发钩子（dispatchFollowup / interceptBusyTurn
 * 的 options.message）一起交出去，给接管派发的其它插件用，不必再解析文字。
 * 两种 promptStyle 都带；缺省格式下多带这份字段不改变任何文字输出。
 * 入站连发合并（inboxQueueEnabled）时几条在事件层就并成了一条，这里仍是
 * 一个对象：messageId / time 取最后一条，body 是合并后的原话。
 */
export interface InboundMessageInfo {
  /** 'private' | 'group'。 */
  kind: ChatKind
  /** 发送者 QQ 号。 */
  senderId: string
  /** 消毒后的昵称（sanitizeNickname，和前缀/信封里用的同一个值）。 */
  nickname: string
  /** OneBot message_id；没有时为 ''。 */
  messageId: string
  /** 群聊里是否算作叫到了机器人（@、引用即叫、唤醒词等）；私聊恒 false。 */
  mentioned: boolean
  /** 消息时间（Unix 秒）；事件没带有效时间时是处理时刻。 */
  time: number
  /** 发送者档位。 */
  role: UserRole
  /** 是否按受限用户（只回答问题）处理：群聊 + 非管理员 + restrictedMemberPrefix。 */
  restricted: boolean
  /** 信封里的那段原话（已含引用 / 合并转发展开与媒体标注），不带前缀/抬头、不带缩进。 */
  body: string
  /** 这条消息给模型看的格式。 */
  promptStyle: PromptStyle
}

/** dispatchFollowup 的 options（inbound 交出去的那一份）。 */
export interface InboundDispatchOptions {
  /** 群聊 @ 表情回执的目标消息 id（见 InboundContext.dispatchFollowup）。 */
  reactionMessageId?: string
  /** 结构化的消息信息（见 InboundMessageInfo）。 */
  message?: InboundMessageInfo
}

/** The bridge capabilities the inbound pipeline touches. Deliberately
 * narrower than BridgeDeps: the policy, the live registry views it needs
 * (chat lookup, per-chat settings, the idle sweep), media/transcriber, the
 * OneBot action gate, the outbound facade for the rate-limit notice, the
 * log, and the bridge-owned seams (command router, body building, quote
 * expansion, turn dispatch) kept as callbacks so the M2-T0 pipeline-order
 * test's bridge-instance overrides stay observable. dispatchFollowup is one
 * of those seams but its body stays bridge-resident (it orchestrates
 * ensureChat and the per-turn prefixes). */
export interface InboundContext {
  /** Raw OneBot action invocation (get_msg / get_image / get_record /
   * get_private_file_url / get_file / get_forward_msg). */
  call(action: string, params: Record<string, unknown>): Promise<unknown>
  /** The connection's own QQ id as currently learned (ignoreSelf + mention detection). */
  selfId(): string
  /** Access policy: DM/group allow lists and the admin set. */
  policy: AccessPolicyConfig
  /** Live chat lookup (loop-residue reset + the B7 rate-limit window). */
  getChat(chatId: ChatId): InboundChat | undefined
  /** Per-chat settings (recent-image registration for /ocr). */
  getSettings(chatId: ChatId): ChatSettings
  /** B8c: lazy idle-chat sweep before each inbound message. */
  sweepIdleChats(): Promise<void>
  /** Media store: ref resolution, URL downloads, fresh-path writes, temp cleanup. */
  media: MediaStore
  /** Voice transcriber. */
  transcriber: Transcriber
  /** Slash-command router (bridge facade: the command table's ctx lives there).
   * nickname (T9-A): pre-sanitized sender display name for the /steer
   * <user_message> boundary attribute. */
  tryHandleCommand(chatId: ChatId, text: string, userId: string, nickname?: string): Promise<boolean>
  /** T3-board /silent: silence-window probe (bridge-owned per-chat state).
   * True = normal messages are dropped silently. Checked right AFTER the
   * command router returns false, so all slash commands (including /silent
   * itself) bypass the mute and the unlock can never be swallowed. Optional:
   * absent = the host has no silencing wiring (pre-T3 behavior). */
  isSilenced?(chatId: ChatId): boolean
  /** Message body assembly (bridge facade: overridable, see the pipeline-order test). */
  buildBody(text: string, media: MediaRef[], chatId: ChatId): Promise<string>
  /** Quote expansion via the overridable bridge facade; a verified response
   * is reused for reply-only triggers instead of querying the same id twice. */
  expandQuote(messageId: string, verifiedData?: QuotedMessageData): Promise<string>
  /** Turn dispatch — bridge-owned orchestration (ensureChat + per-turn prefixes).
   *  options.reactionMessageId = 群聊 @ 表情回执：该消息命中「显式 @ 机器人」
   *  时由 inbound 传入，桥在回合启动点 best-effort 贴一次表情（缺席=不贴）。 */
  dispatchFollowup(chatId: ChatId, text: string, role: UserRole, nickname?: string, options?: InboundDispatchOptions): Promise<void>
  /** 群聊旁观 (#58)：未通过 @ 门控的群消息喂进每群旁听缓冲，规则触发时由
   * 桥开一次回顾回合。桥侧 enabled=false 即返回（挂点零行为）；缺席（旧
   * 测试桩）= 无旁观能力，drop 点行为与上游逐字节等价。 */
  feedBystander?(chatId: ChatId, entry: { seq: string; time: number; userId: string; nickname: string; text: string }): Promise<void>
  /** T2 (P1): busy-turn policy seam — invoked for every non-command message
   * after ALL gates (dedup/policy/mention/media/rate-limit), right before the
   * turn dispatch, so queue/steer can never bypass an existing gate. Returns
   * true when the seam consumed the message (queued with a once-per-turn
   * notice, or steered into the running turn); false = no running turn →
   * dispatch normally (the 0.8.1 path, byte-identical). `plain` = the message
   * carries no media, no quote and no forward (steer eligibility precondition:
   * media-bearing messages always queue, never steer). Optional: absent =
   * the pre-T2 pipeline (0.8.1 behavior for every message). */
  interceptBusyTurn?(chatId: ChatId, text: string, role: UserRole, nickname: string | undefined, plain: boolean, message?: InboundMessageInfo): Promise<boolean>
  /** T2-B3: ask_user_question answer seam — invoked for every plain message
   * after ALL gates and BEFORE interceptBusyTurn. Parses the raw text as a
   * reply to the chat's outstanding ask_user_question batch (纯选项选择 /
   * 答:前缀 / 跳过 — see question-answer.ts) and settles it through the host
   * userQuestions service. Returns true when consumed as an answer; any
   * failure (no active batch, non-answer text, settle error/REPLY_QUEUED)
   * returns false so the message reaches the conversation normally. */
  interceptQuestionAnswer?(chatId: ChatId, text: string): Promise<boolean>
  /** Outbound facade (the B7 rate-limit notice). */
  sendToChat(chatId: ChatId, text: string): Promise<string[]>
  /** Bridge log line callback. */
  log(level: 'info' | 'warn' | 'error' | 'debug', message: string): void
  /** The only config fields the inbound pipeline reads. The W2-② dedup
   * window rides as an optional intersection member so the bridge's
   * BridgeConfig type stays untouched (absent → the default window). */
  config: Pick<BridgeConfig, 'botQQ' | 'ignoreSelf' | 'requireMention' | 'rateLimitPerMinute' | 'restrictedMemberPrefix' | 'maxInboundFileBytes' | 'notices'> & Partial<{
    /** W2-② (chatId, message_id) dedup window in seconds; 0 disables. */
    dedupWindowSeconds: number
    /** T1 (PR port): 引用即叫——回复任意消息也算 @机器人（跳过作者核实）。 */
    replyCountsAsMention: boolean
    /** T1 (PR port): @全体即叫——@全体成员 也算 @机器人。 */
    atAllCountsAsMention: boolean
    /** T1 (PR port): 管理员/成员唤醒词（消息开头命中即视为 @机器人）。 */
    wakeNamesAdmin: string[]
    wakeNamesMember: string[]
    /** T6 (PR port GIF 分帧)：开关默认 false——关闭时gifFramesNote 不触碰
     *  文件系统，行为与上游逐字节等价。 */
    gifFramesEnabled: boolean
    /** 入站消息给模型看的格式：'tag'（缺省）= <user_message> 信封 + 前缀；
     *  'plain' = 自然语言抬头 + 缩进原话（见 chat.ts PromptStyle）。 */
    promptStyle: PromptStyle
  }>
}

/** W2-②: default (chatId, message_id) dedup window, aligned with the MIT
 * competitor's dedupWindowSeconds (300s). */
export const DEFAULT_DEDUP_WINDOW_SECONDS = 300
/** W2-②: max entries kept in the dedup window map (LRU-evicted beyond this)
 * so a flood of distinct message_ids cannot grow memory unbounded. */
export const DEDUP_MAX_ENTRIES = 4096

/** Constructor tuning knobs for the inbound pipeline (tests inject a fake
 * clock / a small LRU cap; production uses the defaults). */
export interface InboundPipelineOptions {
  /** Dedup window map capacity override (tests); default DEDUP_MAX_ENTRIES. */
  dedupMaxEntries?: number
  /** Clock override for the dedup window (tests); default Date.now. */
  now?: () => number
}

/**
 * The inbound pipeline: one normalized OneBot event → one agent turn.
 * Owns media resolution, quote/forward expansion and the B7 rate limit;
 * turn dispatch stays behind the context callback.
 */
export class InboundPipeline {
  private activeQuoteChatId: ChatId | undefined
  private readonly ctx: InboundContext
  /** W2-② dedup knobs (see InboundPipelineOptions). */
  private readonly dedupMaxEntries: number
  private readonly now: () => number
  /** W2-② dedup window state: "chatId#messageId" → first-seen epoch ms, in
   * insertion order (Map) so the oldest entry is the LRU victim. */
  private readonly seenMessages = new Map<string, number>()

  constructor(ctx: InboundContext, options: InboundPipelineOptions = {}) {
    this.ctx = ctx
    this.dedupMaxEntries = options.dedupMaxEntries ?? DEDUP_MAX_ENTRIES
    this.now = options.now ?? Date.now
  }

  /** W1/T5 health snapshot: how many message_ids are currently held in the
   * dedup window (LRU-capped; see DEDUP_MAX_ENTRIES). */
  get dedupWindowEntries(): number {
    return this.seenMessages.size
  }

  async processInbound(inbound: NormalizedInbound): Promise<void> {
    if (this.duplicated(inbound)) return
    const { kind, userId, groupId, chatId } = inbound
    if (this.ctx.config.ignoreSelf && this.ctx.selfId() !== '' && userId === this.ctx.selfId()) {
      // pipeline-hooks.md #5: this drop used to be fully silent.
      this.ctx.log('debug', '机器人自己的消息已忽略: ' + chatId)
      currentTrace()?.emit('self', { ok: false, reason: TRACE_REASONS.inboundSelf })
      return
    }
    const policy = this.ctx.policy
    if (kind === 'private') {
      if (!dmAllowed(userId, policy)) {
        this.ctx.log('debug', 'ignoring DM from non-allowed user ' + userId)
        currentTrace()?.emit('whitelist', { ok: false, reason: TRACE_REASONS.inboundDmBlocked })
        return
      }
    } else {
      if (!groupAllowed(groupId, policy)) {
        this.ctx.log('debug', 'ignoring group message from non-allowed group ' + groupId)
        currentTrace()?.emit('whitelist', { ok: false, reason: TRACE_REASONS.inboundGroupBlocked })
        return
      }
    }

    // T1 (PR port): 引用即叫/@全体即叫 开关与唤醒词门。mentionOpts 传给
    // detectMention；skipQuoteVerify 打开时跳过下方 requireMention 的引用
    // 作者复核（引用即叫的语义就是不再核实被引用那条的作者）。
    const mentionOpts = {
      reply: this.ctx.config.replyCountsAsMention === true,
      atAll: this.ctx.config.atAllCountsAsMention === true,
    }
    const skipQuoteVerify = mentionOpts.reply
    // 群聊 @ 表情回执判定：与唤醒判定解耦——只认「显式 @ 机器人」的段
    // （不含 @全体/reply 引用/唤醒词，与 detectExplicitMention 的
    // atAll=false 语义一致）。私聊 kind!=='group' 天然不贴。
    const atBotHit = kind === 'group'
      && detectExplicitMention(inbound.segments, inbound.raw, this.ctx.selfId(), this.ctx.config.botQQ, false)
    let mentioned = detectMention(inbound.segments, inbound.raw, this.ctx.selfId(), this.ctx.config.botQQ, mentionOpts)
    let verifiedQuote: QuotedMessageData | undefined
    let mentionDropReason: string = TRACE_REASONS.inboundUnmentioned
    // T1 (PR port): 唤醒词门——群聊里消息以唤醒词开头即视为 @机器人。
    // wakeNameHit 标记防止下方 requireMention 的显式 @ 复核把 mentioned
    // 置回 false。角色档取管理员/成员各自的唤醒词表。
    let wakeNameHit = false
    if (kind === 'group' && !mentioned) {
      const role = classifyUserRole(userId, policy.adminUsers)
      const wakeNames = role === 'admin'
        ? this.ctx.config.wakeNamesAdmin ?? []
        : this.ctx.config.wakeNamesMember ?? []
      if (wakeNames.length > 0) {
        const text = segmentText(inbound.segments, inbound.raw)
        if (detectWakeName(text, wakeNames)) {
          mentioned = true
          wakeNameHit = true
          currentTrace()?.emit('mention', {
            ok: true,
            reason: TRACE_REASONS.inboundWakeName,
            data: { names: [...wakeNames], textLen: text.length, preview: text.slice(0, 40), role },
          })
        }
      }
    }
    if (kind === 'group' && this.ctx.config.requireMention
      && !wakeNameHit && !skipQuoteVerify
      && !detectExplicitMention(inbound.segments, inbound.raw, this.ctx.selfId(), this.ctx.config.botQQ, mentionOpts.atAll)) {
      mentioned = false
      const bot = this.ctx.selfId() || this.ctx.config.botQQ
      if (bot !== '' && inbound.replyId !== undefined) {
        const messageId = numericReplyId(inbound.replyId)
        if (messageId === undefined) {
          mentionDropReason = TRACE_REASONS.quoteInvalidId
        } else {
          try {
            // The reply segment's optional qq is not authoritative. Resolve the
            // original author before commands, media I/O or busy-turn dispatch.
            verifiedQuote = await this.ctx.call('get_msg', { message_id: messageId }) as QuotedMessageData | undefined
            if (verifiedQuote != null && isCrossChatQuote(chatId, verifiedQuote, bot)) {
              verifiedQuote = undefined
              mentioned = false
              mentionDropReason = TRACE_REASONS.inboundReplyLookupFailed
              this.ctx.log('warn', '引用消息归属与当前聊天不一致，已拒绝跨聊唤醒: chat=' + chatId + ' id=' + messageId)
            } else {
              const author = String(verifiedQuote?.sender?.user_id ?? '')
              mentioned = author === bot
              // Stable reasons preserve trace same-cause dedup while distinguishing
              // an unavailable original from missing or non-bot author information.
              if (verifiedQuote == null) {
                mentionDropReason = TRACE_REASONS.inboundReplyLookupFailed
              } else if (author === '') {
                mentionDropReason = TRACE_REASONS.inboundReplyAuthorUnknown
              } else if (!mentioned) {
                mentionDropReason = TRACE_REASONS.inboundReplyOtherAuthor
              }
            }
          } catch (error) {
            // Deleted/unknown quotes and lookup failures must never wake the bot.
            mentionDropReason = TRACE_REASONS.inboundReplyLookupFailed
            this.ctx.log('debug', '引用作者校验失败，未唤醒机器人: ' + describeError(error))
          }
        }
      }
    }
    if (kind === 'group' && this.ctx.config.requireMention && !mentioned) {
      this.ctx.log('debug', mentionDropReason + ': ' + groupId)
      currentTrace()?.emit('mention', { ok: false, reason: mentionDropReason })
      // 群聊旁观 (#58)：被 @ 门挡下的消息不派发回合，改喂旁听缓冲（nickname
      // 在此尚未消毒，桥侧渲染回顾文本时统一 sanitize）。seam 缺席 = 零行为。
      if (this.ctx.feedBystander !== undefined) {
        await this.ctx.feedBystander(chatId, {
          seq: inbound.messageId ?? '',
          time: inbound.time,
          userId,
          nickname: inbound.nickname,
          text: inbound.text,
        })
      }
      return
    }

    // M3-D5 identity whitelist: the sanitized nickname feeds the single-line
    // prefix, the <user_message> attribute and lastNickname — one value,
    // provably line-safe and markup-free for all three surfaces.
    const nickname = sanitizeNickname(inbound.nickname)

    // B8c: lazy idle eviction before processing each inbound message (flush →
    // dispose → remove; the mapping is kept so the chat can resume).
    await this.ctx.sweepIdleChats()

    // A new user message starts a fresh reply cycle: drop any unmerged loop
    // residue from the previous cycle so interims never merge across turns.
    const priorChat = this.ctx.getChat(chatId)
    if (priorChat !== undefined) {
      priorChat.loopBuffer = []
      priorChat.loopPending = null
    }

    // Fire-and-forget temp cleanup on each inbound.
    void this.ctx.media.cleanupExpired()

    // Route commands before media/quote expansion. A reply-only group trigger
    // must already have passed author verification above; explicit @ commands
    // and private commands still avoid quote I/O. Register images lazily for /ocr.
    for (const ref of inbound.media) {
      if (ref.kind === 'image') this.ctx.getSettings(chatId).pendingImageRef = ref
    }
    if (await this.ctx.tryHandleCommand(chatId, inbound.text, userId, nickname)) {
      currentTrace()?.emit('command', { ok: true, reason: TRACE_REASONS.inboundCommand })
      return
    }

    // T3-board /silent: the silence window drops NORMAL messages only —
    // reached here means command routing already declined (slash commands
    // returned above), so /silent and friends are never muted by their own
    // window. The message has already paid the dedup/mention gates; the
    // lazy /ocr image registration above is harmless (the next image
    // refreshes the ref once the window lifts).
    if (this.ctx.isSilenced?.(chatId) === true) {
      this.ctx.log('debug', '静音窗口内，普通消息已忽略: ' + chatId)
      currentTrace()?.emit('dispatch', { ok: false, reason: TRACE_REASONS.inboundSilenced })
      return
    }

    const body = await this.ctx.buildBody(inbound.text, inbound.media, chatId)

    let quote = ''
    if (inbound.replyId !== undefined) {
      // Keep the bridge's expansion seam while reusing this message's lookup.
      const prevQuoteChatId = this.activeQuoteChatId
      this.activeQuoteChatId = chatId
      let quotePromise: Promise<string>
      try {
        quotePromise = this.ctx.expandQuote(inbound.replyId, verifiedQuote)
      } finally {
        this.activeQuoteChatId = prevQuoteChatId
      }
      quote = await quotePromise
    }
    let forward = ''
    if (inbound.forwardId !== undefined) {
      const expansion = await this.expandForward(inbound.forwardId)
      forward = expansion.text
      if (expansion.media.length > 0) {
        // Forward-embedded images ride the same buildBody pipeline (their
        // '[图片]' placeholders are inline in the expansion text). Preserve
        // the pre-routing /ocr ref so a direct image in the same message
        // stays the /ocr target.
        const pending = this.ctx.getSettings(chatId).pendingImageRef
        forward = await this.ctx.buildBody(expansion.text, expansion.media, chatId)
        this.ctx.getSettings(chatId).pendingImageRef = pending
      }
    }

    const isAdmin = classifyUserRole(userId, policy.adminUsers) === 'admin'
    if (this.rateLimited(chatId)) return

    // M3-D5: the whole sender-controlled payload (body + quote/forward
    // expansions) enters the prompt inside the <user_message> boundary, so
    // forged prefix lines, restricted-member tags and system-prompt-like text
    // stay pure data. The framework-generated group prefix and
    // RESTRICTED_PREFIX remain outside — the only trusted metadata.
    // promptStyle=plain keeps the same split: the unindented header line is
    // the only trusted metadata, every payload line is indented below it.
    const content = [forward, quote, body].filter(part => part !== '').join('\n')
    if (content.trim() === '') {
      // pipeline-hooks.md #17: this drop used to be fully silent.
      this.ctx.log('debug', '消息展开后无有效文本内容，已丢弃: ' + chatId)
      currentTrace()?.emit('dispatch', { ok: false, reason: TRACE_REASONS.inboundEmptyContent })
      return
    }
    const role: UserRole = isAdmin ? 'admin' : 'member'
    const restricted = kind === 'group' && !isAdmin && this.ctx.config.restrictedMemberPrefix
    const style = this.promptStyle()
    let final: string
    if (style === 'plain') {
      // promptStyle=plain：一行框架写的抬头（几点、谁、在哪儿说的、编号），
      // 下面原话每一行缩进两个全角空格——只有顶格的那行是框架写的，原话里
      // 伪造的抬头到了模型眼里也是缩进的。受限用户写进抬头括号（「，只回答
      // 问题」），代替 RESTRICTED_PREFIX。
      const header = kind === 'group'
        ? buildPlainGroupHeader(nickname, userId, mentioned, role, restricted, inbound.time, inbound.messageId)
        : buildPlainDirectHeader(nickname, userId, inbound.time, inbound.messageId)
      final = wrapPlainMessage(header, content)
    } else {
      // T2 (PR port): 带上本条消息的 message_id（<user_message mid="…">），
      // 模型可用 [[reply:<mid>]] 精确引用（出站半边见 outbound.ts sendToChat）。
      final = wrapUserMessage(content, userId, nickname, inbound.messageId)
      if (kind === 'group') {
        // 权限分档 A1: the group prefix carries the sender's tier so the model
        // can see who it is talking to without trusting message-internal text.
        final = buildGroupMessagePrefix(nickname, userId, mentioned, role, inbound.time) + final
        if (restricted) {
          final = RESTRICTED_PREFIX + final
        }
      } else {
        // T1 (PR port): 私聊也带时间戳前缀（拉旧消息时反映真实消息时间）。
        final = buildDirectMessagePrefix(inbound.time) + final
      }
    }
    // 结构化信息随派发钩子交出去（两种格式都带，不改文字输出）。
    const message: InboundMessageInfo = {
      kind,
      senderId: userId,
      nickname,
      messageId: inbound.messageId ?? '',
      mentioned: kind === 'group' && mentioned,
      time: inbound.time > 0 ? inbound.time : Math.floor(Date.now() / 1000),
      role,
      restricted,
      body: content,
      promptStyle: style,
    }
    // T2 (P1): the busy-turn policy seam runs AFTER every gate above (dedup /
    // self / policy / mention / command / rate-limit) and only around the
    // final dispatch — a queued or steered message has already paid for its
    // rate-limit slot and passed the whole pipeline. `plain` = no media, no
    // quote, no forward: the only shape eligible for steer (media-bearing
    // messages always queue so the full media pipeline runs for their own
    // turn). Seam absent = pre-T2 behavior (straight dispatch).
    const plain = inbound.media.length === 0 && inbound.replyId === undefined && inbound.forwardId === undefined
    // T2-B3: the ask_user_question answer seam runs BEFORE the busy-turn seam
    // and only for plain text (media/quote/forward never parse as answers).
    // A consumed answer ends here; any fall-through continues below unchanged.
    // The @ segment stays in the text as @<qq> (cq.ts); drop the bot's own, or
    // "@bot 1" never parses under requireMention. Only the parse sees this.
    if (plain && this.ctx.interceptQuestionAnswer !== undefined
      && await this.ctx.interceptQuestionAnswer(chatId, stripLeadingBotMention(
        inbound.text, inbound.segments, inbound.raw, this.ctx.selfId(), this.ctx.config.botQQ,
      ))) {
      currentTrace()?.emit('dispatch', { ok: true, reason: TRACE_REASONS.questionAnswered })
      return
    }
    if (this.ctx.interceptBusyTurn !== undefined
      && await this.ctx.interceptBusyTurn(chatId, final, role, nickname, plain, message)) {
      return
    }
    await this.ctx.dispatchFollowup(chatId, final, role, nickname,
      // 群聊 @ 表情回执：仅普通回合路径贴（命令/静音/限频/问答/忙回合/
      // 旁观路径都已在上方 return，天然不贴）；消息缺 id 时不贴。
      { reactionMessageId: atBotHit && inbound.messageId !== undefined && inbound.messageId !== '' ? inbound.messageId : undefined, message })
  }

  /** 当前的 promptStyle（缺省 'tag'；不认识的值也按 'tag'）。 */
  private promptStyle(): PromptStyle {
    return this.ctx.config.promptStyle === 'plain' ? 'plain' : 'tag'
  }

  /** W2-②: (chatId, message_id) sliding-window dedup against OneBot
   * re-delivery (reconnect replay / ws retry). Runs before every other gate
   * so a redelivered message can neither re-trigger a command nor reset the
   * loop residue; only events that normalize to processable chat messages
   * reach this — notice/meta/request events never enter the pipeline (see
   * docs/m1-characterization/pipeline-hooks.md #1/#3). Events without a
   * message_id are not deduped (nothing to key on). Window entries live in
   * an LRU-capped map: hits refresh recency (keeping the first-seen time, so
   * the window opens at first delivery), the oldest entry is evicted beyond
   * the cap. Returns true when the delivery must be silently skipped. */
  private duplicated(inbound: NormalizedInbound): boolean {
    const windowSeconds = this.ctx.config.dedupWindowSeconds ?? DEFAULT_DEDUP_WINDOW_SECONDS
    if (windowSeconds <= 0) return false
    if (inbound.messageId === undefined || inbound.messageId === '') return false
    const now = this.now()
    const key = inbound.chatId + '#' + inbound.messageId
    const seenAt = this.seenMessages.get(key)
    if (seenAt !== undefined && now - seenAt < windowSeconds * 1000) {
      this.seenMessages.delete(key)
      this.seenMessages.set(key, seenAt)
      this.ctx.log('debug', 'dedup hit in ' + inbound.chatId + ': message_id ' + inbound.messageId
        + ' redelivered within ' + windowSeconds + 's window, message skipped')
      currentTrace()?.emit('dedup', { ok: false, reason: TRACE_REASONS.inboundDedup })
      return true
    }
    this.seenMessages.delete(key)
    while (this.seenMessages.size >= this.dedupMaxEntries) {
      const oldest = this.seenMessages.keys().next().value
      if (oldest === undefined) break
      this.seenMessages.delete(oldest)
    }
    this.seenMessages.set(key, now)
    return false
  }

  /** B7: sliding-window inbound rate limit for normal (non-command) messages.
   * Commands consumed by tryHandleCommand never reach this. Returns true when
   * the message must be dropped; at most one notice is sent per window. */
  private rateLimited(chatId: ChatId): boolean {
    const limit = this.ctx.config.rateLimitPerMinute ?? 30
    if (limit <= 0) return false
    const chat = this.ctx.getChat(chatId)
    if (chat === undefined) return false
    const now = Date.now()
    chat.dispatchTimes = chat.dispatchTimes.filter(t => now - t < 60_000)
    if (chat.dispatchTimes.length < limit) {
      chat.dispatchTimes.push(now)
      return false
    }
    // pipeline-hooks.md #16: the drop decision itself used to be silent (only
    // the user-facing notice text existed).
    currentTrace()?.emit('ratelimit', { ok: false, reason: TRACE_REASONS.inboundRateLimited })
    if (chat.rateLimitNoticeAt === undefined || now - chat.rateLimitNoticeAt >= 60_000) {
      chat.rateLimitNoticeAt = now
      // T1 (#27): notices.rateLimited — false/'' = 不发，非空 string =
      // 自定义文案，true/缺省 = 默认文案；每窗口至多一条的语义不变。
      const notice = resolveNoticeText(this.ctx.config.notices?.rateLimited, '⏳ 消息太频繁，请稍后再试。')
      if (notice === null) return true
      void this.ctx.sendToChat(chatId, notice).catch((error: unknown) => {
        this.ctx.log('debug', '限流提示发送失败: ' + describeError(error))
        currentTrace()?.emit('ratelimit', { ok: false, reason: TRACE_REASONS.inboundRateNoticeFailed })
      })
    }
    return true
  }

  /**
   * Build the message body text: placeholders become annotated local paths
   * (images/voices/videos) and voice files are transcribed when enabled.
   */
  async buildBody(
    text: string,
    media: MediaRef[],
    chatId: ChatId,
  ): Promise<string> {
    if (media.length === 0) return text
    let out = text
    for (const ref of media) {
      const placeholder = placeholderFor(ref)
      const idx = out.indexOf(placeholder)
      // idx<0：占位符在文本里找不到（如手打的相同标签已先行被消费），跳过失败回退，原文保持不动。
      const annotation = await this.resolveMediaRef(ref, chatId)
      if (idx >= 0 && annotation !== '') {
        out = out.slice(0, idx) + annotation + out.slice(idx + placeholder.length)
      } else if (idx >= 0) {
        // pipeline-hooks.md #10: a failed resolution used to leave the
        // placeholder silently unresolved.
        this.ctx.log('debug', '媒体解析失败，占位符保留原文: ' + placeholder)
        currentTrace()?.emit('media', { ok: false, reason: TRACE_REASONS.mediaResolveFailed })
        // A sticker's label names a remote file nothing here can open: keep the bare tag.
        if (ref.stickerLabel !== undefined) {
          out = out.slice(0, idx) + '[表情包]' + out.slice(idx + placeholder.length)
        }
      }
    }
    return out
  }

  /** Resolve one media ref to a text annotation with a local path. */
  async resolveMediaRef(ref: MediaRef, chatId: ChatId): Promise<string> {
    if (ref.kind === 'file') {
      return await this.resolveNasFile(ref, chatId)
    }
    const resolved = await this.ctx.media.resolve(ref, async (kind, file) => {
      if (kind === 'image') {
        const data = await this.ctx.call('get_image', { file }) as { url?: string; file?: string }
        return { url: data.url, file: data.file }
      }
      if (kind === 'voice') {
        const data = await this.ctx.call('get_record', { file, out_format: 'mp3' }) as { file?: string; base64?: string }
        // SnowLuma: with out_format the server transcodes and returns `base64`
        // directly — prefer it and skip the url/file round-trip. NapCat keeps
        // returning only `file`, which falls through to the usual path.
        if (data.base64 !== undefined && data.base64 !== '') {
          return { file: 'base64://' + data.base64 }
        }
        return { file: data.file }
      }
      return undefined
    })
    if (resolved === undefined) return ''
    switch (resolved.kind) {
      case 'image':
        // Remember the most recent inbound image for /ocr (survives /new);
        // consume the pre-routing pending ref so /ocr never re-resolves it.
        const settings = this.ctx.getSettings(chatId)
        settings.lastImagePath = resolved.path
        settings.pendingImageRef = undefined
        // T6 (PR port GIF 分帧)：开关开启且确为 gif 时，旁边拼一张四格分帧长图
        // 附在消息里；关闭/失败一律静默为空串（不装依赖也不开开关时行为与上游
        // 逐字节等价）。
        return (ref.stickerLabel !== undefined ? '[表情包:' : '[图片:') + resolved.path + ']'
          + await gifFramesNote(resolved.path, this.ctx.config.gifFramesEnabled === true)
      case 'voice': {
        // #68: with STT enabled dispatch waits for the transcription — the
        // labeled transcript replaces the [语音] placeholder in the same
        // message body, so the model sees the voice once and replies once.
        // Failure/timeout/empty degrades back to the [语音] placeholder.
        if (this.ctx.transcriber.enabled) {
          try {
            const label = transcriptLabel(await this.ctx.transcriber.transcribe(resolved.path))
            if (label !== '') return label
            this.ctx.log('debug', '语音转写结果为空: ' + resolved.path)
            currentTrace()?.emit('transcribe', { ok: false, reason: TRACE_REASONS.sttEmpty })
          } catch (error) {
            this.ctx.log('warn', 'STT failed: ' + describeError(error))
            currentTrace()?.emit('transcribe', { ok: false, reason: '语音转写失败: ' + describeError(error) })
          }
        }
        return '[语音]'
      }
      case 'video':
        return '[视频:' + resolved.path + ']'
      default:
        return '[文件:' + resolved.path + ']'
    }
  }

  /**
   * Expand a quote through get_msg, or reuse its already verified response.
   * @param messageId - quoted OneBot message id.
   * @param verifiedData - optional response fetched by this inbound message's gate.
   * @returns the existing [引用] text, or an empty string when expansion fails.
   */
  async expandQuote(messageId: string, verifiedData?: QuotedMessageData, chatId?: ChatId): Promise<string> {
    const targetChatId = chatId ?? this.activeQuoteChatId
    const numericId = numericReplyId(messageId)
    if (numericId === undefined) {
      // An invalid quote must not block explicit @ / private entry points;
      // omit only its expansion and avoid an unusable get_msg request.
      this.ctx.log('debug', TRACE_REASONS.quoteInvalidId)
      currentTrace()?.emit('quote', { ok: false, reason: TRACE_REASONS.quoteInvalidId })
      return ''
    }
    try {
      // Local to one message: no cross-chat cache or shared mutable quote state.
      const data = verifiedData ?? await this.ctx.call('get_msg', { message_id: numericId }) as QuotedMessageData
      const selfId = this.ctx.selfId() || this.ctx.config.botQQ
      if (data != null && isCrossChatQuote(targetChatId, data, selfId)) {
        this.ctx.log('warn', '引用消息归属与当前聊天不一致，已阻止跨聊展开: chat=' + targetChatId + ' id=' + messageId)
        currentTrace()?.emit('quote', { ok: false, reason: '引用消息不属于当前聊天，已拒绝跨聊展开' })
        return ''
      }
      const segments = Array.isArray(data.message) ? data.message as OneBotSegment[] : undefined
      const raw = typeof data.raw_message === 'string' ? data.raw_message : ''
      // Issue #75 批次 A: 引用合并转发要拿到被引用消息的 forwardId ——
      // segmentText 只回纯文本（forwardId 被丢掉），改用 parseMessage 全量结果。
      const parsed = parseMessage(segments, raw)
      let text = cqUnescape(parsed.text)
      // T1 (PR port): 引用里带图片时把图落成本地文件喂给模型（上游只留
      // 文字）。单图落地失败只降级为纯文字引用，不影响其余内容。
      const imageNotes: string[] = []
      for (const segment of segments ?? []) {
        if (segment?.type !== 'image') continue
        const url = typeof segment.data?.url === 'string' ? segment.data.url : undefined
        const file = typeof segment.data?.file === 'string' ? segment.data.file : undefined
        const note = await this.quoteImageNote(
          typeof segment.data?.url === 'string' ? segment.data.url : undefined,
          typeof segment.data?.file === 'string' ? segment.data.file : undefined,
        )
        if (note !== '') imageNotes.push(note)
      }
      // Issue #75 批次 A: 被引用消息是合并转发时展开实际内容（复用正文路径
      // 的 expandForward）。接口失败/空响应/无文本节点由其内部降级为带原因码
      // 的占位，绝不阻塞引用主路径、绝不抛出到消息层（外层 catch 再兜一层）；
      // 不追加延迟重试——正文路径同样没有，保持行为一致（嵌套展开归批次 B）。
      let forwardSection = ''
      if (parsed.forwardId !== undefined) {
        const expansion = await this.expandForward(parsed.forwardId)
        // 引用的合并转发里嵌的图片走与引用图片相同的落地管线，注记与展开
        // 文本并列拼进引用段。
        for (const ref of expansion.media) {
          if (ref.kind !== 'image') continue
          const note = await this.quoteImageNote(ref.url, ref.file)
          if (note !== '') imageNotes.push(note)
        }
        // expandForward 的产出自带 [合并转发 id=…] 头（plain 是同义句），换掉
        // parseMessage 留下的裸占位，避免同一段里出现两个转发标记。
        text = text.replace('[合并转发]', '').trim()
        forwardSection = expansion.text
      }
      const base = forwardSection === ''
        ? text
        : [text, forwardSection].filter(part => part !== '').join('\n')
      const withImages = imageNotes.length > 0 ? base + '\n' + imageNotes.join('\n') : base
      if (withImages.trim() === '') return ''
      const name = data.sender?.nickname ?? ''
      if (this.promptStyle() === 'plain') {
        // plain：「引用了 名字 的话：…」，没名字「引用了一句：…」。
        return (name !== '' ? '引用了 ' + name + ' 的话：' : '引用了一句：') + withImages
      }
      return '[引用]' + (name !== '' ? name + ': ' : '') + withImages
    } catch (error) {
      this.ctx.log('debug', 'quote expansion failed: ' + describeError(error))
      currentTrace()?.emit('quote', { ok: false, reason: '引用消息展开失败，已降级为空引用: ' + describeError(error) })
      return ''
    }
  }

  /**
   * 引用里的一张图：落成本地文件并产出 `[引用里的图片:path]` 注记（含 GIF
   * 分帧，跟随主开关）。url/file 都缺、解析失败或拿不到路径时返回空串，
   * 单图失败静默跳过，不影响引用展开的主路径。
   */
  private async quoteImageNote(url: string | undefined, file: string | undefined): Promise<string> {
    if (url === undefined && file === undefined) return ''
    try {
      const resolved = await this.ctx.media.resolve({ kind: 'image', url, file }, async (_kind, refFile) => {
        const got = await this.ctx.call('get_image', { file: refFile }) as { url?: string; file?: string }
        return { url: got.url, file: got.file }
      })
      if (resolved !== undefined && typeof resolved.path === 'string' && resolved.path !== '') {
        // T6 (PR port GIF 分帧)：同正文图片——开启才附分帧，失败静默。
        return '[引用里的图片:' + resolved.path + ']'
          + await gifFramesNote(resolved.path, this.ctx.config.gifFramesEnabled === true)
      }
    } catch {
      // 单图失败静默跳过：引用展开的主路径（文字）不受影响。
    }
    return ''
  }

  /**
   * Fetch an inbound QQ file to a local path. NapCat's get_file may return
   * container-internal paths unreachable from this host, so:
   *   0. group chats prefer the group direct link (get_group_file_url —
   *      SnowLuma's get_file covers only image/voice caches, so group files
   *      must go through the standard group-file action);
   *   1. then the private-file direct link (get_private_file_url → HTTP
   *      CDN download, works for private chats);
   *   2. fall back to get_file base64 / http-url payloads.
   * Returns the [文件:path] annotation, or '' when disabled/failed.
   */
  private async resolveNasFile(ref: MediaRef, chatId: ChatId): Promise<string> {
    const name = ref.name !== undefined && ref.name !== '' ? ref.name : 'file'
    // The sender-controlled name never becomes the on-disk path (it could
    // otherwise overwrite chat-sessions.json etc.); only a whitelisted
    // extension survives into the fresh media_* name.
    const ext = extForInboundName(name)
    // Streaming size cap for both URL branches below (0 = uncapped).
    const maxBytes = this.ctx.config.maxInboundFileBytes > 0 ? this.ctx.config.maxInboundFileBytes : undefined
    const fid = ref.fileId ?? ref.file ?? ''
    if (fid === '') return ''
    // 0. Group-chat direct link: SnowLuma's get_file covers only image/voice
    //    caches, so group files must go through the standard group-file
    //    action. Failure (NapCat without it / no url) falls through below.
    const chatRef = splitChatId(chatId)
    if (chatRef.kind === 'group') {
      try {
        const group = await this.ctx.call('get_group_file_url', {
          group_id: Number(chatRef.target),
          file_id: fid,
        }) as { url?: string }
        if (group.url !== undefined && group.url !== '') {
          try {
            const localPath = await this.ctx.media.downloadUrl(group.url, ext, maxBytes)
            this.ctx.log('info', 'qq group file fetched via direct link: ' + localPath)
            return '[文件:' + localPath + ']'
          } catch (error) {
            this.ctx.log('warn', 'qq group file direct download failed: ' + describeError(error))
          }
        }
      } catch (error) {
        this.ctx.log('debug', 'get_group_file_url failed (falling back): ' + describeError(error))
      }
    }
    try {
      // 1. Private-chat direct link (works without any container access).
      const direct = await this.ctx.call('get_private_file_url', { file_id: fid }) as {
        url?: string
      }
      if (direct.url !== undefined && direct.url !== '') {
        try {
          const localPath = await this.ctx.media.downloadUrl(direct.url, ext, maxBytes)
          this.ctx.log('info', 'qq file fetched via direct link: ' + localPath)
          return '[文件:' + localPath + ']'
        } catch (error) {
          this.ctx.log('warn', 'qq file direct download failed: ' + describeError(error))
        }
      }
    } catch (error) {
      this.ctx.log('debug', 'get_private_file_url failed (falling back to get_file): ' + describeError(error))
    }
    // 2. get_file: with NapCat's file server enabled it returns a `base64`
    //    payload or an http(s) `url`; otherwise a container path we cannot reach.
    try {
      const data = await this.ctx.call('get_file', { file: fid }) as {
        file?: string
        url?: string
        base64?: string
        file_size?: string | number
      }
      const size = Number(data.file_size ?? 0)
      if (this.ctx.config.maxInboundFileBytes > 0 && size > this.ctx.config.maxInboundFileBytes) {
        this.ctx.log('warn', 'qq file too large (' + size + 'B), skipping fetch')
        currentTrace()?.emit('media', { ok: false, reason: TRACE_REASONS.nasFileTooLarge })
        return ''
      }
      if (data.base64 !== undefined && data.base64 !== '') {
        const localPath = await this.writeMediaFile(Buffer.from(data.base64, 'base64'), ext)
        if (localPath !== '') {
          this.ctx.log('info', 'qq file fetched via get_file base64: ' + localPath)
          return '[文件:' + localPath + ']'
        }
      }
      if (data.url !== undefined && /^https?:\/\//.test(data.url)) {
        try {
          const localPath = await this.ctx.media.downloadUrl(data.url, ext, maxBytes)
          this.ctx.log('info', 'qq file fetched via get_file url: ' + localPath)
          return '[文件:' + localPath + ']'
        } catch (error) {
          this.ctx.log('warn', 'qq file direct download failed: ' + describeError(error))
        }
      }
    } catch (error) {
      this.ctx.log('debug', 'get_file base64/url path failed: ' + describeError(error))
    }
    this.ctx.log('warn', 'qq file fetch failed: no direct link / base64 / http url available for ' + fid)
    currentTrace()?.emit('media', { ok: false, reason: TRACE_REASONS.nasFileFailed })
    return ''
  }

  /** Write bytes into the media dir under a fresh unpredictable name; returns the path or ''. */
  private async writeMediaFile(buffer: Buffer, ext: string): Promise<string> {
    try {
      // freshPath mints media_<ts>_<uuid><ext>: inbound data can never land
      // on a known name (chat-sessions.json etc.) no matter what the sender
      // chose as the file name.
      await this.ctx.media.ensure()
      const localPath = this.ctx.media.freshPath(ext)
      await writeFile(localPath, buffer)
      return localPath
    } catch (error) {
      this.ctx.log('warn', 'media write failed: ' + describeError(error))
      return ''
    }
  }

  /**
   * Expand a combined-forward id into "name: content" lines, collecting
   * embedded image segments into the media list (they flow through the same
   * buildBody pipeline as inbound media). Failure or an empty expansion no
   * longer returns a silent placeholder: the resId plus a short reason
   * (api-error / empty-response / no-text-nodes) stays in the model context
   * so it can self-serve via the whitelisted get_forward_msg tool.
   *
   * Real nested forwards inside a node (type:'forward' segments) recurse one
   * level at a time up to FORWARD_MAX_DEPTH layers in total; `visited` keeps
   * every resId already expanded on this chain so a self-referencing forward
   * cannot loop. Inbound/quote callers use the defaults (top-level call).
   */
  async expandForward(
    forwardId: string,
    depth = 1,
    visited: Set<string> = new Set([forwardId]),
  ): Promise<{ text: string; media: MediaRef[] }> {
    try {
      // NapCat's get_forward_msg accepts `message_id` or `id`; sending both
      // also covers go-cqhttp-style implementations. Its response nodes are
      // OneBot node segments: { type: 'node', data: { nickname, user_id,
      // message: [...] } } — the flat `sender`/`content` shape is kept as a
      // fallback for other implementations.
      const data = await this.ctx.call('get_forward_msg', { id: forwardId, message_id: forwardId }) as {
        messages?: Array<{
          sender?: { nickname?: string; user_id?: number | string }
          message?: unknown
          content?: unknown
          data?: { nickname?: string; user_id?: number | string; message?: unknown; content?: unknown }
        }>
      }
      const nodes = data.messages ?? []
      const lines: string[] = []
      const media: MediaRef[] = []
      for (const node of nodes) {
        const nodeData = node.data
        const name = nodeData?.nickname ?? node.sender?.nickname
          ?? String(nodeData?.user_id ?? node.sender?.user_id ?? '未知')
        // NapCat v4 puts the message at the TOP level of the node (no data
        // wrapper); OneBot node segments keep data.message/data.content, and
        // go-cqhttp-style implementations use the flat sender/content shape.
        const text = await nodeContentText(
          nodeData?.message ?? nodeData?.content ?? node.message ?? node.content, name, media, lines,
          depth, visited, resId => this.expandForward(resId, depth + 1, visited),
        )
        if (text !== '') lines.push(name + ': ' + text)
      }
      if (lines.length === 0) {
        const reason = nodes.length === 0 ? 'empty-response' : 'no-text-nodes'
        currentTrace()?.emit('forward', { ok: false, reason: '合并转发未展开: ' + reason })
        return { text: this.forwardFailedText(forwardId, reason), media }
      }
      // T2 (PR port): 成功展开也带上 id——模型看到 [合并转发 id=…] 后可以用
      // [[reply:<mid>]] 引用原消息，或经 get_forward_msg 自助复查。
      const head = this.promptStyle() === 'plain' ? '一段合并转发（编号 ' + forwardId + '）：' : '[合并转发 id=' + forwardId + ']'
      return { text: head + '\n' + truncateForwardLines(lines).join('\n'), media }
    } catch (error) {
      this.ctx.log('info', 'forward expansion failed: resId=' + forwardId + ': ' + describeError(error))
      currentTrace()?.emit('forward', { ok: false, reason: '合并转发展开失败: ' + describeError(error) })
      return { text: this.forwardFailedText(forwardId, 'api-error'), media: [] }
    }
  }

  /** 合并转发没展开时给模型看的那一句。tag：`[合并转发 id=… 未展开: 原因码]`
   * （原样）；plain：`一段合并转发（编号 …，没展开：原因）`。 */
  private forwardFailedText(forwardId: string, reason: 'api-error' | 'empty-response' | 'no-text-nodes'): string {
    if (this.promptStyle() !== 'plain') return '[合并转发 id=' + forwardId + ' 未展开: ' + reason + ']'
    const why = reason === 'api-error' ? '接口调用失败' : reason === 'empty-response' ? '接口返回是空的' : '里面没有文字'
    return '一段合并转发（编号 ' + forwardId + '，没展开：' + why + '）'
  }
}

/**
 * Parse a decimal reply id without producing NaN or rounding an integer.
 * Also the validation rule for qq_send_forward's `{ id }` nodes (tools.ts).
 * @param messageId - raw OneBot reply id (signed ids remain supported).
 * @returns the exact numeric id, or undefined when no safe request can be made.
 */
export function numericReplyId(messageId: string): number | undefined {
  // Keep negative int32 ids and safe larger adapter ids; reject coercions such
  // as empty strings, whitespace, hexadecimal, fractions and exponent notation.
  // Some adapters send numeric segment fields despite the string-valued type.
  const raw = String(messageId)
  if (raw.trim() !== raw || !/^-?\d+$/.test(raw)) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : undefined
}

/** The placeholder a media ref contributes to the parsed text. */
function placeholderFor(ref: MediaRef): string {
  switch (ref.kind) {
    case 'image': return ref.stickerLabel ?? '[图片]'
    case 'voice': return '[语音]'
    case 'video': return '[视频]'
    default: return ref.name !== undefined ? '[文件:' + ref.name + ']' : '[文件]'
  }
}

/** Combined-forward expansion caps: at most 50 node lines / 8000 characters. */
const FORWARD_MAX_LINES = 50
const FORWARD_MAX_CHARS = 8000
/** 总展开层数上限：顶层合并转发是第 1 层，节点内嵌套转发最多再展开到第 2 层。 */
const FORWARD_MAX_DEPTH = 2

/**
 * Cap expanded forward lines at 50 nodes / 8000 characters so a huge merged
 * forward cannot flood the model context. The dropped tail is announced with
 * a marker pointing at the whitelisted get_forward_msg self-serve tool.
 */
function truncateForwardLines(lines: readonly string[]): string[] {
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    if (kept.length >= FORWARD_MAX_LINES || used + line.length + 1 > FORWARD_MAX_CHARS) {
      const remaining = lines.length - kept.length
      kept.push('(已截断，剩余 ' + remaining + ' 节点，可用 get_forward_msg 自查)')
      return kept
    }
    kept.push(line)
    used += line.length + 1
  }
  return kept
}

/**
 * Extract text from a forward-node content (segment array or CQ string).
 * Image segments are collected into `media` and contribute a '[图片]'
 * placeholder (annotated by buildBody like inbound media, `name` carries the
 * owning node's nickname). Nested node segments recurse: their text joins
 * `lines` as their own "name: text" entry instead of being swallowed as
 * '[非文本]'.
 *
 * Real nested forwards (type:'forward' with an id/resId) expand recursively
 * through `expandNested` while the total depth stays within FORWARD_MAX_DEPTH;
 * each expansion's lines join `lines` so the FORWARD_MAX_LINES/FORWARD_MAX_CHARS
 * caps and the get_forward_msg self-serve marker keep applying. A resId already
 * seen on this chain (`visited`) or past the depth cap degrades to a one-line
 * placeholder instead of looping or flooding.
 */
async function nodeContentText(
  content: unknown,
  ownerName: string,
  media: MediaRef[],
  lines: string[],
  depth: number,
  visited: Set<string>,
  expandNested: (resId: string) => Promise<{ text: string; media: MediaRef[] }>,
): Promise<string> {
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const seg of content) {
      const s = seg as { type?: string; data?: Record<string, unknown> }
      if (s?.type === 'text') { parts.push(String(s.data?.text ?? '')); continue }
      if (s?.type === 'face') { parts.push('😀'); continue }
      if (s?.type === 'image') {
        media.push({
          kind: 'image',
          url: typeof s.data?.url === 'string' && s.data.url !== '' ? s.data.url : undefined,
          file: typeof s.data?.file === 'string' && s.data.file !== '' ? s.data.file : undefined,
          name: ownerName,
        })
        parts.push('[图片]')
        continue
      }
      if (s?.type === 'node' && typeof s.data === 'object' && s.data !== null) {
        const nested = s.data as { nickname?: string; user_id?: number | string; message?: unknown; content?: unknown }
        const nestedName = nested.nickname ?? String(nested.user_id ?? ownerName)
        const nestedText = await nodeContentText(nested.message ?? nested.content, nestedName, media, lines, depth, visited, expandNested)
        if (nestedText !== '') lines.push(nestedName + ': ' + nestedText)
        continue
      }
      if (s?.type === 'forward') {
        // Real nested forward: NapCat puts the id at data.id, go-cqhttp-style
        // implementations use data.resId (same fallback as parseMessage).
        const raw = s.data?.id ?? s.data?.resId
        const resId = typeof raw === 'string' && raw !== '' ? raw
          : typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : undefined
        if (resId === undefined) { parts.push('[非文本]'); continue }
        if (visited.has(resId)) {
          parts.push('[嵌套合并转发 id=' + resId + ' 已展开过，跳过以防循环]')
          continue
        }
        if (depth + 1 > FORWARD_MAX_DEPTH) {
          parts.push('[嵌套合并转发 id=' + resId + ' 已达展开深度上限，可用 get_forward_msg 自查]')
          continue
        }
        visited.add(resId)
        // expandForward never throws: failures degrade to the reason-code
        // placeholder inside the returned text, so the nested forward stays
        // visible in the expansion without blocking the outer one.
        const expansion = await expandNested(resId)
        for (const line of expansion.text.split('\n')) lines.push(line)
        media.push(...expansion.media)
        continue
      }
      parts.push('[非文本]')
    }
    return parts.join('').trim()
  }
  if (typeof content === 'string') return content.trim()
  return ''
}

/**
 * Return true when a get_msg payload explicitly belongs to a different chat
 * than chatId (preventing crafted [CQ:reply,id=...] from leaking messages
 * across groups or from private DMs into a group). Payloads that omit
 * message_type/group_id/peer_id stay allowed for adapter compatibility.
 */
export function isCrossChatQuote(chatId: ChatId | undefined, data: QuotedMessageData, selfId?: string): boolean {
  if (chatId === undefined) return false
  const sep = chatId.indexOf(':')
  if (sep <= 0) return false
  const kind = chatId.slice(0, sep)
  const target = chatId.slice(sep + 1)
  const groupId = data.group_id !== undefined && String(data.group_id) !== '' && String(data.group_id) !== '0'
    ? String(data.group_id)
    : undefined
  if (kind === 'group') {
    if (data.message_type !== undefined && data.message_type !== 'group') return true
    if (groupId !== undefined && groupId !== target) return true
    return false
  }
  if (kind === 'private') {
    if (data.message_type !== undefined && data.message_type !== 'private') return true
    if (groupId !== undefined) return true
    const peerId = data.peer_id !== undefined && String(data.peer_id) !== '' && String(data.peer_id) !== '0'
      ? String(data.peer_id)
      : undefined
    if (peerId !== undefined && peerId !== target) return true
    const userId = data.user_id !== undefined && String(data.user_id) !== '' && String(data.user_id) !== '0'
      ? String(data.user_id)
      : undefined
    if (userId !== undefined && selfId !== undefined && selfId !== '' && userId !== target && userId !== selfId) return true
    return false
  }
  return false
}
