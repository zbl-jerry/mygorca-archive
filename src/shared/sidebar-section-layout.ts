import {
  BOTS_GROUP_KEY,
  PROJECTS_SECTION_GROUP_KEY,
  THREADS_SECTION_GROUP_KEY
} from './sidebar-list/sections/group-keys'

const FOLDED_PROJECTS = 1
const FOLDED_THREADS = 2
const FOLDED_BOTS = 4

/** Folded section flags as one primitive, so a store selector keeps a stable value. */
export function foldedSectionFlags(groups: ReadonlySet<string>): number {
  return (
    (groups.has(PROJECTS_SECTION_GROUP_KEY) ? FOLDED_PROJECTS : 0) |
    (groups.has(THREADS_SECTION_GROUP_KEY) ? FOLDED_THREADS : 0) |
    (groups.has(BOTS_GROUP_KEY) ? FOLDED_BOTS : 0)
  )
}

export type SidebarCollapseInput = {
  botsShown: boolean
  projectsHidden: boolean
  threadsShown: boolean
  folded: number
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
  const { botsShown, projectsHidden, threadsShown, folded } = input
  const projectsFolded = (folded & FOLDED_PROJECTS) !== 0
  const threadsFolded = (folded & FOLDED_THREADS) !== 0
  const botsFolded = (folded & FOLDED_BOTS) !== 0
  const projectsCollapsed = projectsHidden || (botsShown && projectsFolded)
  // A hidden Projects list leaves the split as it is; a folded one hands the height to open Threads.
  const threadsFill = !projectsHidden && threadsShown && !threadsFolded
  return {
    projectsCollapsed,
    threadsFill,
    botsOnly: projectsHidden && !threadsShown,
    threadsOnly: projectsHidden && !botsShown,
    botsSplitProjectsCollapsed: projectsCollapsed && !threadsFill,
    threadsSplitProjectsCollapsed: projectsHidden ? !botsShown || botsFolded : projectsCollapsed
  }
}

export type SidebarSplitLayout = {
  fillsSidebar: boolean
  pinToBottom: boolean
  showSeparator: boolean
  divider: 'top' | 'bottom' | null
  /** Edge the drag handle sits on: the side of the section that gives way. */
  seam: 'top' | 'bottom'
  sizing: 'fill' | 'threads-cap' | 'bots-cap'
}

/** How one resizable section positions itself for its current folded state. */
export function sidebarSplitLayout(input: {
  threads: boolean
  collapsed: boolean
  projectsCollapsed: boolean
  projectsFirst: boolean
  /** Set once the Projects list is folded and the other resizable section gives way instead. */
  siblingAbove?: boolean
  hideDivider?: boolean
}): SidebarSplitLayout {
  const {
    threads,
    collapsed,
    projectsCollapsed,
    projectsFirst,
    siblingAbove,
    hideDivider = false
  } = input
  const fillsSidebar = projectsCollapsed && !collapsed
  const above = siblingAbove ?? projectsFirst
  return {
    fillsSidebar,
    // Folded sections stay in document flow; pinning Threads down strands it below a gap.
    pinToBottom: threads && projectsFirst && !collapsed && !fillsSidebar,
    showSeparator: !(collapsed || projectsCollapsed),
    divider: hideDivider ? null : projectsFirst ? 'top' : 'bottom',
    seam: above ? 'top' : 'bottom',
    sizing: fillsSidebar ? 'fill' : threads ? 'threads-cap' : 'bots-cap'
  }
}
