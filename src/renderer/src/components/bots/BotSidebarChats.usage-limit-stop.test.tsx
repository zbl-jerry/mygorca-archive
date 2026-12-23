// @vitest-environment happy-dom
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { stubUsageLimitFeed } from '@/component-fixtures/fixture-usage-limit-feed'
import { ConfirmationDialogProvider } from '@/components/dismiss/confirmation/confirmation-dialog'
import { TooltipProvider } from '@/components/ui/tooltip'
import { resetStructuredAgentSessionStatusFeedsForTests } from '@/runtime/native-chat/status/structured-agent-session-status-feed'
import type { Bot } from '../../../../shared/bot-types'
import { makeTestBot } from '../../../../shared/bots/bot.test-fixture'
import type { BotChatTreeChat } from '../../../../shared/bots/bot-chat-tree'
import type { Worktree } from '../../../../shared/worktree/types'
import { BotSidebarChats } from './BotSidebarChats'
import type { BotChatTree } from './use-bot-chat-tree'

const NOW = 1_800_000_000_000
const bot: Bot = Object.assign(makeTestBot({ id: 'ada', name: 'Ada', chatSessionId: 'home' }), {
  hostId: 'local' as const
})
const NO_WORKSPACES: Worktree[] = []
const NO_CHILDREN = new Map<string, Worktree[]>()
const NO_STEPS = {}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
})

afterEach(() => {
  cleanup()
  resetStructuredAgentSessionStatusFeedsForTests()
  vi.useRealTimers()
})

it('shows stopped (no working spinner) on a sidebar chat row whose only running worker is stopped on a usage limit', () => {
  stubUsageLimitFeed([
    {
      sessionId: 'worker-s1',
      workspaceId: 'wt-stopped',
      name: 'w1',
      resetsAt: NOW + 60_000,
      auto: true
    }
  ])

  const stoppedWorkerChat: BotChatTreeChat = {
    chatId: 'c1',
    title: 'Fix deploy script',
    origin: 'side',
    live: 'idle',
    lastActiveAt: NOW - 30_000,
    unread: false,
    closed: false,
    tab: true,
    running: [
      {
        key: 'worker:d1',
        title: 'w1',
        state: 'running',
        startedAt: NOW - 60_000,
        worktreeId: 'wt-stopped'
      }
    ],
    runningTotal: 1,
    finished: [],
    finishedTotal: 0,
    failedTotal: 0
  }

  const tree: BotChatTree = {
    chats: [stoppedWorkerChat],
    workspaceChats: { 'wt-stopped': 'c1' },
    loadMore: () => {},
    state: 'ready',
    refreshFailed: false,
    landed: true,
    changeUnread: false,
    retry: () => {}
  }

  const { container } = render(
    <ConfirmationDialogProvider>
      <TooltipProvider>
        <BotSidebarChats
          bot={bot}
          tree={tree}
          workspaces={NO_WORKSPACES}
          allWorkspaces={NO_WORKSPACES}
          lineageChildrenByParentIdentity={NO_CHILDREN}
          activeLine={undefined}
          steps={NO_STEPS}
          onStep={() => {}}
          showOlder={false}
          onToggleOlder={() => {}}
          onOpen={() => {}}
        />
      </TooltipProvider>
    </ConfirmationDialogProvider>
  )

  const row = container.querySelector('[data-bot-sidebar-chat="c1"]')!
  expect(row).not.toBeNull()
  expect(row.querySelector('.agent-working-spinner')).toBeNull()
  expect(row.querySelector('svg.text-status-warning')).not.toBeNull()
  expect(row.getAttribute('aria-label')).not.toContain('Working')
  expect(row.textContent).not.toContain('running')
})
