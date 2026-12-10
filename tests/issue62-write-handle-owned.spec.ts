/**
 * Issue #62 回归测试：当 resume 因 `already owned by an active write handle`
 * （非瞬时写句柄被另一实例占用，如插件热重载）失败时：
 * 1. 启动期不 retire、保留 mapping，并输出明确需要重启宿主的 error 日志；
 * 2. 后续消息触发 createChat 重试仍被占用时，不 retire、不静默新建会话、保留 mapping；
 * 3. bridge 层向该会话发送限频（5 分钟一次）的中文可见提示，避免用户侧静默不回又不刷屏。
 * @module dsh-onebot/tests/issue62-write-handle-owned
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
import { MediaStore } from '../src/media.js'
import { Transcriber } from '../src/stt.js'

const MAPPED_SESSION_ID = 'onebot-private-10001-mwixftn1'

async function makeWriteHandleHarness() {
  const mediaDir = mkdtempSync(join(tmpdir(), 'onebot-issue62-'))
  await writeFile(join(mediaDir, 'chat-sessions.json'), JSON.stringify({ 'private:10001': MAPPED_SESSION_ID }), 'utf8')
  const sentFrames: Array<Record<string, unknown>> = []
  const logLines: string[] = []
  const agents = {
    create: vi.fn(async () => { throw new Error('should not create a fresh session') }),
    resume: vi.fn(async () => {
      throw new Error(`session "${MAPPED_SESSION_ID}" is already owned by an active write handle`)
    }),
  }
  const sessionPersistence = {
    stat: vi.fn(async () => ({ format: 'v4' })),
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
      botQQ: '10002', ignoreSelf: false, requireMention: true,
      interimMessages: true, sendErrorNotice: true, restrictedMemberPrefix: false,
      sensitivePatterns: [], mediaDir, maxImageBytes: 8 * 1024 * 1024,
      maxVoiceBytes: 15 * 1024 * 1024, maxFileBytes: 20 * 1024 * 1024,
      textImageThreshold: 0, cardFooter: 'dsh', fontFiles: [], fontFamilies: [],
      agentPreset: 'standard', workspacePath: mediaDir,
    },
    policy: {
      dmPolicy: 'open', groupPolicy: 'open', allowFrom: [], groupAllowFrom: [],
      adminUsers: ['10001'], allowAllUsers: false, requireMention: true,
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
    sentFrames.push(frame)
    if (typeof frame.echo === 'string') {
      client.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 9 }, echo: frame.echo }))
    }
  })
  const sendText = (text: string): void => {
    client.send(JSON.stringify({
      post_type: 'message', message_type: 'private', user_id: 10001, self_id: 10002,
      message: [{ type: 'text', data: { text } }], raw_message: text,
      sender: { user_id: 10001, nickname: '小明' },
    }))
  }
  return { bridge, connection, client, sendText, sentFrames, create: agents.create, resume: agents.resume, mediaDir, logLines }
}

describe('issue #62：write-handle 占用不误 retire 且发送限频可见提示', () => {
  it('启动和首条消息遇 write-handle 占用时不 retire、不新建，且 5 分钟内只提示一次', async () => {
    const h = await makeWriteHandleHarness()
    try {
      // 1. 启动期 resume 命中 write-handle 占用：error 日志提示重启宿主，不 retire。
      await vi.waitFor(() => expect(h.logLines.some(l => l.startsWith('error: resume failed') && l.includes('restart the DSH host'))).toBe(true))
      await expect(readFile(join(h.mediaDir, 'retired-sessions.json'), 'utf8')).rejects.toThrow()

      // 2. 第一条用户消息进来：createChat 重试仍被占用，不 retire、不新建，发送一条可见提示。
      h.sendText('在吗')
      await vi.waitFor(() => {
        const notices = h.sentFrames.filter(f => f.action === 'send_msg')
        expect(notices.length).toBe(1)
      })
      const firstNotice = h.sentFrames.find(f => f.action === 'send_msg')!
      const msgText = JSON.stringify(firstNotice.params)
      expect(msgText).toContain('另一个实例占用')
      expect(msgText).toContain('重启 DSH 宿主')
      expect(h.create).not.toHaveBeenCalled()
      await expect(readFile(join(h.mediaDir, 'retired-sessions.json'), 'utf8')).rejects.toThrow()

      // 3. 短时间内再发第二条消息：命中 5 分钟限频，不重复刷屏提示，依然不新建会话。
      h.sendText('怎么不回')
      await vi.waitFor(() => expect(h.resume).toHaveBeenCalledTimes(3))
      await new Promise(r => setTimeout(r, 150))
      const noticesAfterSecond = h.sentFrames.filter(f => f.action === 'send_msg')
      expect(noticesAfterSecond.length).toBe(1)
      expect(h.create).not.toHaveBeenCalled()

      // mapping 文件保留原 session id，未被改写。
      const mapping = JSON.parse(await readFile(join(h.mediaDir, 'chat-sessions.json'), 'utf8')) as Record<string, string>
      expect(mapping['private:10001']).toBe(MAPPED_SESSION_ID)
    } finally {
      h.client.close()
      await h.bridge.stop()
      await h.connection.stop()
    }
  }, 30_000)
})
