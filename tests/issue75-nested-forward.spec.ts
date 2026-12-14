/**
 * Issue #75 批次 B：节点内嵌套合并转发（type:'forward'，真实 id/resId）不再
 * 丢成 `[非文本]`——nodeContentText 递归经 expandForward 展开；总深度 ≤2 层，
 * 超深与 resId 自引用/环都以一行占位提示兜底，不死循环；截断标记与
 * get_forward_msg 自查提示对嵌套展开照常生效；嵌套接口失败降级为原因码
 * 占位，不阻塞外层展开。
 * @module dsh-onebot/tests/issue75-nested-forward
 */
import { describe, expect, it, vi } from 'vitest'

import { makeHarness } from './helpers/bridge-harness.js'

function forwardMessage(id: string) {
  return {
    post_type: 'message', message_type: 'private', user_id: 10001, self_id: 10002,
    message: [{ type: 'forward', data: { id } }], raw_message: '[CQ:forward,id=' + id + ']',
    sender: { user_id: 10001, nickname: '小明' },
  }
}

describe('issue #75 批次 B: 嵌套合并转发递归展开', () => {
  it('expands nested forwards inside nodes (both NapCat id and resId fields) instead of [非文本]', async () => {
    const h = await makeHarness()
    const forwardCalls: Array<Record<string, unknown>> = []
    const real = h.connection.call.bind(h.connection)
    h.connection.call = (async (action: string, params: Record<string, unknown>) => {
      if (action === 'get_forward_msg') {
        forwardCalls.push(params)
        if (params.id === 'fwd-nest-2') {
          return { messages: [
            { type: 'node', data: { user_id: 20003, nickname: '小刚', message: [{ type: 'text', data: { text: '嵌套转发内容' } }] } },
          ] }
        }
        if (params.id === 'fwd-res') {
          return { messages: [
            { type: 'node', data: { user_id: 20004, nickname: '小丽', message: [{ type: 'text', data: { text: 'resId也能展开' } }] } },
          ] }
        }
        return { messages: [
          { type: 'node', data: { user_id: 10001, nickname: '小明', message: [
            { type: 'text', data: { text: '先看这段' } },
            { type: 'forward', data: { id: 'fwd-nest-2' } },
          ] } },
          { type: 'node', data: { user_id: 20002, nickname: '小红', message: [
            { type: 'forward', data: { resId: 'fwd-res' } },
          ] } },
        ] }
      }
      return await real(action, params)
    }) as never
    h.client.send(JSON.stringify(forwardMessage('fwd-nest')))
    await vi.waitFor(() => expect(h.captured.followups).toHaveLength(1))
    const text = h.captured.followups[0].text
    expect(text).toContain('小明: 先看这段')
    expect(text).toContain('[合并转发 id=fwd-nest-2]\n小刚: 嵌套转发内容')
    expect(text).toContain('[合并转发 id=fwd-res]\n小丽: resId也能展开')
    expect(text).not.toContain('[非文本]')
    expect(forwardCalls.map(c => c.id)).toEqual(['fwd-nest', 'fwd-nest-2', 'fwd-res'])
    h.client.close()
    await h.bridge.stop()
    await h.connection.stop()
  })

  it('degrades self-referencing and cross-level resId cycles to one-line placeholders without looping', async () => {
    const h = await makeHarness()
    const forwardCalls: string[] = []
    const real = h.connection.call.bind(h.connection)
    h.connection.call = (async (action: string, params: Record<string, unknown>) => {
      if (action === 'get_forward_msg') {
        forwardCalls.push(String(params.id))
        // 自引用：fwd-loop 内部又引用自己；跨层环：fwd-chain→fwd-back→fwd-chain。
        if (params.id === 'fwd-back') {
          return { messages: [
            { type: 'node', data: { user_id: 20002, nickname: '小红', message: [{ type: 'forward', data: { id: 'fwd-chain' } }] } },
          ] }
        }
        if (params.id === 'fwd-chain') {
          return { messages: [
            { type: 'node', data: { user_id: 10001, nickname: '小明', message: [{ type: 'forward', data: { id: 'fwd-back' } }] } },
          ] }
        }
        return { messages: [
          { type: 'node', data: { user_id: 10001, nickname: '小明', message: [{ type: 'forward', data: { id: 'fwd-loop' } }] } },
        ] }
      }
      return await real(action, params)
    }) as never
    h.client.send(JSON.stringify(forwardMessage('fwd-loop')))
    h.client.send(JSON.stringify(forwardMessage('fwd-chain')))
    await vi.waitFor(() => expect(h.captured.followups).toHaveLength(2))
    const texts = h.captured.followups.map(f => f.text).join('\n')
    expect(texts).toContain('[嵌套合并转发 id=fwd-loop 已展开过，跳过以防循环]')
    expect(texts).toContain('[嵌套合并转发 id=fwd-chain 已展开过，跳过以防循环]')
    // 防环生效：自引用不发起嵌套调用，跨层环在第二次出现处截停，未死循环。
    expect(forwardCalls).toEqual(['fwd-loop', 'fwd-chain', 'fwd-back'])
    h.client.close()
    await h.bridge.stop()
    await h.connection.stop()
  })

  it('stops expanding past FORWARD_MAX_DEPTH with a one-line placeholder and no extra API call', async () => {
    const h = await makeHarness()
    const forwardCalls: string[] = []
    const real = h.connection.call.bind(h.connection)
    h.connection.call = (async (action: string, params: Record<string, unknown>) => {
      if (action === 'get_forward_msg') {
        forwardCalls.push(String(params.id))
        if (params.id === 'fwd-mid') {
          return { messages: [
            { type: 'node', data: { user_id: 20002, nickname: '小红', message: [{ type: 'forward', data: { id: 'fwd-deep2' } }] } },
          ] }
        }
        return { messages: [
          { type: 'node', data: { user_id: 10001, nickname: '小明', message: [{ type: 'forward', data: { id: 'fwd-mid' } }] } },
        ] }
      }
      return await real(action, params)
    }) as never
    h.client.send(JSON.stringify(forwardMessage('fwd-deep')))
    await vi.waitFor(() => expect(h.captured.followups).toHaveLength(1))
    const text = h.captured.followups[0].text
    // 顶层(第1层)→fwd-mid(第2层) 正常展开；第3层不发起调用，产出占位提示。
    expect(text).toContain('[合并转发 id=fwd-mid]')
    expect(text).toContain('[嵌套合并转发 id=fwd-deep2 已达展开深度上限，可用 get_forward_msg 自查]')
    expect(forwardCalls).toEqual(['fwd-deep', 'fwd-mid'])
    h.client.close()
    await h.bridge.stop()
    await h.connection.stop()
  })

  it('degrades a failed or empty nested expansion to reason-code placeholders without blocking the outer forward', async () => {
    const h = await makeHarness()
    const real = h.connection.call.bind(h.connection)
    h.connection.call = (async (action: string, params: Record<string, unknown>) => {
      if (action === 'get_forward_msg') {
        if (params.id === 'fwd-bad') throw new Error('boom')
        if (params.id === 'fwd-empty') return { messages: [] }
        return { messages: [
          { type: 'node', data: { user_id: 10001, nickname: '小明', message: [
            { type: 'text', data: { text: '前面还在' } },
            { type: 'forward', data: { id: 'fwd-bad' } },
          ] } },
          { type: 'node', data: { user_id: 20002, nickname: '小红', message: [
            { type: 'forward', data: { resId: 'fwd-empty' } },
          ] } },
        ] }
      }
      return await real(action, params)
    }) as never
    h.client.send(JSON.stringify(forwardMessage('fwd-fail')))
    await vi.waitFor(() => expect(h.captured.followups).toHaveLength(1))
    const text = h.captured.followups[0].text
    expect(text).toContain('小明: 前面还在')
    expect(text).toContain('[合并转发 id=fwd-bad 未展开: api-error]')
    expect(text).toContain('[合并转发 id=fwd-empty 未展开: empty-response]')
    h.client.close()
    await h.bridge.stop()
    await h.connection.stop()
  })

  it('keeps the truncation cap and get_forward_msg self-serve marker for nested expansions', async () => {
    const h = await makeHarness()
    const real = h.connection.call.bind(h.connection)
    h.connection.call = (async (action: string, params: Record<string, unknown>) => {
      if (action === 'get_forward_msg') {
        if (params.id === 'fwd-big') {
          // 20 节点 × 500 字符 > 8000 字符：嵌套展开自身触发字符截断。
          return { messages: Array.from({ length: 20 }, (_, i) => ({
            type: 'node',
            data: { user_id: i + 1, nickname: '节点' + (i + 1), message: [{ type: 'text', data: { text: 'x'.repeat(500) } }] },
          })) }
        }
        return { messages: [
          { type: 'node', data: { user_id: 10001, nickname: '小明', message: [
            { type: 'text', data: { text: '看这条' } },
            { type: 'forward', data: { id: 'fwd-big' } },
          ] } },
        ] }
      }
      return await real(action, params)
    }) as never
    h.client.send(JSON.stringify(forwardMessage('fwd-cap')))
    await vi.waitFor(() => expect(h.captured.followups).toHaveLength(1))
    const text = h.captured.followups[0].text
    expect(text).toContain('小明: 看这条')
    expect(text).toContain('(已截断，剩余 5 节点，可用 get_forward_msg 自查)')
    h.client.close()
    await h.bridge.stop()
    await h.connection.stop()
  })
})
