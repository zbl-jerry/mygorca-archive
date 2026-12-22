import { backgroundWaitReportDeps } from './worker-background-wait-rows'
import {
  ChatWorkerUsageLimitStalls,
  type UsageLimitStallTimers
} from './chat-worker-usage-limit-stall'
import type { WorkerTurnStopReportDeps } from './worker-turn-stop-report'
import type { OrcaRuntimeService } from '../../../orca-runtime'
import { workerAgentFallbackHandOff } from './worker-agent-fallback-handoff'

/** The report deps this host adds: background waits read from its status rows, its timers for
 *  held workers' usage-limit stalls, and moving a worker on to its fallback agents. */
export function hostWorkerTurnStopDeps(
  deps: () => WorkerTurnStopReportDeps,
  /** The runtime these deps report for; only ever an OrcaRuntimeService. */
  runtime: object
): Pick<
  WorkerTurnStopReportDeps,
  'chatWaitsOnBackground' | 'backgroundStopRequestedSince' | 'usageLimitStall' | 'agentFallback'
> {
  return {
    ...backgroundWaitReportDeps(),
    usageLimitStall: usageLimitStallTimers(deps),
    agentFallback: (...args) =>
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the runtime's abstract bases are only ever instantiated as OrcaRuntimeService, their sole concrete subclass.
      workerAgentFallbackHandOff(runtime as OrcaRuntimeService)(...args)
  }
}

function unrefTimer(run: () => unknown, delayMs: number): { cancel: () => void } {
  const timer = setTimeout(run, delayMs)
  timer.unref?.()
  return { cancel: () => clearTimeout(timer) }
}

/** This process's stall timers; `deps` is read once, at the first arm. */
export function usageLimitStallTimers(deps: () => WorkerTurnStopReportDeps): UsageLimitStallTimers {
  const startedAt = Date.now()
  let stalls: ChatWorkerUsageLimitStalls | undefined
  const get = () =>
    (stalls ??= new ChatWorkerUsageLimitStalls({
      ...deps(),
      setTimer: unrefTimer,
      now: Date.now,
      startedAt
    }))
  return {
    arm: (dispatchId) => get().arm(dispatchId),
    reported: (dispatchId, facts) => {
      if (facts?.orcaContinues === true) {
        get().arm(dispatchId)
      }
    },
    release: (dispatchId) => stalls?.release(dispatchId),
    retire: (dispatchId) => stalls?.retire(dispatchId),
    rescanLater: () => get().rescanLater(),
    dispose: () => stalls?.dispose()
  }
}
