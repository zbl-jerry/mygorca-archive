import { toast } from 'sonner'
import { botErrorMessage } from '@/components/bots/bot-presentation'
import { openBotChatTab } from '@/components/bots/bot-session-open'
import { cancelPendingBotThreadOpen } from './agent-session/open/bot-thread-open-lifecycle'
import { watchChatOpenIntent } from './agent-session/open/chat-open-intent'
import { callBotRpc } from './bot-hosts'
import { resolveBotLinkCachedOrRefresh } from './bot-link-open'
import { logBotDeepLinkOutcome, sayNotOpened } from './bot-link-open-feedback'

/** Starts and opens a fresh side chat for the bot named by an `orca://bot/<botId>?new=side` link. */
export async function openBotLinkSideChat(botId: string): Promise<void> {
  cancelPendingBotThreadOpen()
  const intent = watchChatOpenIntent()
  try {
    const resolution = await resolveBotLinkCachedOrRefresh(botId)
    if (!resolution || intent.moved()) {
      logBotDeepLinkOutcome('new-side-chat', 'cancelled', { botId })
      return
    }
    if (resolution.kind === 'missing') {
      logBotDeepLinkOutcome('new-side-chat', 'missing', { botId })
      return
    }
    if (resolution.kind !== 'open') {
      sayNotOpened(resolution)
      logBotDeepLinkOutcome('new-side-chat', 'failed', { botId })
      return
    }
    const { bot } = resolution.match
    const { sessionId } = await callBotRpc<{ sessionId: string }>(bot, 'bots.session.start', {
      botId: bot.id
    })
    if (intent.moved()) {
      logBotDeepLinkOutcome('new-side-chat', 'cancelled', { botId, sessionId })
      return
    }
    const opened = await openBotChatTab(bot, sessionId, intent)
    logBotDeepLinkOutcome(
      'new-side-chat',
      opened ? 'opened' : intent.moved() ? 'cancelled' : 'failed',
      { botId, sessionId }
    )
  } catch (error) {
    if (intent.moved()) {
      logBotDeepLinkOutcome('new-side-chat', 'cancelled', { botId })
      return
    }
    toast.error(botErrorMessage(error))
    logBotDeepLinkOutcome('new-side-chat', 'failed', { botId }, error)
  } finally {
    intent.stop()
  }
}
