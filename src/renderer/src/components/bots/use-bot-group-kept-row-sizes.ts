import { useLayoutEffect, useRef, useState } from 'react'
import type { VirtualItem, Virtualizer } from '@tanstack/react-virtual'
import { useNativeChatViewMemory } from '../native-chat/pane/ownership/native-chat-view-memory'

export type KeptBotGroupRowSizes = {
  width: number | undefined
  rows: VirtualItem[]
}

/** Persists Bot Group virtualizer row sizes per tab so remounts start near final layout height. */
export function useBotGroupKeptRowSizesState() {
  const memory = useNativeChatViewMemory<KeptBotGroupRowSizes>('bot-group-row-sizes')
  const [initialMeasurementsCache] = useState<VirtualItem[]>(() => memory.saved?.rows.slice() ?? [])
  return {
    saved: memory.saved,
    write: memory.write,
    initialMeasurementsCache
  }
}

export function useBotGroupKeptRowSizesEffects({
  saved,
  write,
  virtualizer,
  isVisible,
  messages
}: {
  saved: KeptBotGroupRowSizes | undefined
  write: (value: KeptBotGroupRowSizes | undefined) => void
  virtualizer: Virtualizer<HTMLDivElement, Element>
  isVisible: boolean
  messages: readonly { id: string }[]
}): void {
  const validatedRef = useRef(false)
  const attachedScrollElement = virtualizer.scrollElement

  useLayoutEffect(() => {
    if (validatedRef.current || !isVisible || !attachedScrollElement) {
      return
    }
    validatedRef.current = true
    if (!saved) {
      return
    }
    const widthMismatch = virtualizer.scrollRect?.width !== saved.width
    const orderChanged = saved.rows.some((row) => messages[row.index]?.id !== String(row.key))
    if (widthMismatch || orderChanged) {
      virtualizer.measure()
    }
  }, [attachedScrollElement, isVisible, messages, saved, virtualizer])

  useLayoutEffect(
    () => () => {
      const width = virtualizer.scrollRect?.width
      if (width === undefined || width <= 0) {
        return
      }
      const rows: VirtualItem[] = []
      for (const item of virtualizer.getVirtualItems()) {
        const size = virtualizer.itemSizeCache.get(item.key)
        if (size !== undefined) {
          rows.push({ ...item, size, end: item.start + size })
        }
      }
      if (rows.length > 0) {
        write({ width, rows })
      }
    },
    [virtualizer, write]
  )
}
