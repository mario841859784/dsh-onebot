import type { OneBotEvent } from './connection.js';
import type { MediaStore } from './media.js';
import type { Transcriber } from './stt.js';
import type { OneBotSegment, MediaRef } from './cq.js';
import type { AccessPolicyConfig, ChatId, UserRole } from './chat.js';
import type { ChatKind, PromptStyle } from './chat.js';
import type { BridgeConfig } from './bridge.js';
import type { ChatSettings } from './registry.js';
/**
 * The neutral shape normalizeOneBot11 extracts from one OneBot 11 message
 * event: exactly the fields the inbound pipeline consumes, with the event
 * shape quirks (message_type/user_id/group_id, segment-array-first parsing
 * with the CQ-string fallback, the raw sender-controlled nickname) resolved
 * at the boundary. `null` = not a processable chat message event.
 */
export interface NormalizedInbound {
    /** 'private' | 'group' — the OneBot message_type gate. */
    kind: 'private' | 'group';
    /** Sender QQ id, stringified ('' is gated out). */
    userId: string;
    /** Group id for group messages; '' for private chats. */
    groupId: string;
    /** The bridge chat id (private:<userId> | group:<groupId>). */
    chatId: ChatId;
    /** Segment array when the event carried one (segment arrays win over CQ). */
    segments: OneBotSegment[] | undefined;
    /** raw_message, falling back to the stringified message field. */
    raw: string;
    /** Parsed plain text with media placeholders. */
    text: string;
    /** Media refs parsed out of the message. */
    media: MediaRef[];
    /** OneBot message_id of the quoted (reply) message, if any. */
    replyId?: string;
    /** OneBot forward id embedded in the message, if any. */
    forwardId?: string;
    /** W2-②: the event's own message_id, stringified. Absent when the
     * implementation didn't send one — the pipeline's message_id dedup window
     * is skipped for those (nothing to key on). */
    messageId?: string;
    /** Raw sender-controlled nickname (card ?? nickname ?? userId) — NOT yet
     * sanitized; the pipeline's M3-D5 identity whitelist sanitizes it before it
     * reaches the prefix, the boundary attribute or lastNickname. */
    nickname: string;
    /** T1 (PR port): OneBot event.time（Unix 秒）。上游 v1 把它丢了，导致
     * 时间戳前缀永远取处理时刻——拉取旧消息时全错；0 = 事件未带时间。 */
    time: number;
}
/** The get_msg fields needed to verify a reply author and expand its text. */
export interface QuotedMessageData {
    message?: unknown;
    raw_message?: string;
    message_type?: string;
    group_id?: string | number;
    user_id?: string | number;
    peer_id?: string | number;
    sender?: {
        user_id?: string | number;
        nickname?: string;
    };
}
/**
 * Reduce one raw OneBot 11 event to the neutral inbound shape, or null when
 * the event is not a processable chat message (notice/recall, meta, unknown
 * message_type, or a missing sender id). Pure: no I/O, no state — the
 * connection's self_id learning stays in the transport layer and the
 * ignoreSelf comparison stays in the pipeline (both are runtime state).
 */
export declare function normalizeOneBot11(event: OneBotEvent): NormalizedInbound | null;
/** Narrow view of a live chat the inbound pipeline may touch — the
 * structural subset of the bridge's ChatAgent the pipeline reads/writes:
 * the unmerged-loop residue reset on each new user message, and the B7
 * sliding-window rate-limit fields. */
export interface InboundChat {
    loopBuffer: Array<{
        id: string;
        text: string;
        sentAt: number;
    }>;
    loopPending: string | null;
    dispatchTimes: number[];
    rateLimitNoticeAt: number | undefined;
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
    kind: ChatKind;
    /** 发送者 QQ 号。 */
    senderId: string;
    /** 消毒后的昵称（sanitizeNickname，和前缀/信封里用的同一个值）。 */
    nickname: string;
    /** OneBot message_id；没有时为 ''。 */
    messageId: string;
    /** 群聊里是否算作叫到了机器人（@、引用即叫、唤醒词等）；私聊恒 false。 */
    mentioned: boolean;
    /** 消息时间（Unix 秒）；事件没带有效时间时是处理时刻。 */
    time: number;
    /** 发送者档位。 */
    role: UserRole;
    /** 是否按受限用户（只回答问题）处理：群聊 + 非管理员 + restrictedMemberPrefix。 */
    restricted: boolean;
    /** 信封里的那段原话（已含引用 / 合并转发展开与媒体标注），不带前缀/抬头、不带缩进。 */
    body: string;
    /** 这条消息给模型看的格式。 */
    promptStyle: PromptStyle;
}
/** dispatchFollowup 的 options（inbound 交出去的那一份）。 */
export interface InboundDispatchOptions {
    /** 群聊 @ 表情回执的目标消息 id（见 InboundContext.dispatchFollowup）。 */
    reactionMessageId?: string;
    /** 结构化的消息信息（见 InboundMessageInfo）。 */
    message?: InboundMessageInfo;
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
    call(action: string, params: Record<string, unknown>): Promise<unknown>;
    /** The connection's own QQ id as currently learned (ignoreSelf + mention detection). */
    selfId(): string;
    /** Access policy: DM/group allow lists and the admin set. */
    policy: AccessPolicyConfig;
    /** Live chat lookup (loop-residue reset + the B7 rate-limit window). */
    getChat(chatId: ChatId): InboundChat | undefined;
    /** Per-chat settings (recent-image registration for /ocr). */
    getSettings(chatId: ChatId): ChatSettings;
    /** B8c: lazy idle-chat sweep before each inbound message. */
    sweepIdleChats(): Promise<void>;
    /** Media store: ref resolution, URL downloads, fresh-path writes, temp cleanup. */
    media: MediaStore;
    /** Voice transcriber. */
    transcriber: Transcriber;
    /** Slash-command router (bridge facade: the command table's ctx lives there).
     * nickname (T9-A): pre-sanitized sender display name for the /steer
     * <user_message> boundary attribute. */
    tryHandleCommand(chatId: ChatId, text: string, userId: string, nickname?: string): Promise<boolean>;
    /** T3-board /silent: silence-window probe (bridge-owned per-chat state).
     * True = normal messages are dropped silently. Checked right AFTER the
     * command router returns false, so all slash commands (including /silent
     * itself) bypass the mute and the unlock can never be swallowed. Optional:
     * absent = the host has no silencing wiring (pre-T3 behavior). */
    isSilenced?(chatId: ChatId): boolean;
    /** Message body assembly (bridge facade: overridable, see the pipeline-order test). */
    buildBody(text: string, media: MediaRef[], chatId: ChatId): Promise<string>;
    /** Quote expansion via the overridable bridge facade; a verified response
     * is reused for reply-only triggers instead of querying the same id twice. */
    expandQuote(messageId: string, verifiedData?: QuotedMessageData): Promise<string>;
    /** Turn dispatch — bridge-owned orchestration (ensureChat + per-turn prefixes).
     *  options.reactionMessageId = 群聊 @ 表情回执：该消息命中「显式 @ 机器人」
     *  时由 inbound 传入，桥在回合启动点 best-effort 贴一次表情（缺席=不贴）。 */
    dispatchFollowup(chatId: ChatId, text: string, role: UserRole, nickname?: string, options?: InboundDispatchOptions): Promise<void>;
    /** 群聊旁观 (#58)：未通过 @ 门控的群消息喂进每群旁听缓冲，规则触发时由
     * 桥开一次回顾回合。桥侧 enabled=false 即返回（挂点零行为）；缺席（旧
     * 测试桩）= 无旁观能力，drop 点行为与上游逐字节等价。 */
    feedBystander?(chatId: ChatId, entry: {
        seq: string;
        time: number;
        userId: string;
        nickname: string;
        text: string;
    }): Promise<void>;
    /** T2 (P1): busy-turn policy seam — invoked for every non-command message
     * after ALL gates (dedup/policy/mention/media/rate-limit), right before the
     * turn dispatch, so queue/steer can never bypass an existing gate. Returns
     * true when the seam consumed the message (queued with a once-per-turn
     * notice, or steered into the running turn); false = no running turn →
     * dispatch normally (the 0.8.1 path, byte-identical). `plain` = the message
     * carries no media, no quote and no forward (steer eligibility precondition:
     * media-bearing messages always queue, never steer). Optional: absent =
     * the pre-T2 pipeline (0.8.1 behavior for every message). */
    interceptBusyTurn?(chatId: ChatId, text: string, role: UserRole, nickname: string | undefined, plain: boolean, message?: InboundMessageInfo): Promise<boolean>;
    /** T2-B3: ask_user_question answer seam — invoked for every plain message
     * after ALL gates and BEFORE interceptBusyTurn. Parses the raw text as a
     * reply to the chat's outstanding ask_user_question batch (纯选项选择 /
     * 答:前缀 / 跳过 — see question-answer.ts) and settles it through the host
     * userQuestions service. Returns true when consumed as an answer; any
     * failure (no active batch, non-answer text, settle error/REPLY_QUEUED)
     * returns false so the message reaches the conversation normally. */
    interceptQuestionAnswer?(chatId: ChatId, text: string): Promise<boolean>;
    /** Outbound facade (the B7 rate-limit notice). */
    sendToChat(chatId: ChatId, text: string): Promise<string[]>;
    /** Bridge log line callback. */
    log(level: 'info' | 'warn' | 'error' | 'debug', message: string): void;
    /** The only config fields the inbound pipeline reads. The W2-② dedup
     * window rides as an optional intersection member so the bridge's
     * BridgeConfig type stays untouched (absent → the default window). */
    config: Pick<BridgeConfig, 'botQQ' | 'ignoreSelf' | 'requireMention' | 'rateLimitPerMinute' | 'restrictedMemberPrefix' | 'maxInboundFileBytes' | 'notices'> & Partial<{
        /** W2-② (chatId, message_id) dedup window in seconds; 0 disables. */
        dedupWindowSeconds: number;
        /** T1 (PR port): 引用即叫——回复任意消息也算 @机器人（跳过作者核实）。 */
        replyCountsAsMention: boolean;
        /** T1 (PR port): @全体即叫——@全体成员 也算 @机器人。 */
        atAllCountsAsMention: boolean;
        /** T1 (PR port): 管理员/成员唤醒词（消息开头命中即视为 @机器人）。 */
        wakeNamesAdmin: string[];
        wakeNamesMember: string[];
        /** T6 (PR port GIF 分帧)：开关默认 false——关闭时gifFramesNote 不触碰
         *  文件系统，行为与上游逐字节等价。 */
        gifFramesEnabled: boolean;
        /** 入站消息给模型看的格式：'tag'（缺省）= <user_message> 信封 + 前缀；
         *  'plain' = 自然语言抬头 + 缩进原话（见 chat.ts PromptStyle）。 */
        promptStyle: PromptStyle;
    }>;
}
/** W2-②: default (chatId, message_id) dedup window, aligned with the MIT
 * competitor's dedupWindowSeconds (300s). */
export declare const DEFAULT_DEDUP_WINDOW_SECONDS = 300;
/** W2-②: max entries kept in the dedup window map (LRU-evicted beyond this)
 * so a flood of distinct message_ids cannot grow memory unbounded. */
export declare const DEDUP_MAX_ENTRIES = 4096;
/** Constructor tuning knobs for the inbound pipeline (tests inject a fake
 * clock / a small LRU cap; production uses the defaults). */
export interface InboundPipelineOptions {
    /** Dedup window map capacity override (tests); default DEDUP_MAX_ENTRIES. */
    dedupMaxEntries?: number;
    /** Clock override for the dedup window (tests); default Date.now. */
    now?: () => number;
}
/**
 * The inbound pipeline: one normalized OneBot event → one agent turn.
 * Owns media resolution, quote/forward expansion and the B7 rate limit;
 * turn dispatch stays behind the context callback.
 */
export declare class InboundPipeline {
    private activeQuoteChatId;
    private readonly ctx;
    /** W2-② dedup knobs (see InboundPipelineOptions). */
    private readonly dedupMaxEntries;
    private readonly now;
    /** W2-② dedup window state: "chatId#messageId" → first-seen epoch ms, in
     * insertion order (Map) so the oldest entry is the LRU victim. */
    private readonly seenMessages;
    constructor(ctx: InboundContext, options?: InboundPipelineOptions);
    /** W1/T5 health snapshot: how many message_ids are currently held in the
     * dedup window (LRU-capped; see DEDUP_MAX_ENTRIES). */
    get dedupWindowEntries(): number;
    processInbound(inbound: NormalizedInbound): Promise<void>;
    /** 当前的 promptStyle（缺省 'tag'；不认识的值也按 'tag'）。 */
    private promptStyle;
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
    private duplicated;
    /** B7: sliding-window inbound rate limit for normal (non-command) messages.
     * Commands consumed by tryHandleCommand never reach this. Returns true when
     * the message must be dropped; at most one notice is sent per window. */
    private rateLimited;
    /**
     * Build the message body text: placeholders become annotated local paths
     * (images/voices/videos) and voice files are transcribed when enabled.
     */
    buildBody(text: string, media: MediaRef[], chatId: ChatId): Promise<string>;
    /** Resolve one media ref to a text annotation with a local path. */
    resolveMediaRef(ref: MediaRef, chatId: ChatId): Promise<string>;
    /**
     * Expand a quote through get_msg, or reuse its already verified response.
     * @param messageId - quoted OneBot message id.
     * @param verifiedData - optional response fetched by this inbound message's gate.
     * @returns the existing [引用] text, or an empty string when expansion fails.
     */
    expandQuote(messageId: string, verifiedData?: QuotedMessageData, chatId?: ChatId): Promise<string>;
    /**
     * 引用里的一张图：落成本地文件并产出 `[引用里的图片:path]` 注记（含 GIF
     * 分帧，跟随主开关）。url/file 都缺、解析失败或拿不到路径时返回空串，
     * 单图失败静默跳过，不影响引用展开的主路径。
     */
    private quoteImageNote;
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
    private resolveNasFile;
    /** Write bytes into the media dir under a fresh unpredictable name; returns the path or ''. */
    private writeMediaFile;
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
    expandForward(forwardId: string, depth?: number, visited?: Set<string>): Promise<{
        text: string;
        media: MediaRef[];
    }>;
    /** 合并转发没展开时给模型看的那一句。tag：`[合并转发 id=… 未展开: 原因码]`
     * （原样）；plain：`一段合并转发（编号 …，没展开：原因）`。 */
    private forwardFailedText;
}
/**
 * Parse a decimal reply id without producing NaN or rounding an integer.
 * Also the validation rule for qq_send_forward's `{ id }` nodes (tools.ts).
 * @param messageId - raw OneBot reply id (signed ids remain supported).
 * @returns the exact numeric id, or undefined when no safe request can be made.
 */
export declare function numericReplyId(messageId: string): number | undefined;
/**
 * Return true when a get_msg payload explicitly belongs to a different chat
 * than chatId (preventing crafted [CQ:reply,id=...] from leaking messages
 * across groups or from private DMs into a group). Payloads that omit
 * message_type/group_id/peer_id stay allowed for adapter compatibility.
 */
export declare function isCrossChatQuote(chatId: ChatId | undefined, data: QuotedMessageData, selfId?: string): boolean;
