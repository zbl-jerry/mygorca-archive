import { describe, expect, it } from 'vitest'
import type { VirtualItem } from '@tanstack/react-virtual'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import type { RenderRow } from '../listing/render-row'
import { PINNED_GROUP_KEY } from '../../../../../../shared/sidebar-list/sections/group-keys'
import {
  extractWorktreeVirtualRowIndexes,
  getActiveStickyIndexesForScroll,
  getStickyHeaderIndexes,
  getStickyHeaderRowProps,
  getStickyHeaderTopOffset
} from './virtual-rows'

function hostRow(hostId: ExecutionHostId): RenderRow {
  return {
    type: 'host-header',
    key: `host:${hostId}`,
    hostId,
    kind: hostId === 'local' ? 'local' : 'ssh',
    label: hostId,
    detail: '',
    health: 'available',
    collapsed: false,
    count: 1
  }
}

function groupRow(key: string): RenderRow {
  return { type: 'header', key, label: key, count: 1, icon: { kind: 'project' } }
}

function pinnedRow(): RenderRow {
  return {
    type: 'header',
    key: PINNED_GROUP_KEY,
    label: 'Pinned',
    count: 1,
    icon: { kind: 'pinned' }
  }
}

function virtualItem(index: number, start: number, size: number): VirtualItem {
  return { key: index, index, start, end: start + size, size, lane: 0 }
}

describe('getActiveStickyIndexesForScroll', () => {
  // Host A [0], group under A [1], host B [2] at 600.
  const rows = [hostRow('ssh:build'), groupRow('repo'), hostRow('local')]
  const virtualItems = [virtualItem(0, 0, 42), virtualItem(1, 46, 34), virtualItem(2, 600, 46)]

  it('pushes the pinned host and its group out as the next host reaches them', () => {
    const active = getActiveStickyIndexesForScroll({
      rows,
      rangeStartIndex: 1,
      scrollOffset: 590,
      stickyHeaderIndexes: getStickyHeaderIndexes(rows),
      virtualItems
    })

    expect(active).toEqual({
      pinnedIndex: null,
      hostIndex: 0,
      groupIndex: 1,
      hostPush: { start: 564, end: 600 },
      groupPush: { start: 536, end: 600 }
    })
  })

  it('pushes a global group above the first host out as that host arrives', () => {
    const globalRows = [groupRow('empty'), hostRow('ssh:build')]
    expect(
      getActiveStickyIndexesForScroll({
        rows: globalRows,
        rangeStartIndex: 0,
        scrollOffset: 290,
        stickyHeaderIndexes: getStickyHeaderIndexes(globalRows),
        virtualItems: [virtualItem(0, 0, 34), virtualItem(1, 300, 46)]
      })
    ).toEqual({
      pinnedIndex: null,
      hostIndex: null,
      groupIndex: 0,
      hostPush: null,
      groupPush: { start: 272, end: 300 }
    })
  })

  it('pushes only for an incoming host, not an incoming group or an unmounted host', () => {
    // Host A [0], groups [1] and [2] under A, host B [3] at 600.
    const hostGroupRows = [hostRow('ssh:build'), groupRow('a'), groupRow('b'), hostRow('local')]
    const items = [
      virtualItem(0, 0, 42),
      virtualItem(1, 46, 34),
      virtualItem(2, 300, 34),
      virtualItem(3, 600, 46)
    ]
    const resolve = (scrollOffset: number, mounted: VirtualItem[]) =>
      getActiveStickyIndexesForScroll({
        rows: hostGroupRows,
        rangeStartIndex: 1,
        scrollOffset,
        stickyHeaderIndexes: getStickyHeaderIndexes(hostGroupRows),
        virtualItems: mounted
      })

    expect(resolve(250, items)).toMatchObject({ groupIndex: 1, groupPush: null })
    expect(resolve(590, items.slice(0, 3)).hostPush).toBeNull()

    const groupRows = [groupRow('a'), groupRow('b')]
    expect(
      getActiveStickyIndexesForScroll({
        rows: groupRows,
        rangeStartIndex: 0,
        scrollOffset: 290,
        stickyHeaderIndexes: getStickyHeaderIndexes(groupRows),
        virtualItems: [virtualItem(0, 0, 34), virtualItem(1, 300, 34)]
      })
    ).toMatchObject({ groupIndex: 0, groupPush: null })
  })

  it('keeps the pinned header at the top while groups pin below it', () => {
    const rows = [pinnedRow(), groupRow('a')]
    const items = [virtualItem(0, 0, 28), virtualItem(1, 300, 34)]
    const stickyHeaderIndexes = getStickyHeaderIndexes(rows)
    const atTop = getActiveStickyIndexesForScroll({
      rows,
      rangeStartIndex: 0,
      scrollOffset: 0,
      stickyHeaderIndexes,
      virtualItems: items
    })
    expect(atTop).toEqual({
      pinnedIndex: 0,
      hostIndex: null,
      groupIndex: null,
      hostPush: null,
      groupPush: null
    })

    const atGroupSlot = getActiveStickyIndexesForScroll({
      rows,
      rangeStartIndex: 0,
      scrollOffset: 272,
      stickyHeaderIndexes,
      virtualItems: items
    })
    expect(atGroupSlot).toMatchObject({ pinnedIndex: 0, hostIndex: null, groupIndex: 1 })
  })

  it('activates a host-scoped pinned copy only when its flow position reaches the top', () => {
    const rows = [hostRow('ssh:build'), pinnedRow(), hostRow('local'), pinnedRow()]
    const stickyHeaderIndexes = getStickyHeaderIndexes(rows)
    const items = [
      virtualItem(0, 0, 42),
      virtualItem(1, 42, 28),
      virtualItem(2, 600, 42),
      virtualItem(3, 642, 28)
    ]

    expect(
      getActiveStickyIndexesForScroll({
        rows,
        rangeStartIndex: 0,
        scrollOffset: 0,
        stickyHeaderIndexes,
        virtualItems: items
      })
    ).toEqual({
      pinnedIndex: null,
      hostIndex: 0,
      groupIndex: null,
      hostPush: { start: 564, end: 600 },
      groupPush: null
    })

    expect(
      getActiveStickyIndexesForScroll({
        rows,
        rangeStartIndex: 1,
        scrollOffset: 42,
        stickyHeaderIndexes,
        virtualItems: items
      })
    ).toEqual({
      pinnedIndex: 1,
      hostIndex: 0,
      groupIndex: null,
      hostPush: { start: 536, end: 572 },
      groupPush: null
    })

    // The outgoing pinned copy stays pinned until the next of-host copy reaches its slot.
    expect(
      getActiveStickyIndexesForScroll({
        rows,
        rangeStartIndex: 2,
        scrollOffset: 590,
        stickyHeaderIndexes,
        virtualItems: items
      })
    ).toMatchObject({ pinnedIndex: 1, hostIndex: 2, hostPush: null })

    expect(
      getActiveStickyIndexesForScroll({
        rows,
        rangeStartIndex: 3,
        scrollOffset: 642,
        stickyHeaderIndexes,
        virtualItems: items
      })
    ).toMatchObject({ pinnedIndex: 3, hostIndex: 2, hostPush: null })
  })

  it('pushes host and group under a pinned tier before the next host takes its slot', () => {
    const rows = [hostRow('ssh:build'), pinnedRow(), groupRow('a'), hostRow('local')]
    const items = [
      virtualItem(0, 0, 42),
      virtualItem(1, 42, 28),
      virtualItem(2, 80, 34),
      virtualItem(3, 600, 42)
    ]
    expect(
      getActiveStickyIndexesForScroll({
        rows,
        rangeStartIndex: 2,
        scrollOffset: 560,
        stickyHeaderIndexes: getStickyHeaderIndexes(rows),
        virtualItems: items
      })
    ).toEqual({
      pinnedIndex: 1,
      hostIndex: 0,
      groupIndex: 2,
      hostPush: { start: 536, end: 572 },
      groupPush: { start: 508, end: 572 }
    })
  })

  it('offsets each sticky tier below the pinned header', () => {
    expect(
      getStickyHeaderTopOffset({ tier: 'pinned', hasPinnedTier: true, hasHostTier: true })
    ).toBe(-1)
    expect(getStickyHeaderTopOffset({ tier: 'host', hasPinnedTier: true, hasHostTier: true })).toBe(
      27
    )
    expect(
      getStickyHeaderTopOffset({ tier: 'group', hasPinnedTier: true, hasHostTier: true })
    ).toBe(63)
    expect(
      getStickyHeaderTopOffset({ tier: 'group', hasPinnedTier: true, hasHostTier: false })
    ).toBe(27)
    expect(
      getStickyHeaderTopOffset({ tier: 'group', hasPinnedTier: false, hasHostTier: true })
    ).toBe(35)
  })
})

describe('extractWorktreeVirtualRowIndexes', () => {
  it('keeps the active pinned copy mounted even when later groups are pinned', () => {
    const rows = [pinnedRow(), groupRow('a'), groupRow('b')]
    const stickyHeaderIndexes = getStickyHeaderIndexes(rows)
    const indexes = extractWorktreeVirtualRowIndexes({
      range: { startIndex: 2, endIndex: 2, overscan: 0, count: rows.length },
      rows,
      stickyHeaderIndexes
    })
    expect(indexes).toEqual([0, 1, 2])
  })

  it('retains an earlier host-scoped pinned copy regardless of insertion order', () => {
    const rows = [hostRow('ssh:build'), pinnedRow(), groupRow('a'), groupRow('b')]
    const stickyHeaderIndexes = getStickyHeaderIndexes(rows)
    const indexes = extractWorktreeVirtualRowIndexes({
      range: { startIndex: 3, endIndex: 3, overscan: 0, count: rows.length },
      rows,
      stickyHeaderIndexes
    })
    expect(indexes).toEqual([0, 1, 2, 3])
  })
})

describe('getStickyHeaderRowProps', () => {
  it('positions unpinned rows and marks only a pinned row with a push range', () => {
    const item = { start: 120, size: 38 }
    const slot = { 'data-worktree-virtual-row-start': 120, 'data-worktree-virtual-row-size': 38 }
    expect(getStickyHeaderRowProps(item, false, { start: 1, end: 2 })).toEqual({
      ...slot,
      style: { transform: 'translateY(120px)' }
    })
    expect(getStickyHeaderRowProps(item, true, null)).toEqual(slot)
    expect(getStickyHeaderRowProps(item, true, { start: 564, end: 600 })).toEqual({
      ...slot,
      style: {
        '--worktree-sticky-push-range': '564px 600px',
        '--worktree-sticky-push': '-36px'
      },
      'data-worktree-sticky-push': ''
    })
  })
})
