import { access } from 'node:fs/promises'
import * as path from 'node:path'
import {
  getRepoExecutionHostId,
  parseExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type { Automation } from '../../../shared/automations/automation-definition'
import {
  automationRunFailure,
  type AutomationRunFailure
} from '../../../shared/automations/history/automation-run-failure-copy'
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

async function lockExists(lockPath: string): Promise<boolean> {
  try {
    await access(lockPath)
    return true
  } catch {
    return false
  }
}

export async function describeExistingWorkspaceIndexLockRefusal(
  store: Store,
  automation: Automation,
  target: AutomationRunTargetResult
): Promise<AutomationRunFailure | null> {
  if (
    automation.workspaceMode !== 'existing' ||
    !automation.workspaceId ||
    !target.ok ||
    !('repo' in target)
  ) {
    return null
  }
  if (
    automation.executionTargetType === 'ssh' ||
    Boolean(target.repo.connectionId) ||
    parseExecutionHostId(getRepoExecutionHostId(target.repo))?.kind === 'runtime'
  ) {
    return null
  }
  const worktreePath = resolveExistingWorkspacePath(store, automation.workspaceId)
  if (!worktreePath) {
    return null
  }
  let wslDistro: string | undefined
  try {
    wslDistro = getLocalProjectWorktreeGitOptions(store, target.repo).wslDistro
  } catch {
    // Same fallback as describeStoppedWslDistroRefusal when runtime lookup needs repair.
  }
  const lockPath = path.join(await resolveGitDir(worktreePath, { wslDistro }), 'index.lock')
  if (!(await lockExists(lockPath))) {
    return null
  }
  await waitForIndexLockRelease(worktreePath, { wslDistro })
  return (await lockExists(lockPath)) ? automationRunFailure('gitIndexLocked') : null
}
