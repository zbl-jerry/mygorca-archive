import { useAppStore } from '@/store'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'

const DICTATION_HANDOVER_TIMEOUT_MS = 5000

export const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** Resolves once dictation has landed its words and let go of the microphone. */
export function dictationIdle(): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      unsubscribe()
      resolve()
    }
    const timer = setTimeout(done, DICTATION_HANDOVER_TIMEOUT_MS)
    const unsubscribe = subscribeAppStoreKeys(['dictationState'], () => {
      if (useAppStore.getState().dictationState === 'idle') {
        done()
      }
    })
  })
}
