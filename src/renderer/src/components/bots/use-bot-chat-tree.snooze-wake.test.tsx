// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { makeTestBot } from '../../../../shared/bots/bot.test-fixture'
import type { BotChatTreeRead } from '../../../../shared/bots/bot-chat-tree'
import { useBotChatTree } from './use-bot-chat-tree'

const rpcCalls: { method: string; botId?: string }[] = []
const SNOOZE_UNTIL = 6_000

const bot = Object.assign(makeTestBot({ id: 'bot-snooze', name: 'Snooze Bot' }), {
  hostId: 'local' as const
})
const otherBot = Object.assign(makeTestBot({ id: 'bot-other', name: 'Other Bot' }), {
  hostId: 'local' as const
})

function chatTreeFor(botId: string, now: number): BotChatTreeRead {
  const hasItem = botId === bot.id
  const awake = hasItem && now >= SNOOZE_UNTIL
  return {
    chats: [
      {
        chatId: `${botId}-chat-1`,
        title: 'Task Chat',
        origin: 'side',
        live: 'idle',
        ...(awake ? { itemNeedsYou: true as const } : {}),
        lastActiveAt: 100,
        unread: false,
        closed: false,
        running: [],
        runningTotal: 0,
        finished: [],
        finishedTotal: 0,
        failedTotal: 0
      }
    ],
    workspaceChats: {},
    ...(hasItem && !awake ? { itemNeedsYouWakeAt: SNOOZE_UNTIL } : {})
  }
}

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: async (_target: unknown, method: string, params?: { botId?: string }) => {
    const now = Date.now()
    rpcCalls.push({ method, ...(params?.botId ? { botId: params.botId } : {}) })
    if (method === 'bots.chatTree') {
      return chatTreeFor(params?.botId ?? '', now)
    }
    throw new Error(`Unexpected RPC: ${method}`)
  }
}))

afterEach(() => {
  cleanup()
  rpcCalls.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('arms a direct chatTree wake timer from itemNeedsYouWakeAt without relying on bots.list and cleans up once awake', async () => {
  vi.useFakeTimers({ now: 1_000 })
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')

  const watched = renderHook(() => useBotChatTree(bot))
  const untouched = renderHook(() => useBotChatTree(otherBot))
  await act(() => vi.advanceTimersByTimeAsync(0))

  expect(watched.result.current.chats[0]?.itemNeedsYou).toBeUndefined()
  expect(untouched.result.current.chats[0]?.itemNeedsYou).toBeUndefined()

  rpcCalls.length = 0
  // Before snooze expiry (t = 5_500 < 6_000): no premature wake or extra RPCs.
  await act(() => vi.advanceTimersByTimeAsync(4_500))
  expect(rpcCalls).toEqual([])
  expect(watched.result.current.chats[0]?.itemNeedsYou).toBeUndefined()

  // Past snooze expiry + margin (t = 6_100 >= 6_050): only the snoozed bot re-reads bots.chatTree directly.
  await act(() => vi.advanceTimersByTimeAsync(600))
  expect(watched.result.current.chats[0]?.itemNeedsYou).toBe(true)
  expect(untouched.result.current.chats[0]?.itemNeedsYou).toBeUndefined()
  expect(rpcCalls).toEqual([{ method: 'bots.chatTree', botId: bot.id }])

  // Once itemNeedsYouWakeAt clears, no further wake timers fire.
  rpcCalls.length = 0
  await act(() => vi.advanceTimersByTimeAsync(10_000))
  expect(rpcCalls).toEqual([])
})
