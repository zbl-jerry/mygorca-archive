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
      if (shouldIgnoreRepoHeaderToggle(event)) {
        return
      }
      if (isPinnedHeader) {
        ctx.onOpenPinnedPicker(event.currentTarget)
        return
      }
      toggleHeader(event)
    },
    onKeyDown: isHeaderActionable
      ? (event) => {
          if (
            !shouldIgnoreRepoHeaderToggle(event) &&
            (event.key === 'Enter' || event.key === ' ')
          ) {
            event.preventDefault()
            if (isPinnedHeader) {
              ctx.onOpenPinnedPicker(event.currentTarget)
            } else {
              toggleHeader(event)
            }
          }
        }
      : undefined
  }
}
