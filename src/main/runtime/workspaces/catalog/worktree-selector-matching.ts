import { worktreeIdentityKey } from '../../../../shared/worktree/id'
import {
  type ResolvedWorktree,
  branchSelectorMatches,
  runtimePathsEqual
} from './runtime-worktree-path-identity'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { isFolderRepo } from '../../../../shared/repository/repo-kind'
import type { RuntimeStore } from '../../construction/runtime-store-contract'
import type { ScopedWorktreeReads } from './scoped-worktree-row-resolution'
import { resolveSshWorktreeIdFallback } from './resolved-worktree-row'
import { resolveWorktreeHostRouting } from './worktree-launch-host-repo'
import { createRepoRowExecutionHostLookup } from '../../../../shared/execution-host/worktree-execution-host-resolution'
import { storedNameMatcher } from '../../../../shared/text/typed-name-normalization'
import { worktreeMetaIdentityKey } from '../../../../shared/worktree/identity'

/** Every repo-backed row the selector names; duplicate registrations of one checkout count once. */
export function matchWorktreeCandidates(
  store: RuntimeStore | null,
  selector: string,
  worktrees: ResolvedWorktree[],
  explicitWorktreeId: string | null,
  requiredHostId?: ExecutionHostId,
  reads?: ScopedWorktreeReads
): ResolvedWorktree[] {
  let candidates: ResolvedWorktree[]

  if (selector === 'active') {
    return []
  }

  if (selector.startsWith('identity:')) {
    const identityKey = selector.slice('identity:'.length)
    // Folder rows, and rows whose metadata lacked a stamped host, carry no identity; derive it as the reference catalog does
    candidates = worktrees.filter(
      (worktree) =>
        (worktree.identity?.key ?? worktreeMetaIdentityKey(worktree.id, worktree)) === identityKey
    )
  } else if (selector.startsWith('id:')) {
    const worktreeId = explicitWorktreeId ?? selector.slice(3)
    candidates = worktrees.filter((worktree) => worktree.id === worktreeId)
    if (candidates.length === 0) {
      const comparisonKey = worktreeIdentityKey(worktreeId)
      candidates = worktrees.filter((w) => worktreeIdentityKey(w.id) === comparisonKey)
    }
    if (candidates.length === 0) {
      candidates = resolveSshWorktreeIdFallback(store, worktreeId, requiredHostId, reads)
    }
  } else if (selector.startsWith('path:')) {
    candidates = worktrees.filter((worktree) => runtimePathsEqual(worktree.path, selector.slice(5)))
    if (candidates.length > 1) {
      const repos = store?.getRepos() ?? []
      const lookup = createRepoRowExecutionHostLookup(repos)
      const routes = candidates.map((worktree) =>
        resolveWorktreeHostRouting(repos, worktree, lookup)
      )
      const hostIds = new Set(
        routes.flatMap((route) => (route.kind === 'resolved' ? [route.hostId] : []))
      )
      // Why: duplicate registrations on one host describe one checkout; identical paths on different
      // hosts, or separate folder-project sessions at one path, do not.
      if (
        routes.every(
          (route) => route.kind === 'resolved' && !(route.repo && isFolderRepo(route.repo))
        ) &&
        hostIds.size === 1
      ) {
        candidates = [candidates[0]]
      }
    }
  } else if (selector.startsWith('branch:')) {
    const branchSelector = selector.slice(7)
    candidates = worktrees.filter((worktree) =>
      branchSelectorMatches(worktree.branch, branchSelector)
    )
  } else if (selector.startsWith('name:')) {
    // Case-sensitive (Unicode form aside) so duplicate names hit the same ambiguity path as other selectors.
    const matchesName = storedNameMatcher(selector.slice(5))
    candidates = worktrees.filter((worktree) => matchesName(worktree.displayName))
  } else if (selector.startsWith('issue:')) {
    candidates = worktrees.filter(
      (worktree) =>
        worktree.linkedIssue !== null && String(worktree.linkedIssue) === selector.slice(6)
    )
  } else {
    candidates = worktrees.filter(
      (worktree) =>
        worktree.id === selector ||
        runtimePathsEqual(worktree.path, selector) ||
        branchSelectorMatches(worktree.branch, selector)
    )
  }
  return candidates
}
