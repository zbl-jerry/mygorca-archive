// @vitest-environment happy-dom
import { useRef } from 'react'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import { createProgrammaticScrollMarks } from '@/lib/list-interaction/virtualized-scrolling/programmatic-scroll-marks'
import {
  NativeChatViewTabContext,
  readNativeChatViewMemory,
  releaseNativeChatViewTabs,
  writeNativeChatViewMemory,
  type NativeChatViewTab
} from '../native-chat/pane/ownership/native-chat-view-memory'
import { NativeChatPaneLifetime } from '../native-chat/pane/ownership/native-chat-pane-lifetime'
import {
  NATIVE_CHAT_VISUAL_HEADER_HEIGHT,
  rememberVisualHeight
} from '../native-chat/media/visuals/NativeChatVisualFrame'
import { nativeChatVisualKey } from '../native-chat/media/visuals/native-chat-visual-read-client'
import type * as NativeChatVisualReadClientModule from '../native-chat/media/visuals/native-chat-visual-read-client'
import { NativeChatInlineVisual } from '../native-chat/media/visuals/NativeChatInlineVisual'
import {
  useBotGroupReadingAnchor,
  type BotGroupAnchorVirtualizer,
  type BotGroupReadingAnchor
} from './use-bot-group-reading-anchor'
import { useBotTranscriptReaderAnchor } from './use-bot-transcript-reader-anchor'

vi.mock('../native-chat/media/images/native-chat-image-visibility', () => ({
  observeTranscriptVisibility: () => () => {}
}))

vi.mock('../native-chat/media/visuals/native-chat-visual-read-client', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeChatVisualReadClientModule>()
  return {
    ...actual,
    peekCachedNativeChatVisual: () => null,
    readNativeChatVisual: vi.fn(async () => ({
      ok: false as const,
      reason: 'unavailable' as const
    }))
  }
})

type ResizeCallback = () => void
let resizeCallbacks: ResizeCallback[] = []
let observedElements = new Set<Element>()

class FakeResizeObserver {
  private readonly callback: ResizeCallback
  constructor(callback: ResizeCallback) {
    this.callback = callback
    resizeCallbacks.push(callback)
  }
  observe(element: Element): void {
    observedElements.add(element)
  }
  unobserve(): void {}
  disconnect(): void {
    resizeCallbacks = resizeCallbacks.filter((entry) => entry !== this.callback)
  }
}

function createClampingScroller(initialScrollHeight: number, initialClientHeight: number) {
  let scrollTop = 0
  let scrollHeight = initialScrollHeight
  let clientHeight = initialClientHeight
  const element = document.createElement('div')
  Object.defineProperty(element, 'clientHeight', {
    configurable: true,
    get: () => clientHeight
  })
  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight
  })
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      const max = Math.max(0, scrollHeight - clientHeight)
      scrollTop = Math.max(0, Math.min(value, max))
    }
  })
  return {
    element,
    setScrollHeight: (next: number) => {
      scrollHeight = next
    },
    setClientHeight: (next: number) => {
      clientHeight = next
    },
    getScrollTop: () => scrollTop,
    setRawScrollTop: (next: number) => {
      scrollTop = next
    }
  }
}

function makeFakeVirtualizer(
  scrollElement: HTMLDivElement,
  rowOffsets: Record<string, { index: number; start: number; size: number }>
): BotGroupAnchorVirtualizer {
  const items = Object.entries(rowOffsets)
    .map(([key, row]) => ({
      key,
      index: row.index,
      start: row.start,
      size: row.size,
      end: row.start + row.size,
      lane: 0
    }))
    .sort((a, b) => a.index - b.index)
  return {
    scrollElement,
    measurementsCache: items,
    getVirtualItemForOffset: (offset: number) =>
      items.find((item) => offset >= item.start && offset < item.end)
  }
}

function setupAnchorHarness(options?: {
  onUserNavigationRef?: { current: (() => void) | null }
  readerAtEnd?: () => boolean
  setupDom?: (scroller: HTMLDivElement, content: HTMLDivElement) => void
}) {
  const scroller = createClampingScroller(1200, 600)
  const content = document.createElement('div')
  options?.setupDom?.(scroller.element, content)
  const virtualizer = makeFakeVirtualizer(scroller.element, {
    m1: { index: 0, start: 0, size: 300 },
    m2: { index: 1, start: 300, size: 600 }
  })
  const resetReaderAnchor = vi.fn()
  const suspendedRef = { current: false }
  const restoredKeyRef: { current: string | null } = { current: null }
  function Harness() {
    useBotGroupReadingAnchor({
      messages: [{ id: 'm1' }, { id: 'm2' }],
      isVisible: true,
      scrollRef: useRef<HTMLDivElement | null>(scroller.element),
      contentRef: useRef<HTMLDivElement | null>(content),
      virtualizer,
      totalSize: 1200,
      scrollMargin: 0,
      programmaticScrollMarks: createProgrammaticScrollMarks(),
      readerAtEnd: options?.readerAtEnd ?? (() => false),
      leaveEnd: vi.fn(),
      resetReaderAnchor,
      readerAnchorSuspendedRef: suspendedRef,
      restoredAnchorKeyRef: restoredKeyRef,
      onUserNavigationRef: options?.onUserNavigationRef
    })
    return null
  }
  const mount = () =>
    render(
      <NativeChatViewTabContext.Provider value={TEST_TAB}>
        <Harness />
      </NativeChatViewTabContext.Provider>
    )
  return { scroller, content, resetReaderAnchor, suspendedRef, mount }
}

const TEST_TAB: NativeChatViewTab = { tabId: 'bot-group-tab-1', worktreeId: 'wt-bg-1' }

beforeEach(() => {
  resizeCallbacks = []
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  const testTab: Tab = {
    id: TEST_TAB.tabId,
    entityId: 'g-1',
    worktreeId: TEST_TAB.worktreeId,
    executionHostId: 'local',
    groupId: 'group-1',
    contentType: 'room',
    label: 'Group',
    customLabel: null,
    color: null,
    sortOrder: 0,
    createdAt: 1
  }
  useAppStore.setState({
    unifiedTabsByWorktree: {
      [TEST_TAB.worktreeId]: [testTab]
    }
  })
})

afterEach(() => {
  cleanup()
  releaseNativeChatViewTabs([TEST_TAB.tabId])
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function flushResize(): void {
  act(() => {
    for (const callback of resizeCallbacks.slice()) {
      callback()
    }
  })
}

it('keeps a clamped detached restore alive across visual expansion and preserves the saved anchor on unmount', () => {
  const savedAnchor: BotGroupReadingAnchor = { atEnd: false, messageId: 'm2', offsetInRow: 500 }
  writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', savedAnchor)

  const scroller = createClampingScroller(1200, 600)
  const content = document.createElement('div')
  const virtualizer = makeFakeVirtualizer(scroller.element, {
    m1: { index: 0, start: 0, size: 300 },
    m2: { index: 1, start: 300, size: 600 }
  })
  const marks = createProgrammaticScrollMarks()
  const resetReaderAnchor = vi.fn()
  const leaveEnd = vi.fn()
  const suspendedRef = { current: false }
  const restoredKeyRef: { current: string | null } = { current: null }
  let following = true
  leaveEnd.mockImplementation(() => {
    following = false
  })

  function Harness() {
    const scrollRef = useRef<HTMLDivElement | null>(scroller.element)
    const contentRef = useRef<HTMLDivElement | null>(content)
    useBotGroupReadingAnchor({
      messages: [{ id: 'm1' }, { id: 'm2' }],
      isVisible: true,
      scrollRef,
      contentRef,
      virtualizer,
      totalSize: 1200,
      scrollMargin: 0,
      programmaticScrollMarks: marks,
      readerAtEnd: () => following || scroller.getScrollTop() >= 596,
      leaveEnd,
      resetReaderAnchor,
      readerAnchorSuspendedRef: suspendedRef,
      restoredAnchorKeyRef: restoredKeyRef
    })
    return null
  }

  const clampedUnmount = render(
    <NativeChatViewTabContext.Provider value={TEST_TAB}>
      <Harness />
    </NativeChatViewTabContext.Provider>
  )
  // Desired offset is 300 + 500 = 800, clamped to 1200 - 600 = 600.
  expect(scroller.getScrollTop()).toBe(600)
  expect(suspendedRef.current).toBe(true)
  expect(resetReaderAnchor).not.toHaveBeenCalled()

  // Simulate async clamped scroll event; must not overwrite the saved detached anchor.
  act(() => {
    scroller.element.dispatchEvent(new Event('scroll'))
  })
  clampedUnmount.unmount()
  expect(
    readNativeChatViewMemory<BotGroupReadingAnchor>(TEST_TAB, 'bot-group-reading-anchor')
  ).toEqual(savedAnchor)

  // Remount and expand the inline visual so the viewport can reach 800.
  suspendedRef.current = false
  following = true
  const expandedView = render(
    <NativeChatViewTabContext.Provider value={TEST_TAB}>
      <Harness />
    </NativeChatViewTabContext.Provider>
  )
  expect(scroller.getScrollTop()).toBe(600)
  expect(suspendedRef.current).toBe(true)

  scroller.setScrollHeight(1640)
  flushResize()
  expect(scroller.getScrollTop()).toBe(800)
  expect(suspendedRef.current).toBe(false)
  expect(resetReaderAnchor).toHaveBeenCalledTimes(1)
  expandedView.unmount()
})

it('cancels a pending clamped restore on user wheel input', () => {
  writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', {
    atEnd: false,
    messageId: 'm2',
    offsetInRow: 500
  })
  const { scroller, resetReaderAnchor, suspendedRef, mount } = setupAnchorHarness()
  mount()
  expect(scroller.getScrollTop()).toBe(600)
  expect(suspendedRef.current).toBe(true)

  act(() => {
    fireEvent.wheel(scroller.element, { deltaY: -40 })
  })
  expect(suspendedRef.current).toBe(false)
  expect(resetReaderAnchor).toHaveBeenCalledTimes(1)

  scroller.setScrollHeight(1640)
  flushResize()
  expect(scroller.getScrollTop()).toBe(600)
})

it('captures the current anchor when input cancels a clamped restore and retries on viewport shrink', () => {
  writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', {
    atEnd: false,
    messageId: 'm2',
    offsetInRow: 500
  })
  observedElements = new Set()
  const { scroller, suspendedRef, mount } = setupAnchorHarness()
  const first = mount()
  expect(observedElements.has(scroller.element)).toBe(true)
  expect(scroller.getScrollTop()).toBe(600)
  // Downward wheel at clamp leaves scrollTop unchanged; unmount must save offset 300, not 500.
  act(() => {
    fireEvent.wheel(scroller.element, { deltaY: 40 })
  })
  first.unmount()
  expect(
    readNativeChatViewMemory<BotGroupReadingAnchor>(TEST_TAB, 'bot-group-reading-anchor')
  ).toEqual({ atEnd: false, messageId: 'm2', offsetInRow: 300 })

  writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', {
    atEnd: false,
    messageId: 'm2',
    offsetInRow: 500
  })
  suspendedRef.current = false
  const second = mount()
  expect(scroller.getScrollTop()).toBe(600)
  expect(suspendedRef.current).toBe(true)
  scroller.setClientHeight(400)
  flushResize()
  expect(scroller.getScrollTop()).toBe(800)
  expect(suspendedRef.current).toBe(false)
  second.unmount()
})

it('uses unclamped row start for offsetInRow 0 restores and keeps suspension across rerenders', () => {
  writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', {
    atEnd: false,
    messageId: 'm2',
    offsetInRow: 0
  })

  const scroller = createClampingScroller(1200, 600)
  const content = document.createElement('div')
  const virtualizer = makeFakeVirtualizer(scroller.element, {
    m1: { index: 0, start: 0, size: 800 },
    m2: { index: 1, start: 800, size: 400 }
  })
  const marks = createProgrammaticScrollMarks()
  const resetReaderAnchor = vi.fn()
  const suspendedRef = { current: false }
  const restoredKeyRef: { current: string | null } = { current: null }

  function Harness({ totalSize }: { totalSize: number }) {
    const scrollRef = useRef<HTMLDivElement | null>(scroller.element)
    const contentRef = useRef<HTMLDivElement | null>(content)
    useBotGroupReadingAnchor({
      messages: [{ id: 'm1' }, { id: 'm2' }],
      isVisible: true,
      scrollRef,
      contentRef,
      virtualizer,
      totalSize,
      scrollMargin: 0,
      programmaticScrollMarks: marks,
      readerAtEnd: () => false,
      leaveEnd: vi.fn(),
      resetReaderAnchor,
      readerAnchorSuspendedRef: suspendedRef,
      restoredAnchorKeyRef: restoredKeyRef
    })
    return null
  }

  const view = render(
    <NativeChatViewTabContext.Provider value={TEST_TAB}>
      <Harness totalSize={1200} />
    </NativeChatViewTabContext.Provider>
  )
  // Desired unclamped start is 800, clamped to 600; must remain pending.
  expect(scroller.getScrollTop()).toBe(600)
  expect(suspendedRef.current).toBe(true)
  expect(resetReaderAnchor).not.toHaveBeenCalled()

  // An ordinary rerender must not clear suspension while the restore is still pending.
  view.rerender(
    <NativeChatViewTabContext.Provider value={TEST_TAB}>
      <Harness totalSize={1201} />
    </NativeChatViewTabContext.Provider>
  )
  expect(suspendedRef.current).toBe(true)
  expect(resetReaderAnchor).not.toHaveBeenCalled()

  scroller.setScrollHeight(1640)
  flushResize()
  expect(scroller.getScrollTop()).toBe(800)
  expect(suspendedRef.current).toBe(false)
  expect(resetReaderAnchor).toHaveBeenCalledTimes(1)
})

it('cancels a pending clamped restore on forwarded iframe input or Find navigation', () => {
  writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', {
    atEnd: false,
    messageId: 'm2',
    offsetInRow: 500
  })
  const onUserNavigationRef: { current: (() => void) | null } = { current: null }
  const { scroller, resetReaderAnchor, suspendedRef, mount } = setupAnchorHarness({
    onUserNavigationRef
  })
  mount()
  expect(scroller.getScrollTop()).toBe(600)
  expect(suspendedRef.current).toBe(true)

  act(() => {
    scroller.element.scrollTop = 420
    onUserNavigationRef.current?.()
  })
  expect(suspendedRef.current).toBe(false)
  expect(resetReaderAnchor).toHaveBeenCalledTimes(1)

  scroller.setScrollHeight(1640)
  flushResize()
  expect(scroller.getScrollTop()).toBe(420)
})

it('skips aria-hidden virtual spacers and compensates intra-row visual expansion once', () => {
  const scroller = createClampingScroller(1800, 400)
  scroller.setRawScrollTop(300)
  const content = document.createElement('div')
  const windowEl = document.createElement('div')
  const spacer = document.createElement('div')
  spacer.setAttribute('aria-hidden', 'true')
  const row = document.createElement('div')
  row.dataset.index = '0'
  const intro = document.createElement('p')
  const visual = document.createElement('div')
  const trailing = document.createElement('p')
  row.append(intro, visual, trailing)
  windowEl.append(spacer, row)
  content.append(windowEl)
  scroller.element.append(content)
  document.body.append(scroller.element)

  let visualExtra = 0
  const rect = (top: number, height: number): DOMRect => ({
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 600,
    width: 600,
    height,
    toJSON: () => ({})
  })
  const mockRect = (el: Element, read: () => DOMRect) => {
    vi.spyOn(el, 'getBoundingClientRect').mockImplementation(read)
    vi.spyOn(el, 'getClientRects').mockImplementation((): DOMRectList => {
      const box = read()
      return Object.assign([box], {
        item: (index: number) => (index === 0 ? box : null)
      })
    })
  }
  Object.defineProperty(scroller.element, 'offsetHeight', { configurable: true, get: () => 400 })
  mockRect(scroller.element, () => rect(0, 400))
  mockRect(content, () => rect(-scroller.getScrollTop(), 1800 + visualExtra))
  mockRect(windowEl, () => rect(-scroller.getScrollTop(), 1800 + visualExtra))
  mockRect(spacer, () => rect(-scroller.getScrollTop(), 350))
  mockRect(row, () => rect(-scroller.getScrollTop(), 1200 + visualExtra))
  mockRect(intro, () => rect(-scroller.getScrollTop(), 100))
  mockRect(visual, () => rect(100 - scroller.getScrollTop(), 160 + visualExtra))
  mockRect(trailing, () => rect(320 + visualExtra - scroller.getScrollTop(), 200))

  const scrollTo = vi.fn((offset: number) => {
    scroller.element.scrollTop = offset
  })
  let api: { onScroll: () => void; resetAnchor: () => void } | null = null
  function Harness() {
    const scrollRef = useRef<HTMLDivElement | null>(scroller.element)
    const contentRef = useRef<HTMLDivElement | null>(content)
    api = useBotTranscriptReaderAnchor({
      scrollRef,
      contentRef,
      followingEnd: () => false,
      scrollTo
    })
    return null
  }

  try {
    render(<Harness />)
    act(() => {
      api?.onScroll()
    })

    visualExtra = 440
    scroller.setScrollHeight(1800 + visualExtra)
    flushResize()
    expect(scrollTo).toHaveBeenCalledTimes(1)
    expect(scrollTo).toHaveBeenCalledWith(740)
    expect(scroller.getScrollTop()).toBe(740)

    // A second resize at the compensated offset must not double-compensate.
    flushResize()
    expect(scrollTo).toHaveBeenCalledTimes(1)
  } finally {
    scroller.element.remove()
  }
})

it('uses remembered visual height plus header height for hidden placeholders without mounting iframes', () => {
  const owner = {
    target: { kind: 'local' as const },
    sessionId: 'session-bot-group',
    worktreeId: TEST_TAB.worktreeId,
    tabId: TEST_TAB.tabId
  }
  const file = 'report.html'
  const key = nativeChatVisualKey({ target: owner.target, sessionId: owner.sessionId, file })
  rememberVisualHeight(key, 420)

  const { container, getByRole } = render(
    <TooltipProvider>
      <NativeChatPaneLifetime isVisible={false} conversationKey={owner.sessionId}>
        <NativeChatInlineVisual owner={owner} file={file} title="Report" />
      </NativeChatPaneLifetime>
    </TooltipProvider>
  )

  expect(container.querySelectorAll('iframe').length).toBe(0)
  const placeholder = getByRole('status')
  expect(placeholder.style.height).toBe(`${420 + NATIVE_CHAT_VISUAL_HEADER_HEIGHT}px`)
})

it('persists atEnd when navigation cancels a clamped restore without changing scrollTop', () => {
  writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', {
    atEnd: false,
    messageId: 'm2',
    offsetInRow: 500
  })
  const onUserNavigationRef: { current: (() => void) | null } = { current: null }
  let atEnd = false
  const { scroller, resetReaderAnchor, suspendedRef, mount } = setupAnchorHarness({
    onUserNavigationRef,
    readerAtEnd: () => atEnd
  })
  const view = mount()
  // Clamped at 600 while desired is 800.
  expect(scroller.getScrollTop()).toBe(600)
  expect(suspendedRef.current).toBe(true)

  act(() => {
    atEnd = true
    onUserNavigationRef.current?.()
  })
  expect(suspendedRef.current).toBe(false)
  expect(resetReaderAnchor).toHaveBeenCalledTimes(1)
  view.unmount()
  expect(
    readNativeChatViewMemory<BotGroupReadingAnchor>(TEST_TAB, 'bot-group-reading-anchor')
  ).toEqual({ atEnd: true })
})

it('ignores wheel, pointerdown, and arrow keys consumed by horizontally scrollable content', () => {
  writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', {
    atEnd: false,
    messageId: 'm2',
    offsetInRow: 500
  })
  const codeBlock = document.createElement('pre')
  codeBlock.style.overflowX = 'auto'
  Object.defineProperty(codeBlock, 'scrollWidth', { configurable: true, get: () => 800 })
  Object.defineProperty(codeBlock, 'clientWidth', { configurable: true, get: () => 300 })
  const codeChild = document.createElement('code')
  codeBlock.append(codeChild)
  const { scroller, resetReaderAnchor, suspendedRef, mount } = setupAnchorHarness({
    setupDom: (el, content) => {
      content.append(codeBlock)
      el.append(content)
      document.body.append(el)
    }
  })

  try {
    mount()
    expect(suspendedRef.current).toBe(true)

    act(() => {
      // happy-dom's WheelEvent constructor drops MouseEventInit.ctrlKey, so define it on the event.
      const ctrlWheel = new WheelEvent('wheel', { deltaY: -40, bubbles: true })
      Object.defineProperty(ctrlWheel, 'ctrlKey', { value: true })
      scroller.element.dispatchEvent(ctrlWheel)
      fireEvent.wheel(codeChild, { deltaX: 40, deltaY: 0 })
      fireEvent.wheel(codeChild, { deltaX: 40, deltaY: 10 })
      fireEvent.pointerDown(codeChild)
      fireEvent.keyDown(codeChild, { key: 'ArrowDown' })
    })
    expect(suspendedRef.current).toBe(true)
    expect(resetReaderAnchor).not.toHaveBeenCalled()

    act(() => {
      fireEvent.wheel(scroller.element, { deltaY: -40 })
    })
    expect(suspendedRef.current).toBe(false)
    expect(resetReaderAnchor).toHaveBeenCalledTimes(1)
  } finally {
    scroller.element.remove()
  }
})

it('excludes virtualizer above-fold shifts via shiftAnchor while still compensating visible growth', () => {
  const scroller = createClampingScroller(2000, 400)
  scroller.setRawScrollTop(300)
  const content = document.createElement('div')
  const row = document.createElement('div')
  row.dataset.index = '0'
  content.append(row)
  scroller.element.append(content)
  document.body.append(scroller.element)

  let rowTopShift = 0
  const rect = (top: number, height: number): DOMRect => ({
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 600,
    width: 600,
    height,
    toJSON: () => ({})
  })
  const mockRect = (el: Element, read: () => DOMRect) => {
    vi.spyOn(el, 'getBoundingClientRect').mockImplementation(read)
    vi.spyOn(el, 'getClientRects').mockImplementation((): DOMRectList => {
      const box = read()
      return Object.assign([box], {
        item: (index: number) => (index === 0 ? box : null)
      })
    })
  }
  Object.defineProperty(scroller.element, 'offsetHeight', { configurable: true, get: () => 400 })
  mockRect(scroller.element, () => rect(0, 400))
  mockRect(content, () => rect(-scroller.getScrollTop(), 2000 + rowTopShift))
  mockRect(row, () => rect(rowTopShift - scroller.getScrollTop(), 800))

  const scrollTo = vi.fn((offset: number) => {
    scroller.element.scrollTop = offset
  })
  let api: {
    onScroll: () => void
    resetAnchor: () => void
    shiftAnchor: (delta: number) => void
  } | null = null
  function Harness() {
    const scrollRef = useRef<HTMLDivElement | null>(scroller.element)
    const contentRef = useRef<HTMLDivElement | null>(content)
    api = useBotTranscriptReaderAnchor({
      scrollRef,
      contentRef,
      followingEnd: () => false,
      scrollTo
    })
    return null
  }

  try {
    render(<Harness />)
    act(() => {
      api?.onScroll()
    })

    // Virtualizer applies a +100px above-fold shift and notifies the reader anchor.
    rowTopShift = 100
    act(() => {
      scroller.element.scrollTop = 400
      api?.shiftAnchor(100)
      api?.onScroll()
    })
    expect(scrollTo).not.toHaveBeenCalled()
    expect(scroller.getScrollTop()).toBe(400)

    // Subsequent +40px growth inside the visible layout is still compensated once.
    rowTopShift = 140
    act(() => {
      api?.onScroll()
    })
    expect(scrollTo).toHaveBeenCalledTimes(1)
    expect(scrollTo).toHaveBeenCalledWith(440)
    expect(scroller.getScrollTop()).toBe(440)
  } finally {
    scroller.element.remove()
  }
})

it('preserves pending restore while a nested vertical scroller consumes input and cancels on scroll-away', () => {
  writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', {
    atEnd: false,
    messageId: 'm2',
    offsetInRow: 500
  })
  const nested = document.createElement('div')
  nested.style.overflowY = 'auto'
  let nestedTop = 40
  Object.defineProperty(nested, 'scrollHeight', { configurable: true, get: () => 400 })
  Object.defineProperty(nested, 'clientHeight', { configurable: true, get: () => 120 })
  Object.defineProperty(nested, 'scrollTop', {
    configurable: true,
    get: () => nestedTop,
    set: (v: number) => {
      nestedTop = v
    }
  })
  const { scroller, resetReaderAnchor, suspendedRef, mount } = setupAnchorHarness({
    setupDom: (el, content) => {
      content.append(nested)
      el.append(content)
      document.body.append(el)
    }
  })
  try {
    const view = mount()
    expect(scroller.getScrollTop()).toBe(600)
    expect(suspendedRef.current).toBe(true)
    act(() => {
      fireEvent.wheel(nested, { deltaY: -40 })
      fireEvent.wheel(nested, { deltaY: 40 })
    })
    expect(suspendedRef.current).toBe(true)
    expect(resetReaderAnchor).not.toHaveBeenCalled()
    // At nested top, upward wheel chains into the transcript and cancels the restore.
    nestedTop = 0
    act(() => {
      fireEvent.wheel(nested, { deltaY: -40 })
    })
    expect(suspendedRef.current).toBe(false)
    expect(resetReaderAnchor).toHaveBeenCalledTimes(1)
    view.unmount()

    // Shrink-clamped scroll at maxScrollTop stays pending; upward scroll away cancels and saves.
    writeNativeChatViewMemory(TEST_TAB, 'bot-group-reading-anchor', {
      atEnd: false,
      messageId: 'm2',
      offsetInRow: 500
    })
    suspendedRef.current = false
    const second = mount()
    scroller.setScrollHeight(1000)
    scroller.setRawScrollTop(400)
    act(() => {
      scroller.element.dispatchEvent(new Event('scroll'))
    })
    expect(suspendedRef.current).toBe(true)
    scroller.setRawScrollTop(320)
    act(() => {
      scroller.element.dispatchEvent(new Event('scroll'))
    })
    expect(suspendedRef.current).toBe(false)
    second.unmount()
    expect(
      readNativeChatViewMemory<BotGroupReadingAnchor>(TEST_TAB, 'bot-group-reading-anchor')
    ).toEqual({ atEnd: false, messageId: 'm2', offsetInRow: 20 })
  } finally {
    scroller.element.remove()
  }
})
