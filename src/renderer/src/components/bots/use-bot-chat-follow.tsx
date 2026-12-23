// The right-hand bot chat follows the middle selection when that selection belongs to one chat.
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react'
import { useAppStoreFields } from '@/store/use-app-store-keys'
import { useBots } from '@/lib/bot-catalog'
import { useWorktreeGitCopyHostId } from '@/lib/workspace/ownership/worktree-git-copy'
import { selectFrontTab } from '@/store/slices/tabs/active-tab-selection'
import { physicalWorkspaceOf } from '../../../../shared/workspace/identity/person-workspace-key'
import { normalizeWorkspaceSessionKeyToWorkspaceId } from '../../../../shared/workspace/identity/workspace-scope'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type { Bot } from '../../../../shared/bot-types'
import {
  botChatOwningSelection,
  botChatSelectionFromKey,
  botChatSelectionKey,
  INITIAL_BOT_CHAT_FOLLOW_STATE,
  reduceBotChatFollow,
  type BotChatFollowCatalog,
  type BotChatOwner
} from '../../../../shared/bots/bot-chat-follows-selection'
import { findBotByWorkspace, useBotForWorkspace } from './bot-workspace'
import { useWorktreeBot } from './use-worktree-bot'
import { useBotOwnChatTree } from './use-bot-chat-tree'

const SEP = '\u0000'

export type BotChatFollowValue = {
  panelChat: BotChatOwner | null
  followedToken: string | null
  shownInMiddle: boolean
  /** The followed chat is not already a pane in the middle, so Chats can show it. */
  showsCompanion: boolean
  /** The middle selection belongs to this chat. Null when it belongs to none. */
  appliedOwner: BotChatOwner | null
  onBotHome: boolean
  middleSessionKey: string
  pinChat: (chat: BotChatOwner) => void
  /** Show the chat list instead of the followed chat until the middle selection changes. */
  showList: () => void
}

const BotChatFollowContext = createContext<BotChatFollowValue | null>(null)

let revealedFollowToken: string | null = null

/** True the first time this follow token should open the Chats tab. A remount does not repeat it. */
export function claimBotChatFollowReveal(token: string | null): boolean {
  if (!token) {
    revealedFollowToken = null
    return false
  }
  if (token === revealedFollowToken) {
    return false
  }
  revealedFollowToken = token
  return true
}

function catalogOf(bot: Bot, tree: ReturnType<typeof useBotOwnChatTree>): BotChatFollowCatalog {
  return {
    hostId: bot.hostId,
    botId: bot.id,
    homeChatId: bot.chatSessionId,
    chats: tree.chats.map((chat) => ({
      chatId: chat.chatId,
      ...(chat.liveSessionId ? { liveSessionId: chat.liveSessionId } : {}),
      workers: [...chat.running, ...chat.finished].map((worker) => ({
        ...(worker.worktreeId ? { worktreeId: worker.worktreeId } : {}),
        ...(worker.paneKey ? { paneKey: worker.paneKey } : {}),
        ...(worker.hostId ? { hostId: worker.hostId } : {})
      }))
    })),
    workspaceChats: tree.workspaceChats,
    ...(tree.workspaceChatsByHost ? { workspaceChatsByHost: tree.workspaceChatsByHost } : {})
  }
}

function sessionShown(middleSessionKey: string, chatId: string, liveSessionId?: string): boolean {
  if (!middleSessionKey) {
    return false
  }
  const shown = middleSessionKey.split(SEP)
  return shown.includes(chatId) || (liveSessionId != null && shown.includes(liveSessionId))
}

export function BotChatFollowProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const bots = useBots()
  const selectionKey = useAppStoreFields(
    [
      'activeView',
      'activeWorkspaceKey',
      'activeWorktreeId',
      'activeGroupIdByWorktree',
      'groupsByWorktree',
      'unifiedTabsByWorktree',
      'activeWorkspaceExecutionHostId'
    ],
    (state) => {
      const tab = selectFrontTab(state)
      const key = state.activeWorkspaceKey ?? state.activeWorktreeId
      return botChatSelectionKey({
        // `worktree:` keys name the bare worktree id that workers and tab maps use.
        workspaceId: key ? normalizeWorkspaceSessionKeyToWorkspaceId(key) : null,
        contentType: tab?.contentType ?? null,
        entityId: tab?.entityId ?? null,
        tabId: tab?.id ?? null,
        paneKey: null,
        hostId: state.activeWorkspaceExecutionHostId ?? LOCAL_EXECUTION_HOST_ID
      })
    }
  )
  const middleSessionKey = useAppStoreFields(
    [
      'activeWorkspaceKey',
      'activeWorktreeId',
      'activeView',
      'groupsByWorktree',
      'unifiedTabsByWorktree'
    ],
    (state) => {
      const key = state.activeWorkspaceKey ?? state.activeWorktreeId
      if (!key || state.activeView !== 'terminal') {
        return ''
      }
      const workspaceId = normalizeWorkspaceSessionKeyToWorkspaceId(key)
      const groups = state.groupsByWorktree[workspaceId]
      const tabs = state.unifiedTabsByWorktree[workspaceId]
      if (!groups || !tabs) {
        return ''
      }
      const ids: string[] = []
      for (const group of groups) {
        if (!group.activeTabId) {
          continue
        }
        const tab = tabs.find((item) => item.id === group.activeTabId)
        if (tab?.contentType === 'agent-session' && tab.entityId) {
          ids.push(tab.entityId)
        }
      }
      return ids.join(SEP)
    }
  )
  const selection = botChatSelectionFromKey(selectionKey)
  const workspaceId = selection.workspaceId ? physicalWorkspaceOf(selection.workspaceId) : null
  const hostId = useWorktreeGitCopyHostId(workspaceId) ?? undefined
  // A worker's workspace sits under its bot's home folder rather than naming the bot.
  const folderBot = useWorktreeBot({ id: workspaceId ?? '', hostId }, workspaceId !== null)
  const workspaceBot = workspaceId
    ? (findBotByWorkspace(bots, workspaceId, hostId) ?? folderBot)
    : null
  const workspaceTree = useBotOwnChatTree(workspaceBot)
  const ready =
    workspaceBot === null || workspaceTree.state === 'ready' || workspaceTree.state === 'failed'
  const catalogs = useMemo(
    () => (workspaceBot ? [catalogOf(workspaceBot, workspaceTree)] : []),
    [workspaceBot, workspaceTree]
  )
  const owner = ready ? botChatOwningSelection({ ...selection, workspaceId }, catalogs) : null
  const [follow, setFollow] = useState(INITIAL_BOT_CHAT_FOLLOW_STATE)
  const next = reduceBotChatFollow(follow, {
    type: 'selection',
    key: selectionKey,
    owner,
    ready
  })
  if (next !== follow) {
    setFollow(next)
  }
  const panelBot = useMemo(() => {
    const chat = next.panelChat
    if (!chat) {
      return null
    }
    return bots.find((bot) => bot.id === chat.botId && bot.hostId === chat.hostId) ?? null
  }, [bots, next.panelChat])
  const panelTree = useBotOwnChatTree(panelBot)
  const panelRow = next.panelChat
    ? panelTree.chats.find((chat) => chat.chatId === next.panelChat?.chatId)
    : undefined
  const shownInMiddle = next.panelChat
    ? sessionShown(middleSessionKey, next.panelChat.chatId, panelRow?.liveSessionId)
    : false
  const onBotHome = useBotForWorkspace(workspaceId) !== null
  const [listFor, setListFor] = useState<string | null>(null)
  const showList = useCallback(() => setListFor(selectionKey), [selectionKey])
  const ownerBotMatches =
    next.appliedOwner != null &&
    next.panelChat !== null &&
    next.panelChat.botId === next.appliedOwner.botId &&
    next.panelChat.hostId === next.appliedOwner.hostId
  // Only a chat of the bot this selection belongs to may take over Chats.
  const showsCompanion = ownerBotMatches && !shownInMiddle && listFor !== selectionKey
  const pinChat = useCallback(
    (chat: BotChatOwner): void => {
      setFollow((current) => reduceBotChatFollow(current, { type: 'manual', chat }))
    },
    [setFollow]
  )
  const value = useMemo(
    (): BotChatFollowValue => ({
      panelChat: next.panelChat,
      followedToken: next.followedToken,
      shownInMiddle,
      showsCompanion,
      appliedOwner: next.appliedOwner ?? null,
      onBotHome,
      middleSessionKey,
      pinChat,
      showList
    }),
    [
      next.panelChat,
      next.followedToken,
      next.appliedOwner,
      shownInMiddle,
      showsCompanion,
      onBotHome,
      middleSessionKey,
      pinChat,
      showList
    ]
  )
  return <BotChatFollowContext value={value}>{children}</BotChatFollowContext>
}

/** Selects the existing Chats tab once per owned chat, and again when that chat leaves the middle. */
export function useBotChatFollowTab(
  select: (tab: 'bot-chats', fromKeyboard: boolean) => void
): void {
  const follow = useBotChatFollow()
  const mode = !follow.appliedOwner ? null : follow.showsCompanion ? 'companion' : 'list'
  const claimKey = follow.followedToken && mode ? `${follow.followedToken}\u0000${mode}` : null
  useEffect(() => {
    if (!claimBotChatFollowReveal(claimKey)) {
      return
    }
    select('bot-chats', false)
  }, [claimKey, select])
}

/** The bot the middle selection belongs to, or null outside the sidebar and when it belongs to none. */
export function useOwnedBot(): Bot | null {
  const follow = useContext(BotChatFollowContext)
  const owner = follow?.appliedOwner ?? null
  const bots = useBots(owner !== null)
  if (!owner) {
    return null
  }
  return bots.find((bot) => bot.id === owner.botId && bot.hostId === owner.hostId) ?? null
}

export function useBotChatFollow(): BotChatFollowValue {
  const value = useContext(BotChatFollowContext)
  if (!value) {
    throw new Error('missing-bot-chat-follow-provider')
  }
  return value
}
