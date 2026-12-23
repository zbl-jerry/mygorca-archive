// The Chats tab's conversation for the middle selection, when that chat is not already the middle pane.
import { Activity, lazy, Suspense, useMemo } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { ActivityPortalContainer } from '@/components/ui/activity-portal-container'
import { useTranslate } from '@/i18n/use-translate'
import { useBots } from '@/lib/bot-catalog'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useShallow } from '@/store/shallow'
import { structuredAgentSessionTargetForHost } from '@/runtime/native-chat/session-ownership/structured-agent-session-owner'
import { structuredAgentSessionTabId } from '../../../../shared/agent-session/view/chat-pane-address'
import type { AgentType } from '../../../../shared/agent-status/contracts/agent-status-types'
import type { BotChatTreeChat } from '../../../../shared/bots/bot-chat-tree'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { openBotSession, openWorkspaceChatRow } from './bot-session-open'
import { useBotOwnChatTree } from './use-bot-chat-tree'
import { useBotChatFollow } from './use-bot-chat-follow'
import { NativeChatComposerEditorOwner } from '../native-chat/composer/editor/native-chat-composer-editor-owner'
import { NativeChatHostOutageOwner } from '../native-chat/host-access/native-chat-host-outage-owner'
import { NativeChatPaneLifetime } from '../native-chat/pane/ownership/native-chat-pane-lifetime'
import { NativeChatViewTabContext } from '../native-chat/pane/ownership/native-chat-view-memory'

const NativeChatView = lazy(() => import('../native-chat/NativeChatView'))

type ChatMount = {
  tabId: string
  groupId: string
  sessionId: string
  agent: AgentType | ''
  owner: string
}

const EMPTY_MOUNT: ChatMount = {
  tabId: '',
  groupId: '',
  sessionId: '',
  agent: '',
  owner: ''
}

// Runs, closed chats and a Home not opened yet need the list's own opener, not a live chat view.
function opensThroughList(chat: BotChatTreeChat): boolean {
  return Boolean(chat.run) || chat.closed || (chat.origin === 'home' && !chat.tab)
}

function sessionIsShown(middleSessionKey: string, sessionId: string): boolean {
  return sessionId.length > 0 && middleSessionKey.split('\u0000').includes(sessionId)
}

export default function BotChatFollowPanel(): React.JSX.Element | null {
  const t = useTranslate()
  const follow = useBotChatFollow()
  const panelChat = follow.panelChat
  const bots = useBots(panelChat !== null)
  const bot = panelChat
    ? (bots.find((item) => item.id === panelChat.botId && item.hostId === panelChat.hostId) ?? null)
    : null
  const tree = useBotOwnChatTree(bot)
  const chat = panelChat ? tree.chats.find((item) => item.chatId === panelChat.chatId) : undefined
  const homeKey = bot ? folderWorkspaceKey(bot.folderWorkspaceId) : null
  const liveSessionId = chat?.liveSessionId ?? null
  const chatId = panelChat?.chatId ?? null
  const mounted = useAppStoreKey(
    'unifiedTabsByWorktree',
    useShallow((tabsByWorktree) => {
      if (!homeKey || !chatId) {
        return EMPTY_MOUNT
      }
      const tab = (tabsByWorktree[homeKey] ?? []).find(
        (item) =>
          item.contentType === 'agent-session' &&
          (item.entityId === chatId || item.entityId === liveSessionId)
      )
      if (!tab?.entityId) {
        return EMPTY_MOUNT
      }
      return {
        tabId: tab.id,
        groupId: tab.groupId,
        sessionId: tab.entityId,
        agent: tab.agentSessionAgent ?? '',
        owner: tab.executionHostId ?? ''
      }
    })
  )
  const sessionId = mounted.sessionId || liveSessionId || chatId || ''
  const title = chat?.title || t('bots.chatFollow.chat', 'Chat')
  const chats = tree.chats
  const view = useMemo(() => {
    if (!bot || !homeKey || !sessionId) {
      return null
    }
    if (
      sessionIsShown(follow.middleSessionKey, sessionId) ||
      sessionIsShown(follow.middleSessionKey, chatId ?? '')
    ) {
      return null
    }
    const agent: AgentType = mounted.agent || bot.agent
    const target = structuredAgentSessionTargetForHost(mounted.owner || bot.hostId)
    if (!target) {
      return null
    }
    const tabId = mounted.tabId || structuredAgentSessionTabId(sessionId)
    return {
      tabId,
      // Without a registered tab, view memory has no lifetime to write to, so the view keeps local state.
      registered: mounted.tabId !== '',
      groupId: mounted.groupId || undefined,
      sessionId,
      agent,
      target,
      worktreeId: homeKey,
      conversation: `${mounted.owner || bot.hostId}\u0000${sessionId}`
    }
  }, [bot, chatId, follow.middleSessionKey, homeKey, mounted, sessionId])
  const alreadyOpen =
    sessionIsShown(follow.middleSessionKey, sessionId) ||
    sessionIsShown(follow.middleSessionKey, chatId ?? '')

  if (!panelChat) {
    return null
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-2">
        {bot ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="xs"
                className="min-w-0 flex-1 justify-start"
                aria-label={t('bots.chatFollow.switch', 'Switch chat')}
              >
                <span className="truncate">{title}</span>
                <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-56">
              <DropdownMenuItem onSelect={follow.showList}>
                <span className="truncate">{t('bots.chatFollow.allChats', 'All chats')}</span>
              </DropdownMenuItem>
              {chats.map((item) => (
                <DropdownMenuItem
                  key={item.chatId}
                  onSelect={() =>
                    opensThroughList(item)
                      ? openWorkspaceChatRow(bot, item)
                      : follow.pinChat({
                          hostId: panelChat.hostId,
                          botId: panelChat.botId,
                          chatId: item.chatId
                        })
                  }
                >
                  <span className="truncate">{item.title}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className="min-w-0 flex-1 truncate px-1.5 text-xs font-medium">{title}</span>
        )}
      </div>
      {view ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <NativeChatViewTabContext
            value={
              view.registered
                ? {
                    tabId: view.tabId,
                    worktreeId: view.worktreeId,
                    conversation: view.conversation
                  }
                : null
            }
          >
            <NativeChatPaneLifetime isVisible shown conversationKey={view.conversation}>
              <NativeChatHostOutageOwner target={view.target}>
                <NativeChatComposerEditorOwner>
                  <ActivityPortalContainer visible>
                    <Activity mode="visible">
                      <Suspense fallback={null}>
                        <NativeChatView
                          mode="structured"
                          tabId={view.tabId}
                          groupId={view.groupId}
                          sessionId={view.sessionId}
                          agent={view.agent}
                          isVisible
                          isFocusedGroup={false}
                          target={view.target}
                        />
                      </Suspense>
                    </Activity>
                  </ActivityPortalContainer>
                </NativeChatComposerEditorOwner>
              </NativeChatHostOutageOwner>
            </NativeChatPaneLifetime>
          </NativeChatViewTabContext>
        </div>
      ) : alreadyOpen ? (
        <p className="px-2 py-2 text-xs text-muted-foreground">
          {t('bots.chatFollow.alreadyOpen', 'This chat is open in the middle.')}
        </p>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2 px-2 py-2">
          <p className="text-xs text-muted-foreground">
            {t('bots.chatFollow.unavailable', "This chat can't be shown here.")}
          </p>
          {bot && sessionId ? (
            <Button
              variant="outline"
              size="xs"
              className="self-start"
              onClick={() =>
                chat ? openWorkspaceChatRow(bot, chat) : openBotSession(bot, sessionId)
              }
            >
              {t('bots.chatFollow.open', 'Open')}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  )
}
