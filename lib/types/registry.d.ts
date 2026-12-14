/**
 * The chat↔session registry (M2-D1-PR3): one live ChatAgent per QQ chat with
 * the chats/bySession dual index, session-id minting and retirement
 * (brokenSessions + the durable retired-sessions.json record), the per-chat
 * switchable-session list (switchable-sessions.json, the /session switch-back
 * history), the chat-sessions.json mapping persistence (save + debounced flush
 * + restart resume), the per-chat settings that survive /new, and the shared
 * create/resume assembly (C2) behind ensureChat/loadMapping. Extracted from
 * bridge.ts — persistence formats, retirement semantics and assembly
 * behavior are unchanged; the bridge keeps same-name facades so the command
 * table, the outbound pipeline and the session-event links keep working.
 * @module dsh-onebot/registry
 */
import type { Agent, AgentRegistry, ModelSelection } from '@deepseek-ai/dsh-agent';
import type { SessionId, SessionStore } from '@deepseek-ai/dsh-session';
import type { Context } from '@deepseek-ai/cordis';
import type { MediaRef } from './cq.js';
import type { ChatId, UserRole } from './chat.js';
import type { AgentPresetsLike, BridgeConfig, SessionPersistenceLike, WorkspaceRegistryLike } from './bridge.js';
/** One switchable (retired-but-intact) session of a chat: /new, /workspace and
 * /preset switches retire the live session with its history intact — /session
 * can switch the chat back to it. Newest first, deduped, capped per chat. */
export interface SwitchableSession {
    id: string;
    retiredAt: number;
}
/** The outcome of a /session switch attempt (the command layer phrases the
 * user-facing reply from `reason`; `message` carries the resume error text). */
export type SessionSwitchOutcome = {
    ok: true;
    sessionId: string;
} | {
    ok: false;
    reason: 'busy' | 'not-switchable' | 'broken' | 'resume-failed';
    message: string;
};
/** R2: one pending serial-number selection snapshot — the numbered list a
 * bare /workspace|/model|/preset|/session rendered, kept per chat so a
 * following `/cmd <序号>` picks an entry without re-listing. `payload` stores the exact
 * resolved value (workspace path / provider id / preset id / switchable session
 * id; the model level-2 list stores the model id under `provider`). Single
 * shared slot: a fresh bare call of any kind overwrites it, other commands
 * never touch it; expiry is judged lazily at the next numeric reply (commands.ts
 * PENDING_SELECTION_TTL_MS) — no timer, and the field is never persisted. */
export interface PendingSelection {
    kind: 'workspace' | 'model' | 'preset' | 'session';
    /** /model only: 'providers' (level 1) or 'models' (level 2). */
    phase?: 'providers' | 'models';
    /** /model level 2: the provider the listed models belong to. */
    provider?: string;
    /** The numbered entries as displayed; payload is what a hit applies. */
    items: Array<{
        label: string;
        payload: string;
    }>;
    createdAt: number;
}
/** Per-chat settings that survive /new and collision heals (M2-D1-PR3):
 * resetChat and healSessionCollision never clear the entry, so every field
 * below keeps its value across session resets — exactly the pre-PR3 map
 * semantics. The entry is removed only by idle eviction (B8c). */
export interface ChatSettings {
    /** /workspace override (survives /new, so the next agent for the chat is
     * created under the new directory). */
    workspacePath?: string;
    /** /preset override (survives /new resets). */
    presetOverride?: string;
    /** /mode override (true=interim, false=instant); undefined defers to the
     * global config. */
    interimOverride?: boolean;
    /** /goal (reminds the model of the objective each turn). */
    goal?: string;
    /** Most recent inbound image path (for /ocr), survives /new resets. */
    lastImagePath?: string;
    /** C6a: most recent inbound image ref, registered before command routing
     * so /ocr can resolve it lazily when the message carried a command. */
    pendingImageRef?: MediaRef;
    /** R2: pending serial-number selection snapshot (see PendingSelection);
     * ephemeral UI state — survives /new like every field here but never
     * persisted, and bounded by the lazy 5-minute TTL instead. */
    pendingSelection?: PendingSelection;
    /** T3-board /silent: the chat's silence-window end (epoch ms). Survives
     * /new like every field here (silence is a property of the CHAT, not the
     * session) and rides the chat-sessions.json persistence, so a plugin
     * restart no longer lifts the mute. A bare /silent clears the field
     * explicitly. Expired values are dropped at persist time. */
    silentUntil?: number;
}
/** One live per-chat agent. */
export interface ChatAgent {
    chatId: ChatId;
    sessionId: SessionId;
    agent: Agent;
    dispose(): Promise<void>;
    /** B8c: last activity timestamp (creation, dispatchFollowup, turn events);
     * the idle sweep evicts chats idle longer than chatIdleEvictDays. */
    lastActivityAt: number;
    /** Text deferred one step in either outbound mode — proven interim by the
     * next assistant/message (flushed live), else the final at turn/end.
     * M3-D2a: the former instant-mode-only pendingFinal folded in. */
    loopPending: string | null;
    /** Sent interim messages awaiting turn/end summary (text kept for the recap
     * t2i card). `sentAt` drives the per-message auto-recall scheduled after
     * each interim's send completes. */
    loopBuffer: Array<{
        id: string;
        text: string;
        sentAt: number;
    }>;
    /** Per-interim 90s (config interimRecallMs) auto-recall timers, keyed by
     * message id; cleared when turn/end recalls the originals immediately. */
    recallTimers: Map<string, ReturnType<typeof setTimeout>>;
    /** Interim message ids already auto-revoked by their 90s timer during a long
     * turn — skipped by the turn/end immediate recall (already gone from QQ). */
    recalledInterimIds: Set<string>;
    /** Last assistant message id already handled — duplicate session events
     * (streaming/usage re-emits of the same message) must not re-send it. */
    lastHandledMessageId: string | undefined;
    /** Whether a turn is currently generating. */
    busy: boolean;
    /** B7: dispatch timestamps of normal (non-command) messages inside the
     * current 60s sliding window (rateLimitPerMinute). */
    dispatchTimes: number[];
    /** B7: when the last rate-limit notice was sent (at most one per window). */
    rateLimitNoticeAt: number | undefined;
    typingTimer: ReturnType<typeof setInterval> | undefined;
    lastNickname: string;
    /** Roles of dispatched turns not yet opened (FIFO, consumed at turn/start). */
    pendingTurnRoles: UserRole[];
    /** Role of the currently running turn; stays 'member' (fail-closed) until a
     * turn/start assigns the head of pendingTurnRoles. */
    activeTurnRole: UserRole;
    /** The last user message text actually fed to the agent (for /retry). */
    lastFollowup: string | undefined;
}
/** The preset id a session's own record names: newest logged selection, else the creation header. */
export declare function resolveRecordedPreset(inspection: {
    meta: {
        agentPreset?: string;
    };
    events: readonly {
        type?: string;
        data?: {
            agentPreset?: string;
        };
    }[];
}): string | undefined;
/** What the registry touches. Deliberately narrower than BridgeDeps: the
 * agent registry, the persistence/workspace/preset services, the config
 * subset the registry reads, and three bridge-owned hooks — the stop flag,
 * the typing-indicator teardown for a chat leaving the registry, and the
 * channel-scope installer (the qq_* tools call back into the bridge, so the
 * agent setup closure cannot be assembled without it). */
export interface RegistryDeps {
    agents: AgentRegistry;
    /** Durable session store: B8c flushes a session before its chat is evicted. */
    sessions: SessionStore;
    sessionPersistence: SessionPersistenceLike | undefined;
    workspaceRegistry: WorkspaceRegistryLike | undefined;
    agentPresets: AgentPresetsLike | undefined;
    defaultModel: (() => ModelSelection | undefined) | undefined;
    /** DSH home directory (host's $DSH_HOME / ~/.dsh). Only used by the
     * optional 退休会话自动恢复 probe to locate `<dshHome>/sessions`;
     * undefined falls back to the same env/home resolution index.ts uses. */
    dshHome?: string;
    /** The only config fields the registry reads. */
    config: Pick<BridgeConfig, 'mediaDir' | 'workspacePath' | 'agentPreset' | 'agentPresetGroup' | 'restrictedMemberPrefix' | 'maxImageBytes' | 'maxVoiceBytes' | 'maxFileBytes' | 'chatIdleEvictDays' | 'groupWorkspacePath' | 'sessionAutoRecover' | 'startupResumeEnabled'>;
    log(level: 'info' | 'warn' | 'error' | 'debug', message: string): void;
    /** Bridge stop flag (guards the resume loop). */
    isStopping(): boolean;
    /** Bridge-owned chat runtime teardown when a chat leaves the registry:
     * stop the typing indicator. Interim recall timers are cleared by the
     * registry itself (ChatAgent state), keeping the reset/heal semantics
     * byte-identical to the pre-split code. */
    onChatRemoved(chat: ChatAgent): void;
    /** Register the QQ platform prompt section + qq_* tools on a new agent's
     * own scope — bridge-owned because the tools call back into the bridge. */
    installChannelScope(agentCtx: Context, chatId: ChatId): void;
}
/**
 * T3 port (上游 0.9.19 退休会话自动恢复): probe the host's session
 * persistence root for the newest still-usable session id of one chat.
 *
 * The probe is intentionally standalone and read-only: any failure
 * (missing root, unreadable dir, unexpected layout) resolves to undefined
 * so callers degrade silently to the pre-port behavior.
 *
 * Host layout (verified against dsh 0.2.2 dsh-session-persistence-jsonl,
 * replacing the contributor's flat-layout assumption):
 *   `<root>/<projectKey(cwd)>/<encodeSegment(sessionId)>/session.v4.jsonl[.zstd]`
 * — two directory levels, with the generation log file named
 * `session.v<n>.jsonl` (optionally `.zstd`-compressed; v0 was plain
 * `session.jsonl`). A session dir without a log file is not usable.
 *
 * Note on encoding: sessionIdForChat only emits [A-Za-z0-9-], which the
 * host's encodeSegment keeps verbatim, so the scanned session dir names
 * can be matched against the raw chat session-id prefix (bare id or
 * suffixed `<prefix>-xxxx` from create-collision healing).
 */
export declare function findLatestSessionForChat(sessionsRoot: string, sessionIdPrefix: string): Promise<string | undefined>;
/**
 * The chat↔session registry: dual index, persistence pair, per-chat settings
 * and the shared create/resume assembly. Created by the ChatBridge
 * constructor; the bridge delegates its same-name registry methods here.
 */
/** #62: detect non-transient host write-handle ownership conflict. */
export declare function isWriteHandleOwnedError(error: unknown): boolean;
/** #62: thrown when resuming a mapped/evicted session fails because another
 * instance still holds its write handle — prevents silent retire + fork and
 * lets the bridge surface a rate-limited user-visible notice. */
export declare class SessionWriteHandleOwnedError extends Error {
    readonly chatId: ChatId;
    readonly sessionId: string;
    constructor(chatId: ChatId, sessionId: string, cause: unknown);
}
export declare class ChatRegistry {
    private readonly deps;
    /** Live chats by chat id. */
    readonly chats: Map<string, ChatAgent>;
    /** Reverse index: session id → chat id (routes session events to chats). */
    readonly bySession: Map<string, string>;
    /** Per-chat settings (workspace/preset/mode/goal/ocr), lazy-created. */
    private readonly chatSettings;
    /** Session ids whose persisted logs are unusable (collision heals, failed
     * resumes, create collisions); creates must avoid them. Deliberately kept
     * apart from retiredSessionIds: /session's soft-retired (switchable) ids
     * land in retiredSessionIds only, so they stay switch-back targets. */
    private readonly brokenSessions;
    /** Session ids retired across restarts (durable copy in retired-sessions.json):
     * both the broken ones and the soft-retired /session switchables. */
    retiredSessionIds: Set<string>;
    /** Per-chat switchable retired sessions (/session history), newest first. */
    private switchableByChat;
    private mappingSaveTimer;
    /** #56: snapshot of chat-sessions.json at the last load/save so saveMapping
     * can detect out-of-band user edits, preserve untouched disk entries, warn,
     * and retain a .bak copy before writing. */
    private lastSyncedMapping;
    private lastSyncedMappingRaw;
    /** Resolves once the on-disk chat mapping has been loaded (wired by the bridge's start()). */
    mappingLoaded: Promise<void>;
    constructor(deps: RegistryDeps);
    /** The (lazy-created) settings entry for one chat. */
    getSettings(chatId: ChatId): ChatSettings;
    /** T3-board /silent: the still-open silence windows across all chats
     * (expired entries excluded). The bridge replays these into its in-memory
     * Map after loadMapping so a restart does not lift a running mute. */
    silenceWindows(): Array<{
        chatId: ChatId;
        until: number;
    }>;
    /** C2: default-model wiring shared by the create and resume assembly paths
     * — the agent options for the registry call only (the deployment default
     * rides in as `provider`/`model`; dsh 0.2.2 carries the mutable selection
     * itself via `agent.model`, seeded from these options). Undefined fields
     * when the deployment has no default model. */
    private modelWiring;
    /** C2: the AgentSetup closure shared by the create and resume assembly
     * paths. The only difference between the callers is the preset: a resumed
     * session rejoins the preset it recorded itself; a fresh create reuses the
     * config/default resolution already recorded in its header meta. */
    private buildSetup;
    /** C2: the ChatAgent literal shared by the create and resume assembly
     * paths — every field starts at its neutral initial value. `nickname` is
     * the one deliberate divergence between the callers (create seeds it from
     * the inbound message, resume keeps the pre-C2 hardcoded ''); pinned by
     * the M2-C2 characterization tests in bridge.spec.ts. */
    private createChatAgent;
    /** B8a: in-flight creates keyed by chat id — concurrent first messages for
     * one chat join a single create instead of racing (pre-B8a, two dispatches
     * could both pass the empty-map check and agents.create ran twice with the
     * same derived session id; the second chats.set won and the first agent
     * leaked). */
    private readonly pendingCreates;
    /** B8c: chats evicted for idleness, kept resumable (chat id → last session
     * id plus the D4b persisted-settings snapshot, since chatSettings is cleared
     * on eviction). NOT retired: saveMapping keeps writing them, so the mapping
     * file never drops an evicted chat and a later message resumes its session. */
    private readonly evictedChats;
    /** Get (or create) the agent for a chat. */
    ensureChat(chatId: ChatId, nickname: string): Promise<ChatAgent>;
    private createChat;
    /** T3: apply the persisted-settings snapshot (mode/goal/workspace override)
     * of an evicted or reset chat onto its settings entry — shared by the
     * evicted-resume path and its retired-session fast path. */
    private restoreEvictedSettings;
    /** Resume persisted chats from the mapping file (best-effort). */
    loadMapping(): Promise<void>;
    /** T3 port (上游 0.9.19, 退休会话自动恢复): resolve the sessions root
     * for the auto-recovery probe — the injected dshHome when the bridge
     * provides one, else the same $DSH_HOME / ~/.dsh resolution index.ts
     * uses (duplicated here because registry must not import index.ts). */
    private sessionsRoot;
    /** T3 port (上游 0.9.19, 退休会话自动恢复): probe the host persistence
     * root for the newest usable session of one chat. Independent probe +
     * silent degradation: any failure resolves to undefined and the caller
     * keeps the pre-port behavior. */
    private findRecoverableSession;
    /** T4 (#15): quarantine an unparsable/structurally invalid mapping file —
     * warn, copy it to `<chat-sessions.json>.bak` (an existing .bak is never
     * overwritten: the earliest post-corruption copy wins), and leave the load
     * with an empty mapping so the chat stays usable. */
    private quarantineCorruptMapping;
    /** Resume one persisted chat from its recorded session id (shared by
     * loadMapping and the B8c evicted-chat resume). */
    private resumeChat;
    private mappingPath;
    /** T3 (hole C): make a just-set /workspace override durable even when the
     * chat is not live (before its first message, or after a failed resume).
     * saveMapping covers chats/evictedChats plus (T3-R2) a settings-only
     * fallback, so the settings survive either way — the snapshot still pins
     * the chat's real mapping session id over the derived bare id. Snapshots
     * the chat into evictedChats under its mapping session id — or the derived bare id
     * when the chat never went live (the resume then fails harmlessly and a
     * fresh session is created with the settings intact). No-op for a live
     * chat: the normal save path covers it. */
    noteWorkspaceOverride(chatId: ChatId): void;
    saveMapping(): Promise<void>;
    /** #56: read the current on-disk mapping before writing, detect external
     * user edits against lastSyncedMappingRaw, preserve a .bak copy when disk
     * diverged, and merge by chatId so untouched hand-edits survive saves. */
    private mergeWithDiskMapping;
    /** #56: retain a .bak copy of chat-sessions.json before overwriting an
     * externally-modified file (mirrors quarantineCorruptMapping COPYFILE_EXCL). */
    private backupMappingBeforeOverwrite;
    saveMappingDebounced(): void;
    /** B8c: dispose chats whose last activity is older than chatIdleEvictDays
     * (0 disables; default 7). Called before each inbound message: the session
     * is flushed, the agent disposed, and the chat removed from
     * chats/bySession/settings — NOT retired, the mapping keeps the pair so a
     * later message (or a restart) resumes the same session. */
    sweepIdleChats(): Promise<void>;
    private evictChat;
    /** Whether a session id must never be created again (this run or on disk). */
    private isSessionIdBlocked;
    /** A suffixed session id for a chat that avoids every blocked id. */
    private freshSessionId;
    /** Permanently retire a session id: in-memory plus durable on-disk record,
     * so a restart never reuses an id whose log collides with a fresh session. */
    private retireSession;
    /** T4 (#15): the run's hard-retired (broken) session count, straight from
     * the retire record — the /session list surfaces it so broken history
     * stays visible to the admin. */
    brokenSessionCount(): number;
    /** Whether the persistence layer already owns a durable log for this id —
     * true means reusing the id would collide (stale on-disk log or live entry).
     * A read failure counts as no log so the caller falls back to the normal
     * path rather than blocking an id on a transient error. */
    private hasPersistedLog;
    private retiredPath;
    loadRetired(): Promise<void>;
    private saveRetired;
    private switchablePath;
    /** Load the per-chat switchable lists from disk (same discipline as
     * loadRetired: only a missing file means "fresh start"; a read failure or
     * corrupt JSON keeps the current in-memory lists so a later save never
     * obliterates them). */
    loadSwitchable(): Promise<void>;
    /** Atomic write of the switchable lists (temp + rename, like saveRetired). */
    private saveSwitchable;
    /** The chat's switchable retired sessions (a copy; newest first). */
    switchableSessions(chatId: ChatId): SwitchableSession[];
    /** Record a just-soft-retired session as switchable for its chat: dedupe by
     * id (a later re-retire refreshes retiredAt and moves it to the front),
     * newest first, capped per chat. */
    private recordSwitchable;
    private removeSwitchable;
    /** /session switch success: the target session is live again — lift the
     * retired mark (in-memory plus the durable file) so the NORMAL resume paths
     * (restart loadMapping, idle-evict re-activation) keep finding it. The
     * create paths stay protected without the mark: hasPersistedLog catches the
     * target's own log and the create-collision fallback covers the rest. */
    private unRetireSession;
    /**
     * /session <序号>: switch a chat back to one of its switchable (soft-retired)
     * sessions. Validation is per-chat (chat A's history is invisible to chat
     * B) and refuses broken ids. With a live chat the current session is
     * soft-retired into the list first (the retire half of resetChat — the
     * settings carrier included — so a failed resume still rebuilds cleanly);
     * with no live chat the switch is carried through evictedChats like
     * noteWorkspaceOverride. On success the target is un-retired and leaves the
     * list (it is the current session); on resume failure the target is
     * hard-retired, dropped from the list, and the chat falls back to a fresh
     * session on its next message — it never gets stuck.
     */
    switchSession(chatId: ChatId, targetSessionId: string): Promise<SessionSwitchOutcome>;
    /** T3-R1 (review closure): carry the chat's persisted settings across a
     * reset or a collision heal — snapshot them into evictedChats under the
     * (about-to-be-retired) session id, so the trailing saveMapping keeps the
     * entry instead of dropping the chat's workspace/goal/mode on a restart.
     * Only persisted fields trigger the snapshot (a plain /new or heal keeps
     * the exact pre-T3 on-disk behavior: entry dropped); the recorded session
     * id is retired by the caller, so the carrier is never resumed. Shared by
     * resetChat and healSessionCollision — logic frozen to the original
     * resetChat inline snapshot. */
    private snapshotRetainedSettings;
    /**
     * Recover from a session-log collision: the live session cannot append to
     * the mismatched on-disk log, so dispose the agent and rebuild the chat on
     * a fresh session id. The user is asked to resend.
     */
    healSessionCollision(chatId: ChatId): Promise<void>;
    /**
     * Effective workspace directory for a chat's sessions: the per-chat
     * /workspace override when set, else the configured workspacePath, falling
     * back to the host process cwd.
     *
     * T3 port (上游 0.9.19 群工作区): a group chat whose groupWorkspacePath
     * is configured gets its own workspace directory — the per-chat /workspace
     * override still wins, private chats and unconfigured deployments behave
     * exactly as before.
     */
    effectiveCwd(chatId?: ChatId): string;
    /**
     * The preset id a NEW session records and joins: the configured id when set,
     * else the deployment default — the same resolution the Web surface applies,
     * so cross-channel sessions carry the same header fact. A roster that cannot
     * resolve the effective id leaves the header bare and the session uncomposed,
     * exactly like a failed mount.
     */
    resolvePresetId(chatId: ChatId): Promise<string | undefined>;
    /**
     * The preset id a persisted session recorded for itself (newest logged
     * selection wins, else the creation header), or undefined when it recorded
     * none or the record cannot be read — a legacy session resumes under the
     * config/default, preserving its original behavior.
     */
    private recordedPresetFor;
    /**
     * Join the QQ agent to the configured agent preset (the deployment default
     * when unset) so its tools/prompt sections/skill catalog resolve against the
     * preset composition instead of the empty global layer. `preferred` — the
     * preset the session itself recorded — overrides the config (its history was
     * produced under that composition; replaying it differently would break the
     * recorded tool calls); a conflicting config only logs. Best-effort: a
     * broken preset falls back to the previous behavior rather than failing the
     * chat.
     */
    private joinPreset;
    /**
     * Attach a chat session to the workspace owning its header cwd, so QQ
     * sessions group under a workspace in the GUI instead of "Ungrouped".
     * Best-effort: failure only logs.
     *
     * A workspace is auto-created only when the session cwd matches the chat's
     * effective cwd (new sessions). A resumed session carrying a foreign cwd
     * (e.g. created under an earlier host cwd) is attached only when a
     * workspace already owns that path — never auto-created, so legacy
     * sessions cannot spawn accidental workspaces. `chatId` keys the effective
     * cwd: passing it lets a group chat's groupWorkspacePath auto-create/attach
     * (T3 review fix); omitting it keeps the pre-group behavior.
     */
    private attachToWorkspace;
    /**
     * /new: dispose the current chat agent and retire its session id, so the
     * next inbound message creates a brand-new session (fresh history; the old
     * conversation stays on disk). The chat's settings (workspace/preset/mode/
     * goal/ocr) all survive — they key the NEXT session of this chat.
     */
    resetChat(chatId: ChatId): Promise<void>;
    /** Read the chat→session mapping file (for /id and /status when no live chat). */
    sessionIdFromMapping(chatId: ChatId): Promise<string | undefined>;
    /** Clear every pending interim auto-recall timer for a chat (dispose path). */
    private clearInterimTimers;
    /** Stop everything registry-owned: cancel the debounce timer, save the
     * mapping, dispose every agent, clear both indexes. */
    stop(): Promise<void>;
}
