import type { StructuredAgentSessionHostDeps as HostDeps } from '../host/structured-agent-session-host-types'
import type {
  HostUnresponsiveCut,
  UnresponsiveCutTarget
} from '../../agent-session-journal/journal-sql-unresponsive-cut'
import type { AgentSessionRecordStore } from '../../../runtime/agent-session/records/agent-session-record-store'
import type { sendStructuredAgentSessionTurn } from '../operations/structured-agent-session-host-mutations'
import type { UsageLimitCutReads } from './structured-agent-session-usage-limit-cold-cuts'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentId } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import type { MigratedUsageLimitCutRead } from './structured-agent-session-usage-limit-chain'

export type UsageLimitContinueDeps = UsageLimitCutReads & {
  /** Read-only cold lookup that never promotes legacy conversions; used by background cleanup. */
  readMigratedSavedCut?: (
    id: string,
    options?: { signal?: AbortSignal }
  ) => Promise<MigratedUsageLimitCutRead>
  host: Pick<
    HostDeps,
    | 'usageLimitAutoContinue'
    | 'usageLimitProviderFallback'
    | 'logger'
    | 'launchAccountHome'
    | 'ephemeralSession'
  > & {
    store: Pick<
      AgentSessionRecordStore,
      | 'listVisibleSessionIds'
      | 'getRecord'
      | 'hostId'
      | 'isSessionTabVisible'
      | 'listBackgroundSessionIds'
      | 'isSessionInBackground'
      | 'cancelUsageLimitContinue'
      | 'clearUsageLimitContinueCancel'
    > &
      Partial<Pick<AgentSessionRecordStore, 'replaceSessionOptions'>>
  }
  serialize: <T>(id: string, run: () => Promise<T>) => Promise<T>
  /** Whether the chat's live agent ran the turn at `fence` and still has open work. A wake-up owed
   *  for a settled task does not count: an agent that never runs it would hold the chat until the
   *  old account resets, while a send to it ends that debt in one turn. */
  agentHasOpenWork?: (id: string, fence: number) => Promise<boolean>
  send: (
    params: Parameters<typeof sendStructuredAgentSessionTurn>[2]
  ) => ReturnType<typeof sendStructuredAgentSessionTurn>
  publish: (id: string) => void
  /** The loaded chat's latest turn its agent could not run, crashed in, or lost to a busy provider;
   *  or the `target` send it never took, or the turn Orca stopped as hung. */
  readUnresponsiveCut?: (
    id: string,
    target?: UnresponsiveCutTarget
  ) => Promise<HostUnresponsiveCut | null>
  /** Whether the host can move the chat to `agent`; absent counts every agent as one it can. */
  canSwitchTo?: (record: AgentSessionRecord, agent: StructuredAgentId) => boolean
  /** Runs after the automatic continue `continueId` was accepted; never rejects. */
  resumeStoppedGoal?: (id: string, continueId: string) => Promise<void>
  /** True while the chat is starting or running a turn; when set, caps the chats a sweep restarts. */
  agentBusy?: (id: string) => boolean
  /** True when the session already owns a live provider child (so continuing spawns no new process). */
  hasLiveAgent?: (id: string) => boolean
  now: () => number
}
