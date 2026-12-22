import React, {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { Pin } from 'lucide-react'
import { Command, CommandInput, CommandList } from '@/components/ui/command'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import { activateWorktreeFromSidebar } from '@/lib/workspace/activation/sidebar-worktree-activation'
import { useWindowedCommandVirtualizer } from '@/lib/list-interaction/use-windowed-command-virtualizer'
import { isActiveSidebarWorkspace } from '../../../../../../shared/sidebar-list/selection/active-workspace'
import type { WorktreeOccurrencePlan } from '../../../../../../shared/sidebar-list/lineage/worktree-occurrence-plan'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import type { Worktree } from '../../../../../../shared/worktree/types'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import {
  useHostScopedWorktreeActivityStatuses,
  worktreeActivityKey
} from '../../workspace-card/activity/use-worktree-activity-statuses'
import { WorktreeParentPickerRow } from '../../workspace-actions/parenting/WorktreeParentPickerRow'
import {
  clampWorktreeParentPickerIndex,
  filterWorktreeParentCandidates
} from '../../workspace-actions/parenting/worktree-parent-picker-filtering'
import {
  clampWorktreeParentPickerAnchorTop,
  estimateWorktreeParentPickerHeight,
  PICKER_LIST_MAX_HEIGHT,
  PICKER_ROW_HEIGHT,
  PICKER_ROW_OVERSCAN,
  PICKER_VIEWPORT_PADDING
} from '../../workspace-actions/parenting/worktree-parent-picker-placement'
import {
  getWorktreeParentPickerFocusRestoreTarget,
  handleWorktreeParentPickerKeyDown
} from '../../workspace-actions/parenting/WorktreeParentPickerPopover'
import {
  getPinnedWorkspaceCandidates,
  type PinnedWorkspaceCandidate
} from './pinned-workspace-picker-model'

type AnchorRect = Pick<DOMRect, 'height' | 'left' | 'top' | 'width'>

function getAnchorRect(anchorElement: HTMLElement | null): AnchorRect | null {
  return anchorElement?.getBoundingClientRect() ?? null
}

export function PinnedWorkspacePickerPopover({
  open,
  anchorElement,
  onOpenChange,
  occurrencePlan,
  repoMap,
  defaultHostId
}: {
  open: boolean
  anchorElement: HTMLElement | null
  onOpenChange: (open: boolean) => void
  occurrencePlan: WorktreeOccurrencePlan<Worktree>
  repoMap: ReadonlyMap<string, Repo>
  defaultHostId: ExecutionHostId
}): React.JSX.Element | null {
  const t = useTranslate()
  const activeWorktreeId = useAppStoreKey('activeWorktreeId')
  const repos = useAppStoreKey('repos')
  const activeWorkspaceExecutionHostId = useAppStoreKey('activeWorkspaceExecutionHostId')
  const suppressInitialOutsideCloseRef = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const optionIdPrefix = `${useId()}option`
  const [search, setSearch] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const [anchorRect, setAnchorRect] = useState<AnchorRect | null>(() =>
    getAnchorRect(anchorElement)
  )
  const [viewportHeight, setViewportHeight] = useState(() => window.innerHeight)
  const candidates = useMemo(
    () => getPinnedWorkspaceCandidates({ occurrencePlan, repoMap, repos, defaultHostId }),
    [defaultHostId, occurrencePlan, repoMap, repos]
  )
  const candidateByWorktree = useMemo(
    () => new Map(candidates.map((candidate) => [candidate.worktree, candidate])),
    [candidates]
  )
  useLayoutEffect(() => {
    if (!open) {
      return
    }
    const updateAnchorRect = (): void => {
      const next = getAnchorRect(anchorElement)
      setAnchorRect((prev) =>
        prev &&
        next &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.height === next.height
          ? prev
          : next
      )
      setViewportHeight(window.innerHeight)
    }
    updateAnchorRect()
    window.addEventListener('resize', updateAnchorRect)
    window.addEventListener('scroll', updateAnchorRect, true)
    return () => {
      window.removeEventListener('resize', updateAnchorRect)
      window.removeEventListener('scroll', updateAnchorRect, true)
    }
  }, [anchorElement, open])

  useEffect(() => {
    if (!open) {
      suppressInitialOutsideCloseRef.current = false
      return
    }
    suppressInitialOutsideCloseRef.current = true
    const timerId = window.setTimeout(() => {
      suppressInitialOutsideCloseRef.current = false
    }, 150)
    return () => window.clearTimeout(timerId)
  }, [open])

  useEffect(() => {
    if (!open || !anchorElement) {
      return
    }
    const rowList = anchorElement.closest('[data-worktree-virtual-row]')?.parentElement
    const observer = new MutationObserver(() => {
      if (!anchorElement.isConnected) {
        onOpenChange(false)
      }
    })
    observer.observe(rowList ?? anchorElement.ownerDocument.body, { childList: true })
    return () => observer.disconnect()
  }, [anchorElement, onOpenChange, open])

  // Transformed virtual rows offset fixed DOM anchors; pass viewport bounds through a node-free virtual anchor.
  const virtualAnchorRef = useMemo(() => {
    if (!anchorRect) {
      return undefined
    }
    const top = clampWorktreeParentPickerAnchorTop(
      anchorRect.top,
      estimateWorktreeParentPickerHeight(candidates.length),
      viewportHeight
    )
    const rect = new DOMRect(anchorRect.left, top, anchorRect.width, anchorRect.height)
    return { current: { getBoundingClientRect: () => rect } }
  }, [anchorRect, candidates.length, viewportHeight])

  const handleSelect = useCallback(
    (candidate: PinnedWorkspaceCandidate) => {
      onOpenChange(false)
      void activateWorktreeFromSidebar(candidate.worktree.id, candidate.executionHostId)
    },
    [onOpenChange]
  )

  const filtered = useMemo(
    () =>
      filterWorktreeParentCandidates(
        candidates.map((candidate) => candidate.worktree),
        search,
        repoMap,
        (worktree) => candidateByWorktree.get(worktree)?.repo?.displayName
      ).flatMap((worktree) => {
        const candidate = candidateByWorktree.get(worktree)
        return candidate ? [candidate] : []
      }),
    [candidateByWorktree, candidates, repoMap, search]
  )
  const activeIndex = clampWorktreeParentPickerIndex(highlightedIndex, filtered.length)
  const itemKeys = useMemo(() => filtered.map((candidate) => candidate.key), [filtered])

  const { virtualItems, totalSize, scrollToIndex, scrollToOffset } = useWindowedCommandVirtualizer({
    itemKeys,
    scrollElement: () => listRef.current,
    estimateSize: () => PICKER_ROW_HEIGHT,
    activeIndex,
    overscan: PICKER_ROW_OVERSCAN,
    initialRect: { width: 0, height: PICKER_LIST_MAX_HEIGHT }
  })
  const handleSearchChange = useCallback(
    (nextSearch: string) => {
      setSearch(nextSearch)
      setHighlightedIndex(0)
      scrollToOffset(0)
    },
    [scrollToOffset]
  )

  const visibleWorktreeRefs = useMemo(
    () =>
      virtualItems.flatMap((row) => {
        const candidate = filtered[row.index]
        return candidate ? [{ id: candidate.worktree.id, hostId: candidate.executionHostId }] : []
      }),
    [filtered, virtualItems]
  )
  const statuses = useHostScopedWorktreeActivityStatuses(visibleWorktreeRefs)

  const moveHighlight = useCallback(
    (nextIndex: number) => {
      setHighlightedIndex(nextIndex)
      scrollToIndex(nextIndex, { align: 'auto' })
    },
    [scrollToIndex]
  )

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      handleWorktreeParentPickerKeyDown({
        event,
        candidates: filtered,
        activeIndex,
        moveHighlight,
        selectParent: handleSelect
      })
    },
    [activeIndex, filtered, handleSelect, moveHighlight]
  )

  useEffect(() => {
    const input = inputRef.current
    if (!input) {
      return
    }
    const activeOptionId = filtered.length > 0 ? `${optionIdPrefix}-${activeIndex}` : null
    if (activeOptionId) {
      input.setAttribute('aria-activedescendant', activeOptionId)
    } else {
      input.removeAttribute('aria-activedescendant')
    }
  })

  if (!anchorRect) {
    return null
  }

  return (
    <Popover modal open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={virtualAnchorRef} />
      <PopoverContent
        align="start"
        side="right"
        sideOffset={8}
        collisionPadding={PICKER_VIEWPORT_PADDING}
        aria-label={t('sidebar.pinnedPicker.title', 'Pinned workspaces')}
        className="flex max-h-(--radix-popover-content-available-height) w-80 flex-col"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          inputRef.current?.focus()
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          getWorktreeParentPickerFocusRestoreTarget(anchorElement)?.focus()
        }}
        onInteractOutside={(event) => {
          if (suppressInitialOutsideCloseRef.current) {
            event.preventDefault()
          }
        }}
      >
        <div className="flex min-w-0 shrink-0 items-center gap-1.5 border-b border-border bg-muted/30 px-3 py-2 text-[11px] font-medium leading-none text-muted-foreground">
          <Pin aria-hidden="true" className="size-3 shrink-0" />
          <span className="min-w-0 truncate">
            {t('sidebar.pinnedPicker.title', 'Pinned workspaces')}
          </span>
        </div>
        <Command shouldFilter={false} className="min-h-0">
          <CommandInput
            ref={inputRef}
            value={search}
            onValueChange={handleSearchChange}
            onKeyDown={handleKeyDown}
            wrapperClassName="shrink-0"
            placeholder={t('sidebar.pinnedPicker.searchPlaceholder', 'Search pinned workspaces...')}
          />
          <CommandList ref={listRef} className="max-h-72 min-h-0 flex-1">
            {filtered.length === 0 ? (
              <div className="py-6 text-center text-sm text-muted-foreground">
                {t('sidebar.pinnedPicker.empty', 'No pinned workspaces.')}
              </div>
            ) : (
              <div className="relative w-full" style={{ height: totalSize }}>
                {virtualItems.map((virtualRow) => {
                  const candidate = filtered[virtualRow.index]
                  if (!candidate) {
                    return null
                  }
                  const isHighlighted = virtualRow.index === activeIndex
                  return (
                    <div
                      key={candidate.key}
                      id={`${optionIdPrefix}-${virtualRow.index}`}
                      role="option"
                      aria-selected={isHighlighted}
                      data-selected={isHighlighted || undefined}
                      className={cn(
                        'absolute left-0 top-0 flex w-full cursor-default select-none items-start gap-2 overflow-hidden rounded-sm px-2 py-2 text-sm outline-none',
                        isHighlighted && 'bg-accent text-accent-foreground'
                      )}
                      style={{
                        height: virtualRow.size,
                        transform: `translateY(${virtualRow.start}px)`
                      }}
                      onPointerMove={() => setHighlightedIndex(virtualRow.index)}
                      onClick={() => handleSelect(candidate)}
                    >
                      <WorktreeParentPickerRow
                        candidate={candidate.worktree}
                        repo={candidate.repo}
                        status={
                          statuses.get(
                            worktreeActivityKey({
                              id: candidate.worktree.id,
                              hostId: candidate.executionHostId
                            })
                          ) ?? 'inactive'
                        }
                        isCurrent={isActiveSidebarWorkspace(
                          { ...candidate.worktree, hostId: candidate.executionHostId },
                          {
                            worktreeId: activeWorktreeId,
                            hostId: activeWorkspaceExecutionHostId
                          }
                        )}
                        machineHostId={
                          candidate.executionHostId === 'local'
                            ? undefined
                            : candidate.executionHostId
                        }
                      />
                    </div>
                  )
                })}
              </div>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
