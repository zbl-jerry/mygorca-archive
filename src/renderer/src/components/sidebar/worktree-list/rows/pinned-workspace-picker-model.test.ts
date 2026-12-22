import { describe, expect, it } from 'vitest'
import type { WorktreeOccurrencePlan } from '../../../../../../shared/sidebar-list/lineage/worktree-occurrence-plan'
import { PINNED_GROUP_KEY } from '../../../../../../shared/sidebar-list/sections/group-keys'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import type { Worktree } from '../../../../../../shared/worktree/types'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { getPinnedWorkspaceCandidates } from './pinned-workspace-picker-model'

const localRepo: Repo = {
  id: 'shared',
  path: '/local/shared',
  displayName: 'Local shared',
  badgeColor: '#6366f1',
  addedAt: 1,
  kind: 'folder',
  executionHostId: 'local'
}
const remoteRepo: Repo = {
  id: 'shared',
  path: '/remote/shared',
  displayName: 'Remote shared',
  badgeColor: '#10b981',
  addedAt: 2,
  kind: 'git',
  executionHostId: 'ssh:box'
}
const localWorktree = makeWorktree({
  id: 'shared::/local/shared',
  repoId: 'shared',
  hostId: 'local',
  isPinned: true
})
const remoteWorktree = makeWorktree({
  id: 'shared::/remote/shared',
  repoId: 'shared',
  hostId: 'ssh:box',
  isPinned: true
})
const plan: WorktreeOccurrencePlan<Worktree> = {
  bySection: new Map([
    [
      PINNED_GROUP_KEY,
      [localWorktree, remoteWorktree].map((worktree) => ({
        key: `${PINNED_GROUP_KEY}:${worktree.hostId}`,
        row: worktree,
        sectionKey: PINNED_GROUP_KEY,
        placement: 'pinned' as const,
        sectionPath: { key: PINNED_GROUP_KEY },
        depth: 0,
        childCount: 0,
        isLastChild: true,
        showProjectName: false
      }))
    ]
  ]),
  preferredByIdentity: new Map()
}

describe('getPinnedWorkspaceCandidates', () => {
  it('resolves the repo kind from each candidate host instead of the id-only map', () => {
    const candidates = getPinnedWorkspaceCandidates({
      occurrencePlan: plan,
      repoMap: new Map([[localRepo.id, localRepo]]),
      repos: [localRepo, remoteRepo],
      defaultHostId: 'local'
    })
    expect(
      candidates.map((candidate) => [candidate.executionHostId, candidate.repo?.kind])
    ).toEqual([
      ['local', 'folder'],
      ['ssh:box', 'git']
    ])
  })
})
