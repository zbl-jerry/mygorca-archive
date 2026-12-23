import { describe, expect, it } from 'vitest'
import {
  BOTS_GROUP_KEY,
  PROJECTS_SECTION_GROUP_KEY,
  THREADS_SECTION_GROUP_KEY
} from './sidebar-list/sections/group-keys'
import {
  sidebarCollapseLayout,
  sidebarSplitLayout,
  type SidebarCollapseInput
} from './sidebar-section-layout'

const collapse = (overrides: Partial<SidebarCollapseInput> = {}) =>
  sidebarCollapseLayout({
    botsShown: true,
    projectsHidden: false,
    threadsShown: true,
    collapsedGroups: new Set(),
    ...overrides
  })

describe('sidebarCollapseLayout', () => {
  it('keeps all folded section headers in normal flow instead of stranding Threads at the bottom', () => {
    const layout = collapse({
      collapsedGroups: new Set([
        BOTS_GROUP_KEY,
        PROJECTS_SECTION_GROUP_KEY,
        THREADS_SECTION_GROUP_KEY
      ])
    })
    const threads = sidebarSplitLayout({
      threads: true,
      collapsed: true,
      projectsCollapsed: layout.threadsSplitProjectsCollapsed,
      projectsFirst: true
    })
    expect(layout).toMatchObject({ projectsCollapsed: true, threadsFill: false })
    expect(threads).toMatchObject({
      fillsSidebar: false,
      pinToBottom: false,
      showSeparator: false
    })
  })

  it('hands Projects height to open Threads while keeping Bots resizable', () => {
    const layout = collapse({ collapsedGroups: new Set([PROJECTS_SECTION_GROUP_KEY]) })
    const bots = sidebarSplitLayout({
      threads: false,
      collapsed: false,
      projectsCollapsed: layout.botsSplitProjectsCollapsed,
      projectsFirst: false
    })
    const threads = sidebarSplitLayout({
      threads: true,
      collapsed: false,
      projectsCollapsed: layout.threadsSplitProjectsCollapsed,
      projectsFirst: true
    })
    expect(layout).toMatchObject({
      projectsCollapsed: true,
      threadsFill: true,
      botsSplitProjectsCollapsed: false
    })
    expect(bots).toMatchObject({ fillsSidebar: false, showSeparator: true, sizing: 'bots-cap' })
    expect(threads).toMatchObject({ fillsSidebar: true, pinToBottom: false, showSeparator: false })
  })

  it('only collapses Projects when Bots is shown, ignoring a stale fold key', () => {
    const layout = collapse({
      botsShown: false,
      collapsedGroups: new Set([PROJECTS_SECTION_GROUP_KEY])
    })
    expect(layout.projectsCollapsed).toBe(false)
    expect(layout.botsSplitProjectsCollapsed).toBe(false)
  })

  it('pins open Threads above the bottom only while the Projects list is open', () => {
    const layout = collapse()
    const threads = sidebarSplitLayout({
      threads: true,
      collapsed: false,
      projectsCollapsed: layout.threadsSplitProjectsCollapsed,
      projectsFirst: true
    })
    expect(threads).toMatchObject({
      fillsSidebar: false,
      pinToBottom: true,
      showSeparator: true,
      divider: 'top',
      sizing: 'threads-cap'
    })
  })

  it('fills with Threads when Projects is hidden but Bots is open', () => {
    const layout = collapse({ projectsHidden: true })
    const threads = sidebarSplitLayout({
      threads: true,
      collapsed: false,
      projectsCollapsed: layout.threadsSplitProjectsCollapsed,
      projectsFirst: true,
      hideDivider: true
    })
    expect(layout).toMatchObject({
      projectsCollapsed: true,
      threadsFill: true,
      botsOnly: false,
      threadsOnly: false,
      botsSplitProjectsCollapsed: false,
      threadsSplitProjectsCollapsed: true
    })
    expect(threads).toMatchObject({
      fillsSidebar: true,
      pinToBottom: false,
      showSeparator: false,
      divider: null,
      sizing: 'fill'
    })
  })

  it('lets standalone Threads fill and ignore its fold key', () => {
    const layout = collapse({
      botsShown: false,
      projectsHidden: true,
      collapsedGroups: new Set([THREADS_SECTION_GROUP_KEY])
    })
    expect(layout).toMatchObject({
      projectsCollapsed: true,
      threadsFill: false,
      botsOnly: false,
      threadsOnly: true,
      threadsSplitProjectsCollapsed: true
    })
    expect(
      sidebarSplitLayout({
        threads: true,
        collapsed: false,
        projectsCollapsed: layout.threadsSplitProjectsCollapsed,
        projectsFirst: true,
        hideDivider: true
      })
    ).toMatchObject({ fillsSidebar: true, pinToBottom: false, divider: null })
  })

  it('hides the Bots divider and seam when Projects is hidden and Threads is folded', () => {
    const layout = collapse({
      projectsHidden: true,
      collapsedGroups: new Set([THREADS_SECTION_GROUP_KEY])
    })
    const bots = sidebarSplitLayout({
      threads: false,
      collapsed: false,
      projectsCollapsed: layout.botsSplitProjectsCollapsed,
      projectsFirst: false,
      hideDivider: true
    })
    expect(layout.threadsFill).toBe(false)
    expect(bots).toMatchObject({ divider: null, fillsSidebar: true, showSeparator: false })
  })
})
