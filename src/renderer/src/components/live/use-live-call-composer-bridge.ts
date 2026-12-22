import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { NativeChatComposerHandle } from '../native-chat/composer/native-chat-composer-types'
import type { NativeChatStructuredComposerTransport } from '../native-chat/composer/submit/native-chat-structured-composer-transport'
import { registerLiveCallBridge, type LiveCallComposerBridge } from './live-call-bridges'

type LiveCallComposerVia = {
  structuredTransport?: NativeChatStructuredComposerTransport
  sendPty: (retry: { text: string }) => boolean
  isWorking: boolean
  interrupt: () => void
  handle: RefObject<NativeChatComposerHandle | null>
}

/**
 * Lets a call send through this composer's own send and Stop, whichever agent the chat runs.
 * `available` is false for composers a call cannot talk through: an edit, a launch prompt.
 */
export function useLiveCallComposerBridge(
  scopeKey: string,
  available: boolean,
  via: LiveCallComposerVia
): void {
  const latest = useRef(via)
  useLayoutEffect(() => {
    latest.current = via
  })
  useEffect(() => {
    if (!available) {
      return
    }
    const bridge: LiveCallComposerBridge = {
      // Spoken words go as a plain message: never a slash command, and the typed draft stays.
      send: async (text) => {
        const { structuredTransport, sendPty } = latest.current
        if (!structuredTransport) {
          return sendPty({ text })
        }
        const sent = await structuredTransport.send(text, [])
        if (sent !== false) {
          structuredTransport.onSubmitted?.()
        }
        return sent
      },
      isWorking: () => latest.current.isWorking,
      interrupt: () => latest.current.interrupt(),
      keepText: (text) =>
        latest.current.handle.current?.insertTypedText(text, { dictated: true }) ?? false
    }
    return registerLiveCallBridge(scopeKey, () => bridge)
  }, [scopeKey, available])
}
