import { createContext } from 'react'

/** Escalation the pane's unread-steer rows offer; absent where the chat cannot escalate. */
export const NativeChatSteerEscalationContext = createContext<(() => Promise<unknown>) | undefined>(
  undefined
)
