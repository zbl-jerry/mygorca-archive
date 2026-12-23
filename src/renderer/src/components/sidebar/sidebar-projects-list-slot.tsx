import React from 'react'
import { cn } from '@/lib/class-names'

/** Holds the Projects list. It keeps about three rows until the user sizes a section, which may take them all. */
export function SidebarProjectsListSlot({
  botsShown,
  collapsed = false,
  children
}: {
  botsShown: boolean
  /** Hidden, not unmounted, so the list keeps its scroll and open dialogs. */
  collapsed?: boolean
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <div
      data-sidebar-projects-list=""
      className={cn(
        'flex min-h-0 flex-1 flex-col',
        botsShown &&
          '[[data-sidebar-content-viewport]:not(:has(>[data-sidebar-section-sized]))>&]:min-h-30',
        collapsed && 'hidden'
      )}
    >
      {children}
    </div>
  )
}
