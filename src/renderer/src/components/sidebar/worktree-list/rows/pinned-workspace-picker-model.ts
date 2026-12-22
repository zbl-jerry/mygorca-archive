import type { WorktreeOccurrencePlan } from '../../../../../../shared/sidebar-list/lineage/worktree-occurrence-plan'
import { PINNED_GROUP_KEY } from '../../../../../../shared/sidebar-list/sections/group-keys'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import type { Worktree } from '../../../../../../shared/worktree/types'
import {
  getWorktreeExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'

export type PinnedWorkspaceCandidate = {
  key: string
  worktree: Worktree
  executionHostId: ExecutionHostId
  repo: Repo | undefined
}

/** Pinned section members, including folder workspaces and descendants that follow a pinned ancestor. */
export function getPinnedWorkspaceCandidates(args: {
  occurrencePlan: WorktreeOccurrencePlan<Worktree>
  repoMap: ReadonlyMap<string, Repo>
  defaultHostId: ExecutionHostId
}): PinnedWorkspaceCandidate[] {
  const occurrences = args.occurrencePlan.bySection.get(PINNED_GROUP_KEY) ?? []
  const candidates: PinnedWorkspaceCandidate[] = []
  const seen = new Set<string>()
  for (const occurrence of occurrences) {
    const worktree = occurrence.row
    const repo = args.repoMap.get(worktree.repoId)
    const executionHostId = getWorktreeExecutionHostId(worktree, repo, args.defaultHostId)
    const key = `${executionHostId}|${worktree.id}`
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    candidates.push({ key, worktree, executionHostId, repo })
  }
  return candidates
}
