import { toast } from 'sonner'
import { defaultAgentChatLabel } from '../../../../shared/agent-session/conversation-naming/agent-session-chat-label'
import { structuredAgentSessionTabId } from '../../../../shared/agent-session/view/structured-agent-session-projection'
import type { AgentType } from '../../../../shared/agent-status/contracts/agent-status-types'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { WindowWorkspaceRef } from '../../../../shared/window-ownership/window-claims'
import { findBotByWorkspace } from '@/components/bots/bot-workspace'
import { requestNativeChatComposerFocus } from '@/components/native-chat/composer/focus/native-chat-composer-focus-intent'
import { translate } from '@/i18n/i18n'
import { readHostBots } from '@/lib/bot-catalog-snapshot'
import { openBotInNewWindow } from '@/lib/workspace/ownership/window-ownership-rpc'
import { useAppStore } from '@/store/index'

export async function handleOpenRemoteBotInNewWindow(ref: WindowWorkspaceRef): Promise<void> {
  const bot = findBotByWorkspace(readHostBots(ref.hostId), ref.workspaceKey, ref.hostId)
  if (!bot) {
    return
  }
  const result = await openBotInNewWindow({
    hostId: ref.hostId,
    botId: bot.id,
    homeWorkspaceKey: ref.workspaceKey,
    title: bot.name
  })
  if (!result.ok) {
    toast.error(translate('bots.windowMenu.failed', 'Could not open bot in a new window.'))
  }
}

export function openBotViewChatTab(args: {
  readonly worktreeId: string
  readonly executionHostId: ExecutionHostId
  readonly sessionId: string
  readonly agent?: AgentType
  readonly label?: string
  readonly activate?: boolean
}): string {
  const { worktreeId, executionHostId, sessionId, agent, activate = true } = args
  const state = useAppStore.getState()
  const existing = (state.unifiedTabsByWorktree[worktreeId] ?? []).find(
    (tab) => tab.contentType === 'agent-session' && tab.entityId === sessionId
  )
  if (existing) {
    if (activate) {
      state.focusGroup(worktreeId, existing.groupId)
      state.activateTab(existing.id, { worktreeId })
      state.setActiveTabType('agent-session', worktreeId)
      requestNativeChatComposerFocus(existing.id)
    }
    return existing.id
  }
  const tabId = structuredAgentSessionTabId(sessionId)
  const label = args.label?.trim() || (agent ? defaultAgentChatLabel(agent) : 'Chat')
  const tab = state.createUnifiedTab(worktreeId, 'agent-session', {
    id: tabId,
    entityId: sessionId,
    executionHostId,
    ...(agent ? { agentSessionAgent: agent } : {}),
    label,
    activate
  })
  if (activate) {
    state.setActiveTabType('agent-session', worktreeId)
    requestNativeChatComposerFocus(tab.id)
  }
  return tab.id
}
