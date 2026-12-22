import { randomUUID } from 'node:crypto'
import type {
  ComputerBatchApprovalRequest,
  ComputerBatchRequest,
  ComputerBatchResult,
  ComputerBatchRun,
  ComputerBatchStepEvent
} from '../../../shared/computer/computer-batch-types'
import { onComputerBatchStep } from './computer-batch-step-events'

/** What shows a running batch to the user and takes their answers. The desktop app registers one; a headless host has none. */
export type ComputerBatchOversight = {
  begin(run: { runId: string; app?: string; say?: string; stepCount: number }): void
  step(event: ComputerBatchStepEvent): void
  end(runId: string, result: ComputerBatchResult | null): void
  /** Bundle ids the user allowed. Only the user's answer to `askApproval` adds one. */
  approvedApps(): Promise<string[]>
  /** Resolves false when the user declines, stops, or does not answer. On true the app is already stored. */
  askApproval(runId: string, app: ComputerBatchApprovalRequest): Promise<boolean>
  /** Ends a pending question as "no". True when one was pending. */
  cancelApproval(): boolean
  approvalPending(): boolean
  /** Head start for the on-screen cursor before each pointer step; 0 when nobody can see it. */
  pointerLeadMs(): number
}

// A batch names few apps; this only bounds a helper that keeps asking.
const MAX_APPROVALS_PER_BATCH = 4

let oversight: ComputerBatchOversight | null = null

export function setComputerBatchOversight(next: ComputerBatchOversight | null): void {
  oversight = next
}

/** A stop must also end a batch that is only waiting for the user's answer. */
export function cancelComputerBatchApproval(): boolean {
  return oversight?.cancelApproval() ?? false
}

/** While Orca asks the user about an app, no agent action may run: one could press the answer. */
export function isComputerBatchApprovalPending(): boolean {
  return oversight?.approvalPending() ?? false
}

function notApproved(result: ComputerBatchResult, why: string): ComputerBatchResult {
  const name = result.approval?.name ?? 'this app'
  return {
    ...result,
    stateNote: `Nothing ran on ${name}: ${why} Do not retry until the user says they approved it.`
  }
}

/** Runs a batch with the user's approved apps, asking once per new app, and reports its progress. */
export async function runOverseenComputerBatch(
  request: ComputerBatchRequest,
  run: (batch: ComputerBatchRun) => Promise<ComputerBatchResult>
): Promise<ComputerBatchResult> {
  const runId = request.runId ?? randomUUID()
  const watcher = oversight
  watcher?.begin({ runId, app: request.app, say: request.say, stepCount: request.steps.length })
  const stopListening = onComputerBatchStep((event) => {
    if (event.runId === runId) {
      watcher?.step(event)
    }
  })
  let result: ComputerBatchResult | null = null
  try {
    for (let asked = 0; ; asked++) {
      result = await run({
        ...request,
        runId,
        // No watcher means nobody could have approved anything.
        approvedApps: (await watcher?.approvedApps()) ?? [],
        events: watcher !== null,
        pointerLeadMs: watcher?.pointerLeadMs() ?? 0
      })
      const app = result.approval
      // Steps already ran: the model must look at the state again, so the batch is not resumed.
      if (!app || result.results.length > 0) {
        return result
      }
      if (!watcher) {
        return notApproved(
          result,
          'the user has to approve the app in the Orca desktop app, and this host shows no window.'
        )
      }
      if (asked >= MAX_APPROVALS_PER_BATCH || !(await watcher.askApproval(runId, app))) {
        return notApproved(result, 'the user was asked and did not approve it.')
      }
    }
  } finally {
    stopListening()
    watcher?.end(runId, result)
  }
}
