import { readTerminalStartFailure } from '../../../../../../../../shared/terminal/pty/lifecycle/terminal-start-failure'
import type { RuntimeTerminalWait } from '../../../../../../../../shared/terminal/runtime/runtime-terminal-contracts'
import {
  reportNeverReadyWorkerStart,
  readWorkerStartScreen
} from '../../../../../../orchestration/workers/turn-stops/awaiting-worker-start-report'
import { workerAgentFallbackHandOff } from '../../../../../../orchestration/workers/turn-stops/worker-agent-fallback-handoff'
import { WORKER_AWAITING_AGENT_STAGE } from '../../../../../../orchestration/db/worker-dispatch/worker-awaiting-agent-stage'
import { LaunchedAgentExitedError } from '../../../../../../terminal/wait/launched-agent-exit-watch'
import type { AwaitingWorkerStart } from './worker-start-background-readiness'

/** The agent's process ended before it was ready: its launch command returned to the shell, its PTY
 *  died, or the wait saw the terminal exit. A slow agent that is still running is none of these. */
export function agentExitedBeforeReady(
  outcome:
    | { wait: Pick<RuntimeTerminalWait, 'satisfied' | 'status' | 'blockedReason'> }
    | { error: unknown }
): boolean {
  if ('wait' in outcome) {
    return (
      !outcome.wait.satisfied && !outcome.wait.blockedReason && outcome.wait.status === 'exited'
    )
  }
  return (
    outcome.error instanceof LaunchedAgentExitedError ||
    readTerminalStartFailure(outcome.error) !== undefined
  )
}

/** The start fails once with what its screen shows; the terminal stays for a look. `unresponsive`:
 *  no screen only a person answers holds the agent, so the worker moves to its next fallback agent. */
export async function failNeverReady(
  start: AwaitingWorkerStart,
  unresponsive: boolean,
  why: string
): Promise<void> {
  const { runtime, db, dispatchId, terminalHandle } = start
  const screen = await readWorkerStartScreen(runtime, terminalHandle)
  const worker = db.getWorkerDispatch(dispatchId)
  if (worker?.state !== 'starting' || worker.stage !== WORKER_AWAITING_AGENT_STAGE) {
    return
  }
  // The terminal stays open, so worker-release must find it as this worker's to close it.
  try {
    start.bindTerminal()
  } catch (error) {
    console.warn('[orchestration] could not bind a never-ready worker terminal', dispatchId, error)
  }
  const failed = db.failWorkerStart(
    dispatchId,
    'agent_readiness',
    `${why}, so Orca never typed its brief.`
  )
  reportNeverReadyWorkerStart(
    db,
    failed,
    screen,
    (handle, type) => runtime.notifyMessageArrived(handle, type),
    unresponsive ? workerAgentFallbackHandOff(runtime) : undefined
  )
}

/** Whether the pane still shows a screen only a person can answer: one tail read, no waiter kept. */
export async function stillBlocked({
  runtime,
  terminalHandle
}: Pick<AwaitingWorkerStart, 'runtime' | 'terminalHandle'>): Promise<boolean> {
  const probe = await runtime
    .waitForTerminal(terminalHandle, { condition: 'tui-idle', launchReadiness: true, timeoutMs: 1 })
    .catch(() => null)
  return probe?.satisfied === false && probe.blockedReason !== undefined
}
