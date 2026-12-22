import type { WorktreeOccurrencePlan } from '../../../../../../shared/sidebar-list/lineage/worktree-occurrence-plan'
import { PINNED_GROUP_KEY } from '../../../../../../shared/sidebar-list/sections/group-keys'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import type { Worktree } from '../../../../../../shared/worktree/types'
import {
  getRepoExecutionHostId,
  getWorktreeExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'

export type PinnedWorkspaceCandidate = {
  key: string
  worktree: Worktree
  executionHostId: ExecutionHostId
  repo: Repo | undefined
}

function resolveCandidateRepo(args: {
  worktree: Worktree
  repos: readonly Repo[]
  repoMap: ReadonlyMap<string, Repo>
  defaultHostId: ExecutionHostId
}): Repo | undefined {
  const { worktree, repos, repoMap, defaultHostId } = args
  const matching = repos.filter((repo) => repo.id === worktree.repoId)
  if (worktree.hostId) {
    const hostRepo = matching.find((repo) => getRepoExecutionHostId(repo) === worktree.hostId)
    if (hostRepo) {
      return hostRepo
    }
    const fallback = repoMap.get(worktree.repoId)
    return fallback && getRepoExecutionHostId(fallback) === worktree.hostId ? fallback : undefined
  }
  if (matching.length === 1) {
    return matching[0]
  }
  return (
    matching.find((repo) => getRepoExecutionHostId(repo) === defaultHostId) ??
    (matching.length === 0 ? repoMap.get(worktree.repoId) : undefined)
  )
}

/** Pinned section members, including folder workspaces and descendants that follow a pinned ancestor. */
export function getPinnedWorkspaceCandidates(args: {
  occurrencePlan: WorktreeOccurrencePlan<Worktree>
  repoMap: ReadonlyMap<string, Repo>
  repos: readonly Repo[]
  defaultHostId: ExecutionHostId
}): PinnedWorkspaceCandidate[] {
  const occurrences = args.occurrencePlan.bySection.get(PINNED_GROUP_KEY) ?? []
  const candidates: PinnedWorkspaceCandidate[] = []
  const seen = new Set<string>()
  for (const occurrence of occurrences) {
    const worktree = occurrence.row
    const repo = resolveCandidateRepo({
      worktree,
      repos: args.repos,
      repoMap: args.repoMap,
      defaultHostId: args.defaultHostId
    })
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
