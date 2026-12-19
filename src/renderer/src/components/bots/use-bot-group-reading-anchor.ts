import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { Virtualizer } from '@tanstack/react-virtual'
import type { ProgrammaticScrollMarks } from '@/lib/list-interaction/virtualized-scrolling/programmatic-scroll-marks'
import {
  isModifiedScrollKey,
  readerGestureDirection
} from '../native-chat/viewport/scroll/native-chat-autoscroll'
import { useNativeChatViewMemory } from '../native-chat/pane/ownership/native-chat-view-memory'
import {
  gestureReachesTranscript,
  hasHorizontallyScrollableAncestor
} from '../native-chat/viewport/scroll/native-chat-reader-scroll-input'

export {
  useBotGroupKeptRowSizesEffects,
  useBotGroupKeptRowSizesState,
  type KeptBotGroupRowSizes
} from './use-bot-group-kept-row-sizes'

export type BotGroupReadingAnchor =
  | { atEnd: true }
  | { atEnd: false; messageId: string; offsetInRow: number }

const RESTORE_MATCH_PX = 1

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.closest('input, textarea, select') !== null)
  )
}

export type BotGroupAnchorVirtualizer = Pick<
  Virtualizer<HTMLDivElement, Element>,
  'scrollElement' | 'measurementsCache' | 'getVirtualItemForOffset'
>

/**
 * Anchors Bot Group reading position by message id + row offset, keeps clamped restores alive
 * until expanding visuals let the viewport reach the saved line, and hands off to the live
 * reader anchor once landed or on user input.
 */
export function useBotGroupReadingAnchor({
  messages,
  isVisible,
  scrollRef,
  contentRef,
  virtualizer,
  totalSize,
  scrollMargin,
  programmaticScrollMarks,
  readerAtEnd,
  leaveEnd,
  resetReaderAnchor,
  readerAnchorSuspendedRef,
  restoredAnchorKeyRef,
  onUserNavigationRef
}: {
  messages: readonly { id: string }[]
  isVisible: boolean
  scrollRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  virtualizer: BotGroupAnchorVirtualizer
  totalSize: number
  scrollMargin: number
  programmaticScrollMarks: ProgrammaticScrollMarks
  readerAtEnd: () => boolean
  leaveEnd: () => void
  resetReaderAnchor: () => void
  readerAnchorSuspendedRef: RefObject<boolean>
  restoredAnchorKeyRef: RefObject<string | null>
  onUserNavigationRef?: RefObject<(() => void) | null>
}): void {
  const { saved: savedAnchor, write: writeSavedAnchor } =
    useNativeChatViewMemory<BotGroupReadingAnchor>('bot-group-reading-anchor')
  const restoredAnchorRef = useRef(false)
  const pendingRestoreRef = useRef<Exclude<BotGroupReadingAnchor, { atEnd: true }> | null>(null)
  const lastAppliedScrollTopRef = useRef<number | null>(null)
  const latestAnchorRef = useRef<BotGroupReadingAnchor>({ atEnd: true })
  const latestMessagesRef = useRef(messages)
  const latestVirtualizerRef = useRef(virtualizer)
  useLayoutEffect(() => {
    latestMessagesRef.current = messages
    latestVirtualizerRef.current = virtualizer
  }, [messages, virtualizer])

  const finishPendingRestore = useCallback(
    (reanchor: boolean) => {
      pendingRestoreRef.current = null
      lastAppliedScrollTopRef.current = null
      readerAnchorSuspendedRef.current = false
      if (reanchor) {
        resetReaderAnchor()
      }
    },
    [readerAnchorSuspendedRef, resetReaderAnchor]
  )

  const captureCurrentAnchor = useCallback((): void => {
    const element = scrollRef.current
    if (!element || !isVisible) {
      return
    }
    // Clamped restore scroll events must not overwrite the saved detached anchor.
    if (pendingRestoreRef.current !== null) {
      const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight)
      const matchesApplied =
        lastAppliedScrollTopRef.current !== null &&
        Math.abs(element.scrollTop - lastAppliedScrollTopRef.current) <= RESTORE_MATCH_PX
      if (matchesApplied || element.scrollTop >= maxScrollTop - RESTORE_MATCH_PX) {
        return
      }
      finishPendingRestore(true)
    }
    if (readerAtEnd()) {
      latestAnchorRef.current = { atEnd: true }
      return
    }
    const scrollTop = element.scrollTop
    const anchor = latestVirtualizerRef.current.getVirtualItemForOffset(scrollTop)
    const message = anchor ? latestMessagesRef.current[anchor.index] : undefined
    latestAnchorRef.current =
      anchor && message
        ? {
            atEnd: false,
            messageId: message.id,
            offsetInRow: Math.max(0, scrollTop - anchor.start)
          }
        : { atEnd: true }
  }, [finishPendingRestore, isVisible, readerAtEnd, scrollRef])

  const cancelPendingRestore = useCallback(() => {
    if (pendingRestoreRef.current !== null) {
      finishPendingRestore(true)
      captureCurrentAnchor()
    }
  }, [captureCurrentAnchor, finishPendingRestore])

  const handleUserNavigation = useCallback(() => {
    if (pendingRestoreRef.current !== null) {
      finishPendingRestore(true)
    }
    captureCurrentAnchor()
  }, [captureCurrentAnchor, finishPendingRestore])

  useEffect(() => {
    if (!onUserNavigationRef) {
      return
    }
    onUserNavigationRef.current = handleUserNavigation
    return () => {
      if (onUserNavigationRef.current === handleUserNavigation) {
        onUserNavigationRef.current = null
      }
    }
  }, [handleUserNavigation, onUserNavigationRef])

  const applyPendingRestore = useCallback(() => {
    const pending = pendingRestoreRef.current
    const element = scrollRef.current
    if (!pending || !element || !isVisible) {
      return
    }
    const index = latestMessagesRef.current.findIndex((message) => message.id === pending.messageId)
    if (index === -1) {
      finishPendingRestore(true)
      return
    }
    // Use unclamped measurement start so a clamped max offset never looks like a landed restore.
    const item = latestVirtualizerRef.current.measurementsCache[index]
    if (!item) {
      return
    }
    const desired = Math.max(0, item.start + pending.offsetInRow)
    const previous = element.scrollTop
    element.scrollTop = desired
    const landed = element.scrollTop
    lastAppliedScrollTopRef.current = landed
    if (landed !== previous) {
      programmaticScrollMarks.mark(landed)
    }
    if (Math.abs(landed - desired) <= RESTORE_MATCH_PX) {
      finishPendingRestore(true)
    }
  }, [finishPendingRestore, isVisible, programmaticScrollMarks, scrollRef])

  // Track the current row anchor on scroll in a ref (zero view-memory writes during scroll) so
  // unmount cleanup never depends on ancestor scrollRef.current still being attached in React 19.
  useEffect(() => {
    const element = scrollRef.current
    if (!element || !isVisible) {
      return
    }
    const cancelOnTranscriptWheel = (event: WheelEvent): void => {
      if (
        event.ctrlKey ||
        event.deltaY === 0 ||
        (Math.abs(event.deltaX) > Math.abs(event.deltaY) &&
          hasHorizontallyScrollableAncestor(event.target, element))
      ) {
        return
      }
      if (
        event.target &&
        gestureReachesTranscript(
          event.target,
          element,
          readerGestureDirection({ kind: 'wheel', deltaY: event.deltaY, zoom: false })
        )
      ) {
        cancelPendingRestore()
      }
    }
    const cancelOnTranscriptPointerDown = (event: PointerEvent): void => {
      if (hasHorizontallyScrollableAncestor(event.target, element)) {
        return
      }
      cancelPendingRestore()
    }
    const cancelOnScrollKey = (event: KeyboardEvent): void => {
      const direction = readerGestureDirection({
        kind: 'key',
        key: event.key,
        shift: event.shiftKey
      })
      if (
        isModifiedScrollKey(event) ||
        isEditableTarget(event.target) ||
        hasHorizontallyScrollableAncestor(event.target, element) ||
        direction === 0
      ) {
        return
      }
      if (event.target && gestureReachesTranscript(event.target, element, direction)) {
        cancelPendingRestore()
      }
    }
    element.addEventListener('scroll', captureCurrentAnchor, { passive: true })
    element.addEventListener('wheel', cancelOnTranscriptWheel, { passive: true })
    element.addEventListener('touchmove', cancelPendingRestore, { passive: true })
    element.addEventListener('pointerdown', cancelOnTranscriptPointerDown, { passive: true })
    element.addEventListener('keydown', cancelOnScrollKey, { passive: true })
    return () => {
      element.removeEventListener('scroll', captureCurrentAnchor)
      element.removeEventListener('wheel', cancelOnTranscriptWheel)
      element.removeEventListener('touchmove', cancelPendingRestore)
      element.removeEventListener('pointerdown', cancelOnTranscriptPointerDown)
      element.removeEventListener('keydown', cancelOnScrollKey)
    }
  }, [cancelPendingRestore, captureCurrentAnchor, isVisible, scrollRef])

  // Restore only once the virtualizer has attached its scrollElement (after commit 2's layout effect).
  const attachedScrollElement = virtualizer.scrollElement
  useEffect(() => {
    if (restoredAnchorRef.current || !isVisible || messages.length === 0) {
      return
    }
    const element = scrollRef.current
    if (!attachedScrollElement || !element) {
      return
    }
    restoredAnchorRef.current = true
    if (!savedAnchor || savedAnchor.atEnd) {
      return
    }
    const index = messages.findIndex((message) => message.id === savedAnchor.messageId)
    if (index === -1) {
      return
    }
    if (!virtualizer.measurementsCache[index]) {
      return
    }
    leaveEnd()
    restoredAnchorKeyRef.current = savedAnchor.messageId
    latestAnchorRef.current = savedAnchor
    pendingRestoreRef.current = savedAnchor
    readerAnchorSuspendedRef.current = true
    applyPendingRestore()
  }, [
    applyPendingRestore,
    attachedScrollElement,
    isVisible,
    leaveEnd,
    messages,
    readerAnchorSuspendedRef,
    restoredAnchorKeyRef,
    savedAnchor,
    scrollMargin,
    scrollRef,
    virtualizer
  ])

  useLayoutEffect(() => {
    if (pendingRestoreRef.current !== null) {
      applyPendingRestore()
    }
  }, [applyPendingRestore, scrollMargin, totalSize])

  useEffect(() => {
    const content = contentRef.current
    const scroller = scrollRef.current
    if (!isVisible || (!content && !scroller) || typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(() => {
      if (pendingRestoreRef.current !== null) {
        applyPendingRestore()
      }
    })
    if (content) {
      observer.observe(content)
    }
    if (scroller && scroller !== content) {
      observer.observe(scroller)
    }
    return () => observer.disconnect()
  }, [applyPendingRestore, contentRef, isVisible, scrollRef])

  useEffect(
    () => () => {
      readerAnchorSuspendedRef.current = false
      writeSavedAnchor(latestAnchorRef.current)
    },
    [readerAnchorSuspendedRef, writeSavedAnchor]
  )
}
