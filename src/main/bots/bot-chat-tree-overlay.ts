// A bot's chats as a read shows them: its base's chats with live status, tabs, read state and seen
// marks laid over them, read fresh on every read.
import type { AgentStatusIpcPayload } from '../../shared/agent-status/contracts/agent-status-ipc-payload'
import type { AgentListVerdict } from '../../shared/agent-status/presentation/agent-list-status'
import type { handedAgentRows } from '../../shared/bots/bot-activity-handed-agents'
import type { BotChatTreeWorker } from '../../shared/bots/bot-chat-tree'
import type { BotChatHostFacts } from '../../shared/bots/bot-chat-tree-model'
import type { OrchestrationSessionWorker } from '../../shared/orchestration-session-workers'
import type { BotChatBaseChat, BotChatInputs } from './bot-chat-tree-base'
import { chatLive, chatReadUnread, terminalRunChats } from './bot-chat-tree-rows'

export function handedWorker(row: ReturnType<typeof handedAgentRows>[number]): BotChatTreeWorker {
  return {
    key: row.key,
    title: row.title,
    state:
      row.dot === 'permission' || row.dot === 'blocked' || row.dot === 'waiting'
        ? 'needs-you'
        : 'running',
    startedAt: row.at,
    ...(row.workspaceId ? { worktreeId: row.workspaceId } : {}),
    ...(row.paneKey ? { paneKey: row.paneKey } : {}),
    note: 'handed-over',
    ...(row.hostId ? { hostId: row.hostId } : {})
  }
}

/** The status row a worker's agent and host are read from, as a key that changes when that row does. */
export function workerStatusEvidence(
  rows: readonly AgentStatusIpcPayload[]
): (worker: OrchestrationSessionWorker) => string {
  const byPane = new Map<string, AgentStatusIpcPayload>()
  const byHandle = new Map<string, AgentStatusIpcPayload>()
  for (const row of rows) {
    byPane.set(row.paneKey, row)
    if (row.terminalHandle) {
      byHandle.set(row.terminalHandle, row)
    }
  }
  const key = (row: AgentStatusIpcPayload | undefined): string =>
    row ? `${row.agentType ?? ''}|${row.connectionId ?? ''}` : ''
  // A worker's row is matched by its pane, else by its terminal handle.
  return (worker) =>
    `${key(worker.paneKey ? byPane.get(worker.paneKey) : undefined)}/${key(
      worker.address ? byHandle.get(worker.address) : undefined
    )}`
}

/** The base's chats as a read shows them: each with its live status, tab, read state and seen mark,
 *  then the automation runs that have no chat of their own. */
export function overlayBotChats(
  chats: readonly BotChatBaseChat[],
  inputs: BotChatInputs,
  live: {
    rowByPaneKey: ReadonlyMap<string, AgentStatusIpcPayload>
    readVerdicts: Readonly<Record<string, AgentListVerdict>> | undefined
    /** Each chat's tab title, by chat. */
    tabTitles: ReadonlyMap<string, string>
    tabbed: ReadonlySet<string>
    unseen: ReadonlySet<string>
    itemNeedsYou?: ReadonlySet<string>
  }
): BotChatHostFacts[] {
  const shown = chats.filter((chat) => !chat.empty || live.tabbed.has(chat.chatId))
  return [
    ...shown.map((chat): BotChatHostFacts => {
      const status = live.rowByPaneKey.get(chat.paneKey)
      return {
        chatId: chat.chatId,
        ...(chat.whoseHome ? { whoseHome: chat.whoseHome } : {}),
        title: chat.whoseHome ? chat.title : live.tabTitles.get(chat.chatId) || chat.title,
        origin: chat.origin,
        ...(chat.originLabel ? { originLabel: chat.originLabel } : {}),
        live: chatLive(status),
        ...(live.itemNeedsYou?.has(chat.chatId) ? { itemNeedsYou: true } : {}),
        ...(chat.liveSessionId ? { liveSessionId: chat.liveSessionId } : {}),
        lastActiveAt: chat.lastActiveAt,
        // The desktop window's read verdict, so the phone shows what it shows; a desktop re-reads against its own acks.
        unread: chatReadUnread(live.readVerdicts?.[chat.paneKey]),
        ...(status?.state === 'done' && status.stateStartedAt
          ? { turnDone: { paneKey: chat.paneKey, at: status.stateStartedAt } }
          : {}),
        closed: chat.closed,
        ...(chat.closed ? { closedAt: chat.lastActiveAt } : {}),
        ...(chat.preview ? { preview: chat.preview } : {}),
        tab: live.tabbed.has(chat.chatId),
        ...(live.unseen.has(chat.chatId) ? { unseen: true } : {})
      }
    }),
    ...terminalRunChats(inputs.runs, inputs.automationById, live.rowByPaneKey)
  ]
}
