import type { ComputerBatchApprovalRequest } from '../../../shared/computer/computer-batch-types'
import type { ComputerBatchApprovals } from './computer-batch-approvals'

type Pending = {
  app: ComputerBatchApprovalRequest
  askedAt: number
  settle: (allow: boolean) => void
}

/** One open question to the user about one app. Only `answer(true)` stores an approval. */
export type ComputerBatchApprovalPrompt = {
  /** Resolves false when the user declines, stops, or does not answer in time. */
  ask(app: ComputerBatchApprovalRequest): Promise<boolean>
  /** The user's own answer in Orca's prompt. True when a question was open and this answered it. */
  answer(allow: boolean): boolean
  /** Ends an open question as "no". True when one was open. */
  cancel(): boolean
  pending(): ComputerBatchApprovalRequest | null
}

export function createComputerBatchApprovalPrompt(options: {
  approvals: Pick<ComputerBatchApprovals, 'grant'>
  timeoutMs: number
  /** An Allow sooner than this after the question appeared is a click that was already on its way to something else. */
  minAnswerMs: number
  onChange: (pending: ComputerBatchApprovalRequest | null) => void
  now?: () => number
}): ComputerBatchApprovalPrompt {
  const now = options.now ?? (() => performance.now())
  let pending: Pending | null = null

  const close = (open: Pending, allow: boolean): void => {
    options.onChange(null)
    open.settle(allow)
  }

  const settle = (allow: boolean): boolean => {
    const open = pending
    if (!open) {
      return false
    }
    pending = null
    close(open, allow)
    return true
  }

  return {
    ask(app) {
      settle(false)
      return new Promise((resolve) => {
        const timer = setTimeout(() => settle(false), options.timeoutMs)
        pending = {
          app,
          askedAt: now(),
          settle: (allow) => {
            clearTimeout(timer)
            resolve(allow)
          }
        }
        options.onChange(app)
      })
    },
    answer(allow) {
      if (!pending) {
        return false
      }
      if (!allow) {
        return settle(false)
      }
      if (now() - pending.askedAt < options.minAnswerMs) {
        return false
      }
      const open = pending
      // Taken at once, so a second answer or the timeout cannot change this one.
      pending = null
      // Why here: this is the only place an approval is stored, and only the prompt's own button reaches it.
      void options.approvals.grant(open.app).then(
        () => close(open, true),
        () => close(open, false)
      )
      return true
    },
    cancel: () => settle(false),
    pending: () => pending?.app ?? null
  }
}
