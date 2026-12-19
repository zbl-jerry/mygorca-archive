import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createProgrammaticScrollMarks } from '@/lib/list-interaction/virtualized-scrolling/programmatic-scroll-marks'
import {
  geometryOf,
  isNearBottom,
  NATIVE_CHAT_FOLLOW_REARM_PX,
  type ReaderGesture,
  type ScrollGeometry
} from '../native-chat/viewport/scroll/native-chat-autoscroll'
import { useNativeChatReaderScrollInput } from '../native-chat/viewport/scroll/native-chat-reader-scroll-input'
import { useNativeChatToolRunScroll } from '../native-chat/viewport/scroll/native-chat-transcript-scroll-context'
import { useNativeChatTranscriptScroll } from '../native-chat/viewport/scroll/use-native-chat-transcript-scroll'
import {
  announceNativeChatMessagesChanged,
  useNativeChatMessageRevealAnswer,
  type NativeChatRevealMessage
} from '../native-chat/composer/reply/native-chat-reply-context'
import { useBotTranscriptReaderAnchor } from './use-bot-transcript-reader-anchor'
import type { BotGroupTranscriptRows } from './bot-group-transcript-rows'

function noop(): void {}

function noCopyText(): null {
  return null
}

/** Native chat's follow policy on an unwindowed bot list (a room's transcript, an item's activity):
 * every scroll write is marked as Orca's own. */
export function useBotTranscriptFollow({
  rows,
  preserveReaderOnViewportResize = false,
  disableReaderAnchor = false,
  ...input
}: {
  itemCount: number
  isWorking: boolean
  isVisible: boolean
  preserveReaderOnViewportResize?: boolean
  disableReaderAnchor?: boolean
  rows?: BotGroupTranscriptRows
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const pendingApplicationGeometryRef = useRef<ScrollGeometry | null>(null)
  const readerAnchorSuspendedRef = useRef(false)
  const onUserNavigationRef = useRef<(() => void) | null>(null)
  const notifyUserNavigation = useCallback(() => {
    onUserNavigationRef.current?.()
  }, [])
  const [marks] = useState(createProgrammaticScrollMarks)
  const scrollTo = useCallback(
    (offset: number) => {
      const element = scrollRef.current
      const previous = element?.scrollTop
      if (element) {
        element.scrollTop = offset
      }
      if (element && element.scrollTop !== previous) {
        marks.mark(element.scrollTop)
      }
    },
    [marks]
  )
  const scrollToEnd = useCallback(() => scrollTo(scrollRef.current?.scrollHeight ?? 0), [scrollTo])
  const recordApplicationGeometry = useCallback((geometry: ScrollGeometry) => {
    pendingApplicationGeometryRef.current = geometry
  }, [])
  const takePendingApplicationGeometry = useCallback(() => {
    const geometry = pendingApplicationGeometryRef.current
    pendingApplicationGeometryRef.current = null
    return geometry
  }, [])
  const scroll = useNativeChatTranscriptScroll({
    scrollRef,
    contentRef,
    ...input,
    showsTailRow: false,
    alignToViewportTop: useCallback(
      (row: HTMLElement, edge?: 'start' | 'end', inset = 0) => {
        const scroller = scrollRef.current
        if (!scroller) {
          return
        }
        const scrollerRect = scroller.getBoundingClientRect()
        // Unscale rect deltas when an ancestor animates with transform: scale() (e.g. popover zoom-in-95).
        const scale = scroller.offsetHeight > 0 ? scrollerRect.height / scroller.offsetHeight : 1
        const visualDelta = row.getBoundingClientRect().top - scrollerRect.top
        const layoutDelta = scale > 0 ? visualDelta / scale : visualDelta
        const rowTop = layoutDelta + scroller.scrollTop
        if (edge === 'end') {
          // The row's end at the viewport's bottom, for a row taller than the room below the header.
          scrollTo(Math.max(0, rowTop + row.offsetHeight - scroller.clientHeight))
          return
        }
        const stickyTop = Number.parseFloat(scroller.style.scrollPaddingTop) || 0
        scrollTo(Math.max(0, rowTop - stickyTop - inset))
      },
      [scrollTo]
    ),
    isAlignPending: useCallback(() => false, []),
    scrollToEnd,
    restoreScrollOffset: scrollTo,
    takePendingApplicationGeometry,
    consumeProgrammaticScroll: useCallback(
      (event: Event, previous: ScrollGeometry | null) => {
        const element = scrollRef.current
        if (!element) {
          return false
        }
        const geometry = geometryOf(element)
        const marked = marks.consume(
          event,
          geometry.scrollTop,
          Math.max(0, geometry.scrollHeight - geometry.clientHeight)
        )
        // Growing the viewport can clamp it to the tail without any reader input.
        return (
          marked ||
          (preserveReaderOnViewportResize &&
            previous !== null &&
            geometry.clientHeight > previous.clientHeight &&
            geometry.scrollTop < previous.scrollTop &&
            isNearBottom(geometry, NATIVE_CHAT_FOLLOW_REARM_PX))
        )
      },
      [marks, preserveReaderOnViewportResize]
    ),
    reconcileReaderScroll: noop
  })
  const toolRunScroll = useNativeChatToolRunScroll(
    scrollRef,
    input.isVisible,
    { markProgrammaticScroll: marks.mark },
    scroll
  )
  const {
    onScroll: recordAnchor,
    resetAnchor: resetReaderAnchor,
    shiftAnchor: shiftReaderAnchor
  } = useBotTranscriptReaderAnchor({
    scrollRef,
    contentRef,
    followingEnd: scroll.isFollowingEnd,
    scrollTo,
    enabled: !disableReaderAnchor,
    suspendedRef: readerAnchorSuspendedRef
  })
  const followScroll = scroll.onScroll
  const onScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      followScroll(event)
      recordAnchor()
    },
    [followScroll, recordAnchor]
  )
  const {
    forwardedGesture: scrollForwardedGesture,
    scrollMessageToTop: baseScrollMessageToTop,
    scrollToBottom: baseScrollToBottom
  } = scroll
  const onScrollGesture = useCallback(
    (gesture: ReaderGesture) => {
      scrollForwardedGesture(gesture)
      notifyUserNavigation()
    },
    [notifyUserNavigation, scrollForwardedGesture]
  )
  const reader = useNativeChatReaderScrollInput(scrollRef, {
    onReaderScroll: noop,
    onLeaveEnd: scroll.readerLeavesEnd,
    onScrollGesture
  })
  const { revealFindMatch: baseRevealFindMatch } = reader
  const revealFindMatch = useCallback(
    (...args: Parameters<typeof baseRevealFindMatch>) => {
      const result = baseRevealFindMatch(...args)
      notifyUserNavigation()
      return result
    },
    [baseRevealFindMatch, notifyUserNavigation]
  )
  const jumpToLatest = useCallback(
    (reason?: 'send') => {
      baseScrollToBottom(reason)
      notifyUserNavigation()
    },
    [baseScrollToBottom, notifyUserNavigation]
  )
  const scrollMessageToTop = useCallback(
    (row: HTMLElement, edge?: 'start' | 'end', inset?: number) => {
      baseScrollMessageToTop(row, edge, inset)
      notifyUserNavigation()
    },
    [baseScrollMessageToTop, notifyUserNavigation]
  )
  // Group transcripts render every loaded row, so a reply can jump directly to its original.
  const revealMessage = useCallback(
    ({ messageId }: NativeChatRevealMessage, probe: boolean) => {
      const row = contentRef.current?.querySelector<HTMLElement>(
        `[data-native-chat-message-id="${CSS.escape(messageId)}"]`
      )
      if (row && !probe) {
        scrollMessageToTop(row)
      }
      return row ? messageId : null
    },
    [scrollMessageToTop]
  )
  useNativeChatMessageRevealAnswer(scrollRef, rows ? revealMessage : null)
  // A message drawn or gone makes a reply ask again whether its original is here.
  useEffect(
    () => rows?.subscribe(() => announceNativeChatMessagesChanged(scrollRef.current)),
    [rows]
  )
  const transcriptRef = useMemo(
    () => ({
      current: {
        revealFindMatch,
        messageCopyText: rows?.messageCopyText ?? noCopyText,
        messageReplyBot: rows?.messageReplyBot
      }
    }),
    [revealFindMatch, rows]
  )
  return {
    scrollRef,
    contentRef,
    scrollerProps: { ...reader.scrollerProps, onScroll },
    toolRunScroll,
    showJump: scroll.showJump,
    jumpToLatest,
    readerAtEnd: scroll.readerAtEnd,
    isFollowingEnd: scroll.isFollowingEnd,
    leaveEnd: scroll.readerLeavesEnd,
    scrollToEnd,
    recordApplicationGeometry,
    resetReaderAnchor,
    shiftReaderAnchor,
    readerAnchorSuspendedRef,
    onUserNavigationRef,
    forwardedGesture: reader.forwardedGesture,
    transcriptRef,
    scrollMessageToTop,
    programmaticScrollMarks: marks
  }
}
