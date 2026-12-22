import { expect, it } from 'vitest'
import { Terminal } from '@xterm/headless'
import { findTerminalFileLinksAtBufferPosition } from './terminal-link-buffer-hit-testing'
import { rangeForParsedFileLink } from './wrapped-terminal-link-ranges'

it('opens a soft-wrapped traceback at the line printed after the path', async () => {
  const terminal = new Terminal({ cols: 80, rows: 4, allowProposedApi: true })
  try {
    const line =
      '  File "/home/dev/proj/src/shared/terminal/links/terminal-file-link-line-suffix.ts", line 339, in create'
    await new Promise<void>((resolve) => terminal.write(line, resolve))
    const { links } = findTerminalFileLinksAtBufferPosition(
      terminal.buffer.active,
      { x: 10, y: 1 },
      terminal.cols
    )
    const path = '/home/dev/proj/src/shared/terminal/links/terminal-file-link-line-suffix.ts'
    expect(links.find((link) => link.pathText === path)).toMatchObject({ line: 339, column: null })
  } finally {
    terminal.dispose()
  }
})

it('keeps a hard-wrapped Unicode path and its full-width cell range from either row', async () => {
  const terminal = new Terminal({ cols: 40, rows: 3, allowProposedApi: true })
  try {
    await new Promise<void>((resolve) =>
      terminal.write('label (/tmp/产物/final-\r\n  文档(1).html)', resolve)
    )
    for (const position of [
      { x: 9, y: 1 },
      { x: 3, y: 2 }
    ]) {
      const { links } = findTerminalFileLinksAtBufferPosition(
        terminal.buffer.active,
        position,
        terminal.cols
      )
      const link = links[0]
      expect(link?.pathText).toBe('/tmp/产物/final-文档(1).html')
      expect(rangeForParsedFileLink(link.logicalLine, link.startIndex, link.endIndex)).toEqual({
        start: { x: 8, y: 1 },
        end: { x: 14, y: 2 }
      })
    }
  } finally {
    terminal.dispose()
  }
})
