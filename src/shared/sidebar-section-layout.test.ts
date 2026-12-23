import { describe, expect, it } from 'vitest'
import {
  foldedSectionFlags,
  sidebarCollapseLayout,
  sidebarSplitLayout,
  type SidebarCollapseInput,
  type SidebarCollapseLayout
} from './sidebar-section-layout'
import {
  BOTS_GROUP_KEY,
  PROJECTS_SECTION_GROUP_KEY,
  THREADS_SECTION_GROUP_KEY
} from './sidebar-list/sections/group-keys'

const fold = (...keys: string[]) => foldedSectionFlags(new Set(keys))
const collapse = (overrides: Partial<SidebarCollapseInput> = {}) =>
  sidebarCollapseLayout({
    botsShown: true,
    projectsHidden: false,
    threadsShown: true,
    folded: 0,
    ...overrides
  })

const split = (
  section: 'bots' | 'threads',
  layout: SidebarCollapseLayout,
  overrides: Partial<Parameters<typeof sidebarSplitLayout>[0]> = {}
) =>
  sidebarSplitLayout({
    threads: section === 'threads',
    collapsed: false,
    projectsCollapsed:
      section === 'threads'
        ? layout.threadsSplitProjectsCollapsed
        : layout.botsSplitProjectsCollapsed,
    projectsFirst: true,
    ...overrides
  })

describe('sidebarCollapseLayout', () => {
  it('hands a folded Projects list to open Threads while Bots keeps a seam toward it', () => {
    const layout = collapse({ folded: fold(PROJECTS_SECTION_GROUP_KEY) })
    expect(layout).toMatchObject({
      projectsCollapsed: true,
      threadsFill: true,
      botsSplitProjectsCollapsed: false,
      threadsSplitProjectsCollapsed: true
    })
    expect(split('bots', layout, { siblingAbove: false })).toMatchObject({
      fillsSidebar: false,
      showSeparator: true,
      divider: 'top',
      seam: 'bottom',
      sizing: 'bots-cap'
    })
    expect(split('threads', layout)).toMatchObject({
      fillsSidebar: true,
      pinToBottom: false,
      showSeparator: false
    })
  })

  it('leaves a hidden Projects list as it was: Bots fills and Threads keeps its own seam', () => {
    const layout = collapse({ projectsHidden: true })
    expect(layout).toMatchObject({
      threadsFill: false,
      botsSplitProjectsCollapsed: true,
      threadsSplitProjectsCollapsed: false
    })
    expect(split('bots', layout, { hideDivider: true })).toMatchObject({
      fillsSidebar: true,
      divider: null,
      showSeparator: false
    })
    expect(split('threads', layout)).toMatchObject({ fillsSidebar: false, showSeparator: true })
    expect(
      collapse({ projectsHidden: true, folded: fold(BOTS_GROUP_KEY) }).threadsSplitProjectsCollapsed
    ).toBe(true)
    expect(collapse({ projectsHidden: true, botsShown: false }).threadsSplitProjectsCollapsed).toBe(
      true
    )
  })

  it('pins open Threads at the bottom only beside the open Projects list', () => {
    expect(split('threads', collapse())).toMatchObject({
      fillsSidebar: false,
      pinToBottom: true,
      showSeparator: true,
      divider: 'top',
      seam: 'top',
      sizing: 'threads-cap'
    })
    const allFolded = collapse({
      folded: fold(PROJECTS_SECTION_GROUP_KEY, THREADS_SECTION_GROUP_KEY, BOTS_GROUP_KEY)
    })
    expect(split('threads', allFolded, { collapsed: true })).toMatchObject({
      fillsSidebar: false,
      pinToBottom: false,
      showSeparator: false
    })
  })
})

describe('sidebarSplitLayout', () => {
  it('puts the seam on the edge of the neighbor that gives way', () => {
    const bots = { threads: false, collapsed: false, projectsCollapsed: false }
    expect(sidebarSplitLayout({ ...bots, projectsFirst: true }).seam).toBe('top')
    expect(sidebarSplitLayout({ ...bots, projectsFirst: false }).seam).toBe('bottom')
    // Projects list folded: the seam faces Threads, while the border keeps its place.
    expect(sidebarSplitLayout({ ...bots, projectsFirst: true, siblingAbove: false })).toMatchObject(
      { divider: 'top', seam: 'bottom' }
    )
    expect(sidebarSplitLayout({ ...bots, projectsFirst: true, siblingAbove: true })).toMatchObject({
      divider: 'top',
      seam: 'top'
    })
  })
})
