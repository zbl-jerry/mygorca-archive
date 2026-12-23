import { describe, expect, it } from 'vitest'
import { makeWorktree } from '../../../../store/slices/worktrees/worktree.test-fixture'
import { filterWorktreeParentCandidates } from './worktree-parent-picker-filtering'

describe('filterWorktreeParentCandidates', () => {
  it('finds names macOS stored decomposed (NFD) from a composed (NFC) query', () => {
    const candidates = ['Café', '한글', 'other'].map((name, index) =>
      makeWorktree({
        id: `r${index}::${name}`,
        repoId: `r${index}`,
        path: `/Users/me/${name}`.normalize('NFD'),
        displayName: name.normalize('NFD')
      })
    )
    const ids = (query: string) =>
      filterWorktreeParentCandidates(candidates, query.normalize('NFC')).map((c) => c.repoId)

    expect(ids('café')).toEqual(['r0'])
    expect(ids('한글')).toEqual(['r1'])
    expect(ids('other')).toEqual(['r2'])
  })

  it('prefers a per-candidate repo name over the id-only repo map', () => {
    const candidate = makeWorktree({
      id: 'shared::/remote/shared',
      repoId: 'shared',
      displayName: 'Remote workspace',
      path: '/remote/shared'
    })
    const filtered = filterWorktreeParentCandidates(
      [candidate],
      'ZZZ',
      new Map([['shared', { displayName: 'AAA' }]]),
      () => 'ZZZ'
    )
    expect(filtered).toEqual([candidate])
  })
})
