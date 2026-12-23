import { useAppStore } from '@/store'
import {
  SIDEBAR_BOTS_MIN_HEIGHT,
  computeSidebarBotsMaxHeight
} from '../../../../shared/sidebar-bots-height'

// The hook's numeric size; 0 renders the class's default 40% cap.
export const DEFAULT_CAP = 0
const PROJECTS_LIST_SELECTOR = ':scope > [data-sidebar-projects-list]:not(.hidden)'
const SIZED_ATTRIBUTE = 'data-sidebar-section-sized'

function renderedHeight(element: HTMLElement): number {
  return element.getBoundingClientRect().height
}

export function sectionMinimum(section: HTMLElement): number {
  return Math.max(
    SIDEBAR_BOTS_MIN_HEIGHT,
    Number.parseFloat(getComputedStyle(section).minHeight) || 0
  )
}

function visibleProjectsList(section: HTMLElement): HTMLElement | null {
  return section.parentElement?.querySelector<HTMLElement>(PROJECTS_LIST_SELECTOR) ?? null
}

/** The other resizable section: Threads for Bots, Bots for Threads. */
function siblingSection(section: HTMLElement): HTMLElement | null {
  const other = section.hasAttribute('data-sidebar-threads-split') ? 'bots' : 'threads'
  return (
    section.parentElement?.querySelector<HTMLElement>(`:scope > [data-sidebar-${other}-split]`) ??
    null
  )
}

/** A folded section has no seam. */
function isOpen(section: HTMLElement): boolean {
  return section.isConnected && section.querySelector(':scope > [role=separator]') !== null
}

/** Height no child of the viewport fills, so a section can take it without squeezing anyone. */
function leftoverHeight(viewport: HTMLElement): number {
  const style = getComputedStyle(viewport)
  let used =
    (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
  for (const child of viewport.children) {
    const margins = getComputedStyle(child)
    used +=
      child.getBoundingClientRect().height +
      (Number.parseFloat(margins.marginTop) || 0) +
      (Number.parseFloat(margins.marginBottom) || 0)
  }
  return Math.max(0, viewport.clientHeight - used)
}

/** Tallest a section may be dragged right now, from the live height its neighbors can give up. */
export function measureSidebarBotsMaxHeight(section: HTMLElement): number {
  const list = visibleProjectsList(section)
  const sibling = siblingSection(section)
  const siblingSpare = sibling ? renderedHeight(sibling) - sectionMinimum(sibling) : 0
  const viewport = section.parentElement
  if (!list) {
    if (section.hasAttribute('data-sidebar-threads-split')) {
      const siblings = Array.from(viewport?.children ?? [])
      const bottom = Math.max(...siblings.map((child) => child.getBoundingClientRect().bottom))
      // Spare height sits in the auto margin above Threads, or below the last section.
      const free =
        (Number.parseFloat(getComputedStyle(section).marginTop) || 0) +
        Math.max(0, (viewport?.getBoundingClientRect().bottom ?? bottom) - bottom)
      return computeSidebarBotsMaxHeight(renderedHeight(section), free, siblingSpare)
    }
    // No Projects list: only the viewport's slack and the other section's spare are free.
    return computeSidebarBotsMaxHeight(
      renderedHeight(section),
      viewport ? leftoverHeight(viewport) : Infinity,
      siblingSpare
    )
  }
  // In a short window part of the list is already scrolled out of view, so it is not free.
  const overflow = viewport ? viewport.scrollHeight - viewport.clientHeight : 0
  return computeSidebarBotsMaxHeight(
    renderedHeight(section),
    renderedHeight(list) - overflow,
    siblingSpare
  )
}

const SPLIT_SELECTOR = '[data-sidebar-bots-split]'
export const SEARCH_HOLD_ATTRIBUTE = 'data-bots-search-hold'

export function applyBotsCap(section: HTMLElement, size: number): void {
  const height = size > DEFAULT_CAP ? `${size}px` : ''
  section.style.maxHeight = height
  section.toggleAttribute(SIZED_ATTRIBUTE, height !== '')
  if (section.hasAttribute('data-sidebar-threads-split')) {
    section.style.flexBasis = height
  }
}

/** The other open section during a resize, and the height it is held to until the end. */
type HeldSibling = { section: HTMLElement; height: number }

/** A user resize in progress: what to put back if it ends with no visible change. */
export type ResizeStart = { height: number; hold: string; sibling: HeldSibling | null }

export function openSibling(section: HTMLElement): HTMLElement | null {
  const sibling = visibleProjectsList(section) && siblingSection(section)
  return sibling && isOpen(sibling) ? sibling : null
}

export function startUserResize(section: HTMLElement): ResizeStart {
  const sibling = openSibling(section)
  return {
    height: section.offsetHeight,
    hold: section.style.height,
    sibling: sibling && { section: sibling, height: renderedHeight(sibling) }
  }
}

/** Gives a section its own cap back; one that is folded or fills the sidebar has none. */
export function applySavedCap(section: HTMLElement | undefined): void {
  if (!section) {
    return
  }
  const { sidebarBotsHeight, sidebarThreadsHeight } = useAppStore.getState()
  const threads = section.hasAttribute('data-sidebar-threads-split')
  const saved = threads ? sidebarThreadsHeight : sidebarBotsHeight
  applyBotsCap(section, (isOpen(section) && saved) || DEFAULT_CAP)
}

/** What a section would take if nothing squeezed it. */
function unsqueezedHeight(section: HTMLElement): number {
  section.style.flexShrink = '0'
  const height = renderedHeight(section)
  section.style.flexShrink = ''
  return height
}

/** A resize the user is making while search holds the height moves the hold with it. */
export function applyUserResize(
  section: HTMLElement,
  size: number,
  { sibling }: ResizeStart
): void {
  applyBotsCap(section, size)
  // Until the resize ends only the neighbors give way: Projects first, then the other section.
  section.style.flexShrink = visibleProjectsList(section) ? '0' : ''
  if (sibling && openSibling(section) === sibling.section) {
    applyBotsCap(sibling.section, sibling.height)
  }
  if (size > DEFAULT_CAP && section.hasAttribute(SEARCH_HOLD_ATTRIBUTE)) {
    section.style.height = `${size}px`
  }
}

/** The size to keep if the window got shorter mid-drag: what fits with the other section usable. */
export function fitUserResize(section: HTMLElement, size: number, start: ResizeStart): number {
  const viewport = section.parentElement
  if (!viewport || !visibleProjectsList(section)) {
    // No Projects list gives way: a Threads draft already fits, while the sidebar may have shrunk
    // under a Bots one, in which case only the height it shows fits.
    if (section.hasAttribute('data-sidebar-threads-split')) {
      return size
    }
    const fitted = measureSidebarBotsMaxHeight(section)
    return fitted + 1 > size
      ? size
      : Math.max(Math.min(start.height, sectionMinimum(section)), fitted)
  }
  // It may have opened, closed or been replaced since the start.
  const sibling = openSibling(section)
  let missing = 0
  if (sibling) {
    const shown = renderedHeight(sibling)
    const wanted =
      sibling === start.sibling?.section ? start.sibling.height : unsqueezedHeight(sibling)
    missing = Math.max(0, Math.min(wanted, sectionMinimum(sibling)) - shown)
  }
  const excess = missing + viewport.scrollHeight - viewport.clientHeight
  if (excess < 1) {
    return size
  }
  const fitted = Math.floor(renderedHeight(section) - excess)
  return Math.max(Math.min(start.height, sectionMinimum(section)), fitted)
}

/** Ends the holds. Returns the height to save for the other section if the resize squeezed it, or if
 *  it would now grow and move the split. */
export function endUserResize(section: HTMLElement, moved: boolean): number | undefined {
  const sibling = openSibling(section)
  if (!sibling) {
    section.style.flexShrink = ''
    return undefined
  }
  const shown = renderedHeight(sibling)
  const squeezed = unsqueezedHeight(sibling) - shown >= 1
  section.style.flexShrink = ''
  applySavedCap(sibling)
  const growth = renderedHeight(sibling) - shown
  // Shrinking to its own saved height only gives space back, so that height stays.
  if (!moved || growth <= -1 || (growth < 1 && !squeezed)) {
    return undefined
  }
  // Rounding up would push the resized section back by a pixel.
  const height = Math.floor(shown)
  applyBotsCap(sibling, height)
  return height
}

/** Holds the Bots section at the height search opened with, so neither the field's results nor an
 *  empty state resizes it or moves Projects. Returns the release, which hands height back to content.
 *  One layout read per open; nothing runs per keystroke. */
export function holdSidebarBotsHeightForSearch(inside: Element): () => void {
  const section = inside.closest<HTMLElement>(SPLIT_SELECTOR)
  if (!section) {
    return () => {}
  }
  section.style.height = `${section.offsetHeight}px`
  section.setAttribute(SEARCH_HOLD_ATTRIBUTE, '')
  return () => {
    section.removeAttribute(SEARCH_HOLD_ATTRIBUTE)
    section.style.height = ''
  }
}
