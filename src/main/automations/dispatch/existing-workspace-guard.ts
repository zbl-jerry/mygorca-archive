import { access } from 'node:fs/promises'
import * as path from 'node:path'
import { runKeyedSerializedOperation } from '../../../shared/concurrency/keyed-serialized-operations'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId
} from '../../../shared/execution-host/execution-host'
import { normalizeRuntimePathForComparison } from '../../../shared/file-access/cross-platform-path'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { AutomationRun } from '../../../shared/automations/history/automation-run'
import type { AutomationRunFailure } from '../../../shared/automations/history/automation-run-failure-copy'
import { splitWorktreeIdForFilesystem } from '../../../shared/worktree/id'
import {
  normalizeWorkspaceSessionKeyToWorkspaceId,
  parseWorkspaceKey
} from '../../../shared/workspace/identity/workspace-scope'
import { resolveGitDir } from '../../git/source-control/resolve-git-dir'
import { waitForIndexLockRelease } from '../../git/source-control/status/status-index-lock-wait'
import type { Store } from '../../persistence/loading-store/store'
import { getLocalProjectWorktreeGitOptions } from '../../workspaces/execution-host/project-runtime-git-options'
import type { AutomationRunTargetResult } from '../ownership/run-target-resolution'

const WORKSPACE_BUSY_ERROR =
  'Another automation run is already active in this workspace, so Orca skipped this run.'
const GIT_INDEX_LOCKED_ERROR =
  'Git index lock (.git/index.lock) is present in this workspace, so Orca skipped this run. Remove the stale lock file if no Git command is running.'

type GuardStore = Pick<
  Store,
  'getFolderWorkspaces' | 'getRepo' | 'listAutomationRuns' | 'listAutomations'
>

const workspaceLanesByStore = new WeakMap<Store, Map<string, Promise<void>>>()

function resolveExistingWorkspacePath(
  store: Pick<Store, 'getFolderWorkspaces'>,
  workspaceId: string
): string | null {
  const bare = normalizeWorkspaceSessionKeyToWorkspaceId(workspaceId)
  const scope = parseWorkspaceKey(bare)
  if (scope?.type === 'folder') {
    return (
      store.getFolderWorkspaces().find((entry) => entry.id === scope.folderWorkspaceId)
        ?.folderPath ?? null
    )
  }
  return splitWorktreeIdForFilesystem(bare)?.worktreePath ?? null
}

function checkoutKeyForWorkspace(
  store: Pick<Store, 'getFolderWorkspaces'>,
  hostId: string,
  workspaceId: string
): string {
  const bare = normalizeWorkspaceSessionKeyToWorkspaceId(workspaceId)
  const scope = parseWorkspaceKey(bare)
  if (scope?.type === 'folder') {
    const folderPath = resolveExistingWorkspacePath(store, bare)
    return folderPath
      ? `folder:${hostId}:${normalizeRuntimePathForComparison(folderPath)}`
      : `folder:${hostId}:${scope.folderWorkspaceId}`
  }
  const parsed = splitWorktreeIdForFilesystem(bare)
  if (parsed) {
    return `worktree:${hostId}:${parsed.repoId}::${normalizeRuntimePathForComparison(parsed.worktreePath)}`
  }
  return `raw:${hostId}:${bare}`
}

export function existingWorkspaceCheckoutKey(
  store: Pick<Store, 'getFolderWorkspaces'>,
  automation: Pick<Automation, 'workspaceMode' | 'workspaceId'>,
  target: AutomationRunTargetResult
): string | null {
  if (automation.workspaceMode !== 'existing' || !automation.workspaceId || !target.ok) {
    return null
  }
  if (!('repo' in target)) {
    return null
  }
  return checkoutKeyForWorkspace(store, getRepoExecutionHostId(target.repo), automation.workspaceId)
}

export function runInExistingWorkspaceLane<T>(
  store: Store,
  automation: Pick<Automation, 'workspaceMode' | 'workspaceId'>,
  target: AutomationRunTargetResult,
  operation: () => Promise<T>
): Promise<T> {
  const key = existingWorkspaceCheckoutKey(store, automation, target)
  if (!key) {
    return operation()
  }
  let lanes = workspaceLanesByStore.get(store)
  if (!lanes) {
    lanes = new Map()
    workspaceLanesByStore.set(store, lanes)
  }
  return runKeyedSerializedOperation(lanes, key, operation)
}

function resolveOtherRunHostId(
  store: GuardStore,
  other: AutomationRun,
  automationsById: ReadonlyMap<string, Automation>
): string {
  const otherAutomation = automationsById.get(other.automationId)
  const repoId = other.workspaceId
    ? (splitWorktreeIdForFilesystem(other.workspaceId)?.repoId ?? otherAutomation?.projectId)
    : otherAutomation?.projectId
  const repo = repoId ? store.getRepo(repoId) : undefined
  return repo ? getRepoExecutionHostId(repo) : LOCAL_EXECUTION_HOST_ID
}

function inspectActiveExistingWorkspaceRun(
  store: GuardStore,
  automation: Automation,
  run: Pick<AutomationRun, 'id'>,
  target: AutomationRunTargetResult
): { blocking: AutomationRun | null; queuedSameChat: boolean } {
  const checkoutKey = existingWorkspaceCheckoutKey(store, automation, target)
  if (!checkoutKey) {
    return { blocking: null, queuedSameChat: false }
  }
  const automationsById = new Map(store.listAutomations().map((entry) => [entry.id, entry]))
  let queuedSameChat = false
  for (const other of store.listAutomationRuns()) {
    if (other.id === run.id || !other.workspaceId) {
      continue
    }
    if (other.status !== 'dispatching' && other.status !== 'dispatched') {
      continue
    }
    // Same-automation chat reuse queues turns inside one chat session rather than overlapping edits.
    const sameAutomationChat =
      automation.surface === 'chat' &&
      automation.reuseSession &&
      other.automationId === automation.id &&
      other.status === 'dispatched' &&
      other.sessionKind === 'chat' &&
      Boolean(other.chatSessionId)
    const otherHostId = resolveOtherRunHostId(store, other, automationsById)
    if (checkoutKeyForWorkspace(store, otherHostId, other.workspaceId) !== checkoutKey) {
      continue
    }
    if (sameAutomationChat) {
      queuedSameChat = true
      continue
    }
    return { blocking: other, queuedSameChat }
  }
  return { blocking: null, queuedSameChat }
}

async function lockExists(lockPath: string): Promise<boolean> {
  try {
    await access(lockPath)
    return true
  } catch {
    return false
  }
}

export async function hasPersistentGitIndexLock(
  store: Store,
  automation: Automation,
  target: AutomationRunTargetResult
): Promise<boolean> {
  if (
    automation.workspaceMode !== 'existing' ||
    !automation.workspaceId ||
    !target.ok ||
    !('repo' in target)
  ) {
    return false
  }
  if (
    automation.executionTargetType === 'ssh' ||
    Boolean(target.repo.connectionId) ||
    parseExecutionHostId(getRepoExecutionHostId(target.repo))?.kind === 'runtime'
  ) {
    return false
  }
  const worktreePath = resolveExistingWorkspacePath(store, automation.workspaceId)
  if (!worktreePath) {
    return false
  }
  let wslDistro: string | undefined
  try {
    wslDistro = getLocalProjectWorktreeGitOptions(store, target.repo).wslDistro
  } catch {
    // Same fallback as describeStoppedWslDistroRefusal when runtime lookup needs repair.
  }
  const lockPath = path.join(await resolveGitDir(worktreePath, { wslDistro }), 'index.lock')
  if (!(await lockExists(lockPath))) {
    return false
  }
  await waitForIndexLockRelease(worktreePath, { wslDistro })
  return lockExists(lockPath)
}

export async function describeExistingWorkspaceGuardRefusal(
  store: Store,
  automation: Automation,
  run: Pick<AutomationRun, 'id'>,
  target: AutomationRunTargetResult
): Promise<AutomationRunFailure | null> {
  const active = inspectActiveExistingWorkspaceRun(store, automation, run, target)
  if (active.blocking) {
    return { error: WORKSPACE_BUSY_ERROR }
  }
  if (active.queuedSameChat) {
    return null
  }
  if (await hasPersistentGitIndexLock(store, automation, target)) {
    return { error: GIT_INDEX_LOCKED_ERROR }
  }
  return null
}
