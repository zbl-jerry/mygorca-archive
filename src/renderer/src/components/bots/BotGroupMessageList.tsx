import { Fragment, useCallback, useLayoutEffect, useRef } from 'react'
import { defaultRangeExtractor, elementScroll, type Range } from '@tanstack/react-virtual'
import { useWindowedVirtualizer } from '@/lib/list-interaction/use-windowed-command-virtualizer'
import type { ProgrammaticScrollMarks } from '@/lib/list-interaction/virtualized-scrolling/programmatic-scroll-marks'
import type { BotGroup, BotGroupMessage } from '../../../../shared/bots/bot-group'
import type { NativeChatMessage } from '../../../../shared/native-chat/native-chat-types'
import { MessageRow } from '../native-chat/messages/rows/NativeChatMessageRow'
import {
  geometryOf,
  type ScrollGeometry
} from '../native-chat/viewport/scroll/native-chat-autoscroll'
import { measureNativeChatRowElement } from '../native-chat/viewport/virtualization/use-native-chat-kept-row-sizes'
import { useNativeChatRowMeasure } from '../native-chat/viewport/virtualization/use-native-chat-row-measure'
import {
  hasUnseenScrollWrite,
  useNativeChatScrollMargin
} from '../native-chat/viewport/virtualization/use-native-chat-scroll-margin'
import {
  useBotGroupKeptRowSizesEffects,
  useBotGroupKeptRowSizesState,
  useBotGroupReadingAnchor
} from './use-bot-group-reading-anchor'
import type { BotGroupRoomLinks } from './use-bot-group-room-links'
import type { useBotGroupFileContexts } from './BotGroupTranscriptOwner'
import type { BotGroupSession } from './BotGroupSessionReader'
import type { BotGroupTranscriptRows } from './bot-group-transcript-rows'
import { BotGroupPeerRequestLine } from './BotGroupPeerRequestLine'
import { BotGroupTurn } from './BotGroupTurn'
import { BotGroupRemoteAsk } from './BotGroupRemoteAsk'

const BOT_GROUP_WINDOW_OVERSCAN = 6

type TimelineMessage = BotGroupMessage & { detached?: true }
type BotGroupFileContexts = ReturnType<typeof useBotGroupFileContexts>
type BotGroupFileContext = BotGroupFileContexts extends ReadonlyMap<string, infer V> ? V : never

export function BotGroupMessageList({
  messages,
  hostId,
  groupId,
  threadId,
  tabId,
  isVisible,
  findActive,
  scrollRef,
  contentRef,
  programmaticScrollMarks,
  readerAtEnd,
  isFollowingEnd,
  leaveEnd,
  scrollToEnd,
  recordApplicationGeometry,
  resetReaderAnchor,
  shiftReaderAnchor,
  readerAnchorSuspendedRef,
  onUserNavigationRef,
  ownerRows,
  roomContext,
  fileContexts,
  roomLinks,
  roomRows,
  sessions,
  onStop,
  onReply,
  scrollMessageToTop
}: {
  messages: readonly TimelineMessage[]
  hostId: BotGroup['hostId']
  groupId: string
  threadId: string | undefined
  tabId: string
  isVisible: boolean
  findActive: boolean
  scrollRef: React.RefObject<HTMLDivElement | null>
  contentRef: React.RefObject<HTMLDivElement | null>
  programmaticScrollMarks: ProgrammaticScrollMarks
  readerAtEnd: () => boolean
  isFollowingEnd: () => boolean
  leaveEnd: () => void
  scrollToEnd: () => void
  recordApplicationGeometry: (geometry: ScrollGeometry) => void
  resetReaderAnchor: () => void
  shiftReaderAnchor: (delta: number) => void
  readerAnchorSuspendedRef: React.RefObject<boolean>
  onUserNavigationRef: React.RefObject<(() => void) | null>
  ownerRows: ReadonlyMap<string, NativeChatMessage>
  roomContext: BotGroupFileContext | null
  fileContexts: ReadonlyMap<string, BotGroupFileContext>
  roomLinks: BotGroupRoomLinks
  roomRows: BotGroupTranscriptRows
  sessions: ReadonlyMap<string, BotGroupSession>
  onStop: (botId?: string) => void
  onReply: (botId: string) => void
  scrollMessageToTop: (row: HTMLElement, edge?: 'start' | 'end', inset?: number) => void
}): React.JSX.Element {
  const virtualizerScrollOffset = useRef<(() => number | null | undefined) | null>(null)
  const { scrollMargin, sizerRef } = useNativeChatScrollMargin({
    scrollRef,
    isVisible,
    programmaticScrollMarks,
    scrollOffset: virtualizerScrollOffset
  })
  const getItemKey = useCallback((index: number) => messages[index]?.id ?? index, [messages])
  const estimateSize = useCallback(
    (index: number) => {
      const message = messages[index]
      if (!message) {
        return 140
      }
      return 120 + message.turns.length * 180 + (message.remoteAsks?.length ?? 0) * 80
    },
    [messages]
  )
  // Unfold all loaded rows only while DOM Find-in-chat has an active query.
  const rangeExtractor = useCallback(
    (range: Range) =>
      findActive
        ? Array.from({ length: range.count }, (_, index) => index)
        : defaultRangeExtractor(range),
    [findActive]
  )
  const restoredAnchorKeyRef = useRef<string | null>(null)
  const keptRowSizes = useBotGroupKeptRowSizesState()
  const { virtualizer, virtualItems, totalSize } = useWindowedVirtualizer(
    {
      count: messages.length,
      getScrollElement: () => scrollRef.current,
      estimateSize,
      getItemKey,
      measureElement: measureNativeChatRowElement,
      initialMeasurementsCache: keptRowSizes.initialMeasurementsCache,
      rangeExtractor,
      overscan: BOT_GROUP_WINDOW_OVERSCAN,
      gap: 0,
      scrollMargin,
      useCachedMeasurements: !isVisible,
      anchorTo: 'end',
      followOnAppend: false,
      scrollEndThreshold: -1,
      scrollToFn: (offset, options, instance) => {
        const element = instance.scrollElement
        const previous = element?.scrollTop
        elementScroll(offset, options, instance)
        const landing = element?.scrollTop
        if (element && previous !== undefined && landing !== undefined && landing !== previous) {
          programmaticScrollMarks.mark(landing)
          recordApplicationGeometry(geometryOf(element))
          shiftReaderAnchor(landing - previous)
        }
      }
    },
    (item, _delta, instance) => {
      if (isFollowingEnd()) {
        return false
      }
      // Do not shift scrollTop when the restored anchor row first measures above the fold.
      if (
        restoredAnchorKeyRef.current !== null &&
        String(item.key) === restoredAnchorKeyRef.current
      ) {
        restoredAnchorKeyRef.current = null
        return false
      }
      const offset = instance.scrollOffset ?? 0
      if (hasUnseenScrollWrite(offset, scrollRef.current)) {
        return false
      }
      const firstMeasure = !instance.itemSizeCache.has(item.key)
      return firstMeasure
        ? item.start < offset
        : item.end <= offset && instance.scrollDirection !== 'backward'
    }
  )
  useLayoutEffect(() => {
    virtualizerScrollOffset.current = () => virtualizer.scrollOffset
  }, [virtualizer])
  // Re-pin following readers when same-frame shrink+grow swaps leave totalSize changed.
  useLayoutEffect(() => {
    const element = scrollRef.current
    if (!isVisible || !isFollowingEnd() || !element) {
      return
    }
    const previous = element.scrollTop
    scrollToEnd()
    if (element.scrollTop !== previous) {
      recordApplicationGeometry(geometryOf(element))
    }
  }, [isFollowingEnd, isVisible, recordApplicationGeometry, scrollRef, scrollToEnd, totalSize])
  useBotGroupKeptRowSizesEffects({
    saved: keptRowSizes.saved,
    write: keptRowSizes.write,
    virtualizer,
    isVisible,
    messages
  })
  useBotGroupReadingAnchor({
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
  })
  const measureRow = useNativeChatRowMeasure(virtualizer, isVisible)

  return (
    <div ref={sizerRef} data-bot-group-window className="relative w-full">
      {virtualItems.map((item, position) => {
        const message = messages[item.index]
        if (!message) {
          return null
        }
        const previousEnd = virtualItems[position - 1]?.end ?? scrollMargin
        return (
          <Fragment key={item.key}>
            <div aria-hidden style={{ height: Math.max(0, item.start - previousEnd) }} />
            <div data-index={item.index} ref={measureRow} className="w-full">
              <div
                className={
                  item.index < messages.length - 1
                    ? 'space-y-5 pb-6 empty:hidden'
                    : 'space-y-5 empty:hidden'
                }
              >
                {message.detached ? null : ownerRows.has(message.id) ? (
                  <MessageRow
                    message={ownerRows.get(message.id)!}
                    expandSignal={false}
                    structuredAttachments
                    runtimeContext={roomContext?.runtimeContext ?? null}
                    onScrollMessageToTop={scrollMessageToTop}
                  />
                ) : message.fromItems && message.turns.length === 1 ? null : (
                  <BotGroupPeerRequestLine message={message} />
                )}
                {message.turns.map((turn) => (
                  <BotGroupTurn
                    key={turn.operationId}
                    hostId={hostId}
                    groupId={groupId}
                    threadId={threadId}
                    turn={turn}
                    line={message.fromItems && message.turns.length === 1 ? message : undefined}
                    detached={message.detached}
                    tabId={tabId}
                    isVisible={isVisible}
                    files={fileContexts.get(turn.botId) ?? null}
                    roomLinks={roomLinks}
                    roomRows={roomRows}
                    session={sessions.get(turn.sessionId)}
                    onStop={onStop}
                    onReply={onReply}
                    scrollMessageToTop={scrollMessageToTop}
                  />
                ))}
                {message.remoteAsks?.map((ask) => (
                  <BotGroupRemoteAsk key={ask.requestId} ask={ask} />
                ))}
              </div>
            </div>
          </Fragment>
        )
      })}
      <div
        aria-hidden
        style={{
          height: Math.max(
            0,
            totalSize - ((virtualItems.at(-1)?.end ?? scrollMargin) - scrollMargin)
          )
        }}
      />
    </div>
  )
}
