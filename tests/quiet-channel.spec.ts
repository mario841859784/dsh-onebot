import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, onTestFinished, vi } from 'vitest'
import { makeCmdHarness, makeEvent } from './helpers/bridge-harness.js'

const chatId = 'private:10001'

const sentMessages = (h: Awaited<ReturnType<typeof makeCmdHarness>>) =>
  h.outbound.filter(frame => frame.action === 'send_msg').map(frame => frame.params)

const textMessage = (text: string) => ({
  user_id: 10001, message: [{ type: 'text', data: { text } }],
})

async function makeChannelHarness(options?: Parameters<typeof makeCmdHarness>[0]) {
  const h = await makeCmdHarness(options)
  onTestFinished(async () => {
    h.client.close()
    await h.bridge.stop()
    await h.connection.stop()
  })
  return h
}

/** Deliver the host's inbox-claim notification to the agent-scoped listener
 * registered by installChannelScope (the fake agentCtx captures it). */
function claimInbox(
  h: Awaited<ReturnType<typeof makeCmdHarness>>,
  agent: { session: { id: string } },
  message: unknown,
  turn: number,
) {
  for (const { event, listener } of h.captured.agentListeners) {
    if (event !== 'agent/inbox/claimed') continue
    ;(listener as (payload: unknown) => unknown)({ agent, message, turn })
  }
}

it('keeps a quiet turn off QQ, queues inbound text, and restores forwarding and steer at turn end', async () => {
  const h = await makeChannelHarness({ newMessagePolicy: 'steer', deferredTimeoutMs: 50 })
  const disposeQuiet = h.bridge.channelPort().registerQuietSource('plugin:test-quiet')
  h.sendText('绑定会话')
  await vi.waitFor(() => expect(h.captured.followups).toHaveLength(1))
  const chat = h.chats().get(chatId)!
  const session = chat.agent.session as never
  const emit = (type: string, data: unknown) => h.ctx.emit('session/event', session, makeEvent(type, data))
  const assistant = (turn: number, step: number, text: string) => emit('assistant/message', {
    turn, step, message: { role: 'assistant', content: [{ type: 'text', text }] },
  })
  const quietMessage = createUserMessage({
    content: [{ type: 'text', text: '静默请求' }],
    source: { kind: 'plugin:test-quiet' },
  })

  chat.agent.status = 'running'
  // Real host order: turn/start → inbox claim → user/message → assistant/message.
  emit('turn/start', { turn: 1 })
  claimInbox(h, chat.agent, quietMessage, 1)
  emit('user/message', quietMessage)
  assistant(1, 1, '静默中间消息')
  assistant(1, 2, '静默最终回复')
  h.sendText('人类消息')
  await vi.waitFor(() => expect(h.captured.followups).toHaveLength(2))
  expect(h.captured.followups[1].text).toContain('人类消息')
  expect(h.captured.steers).toEqual([])

  await setTimeout(75)
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  expect(chat.busy).toBe(false)
  expect(h.sessions.flush).toHaveBeenCalledWith(session)

  disposeQuiet()
  emit('turn/start', { turn: 2 })
  emit('user/message', { source: { kind: 'plugin:test-quiet' } })
  assistant(2, 1, '普通回复')
  emit('turn/end', { turn: 2, reason: { kind: 'completed' } })
  await vi.waitFor(() => expect(sentMessages(h)).toEqual([textMessage('普通回复')]))
  emit('turn/start', { turn: 3 })
  h.sendText('恢复插话')
  await vi.waitFor(() => expect(h.captured.steers).toHaveLength(1))
  expect(h.captured.steers[0].text).toContain('恢复插话')
})

it('suppresses QQ notices for a quiet turn rejected or failing before user/message', async () => {
  const h = await makeChannelHarness()
  h.bridge.channelPort().registerQuietSource('plugin:test-quiet')
  h.sendText('绑定会话')
  await vi.waitFor(() => expect(h.captured.followups).toHaveLength(1))
  const chat = h.chats().get(chatId)!
  const session = chat.agent.session as never
  const emit = (type: string, data: unknown) => h.ctx.emit('session/event', session, makeEvent(type, data))
  const quietMessage = createUserMessage({
    content: [{ type: 'text', text: '静默请求' }],
    source: { kind: 'plugin:test-quiet' },
  })

  chat.agent.status = 'running'
  // A pre-step rejection claims the message and ends the turn blocked without
  // ever appending user/message.
  emit('turn/start', { turn: 1 })
  claimInbox(h, chat.agent, quietMessage, 1)
  emit('turn/end', { turn: 1, reason: { kind: 'blocked' } })
  // An early failure after the claim (e.g. no model selection) takes the same
  // path: turn/end error, no user/message.
  emit('turn/start', { turn: 2 })
  claimInbox(h, chat.agent, quietMessage, 2)
  emit('turn/end', { turn: 2, reason: { kind: 'error', error: { message: '模型不可用' } } })
  await setTimeout(25)
  expect(sentMessages(h)).toEqual([])

  // Control: the same blocked turn without a quiet source still notifies QQ.
  emit('turn/start', { turn: 3 })
  emit('turn/end', { turn: 3, reason: { kind: 'blocked' } })
  await vi.waitFor(() => expect(sentMessages(h)).toHaveLength(1))
  expect(JSON.stringify(sentMessages(h)[0])).toContain('该消息未生成回复')
})

it('sends literal text through the shared queue, rate limit and audit for an unbound chat', async () => {
  const h = await makeChannelHarness({ actionRatePerMinute: 2 })
  const channel = h.bridge.channelPort()
  expect(channel.connected()).toBe(true)

  const first = channel.sendText(chatId, '**原样发送**')
  const second = h.bridge.sendSegments(chatId, [{ type: 'text', data: { text: '第二条' } }])
  await expect(Promise.all([first, second])).resolves.toEqual(['7', '7'])
  await expect(channel.sendText(chatId, '超额')).rejects.toThrow('actionRatePerMinute=2')
  expect(sentMessages(h)).toEqual([textMessage('**原样发送**'), textMessage('第二条')])
  expect(h.chats().has(chatId)).toBe(false)

  await vi.waitFor(async () => {
    const audit = await readFile(join(h.mediaDir, 'qq-actions.log'), 'utf8')
    expect(audit.trim().split('\n').map(line => JSON.parse(line))).toMatchObject([
      { chatId, action: 'send_msg', ok: true },
      { chatId, action: 'send_msg', ok: true },
      { chatId, action: 'send_msg', ok: false },
    ])
  })

  await h.bridge.stop()
  expect(h.connection.connected).toBe(true)
  expect(channel.connected()).toBe(false)
})
