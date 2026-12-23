import { randomUUID } from 'node:crypto'
import type {
  ComputerBatchApprovalRequest,
  ComputerBatchRequest,
  ComputerBatchResult,
  ComputerBatchRun,
  ComputerBatchStepEvent
} from '../../../shared/computer/computer-batch-types'
import { COMPUTER_BATCH_MAX_APPROVALS } from '../../../shared/computer/computer-batch-types'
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
  /** Ends a pending question as "no", for `runId` only when one is given. True when one was ended. */
  cancelApproval(runId?: string): boolean
  approvalPending(): boolean
  /** Head start for the on-screen cursor before each pointer step; 0 when nobody can see it. */
  pointerLeadMs(): number
}

// Why: a sidecar that is still starting has not given the helper the batch a stop is meant for.
const STOP_RETRY_MS = 50
const STOP_RETRIES = 40

type AdmittedRun = { stopped: boolean; inHelper: boolean }

let oversight: ComputerBatchOversight | null = null
// Kept from the moment a batch is accepted, so a stop is not lost before the helper has it.
const admitted = new Map<string, AdmittedRun>()
let lastBatch: Promise<unknown> = Promise.resolve()

export function setComputerBatchOversight(next: ComputerBatchOversight | null): void {
  oversight = next
}

/** Stops a batch wherever it is: queued, waiting for the user's answer, or in the helper. */
export async function stopComputerBatchRun(
  runId: string | undefined,
  stopInHelper: () => Promise<boolean>
): Promise<boolean> {
  const runs = [...admitted]
    .filter(([id]) => runId === undefined || id === runId)
    .map(([, run]) => run)
  for (const run of runs) {
    run.stopped = true
  }
  const answeredNo = oversight?.cancelApproval(runId) ?? false
  // A run that is not in the helper yet never gets there once it is marked.
  const heldBack = runs.some((run) => !run.inHelper)
  let stopped = await stopInHelper()
  for (
    let tries = 0;
    !stopped && tries < STOP_RETRIES && runs.some((run) => run.inHelper);
    tries++
  ) {
    await new Promise((resolve) => setTimeout(resolve, STOP_RETRY_MS))
    stopped = await stopInHelper()
  }
  return stopped || answeredNo || heldBack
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

function stoppedBeforeStart(runId: string): ComputerBatchResult {
  return {
    runId,
    results: [],
    stoppedAt: 0,
    interrupted: 'user_stop',
    stateNote: 'The batch was stopped before any step ran.',
    timings: { stepMs: [], settleMs: 0, observeMs: 0, settled: true, helperMs: 0, transportMs: 0 }
  }
}

/** Runs a batch with the user's approved apps, asking once per new app, and reports its progress. */
export function runOverseenComputerBatch(
  request: ComputerBatchRequest,
  run: (batch: ComputerBatchRun) => Promise<ComputerBatchResult>
): Promise<ComputerBatchResult> {
  const runId = request.runId ?? randomUUID()
  const admission: AdmittedRun = { stopped: false, inHelper: false }
  admitted.set(runId, admission)
  // Why one at a time: the overlay, its Stop button and the approval question belong to a single batch.
  const result = lastBatch.then(() => overseeComputerBatch({ ...request, runId }, admission, run))
  lastBatch = result.then(
    () => undefined,
    () => undefined
  )
  return result.finally(() => {
    if (admitted.get(runId) === admission) {
      admitted.delete(runId)
    }
  })
}

async function overseeComputerBatch(
  request: ComputerBatchRequest & { runId: string },
  admission: AdmittedRun,
  run: (batch: ComputerBatchRun) => Promise<ComputerBatchResult>
): Promise<ComputerBatchResult> {
  const { runId } = request
  if (admission.stopped) {
    return stoppedBeforeStart(runId)
  }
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
      // No watcher means nobody could have approved anything.
      const approvedApps = (await watcher?.approvedApps()) ?? []
      if (admission.stopped) {
        return (result = stoppedBeforeStart(runId))
      }
      admission.inHelper = true
      try {
        result = await run({
          ...request,
          approvedApps,
          events: watcher !== null,
          pointerLeadMs: watcher?.pointerLeadMs() ?? 0
        })
      } finally {
        admission.inHelper = false
      }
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
      if (asked >= COMPUTER_BATCH_MAX_APPROVALS || !(await watcher.askApproval(runId, app))) {
        return notApproved(result, 'the user was asked and did not approve it.')
      }
    }
  } finally {
    stopListening()
    watcher?.end(runId, result)
  }
}
