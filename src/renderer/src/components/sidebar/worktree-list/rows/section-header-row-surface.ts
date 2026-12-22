import type React from 'react'
import type { CSSProperties } from 'react'
import type { VirtualItem } from '@tanstack/react-virtual'
import type { WorkspaceStatus } from '../../../../../../shared/worktree/types'
import type { GroupHeaderRow } from '../../../../../../shared/sidebar-list/row-types'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import {
  getStickyHeaderRowProps,
  getStickyHeaderTopOffset,
  type StickyPushRange
} from '../viewport/virtual-rows'
import type { SectionHeaderRowContext } from './section-header-row-context'
import { shouldIgnoreRepoHeaderToggle } from './header-event-guards'
import type { WorktreeSidebarHeaderDrag } from '../drag/use-header-drag'
import { translate } from '@/i18n/i18n'

export function getSectionHeaderCollapseLabel(collapsed: boolean, title: string): string {
  return translate(
    collapsed ? 'sidebar.projectsSection.expand' : 'sidebar.projectsSection.collapse',
    collapsed ? 'Expand {{title}}' : 'Collapse {{title}}',
    { title }
  )
}

export function getSectionHeaderStickyPresentation(args: {
  vItem: VirtualItem
  isActiveStickyHeader: boolean
  isPinnedHeader: boolean
  hasStickyPinned: boolean
  hasStickyHost: boolean
  stickyPush: StickyPushRange | null
}): {
  stickyProps: ReturnType<typeof getStickyHeaderRowProps>
  stickyStyle: CSSProperties | undefined
} {
  const stickyProps = getStickyHeaderRowProps(
    args.vItem,
    args.isActiveStickyHeader,
    args.stickyPush
  )
  const stickyStyle = args.isActiveStickyHeader
    ? {
        ...stickyProps.style,
        top: `${getStickyHeaderTopOffset({
          tier: args.isPinnedHeader ? 'pinned' : 'group',
          hasPinnedTier: args.hasStickyPinned,
          hasHostTier: args.hasStickyHost
        })}px`
      }
    : stickyProps.style
  return { stickyProps, stickyStyle }
}

export function getSectionHeaderRowHandlers(args: {
  ctx: SectionHeaderRowContext
  headerDrag: WorktreeSidebarHeaderDrag
  row: GroupHeaderRow
  isPinnedHeader: boolean
  isHeaderActionable: boolean
  headerRepo: Repo | undefined
  isDraggableRepoHeader: boolean
  isDraggableProjectGroupHeader: boolean
  projectGroupDragIdForHeader: string | undefined
  headerWorkspaceStatus: WorkspaceStatus | null
  toggleHeader: (event: React.MouseEvent | React.KeyboardEvent) => void
}): Pick<
  React.HTMLAttributes<HTMLDivElement>,
  'onDragOver' | 'onDragLeave' | 'onDrop' | 'onPointerDown' | 'onClick' | 'onKeyDown'
> {
  const {
    ctx,
    headerDrag,
    isPinnedHeader,
    isHeaderActionable,
    headerRepo,
    isDraggableRepoHeader,
    isDraggableProjectGroupHeader,
    projectGroupDragIdForHeader,
    headerWorkspaceStatus,
    toggleHeader
  } = args
  return {
    onDragOver: isPinnedHeader
      ? ctx.onWorkspacePinDragOver
      : headerWorkspaceStatus
        ? (event) => ctx.onWorkspaceStatusDragOver(event, headerWorkspaceStatus)
        : undefined,
    onDragLeave: isPinnedHeader
      ? ctx.onWorkspacePinDragLeave
      : headerWorkspaceStatus
        ? ctx.onWorkspaceStatusDragLeave
        : undefined,
    onDrop: headerWorkspaceStatus
      ? (event) => ctx.onWorkspaceStatusDrop(event, headerWorkspaceStatus)
      : undefined,
    onPointerDown:
      isDraggableRepoHeader && headerRepo
        ? (event) => headerDrag.repoDrag.onHandlePointerDown(event, headerRepo)
        : isDraggableProjectGroupHeader && projectGroupDragIdForHeader
          ? (event) =>
              headerDrag.projectGroupDrag.onHandlePointerDown(event, projectGroupDragIdForHeader)
          : undefined,
    onClick: (event) => {
      if (isPinnedHeader) {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-repo-header-collapse-affordance]')
        ) {
          return
        }
        const anchor =
          event.currentTarget.querySelector<HTMLElement>('[data-pinned-header-trigger]') ??
          event.currentTarget
        ctx.onOpenPinnedPicker(anchor)
        return
      }
      if (!shouldIgnoreRepoHeaderToggle(event)) {
        toggleHeader(event)
      }
    },
    onKeyDown:
      isPinnedHeader || !isHeaderActionable
        ? undefined
        : (event) => {
            if (
              !shouldIgnoreRepoHeaderToggle(event) &&
              (event.key === 'Enter' || event.key === ' ')
            ) {
              event.preventDefault()
              toggleHeader(event)
            }
          }
  }
}
