import { describe, expect, it } from 'vitest'
import type { AgentChatPermissionMode } from '../../shared/agent-launch/permissions/agent-chat-permission-values'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  botEffectivePermissionMode,
  findReusableEmptyBotChat,
  reserveNewBotChat
} from './bot-start-options'

describe('findReusableEmptyBotChat permissionMode matching', () => {
  it('never reuses a broader-access empty chat, only the expected mode or Ask after the Auto fallback', () => {
    const store = {
      getRecord: (id: string) =>
        id === 'empty-ask'
          ? { provider: 'claude', permissionMode: 'ask' }
          : { provider: 'claude', permissionMode: 'full-access' }
    }
    const tabbed = new Set(['empty-ask', 'empty-full'])
    const reuse = (
      chatIds: readonly string[],
      permissionMode: AgentChatPermissionMode | undefined,
      agentPermissionDefault: AgentChatPermissionMode = 'ask'
    ) =>
      findReusableEmptyBotChat(
        chatIds.map((chatId) => ({ chatId, empty: true })),
        tabbed,
        store,
        { agent: 'claude', permissionMode },
        () => true,
        {
          launchOptions: () => ({}),
          permissionMode: (bot) => botEffectivePermissionMode({ agentPermissionDefault }, bot)
        }
      )

    // The broader chat comes first, so only the mode check keeps an Ask/Auto bot off it.
    const fullFirst = ['empty-full', 'empty-ask']
    expect(reuse(fullFirst, 'full-access')).toBe('empty-full')
    expect(reuse(fullFirst, 'auto')).toBe('empty-ask')
    expect(reuse(fullFirst, 'ask')).toBe('empty-ask')
    expect(reuse(fullFirst, undefined)).toBe('empty-ask')
    expect(reuse(['empty-full'], 'auto')).toBeNull()
    expect(reuse(['empty-full'], 'ask')).toBeNull()
    expect(reuse(['empty-ask'], undefined, 'full-access')).toBeNull()
  })

  it('releases a claim once its chat has a turn, without an ordinary start in between', () => {
    const reusable = (chatIds: string[]) =>
      findReusableEmptyBotChat(
        chatIds.map((chatId) => ({ chatId, empty: true })),
        new Set(chatIds),
        { getRecord: () => ({ provider: 'claude' }) },
        { agent: 'claude', permissionMode: undefined },
        () => true,
        { launchOptions: () => ({}), permissionMode: () => undefined }
      )
    reserveNewBotChat('prune-finished', true, () => true)
    expect(reusable(['prune-finished'])).toBeNull()
    reserveNewBotChat('prune-next', true, (id) => id !== 'prune-finished')
    expect(reusable(['prune-finished'])).toBe('prune-finished')
    expect(reusable(['prune-next'])).toBeNull()
  })

  it('keeps a claim while its chat has no record yet', () => {
    reserveNewBotChat('prune-pending', true, () => undefined)
    expect(
      findReusableEmptyBotChat(
        [{ chatId: 'prune-pending', empty: true }],
        new Set(['prune-pending']),
        { getRecord: () => ({ provider: 'claude' }) },
        { agent: 'claude', permissionMode: undefined },
        () => true,
        { launchOptions: () => ({}), permissionMode: () => undefined }
      )
    ).toBeNull()
  })

  it('skips a chat whose first turn landed after the chat list was read', () => {
    const conversation = (chatId: string) => ({
      lastTurn: chatId === 'now-active' ? { id: 't1' } : undefined,
      providerHandleChain: [],
      conversationName: undefined,
      forkedFrom: undefined
    })
    setStructuredAgentSessionHost({
      deps: { store: { getConversation: conversation } }
    } as unknown as StructuredAgentSessionHost)
    try {
      const pick = (chatIds: string[]) =>
        findReusableEmptyBotChat(
          // Both rows still say empty, as the list read before the tab lookup did.
          chatIds.map((chatId) => ({ chatId, empty: true })),
          new Set(chatIds),
          { getRecord: () => ({ provider: 'claude' }) },
          { agent: 'claude', permissionMode: undefined },
          () => true,
          { launchOptions: () => ({}), permissionMode: () => undefined }
        )
      expect(pick(['now-active', 'still-empty'])).toBe('still-empty')
      expect(pick(['now-active'])).toBeNull()
    } finally {
      setStructuredAgentSessionHost(null)
    }
  })
})
