import {
  PROJECTS_SECTION_GROUP_KEY,
  THREADS_SECTION_GROUP_KEY
} from './sidebar-list/sections/group-keys'

export type SidebarCollapseInput = {
  botsShown: boolean
  projectsHidden: boolean
  threadsShown: boolean
  collapsedGroups: ReadonlySet<string>
}

export type SidebarCollapseLayout = {
  projectsCollapsed: boolean
  threadsFill: boolean
  botsOnly: boolean
  threadsOnly: boolean
  botsSplitProjectsCollapsed: boolean
  threadsSplitProjectsCollapsed: boolean
}

/** How folded sections hand the sidebar height to the remaining open section. */
export function sidebarCollapseLayout(input: SidebarCollapseInput): SidebarCollapseLayout {
  const { botsShown, projectsHidden, threadsShown, collapsedGroups } = input
  const projectsCollapsed =
    projectsHidden || (botsShown && collapsedGroups.has(PROJECTS_SECTION_GROUP_KEY))
  const threadsFill = threadsShown && !collapsedGroups.has(THREADS_SECTION_GROUP_KEY)
  const botsOnly = projectsHidden && !threadsShown
  const threadsOnly = projectsHidden && !botsShown
  return {
    projectsCollapsed,
    threadsFill,
    botsOnly,
    threadsOnly,
    botsSplitProjectsCollapsed: projectsCollapsed && !threadsFill,
    threadsSplitProjectsCollapsed: projectsCollapsed || threadsOnly
  }
}

export type SidebarSplitLayout = {
  fillsSidebar: boolean
  pinToBottom: boolean
  showSeparator: boolean
  divider: 'top' | 'bottom' | null
  sizing: 'fill' | 'threads-cap' | 'bots-cap'
}

/** How one resizable section positions itself for its current folded state. */
export function sidebarSplitLayout(input: {
  threads: boolean
  collapsed: boolean
  projectsCollapsed: boolean
  projectsFirst: boolean
  hideDivider?: boolean
}): SidebarSplitLayout {
  const { threads, collapsed, projectsCollapsed, projectsFirst, hideDivider = false } = input
  const fillsSidebar = projectsCollapsed && !collapsed
  return {
    fillsSidebar,
    // Folded sections stay in document flow; pinning Threads down strands it below a gap.
    pinToBottom: threads && projectsFirst && !collapsed && !fillsSidebar,
    showSeparator: !(collapsed || projectsCollapsed),
    divider: hideDivider ? null : projectsFirst ? 'top' : 'bottom',
    sizing: fillsSidebar ? 'fill' : threads ? 'threads-cap' : 'bots-cap'
  }
}
