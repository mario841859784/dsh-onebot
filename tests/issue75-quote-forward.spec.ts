/**
 * Issue #75 批次 A：引用合并转发不再丢成 `[合并转发]` 纯占位——引用路径
 * 接 expandForward 展开实际内容；接口失败/空响应/无文本节点降级为带原因码
 * 的占位，绝不阻塞引用主路径；引用带图片的既有行为（[引用里的图片:path]）
 * 不回退，引用的合并转发里嵌的图片走同一条落地管线。
 * @module dsh-onebot/tests/issue75-quote-forward
 */
import { describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'

import { makeHarness } from './helpers/bridge-harness.js'

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

describe('issue #75 批次 A: 引用合并转发展开', () => {
  it('expands a quoted forward into real node text and drops the bare placeholder', async () => {
    const h = await makeHarness()
    const forwardCalls: Array<Record<string, unknown>> = []
    const real = h.connection.call.bind(h.connection)
    h.connection.call = (async (action: string, params: Record<string, unknown>) => {
      if (action === 'get_msg') {
        return {
          sender: { user_id: 20002, nickname: '小红' },
          message: [{ type: 'forward', data: { id: 'qf-1' } }],
          raw_message: '[CQ:forward,id=qf-1]',
        }
      }
      if (action === 'get_forward_msg') {
        forwardCalls.push(params)
        return {
          messages: [
            { type: 'node', data: { user_id: 10001, nickname: '小明', message: [{ type: 'text', data: { text: '转发内容' } }] } },
            { type: 'node', data: { user_id: 20003, nickname: '小刚', message: [] } },
          ],
        }
      }
      return await real(action, params)
    }) as never
    h.client.send(JSON.stringify({
      post_type: 'message', message_type: 'private', user_id: 10001, self_id: 10002,
      message: [{ type: 'reply', data: { id: 555 } }, { type: 'text', data: { text: '这个转发了什么' } }],
      raw_message: '[CQ:reply,id=555]这个转发了什么',
      sender: { user_id: 10001, nickname: '小明' },
    }))
    await vi.waitFor(() => expect(h.captured.followups).toHaveLength(1))
    const text = h.captured.followups[0].text
    // 展开文本进上下文：带 id 的头 + 节点原文（非纯占位符）。
    expect(text).toContain('[引用]小红: [合并转发 id=qf-1]\n小明: 转发内容')
    // parseMessage 的裸占位被换掉，不再出现纯 [合并转发]。
    expect(text).not.toMatch(/\[合并转发\]/)
    // 无文本节点照旧跳过；get_forward_msg 沿用 id+message_id 双参调用。
    expect(text).not.toContain('小刚')
    expect(forwardCalls).toEqual([{ id: 'qf-1', message_id: 'qf-1' }])
    h.client.close()
    await h.bridge.stop()
    await h.connection.stop()
  })

  it('degrades to reason-code placeholders when get_forward_msg fails, returns empty, or has no text nodes', async () => {
    const h = await makeHarness()
    const real = h.connection.call.bind(h.connection)
    const forwardIdByReply: Record<string, string> = { 555: 'qf-err', 556: 'qf-empty', 557: 'qf-notext' }
    h.connection.call = (async (action: string, params: Record<string, unknown>) => {
      if (action === 'get_msg') {
        const forwardId = forwardIdByReply[String(params.message_id)]
        return {
          sender: { user_id: 20002, nickname: '小红' },
          message: [{ type: 'forward', data: { id: forwardId } }],
          raw_message: '[CQ:forward,id=' + forwardId + ']',
        }
      }
      if (action === 'get_forward_msg') {
        if (params.id === 'qf-err') throw new Error('boom')
        if (params.id === 'qf-empty') return { messages: [] }
        return { messages: [{ type: 'node', data: { user_id: 10001, nickname: '小明', message: [] } }] }
      }
      return await real(action, params)
    }) as never
    for (const replyId of [555, 556, 557]) {
      h.client.send(JSON.stringify({
        post_type: 'message', message_type: 'private', user_id: 10001, self_id: 10002,
        message: [{ type: 'reply', data: { id: replyId } }, { type: 'text', data: { text: '引用' + replyId } }],
        raw_message: '[CQ:reply,id=' + replyId + ']引用' + replyId,
        sender: { user_id: 10001, nickname: '小明' },
      }))
    }
    await vi.waitFor(() => expect(h.captured.followups).toHaveLength(3))
    const texts = h.captured.followups.map(f => f.text).join('\n')
    // 引用主路径不被阻塞：三种失败都以原因码占位渲染进 [引用] 段。
    expect(texts).toContain('[引用]小红: [合并转发 id=qf-err 未展开: api-error]')
    expect(texts).toContain('[引用]小红: [合并转发 id=qf-empty 未展开: empty-response]')
    expect(texts).toContain('[引用]小红: [合并转发 id=qf-notext 未展开: no-text-nodes]')
    h.client.close()
    await h.bridge.stop()
    await h.connection.stop()
  })

  it('lands forward-embedded images in the quote as [引用里的图片:path] notes', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'image/png')
      res.end(PNG)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const h = await makeHarness({ allowPrivateHosts: true })
      const real = h.connection.call.bind(h.connection)
      h.connection.call = (async (action: string, params: Record<string, unknown>) => {
        if (action === 'get_msg') {
          return {
            sender: { user_id: 20002, nickname: '小红' },
            message: [{ type: 'forward', data: { id: 'qf-img' } }],
            raw_message: '[CQ:forward,id=qf-img]',
          }
        }
        if (action === 'get_forward_msg') {
          return {
            messages: [
              { type: 'node', data: { user_id: 10001, nickname: '小明', message: [
                { type: 'text', data: { text: '看谱' } },
                { type: 'image', data: { url: 'http://127.0.0.1:' + port + '/img.png' } },
                { type: 'text', data: { text: '好看' } },
              ] } },
            ],
          }
        }
        return await real(action, params)
      }) as never
      h.client.send(JSON.stringify({
        post_type: 'message', message_type: 'private', user_id: 10001, self_id: 10002,
        message: [{ type: 'reply', data: { id: 558 } }, { type: 'text', data: { text: '引用看谱' } }],
        raw_message: '[CQ:reply,id=558]引用看谱',
        sender: { user_id: 10001, nickname: '小明' },
      }))
      await vi.waitFor(() => expect(h.captured.followups).toHaveLength(1))
      const text = h.captured.followups[0].text
      expect(text).toContain('[引用]小红: [合并转发 id=qf-img]')
      expect(text).toContain('小明: 看谱[图片]好看')
      // 引用的合并转发里嵌的图片落地为本地文件，注记沿用引用图片同款格式。
      const match = text.match(/\[引用里的图片:([^\]]+)\]/)
      expect(match).not.toBeNull()
      if (!match) return
      const bytes = await readFile(match[1])
      expect(bytes.subarray(0, 8)).toEqual(PNG.subarray(0, 8))
      h.client.close()
      await h.bridge.stop()
      await h.connection.stop()
    } finally {
      server.close()
    }
  })
})
