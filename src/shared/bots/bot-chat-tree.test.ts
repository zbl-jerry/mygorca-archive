import { describe, expect, it } from 'vitest'
import {
  botChatEffectiveLive,
  botOwnChatTree,
  chatFoldCounts,
  chatIsGoing,
  chatRunningCount,
  orderBotChats,
  type BotChatTreeChat,
  type BotChatTreeWorker
} from './bot-chat-tree'
import { BotChatTreeReadSchema } from './bot-chat-tree-schema'

function worker(
  key: string,
  state: BotChatTreeWorker['state'],
  extra: Partial<BotChatTreeWorker> = {}
): BotChatTreeWorker {
  return {
    key,
    title: key,
    state,
    startedAt: 10,
    ...extra
  }
}

function chat(chatId: string, extra: Partial<BotChatTreeChat> = {}): BotChatTreeChat {
  return {
    chatId,
    title: chatId,
    origin: 'side',
    live: 'idle',
    lastActiveAt: 100,
    unread: false,
    closed: false,
    running: [],
    runningTotal: 0,
    finished: [],
    finishedTotal: 0,
    failedTotal: 0,
    ...extra
  }
}

describe('botChatEffectiveLive', () => {
  it('is working while an idle parent chat has a running worker, and returns to idle as soon as the worker finishes', () => {
    const runningWorker = worker('w1', 'running')
    const withRunning = chat('c1', {
      live: 'idle',
      running: [runningWorker],
      runningTotal: 1
    })
    expect(botChatEffectiveLive(withRunning)).toBe('working')

    const withFinished = chat('c1', {
      live: 'idle',
      running: [],
      runningTotal: 0,
      finished: [worker('w1', 'done', { settledAt: 20 })],
      finishedTotal: 1
    })
    expect(botChatEffectiveLive(withFinished)).toBe('idle')

    const withFailed = chat('c1', {
      live: 'idle',
      running: [],
      runningTotal: 0,
      finished: [worker('w1', 'failed', { settledAt: 20 })],
      finishedTotal: 1,
      failedTotal: 1
    })
    expect(botChatEffectiveLive(withFailed)).toBe('idle')

    // Resting open dispatches (idle turn done or waiting on background) do not spin.
    expect(
      botChatEffectiveLive(
        chat('c1', {
          running: [worker('w1', 'running', { idle: true })],
          runningTotal: 1
        })
      )
    ).toBe('idle')
    expect(
      botChatEffectiveLive(
        chat('c1', {
          running: [worker('w1', 'running', { waitsOnBackground: true })],
          runningTotal: 1
        })
      )
    ).toBe('idle')
  })

  it('orders priority as needs-you > working > stopped > idle, including itemNeedsYou', () => {
    expect(botChatEffectiveLive(chat('c1', { itemNeedsYou: true }), true)).toBe('needs-you')
    expect(
      botChatEffectiveLive(
        chat('c1', {
          live: 'replying',
          itemNeedsYou: true,
          running: [worker('w1', 'running')],
          runningTotal: 1
        }),
        true
      )
    ).toBe('needs-you')
    expect(
      botChatEffectiveLive(
        chat('c1', {
          live: 'idle',
          running: [worker('w1', 'running'), worker('w2', 'needs-you')],
          runningTotal: 2
        }),
        true
      )
    ).toBe('needs-you')

    // Clearing itemNeedsYou falls back to working, stopped, or idle accordingly.
    expect(
      botChatEffectiveLive(
        chat('c1', {
          live: 'idle',
          running: [worker('w1', 'running')],
          runningTotal: 1
        }),
        true
      )
    ).toBe('working')
    expect(botChatEffectiveLive(chat('c1', { live: 'idle' }), true)).toBe('stopped')
    expect(botChatEffectiveLive(chat('c1', { live: 'idle' }), false)).toBe('idle')
  })

  it('treats a chat whose only running workers are stopped on a usage limit as stopped, not working', () => {
    const stoppedWorktrees = new Set(['wt-stopped'])
    const allWorkersStopped = chat('c1', {
      live: 'idle',
      running: [worker('w1', 'running', { worktreeId: 'wt-stopped' })],
      runningTotal: 1
    })

    expect(chatRunningCount(allWorkersStopped, stoppedWorktrees)).toBe(0)
    expect(chatFoldCounts(allWorkersStopped, stoppedWorktrees)).toBeNull()
    expect(botChatEffectiveLive(allWorkersStopped, { chatStopped: false, stoppedWorktrees })).toBe(
      'stopped'
    )

    // Another active running worker not on a usage limit keeps the chat working.
    const oneStoppedOneActive = chat('c1', {
      live: 'idle',
      running: [
        worker('w1', 'running', { worktreeId: 'wt-stopped' }),
        worker('w2', 'running', { worktreeId: 'wt-active' })
      ],
      runningTotal: 2
    })
    expect(chatRunningCount(oneStoppedOneActive, stoppedWorktrees)).toBe(1)
    expect(
      botChatEffectiveLive(oneStoppedOneActive, { chatStopped: false, stoppedWorktrees })
    ).toBe('working')

    // A worker asking the owner still takes priority over usage-limit stop.
    const needsYouInStoppedWorktree = chat('c1', {
      live: 'idle',
      running: [worker('w1', 'needs-you', { worktreeId: 'wt-stopped' })],
      runningTotal: 1
    })
    expect(
      botChatEffectiveLive(needsYouInStoppedWorktree, { chatStopped: false, stoppedWorktrees })
    ).toBe('needs-you')
  })

  it('ranks itemNeedsYou chats as waiting on owner and preserves itemNeedsYou through schema parse and room merge', () => {
    const home = chat('home', { origin: 'home', lastActiveAt: 10 })
    const idleNewer = chat('idle-newer', { lastActiveAt: 500 })
    const replying = chat('replying', { live: 'replying', lastActiveAt: 400 })
    const itemAsk = chat('item-ask', { itemNeedsYou: true, lastActiveAt: 50 })

    expect(chatIsGoing(itemAsk)).toBe(true)
    expect(chatIsGoing(idleNewer)).toBe(false)
    expect(orderBotChats([idleNewer, replying, itemAsk, home]).map((c) => c.chatId)).toEqual([
      'home',
      'item-ask',
      'replying',
      'idle-newer'
    ])

    const parsed = BotChatTreeReadSchema.parse({
      chats: [itemAsk, { ...idleNewer, itemNeedsYou: 'invalid' }],
      workspaceChats: {},
      itemNeedsYouWakeAt: 61_000
    })
    expect(parsed.chats).toHaveLength(2)
    expect(parsed.chats[0]?.chatId).toBe('item-ask')
    expect(parsed.chats[0]?.itemNeedsYou).toBe(true)
    expect(parsed.chats[1]?.chatId).toBe('idle-newer')
    expect(parsed.chats[1]?.itemNeedsYou).toBeUndefined()
    expect(parsed.itemNeedsYouWakeAt).toBe(61_000)

    const salvagedWake = BotChatTreeReadSchema.parse({
      chats: [idleNewer],
      workspaceChats: {},
      itemNeedsYouWakeAt: 'invalid'
    })
    expect(salvagedWake.chats).toHaveLength(1)
    expect(salvagedWake.itemNeedsYouWakeAt).toBeUndefined()

    const merged = botOwnChatTree({
      chats: [home, chat('bot-group-member-g1', { itemNeedsYou: true })],
      workspaceChats: {}
    })
    expect(merged.chats).toHaveLength(1)
    expect(merged.chats[0]?.itemNeedsYou).toBe(true)
  })
})
