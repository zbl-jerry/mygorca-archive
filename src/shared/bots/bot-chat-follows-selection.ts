// Which bot chat the middle selection belongs to, and when the right-hand chat may follow it.
import { LOCAL_EXECUTION_HOST_ID } from '../execution-host/execution-host'

export type BotChatOwner = {
  hostId: string
  botId: string
  chatId: string
}

export type BotChatFollowWorker = {
  worktreeId?: string
  paneKey?: string
  /** Absent for a local worker. */
  hostId?: string
}

export type BotChatFollowChat = {
  chatId: string
  liveSessionId?: string
  workers: readonly BotChatFollowWorker[]
}

/** One bot's chats, as far as a settled `bots.chatTree` read can say. */
export type BotChatFollowCatalog = {
  hostId: string
  botId: string
  /** The bot's home chat session, used only when no listed chat already names it. */
  homeChatId: string | null
  chats: readonly BotChatFollowChat[]
  /** Workspaces a Dispatch placed under a chat. Absent keys are not the home chat. */
  workspaceChats: Readonly<Record<string, string>>
  /** The same placement keyed by `${hostId}\0${worktreeId}`, so same-id twins on two hosts stay apart. */
  workspaceChatsByHost?: Readonly<Record<string, string>>
}

export type BotChatSelection = {
  workspaceId: string | null
  contentType: string | null
  entityId: string | null
  tabId: string | null
  paneKey: string | null
  /** The selected workspace's execution host. */
  hostId?: string | null
}

export type BotChatFollowState = {
  panelChat: BotChatOwner | null
  /** Owner decided for `selectionKey`. `undefined` is not decided yet; `null` is decided and none. */
  appliedOwner: BotChatOwner | null | undefined
  selectionKey: string
  /** The user picked a chat on the right while `selectionKey` was current. */
  pinned: boolean
  /** Changes when the followed chat changes, so the sidebar shows it once per chat. */
  followedToken: string | null
}

export const INITIAL_BOT_CHAT_FOLLOW_STATE: BotChatFollowState = {
  panelChat: null,
  appliedOwner: undefined,
  selectionKey: '',
  pinned: false,
  followedToken: null
}

export type BotChatFollowEvent =
  | { type: 'selection'; key: string; owner: BotChatOwner | null; ready: boolean }
  | { type: 'manual'; chat: BotChatOwner }

const SEP = '\u0000'

export function botChatSelectionKey(selection: BotChatSelection): string {
  return [
    selection.workspaceId ?? '',
    selection.tabId ?? '',
    selection.contentType ?? '',
    selection.entityId ?? '',
    selection.paneKey ?? '',
    selection.hostId ?? ''
  ].join(SEP)
}

export function botChatSelectionFromKey(key: string): BotChatSelection {
  const [workspaceId = '', tabId = '', contentType = '', entityId = '', paneKey = '', hostId = ''] =
    key.split(SEP)
  return {
    workspaceId: workspaceId || null,
    tabId: tabId || null,
    contentType: contentType || null,
    entityId: entityId || null,
    paneKey: paneKey || null,
    hostId: hostId || null
  }
}

export function sameBotChatOwner(
  left: BotChatOwner | null | undefined,
  right: BotChatOwner | null | undefined
): boolean {
  if (left == null || right == null) {
    return left === right
  }
  return left.hostId === right.hostId && left.botId === right.botId && left.chatId === right.chatId
}

function ownerKey(owner: BotChatOwner): string {
  return `${owner.hostId}${SEP}${owner.botId}${SEP}${owner.chatId}`
}

function reuseOwner(previous: BotChatOwner | null, next: BotChatOwner): BotChatOwner {
  return sameBotChatOwner(previous, next) ? previous! : next
}

function chatForSession(catalog: BotChatFollowCatalog, entityId: string): string | null {
  for (const chat of catalog.chats) {
    if (chat.chatId === entityId || chat.liveSessionId === entityId) {
      return chat.chatId
    }
  }
  return catalog.homeChatId === entityId ? catalog.homeChatId : null
}

function placedChat(
  catalog: BotChatFollowCatalog,
  workspaceId: string,
  hostId: string | null | undefined
): string | undefined {
  const byHost = catalog.workspaceChatsByHost
  if (byHost && hostId) {
    const placed = byHost[`${hostId}${SEP}${workspaceId}`]
    if (placed) {
      return placed
    }
    // Placed only on another host: the bare id would name that twin's chat.
    const suffix = `${SEP}${workspaceId}`
    if (Object.keys(byHost).some((key) => key.endsWith(suffix))) {
      return undefined
    }
  }
  return catalog.workspaceChats[workspaceId]
}

function addOwner(
  found: Map<string, BotChatOwner>,
  catalog: BotChatFollowCatalog,
  chatId: string | null | undefined
): void {
  if (!chatId) {
    return
  }
  const owner = { hostId: catalog.hostId, botId: catalog.botId, chatId }
  found.set(ownerKey(owner), owner)
}

function onlyOwner(found: Map<string, BotChatOwner>): BotChatOwner | null {
  if (found.size !== 1) {
    return null
  }
  return found.values().next().value ?? null
}

/**
 * The one bot chat this selection belongs to.
 * A listed session wins, then a workspace a Dispatch placed, then a worker's own workspace or pane.
 * Anything still unmapped stays unknown: the client does not treat it as the home chat.
 */
export function botChatOwningSelection(
  selection: BotChatSelection,
  catalogs: readonly BotChatFollowCatalog[]
): BotChatOwner | null {
  if (
    selection.contentType === 'agent-session' &&
    selection.entityId &&
    selection.entityId.length > 0
  ) {
    const bySession = new Map<string, BotChatOwner>()
    for (const catalog of catalogs) {
      addOwner(bySession, catalog, chatForSession(catalog, selection.entityId))
    }
    if (bySession.size > 0) {
      return onlyOwner(bySession)
    }
  }

  if (selection.workspaceId) {
    const byWorkspace = new Map<string, BotChatOwner>()
    for (const catalog of catalogs) {
      addOwner(byWorkspace, catalog, placedChat(catalog, selection.workspaceId, selection.hostId))
    }
    if (byWorkspace.size > 0) {
      return onlyOwner(byWorkspace)
    }
  }

  const byWorker = new Map<string, BotChatOwner>()
  for (const catalog of catalogs) {
    for (const chat of catalog.chats) {
      const matched = chat.workers.some(
        (worker) =>
          (selection.paneKey != null &&
            selection.paneKey.length > 0 &&
            worker.paneKey === selection.paneKey) ||
          (selection.workspaceId != null &&
            worker.worktreeId === selection.workspaceId &&
            (!selection.hostId || (worker.hostId ?? LOCAL_EXECUTION_HOST_ID) === selection.hostId))
      )
      if (matched) {
        addOwner(byWorker, catalog, chat.chatId)
      }
    }
  }
  return onlyOwner(byWorker)
}

function followToken(owner: BotChatOwner): string {
  return ownerKey(owner)
}

function withOwner(
  state: BotChatFollowState,
  key: string,
  owner: BotChatOwner
): BotChatFollowState {
  const panelChat = reuseOwner(state.panelChat, owner)
  const token = followToken(owner)
  if (
    state.selectionKey === key &&
    !state.pinned &&
    state.panelChat === panelChat &&
    sameBotChatOwner(state.appliedOwner, owner) &&
    state.followedToken === token
  ) {
    return state
  }
  return {
    panelChat,
    appliedOwner: owner,
    selectionKey: key,
    pinned: false,
    followedToken: token
  }
}

function withoutOwner(state: BotChatFollowState, key: string): BotChatFollowState {
  if (
    state.selectionKey === key &&
    !state.pinned &&
    state.appliedOwner === null &&
    state.followedToken === null
  ) {
    return state
  }
  return {
    panelChat: state.panelChat,
    appliedOwner: null,
    selectionKey: key,
    pinned: false,
    followedToken: null
  }
}

/** Follow a newly named chat. A manual pick sticks until the middle selection changes. */
export function reduceBotChatFollow(
  state: BotChatFollowState,
  event: BotChatFollowEvent
): BotChatFollowState {
  if (event.type === 'manual') {
    const panelChat = reuseOwner(state.panelChat, event.chat)
    if (state.pinned && state.panelChat === panelChat && state.followedToken === null) {
      return state
    }
    return { ...state, panelChat, pinned: true, followedToken: null }
  }

  const { key, owner, ready } = event
  if (state.selectionKey === key && state.pinned) {
    return state
  }
  if (!ready) {
    if (state.selectionKey === key) {
      return state
    }
    return {
      panelChat: state.panelChat,
      appliedOwner: undefined,
      selectionKey: key,
      pinned: false,
      followedToken: null
    }
  }
  if (owner) {
    // The first name for this selection sticks. A later catalog flicker must not yank the panel.
    if (
      state.selectionKey === key &&
      state.appliedOwner != null &&
      !sameBotChatOwner(state.appliedOwner, owner)
    ) {
      return state
    }
    return withOwner(state, key, owner)
  }
  if (state.selectionKey === key && state.appliedOwner != null) {
    return state
  }
  return withoutOwner(state, key)
}
