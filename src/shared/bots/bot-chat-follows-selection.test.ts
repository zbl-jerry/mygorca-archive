import { describe, expect, it } from 'vitest'
import {
  botChatOwningSelection,
  botChatSelectionKey,
  INITIAL_BOT_CHAT_FOLLOW_STATE,
  reduceBotChatFollow,
  type BotChatFollowCatalog,
  type BotChatFollowState,
  type BotChatOwner,
  type BotChatSelection
} from './bot-chat-follows-selection'

const home = 'home-chat'
const side = 'side-chat'

function catalog(overrides: Partial<BotChatFollowCatalog> = {}): BotChatFollowCatalog {
  return {
    hostId: 'local',
    botId: 'bot-1',
    homeChatId: home,
    chats: [
      {
        chatId: home,
        workers: [{ worktreeId: 'wt-home', paneKey: 'pane-home' }]
      },
      {
        chatId: side,
        liveSessionId: 'side-live',
        workers: [{ worktreeId: 'wt-side', paneKey: 'pane-side' }]
      }
    ],
    workspaceChats: { 'wt-side': side, 'wt-home': home },
    ...overrides
  }
}

function selection(overrides: Partial<BotChatSelection> = {}): BotChatSelection {
  return {
    workspaceId: null,
    contentType: null,
    entityId: null,
    tabId: null,
    paneKey: null,
    ...overrides
  }
}

const owner = (chatId: string, botId = 'bot-1'): BotChatOwner => ({
  hostId: 'local',
  botId,
  chatId
})

describe('bot chat owning the middle selection', () => {
  it('names the chat when the middle is that chat, including the session after /clear', () => {
    const tree = catalog()
    expect(
      botChatOwningSelection(
        selection({ contentType: 'agent-session', entityId: side, workspaceId: 'bot-home' }),
        [tree]
      )
    ).toEqual(owner(side))
    expect(
      botChatOwningSelection(
        selection({ contentType: 'agent-session', entityId: 'side-live', workspaceId: 'wt-home' }),
        [tree]
      )
    ).toEqual(owner(side))
  })

  it('names the chat a Dispatch placed the workspace under', () => {
    expect(
      botChatOwningSelection(selection({ workspaceId: 'wt-side', contentType: 'terminal' }), [
        catalog()
      ])
    ).toEqual(owner(side))
  })

  it('keeps a same-id workspace on another host out of this host’s placement', () => {
    const tree = catalog({
      chats: [{ chatId: side, workers: [{ worktreeId: 'wt-twin', hostId: 'runtime:box' }] }],
      workspaceChats: { 'wt-twin': side },
      workspaceChatsByHost: { 'runtime:box\u0000wt-twin': side }
    })
    expect(
      botChatOwningSelection(selection({ workspaceId: 'wt-twin', hostId: 'local' }), [tree])
    ).toBeNull()
    expect(
      botChatOwningSelection(selection({ workspaceId: 'wt-twin', hostId: 'runtime:box' }), [tree])
    ).toEqual(owner(side))
  })

  it('does not treat an unmapped workspace as the home chat', () => {
    expect(
      botChatOwningSelection(selection({ workspaceId: 'wt-stray', contentType: 'terminal' }), [
        catalog()
      ])
    ).toBeNull()
  })

  it('names a worker workspace the map has not listed yet when only one chat has it', () => {
    expect(
      botChatOwningSelection(selection({ workspaceId: 'wt-side', paneKey: 'pane-side' }), [
        catalog({ workspaceChats: {} })
      ])
    ).toEqual(owner(side))
  })

  it('stays unknown when two chats claim the selection', () => {
    const other = catalog({
      botId: 'bot-2',
      workspaceChats: { 'wt-side': home }
    })
    expect(
      botChatOwningSelection(selection({ workspaceId: 'wt-side', contentType: 'terminal' }), [
        catalog(),
        other
      ])
    ).toBeNull()
  })

  it('prefers the chat on screen over the workspace map', () => {
    expect(
      botChatOwningSelection(
        selection({
          contentType: 'agent-session',
          entityId: home,
          workspaceId: 'wt-side'
        }),
        [catalog()]
      )
    ).toEqual(owner(home))
  })
})

describe('right-hand chat follow', () => {
  const keyFor = (workspaceId: string): string =>
    botChatSelectionKey(selection({ workspaceId, tabId: workspaceId, contentType: 'terminal' }))

  function follow(
    state: BotChatFollowState,
    workspaceId: string,
    chat: BotChatOwner | null,
    ready = true
  ): BotChatFollowState {
    return reduceBotChatFollow(state, {
      type: 'selection',
      key: keyFor(workspaceId),
      owner: chat,
      ready
    })
  }

  it('follows a named chat and keeps the panel when the next session belongs to none', () => {
    const followed = follow(INITIAL_BOT_CHAT_FOLLOW_STATE, 'wt-side', owner(side))
    expect(followed.panelChat).toEqual(owner(side))
    expect(followed.followedToken).toContain(side)
    const parked = follow(followed, 'notes', null)
    expect(parked.panelChat).toEqual(owner(side))
    expect(parked.followedToken).toBeNull()
    expect(follow(parked, 'notes', null)).toBe(parked)
  })

  it('does not reveal again when another tab of the same chat is selected', () => {
    const followed = follow(INITIAL_BOT_CHAT_FOLLOW_STATE, 'wt-side', owner(side))
    const next = follow(followed, 'wt-side-file', owner(side))
    expect(next.panelChat).toEqual(owner(side))
    expect(next.followedToken).toBe(followed.followedToken)
    expect(next.selectionKey).not.toBe(followed.selectionKey)
  })

  it('does not snap back to the middle chat after a manual pick until the middle changes', () => {
    const followed = follow(INITIAL_BOT_CHAT_FOLLOW_STATE, 'wt-side', owner(side))
    const picked = reduceBotChatFollow(followed, { type: 'manual', chat: owner(home) })
    expect(picked.panelChat).toEqual(owner(home))
    expect(picked.pinned).toBe(true)
    expect(follow(picked, 'wt-side', owner(side))).toBe(picked)
    expect(follow(picked, 'wt-other', owner(side)).panelChat).toEqual(owner(side))
  })

  it('applies an owner that arrives after the catalog, and ignores a later flicker', () => {
    const waiting = follow(INITIAL_BOT_CHAT_FOLLOW_STATE, 'wt-side', null, false)
    expect(waiting.panelChat).toBeNull()
    expect(waiting.appliedOwner).toBeUndefined()
    const named = follow(waiting, 'wt-side', owner(side))
    expect(named.panelChat).toEqual(owner(side))
    expect(follow(named, 'wt-side', owner(home))).toBe(named)
    expect(follow(named, 'wt-side', null)).toBe(named)
    expect(follow(named, 'wt-side', owner(side))).toBe(named)
  })

  it('keeps a manual pick when the catalog names a chat later', () => {
    const waiting = follow(INITIAL_BOT_CHAT_FOLLOW_STATE, 'wt-side', null, false)
    const picked = reduceBotChatFollow(waiting, { type: 'manual', chat: owner(home) })
    expect(follow(picked, 'wt-side', owner(side))).toBe(picked)
  })
})
