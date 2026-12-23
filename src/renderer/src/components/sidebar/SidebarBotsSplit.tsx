import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { getNextSidebarResizeWidth, useSidebarResize } from '@/hooks/useSidebarResize'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import { BOTS_GROUP_KEY } from '../../../../shared/sidebar-list/sections/group-keys'
import {
  SIDEBAR_BOTS_MIN_HEIGHT,
  SIDEBAR_THREADS_MIN_HEIGHT
} from '../../../../shared/sidebar-bots-height'
import { sidebarSplitLayout } from '../../../../shared/sidebar-section-layout'
import { appStoreActions } from '@/store/actions'
import {
  DEFAULT_CAP,
  SEARCH_HOLD_ATTRIBUTE,
  applyBotsCap,
  applySavedCap,
  applyUserResize,
  endUserResize,
  fitUserResize,
  measureSidebarBotsMaxHeight,
  openSibling,
  sectionMinimum,
  startUserResize,
  type ResizeStart
} from './sidebar-bots-resize'

export { SidebarProjectsListSlot } from './sidebar-projects-list-slot'
export { holdSidebarBotsHeightForSearch, measureSidebarBotsMaxHeight } from './sidebar-bots-resize'

/** Wraps the Bots section so the seam between sections drags to split the sidebar height.
 * Flex shrink (not a measured budget) absorbs fixed-row and window changes. */
export function SidebarBotsSplit({
  projectsCollapsed = false,
  projectsHidden = false,
  standalone = false,
  projectsFirst = false,
  siblingAbove,
  children
}: {
  /** Without the Projects list Bots fills the sidebar, unless open Threads takes the height. */
  projectsCollapsed?: boolean
  projectsHidden?: boolean
  standalone?: boolean
  projectsFirst?: boolean
  /** Set when the Projects list is folded and Threads gives way instead. */
  siblingAbove?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  const savedHeight = useAppStoreKey('sidebarBotsHeight')
  const collapsed = useAppStoreKey(
    'collapsedGroups',
    (groups) => groups.has(BOTS_GROUP_KEY) && !standalone
  )
  return (
    <SidebarSectionSplit
      section="bots"
      savedHeight={savedHeight}
      hideDivider={projectsHidden}
      collapsed={collapsed}
      projectsCollapsed={projectsCollapsed}
      projectsFirst={projectsFirst}
      siblingAbove={siblingAbove}
    >
      {children}
    </SidebarSectionSplit>
  )
}

export function SidebarSectionSplit({
  section,
  savedHeight,
  collapsed,
  hideDivider = false,
  projectsCollapsed = false,
  projectsFirst,
  siblingAbove,
  children
}: {
  section: 'bots' | 'threads'
  savedHeight: number | null
  collapsed: boolean
  hideDivider?: boolean
  projectsCollapsed?: boolean
  projectsFirst: boolean
  /** Set when the Projects list is folded and the other section gives way instead. */
  siblingAbove?: boolean
  children: React.ReactNode
}) {
  const t = useTranslate()
  const threads = section === 'threads'
  const split = sidebarSplitLayout({
    threads,
    collapsed,
    projectsCollapsed,
    projectsFirst,
    siblingAbove,
    hideDivider
  })
  const { fillsSidebar, pinToBottom, showSeparator, divider, seam, sizing } = split
  const cap = collapsed || fillsSidebar ? DEFAULT_CAP : (savedHeight ?? DEFAULT_CAP)
  const resizeDirection = seam === 'top' ? -1 : 1
  // Set from drag start until the drag ends: only then do applied sizes move the search hold.
  const dragRef = useRef<ResizeStart | null>(null)

  // Removed mid-drag: the other section must not stay held.
  useEffect(() => () => applySavedCap(dragRef.current?.sibling?.section), [])

  // Stable without the React Compiler too: a new callback would drop the other section's hold on this one.
  const applyRenderedSize = useCallback(
    (section: HTMLElement, size: number): void =>
      dragRef.current
        ? applyUserResize(section, size, dragRef.current)
        : applyBotsCap(section, size),
    []
  )

  const { containerRef, onResizeStart, isResizing } = useSidebarResize<HTMLDivElement>({
    axis: 'y',
    isOpen: true,
    width: cap,
    minWidth: threads ? SIDEBAR_THREADS_MIN_HEIGHT : SIDEBAR_BOTS_MIN_HEIGHT,
    maxWidth: Infinity,
    deltaSign: resizeDirection,
    // onResizeEnd saves every moved drag, with the height of a section it squeezed.
    setWidth: () => {},
    measureStartSize: (section) => {
      dragRef.current = startUserResize(section)
      return dragRef.current.height
    },
    measureMaxSize: measureSidebarBotsMaxHeight,
    applyRenderedSize,
    onResizeEnd: (movedTo) => {
      const start = dragRef.current
      dragRef.current = null
      if (start) {
        finishResize(movedTo, start)
      }
    }
  })

  function finishResize(movedTo: number | null, start: ResizeStart): void {
    const resized = containerRef.current
    if (!resized) {
      return
    }
    const searching = resized.hasAttribute(SEARCH_HOLD_ATTRIBUTE)
    // The search floor can render taller than asked; hold what shows, and save it.
    let height = movedTo
    if (movedTo !== null) {
      height = fitUserResize(resized, movedTo, start)
      if (height !== movedTo) {
        applyUserResize(resized, height, start)
      }
      height = searching ? resized.offsetHeight : height
    }
    const moved = movedTo !== null && !(searching && height === start.height)
    if (!openSibling(resized)) {
      applySavedCap(start.sibling?.section)
    }
    const siblingHeight = endUserResize(resized, moved)
    if (!moved || height === null) {
      // Nothing moved, or the search floor hid it: put back the saved cap and the opening hold.
      applyBotsCap(resized, cap)
      if (searching) {
        resized.style.height = start.hold
      }
      return
    }
    if (searching) {
      resized.style.height = `${height}px`
    }
    appStoreActions.setSidebarSectionHeights(
      threads ? { threads: height, bots: siblingHeight } : { bots: height, threads: siblingHeight }
    )
    if (collapsed || fillsSidebar) {
      // Folded, or left to fill the sidebar, mid-drag: the height is for later.
      applyBotsCap(resized, cap)
    }
  }

  useLayoutEffect(() => {
    // Folding an unsized section leaves its cap at 0, so the hook would not clear another drag's hold.
    if (containerRef.current && !dragRef.current) {
      applyBotsCap(containerRef.current, cap)
    }
  }, [cap, collapsed, fillsSidebar, containerRef])

  const startResize = useCallback(
    (event: React.MouseEvent) => {
      // The drag overlay covers the handle after the first press, so onDoubleClick never fires.
      if (event.detail >= 2) {
        event.preventDefault()
        appStoreActions.setSidebarSectionHeights({ [section]: null })
        return
      }
      onResizeStart(event)
    },
    [onResizeStart, section]
  )

  return (
    // min-h-12 keeps the Bots header and its gap when a short sidebar shrinks the section.
    // While Bots search is open the section keeps room for the field and one or two rows,
    // and holds the height it opened with (holdSidebarBotsHeightForSearch).
    // The border is the Bots/Projects divider, drawn whether or not the seam can be dragged;
    // once the Projects list is folded the seam sits on the edge that faces Threads instead.
    <div
      ref={containerRef}
      data-sidebar-bots-split={threads ? undefined : ''}
      data-sidebar-threads-split={threads ? '' : undefined}
      className={cn(
        'relative flex min-h-12 flex-col border-worktree-sidebar-section-divider pb-2',
        section === 'threads' && !collapsed && 'min-h-28',
        pinToBottom && 'mt-auto',
        divider === 'top' && 'scroll-mt-1 border-t',
        divider === 'bottom' && 'scroll-mb-1 border-b',
        'has-[>:where([role=status]:not(:empty))]:min-h-22',
        'has-[[data-bot-sidebar-search=single-row]]:min-h-34 has-[[data-bot-sidebar-search=multiple-rows]]:min-h-47',
        sizing === 'fill' ? 'flex-1' : sizing === 'threads-cap' ? 'max-h-[35%]' : 'max-h-[40%]'
      )}
    >
      {children}
      {!showSeparator ? null : (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-valuenow={savedHeight ?? SIDEBAR_BOTS_MIN_HEIGHT}
          aria-label={
            threads
              ? t('sidebar.threadsSplit.resize', 'Resize threads')
              : siblingAbove === undefined
                ? t('sidebar.botsSplit.resize', 'Resize bots and projects')
                : t('sidebar.botsSplit.resizeThreads', 'Resize bots and threads')
          }
          data-sidebar-bots-resize-handle={threads ? undefined : ''}
          data-sidebar-threads-resize-handle={threads ? '' : undefined}
          className={cn(
            'group absolute inset-x-0 z-10 h-2 scroll-my-0.5 cursor-row-resize outline-none focus-visible:bg-ring/10',
            seam === 'top' ? '-top-1' : '-bottom-1',
            isResizing && 'bg-ring/10'
          )}
          onMouseDown={startResize}
          onFocus={(event) => {
            event.currentTarget.setAttribute(
              'aria-valuenow',
              String(containerRef.current?.offsetHeight)
            )
            event.currentTarget.scrollIntoView({ block: 'nearest', behavior: 'instant' })
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
              return
            }
            event.preventDefault()
            const section = containerRef.current
            if (!section) {
              return
            }
            const start = startUserResize(section)
            const nextHeight = getNextSidebarResizeWidth({
              clientX: event.key === 'ArrowDown' ? 8 : -8,
              startX: 0,
              startWidth: start.height,
              deltaSign: resizeDirection,
              minWidth: sectionMinimum(section),
              maxWidth: measureSidebarBotsMaxHeight(section)
            })
            if (nextHeight === start.height) {
              return
            }
            applyUserResize(section, nextHeight, start)
            finishResize(nextHeight, start)
            event.currentTarget.setAttribute('aria-valuenow', String(section.offsetHeight))
            event.currentTarget.scrollIntoView({ block: 'nearest', behavior: 'instant' })
          }}
        >
          {/* Recolor the divider on hover. The handle sits 3px past the border from the padding box. */}
          <div
            className={cn(
              'absolute inset-x-0 h-px bg-transparent transition-colors group-hover:bg-worktree-sidebar-ring group-active:bg-worktree-sidebar-ring group-focus-visible:bg-worktree-sidebar-ring',
              seam === 'top' ? 'top-0.75' : 'bottom-0.75'
            )}
          />
        </div>
      )}
    </div>
  )
}
