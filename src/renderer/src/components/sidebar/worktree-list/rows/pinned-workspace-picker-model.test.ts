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
  kind: 'folder'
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
const unstampedLocalWorktree = makeWorktree({
  id: 'shared::/legacy-local',
  repoId: 'shared',
  isPinned: true
})
const plan: WorktreeOccurrencePlan<Worktree> = {
  bySection: new Map([
    [
      PINNED_GROUP_KEY,
      [localWorktree, remoteWorktree, unstampedLocalWorktree].map((worktree) => ({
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
      ['ssh:box', 'git'],
      ['local', 'folder']
    ])
  })

  it('keeps an unqualified row on the local owner when the default host is remote', () => {
    const candidates = getPinnedWorkspaceCandidates({
      occurrencePlan: plan,
      repoMap: new Map([[remoteRepo.id, remoteRepo]]),
      repos: [localRepo, remoteRepo],
      defaultHostId: 'ssh:box'
    })
    const unstamped = candidates.find(
      (candidate) => candidate.worktree.id === unstampedLocalWorktree.id
    )
    expect(unstamped?.executionHostId).toBe('local')
    expect(unstamped?.repo?.kind).toBe('folder')
  })

  it('does not fall back to another host registration for a stamped row', () => {
    const candidates = getPinnedWorkspaceCandidates({
      occurrencePlan: plan,
      repoMap: new Map([[localRepo.id, localRepo]]),
      repos: [localRepo],
      defaultHostId: 'local'
    })
    const remote = candidates.find((candidate) => candidate.worktree.id === remoteWorktree.id)
    expect(remote?.executionHostId).toBe('ssh:box')
    expect(remote?.repo).toBeUndefined()
  })
})
