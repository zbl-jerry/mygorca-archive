import { useEffect, useState } from 'react'
import { botTarget, type BotRef } from '@/lib/bot-hosts'
import { noteRelayedHostCatchUp } from '@/runtime/rpc/calls/runtime-rpc-background-read'
import { runtimeTargetEnvironmentId } from '@/runtime/rpc/targets/runtime-client-target'
import type { BotChatTreeRead } from '../../../../shared/bots/bot-chat-tree'
import type { BotHostRead } from './bot-host-read-store'
import { onBotDocumentVisibilityChange } from './bot-visibility-listener'

const MAX_TIMER_MS = 2 ** 31 - 1
const SNOOZE_WAKE_MARGIN_MS = 50
const SNOOZE_CLOCK_SKEW_RETRY_MS = 1000

/** Re-reads `bots.chatTree` when the earliest snoozed Needs you item reaches `itemNeedsYouWakeAt`. */
export function useBotChatTreeSnoozeWake(
  chatTreeRead: BotHostRead<BotChatTreeRead>,
  hostId: BotRef['hostId'] | null,
  botId: string | null,
  wakeAt: number | undefined
): void {
  const [retry, setRetry] = useState<{ wakeAt: number; tick: number } | null>(null)
  const retryTick = wakeAt !== undefined && retry?.wakeAt === wakeAt ? retry.tick : 0

  useEffect(() => {
    if (!hostId || !botId || wakeAt === undefined) {
      return
    }
    const ref: BotRef = { hostId, id: botId }
    let deferred = false
    let disposed = false

    const triggerWake = (): void => {
      if (disposed) {
        return
      }
      if (document.visibilityState !== 'visible') {
        deferred = true
        chatTreeRead.noteMissed(ref)
        return
      }
      const environmentId = runtimeTargetEnvironmentId(botTarget(ref))
      if (environmentId) {
        noteRelayedHostCatchUp(environmentId)
      }
      void chatTreeRead.requestSettled(ref).then((settled) => {
        if (!disposed && settled.ok && settled.value.itemNeedsYouWakeAt === wakeAt) {
          setRetry((prev) => ({ wakeAt, tick: (prev?.wakeAt === wakeAt ? prev.tick : 0) + 1 }))
        }
      })
    }

    const baseWait = Math.min(
      Math.max(wakeAt - Date.now(), 0) + SNOOZE_WAKE_MARGIN_MS,
      MAX_TIMER_MS
    )
    const delay = retryTick > 0 ? Math.max(baseWait, SNOOZE_CLOCK_SKEW_RETRY_MS) : baseWait
    const timer = setTimeout(triggerWake, delay)
    const stopVisibility = onBotDocumentVisibilityChange(() => {
      if (deferred && document.visibilityState === 'visible') {
        deferred = false
        triggerWake()
      }
    })

    return () => {
      disposed = true
      clearTimeout(timer)
      stopVisibility()
    }
  }, [chatTreeRead, hostId, botId, wakeAt, retryTick])
}
