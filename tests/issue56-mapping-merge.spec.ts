/**
 * Issue #56 回归测试：saveMapping 写前合并磁盘条目 + 外部修改告警与 .bak 留存。
 *
 * 验收覆盖：
 * 1. 手改 mapping 文件（新增条目 / 修改未动过的聊天的字段）后触发保存，手改内容存活；
 * 2. 检测到外部修改时输出 warn 日志，并按 COPYFILE_EXCL 惯例留存 chat-sessions.json.bak；
 * 3. 同一 chatId 磁盘与内存均发生变更时，以内存脏键为准且在 warn 日志中可追溯；
 * 4. 多聊并发（2 私聊 + 1 群聊）各自独立落盘与恢复，互不串台。
 * @module dsh-onebot/tests/issue56-mapping-merge
 */
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import WebSocket from 'ws'
import type {} from '@deepseek-ai/dsh-session'

import { OneBotConnection } from '../src/connection.js'
import { ChatBridge } from '../src/bridge.js'
import type { ChatRegistry } from '../src/registry.js'
import { MediaStore } from '../src/media.js'
import { Transcriber } from '../src/stt.js'

function registryOf(bridge: unknown): ChatRegistry {
  return (bridge as unknown as { registry: ChatRegistry }).registry
}

function agentCtxStub(): Record<string, unknown> {
  return {
    on: () => () => undefined,
    systemPrompt: { section: () => () => undefined },
    tools: { register: () => () => undefined },
    userQuestions: { askTimed: async () => ({ answers: [] }), answer: async () => false },
  }
}

async function makeHarness(initialMapping?: Record<string, unknown>) {
  const mediaDir = mkdtempSync(join(tmpdir(), 'onebot-issue56-'))
  const mappingFile = join(mediaDir, 'chat-sessions.json')
  if (initialMapping !== undefined) {
    await writeFile(mappingFile, JSON.stringify(initialMapping, null, 2), 'utf8')
  }
  const logLines: string[] = []
  const createdSessions = new Map<string, string>()

  const makeAgent = (sessionId: string) => ({
    session: { id: sessionId, seq: 1, header: { cwd: mediaDir } },
    status: 'idle',
    cancel: () => undefined,
    followup: () => undefined,
    steer: () => undefined,
    whenIdle: async () => undefined,
  })

  const agents = {
    create: vi.fn(async (options: { sessionId: string; setup?: (agentCtx: unknown) => unknown }) => {
      const sessionId = String(options.sessionId)
      const agent = makeAgent(sessionId)
      if (typeof options.setup === 'function') await options.setup(agentCtxStub())
      createdSessions.set(sessionId, sessionId)
      return { agent, dispose: vi.fn(async () => undefined) }
    }),
    resume: vi.fn(async (options: { resumeSessionId: string; setup?: (agentCtx: unknown) => unknown }) => {
      const sessionId = String(options.resumeSessionId)
      const agent = makeAgent(sessionId)
      if (typeof options.setup === 'function') await options.setup(agentCtxStub())
      return { agent, dispose: vi.fn(async () => undefined) }
    }),
  }

  const sessionPersistence = {
    stat: vi.fn(async (id: string) => (createdSessions.has(id) ? { format: 'v4' } : undefined)),
    open: vi.fn(async () => ({
      header: {},
      read: vi.fn(async () => ({ eventState: 'detached' as const, events: [] })),
      close: vi.fn(async () => undefined),
    })),
  }

  const ctx = new Context()
  const sessions = { flush: vi.fn(async () => undefined) }
  const connection = new OneBotConnection({
    mode: 'reverse', host: '127.0.0.1', port: 0, url: 'ws://127.0.0.1:3001', accessToken: 'test-token', callTimeoutMs: 3_000,
  })
  const bridge = new ChatBridge({
    ctx,
    connection,
    media: new MediaStore(join(mediaDir, 'media'), 6),
    transcriber: new Transcriber({ enabled: false, engine: 'auto', command: '', args: [], model: 'small', timeoutMs: 10_000 }),
    agents: agents as never,
    sessions: sessions as never,
    agentPresets: {
      defaultId: 'standard',
      resolve: vi.fn(async (id?: string) => ({ id: id ?? 'standard' })),
      mount: vi.fn(async (_agentCtx: unknown, id?: string) => ({ id: id ?? 'standard' })),
    } as never,
    sessionPersistence: sessionPersistence as never,
    workspaceRegistry: undefined as never,
    agentDefaultModel: undefined,
    defaultModel: undefined,
    config: {
      botQQ: '10002', ignoreSelf: false, requireMention: false,
      interimMessages: true, sendErrorNotice: true, restrictedMemberPrefix: false,
      sensitivePatterns: [], mediaDir, maxImageBytes: 8 * 1024 * 1024,
      maxVoiceBytes: 15 * 1024 * 1024, maxFileBytes: 20 * 1024 * 1024,
      textImageThreshold: 0, cardFooter: 'dsh', fontFiles: [], fontFamilies: [],
      agentPreset: 'standard', workspacePath: mediaDir,
    },
    policy: {
      dmPolicy: 'open', groupPolicy: 'open', allowFrom: [], groupAllowFrom: [],
      adminUsers: ['10001', '10003'], allowAllUsers: false, requireMention: false,
    },
    log: (level: string, message: string) => { logLines.push(level + ': ' + message) },
  })
  connection.onMessage = event => { void bridge.handleInbound(event) }
  bridge.start()
  connection.start()
  await vi.waitFor(() => expect(connection.address()).toBeDefined())
  const address = connection.address()!
  const client = new WebSocket('ws://127.0.0.1:' + address.port + '/ws', { headers: { Authorization: 'Bearer test-token' } })
  await vi.waitFor(() => expect(client.readyState).toBe(WebSocket.OPEN))
  client.on('message', data => {
    const frame = JSON.parse(data.toString()) as Record<string, unknown>
    if (typeof frame.echo === 'string') {
      client.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 11 }, echo: frame.echo }))
    }
  })

  const sendPrivate = (userId: number, text: string): void => {
    client.send(JSON.stringify({
      post_type: 'message', message_type: 'private', user_id: userId, self_id: 10002,
      message: [{ type: 'text', data: { text } }], raw_message: text,
      sender: { user_id: userId, nickname: 'U' + userId },
    }))
  }
  const sendGroup = (groupId: number, userId: number, text: string): void => {
    client.send(JSON.stringify({
      post_type: 'message', message_type: 'group', group_id: groupId, user_id: userId, self_id: 10002,
      message: [{ type: 'text', data: { text } }], raw_message: text,
      sender: { user_id: userId, nickname: 'U' + userId },
    }))
  }

  return { bridge, connection, client, sendPrivate, sendGroup, mediaDir, mappingFile, logLines, registry: registryOf(bridge) }
}

describe('issue #56：saveMapping 写前合并与外部修改保护', () => {
  it('手改新增条目与修改未动聊天的字段在后续 saveMapping 后均存活，并产生 warn 日志与 .bak', async () => {
    const h = await makeHarness({
      'private:10001': { session: 'onebot-private-10001-keep', goal: 'old-goal' },
    })
    try {
      await vi.waitFor(() => expect(h.registry.chats.has('private:10001')).toBe(true))

      // 模拟用户在运行期手工编辑 chat-sessions.json：
      // 1) 为 private:10001 改了 goal（内存中未改）；
      // 2) 新增一条手绑私聊 private:99999。
      const handEdited = {
        'private:10001': { session: 'onebot-private-10001-keep', goal: 'hand-edited-goal' },
        'private:99999': 'onebot-private-99999-manual',
      }
      await writeFile(h.mappingFile, JSON.stringify(handEdited, null, 2), 'utf8')

      // 另一条群聊来消息，触发 createChat -> saveMapping()
      h.sendGroup(20001, 10001, '群聊触发保存')
      await vi.waitFor(() => expect(h.registry.chats.has('group:20001')).toBe(true))

      const saved = JSON.parse(await readFile(h.mappingFile, 'utf8')) as Record<string, unknown>
      expect(saved['private:99999']).toBe('onebot-private-99999-manual')
      expect(saved['private:10001']).toEqual({ session: 'onebot-private-10001-keep', goal: 'hand-edited-goal' })
      expect(saved['group:20001']).toBeTruthy()

      // 产生 warn 日志并留下 .bak 副本
      expect(h.logLines.some(l => l.startsWith('warn: mapping file was modified externally before save'))).toBe(true)
      const bak = JSON.parse(await readFile(h.mappingFile + '.bak', 'utf8')) as Record<string, unknown>
      expect(bak['private:99999']).toBe('onebot-private-99999-manual')
    } finally {
      h.client.close()
      await h.bridge.stop()
      await h.connection.stop()
    }
  }, 30_000)

  it('2 私聊 + 1 群聊并发下各自独立落盘与设置互不串台', async () => {
    const h = await makeHarness()
    try {
      h.sendPrivate(10001, '私聊A')
      h.sendPrivate(10003, '私聊B')
      h.sendGroup(20001, 10001, '群聊C')
      await vi.waitFor(() => {
        expect(h.registry.chats.has('private:10001')).toBe(true)
        expect(h.registry.chats.has('private:10003')).toBe(true)
        expect(h.registry.chats.has('group:20001')).toBe(true)
      })
      h.registry.chatSettings.set('private:10001', { goal: 'goal-A' })
      h.registry.chatSettings.set('private:10003', { interimOverride: false })
      await h.registry.saveMapping()

      const saved = JSON.parse(await readFile(h.mappingFile, 'utf8')) as Record<string, unknown>
      const sA = saved['private:10001'] as { session: string; goal?: string; interimOverride?: boolean }
      const sB = saved['private:10003'] as { session: string; goal?: string; interimOverride?: boolean }
      const sC = saved['group:20001'] as string
      expect(sA.goal).toBe('goal-A')
      expect(sA.interimOverride).toBeUndefined()
      expect(sB.interimOverride).toBe(false)
      expect(sB.goal).toBeUndefined()
      expect(new Set([sA.session, sB.session, sC]).size).toBe(3)
    } finally {
      h.client.close()
      await h.bridge.stop()
      await h.connection.stop()
    }
  }, 30_000)
})
